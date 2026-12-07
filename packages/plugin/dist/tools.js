/**
 * The five model-facing tools (08 §5). Every tool is a thin wrapper over the
 * core engine — no retrieval logic lives in this package. Registration failures
 * degrade the adapter to "injection only" (the plugin must never break a turn).
 *
 * Names carry a configurable prefix (default `harnmem_`) because the bare
 * `memory_*` names collide with `dsh-auto-memory`, which registers first and
 * silently wins: the model then writes into auto-memory instead of HarnMem
 * (docs/research/dsh-write-silence-2026-10-23.md §2.1).
 */
import { searchObservation, observeRead, observeWrite } from './shadow-session.js';
import {rawCandidates,readRawPage,rawSearchHealth} from './raw-channel.js';
import {packCandidates} from './search-fusion.js';
import { prepareQueryEvidence, finishQueryEvidence } from './query-evidence.js';
import { fixedSearchWire, inspectWireDelivery } from './main-search-wire.js';
import {renderRawStatus} from './raw-status.js';
import { validateRefs, auditMemory, evidenceReport, noteSourceReader } from "./archive.js";
import { dream } from "./dream.js";
import { redactRawText } from "./redaction.js";
import { errorMessage } from "./snapshot.js";
import { selectFold, personalFact, cutSafe } from "./search-fold.js";
const ANCHOR_REASONS = ['seed', 'preference', 'external', 'general'];
function anchorHint(state) {
    const seqs = [...new Set((state?.digest.snapshot() ?? []).map(m => m.seq).filter(n => Number.isSafeInteger(n) && n >= 0))].slice(-5);
    const session = state?.sessionId;
    const sample = seqs.length ? '最近可用 seq：' + seqs.join(', ') + '。坐标格式：' + JSON.stringify([{session,seq:seqs.at(-1)}]) : '本会话摘要暂无可用 seq';
    return sample + '。请选支持本条内容的事件，[turn 1234] 中的 1234 就是 seq。确无坐标时传 evidenceRefs: [] 和 anchorException（' + ANCHOR_REASONS.join(' | ') + '）。';
}
function parameterDefinitions(parameters) {
    const out = {};
    for (const [name, parameter] of Object.entries(parameters))
        out[name] = parameter;
    return out;
}
function asString(value) {
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
function asNumber(value) {
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
        return Number(value);
    return undefined;
}
function asBoolean(value) {
    return typeof value === "boolean" ? value : undefined;
}
function asStringArray(value) {
    if (!Array.isArray(value))
        return undefined;
    const out = value.filter((item) => typeof item === "string" && item.trim() !== "");
    return out.length > 0 ? out : undefined;
}
const MEMORY_TYPES = ["user", "feedback", "project", "reference"];
function formatTimestamp(value) {
    if (typeof value !== "number" || !Number.isFinite(value))
        return "?";
    return new Date(value).toISOString().slice(0, 10);
}
const BUDGET_FLOOR = 60;
/** Legacy rendering is kept verbatim for non-folded and oversized requests. */
function renderLegacy(result, readTool = "harnmem_read", searchContentBudget = 0, searchFirstContentLimit = 8192) {
    let rem = searchContentBudget;
    const snippetOf = (hit, rank) => {
        if (searchContentBudget === 0) return hit.snippet;
        // C in B3000 receives already-squeezed text: there is only one line.
        if (rank > 0 && rem <= 0) return "";
        const body = (hit.content ?? "").replace(/\s+/g, " ").trim();
        if (rank === 0 && searchFirstContentLimit > 0 && body.length > searchFirstContentLimit) {
            // C operates on squeezed text. Count the ellipsis and keep surrogate pairs intact.
            let end = searchFirstContentLimit - 1;
            if (end && /[\uD800-\uDBFF]/u.test(body[end - 1]) && /[\uDC00-\uDFFF]/u.test(body[end])) end--;
            const prefix = searchFirstContentLimit < BUDGET_FLOOR || body.startsWith("#") || body.startsWith("---") ? "" : body.slice(0, end) + "…";
            rem -= prefix.length;
            return prefix;
        }
        if (rank === 0 || body.length <= rem) {
            rem -= body.length;
            return body;
        }
        const limit = rem;
        rem = 0;
        // extractSnippetC skips a line starting with a heading or separator.
        if (limit < BUDGET_FLOOR || body.startsWith("#") || body.startsWith("---")) return "";
        return body.slice(0, limit - 1) + "…";
    };
    const payload = {
        query: result.query,
        total: result.total,
        ...(result.lowConfidence ? { warning: "低置信：以下结果与查询相关度低，可能无关", lowConfidence: true } : {}),
        results: result.results.map((hit, rank) => {
            if (hit.sensitive && !('description' in hit)) return {id: hit.id, title: hit.title, sensitive: true};
            const snippet = snippetOf(hit, rank);
            return {
            ...(hit.sensitive ? {sensitive: true} : {}),
            id: hit.id,
            type: hit.type,
            pool: hit.pool,
            scope: hit.scope,
            title: hit.title,
            description: briefDescription(hit.description),
            ...(snippet ? { snippet } : {}),
            ...(hit.pinned ? { pinned: true } : {}),
            ...(hit.status !== "active" ? { status: hit.status } : {}),
            ...(hit.historical ? { historical: true } : {}),
            ...(hit.dateLabel ? { dateLabel: hit.dateLabel } : {}),
            };
        }),
        hint: `需要全文用 ${readTool}(id)`,
    };
    if (result.abstained && !result.lowConfidence)
        return JSON.stringify({ query: result.query, total: 0, results: [], abstained: true, lowConfidence: false, hint: "no memory is confident enough; fall back to normal reasoning" });
    return JSON.stringify(payload);
}

function briefDescription(text) {
    if (!text || text.length <= 60) return text;
    return cutSafe(text,59) + '…';
}
export function renderSearch(result, readTool = "harnmem_read", searchContentBudget = 0, searchFirstContentLimit = 8192, searchFold = true) {
    const limit = result.requestedLimit ?? result.results.length;
    const legacy = () => renderLegacy({...result, results: result.results.slice(0, limit)}, readTool, searchContentBudget, searchFirstContentLimit);
    if (!searchFold) return legacy();
    const {results, folded} = selectFold(result.results, result.query, limit);
    if (!folded || (result.abstained && !result.lowConfidence)) return legacy();
    const base = {query: result.query, total: result.total, ...(result.lowConfidence ? {warning: "低置信：以下结果与查询相关度低，可能无关", lowConfidence: true} : {}), results: [], hint: `需要全文用 ${readTool}(id)`};
    const serialize = rows => JSON.stringify({...base, results: rows});
    const rowFor = (hit, snippet) => hit.sensitive && !('description' in hit) ? {id: hit.id, title: hit.title, sensitive: true} : {
        ...(hit.sensitive ? {sensitive:true} : {}), id:hit.id, type:hit.type, pool:hit.pool, scope:hit.scope, title:hit.title, description:briefDescription(hit.description),
        ...(snippet ? {snippet} : {}), ...(hit.pinned ? {pinned:true} : {}), ...(hit.status !== 'active' ? {status:hit.status} : {}),
        ...(hit.historical ? {historical:true} : {}), ...(hit.dateLabel ? {dateLabel:hit.dateLabel} : {})
    };
    const cap = 4400;
    const rows = [];
    for (const hit of results) {
        const body = (hit.content ?? '').replace(/\s+/g, ' ').trim();
        const first = rows.length === 0;
        let snippet = first && body.length > 1500 ? (body.startsWith('#') || body.startsWith('---') ? '' : cutSafe(body, 1499) + '…') : body;
        let row = rowFor(hit, snippet);
        if (serialize([...rows, row]).length > cap) {
            if (!first) break;
            if (serialize([rowFor(hit, '')]).length > cap) return legacy();
            let lo = 0, hi = Math.min(body.length, 1499);
            const prefix = n => n ? cutSafe(body, n) + '…' : '';
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (serialize([rowFor(hit, prefix(mid))]).length <= cap) lo = mid;
                else hi = mid - 1;
            }
            row = rowFor(hit, prefix(lo));
        }
        rows.push(row);
    }
    return serialize(rows);
}
function renderWrite(id, action, superseded) {
    switch (action) {
        case "SKIP":
            return `already exists ${id} (SKIP)`;
        case "MERGE":
            return `merged into ${id} (MERGE)`;
        case "SUPERSEDE":
            return superseded && superseded.length > 0 ? `superseded ${superseded.join(", ")} —${id}` : `superseded by ${id}`;
        case "LINK":
            return `stored ${id} (LINK)`;
        case "NEW":
        default:
            return `stored ${id} (NEW)`;
    }
}
function renderRecord(record, backlinks, historyCount, historical, readTool = "harnmem_read") {
    const lines = [];
    const title = asString(record["title"]) ?? "?";
    const header = `[${String(record["type"])}${record["category"] ? `/${String(record["category"])}` : ""}] ${title} (${String(record["id"])})`;
    lines.push(header + (historical ? " (historical)" : ""));
    if (record["description"])
        lines.push(`description: ${String(record["description"])}`);
    const refs = record.evidenceRefs ?? [];
    lines.push(`evidenceRefs: ${JSON.stringify(refs)}`);
    if (record.anchorException) lines.push(`anchorException: ${record.anchorException}`);
    if (!refs.length) lines.push("证据：待核");
    const meta = [];
    meta.push(`pool=${record.pool}`);
    meta.push(`scope=${String(record["scope"])}`);
    if (record["project"])
        meta.push(`project=${String(record["project"])}`);
    if (record["importance"] !== undefined)
        meta.push(`importance=${String(record["importance"])}`);
    if (record["pinned"])
        meta.push("pinned");
    if (record["status"] && record["status"] !== "active")
        meta.push(`status=${String(record["status"])}`);
    meta.push(`created=${formatTimestamp(record["created"])}`);
    meta.push(`updated=${formatTimestamp(record["updated"])}`);
    const tags = Array.isArray(record["tags"]) ? record["tags"].map(String) : [];
    if (tags.length > 0)
        meta.push(`tags=${tags.join(",")}`);
    lines.push(meta.join(" "));
    if (record["supersededBy"])
        lines.push(`superseded_by: ${String(record["supersededBy"])}`);
    if (record["validTo"] !== undefined && record["validTo"] !== null) {
        lines.push(`valid: ${formatTimestamp(record["validFrom"])} —${formatTimestamp(record["validTo"])}`);
    }
    const content = asString(record["content"]);
    if (content) {
        lines.push("", content);
    }
    if (backlinks.length > 0)
        lines.push("", `backlinks: ${backlinks.join(", ")}`);
    if (historyCount > 0)
        lines.push(`history: ${historyCount} older version(s); call ${readTool}(id, include_history=true)`);
    return lines.join("\n");
}
/**
 * Evidence block for harnmem_read: one line per stored coordinate plus any
 * on-demand window requested for this call. Text arrives already clipped and
 * already denied where the archive or project authority forbids it, so this
 * renderer never re-reads a file and never widens what resolveEvidence granted.
 */
