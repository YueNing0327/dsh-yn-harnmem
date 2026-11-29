import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { layoutHotContext } from '@harnmem/core';

// The diagnostic threshold mirrors the private constant in the pinned core 0.4.12;
// admission itself is always performed by layoutHotContext, never by this module.
const LOCAL_PINNED_FLOOR = 3;
const WEEK = 7 * 24 * 3600_000;
const coreEntry = import.meta.resolve('@harnmem/core');
const coreModule = file => import(new URL(file, coreEntry));
const byId = (a, b) => a.id.localeCompare(b.id);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function optional(fn, fallback) {
    try { return await fn(); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

// Read current records, not a potentially stale index. A missing project shard is
// legitimate. Never call open(), index.get(), store.exclusive() or ensureContext().
async function recordsAt(dir, shared, codec, optionalDir, view) {
    const list = () => view.names(dir);
    const files = optionalDir ? await optional(list, []) : await list();
    return Promise.all(files.filter(name => name.endsWith('.md') && name !== 'MEMORY.md').map(async file => {
        const parsed = codec.parseFrontmatter(view.text(join(dir,file)));
        if (parsed.noFrontmatter || parsed.errors.length) throw Error('invalid frontmatter');
        const record = codec.recordFromFrontmatter(parsed.data, parsed.body, file.slice(0,-3), 0);
        if (shared) record.scope = 'shared';
        return record;
    }));
}

async function readUsage(home) {
    const raw = JSON.parse(await optional(() => readFile(join(home,'state','usage.json'),'utf8'), '{}'));
    if (!isObject(raw)) throw Error('invalid usage map');
    for (const entry of Object.values(raw)) {
        if (!isObject(entry) || !Number.isFinite(entry.lastUsed) || !Number.isFinite(entry.usedCount)) throw Error('invalid usage entry');
    }
    return new Map(Object.entries(raw));
}

async function observations(home, now, view) {
    const text = view.text(join(home,'state','audit.jsonl'));
    const seen = new Set();
    let injects = 0;
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!isObject(row) || typeof row.kind !== 'string') throw Error('invalid audit row');
        if (row.kind !== 'inject') continue;
        if (!Number.isFinite(row.ts)) throw Error('invalid inject time');
        if (row.ts < now-WEEK || row.ts > now) continue;
        if (!Array.isArray(row.ids) || !row.ids.every(id => typeof id === 'string')) throw Error('invalid inject ids');
        injects++;
        for (const id of row.ids) seen.add(id);
    }
    return {seen, injects};
}

// Extra diagnostics are returned to read-only verification callers, never persisted.
export async function inspectMaintenance(config, now) {
    const {home, sharedDir, project} = config;
    if (project && !/^[a-z0-9_-][a-z0-9._-]*$/i.test(project)) throw Error('invalid project');
    const [codec, {budgetOf,retrievalOf}] = await Promise.all([coreModule('frontmatter.js'), coreModule('config.js')]);
    const {committedView}=await coreModule('committed-view.js');
    const view=committedView({home});
    const [users, projects, shared, usage, audit] = await Promise.all([
        recordsAt(join(home,'memories','user'),false,codec,false,view),
        project ? recordsAt(join(home,'memories','projects',project),false,codec,true,view) : [],
        sharedDir ? recordsAt(sharedDir,true,codec,true,committedView({home},sharedDir)) : [],
        readUsage(home), observations(home,now,view),
    ]);
    const local = users.concat(projects);
    // IndexManager.applyUsage affects private index docs; sharedRecords is appended
    // afterwards by Retriever.buildContext. Only mutate these fresh in-memory copies.
    for (const doc of local) {
        const entry = usage.get(doc.id);
        doc.lastUsed = Math.max(doc.lastUsed ?? 0, entry?.lastUsed ?? 0);
        doc.usedCount = Math.max(doc.usedCount, entry?.usedCount ?? 0);
    }
    const docs = local.concat(shared).filter(d => d.status === 'active');
    const lookup = new Map(docs.map(d => [d.id, d]));
    if (docs.length !== lookup.size) throw Error('duplicate active id');
    const budget = budgetOf(config);
    // Digests follow all memory lines; they cannot affect admitted IDs or pinned prefix.
    const layout = layoutHotContext(docs, [], {now, budgetTokens:budget.injectTokens, ...budget, toolPrefix:config.toolPrefix, decayPerHour:retrievalOf(config).decayPerHour});
    const pinned = layout.ids.map(id => lookup.get(id)).filter(doc => doc.pinned);
    const pinnedLocal = pinned.filter(d => d.scope !== 'shared').length;
    const pinnedShared = pinned.length-pinnedLocal;
    const localTotal = docs.filter(d => d.scope !== 'shared' && d.pinned).length;
    const pinnedWarning = pinnedLocal < Math.min(LOCAL_PINNED_FLOOR, localTotal) || (pinnedLocal === 0 && pinnedShared > 0);
    const never = docs.filter(d => d.pinned && !audit.seen.has(d.id)).sort(byId);
    const large = docs.filter(d => [...d.title].length > 30 || [...d.description].length > 60).sort(byId);
    const candidates = new Map([...never,...large].map(doc => [doc.id,{id:doc.id,title:doc.sensitive ? "[敏感记录]" : doc.title}]));
    const facts = {checkedAt:new Date(now).toISOString(), pinnedLocal, pinnedShared, pinnedWarning,
        neverPresented7d:never.map(d=>d.id), oversize:large.map(d=>d.id), candidates:[...candidates.values()],
        injects7d:audit.injects, status:audit.injects ? 'ok' : 'partial'};
    return {facts, layout, pinned:pinned.map(({id,scope,importance})=>({id,scope,importance})), active:docs.length};
}

export async function checkMaintenance(config, now) {
    try { return (await inspectMaintenance(config, now)).facts; }
    catch { return {checkedAt:new Date(now).toISOString(), pinnedLocal:null, pinnedShared:null,
        neverPresented7d:[], oversize:[], status:'unknown'}; }
}

export function maintenanceSuffix(f) {
    // Old reservations have no maintenance facts. Never copy untrusted titles into
    // a user-role message. Full ID/title pairs live in the original ledger only.
    if (!['ok','partial'].includes(f?.status) || !Array.isArray(f.neverPresented7d) || !Array.isArray(f.oversize)) return '';
    if (!f.neverPresented7d.length && !f.oversize.length) return '';
    if (![f.pinnedLocal,f.pinnedShared].every(n => Number.isSafeInteger(n) && n >= 0)) return '';
    return '\n只读体检：置顶段本区 '+f.pinnedLocal+'、shared '+f.pinnedShared+(f.pinnedWarning?'（来源告警）':'')+'。'
        +'\n近 7 天无呈现审计 '+f.neverPresented7d.length+' 条'+(f.status==='partial'?'（无 inject 样本）':'')+'；标题或描述超长 '+f.oversize.length+' 条。候选见原账本，均未改写。';
}
