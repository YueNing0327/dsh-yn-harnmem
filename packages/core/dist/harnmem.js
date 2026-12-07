/**
 * HarnMem facade: the only entry point harness adapters should use.
 * See docs/design/07-adapter-contract.md.
 */
import { committedView, stableRead } from './committed-view.js';
import { captureShard } from './index-verification.js';
import { noteTiming, timingSnapshot, noteDreamRead } from './timing.js';
import { residencyStats } from './index-residency.js';
import { freshness } from './freshness.js';
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {literalFields, redactFields, redactText, writable, entryDisabled} from './record-policy.js';
import { poolOf, validatePool } from './pool.js';
import { rulePoolFit } from './pool-quota.js';
import { HARNMEM_API_VERSION } from "./types.js";
import { loadConfig, budgetOf, retrievalOf } from "./config.js";
import { detectProject, findProject, loadProjects, registerProject } from "./project.js";
import { Store, sanitizeFilePart, shardKey } from "./store.js";
import { IndexManager } from "./indexer.js";
import { Retriever, parseAsOfSafe } from "./retrieval.js";
import { Consolidator } from "./consolidate.js";
import { exactFieldsEqual, identity, decideDedupe, supersedeOld } from "./lifecycle.js";
import { anchorClass, anchorCounts, validException, aliasesOf, evidenceCount, evidenceRefs } from "./metadata.js";
import { tokenize } from "./text.js";
import { buildDigest, runExtractionAttempt } from "./extract.js";
import { deployDefaultAssets, loadSynonymGroups } from "./assets.js";
import { sha256Hex, dayKey, newMemoryId, parseTimestamp, readTextIfExists, withTimeout, } from "./util.js";
import { resolveHome } from './home-layout.js';
const normalizedTitle = title => title.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const titleDigest = title => sha256Hex(normalizedTitle(title));
// A checkpoint pending slot keeps an immutable matching hash and a display-only
// title. Legacy rows carry the raw title; never let it reach another audit row.
function safeSlot(slot) {
    if (!slot || typeof slot !== 'object') return slot;
    const raw = typeof slot.title === 'string' ? slot.title : '';
    return {...slot,
        titleHash: /^[a-f0-9]{64}$/.test(slot.titleHash ?? '') ? slot.titleHash : titleDigest(raw),
        title: redactText(raw)};
}
export function safeCheckpoint(cp) {
    if (!cp || typeof cp !== 'object' || !Array.isArray(cp.pending)) return cp;
    return {...cp, pending: cp.pending.map(safeSlot)};
}
import { sharedRecords, sharedWriter } from './shared-layer.js';