function renderEvidence(report, readTool, header) {
    if (!report || !Array.isArray(report.refs) || !report.refs.length) return [];
    const lines = ["", header ?? (report.memorySensitive
        ? "evidence: location only (this memory is sensitive; texts are withheld)"
        : "evidence: location only; call " + readTool + "(evidence_refs=[{session,seq}]) for the original text")];
    for (const row of report.refs) {
        const where = row.session + "#" + row.seq;
        const flags = [row.source ?? "none"];
        if (row.sensitive) flags.push("sensitive");
        if (row.textDenied) flags.push("text:" + row.textDenied);
        lines.push("- " + where + " " + row.status + " [" + flags.join(" ") + "]");
        if (typeof row.text === "string" && row.text) lines.push("    " + row.text.replace(/\n/g, "\n    "));
        else if (row.status === "located" && row.textDenied === null) lines.push("    (this event carries no message text)");
        // Reasoning is the same material as the body: it appears only when the
        // body appears, and it is labelled so a reader can tell it apart.
        if (typeof row.reasoning === "string" && row.reasoning)
            lines.push("    reasoning: " + row.reasoning.replace(/\n/g, "\n    "));
    }
    return lines;
}

import {dreamHealth,formatDream} from './dream-health.js';
function renderStatus(stats) {
    const t = stats.timings;
    const ms = value => value == null ? '—' : value + ' ms';
    const shards = stats.shards.map((shard) => `${shard.name}: ${shard.active} active / ${shard.total} total, ${shard.pinned} pinned`);
    const lines = [
        `harnmem ${stats.version} · home ${stats.home} · project ${stats.project ?? "(none)"}`,
        ...(stats.layers ? ['private: '+stats.layers.private+' total', 'shared: '+stats.layers.shared+' total'] : []),
        ...(stats.sourceReads?.complete === false ? [
            'source stats incomplete: counts cover readable records only (privateUnreadable='+stats.sourceReads.privateUnreadable+' sharedUnreadable='+stats.sourceReads.sharedUnreadable+')',
        ] : []),
        ...shards,
        ...(t ? [`search P50=${ms(t.searchP50Ms)} P95=${ms(t.searchP95Ms)} (n=${t.searchSamples}); last shard cold load=${ms(t.lastIndexColdLoadMs)}, rebuild=${ms(t.lastIndexRebuildMs)}`] : []),
        `index seq=${stats.index.seq} size=${stats.index.sizeBytes}B stale=${stats.index.stale} (manifest=${stats.index.manifestStale}, shard=${stats.index.shardStale}, content=${stats.index.contentStale})`,
        `anchors (active): anchored=${stats.health.anchors.anchored} exception=${stats.health.anchors.exception} legacy=${stats.health.anchors.legacy} missing=${stats.health.anchors.missing}`,
        `health: overBudget=${stats.health.overBudget} duplicates=${stats.health.duplicateCandidates} orphans=${stats.health.orphans}` +
            (stats.health.lastConsolidate ? ` lastConsolidate=${formatTimestamp(stats.health.lastConsolidate)}` : ""),
        `extraction: pending=${stats.extraction.pending} failed=${stats.extraction.failed}` +
            (Object.keys(stats.extraction.skipReasons).length > 0 ? ` skips=${JSON.stringify(stats.extraction.skipReasons)}` : ""),
    ];
    return lines.join("\n");
}
/** Tool suffixes in registration order; the prefix comes from user config. */
export const TOOL_SUFFIXES = ["write", "search", "read", "forget", "restore", "retire", "status", "dream", "audit", "consolidate"];
/** Concrete tool names for one prefix. */
export function toolNames(prefix) {
    return TOOL_SUFFIXES.map((suffix) => `${prefix}${suffix}`);
}
/** Resolve the session for a tool call, booting it if the host skipped `agent/created`. */
async function stateFor(deps, exec) {
    const agent = exec.agent;
    if (!agent)
        return null;
    let state = deps.sessions.forAgent(agent);
    if (!state) {
        try {
            state = await deps.sessions.attach(agent, "session_start");
        }
        catch (err) {
            deps.log.warn("tool.sessionUnavailable", { error: errorMessage(err) });
            return null;
        }
    }
    return state;
}
async function engineFor(deps, exec) {
    const state = await stateFor(deps, exec);
    if (!state)
        return { state: null, engine: null };
    const engine = await deps.sessions.requireEngine(state);
    return { state, engine };
}
function unavailable(tool) {
    return `${tool}: harnmem is unavailable in this session (engine could not be opened); no data was changed`;
}
function boundedRead(text) {
    if (Buffer.byteLength(text) <= 8000) return text;
    const suffix = '\n[回读已截断，后续内容未展示]';
    let remaining = 8000 - Buffer.byteLength(suffix), end = 0;
    for (const point of text) {
        remaining -= Buffer.byteLength(point);
        if (remaining < 0) break;
        end += point.length;
    }
    return text.slice(0,end) + suffix;
}

