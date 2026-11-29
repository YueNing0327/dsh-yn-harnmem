export function checkShard(raw, name, seq, {records, errors}) {
    const byId = new Map(records.map(r => [r.id, r]));
    const docs = Array.isArray(raw?.docs) ? raw.docs : [];
    const shardStale = ![2,3].includes(raw?.version) || raw.name !== name || raw.seq !== seq;
    const metadataFields = ['title', 'description', 'type', 'status', 'importance', 'confidence', 'pinned', 'sensitive', 'created', 'updated', 'validFrom', 'validTo', 'supersededBy', 'project', 'scope'];
    const matches = d => {
        const record = byId.get(d.id);
        return record && record.bodyHash === d.contentHash && record.pool === d.pool
            && metadataFields.every(field => record[field] === d[field])
            && ['aliases', 'triggers', 'tags', 'entities', 'links'].every(field => JSON.stringify(record[field] ?? []) === JSON.stringify(d[field] ?? []));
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