import { lifecycleRecord } from './lifecycle-read.js';
import { exclusive } from './home-lock.js';
import { outstandingAudit } from './pending-suggestions.js';
import { recordFileName, serializeRecord, validateExtra } from './frontmatter.js';
// Private to same-window supplements of pre-d1 checkpoints.
const legacyReplay = Symbol('legacy accepted replay');
function windowExhaustion(checkpoint) {
    const exhausted = checkpoint?.supplemented === true && checkpoint.pending.length > 0;
    return {windowState: exhausted ? 'supplement_exhausted' : null,
        retryCondition: exhausted ? 'new_message_or_changed_window' : null};
}
function validatePredecessors(input, records, shard) {
    if (input.supersedes === undefined) return [];
    if (!Array.isArray(input.supersedes) || input.supersedes.some(id => typeof id !== 'string' || !id.trim()))
        throw Error('invalid supersedes array');
    const byId = new Map(records.map(r=>[r.id,r]));
    const checked = new Set(), path = new Set();
    function visit(id) {
        if (id === input.proposalId || path.has(id)) throw Error('supersedes cycle');
        if (checked.has(id)) return;
        path.add(id);
        for (const previous of byId.get(id)?.supersedes ?? []) visit(previous);
        path.delete(id); checked.add(id);
    }
    return [...new Set(input.supersedes)].map(id => {
        const record = byId.get(id);
        if (record?.status !== 'active' || record.supersededBy || record.sensitive || record.scope !== shard.scope ||
            record.type !== (input.type ?? 'project') || (shard.scope === 'project' && record.project !== shard.project))
            throw Error('invalid supersedes target in this shard: '+id);
        visit(id);
        return {shard,record};
    });
}
const DEFAULT_SYNONYMS = [
    ["部署", "上线", "发布"],
    ["记忆", "内存", "memory"],
    ["插件", "扩展", "extension", "plugin"],
    ["报错", "错误", "异常", "error"],
    ["配置", "设置", "config"],
    ["重构", "重写", "refactor"],
];
export class HarnMem {
    // Shared with the DSH adapter: stock 0.4.5 has the same version, but no alias storage or index.
    static supportsWorkspaceLayout = true;
    static supportsAliases = true;
    static supportsEvidenceVerification = true;
    apiVersion = HARNMEM_API_VERSION;
    config;
    store;
    project;
    index;
    retriever;
    consolidator;
    synonyms = null;
    session;
    constructor(config, store, project) {
        this.config = config;
        this.store = store;
        this.project = project;
        this.index = new IndexManager(store, config);
        this.retriever = new Retriever({
            store,
            index: this.index,
            config,
            getProjectId: () => this.project?.id,
            loadSynonyms: () => this.loadSynonyms(),
        });
        this.consolidator = new Consolidator(store, this.index, config);
        this.session = {
            id: config.sessionId ?? newMemoryId(),
            startedAt: (config.now ?? Date.now)(),
            date: dayKey((config.now ?? Date.now)()),
            modelWrites: 0,
            contextDirty: true,
            sharedSignature: null,
            localSourceSignature: null,
            snapshotSha: null,
            pendingReason: null,
            snapshot: null,
            lastAuditSignature: null,
            extractFailures: 0,
            extractSkips: {},
            extracted: false,
        };
    }
    static async open(options) {
        if (!options || typeof options !== "object")
            throw new Error("HarnMem.open requires a config object");
        if (!options.harness)
            throw new Error("HarnMem.open requires config.harness");
        const base = resolveHome(options.home);
        const cwd = options.cwd ?? process.cwd();
        const detected = await detectProject(cwd);
        const locator = {home:base, homeLayout:options.homeLayout, cwd, detected};
        let location = resolveHome(locator);
        const {home, sharedDir} = location;
        const project = location.project ?? (options.project ? await resolveExplicitProject(home, options.project, cwd) : detected);
        if (sharedDir && options.project && options.project !== project.id) throw Error('cannot override workspace project');
        const config = await loadConfig(home, project.root, { ...options, home });
        config.sharedDir = sharedDir;
        config.baseHome = base;
        config.project = project.id;
        const store = new Store(home,config.readOnly);
        if (!config.readOnly) {
        if(sharedDir) {
            await fs.mkdir(base,{recursive:true});
            await exclusive({home:base},()=>registerProject(base,project,options.harness,(options.now ?? Date.now)()),false);
        }
        await store.init();
        // First run: copy shipped prompts/ and data/ into the home so they are editable.
        deployDefaultAssets(home);
        try {
            await registerProject(home, project, config.harness, (config.now ?? Date.now)());
        }
        catch {
            // registry is advisory; never block opening
        }
        }
        const harnmem = new HarnMem(config, store, project);
        // Usage counters are an overlay file, not part of the memory records.
        harnmem.setUsage(await store.loadUsage());
        if (!config.readOnly) await store.exclusive(async () => {
            for (const shard of await store.listShards()) {
                await harnmem.index.get(shard);
                await store.repairIndexFile(shard);
            }
        });
        return harnmem;
    }
    setUsage(usage) {
        this.index.setUsage(usage);
    }
    now() {
        return (this.config.now ?? Date.now)();
    }
    ownsWorkspace(cwd) {
        return Boolean(cwd && resolveHome({home:this.config.baseHome,cwd}).project?.id === this.project.id);
    }
    info() {
        return {
            apiVersion: this.apiVersion,
            home: this.config.home,
            project: this.project.id,
            harness: this.config.harness,
            sessionId: this.session.id,
        };
    }
    // ------------------------------------------------------------------ session
    async sessionStart(input = {}) {
        if (input.sessionId)
            this.session.id = input.sessionId;
        this.config.sessionId = this.session.id;
        if (input.date)
            this.session.date = input.date;
        this.session.startedAt = this.now();
        this.session.contextDirty = true;
        this.session.pendingReason = input.reason ?? 'session_start';
        const block = await this.ensureContext(input.reason ?? "session_start");
        await this.auditInjection(block);
        return block;
    }
    /** Compute a deterministic shared-layer fingerprint, including rewrites of existing files. */
    async sharedSourceSignature() {
        const dir = this.config.sharedDir;
        if (!dir) return null;
        let names;
        const view=committedView(this.store,dir);
        try { names = view.names(dir).filter(name => name.endsWith(".md") && name !== "MEMORY.md").sort(); }
        catch (err) { if (err?.code === "ENOENT") return ""; throw err; }
        const parts = [];
        for (const name of names) {
            const file = join(dir, name);
            const text = view.text(file);
            parts.push(name, text);
        }
        return parts.join("\u0000");
    }
    /** Compute a deterministic local-shard Markdown fingerprint so external edits invalidate cache. */
    localSourceSignature() {
        if (committedView(this.store).active) return null;
        const shards = this.retriever.shards();
        const parts = [];
        for (const shard of shards) {
            parts.push(shard.scope, shard.name, captureShard(this.store.shardDir(shard), false).digest);
        }
        return parts.join("\u0000");
    }
    /** Cached, byte-stable context; rebuild when dirty, corrupted, day or source changed. */
    async ensureContext(reason) {
        const today = dayKey(this.now());
        const sharedSignature = await this.sharedSourceSignature();
        const localSignature = this.localSourceSignature();
        const seq=await this.store.getSeq();
        const snapshot = this.session.snapshot;
        const boundary = Math.min(snapshot?.earliestValidTo ?? Infinity, snapshot?.nextValidFrom ?? Infinity);
        const snapshotIntegrity = snapshot && typeof snapshot.text === "string" && Array.isArray(snapshot.ids)
            ? sha256Hex(JSON.stringify([snapshot.text, snapshot.ids]))
            : null;
        const snapshotCorrupted = Boolean(snapshot && snapshotIntegrity !== this.session.snapshotSha);
        const dirty = snapshotCorrupted || localSignature === null || localSignature !== this.session.localSourceSignature || this.now() >= boundary || seq !== this.session.contextSeq || this.config.readOnly || this.session.contextDirty || !this.session.snapshot || this.session.date !== today || (sharedSignature !== null && sharedSignature !== this.session.sharedSignature);
        if (!dirty && this.session.snapshot)
            return { ...this.session.snapshot, ids: this.session.snapshot.ids.slice() };
        const effective = reason ?? this.session.pendingReason ?? "session_start";
        const block = this.config.readOnly ? await stableRead(this.store,this.config.sharedDir,()=>this.retriever.buildContext(effective)) : await this.retriever.buildContext(effective);
        this.session.contextSeq=seq;
        const stored = { ...block, ids: Array.isArray(block.ids) ? block.ids.slice() : [] };
        this.session.snapshot = stored;
        this.session.snapshotSha = sha256Hex(JSON.stringify([stored.text, stored.ids]));
        this.session.localSourceSignature = localSignature;
        this.session.contextDirty = false;
        this.session.sharedSignature = sharedSignature;
        this.session.pendingReason = null;
        this.session.date = today;
        if (effective === "memory_write" || effective === "manual" || effective === "day_rollover" || effective === "compaction") {
            await this.auditInjection(block);
        }
        return { ...stored, ids: stored.ids.slice() };
    }
    /** Adapter calls this after the model itself wrote a memory this turn. */
    noteModelWrite(covered = []) {
        this.session.coveredMessages ??= new Map();
        for (const m of covered) this.session.coveredMessages.set(m.seq, m.text);
        this.session.modelWrites++;
        this.session.contextDirty = true;
        this.session.pendingReason = "memory_write";
    }
    invalidateContext() {
        this.session.contextDirty = true;
    }
    async auditInjection(block) {
        if(this.config.readOnly || committedView(this.store).active) return;
        const signature = `${block.ids.join(",")}|${block.text.length}`;
        if (signature === this.session.lastAuditSignature)
            return;
        this.session.lastAuditSignature = signature;
        try {
            await this.store.audit({
                ts: this.now(),
                kind: "inject",
                harness: this.config.harness,
                session: this.session.id,
                ids: block.ids,
                bytes: Buffer.byteLength(block.text, "utf8"),
                tokens: block.tokensEstimate,
                reason: block.reason,
            });
        }
        catch {
            // audit is best effort
        }
    }
    // -------------------------------------------------------------------- write
    async write(input) {
        writable(this.config);
        requireEvidence(input);
        if (input.scope === 'shared') {
            if (this.config.readOnly) throw Error('HarnMem is read-only');
            const dir=this.config.sharedDir;
            if (!dir) throw Error('scope shared requires per-workspace layout');
            if (input.project) throw Error('shared scope cannot target a project');
            if (input.supersedes?.length || input.proposalId !== undefined) {
                try { await fs.access(dir); } catch (error) {
                    if (error.code === 'ENOENT') throw Error('no supersedes target in shared shard');
                    throw error;
                }
            } else await fs.mkdir(dir,{recursive:true});
            return exclusive({home:dir}, () => this.store.exclusive(() => this._write(input, sharedWriter(dir,this.store))), false);
        }
        return this.store.exclusive(() => this._write(input));
    }
    // Same writer as harnmem_write; dream input cannot request a replacement.
    async writeDream(input, receipt, aliasTarget) {
        writable(this.config);
        if (!/^[0-9a-f]{64}\.json$/.test(receipt) || this.config.readOnly || input.scope !== 'user') throw Error('invalid dream write');
        const allowed={feedback:'feedback',pitfall:'feedback',preference:'user',alias:'feedback'};
        if (!Object.hasOwn(allowed,input.category) || input.type!==allowed[input.category] || Boolean(aliasTarget)!==(input.category==='alias') || input.supersedes?.length || input.project || input.sensitive) throw Error('manual dream category');
        const {dreamTransaction} = await import('./generation.js');
        const {atomicWriteFile} = await import('./util.js');
        const dir = this.store.path('dream','judged');
        const file = join(dir,receipt);
        return dreamTransaction(this.store, async () => {
            await fs.mkdir(dir,{recursive:true});
            try { await fs.access(file); return null; } catch (e) { if (e.code !== 'ENOENT') throw e; }
            let id;
            if (aliasTarget) {
                if (!this.config.sharedDir || !/^mem_[A-Za-z0-9_-]+$/.test(aliasTarget)) return null;
                const found = await this.store.findRecord(aliasTarget);
                if (!found || found.record.status !== 'active' || found.shard.scope !== 'user' || found.record.sensitive || ['project','decision','permission','config'].includes(found.record.category) || !['user','feedback'].includes(found.record.type) || /权限|授权|配置|(?:安全|系统|审批|沙箱)设置|决策|\b(?:permission|config|decision)\b/i.test([found.record.title,found.record.description,found.record.content,...(found.record.aliases??[])].join(' '))) return null;
                const aliases = aliasesOf([...(found.record.aliases || []),...input.aliases]);
                if (!aliases.includes(input.aliases[0])) return null;
                await this.store.writeRecord(found.shard,{...found.record,aliases:redactFields(aliases)});
                id = aliasTarget;
            } else {
                const result = await this._write(input,this.store,true);
                if (!result) return null;
                id = result.id;
            }
            await this.store.audit({kind:'dream.autoWrite',id,receipt,ts:this.now()});
            await atomicWriteFile(file,JSON.stringify({receipt,verdict:'stored',memoryId:id,automatic:true})+'\n');
            this.index.invalidate(); this.invalidateContext();
            return id;
        });
    }
    /**
     * 按渲染器的真实注入范围取语料，再用渲染器本身判断一条记录能否进规矩段。
     * 注入范围是 user + 当前项目 + shared 三个分片；把别的项目分片也算进来，
     * 会凭空制造出实际不存在的竞争，把本来有空位的记录误降级。
     */
    async rulePoolGate(record, projectId, now) {
        if (poolOf(record) !== 'rule')
            return null;
        const budget = budgetOf(this.config);
        const project = this.config.sharedDir ? this.project.id : projectId;
        const shards = [{ scope: 'user', name: 'user' }];
        if (project)
            shards.push({ scope: 'project', project, name: project });
        const corpus = [];
        const failures = [];
        const reason = err => (err?.code ? err.code + ': ' : '') + (err?.message ?? String(err));
        for (const shard of shards) {
            let result;
            try {
                result = await this.store.readShard(shard, true);
            } catch (err) {
                failures.push(shard.name + '：' + reason(err));
                continue;
            }
            if (result.errors?.length) {
                const details = result.errors.map(err => err.file + '：' + reason(err));
                failures.push(shard.name + '：' + details.join('；'));
            }
            corpus.push(...result.records);
        }
        if (this.config.sharedDir) {
            let shared;
            try {
                shared = sharedRecords(this.config.sharedDir, true);
            } catch (err) {
                failures.push('shared (' + this.config.sharedDir + ')：' + reason(err));
            }
            if (shared) corpus.push(...shared);
        }
        // A fit on a partial corpus cannot establish that no resident rule is evicted.
        if (failures.length) return { fits: false, failures };
        return rulePoolFit(corpus, record, {
            now,
            budgetTokens: budget.injectTokens,
            ...budget,
            toolPrefix: this.config.toolPrefix ?? 'harnmem_',
            decayPerHour: retrievalOf(this.config).decayPerHour,
        });
    }
    /**
     * 规矩池放不下就地降级成 profile 池并如实告知，绝不丢数据。
     * 闸门自身出错只记一条告警，不能连累写入。
     */
    async applyRulePoolGate(record, projectId, warnings) {
        let gate = null;
        try {
            gate = await this.rulePoolGate(record, projectId, this.now());
        }
        catch (err) {
            warnings.push('规矩池闸门未执行：' + (err && err.message ? err.message : String(err)));
            return;
        }
        if (!gate || gate.fits)
            return;
        const wasPinned = record.pinned === true;
        record.pool = 'profile';
        if (wasPinned)
            record.pinned = false;
        if (gate.failures) {
            warnings.push(`规矩池配额未可靠核实：${gate.failures.length} 个分片读取失败（${gate.failures.join('；')}），本条已按保守策略改存 profile 池${wasPinned ? '，并取消 pinned' : ''}`);
            return;
        }
        const reason = gate.evicted.length ? `会挤掉已有的 ${gate.evicted.length} 条规矩` : '规矩段放不下';
        warnings.push(`规矩池放不下本条：规矩段 ${gate.ruleBytes}/${gate.limit} B，本条${reason}，已改存 profile 池${wasPinned ? '，并取消 pinned' : ''}`);
    }
    async _write(input, target = this.store, automatic = false) {
        if (this.config.readOnly)
            throw new Error("HarnMem is read-only");
        // Public input may be a spread of a record read from storage. Symbols belong to the codec.
        const legacyIdentity = input[legacyReplay];
        input = Object.fromEntries(Object.entries(input));
        if (input.sensitive !== true) input = redactFields(input);
        requireEvidence(input);
        validateExtra(input.extra);
        const warnings = [];
        const now = this.now();
        const title = (input.title ?? '').slice(0,200);
        const description = (input.description ?? '').slice(0,400);
        let content = input.content ?? '';
        let truncated = false;
        if (!title.trim())
            throw new Error("memory_write requires a title");
        if (!description.trim())
            throw new Error("memory_write requires a description");
        if (!content.trim())
            throw new Error("memory_write requires content");
        const maxBody = this.config.governance?.maxBodyBytes ?? 65536;
        const bodyBytes = Buffer.from(content, "utf8");
        if (bodyBytes.byteLength > maxBody) {
            // Cut on a UTF-8 boundary: slicing by UTF-16 code units can keep ~3x
            // the byte budget for CJK text and can split a surrogate pair.
            let cut = bodyBytes.subarray(0, maxBody).toString("utf8");
            if (cut.endsWith("\uFFFD"))
                cut = cut.slice(0, -1);
            content = `${cut}…`;
            truncated = true;
            warnings.push(`content truncated to ${maxBody} bytes`);
        }
        const scope = target !== this.store ? "shared" : resolveScope(input, this.project.id);
        const projectId = scope === "project"
            ? input.project
                ? input.looseProject
                    ? await this.resolveProjectIdLoose(input.project)
                    : await this.resolveProjectId(input.project)
                : this.project.id
            : undefined;
        const shard = scope === "shared" ? {scope,name:scope} : this.shardFor(scope, projectId);
        const sensitive = input.sensitive === true;
        if (input.validTo!=null && !Number.isSafeInteger(input.validTo)) throw Error('validTo must be epoch milliseconds');
        if (input.relation !== undefined || input.relations !== undefined ||
            input.extra?.relation !== undefined || input.extra?.relations !== undefined) {
            throw Object.assign(Error('ERR_BARE_RELATION_FORBIDDEN: bare relation/relations field is forbidden; express relationships in content as a complete sentence with an exact wikilink ([[path:line]], [[session#seq]], or [[mem_id]])'), { code: 'ERR_BARE_RELATION_FORBIDDEN' });
        }
        validatePool(input.pool);
        const normalized = {
            ...input,
            ...literalFields(input.title,input.description,truncated),
            scope,
            project: projectId,
            title,
            description,
            content,
            aliases: aliasesOf(input.aliases),
            evidenceRefs: evidenceRefs(input.evidenceRefs),
            tags: uniqueStrings(input.tags ?? []),
            entities: uniqueStrings(input.entities ?? []),
            sensitive,
        };
        const { records } = await target.readShard(shard);
        if (legacyIdentity && normalized.evidenceRefs.length) {
            // Only migrate a legacy same-window supplement. Compare the literal claim
            // under the writer lock, retaining the historical ID and lifecycle state.
            const candidates = records.filter(record => legacyIdentity.ids.has(record.id) && record.scope === scope && record.type === normalized.type &&
                exactFieldsEqual(record, normalized));
            const coord = ref => JSON.stringify([ref.session, ref.seq]);
            for (const history of candidates) {
                const known = new Set(evidenceRefs(history.evidenceRefs).map(coord));
                const fresh = normalized.evidenceRefs.filter(ref => !known.has(coord(ref)));
                // The checkpoint (or its audit boundary) identifies this record.
                // Its live coordinates are used only for the set difference above.
                if (!fresh.length) return {id:history.id, action:'SKIP', superseded:[], warnings, record:history};
                const refs = evidenceRefs([...(history.evidenceRefs ?? []), ...fresh]);
                const merged = {...history, evidenceRefs:refs, evidence:Math.max(history.evidence ?? 0, refs.length)};
                await target.writeRecord(shard, merged);
                await this.store.audit({ts:now,kind:'write',action:'MERGE',id:history.id,reason:'migration: additional evidence',addedEvidenceRefs:fresh});
                this.session.contextDirty = true;
                this.session.pendingReason = 'memory_write';
                if (target === this.store) this.index.invalidate(shard);
                return {id:history.id, action:'MERGE', superseded:[], warnings, record:merged, sourceAdded:true, historicalEvidence:true};
            }
            if (legacyIdentity.historyOnly) return {action:'SKIP',superseded:[],warnings};
        }
        const predecessors = validatePredecessors(input, records, shard);
        let proposed;
        if (predecessors.length && input.proposalId === undefined) {
            const ids = new Set(predecessors.map(p=>p.record.id));
            for (const [proposalId,{suggestion}] of await outstandingAudit(this.store.home)) {
                const candidate = records.find(r=>r.id===proposalId && r.status==='active' && !r.supersededBy);
                if (candidate && suggestion.kind==='supersede' && ids.has(suggestion.target) && (truncated || candidate[identity]?.truncated || exactFieldsEqual(normalized,candidate)))
                    throw Error('matching pending proposal requires proposalId='+proposalId);
            }
        }
        if (input.proposalId !== undefined) {
            const targetId = predecessors[0]?.record.id;
            const queue = await outstandingAudit(this.store.home);
            const advice = queue.get(input.proposalId)?.suggestion;
            proposed = records.find(r => r.id === input.proposalId);
            if (proposed?.[identity]?.truncated || truncated) throw Error('confirmation refused: reason=body_truncated; review separately');
            if (predecessors.length !== 1 || advice?.kind !== 'supersede' || advice.target !== targetId ||
                proposed?.status !== 'active' || proposed.supersededBy || proposed.type !== (input.type ?? 'project') ||
                !proposed.links.includes(targetId) || !exactFieldsEqual(normalized,proposed))
                throw Error('confirmation requires the active pending proposal and unchanged content; review separately');
        }
        const decision = decideDedupe(normalized, records, now);
        if (automatic && sensitive) return null;
        const links = uniqueStrings([...(input.links ?? []), ...decision.links]).filter((id) => id !== undefined);
        const existingIds = new Set(records.map((record) => record.id));
        const validLinks = links.filter((id) => existingIds.has(id));
        const superseded = [];
        const source = {
            harness: input.source?.harness ?? this.config.harness,
            session: input.source?.session ?? this.session.id,
            turn: input.source?.turn,
            ts: input.source?.ts ?? now,
        };
        if (decision.action === "skip" && decision.target) {
            // A pure retry has no persistent side effects.
            return { id: decision.target.id, action: "SKIP", superseded: [], warnings, record: decision.target };
        }
        if (decision.action === "merge" && decision.target && decision.merged) {
            const action = "MERGE";
            const merged = decision.merged;
            if (!normalized.evidenceRefs.length) merged.unverified_write = true;
            merged.triggers = aliasesOf([...(merged.triggers ?? []), ...(input.triggers ?? [])]);
            await target.writeRecord(shard, merged);
            await this.store.audit({ ts: now, kind: "write", action, id: decision.target.id, reason: decision.reason });
            this.session.contextDirty = true;
            this.session.pendingReason = 'memory_write';
            if (target === this.store) this.index.invalidate(shard);
            const priorCoords = new Set((decision.target.evidenceRefs ?? []).map(r => JSON.stringify([r.session,r.seq])));
            const sourceAdded = merged.evidenceRefs.some(r => !priorCoords.has(JSON.stringify([r.session,r.seq])));
            return { id: decision.target.id, action, superseded: [], warnings, record: merged, sourceAdded };
        }
        const id = proposed?.id ?? newMemoryId(now);
        let record = {
            schema: 1,
            id,
            type: input.type ?? "project",
            category: input.category,
            scope,
            project: projectId,
            projectName: scope === "project" ? this.project.name : undefined,
            ...literalFields(input.title,input.description,truncated),
            content,
            tags: normalized.tags ?? [],
            triggers: aliasesOf(input.triggers),
            unverified_write: !normalized.evidenceRefs.length || undefined,
            entities: normalized.entities ?? [],
            importance: clampNumber(input.importance ?? defaultImportance(input.type), 0, 10),
            confidence: clampNumber(input.confidence ?? defaultConfidence(input.type), 0, 1),
            pool: poolOf(input),
            pinned: input.pinned ?? isConstraintType(input.type),
            status: "active",
            created: now,
            updated: now,
            contentCommittedAt: now,
            lastUsed: undefined,
            usedCount: 0,
            validFrom: now,
            validTo: input.validTo ?? null,
            observedAt: parseObservedAt(content) ?? now,
            evidence: Math.max(1, evidenceCount(input.evidence, normalized.evidenceRefs)),
            evidenceRefs: normalized.evidenceRefs,
            anchorException: normalized.evidenceRefs.length ? undefined : validException(input.anchorException),
            aliases: normalized.aliases,
            source,
            provenance: [`${this.config.harness}:${this.session.id}`],
            links: validLinks,
            supersedes: uniqueStrings(input.supersedes ?? []),
            supersededBy: null,
            sensitive,
        };
        // Only the caller can name predecessors. Similarity never enters this list.

        if (proposed) {
            const proposedContentAt = Number.isFinite(proposed.contentCommittedAt)
                ? proposed.contentCommittedAt
                : (Number.isFinite(proposed.updated) ? proposed.updated : proposed.created);
            record = {...proposed, ...literalFields(input.title,input.description,truncated), sensitive: Boolean(proposed.sensitive || sensitive), contentCommittedAt: proposedContentAt, updated: now,
                aliases: aliasesOf([...(proposed.aliases ?? []), ...normalized.aliases]),
                evidenceRefs: evidenceRefs([...(proposed.evidenceRefs ?? []), ...normalized.evidenceRefs]),
                links: uniqueStrings([...(proposed.links ?? []), ...validLinks])};
            if (!normalized.evidenceRefs.length) record.unverified_write = true;
            record.evidence = Math.max(proposed.evidence, evidenceCount(input.evidence,record.evidenceRefs));
            if (record.evidenceRefs.length) record.anchorException = undefined;
        }

        // 规矩池闸门放在最终记录定稿之后：探测的必须是真正要落盘的那一份。
        // 定稿前探测会漏掉默认 pinned、置顶配额和提案改标题带来的差异，
        // 也会在 SKIP / MERGE（不改写标题与描述）分支上谎报"已改存 profile"。
        await this.applyRulePoolGate(record, projectId, warnings);

        record.supersedes = uniqueStrings([...(proposed?.supersedes ?? []), ...predecessors.map(p => p.record.id)]);
        const commit = async () => {
        await target.writeRecord(shard, record);
        for (const prior of predecessors) {
            if (prior.record.status !== 'active') continue;
            const old = supersedeOld(prior.record, id, now);
            await target.writeRecord(prior.shard, old);
            superseded.push(prior.record.id);
            await this.store.audit({ts: now, kind: 'supersede', from: prior.record.id, to: id,
                reason: 'explicit supersedes'});
        }
        const action = superseded.length ? "SUPERSEDE" : decision.action === "link" ? "LINK" : "NEW";
        const advice = decision.suggestion ? {suggestion: decision.suggestion} : {};
        await this.store.audit({
            ts: now, scope,
            kind: "write",
            harness: this.config.harness,
            session: this.session.id,
            action, ...advice,
            id: record.id,
            superseded,
            links: validLinks,
        });
        return {action,...advice};
        };
        const {action,...advice} = predecessors.length ? await (await import('./generation.js')).dreamTransaction(this.store,commit) : await commit();
        this.session.contextDirty = true;
        this.session.pendingReason = 'memory_write';
        if (target === this.store) this.index.invalidate(shard);
        if (target === this.store) for (const prior of predecessors) this.index.invalidate(prior.shard);
        return {
            id: record.id,
            action, ...advice,
            superseded,
            warnings,
            record,
        };
    }
    // ------------------------------------------------------------------ import
    async importRecords() {
        entryDisabled();
    }
    // ------------------------------------------------------------------ forget
    async forget(id, opts = {}) {
        writable(this.config);
        return this.store.exclusive(() => this._forget(id, opts));
    }
    async _forget(id, opts = {}) {
        writable(this.config);
        if (opts.hard) throw Object.assign(Error('hard forget disabled'), {code:'ERR_ENTRY_DISABLED'});
        const found = await lifecycleRecord(this, id);
        if (!found) return { id, ok: false, mode: "trash", code: "memory_not_found" };
        if (opts.dryRun) return { id, ok: true, mode: "trash", dryRun: true };
        await this.store.moveToTrash(found.shard, found.record, this.now());
        await this.store.audit({ ts: this.now(), kind: "forget", id, mode: "trash" });
        this.session.contextDirty = true;
        this.session.pendingReason = 'manual';
        this.index.invalidate();
        return { id, ok: true, mode: "trash" };
    }
    async restore(id) {
        writable(this.config);
        return this.store.exclusive(() => this._restore(id));
    }
    async _restore(id) {
        writable(this.config);
        const reject = async code => {
            await this.store.audit({ts:this.now(),kind:'restore.failed',id,code});
            return {id,ok:false,code};
        };
        const readBytes = async file => {
            try { return await fs.readFile(file); }
            catch (err) { if (err.code === 'ENOENT') return null; throw err; }
        };
        let files;
        try { files = await fs.readdir(this.store.trashDir); }
        catch (err) { if (err.code !== 'ENOENT') throw err; files = []; }
        const match = files.find(file => file.endsWith('-' + id + '.md'));
        if (!match) {
            const existing = await this.store.findRecord(id, true);
            if (existing && (existing.record.id !== id || existing.record.scope !== existing.shard.scope ||
                existing.shard.scope === 'project' && existing.record.project !== existing.shard.project))
                return reject('ERR_RESTORE_TARGET_CONFLICT');
            if (existing?.record.supersededBy) return {id, ok:false};
            if (existing && existing.record.status !== "archived") return {id, ok: false};
            if (existing?.record.status === "archived") {
                const existingContentAt = Number.isFinite(existing.record.contentCommittedAt)
                    ? existing.record.contentCommittedAt
                    : (Number.isFinite(existing.record.updated) ? existing.record.updated : existing.record.created);
                const restored = { ...existing.record, status: "active", contentCommittedAt: existingContentAt, retiredAt: undefined, updated: this.now() };
                // 恢复也是一次重新上架，同样要过规矩池闸门，否则旧规矩会无告警地重新挤进来。
                const restoreWarnings = [];
                await this.applyRulePoolGate(restored, restored.project, restoreWarnings);
                await this.store.writeRecord(existing.shard, restored);
                await this.store.audit({ ts: this.now(), kind: "restore", id });
                this.session.contextDirty = true;
                this.session.pendingReason = "manual";
                this.index.invalidate();
                return { id, ok: true, ...(restoreWarnings.length ? { warnings: restoreWarnings } : {}) };
            }
            return {id,ok:false};
        }
        const trashFile = join(this.store.trashDir, match);
        const original = await readBytes(trashFile);
        if (original == null) return {id,ok:false};
        let raw;
        try { raw = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(original); }
        catch { return reject('ERR_RESTORE_ENCODING'); }
        if (!Buffer.from(raw,'utf8').equals(original)) return reject('ERR_RESTORE_ENCODING');
        const { parseStoredRecord } = await import('./frontmatter.js');
        let record;
        try { ({record} = parseStoredRecord(original,id,this.now())); }
        catch (error) { return reject(error.field==='id' ? 'ERR_RESTORE_ID_MISMATCH' : 'ERR_RESTORE_UNPARSEABLE'); }
        if (record.supersededBy || record.status === 'superseded') return {id, ok:false};
        const shard = this.shardFor(record.scope, record.project ?? undefined);
        const target = await readBytes(this.store.recordPath(shard,id));
        if (target !== null) {
            if (!target.equals(original)) return reject('ERR_RESTORE_TARGET_CONFLICT');
            return {id,ok:false}; // Already occupied. Preserve both copies.
        }
        if (await this.store.findRecord(id,true)) return reject('ERR_RESTORE_TARGET_CONFLICT');
        record.status = 'active';
        record.contentCommittedAt = Number.isFinite(record.contentCommittedAt)
            ? record.contentCommittedAt
            : (Number.isFinite(record.updated) ? record.updated : record.created);
        record.retiredAt = undefined;
        record.updated = this.now();
        const restoreWarnings = [];
        await this.applyRulePoolGate(record, record.project, restoreWarnings);
        await this.store.writeRecord(shard,record);
        await fs.unlink(trashFile);
        await this.store.audit({ ts: this.now(), kind: "restore", id });
        this.session.contextDirty = true;
        this.session.pendingReason = 'manual';
        this.index.invalidate();
        return { id, ok: true, ...(restoreWarnings.length ? { warnings: restoreWarnings } : {}) };
    }
    // ---------------------------------------------------------------- read side
    async search(opts) {
        noteDreamRead(this.store.home,'dreamReads');
        const retries=this.config.governance?.dreamReadRetryCount??4;
        const budget=this.config.governance?.dreamReadRetryBudgetMs??250;
        const deadline=performance.now()+budget;
        for(let attempt=0;;attempt++){
            try{return await this.searchOnce(opts);}catch(error){
                if(error?.code!=='DREAM_PUBLICATION_IN_FLIGHT')throw error;
                if(!attempt)noteDreamRead(this.store.home,'dreamRetried');
                const delay=Math.min(10*2**attempt,50);
                if(attempt>=retries || performance.now()+delay>deadline){noteDreamRead(this.store.home,'dreamExhausted');error.message='暂时不可用，记忆正在提交，请按原时点重试';throw error;}
                await new Promise(resolve=>setTimeout(resolve,delay));
                if(performance.now()>deadline){noteDreamRead(this.store.home,'dreamExhausted');error.message='暂时不可用，记忆正在提交，请按原时点重试';throw error;}
            }
        }
    }
    async searchOnce(opts) {
        const started = performance.now();
        const observer = opts?._onRetrievalCandidates;
        let observed;
        const searchOpts = typeof observer === 'function' ? {...opts,_onRetrievalCandidates:rows=>{ observed=rows; }} : opts;
        const result = this.config.readOnly || Number.isFinite(opts?._searchClock) || opts?.asOf !== undefined
            ? await stableRead(this.store, this.config.sharedDir, () => { observed=undefined; return this.retriever.search(searchOpts); },parseAsOfSafe(opts?.asOf,Infinity))
            : await this.retriever.search(searchOpts);
        if (observed) try { observer(observed); } catch { /* Observations are not inputs. */ }
        if (!this.config.readOnly) await this.autoFlushUsage();
        noteTiming(this.store.home, 'search', performance.now() - started);
        return result;
    }
    async read(id, opts = {}) {
        return stableRead(this.store,this.config.sharedDir,()=>this.retriever.read(id,opts),parseAsOfSafe(opts.asOf,Infinity));
    }
    async retire(opts) {
        writable(this.config);
        const { retire } = await import('./retire.js');
        return retire(this, opts);
    }
    async pendingAliases(options={}) { return (await import('./shadow-review.js')).confirmAlias(this,options); }
    async finishShadow(observations,events,complete) { return (await import('./shadow-review.js')).finishShadow(this,observations,events,complete); }
    async reviewHot(options={}) { return (await import('./hot-review.js')).reviewHot(this,options); }
    async resolveSuggestion(options) {
        writable(this.config);
        return (await import('./pending-suggestions.js')).resolveSuggestion(this.store.home,options,this.config);
    }
    async synthesize(opts = {}) {
        if(opts.apply || opts.commit) entryDisabled();
        const { synthesize } = await import('./synthesis.js');
        return synthesize(this, opts);
    }
    async consolidate(opts = {}) {
        writable(this.config);
        if (opts.dryRun) return this.consolidator.run(opts);
        return this.store.exclusive(() => this._consolidate(opts));
    }
    async _consolidate(opts = {}) {
        const report = await this.consolidator.run(opts);
        this.index.invalidate();
        this.invalidateContext();
        this.session.pendingReason = 'manual';
        return report;
    }
    async rebuildIndex() {
        writable(this.config);
        await this.index.rebuildAll();
    }
    async stats() {
        if(this.config.readOnly || committedView(this.store).active) return stableRead(this.store,this.config.sharedDir,()=>this._stats());
        return this.store.exclusive(() => this._stats());
    }
    async _stats() {
        const shards = await this.store.listShards(true);
        const shardStats = [];
        let totalBytes = 0;
        const sharedErrors = [];
        const shared = sharedRecords(this.config.sharedDir,false,this.store,sharedErrors);
        let privateUnreadable = 0;
        let duplicateCandidates = countDuplicateCandidates(shared);
        let orphanTotal = 0;
        const anchors = anchorCounts();
        let userActive = 0;
        let projectActive = 0;

        for (const shard of shards) {
            const {records,errors} = await this.store.readShard(shard,true);
            privateUnreadable += errors.length;
            let bytes = 0;
            for (const record of records)
                bytes += Buffer.byteLength(record.content, "utf8");
            totalBytes += bytes;
            const ids = new Set(records.map((r) => r.id));
            let orphans = 0;
            for (const record of records)
                for (const link of record.links)
                    if (!ids.has(link))
                        orphans++;
            orphanTotal += orphans;
            const activeRecords = records.filter((r) => r.status === "active");
            for (const record of activeRecords) anchors[anchorClass(record)]++;
            const active = activeRecords.length;
            if (shard.scope === "user")
                userActive += active;
            else
                projectActive += active;

            duplicateCandidates += countDuplicateCandidates(records);
            shardStats.push({
                name: shard.name,
                scope: shard.scope,
                total: records.length,
                active,
                superseded: records.filter((r) => r.status === "superseded").length,
                archived: records.filter((r) => r.status === "archived").length,
                pinned: records.filter((r) => r.pinned).length,
                bytes,
            });
        }
        const seq = await this.store.peekSeq();
        const manifest = await this.store.readManifest();
        const indexView=committedView(this.store);
        const selection = this.store.lexicalCacheFiles();
        const activeFiles = () => selection ? selection.files.map(e => e.file) : indexView.names(this.store.indexPath)
            .filter(n => !n.startsWith('.') && n.endsWith('.json') && n !== 'manifest.json').map(n => join(this.store.indexPath,n));
        let indexBuiltAt = 0;
        try {
            for (const file of activeFiles()) {
                if (indexView.active) continue;
                const stat = await fs.stat(file);
                if (stat.mtimeMs > indexBuiltAt)
                    indexBuiltAt = stat.mtimeMs;
            }
        }
        catch {
            indexBuiltAt = 0;
        }
        const governance = this.config.governance;
        const overBudget = userActive > (governance?.maxUserRecords ?? 500) ||
            projectActive > (governance?.maxProjectRecords ?? 3000);
        let indexSize = 0;
        try {
            const manifestFile = selection?.pointerFile ?? join(this.store.indexPath,'manifest.json');
            indexSize = Buffer.byteLength(indexView.optional(manifestFile) ?? '');
            for (const file of activeFiles()) indexSize += Buffer.byteLength(indexView.text(file));
        }
        catch {
            indexSize = 0;
        }
        const lastConsolidate = await this.lastAuditTs("consolidate");
        return {
            version: 1,
            home: this.store.home,
            project: this.project.id,
            shards: shardStats,
            ...(this.config.sharedDir ? {layers:{private:shardStats.reduce((n,s)=>n+s.total,0), shared:shared.length}} : {}),
            sourceReads: {complete: privateUnreadable + sharedErrors.length === 0, privateUnreadable, sharedUnreadable: sharedErrors.length},
            index: {
                seq,
                builtAt: indexBuiltAt || (manifest?.builtAt ?? 0),
                ...await freshness(this.store),
                residency: residencyStats(),
                sizeBytes: indexSize,
                overhead: totalBytes === 0 ? 0 : indexSize / totalBytes,
            },
            timings: timingSnapshot(this.store.home),
            health: {
                anchors,
                overBudget,
                duplicateCandidates,
                orphans: orphanTotal,
                lastConsolidate,
            },
            extraction: {
                pending: 0,
                failed: this.session.extractFailures,
                skipReasons: { ...this.session.extractSkips },
            },
        };
    }
    async lastAuditTs(kind) {
        const file = join(this.store.stateDir, "audit.jsonl");
        const raw = committedView(this.store).optional(file);
        if (!raw)
            return null;
        let last = null;
        for (const line of raw.split(/\r?\n/)) {
            if (!line.includes(`"kind":"${kind}"`))
                continue;
            try {
                const parsed = JSON.parse(line);
                if (typeof parsed.ts === "number")
                    last = parsed.ts;
            }
            catch {
                // ignore malformed lines
            }
        }
        return last;
    }
    /**
     * How many messages the newest completed (`status: "done"`) extraction for
     * this session already covered; `null` when none ever completed.
     *
     * This is the durable counterpart of the in-memory `extracted` flag: a
     * restarted process (or a resume catch-up) must not call the model again for
     * a journal prefix that was already extracted, but must still process turns
     * that happened after the last extraction.
     */
    // The legacy hashes have no description. Recover the write IDs attached to the
    // checkpoint using audit order (wall-clock timestamps can coincide).
    legacyWindowWrites(sessionId, batchKey) {
        const ids = new Set();
        const raw = committedView(this.store).optional(join(this.store.stateDir,'audit.jsonl'));
        let found = false;
        for (const line of (raw ?? '').trimEnd().split('\n').reverse()) {
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            if (row.kind === 'extract' && row.session === sessionId) {
                if (found) break;
                found = row.checkpoint?.batchKey === batchKey;
            } else if (found && row.kind === 'write' && row.id && (!row.session || row.session === sessionId)) {
                ids.add(row.id);
            }
        }
        return ids;
    }
    async extractCheckpoint(sessionId) {
        const raw=committedView(this.store).optional(join(this.store.stateDir,'audit.jsonl'));
        for(const line of (raw??'').trimEnd().split('\n').reverse()) {
            try {
                const row=JSON.parse(line);
                if(row.kind==='extract' && row.session===sessionId && row.checkpoint?.version===2)return row.checkpoint;
            } catch { /* tolerate incomplete advisory rows */ }
        }
        return null;
    }
    async extractedMessageCount(sessionId) {
        const file = join(this.store.stateDir, "audit.jsonl");
        const raw = committedView(this.store).optional(file);
        if (!raw)
            return null;
        let covered = null;
        for (const line of raw.split(/\r?\n/)) {
            if (!line)
                continue;
            try {
                const parsed = JSON.parse(line);
                if (parsed.kind !== "extract" || parsed.session !== sessionId)
                    continue;
                if ((parsed.status !== "done" && parsed.coverageStatus!=="done") || typeof parsed.messages !== "number")
                    continue;
                covered = covered === null ? parsed.messages : Math.max(covered, parsed.messages);
            }
            catch {
                // ignore malformed lines
            }
        }
        return covered;
    }
    /**
     * Read the authorized source window; sessions/ is only a redacted projection.
     */
    async readSessionJournal(sessionId = this.session.id, source) {
        return this.store.readSessionTranscript(this.config.harness, sessionId, source);
    }
    // ------------------------------------------------------------------ extract
    /**
     * Public extraction entry point. Every attempt — including every skip — is
     * persisted to `state/audit.jsonl` as `kind: "extract"` (ROADMAP N13), so a
     * silent no-op is impossible to miss when debugging an adapter.
     */
    async sessionEnd(input) {
        writable(this.config);
        let result, last;
        try {
            last = safeCheckpoint(await this.extractCheckpoint(input.sessionId ?? this.session.id));
            result = await this.sessionEndRecorded(input, last);
        }
        catch (error) {
            this.session.extractFailures++;
            result = { status: "failed", added: [], updated: [], merged: [], superseded: [], suggested: 0, skipped: 0, error: error.message };
        }
        const pendingCount = result.checkpoint?.pending.length ?? last?.pending.length ?? 0;
        result.pendingCount = pendingCount;
        Object.assign(result, windowExhaustion(result.checkpoint ?? (result.skipReason === 'supplement_exhausted' ? last : null)));
        if (pendingCount && result.status !== 'failed' && !result.errorCode) {
            // Coverage belongs to the checkpoint. A repeat reports the outstanding
            // work without committing a new checkpoint or calling the model again.
            if (!result.windowState) delete result.skipReason;
            result.status = 'failed';
            result.errorCode = 'ERR_EXTRACT_PENDING_UNRESOLVED';
            result.error = 'evidence pending for ' + pendingCount + ' candidate(s)';
        }
        try {
            await this.auditExtract(input, result);
            if (result.checkpoint) this.session.extracted = true;
        } catch (err) {
            this.session.extractFailures++;
            const {checkpoint, coverageStatus, pendingExpired, pendingExpiredBodyHashes, pendingSuperseded, invalidRetry, ...outcome} = result;
            return {...outcome, ...windowExhaustion(null), pendingCount:last?.pending.length ?? 0, status:'failed', errorCode:'ERR_EXTRACT_CHECKPOINT',
                error:'checkpoint persistence failed: ' + (err?.code ?? err?.message ?? 'unknown')};
        }
        return result;
    }
    async sessionEndRecorded(input, last) {
        writable(this.config);
        try {
            const messages = (input.messages ?? []).filter((message) => message.text && message.text.trim());
            // r2r3.15: a caller that can rebuild this window from its own durable
            // source (DSH: authorized raw transcript) opts in with sourceRebuildable,
            // and a window too short to extract then skips the journal rewrite and
            // usage flush. Without the flag the journal is appended exactly as before.
            if (input.sourceRebuildable && this.config.llm && !this.config.readOnly && this.config.write?.autoExtract && !input.skipExtract
                && messages.filter((message) => message.role === "user" && message.text.trim().length > 0).length < (this.config.write.minUserMessages ?? 3))
                return skip("too_few_messages");
            if (messages.length > 0 && this.config.harness !== 'dsh' && !input.sourceRebuildable) {
                await this.store.appendSession({
                    harness: this.config.harness,
                    sessionId: input.sessionId ?? this.session.id,
                    cwd: input.cwd ?? this.config.cwd,
                    messages,
                }).catch(() => {}); // Disposable projection; not an extraction checkpoint.
            }
            await this.autoFlushUsage();
            const write = this.config.write;
            if (this.config.readOnly)
                return skip("read_only");
            if (!write?.autoExtract)
                return skip("auto_extract_off");
            if (input.skipExtract)
                return skip("requested");
            // Cross-process idempotency: the audit trail is the durable record of
            // what was already extracted, and it stays authoritative even inside
            // one process — a long-lived caller may run sessionEnd repeatedly as
            // the session grows (checkpoint/compaction), and the newer turns must
            // still be extracted (N2 resume catch-up). The in-memory flag is only
            // a fallback for when the audit has no entry for this session.
            const sessionId = input.sessionId ?? this.session.id;
            const batchKey=sha256Hex(JSON.stringify([sessionId,messages.map(m=>[m.role,m.seq,m.text])]));
            const same=last?.batchKey===batchKey;
            const supplement=same && last.pending.length>0 && !last.supplemented;
            // Version 2 identifies a source window by its contents, even when the
            // bounded journal has slid forward without changing its length.
            if (last && same && !supplement) {
                const result = skip(last.pending.length ? 'supplement_exhausted' : 'already_extracted');
                return result;
            }
            const completedThrough = last ? null : await this.extractedMessageCount(sessionId);
            if (completedThrough !== null) {
                if (messages.length <= completedThrough && !supplement)
                    return skip("already_extracted");
            }
            else if (!last && this.session.extracted) {
                return skip("already_extracted");
            }
            if (!this.config.llm)
                return { status: "no_llm", added: [], updated: [], merged: [], superseded: [], suggested: 0, skipped: 0 };
            const realUserMessages = messages.filter((message) => message.role === "user" && message.text.trim().length > 0);
            if (realUserMessages.length < (write.minUserMessages ?? 3))
                return skip("too_few_messages");
            // A digest below the extraction floor is a normal no-op, not a silent
            // `done/added:0`: name the reason so the audit line is self-explanatory.
            if (buildDigest(messages).length < (write.minDigestChars ?? 500))
                return skip("digest_too_small");
            
            const prepared = input.prepareExtraction ? await input.prepareExtraction(messages) : messages;
            const extractionMessages = prepared.filter(m => this.session.coveredMessages?.get(m.seq) !== m.text);
            if (!extractionMessages.length) return skip('already_recorded');
            const existing = await this.existingRefs(buildDigest(extractionMessages, undefined, input.digestWindow));
            // The attempt owns its own deadline and abort channel, so a late
            // response can never be parsed or written after we stop waiting.
            const extractionResult = await runExtractionAttempt(this.config.llm, this.config, {
                messages: extractionMessages,
                digestWindow: input.digestWindow,
                requireVerifiedEvidence: input.requireVerifiedEvidence,
                sessionId,
                existing,
                evidenceOnly:supplement ? last.pending.map(({key,title,type,range})=>({key,title,type,range})) : undefined,
                projectName: this.project.name,
                date: this.session.date,
            });
            const { records: extracted, responseStatus, elapsedMs, maxTokens: usedMaxTokens, digestChars, model,
                promptSha256, promptSource, promptChars, promptVersion, promptAssetPath,
                legacyPromptIgnored, ignoredAssetSha256, ignoredAssetPath } = extractionResult;
            const cost = {
                ...(extractionResult.inputCount === undefined ? {} : {
                    inputCount: extractionResult.inputCount, passedCount: extractionResult.passedCount,
                    rejectionReasons: extractionResult.rejectionReasons,
                }),
                ...(elapsedMs === undefined ? {} : { elapsedMs }),
                ...(usedMaxTokens === undefined ? {} : { maxTokens: usedMaxTokens }),
                ...(digestChars === undefined ? {} : { digestChars }),
                ...(model === undefined ? {} : { model }),
                ...(promptSha256 === undefined ? {} : { promptSha256 }),
                ...(promptSource === undefined ? {} : { promptSource }),
                ...(promptChars === undefined ? {} : { promptChars }),
                ...(promptVersion === undefined ? {} : { promptVersion }),
                ...(promptAssetPath === undefined ? {} : { promptAssetPath }),
                ...(legacyPromptIgnored ? { legacyPromptIgnored: true, ignoredAssetSha256, ignoredAssetPath } : {}),
            };
            // A truncated payload is all-or-nothing: even when a JSON prefix parsed,
            // nothing is written, so a retry cannot double-write half a batch.
            const truncated = responseStatus === 'truncated';
            const added = [], updated = [], merged = [];
            const superseded = [];
            let skipped = 0, suggested = 0;
            const pending=new Map((last?.pending??[]).map(p=>[p.key,{...p,rounds:p.rounds+1}]));
            const priorKeys=new Set(pending.keys());
            const accepted=new Set(same?last.acceptedKeys:[]), evidenceErrors=[];
            const acceptedRecords = new Map((same ? last.acceptedRecords ?? [] : []).map(r => [r.id,r]));
            const windowIds = supplement ? (last.acceptedRecords ? new Set(acceptedRecords.keys()) : this.legacyWindowWrites(sessionId,batchKey)) : null;
            const seqs=extractionMessages.map(m=>m.seq).filter(Number.isSafeInteger);
            const range=seqs.length?[Math.min(...seqs),Math.max(...seqs)]:[0,extractionMessages.length-1];
            let pendingSuperseded=0;
            const pendingExpiredBodyHashes = [];
            const writeErrors = [];
            const ambiguousKeys = new Set();
            for (const [index,memory] of (truncated ? [] : extracted).entries()) {
                const title=normalizedTitle(memory.title);
                const titleHash=titleDigest(title);
                const bodyHash = sha256Hex(memory.content);
                const identity=sha256Hex(JSON.stringify([sessionId,range,memory.type,title,bodyHash]));
                const refs = evidenceRefs(memory.evidenceRefs);
                const coordinates = refs.map(ref => JSON.stringify([ref.session, ref.seq])).sort();
                // Legacy keys omit the description. Never trust them as proof of this claim;
                // the ordinary locked writer checks existing records and their actual coordinates.
                const acceptedKey = 'd1:' + sha256Hex(JSON.stringify([identity, memory.description, coordinates]));
                // The original source interval belongs to the slot. A growing
                // window can revisit it even when the candidate still lacks refs.
                const compatible = [...pending.values()].filter(slot => {
                    if (slot.type !== memory.type) return false;
                    // A peer in this response cannot corroborate a freshly rejected sibling.
                    if (refs.length && !priorKeys.has(slot.key)) return false;
                    if (refs.length) return refs.some(ref => ref.session === sessionId &&
                        ref.seq >= slot.range[0] && ref.seq <= slot.range[1]);
                    return slot.range[0] <= range[1] && range[0] <= slot.range[1];
                });
                // Immutable identity is the normalized-title digest; the stored
                // `title` is display-only and may already be masked.
                const exact = compatible.filter(slot => slot.titleHash !== undefined ? slot.titleHash === titleHash : slot.title === title);
                // 0.4.36 slots contain only a full-version hash. For those,
                // accept unchanged metadata or an explicit key; never guess a body.
                let matches;
                if (supplement && memory.pendingKey !== undefined) {
                    matches = compatible.filter(slot => slot.key === memory.pendingKey);
                } else {
                    matches = exact.filter(slot => slot.bodyHash !== undefined
                        ? slot.bodyHash === bodyHash
                        : slot.contentHash === sha256Hex(JSON.stringify([memory.title, memory.description, memory.content])));
                }
                if (matches.length > 1) {
                    for (const slot of matches) ambiguousKeys.add(slot.key);
                    skipped++;
                    continue;
                }
                const item = matches.length === 1 ? matches[0] : undefined;
                const historyOnly = !item && supplement && refs.length && (memory.pendingKey === undefined || priorKeys.has(memory.pendingKey));
                if(supplement && (accepted.has(acceptedKey) || (!item && !historyOnly))){skipped++;continue;}
                const key=item?.key??identity;
                if ((memory.confidence ?? 0.7) < (write.minConfidence ?? 0)) {
                    skipped++;
                    continue;
                }
                const scope = memory.scope === "user" || memory.type === "user" || memory.type === "feedback" ? (memory.scope ?? (memory.type === "user" ? "user" : "project")) : "project";
                try {

                    const result = await this.write({
                        [legacyReplay]: supplement && {ids:windowIds,historyOnly},
                        type: memory.type,
                        scope,
                        title: memory.title,
                        description: memory.description,
                        content: memory.content,
                        category: memory.category,
                        tags: memory.tags,
                        entities: memory.entities,
                        importance: memory.importance,
                        confidence: memory.confidence,
                        links: memory.links,
                        // Generated relations are advisory. Explicit confirmation belongs to write().
                        evidenceRefs: memory.evidenceRefs,
                        aliases: memory.aliases,
                        source: { harness: this.config.harness, session: input.sessionId ?? this.session.id, ts: this.now() },
                    });
                    // A legacy checkpoint only knows the fact identity. The locked writer
                    // compares the persisted coordinates; a replay must leave the slot open.
                    const sourceAdded = result.action === 'MERGE' ? result.sourceAdded : result.action !== 'SKIP' && refs.length > 0;
                    if (!item || sourceAdded) accepted.add(acceptedKey);
                    if (result.id && refs.length) {
                        const previous = acceptedRecords.get(result.id)?.coords ?? [];
                        acceptedRecords.set(result.id,{id:result.id,coords:[...new Set([...previous,...coordinates])].sort()});
                    }
                    // Strip one literal prefix on either side. Old slots store the raw full-tuple
                    // hash, so enumerate the possible original descriptions of the slot.
                    const prefix = 'Summary: ';
                    const raw = memory.description;
                    const bare = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
                    const hashWith = description => sha256Hex(JSON.stringify([memory.type,memory.title,description,memory.content]));
                    const ownsSlot = item?.claimHash
                        ? (!bare.startsWith(prefix) && item.claimHash === hashWith(bare)) || item.claimHash === hashWith(prefix + bare)
                        : !result.historicalEvidence;
                    if (item && ownsSlot && sourceAdded && pending.delete(item.key)) pendingSuperseded++;
                    if (result.suggestion) suggested++;
                    switch (result.action) {
                        case 'NEW': case 'LINK': added.push(result.id); break;
                        case 'UPDATE': updated.push(result.id); break;
                        case 'MERGE': merged.push(result.id); break;
                        case 'SKIP': skipped++; break;
                        // A SUPERSEDE is represented by its predecessor IDs below.
                    }
                    superseded.push(...result.superseded);
                }
                catch (err) {
                    if (err?.code==='ERR_EVIDENCE_REQUIRED') {
                        pending.set(key,{key,title:item?.title??redactText(memory.title),titleHash:item?.titleHash??titleHash,type:memory.type,range:item?.range??range,batchKey:item?.batchKey??batchKey,bodyHash:item?.bodyHash ?? bodyHash,summaryHash:item?.summaryHash ?? sha256Hex(memory.description.replace(/^Summary: /u, '')),claimHash:item?.claimHash ?? sha256Hex(JSON.stringify([memory.type,memory.title,memory.description,memory.content])),rounds:item?.rounds??1});
                        evidenceErrors.push({index,code:err.code});
                    } else writeErrors.push({index,code:err?.code ?? 'ERR_EXTRACT_WRITE'});
                }
            }

            if (truncated) {
                // Not a failure: the model answered, the answer was cut off. A later
                // run retries the same session because no `done` audit line exists.
                return { status: 'skipped', added, updated, merged, superseded, suggested, skipped, skipReason: 'truncated', parsedRecords: extractionResult.parsedRecords ?? 0, ...cost };
            }
            if (responseStatus !== 'ok') {
                this.session.extractFailures++;
                // Late/aborted responses are never written: extracted was empty.
                const invalid = responseStatus === 'all_invalid' ? {failureReason: 'all_invalid', errorCode: 'ERR_EXTRACT_ALL_INVALID'} : {};
                return { status: 'failed', added, updated, merged, superseded, suggested, skipped, error: 'extraction: ' + responseStatus, ...invalid, ...cost };
            }
            this.session.contextDirty = true;
            this.session.pendingReason = 'memory_write';
            if(writeErrors.length)return {status:'failed',writeErrors,errorCode:'ERR_EXTRACT_WRITE',error:'candidate write failed',added,updated,merged,superseded,suggested,skipped,...cost};
            for (const slot of last?.pending ?? []) if (ambiguousKeys.has(slot.key) && pending.has(slot.key)) pending.set(slot.key, slot);
            for (const key of priorKeys) {
                const slot = pending.get(key);
                if (slot?.rounds > 3) {
                    pendingExpiredBodyHashes.push(slot.bodyHash ?? null);
                    pending.delete(key);
                }
            }
            const pendingExpired = pendingExpiredBodyHashes.length;
            const rejected=evidenceErrors.length;
            return {status:rejected?'failed':'done',coverageStatus:'done',added,updated,merged,superseded,suggested,skipped,
                ...(rejected?{errorCode:'ERR_EVIDENCE_REQUIRED',error:'candidates queued for evidence'}:{}),
                rejectedNoEvidence:rejected,evidenceErrors,pendingSuperseded,pendingExpired,pendingExpiredBodyHashes,
                checkpoint:{version:2,batchKey,supplemented:!!supplement,pending:[...pending.values()],acceptedKeys:[...accepted],acceptedRecords:[...acceptedRecords.values()]},...cost};
        }
        catch (error) {
            // Keep measured fields for every attempted model call, even when
            // an unavailable adapter is classified as a skip for compatibility.
            const cost = {
                ...(error?.code ? { errorCode: error.code } : {}),
                ...(error?.providerFailure ? {providerFailure:error.providerFailure} : {}),
                ...(Number.isFinite(error?.elapsedMs) ? { elapsedMs: error.elapsedMs } : {}),
                ...(Number.isFinite(error?.maxTokens) ? { maxTokens: error.maxTokens } : {}),
                ...(Number.isFinite(error?.digestChars) ? { digestChars: error.digestChars } : {}),
                ...(typeof error?.model === 'string' ? { model: error.model } : {}),
                ...(typeof error?.promptSha256 === 'string' ? { promptSha256: error.promptSha256 } : {}),
                ...(typeof error?.promptSource === 'string' ? { promptSource: error.promptSource } : {}),
                ...(Number.isSafeInteger(error?.promptChars) ? { promptChars: error.promptChars } : {}),
                ...(Number.isSafeInteger(error?.promptVersion) ? { promptVersion: error.promptVersion } : {}),
                ...(typeof error?.promptAssetPath === 'string' ? { promptAssetPath: error.promptAssetPath } : {}),
                ...(error?.legacyPromptIgnored ? { legacyPromptIgnored: true, ignoredAssetSha256: error.ignoredAssetSha256, ignoredAssetPath: error.ignoredAssetPath } : {}),
            };
            if (error?.code === "UNKNOWN_PROVIDER")
                return { ...skip(`unknown_provider: ${error.message}`), ...cost };
            this.session.extractFailures++;
            return {
                status: "failed",
                added: [], updated: [], merged: [],
                superseded: [],
                suggested: 0, skipped: 0,
                error: error.message,
                ...cost,
            };
        }
        function skip(reason) {
            return { status: "skipped", added: [], updated: [], merged: [], superseded: [], suggested: 0, skipped: 0, skipReason: reason };
        }
    }
    /**
     * A row carrying a checkpoint commits coverage. Other rows are advisory.
     */
    async auditExtract(input, result) {
        if(this.config.readOnly) return;
        const messages = (input.messages ?? []).filter((message) => message.text && message.text.trim());
        try {
            await this.store.audit({
                ts: this.now(),
                kind: "extract",
                harness: this.config.harness,
                session: input.sessionId ?? this.session.id,
                status: result.status,
                pendingCount: result.pendingCount,
                ...(result.writeErrors ? {writeErrors:result.writeErrors} : {}),
                ...(result.providerFailure ? {providerFailure:result.providerFailure} : {}),
                ...(result.pendingExpiredBodyHashes ? {pendingExpiredBodyHashes:result.pendingExpiredBodyHashes} : {}),
                ...(result.skipReason ? { reason: result.skipReason } : {}),
                windowState:result.windowState, retryCondition:result.retryCondition,
                ...(result.error ? { error: result.error } : {}),
                ...(result.checkpoint ? {coverageStatus:result.coverageStatus,pendingExpired:result.pendingExpired,pendingSuperseded:result.pendingSuperseded,checkpoint:result.checkpoint,rejectedNoEvidence:result.rejectedNoEvidence,evidenceErrors:result.evidenceErrors} : {}),
                ...(result.errorCode ? { errorCode: result.errorCode } : {}),
                ...(result.failureReason ? { failureReason: result.failureReason } : {}),
                ...(result.invalidRetry ? { invalidRetry: result.invalidRetry } : {}),
                ...(result.inputCount === undefined ? {} : {
                    inputCount: result.inputCount, passedCount: result.passedCount, rejectionReasons: result.rejectionReasons,
                }),
                ...(result.parsedRecords === undefined ? {} : { parsedRecords: result.parsedRecords }),
                ...(result.elapsedMs === undefined ? {} : { elapsedMs: result.elapsedMs }),
                ...(result.maxTokens === undefined ? {} : { maxTokens: result.maxTokens }),
                ...(result.digestChars === undefined ? {} : { digestChars: result.digestChars }),
                ...(result.model ? { model: result.model } : {}),
                ...(result.promptSha256 ? { promptSha256: result.promptSha256 } : {}),
                ...(result.promptSource ? { promptSource: result.promptSource } : {}),
                ...(result.promptChars === undefined ? {} : { promptChars: result.promptChars }),
                ...(result.promptVersion === undefined ? {} : { promptVersion: result.promptVersion }),
                ...(result.promptAssetPath ? { promptAssetPath: result.promptAssetPath } : {}),
                ...(result.legacyPromptIgnored ? { legacyPromptIgnored: true, ignoredAssetSha256: result.ignoredAssetSha256, ignoredAssetPath: result.ignoredAssetPath } : {}),
                added: result.added.length,
                updated: result.updated.length,
                merged: result.merged.length,
                suggested: result.suggested,
                superseded: result.superseded.length,
                skipped: result.skipped,
                messages: messages.length,
                userMessages: messages.filter((message) => message.role === "user").length,
            });
        }
        catch (err) {
            if (result.checkpoint || result.invalidRetry) throw err;
        }
    }
    async existingRefs(digest) {
        const terms = new Set(tokenize(digest, { query: true, stopwords: true }));
        const shard = this.shardFor("project", this.project.id);
        const { records } = await this.store.readShard(shard);
        return records
            .filter((record) => record.status === "active" && !record.sensitive)
            .map(record => {
                const words = new Set(tokenize([record.title, ...(record.entities ?? []), ...(record.aliases ?? [])].join(' '), {query:true, stopwords:true}));
                return {record, score: [...words].filter(term => terms.has(term)).length};
            })
            .filter(hit => hit.score > 0).sort((a,b) => b.score - a.score)
            .slice(0, 8).map(hit => hit.record)
            .map((record) => ({ id: record.id, title: record.title, type: record.type, description: record.description }));
    }
    // ------------------------------------------------------------------- close
    async close() {
        this.index.close();
        await this.autoFlushUsage();
        this.retriever.pendingUsageUpdates().clear();
    }
    async autoFlushUsage() {
        if(this.config.readOnly || committedView(this.store).active) return;
        const updates = this.retriever.pendingUsageUpdates();
        if (updates.size === 0)
            return;
        try {
            await this.store.saveUsage(updates);
        }
        catch {
            // usage counters are advisory
        }
        finally {
            this.retriever.resetUsage();
        }
    }
    // ------------------------------------------------------------------ helpers
    shardFor(scope, projectId) {
        if (this.config.sharedDir && projectId && projectId !== this.project.id) throw Error("cannot target another workspace project");
        return scope === "user" ? { scope: "user", name: "user" } : { scope: "project", project: projectId ?? this.project.id, name: projectId ?? this.project.id };
    }
    async resolveProjectId(query) {
        if (query === this.project.id)
            return query;
        const known = await findProject(this.store.home, query);
        if (known)
            return known.id;
        // An unknown project would land in a sanitized shard that no later
        // session can see: the read side maps cwd -> projectId exclusively
        // through the projects.json registry, so unregistered shards are silent
        // data loss. Fail loudly and list the acceptable values instead.
        const registry = await loadProjects(this.store.home);
        const knownList = Object.values(registry.projects)
            .map((p) => `${p.id} (${p.name})`)
            .join(", ");
        throw new Error(`unknown project "${query}" — omit project to store against the current project, or use a registered id, name or path (${knownList || "registry is empty"})`);
    }
    /** Import replay path: tolerate legacy project names with a sanitized shard. */
    async resolveProjectIdLoose(query) {
        if (query === this.project.id)
            return query;
        const known = await findProject(this.store.home, query);
        return known?.id ?? sanitizeFilePart(query);
    }
    loadSynonyms() {
        if (this.synonyms)
            return this.synonyms;
        const map = new Map();
        const addGroup = (group) => {
            const cleaned = uniqueStrings(group);
            if (cleaned.length < 2)
                return;
            for (const item of cleaned) {
                const key = item.toLowerCase();
                const list = map.get(key) ?? [];
                for (const other of cleaned)
                    if (other.toLowerCase() !== key)
                        list.push(other);
                map.set(key, uniqueStrings(list));
            }
        };
        for (const group of DEFAULT_SYNONYMS)
            addGroup(group);
        try {
            // Every data/synonyms.<lang>.txt discovered: the <home> copy of a filename
            // overrides the shipped default of the same name, and all languages merge.
            for (const group of loadSynonymGroups(this.store.home).groups)
                addGroup(group);
        }
        catch {
            // optional data files
        }
        this.synonyms = map;
        return map;
    }
}
function resolveScope(input, currentProject) {
    void currentProject;
    if (input.scope === "user" || input.scope === "project")
        return input.scope;
    return input.type === "user" ? "user" : "project";
}

