import {projectIndexRecord} from './index-projection.js';
export function checkShard(raw, name, seq, {records, errors}) {
    const byId = new Map(records.map(record=>[record.id,projectIndexRecord(record).metadata]));
    const docs = Array.isArray(raw?.docs) ? raw.docs : [];
    const shardStale = ![2,3].includes(raw?.version) || raw.name !== name || raw.seq !== seq;
    const matches = doc => {
        const expected=byId.get(doc.id);
        return expected && Object.entries(expected).every(([key,value])=>Array.isArray(value)
            ? JSON.stringify(value)===JSON.stringify(doc[key]??[]) : doc[key]===value);
    };
    const contentStale = !!errors.length || docs.length !== byId.size || docs.some(d => !matches(d)) || new Set(docs.map(d => d.id)).size !== docs.length;
    return {shardStale,contentStale};
}
export async function freshness(store) {
    const seq = await store.getSeq(), manifest = await store.readManifest();
    const manifestStale = manifest?.seq !== seq, shards=[];
    for (const shard of await store.listShards()) {
        const result = checkShard(await store.loadIndex(shard.name),shard.name,await store.getShardSeq(shard.name),await store.readShard(shard));
        shards.push({name:shard.name,...result});
    }
    const shardStale=shards.some(s=>s.shardStale), contentStale=shards.some(s=>s.contentStale);
    return {manifestStale,shardStale,contentStale,shards,stale:manifestStale||shardStale||contentStale};
}