export async function registerTools(deps) {
    // The host's `defineTool` validates the definition. Published rc builds use a
    // stricter schema than the running 0.2.1 host (auto-memory's shipped code uses
    // the same loose `parameters`/`output` shape as below), so a rejection falls
    // back to the raw definition instead of losing the tool.
    let hostDefineTool = null;
    try {
        const mod = await import("@deepseek-ai/dsh-tools");
        const candidate = typeof mod === "object" && mod !== null ? mod.defineTool : undefined;
        hostDefineTool = typeof candidate === "function" ? candidate : null;
    }
    catch {
        // Host package absent (unit tests / non-DSH): identity definition still
        // carries the same fields, registration degrades to "injection only" if
        // the host rejects it.
        hostDefineTool = null;
    }
    const define = (definition) => {
        if (!hostDefineTool)
            return definition;
        try {
            return hostDefineTool(definition);
        }
        catch (err) {
            deps.log.debug("defineTool.fallback", { tool: definition.name, error: errorMessage(err) });
            return definition;
        }
    };
    /** Concrete name of one tool for this install (prefix comes from settings). */
    const t = (suffix) => `${deps.toolPrefix}${suffix}`;
    /**
     * Every tool returns one plain string. The host's `defineTool` (0.2.x) requires
     * `output.render` to build the tool card, so declare a string schema plus a
     * text renderer. Tools registered by rc builds that reject this shape fall back
     * to the raw definition (see `define` above).
     */
    const stringOutput = {
        schema: { type: "string" },
        render: (_args, value) => [
            { type: "text", text: typeof value === "string" ? value : JSON.stringify(value) },
        ],
    };
    const definitions = [
        define({name:t('restore'),output:stringOutput,description:'Restore one local memory by ID.',parameters:{id:{type:'string',required:true}},
            async execute(args,exec){const {engine,state}=await engineFor(deps,exec);if(!engine)return unavailable(t('restore'));
                if(state?.readOnly || engine.config?.readOnly)return 'read-only';
                try {const result=await engine.restore(args.id); if(result.ok && state)await deps.sessions.refreshAfterMutation(state);return JSON.stringify(result);}
                catch(err){return t('restore')+' failed: '+errorMessage(err);}}}),
        define({ name: t('consolidate'), output: stringOutput,
            description: 'Synthesize related active memories in one scope. Defaults to preview in this project. Set refresh=true to regenerate a cached preview. Manual submission is disabled.',
            parameters: {scope:{type:'string',enum:['user','project']},limit:{type:'integer'},apply:{type:'boolean'},only:{type:'array',items:{type:'string'}},includePinned:{type:'boolean'},refresh:{type:'boolean'}},
            async execute(args, exec) {
                const {engine,state} = await engineFor(deps,exec);
                if (!engine) return unavailable(t('consolidate'));
                if (args.apply || args.commit) throw Object.assign(Error('该入口已停用'), {code:'ERR_ENTRY_DISABLED'});
                try { return JSON.stringify(await engine.synthesize(args)); }
                catch (err) { return t('consolidate')+' failed: '+errorMessage(err); }
            },
        }),
        define({name:t('retire'),output:stringOutput,
            description:'Archive an active record or supersede it with an existing active record in the same shard. Preview by default. Supply dryRun=false to commit.',
            parameters:{action:{type:'string',enum:['archive','supersedeTo'],required:true},id:{type:'string',required:true},targetId:{type:'string'},reason:{type:'string',required:true},dryRun:{type:'boolean'}},
            async execute(args,exec){const {engine,state}=await engineFor(deps,exec);if(!engine)return unavailable(t('retire'));
                if(state?.readOnly || engine.config?.readOnly)return 'read-only';
                try{return JSON.stringify(await engine.retire(args));}catch(err){return t('retire')+' failed: '+errorMessage(err);}}
        }),
        define({ name: t('dream'), output: stringOutput,
            description: 'List fresh memory candidates. hours/limit/scope apply to the fresh scan. includeAuto recovers unjudged auto-dream receipts verified against authorized events. Alternatively judge one receipt as stored or dropped. Hot and alias reviews preview by default. To commit one reviewed change, provide its id, action or alias and apply:true.',
            parameters: {
                hours: {type:'number'}, limit: {type:'integer'}, scope: {type:'string', enum:['user','project','all']},
                aliasReview:{type:'object',additionalProperties:false,properties:{id:{type:'string'},alias:{type:'string'},apply:{type:'boolean'}}},
                hotReview: {type:'object',additionalProperties:false,properties:{id:{type:'string'},action:{type:'string',enum:['retire','set-validTo','rewrite-then-supersede']},apply:{type:'boolean'},validTo:{type:'integer'},title:{type:'string'},description:{type:'string'},content:{type:'string'}}},
                includeAuto: {type:'boolean'},
                judge: {type:'object', additionalProperties:false, properties:{receipt:{type:'string', required:true}, verdict:{type:'string', required:true, enum:['stored','dropped']}, memoryId:{type:'string'}}},
            },
            async execute(args, exec) {
                const {engine, state} = await engineFor(deps, exec);
                if (!engine) return unavailable(t('dream'));
                if (state?.readOnly || engine.config?.readOnly) return 'read-only: reviewed state requires a root agent';
                try { return JSON.stringify(await dream(engine, args, undefined, undefined, session => deps.rawLayer?.blocked?.(session) === true || (session === state?.sessionId && state?.sensitive === true))); }
                catch (err) { return t('dream') + ' failed: ' + redactRawText(errorMessage(err)); }
            },
        }),
        define({ name: t('audit'), output: stringOutput,
            description: 'Compare one memory to its exact referenced archive events and two neighbors on each side; no semantic verdict.',
            parameters: {id: {type:'string', required:true}},
            async execute(args, exec) {
                const {state, engine} = await engineFor(deps, exec);
                if (!engine || !state) return unavailable(t('audit'));
                try {
                    const result = await engine.read(args.id);
                    if (!result) return 'no memory ' + args.id;
                    return JSON.stringify(await auditMemory(result.record, {
                        projectId: state?.projectId ?? null,
                        sessionId: state?.sessionId ?? null,
                        sensitive: state?.sensitive === true,
                    }));
                } catch (err) { return t('audit') + ' failed: ' + errorMessage(err); }
            },
        }),
        define({
            name: t("write"),
            output: stringOutput,
            description: `Store one durable HarnMem memory (preference, lesson, decision, project fact). Exact duplicates can merge. Inferred relations return NEW with a link and suggestion. Do NOT pass bare relation/relations fields; write relationships in content as a complete sentence with an exact wikilink ([[path:line]], [[session#seq]], or [[mem_id]]). If you confirm a revision, supply the proposalId and supersedes:[targetId]. For a merge suggestion keep both or merge manually. Use ${t("search")} to look for existing ids.`,
            parameters: {
                type: { type: "string", enum: MEMORY_TYPES, required: true, description: "user|feedback|project|reference" },
                category: { type: "string" },
                scope: { type: "string", enum: ["user", "project", "auto", "shared"], description: "Default private; explicitly shared publishes to all workspaces" },
                title: { type: "string", required: true, description: "short stable title, <=80 chars" },
                description: { type: "string", required: true, description: "one line, <=200 chars" },
                content: { type: "string", required: true, description: "full markdown body" },
                aliases: { type: "array", items: { type: "string" }, description: "Alternative user queries for this memory" },
                anchorException: { type: "string", enum: ANCHOR_REASONS, description: "Reason for empty evidenceRefs only: seed, preference, external or general." },
                evidenceRefs: {
                    type: "array",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            session: { type: "string", required: true },
                            seq: { type: "integer", required: true },
                        },
                    },
                    description: "Supporting {session,seq}. Copy seq from [turn N]; [] requires anchorException. The adapter checks external coordinates against DSH archives and retains unavailable coordinates as unverified.",
                },
                tags: { type: "array", items: { type: "string" } },
                entities: { type: "array", items: { type: "string" } },
                importance: { type: "number", description: "0..10" },
                triggers: {type:'array',items:{type:'string'},description:'Literal keyword, project path or tool name for conditional rule injection.'},
                pool: { type: "string", enum: ["rule", "profile"] },
                pinned: { type: "boolean" },
                validTo: { type: "integer", description:"Expiry in epoch milliseconds" },
                links: { type: "array", items: { type: "string" } },
                supersedes: { type: "array", items: { type: "string" } },
                proposalId: {type:"string"},
                sensitive: {type:"boolean"},
            },
            async execute(args, exec) {
                const { state, engine } = await engineFor(deps, exec);
                if (!engine)
                    return unavailable(t("write"));
                if(state?.readOnly || engine.config?.readOnly) return 'read-only';
                const title = asString(args["title"]);
                const description = asString(args["description"]);
                const content = asString(args["content"]);
                const type = asString(args["type"]);
                if (!type || !MEMORY_TYPES.includes(type) || !title || !description || !content) {
                    return `${t("write")}: type/title/description/content are required; nothing was stored`;
                }
                if (args.relation !== undefined || args.relations !== undefined) {
                    return `${t("write")}: ERR_BARE_RELATION_FORBIDDEN: bare relation/relations field is forbidden; express relationships in content as a complete sentence with an exact wikilink ([[path:line]], [[session#seq]], or [[mem_id]]); nothing was stored`;
                }
                let refs;
                try {
                    const coords = args.evidenceRefs ?? [];
                    if (!Array.isArray(coords)) throw Error('ERR_EVIDENCE_REQUIRED: evidenceRefs must be an array');
                    if (args.anchorException !== undefined && !ANCHOR_REASONS.includes(args.anchorException)) throw Error('ERR_EVIDENCE_REQUIRED: invalid anchorException');
                    if (!coords.length && !args.anchorException) throw Error('ERR_EVIDENCE_REQUIRED: empty evidenceRefs requires anchorException');
                    if (coords.length && args.anchorException) throw Error('coordinate and anchorException are mutually exclusive');
                    refs = await validateRefs(coords, state, deps.evidencePolicy);
                } catch (err) { return t('write') + ': ' + errorMessage(err) + '; nothing was stored. ' + anchorHint(state); }
                const scope = asString(args["scope"]);
                const input = {
                    type,
                    title,
                    description,
                    content,
                    evidenceRefs: refs,
                    validTo: args.validTo,
                    anchorException: args.anchorException,
                    aliases: asStringArray(args.aliases),
                    triggers: asStringArray(args.triggers),
                    ...(asString(args["category"]) ? { category: asString(args["category"]) } : {}),
                    ...(scope === "user" || scope === "project" || scope === "shared" ? { scope } : {}),
                    ...(asStringArray(args["tags"]) ? { tags: asStringArray(args["tags"]) } : {}),
                    ...(asStringArray(args["entities"]) ? { entities: asStringArray(args["entities"]) } : {}),
                    ...(asNumber(args["importance"]) !== undefined ? { importance: asNumber(args["importance"]) } : {}),
                    ...(args.pool !== undefined ? {pool: args.pool} : {}),
                    ...(asBoolean(args["pinned"]) !== undefined ? { pinned: asBoolean(args["pinned"]) } : {}),
                    ...(asStringArray(args["links"]) ? { links: asStringArray(args["links"]) } : {}),
                    supersedes: args.supersedes, proposalId: args.proposalId, sensitive: args.sensitive,
                    source: { harness: "dsh", session: state?.sessionId, ts: Date.now() },
                };
                try {
                    const result = await engine.write(input);
                    if(result.record) observeWrite(state,input,result.record);
                    if (state && result.record && result.action !== 'SKIP')
                        await deps.sessions.afterModelWrite(state, input);
                    const advice = result.suggestion;
                    const hint = advice ? '\nsuggestion ' + JSON.stringify(advice) + '\n' + (advice.kind === 'supersede'
                        ? '如果确认是修订，提交 ' + JSON.stringify({proposalId:result.id,supersedes:[advice.target]})
                        : '保留两条或人工合并。') : '';
                    const warn = Array.isArray(result.warnings) && result.warnings.length ? " ⚠ " + result.warnings.join("；") : "";
                    return renderWrite(result.id, result.action, result.superseded) + (scope === "shared" ? " [scope: shared]" : "") + hint + warn;
                }
                catch (err) {
                    return `${t("write")} failed: ${errorMessage(err)}`;
                }
            },
        }),
        define({
            name: t("search"),
            output: stringOutput,
            description: "Search persistent HarnMem memory (user + current project). Sensitive note hits never disclose note text. Exact details may be returned as separate, cited verbatim blocks. For current project searches, independently ranks permitted non-sensitive utterances as rawEvidence. Use rawCoordinates with raw_page to verify or continue a passage.",
            parameters: {
                query: { type: "string", required: true, description: "natural-language query; Chinese is matched by bigram" },
                limit: { type: "number" },
                scope: { type: "string", enum: ["user", "project", "all"] },
                include_archived: { type: "boolean" },
                as_of: { type: "string" },
                entity: { type: "string" },
                debug: { type: "boolean" },
            },
            async execute(args, exec) {
                const { state, engine } = await engineFor(deps, exec);
                if (!engine)
                    return unavailable(t("search"));
                const query = asString(args["query"]);
                if (!query)
                    return `${t("search")}: query is required`;
                const scopeValue = asString(args["scope"]);
                const requestedLimit = asNumber(args["limit"]) ?? 8;
                const options = {
                    query,
                    limit: Math.max(requestedLimit, deps.searchFold !== false && personalFact(query) ? 6 : 0),
                    ...(scopeValue === "user" || scopeValue === "project" || scopeValue === "all" ? { scope: scopeValue } : { scope: "all" }),
                    ...(asBoolean(args["include_archived"]) ? { includeArchived: true } : {}),
                    ...(asString(args["as_of"]) ? { asOf: asString(args["as_of"]) } : {}),
                    ...(asString(args["entity"]) ? { entity: asString(args["entity"]) } : {}),
                    ...(asBoolean(args["debug"]) ? { debug: true } : {}),
                };
                const trace = !(state?.sensitive || state?.readOnly) ? deps.trace?.start(exec) : undefined;
                try {
                    const budget = deps.searchContentBudget ?? 3000;
                    const project = engine.project?.id;
                    const clock = state?.snapshot?.clockNow() ?? engine.config?.now?.() ?? Date.now();
                    const asOf = options.asOf?.trim();
                    const latest = asOf ? Math.min(clock, /^\d{4}-\d{2}-\d{2}$/u.test(asOf)
                        ? Date.parse(asOf + 'T23:59:59.999Z') : /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/u.test(asOf) ? Date.parse(asOf) : NaN) : clock;
                    if (!Number.isFinite(latest)) return JSON.stringify({results:[],hint:'查询时间不可核查；请使用 ISO 日期或带时区的时间。'});
                    const blocked = session => state?.sensitive === true || state?.projectId !== project ||
                        engine.project?.id !== project || deps.rawLayer?.blocked?.(session) === true;
                    const stillAllowed = session => options.scope !== 'user' && Boolean(project) && !state?.sensitive &&
                        state?.projectId === project && engine.project?.id === project && (!session || !blocked(session));
                    const eligible = () => stillAllowed() && options.scope !== 'user' && !asOf && !options.entity;
                    const parallel = eligible() && !options.includeArchived;
                    const request = {...options, ...searchObservation(state), includeEvidenceRefs:true, _searchClock:clock,
                        ...(asOf ? {asOf:latest} : {}), ...(parallel ? {limit:20,_wireCandidates:true} : {}),
                        ...(trace ? {_onRetrievalCandidates:trace.candidates} : {}),
                        ...(budget > 0 ? {includeContent:true} : {})};
                    let proof = null;
                    // A note-only proof cannot establish absence when a legal raw lane is in play.
                    if (!parallel && deps.mainAbstain !== false) {
                        try {
                            proof = await import('./main-abstain.js');
                            proof.beginMainAbstain(engine, request);
                        } catch { proof = null; }
                    }
                    const [result, raw] = await Promise.all([engine.search(request),parallel
                        ? rawCandidates({project,query,blocked,latest,searchScope:options.scope}).catch(()=>{deps.log.warn('raw.searchUnavailable',{});return null;}) : null]);
                    let hits = raw && eligible() ? raw.hits : [];
                    if (hits.length) {
                        const allowed = await raw.validate(hits.map(hit=>hit.session));
                        hits = hits.filter(hit=>eligible()&&allowed.has(hit.session)&&!blocked(hit.session));
                    }
                    trace?.raw(raw?.hits??[],hits);
                    const read = noteSourceReader({sessionId:state?.sessionId,projectId:project,searchScope:options.scope,latest,
                        sensitive:state?.sensitive === true}, blocked, true);
                    const noteOnly = () => fixedSearchWire(renderSearch({...result,requestedLimit},t('read'),budget,deps.searchFirstContentLimit,deps.searchFold??true));
                    const pack = (candidates,onPackOmit) => packCandidates(result,candidates,{query,latest,readTool:t('read'),requestedLimit,budget,onPackOmit,
                        reserve:result.results.some(hit=>hit.evidenceRefs?.length&&!hit.sensitive)?800:0});
                    const packed = hits.length ? pack(hits,trace?.packOmit) : null;
                    const base = packed?.wire ?? (parallel ? pack([],trace?.packOmit).wire : noteOnly());
                    trace?.pack(base);
                    const {wire,visible,originalRows,sourceNeeded} = await prepareQueryEvidence(base,{result,query:query.normalize('NFKC'),project,read,stillAllowed,exclude:packed?.rawKeys,
                        ...(parallel ? {quoteAllowance: Math.max(800, 8000 - Buffer.byteLength(base))} : {})});
                    const emitWireTrace = finalWire => {
                        trace?.quotes(finalWire,visible);
                        trace?.delivery(finalWire);
                        try {
                            const trace = inspectWireDelivery(finalWire, {
                                result,
                                rawHits: hits,
                                clock: latest,
                                observation: request.shadowObservation,
                            });
                            deps.log?.info?.('search.wire_delivery', trace);
                        } catch { /* observability must never change search output */ }
                        return finalWire;
                    };
                    if (packed?.rawSessions.size) {
                        const allowed = await raw.validate([...packed.rawSessions]);
                        if (!eligible() || [...packed.rawSessions].some(id=>!allowed.has(id)||blocked(id))) {
                            // Don't retry any of the two batch-2 source reads after a permission race.
                            trace?.rawRevoked();
                            const fallback = pack([]).wire;
                            return emitWireTrace(fixedSearchWire(fallback));
                        }
                    }
                    let output = wire;
                    if (proof && !sourceNeeded) {
                        try { output = await proof.mainAbstain({engine,state,options:request,result,wire}); }
                        catch { /* Keep the ordinary successful result. */ }
                    }
                    return emitWireTrace(fixedSearchWire(finishQueryEvidence(output,{query,visible,project,result,stillAllowed,originalRows,baseWire:base,rawCandidatesPresent:hits.length>0})));
                }
                catch (err) {
                    return `${t("search")} failed: ${errorMessage(err)}`;
                }
            },
        }),
        define({
            name: t("read"),
            output: stringOutput,
            description: "Read one HarnMem memory by id (response capped at 8000 UTF-8 bytes) (backlinks, optionally older versions), or fetch original evidence text for {session,seq} coordinates alone. Coordinates resolve raw archive first, then the legacy DSH archive; they must belong to this session or this project, and a sensitive archive never returns text.",
            parameters: {
                id: { type: "string" },
                as_of: { type: "string" },
                include_history: { type: "boolean" },
                raw_page: {type:'object', additionalProperties:false, description:'Page through a rawEvidence range in this project. Copy the cursor from search or next.', properties:{session:{type:'string',required:true},from:{type:'integer',required:true},to:{type:'integer',required:true},seq:{type:'integer'},offset:{type:'integer'},end:{type:'integer'},cutoff:{type:'integer'},version:{type:'string'}}},
                evidence_refs: {
                    type: "array",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: { session: { type: "string", required: true }, seq: { type: "integer", required: true } },
                    },
                    description: "Optional {session,seq} coordinates to fetch original message text (and any recorded reasoning) for (max 3). No memory id is needed when this is the only argument.",
                },
            },
            async execute(args, exec) {
                const { state, engine } = await engineFor(deps, exec);
                if (!engine)
                    return unavailable(t("read"));
                const id = asString(args["id"]);
                if (args.raw_page !== undefined) {
                    const project=engine.project?.id;
                    const permitted=()=>project&&state?.projectId===project&&engine.project?.id===project&&!state?.sensitive;
                    if (id || args.evidence_refs || args.as_of || args.include_history || !permitted()) return 'raw_page: unavailable';
                    try {
                        const value=await readRawPage({project,searchScope:'project',page:args.raw_page,latest:state?.snapshot?.clockNow()??engine.config?.now?.()??Date.now(),
                            blocked:session=>!permitted()||deps.rawLayer?.blocked?.(session)===true,readTool:t('read')});
                        return permitted()?boundedRead(value):'raw_page: unavailable';
                    }
                    catch { return 'raw_page: unavailable'; }
                }
                const requestedRefs = Array.isArray(args["evidence_refs"]) ? args["evidence_refs"] : [];
                // The caller's authority travels with the call: session first, project second.
                const scope = { sessionId: state?.sessionId ?? null, projectId: state?.projectId ?? null, sensitive: state?.sensitive === true };
                if (!id) {
                    // Evidence-only read: no memory is opened, so no memory id is needed.
                    if (!requestedRefs.length)
                        return `${t("read")}: id or evidence_refs is required`;
                    try {
                        const report = await evidenceReport(null, scope, { verify: false, refs: requestedRefs });
                        const header = "evidence: original text for the requested coordinates; authority is this session or this project";
                        return boundedRead([t("read") + ": no memory requested", ...renderEvidence(report, t("read"), header)].join("\n"));
                    }
                    catch (err) {
                        return `${t("read")} failed: ${errorMessage(err)}`;
                    }
                }
                const asOf = asString(args["as_of"]);
                const includeHistory = asBoolean(args["include_history"]) ?? false;
                try {
                    const result = await engine.read(id, {
                        ...(asOf ? { asOf } : {}),
                        ...(includeHistory ? { includeHistory: true } : {}),
                        ...(asOf ? { asOf } : {}),
                    });
                    if (!result)
                        return boundedRead(`no memory ${id}`);
                    if (result.historicalUnavailable || !result.record)
                        return boundedRead(`no verifiable historical version of ${id} as of ${asOf}`);
                    if (result.record.sensitive === true) return JSON.stringify({id:result.record.id,sensitive:true});
                    observeRead(state,id);
                    const rendered = renderRecord(result.record, result.backlinks, result.history?.length ?? 0, Boolean(asOf), t("read"));
                    let report = null;
                    try {
                        report = await evidenceReport(result.record, scope, { refs: requestedRefs });
                    }
                    catch (err) {
                        deps.log.warn("tool.evidenceReportFailed", { error: errorMessage(err) });
                    }
                    return boundedRead(report ? [rendered, ...renderEvidence(report, t("read"))].join("\n") : rendered);
                }
                catch (err) {
                    return `${t("read")} failed: ${errorMessage(err)}`;
                }
            },
        }),
        define({
            name: t("forget"),
            output: stringOutput,
            description: "Move a memory to recoverable trash. Set dryRun=true to preview.",
            parameters: {
                id: { type: "string", required: true },
                dryRun: { type: "boolean" },
            },
            async execute(args, exec) {
                const { state, engine } = await engineFor(deps, exec);
                if (!engine)
                    return unavailable(t("forget"));
                if(state?.readOnly || engine.config?.readOnly) return 'read-only';
                const id = asString(args["id"]);
                if (!id)
                    return `${t("forget")}: id is required`;
                if(args.hard) throw Object.assign(Error('hard forget disabled'), {code:'ERR_ENTRY_DISABLED'});
                try {
                    const dryRun = asBoolean(args["dryRun"]) ?? false;
                    const result = await engine.forget(id, { dryRun });
                    if (!result.ok)
                        return `no memory ${id}`;
                    if (dryRun) return `preview: would trash ${id}`;
                    if (state) await deps.sessions.refreshAfterMutation(state);
                    return `moved ${id} to recoverable trash`;
                }
                catch (err) {
                    return `${t("forget")} failed: ${errorMessage(err)}`;
                }
            },
        }),
        define({
            name: t("status"),
            output: stringOutput,
            description: "Show HarnMem store health: counts, index freshness, duplicates, last consolidation.",
            parameters: {},
            async execute(_args, exec) {
                const { engine } = await engineFor(deps, exec);
                if (!engine)
                    return unavailable(t("status"));
                const dream = formatDream(await dreamHealth(deps.sessions.settings,deps.sessions.dreamCapability,deps.sessions.dreamSemantic));
                let stats;
                try { stats = renderStatus(await engine.stats()); }
                catch (err) { stats = `${t("status")} failed: ${errorMessage(err)}`; }
                return renderRawStatus(stats + '\n' + dream,deps.rawLayer?.health(),rawSearchHealth());
            },
        }),
    ];
    const tools = deps.ctx.tools;
    if (!tools) {
        deps.log.warn("tools.unavailable", { reason: "ctx.tools is missing; injection-only mode" });
        return false;
    }
    let registered = 0;
    for (const definition of definitions) {
        try {
            tools.register(definition);
            registered += 1;
        }
        catch (err) {
            deps.log.warn("tool.registerFailed", { tool: definition.name, error: errorMessage(err) });
        }
    }
    deps.log.debug("tools.registered", { count: registered, of: definitions.length, prefix: deps.toolPrefix });
    return registered === definitions.length;
}
//# sourceMappingURL=tools.js.map