async function resolveExplicitProject(home, query, cwd) {
    const known = await findProject(home, query);
    if (known) {
        return { id: known.id, slug: known.slug, name: known.name, key: `explicit:${known.id}`, root: known.paths[0] ?? cwd };
    }
    // Unknown query: derive a path-safe identity so a hostile project string
    // cannot escape <home> through shard directory names. The human-readable
    // name keeps the original query; id/slug/key must be file-safe.
    const safe = sanitizeFilePart(query);
    return { id: safe, slug: safe, name: query, key: `explicit:${safe}`, root: cwd };
}
function defaultImportance(type) {
    switch (type) {
        case "user":
            return 8;
        case "feedback":
            return 7;
        case "reference":
            return 5;
        default:
            return 6;
    }
}
function defaultConfidence(type) {
    return type === "user" ? 0.9 : 0.75;
}
function isConstraintType(type) {
    return type === "user";
}
function clampNumber(value, min, max) {
    if (!Number.isFinite(value))
        return min;
    return Math.min(max, Math.max(min, value));
}
function uniqueStrings(values) {
    return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}
function parseObservedAt(content) {
    const match = /(?:Observed|观察日期|日期)[:：]\s*(\d{4}-\d{2}-\d{2})/.exec(content);
    if (!match)
        return null;
    const ts = Date.parse(`${match[1]}T12:00:00Z`);
    return Number.isFinite(ts) ? ts : null;
}
export function countDuplicateCandidates(records) {
    const titles = new Map(), descriptions = new Map(), both = new Map();
    function previous(map,key) {
        if (!key) return 0;
        const count = map.get(key) ?? 0;
        map.set(key,count+1);
        return count;
    }
    let pairs=0;
    for (const record of records) if (record.status==='active') {
        pairs += previous(titles,record.title) + previous(descriptions,record.description);
        if (record.title && record.description) pairs -= previous(both,JSON.stringify([record.title,record.description]));
    }
    return pairs;
}
function requireEvidence(input) {
    if (!evidenceRefs(input.evidenceRefs).length && !validException(input.anchorException))
        throw Object.assign(new Error('ERR_EVIDENCE_REQUIRED: supply evidenceRefs or an explicit anchorException'), {code:'ERR_EVIDENCE_REQUIRED'});
}
//# sourceMappingURL=harnmem.js.map