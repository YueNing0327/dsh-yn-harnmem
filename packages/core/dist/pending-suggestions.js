import { committedView } from './committed-view.js';
import { basename, dirname, join, resolve } from 'node:path';
import { openInspector } from './inspect.js';

import { Store } from './store.js';
/** Project the specified home's audit. A supersede or explicit verdict closes a pair permanently. */
export async function outstandingAudit(home) {
    if (!home) throw new TypeError('home is required');
    home = resolve(home);
    let raw;
    try { raw = committedView({home}).text(join(home,'state','audit.jsonl')); }
    catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
    const pending = new Map();
    for (const line of raw.split(/\r?\n/)) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const s = row?.suggestion;
        if (row?.kind === 'write' && row.action === 'NEW' && typeof row.id === 'string' &&
            ['supersede','merge'].includes(s?.kind) && typeof s.target === 'string' && typeof s.reason === 'string' &&
            [s.titleSim,s.sim,s.ham].every(Number.isFinite)) pending.set(row.id,{id:row.id, suggestion:s});
        // Closing the source or its candidate settles that proposal, even after a later restore.
        if (row?.kind === 'supersede') {
            pending.delete(row.from);
            for (const [id, item] of pending) if (item.suggestion.target === row.from) pending.delete(id);
        }
        // A review verdict closes only its own proposal/target pair.
        if (row?.kind === 'suggestion.reviewed' && ['keep-both','dismissed'].includes(row.verdict) && pending.get(row.id)?.suggestion.target === row.target) pending.delete(row.id);
    }
    return pending;
}
/** Only proposals audited at home are visible. Inactive endpoints hide unclosed proposals. */
export async function pendingSuggestions(home) {
    const pending = await outstandingAudit(home);
    if (!pending.size) return [];
    const sharedDir = basename(dirname(home)) === 'ws' ? join(dirname(dirname(home)), 'shared') : undefined;
    const inspector = await openInspector({home, sharedDir, cacheTtlMs:0});
    try {
        const active = new Set((await inspector.list({includeInactive:false})).rows.map(r => r.id));
        if (sharedDir) for (const r of (await inspector.list({shard:'shared',includeInactive:false})).rows) active.add(r.id);
        return [...pending.values()].filter(v => active.has(v.id) && active.has(v.suggestion.target));
    } finally { await inspector.close(); }
}
export async function resolveSuggestion(home,{id,verdict,readOnly},config={}) {
    if(readOnly || config.readOnly) throw Error('read-only');
    if (!home || !id || !['keep-both','dismissed'].includes(verdict)) throw Error('invalid proposal verdict');
    const store = new Store(resolve(home));
    return store.exclusive(async () => {
        const pair = (await outstandingAudit(home)).get(id);
        if (!pair) throw Error('proposal absent or already closed');
        await store.audit({kind:'suggestion.reviewed',ts:Date.now(),id,target:pair.suggestion.target,verdict});
    });
}
