import { resolve } from 'node:path';

// A bounded process-local rolling window per resolved home. The inspector only reads it.
const WINDOW = 128;
const HOMES = 128;
const homes = new Map();
function keyOf(home) {
    const key = resolve(home);
    return process.platform === 'win32' ? key.toLowerCase() : key;
}
function rowFor(home) {
    const key = keyOf(home);
    const row = homes.get(key) ?? { search: [], next: 0, cold: null, rebuild: null };
    homes.delete(key);
    homes.set(key, row);
    if (homes.size > HOMES) homes.delete(homes.keys().next().value);
    return row;
}
export function noteAdmission(home, shard, excess, mode, ms) {
    const row = rowFor(home);
    if (!excess) { row.excess?.delete(shard); return; }
    row.excess ??= new Map();
    row.excess.delete(shard);
    row.excess.set(shard, { shard, ...excess, mode, ms: Math.round(ms) });
    if (row.excess.size > WINDOW) row.excess.delete(row.excess.keys().next().value);
}
export function excessShards(home) { return [...(homes.get(keyOf(home))?.excess?.values() ?? [])]; }
export function noteTiming(home, kind, ms) {
    const row = rowFor(home);
    if (kind === 'search') {
        row.search[row.next] = ms;
        row.next = (row.next + 1) % WINDOW;
    } else {
        row[kind] = ms;
        if (kind === 'rebuild') row.rebuilds = (row.rebuilds ?? 0) + 1;
    }
}
const rounded = ms => ms == null ? null : Math.round(ms * 100) / 100;
export function timingSnapshot(home) {
    const row = homes.get(keyOf(home));
    const search = (row?.search ?? []).slice().sort((a, b) => a - b);
    const percentile = p => rounded(search[Math.ceil(search.length * p) - 1]);
    return {
        searchSamples: search.length,
        indexRebuilds: row?.rebuilds ?? 0,
        searchP50Ms: percentile(0.50),
        searchP95Ms: percentile(0.95),
        lastIndexColdLoadMs: rounded(row?.cold),
        lastIndexRebuildMs: rounded(row?.rebuild),
    };
}
