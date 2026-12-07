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
export function noteDreamRead(home, kind) {
    const row=rowFor(home);
    row[kind]=(row[kind]??0)+1;
}
export function noteDreamPublication(home, ms, sourceBytes, historyBytes) {
    const row=rowFor(home);
    row.publications??=[];row.publications.push(ms);
    if(row.publications.length>WINDOW)row.publications.shift();
    row.sourceBytes=sourceBytes;row.historyBytes=historyBytes;
}
export function timingSnapshot(home) {
    const row = homes.get(keyOf(home));
    const search = (row?.search ?? []).slice().sort((a, b) => a - b);
    const percentile = p => rounded(search[Math.ceil(search.length * p) - 1]);
    return {
        dreamCanary:{reads:row?.dreamReads??0,retried:row?.dreamRetried??0,exhausted:row?.dreamExhausted??0,
            retryRate:row?.dreamReads?(row.dreamRetried??0)/row.dreamReads:null,
            persistentCollisionRate:row?.dreamReads?(row.dreamExhausted??0)/row.dreamReads:null,
            publicationMs:(row?.publications??[]).slice(),sourceFileGrowthBytes:row?.sourceBytes??null,historyFileGrowthBytes:row?.historyBytes??null},
        searchSamples: search.length,
        indexRebuilds: row?.rebuilds ?? 0,
        searchP50Ms: percentile(0.50),
        searchP95Ms: percentile(0.95),
        lastIndexColdLoadMs: rounded(row?.cold),
        lastIndexRebuildMs: rounded(row?.rebuild),
    };
}
