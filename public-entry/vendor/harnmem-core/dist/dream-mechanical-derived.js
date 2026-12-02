// Plan the same verified search cache as core, using the proposed record bytes.
// No init(), repair of unrelated shards, archive scan, or write-side engine methods.
import { ShardIndex,IndexManager } from './indexer.js';
import { encodeVerifiedIndex } from './index-verification.js';
import { parseFrontmatter,recordFromFrontmatter } from './frontmatter.js';
import { createHash } from 'node:crypto';
const json = b => b===null ? null : JSON.parse(b.toString('utf8'));
const safeCount = v => Number.isSafeInteger(v) && v>=0;
export async function derived({files,shard,config,now,read,stage}) {
    const seq=json(await read('seq'))??{seq:0,shards:{}};
    if(!safeCount(seq.seq) || !seq.shards || typeof seq.shards!=='object' || Array.isArray(seq.shards) || !Object.values(seq.shards).every(safeCount)) throw Error('invalid seq state');
    let max=Math.max(seq.seq,...Object.values(seq.shards));
    for (const line of ((await read('audit'))?.toString('utf8')??'').split('\n')) if(line.trim()){
        const n=JSON.parse(line).seq;if(safeCount(n))max=Math.max(max,n);
    }
    if(!safeCount(max+1))throw Error('seq exhausted');
    seq.seq=max+1;seq.shards[shard.name]=(seq.shards[shard.name]??0)+1;
    const records=[], digest=createHash('sha256');
    for(const [name,raw] of files){
        digest.update(JSON.stringify([name,raw.length])).update(raw);
        const parsed=parseFrontmatter(raw.toString('utf8'));
        if(parsed.noFrontmatter||parsed.errors.length)throw Error('invalid shard source: '+name);
        const record=recordFromFrontmatter(parsed.data,parsed.body,name.slice(0,-3),0);
        Object.defineProperty(record,'bodyHash',{value:createHash('sha256').update(parsed.body).digest('hex').slice(0,16)});
        records.push(record);
    }
    records.sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id));
    const n=seq.shards[shard.name];
    const key=new IndexManager(null,config).sourceKey(shard,n,{digest:digest.digest('hex')},config);
    const index=ShardIndex.build(shard.name,records,n,config,shard).toJson(now);
    const old=json(await read('cache'));
    if(old?.dropped)index.dropped=old.dropped;
    await stage('cache',Buffer.from(encodeVerifiedIndex(index,key)));
    const manifest=json(await read('manifest'));
    if(manifest){
        if(!Array.isArray(manifest.shards) || !manifest.shards.some(s=>s.name===shard.name))throw Error('invalid shard manifest');
        manifest.seq=seq.seq;manifest.builtAt=now;
        await stage('manifest',Buffer.from(JSON.stringify(manifest)+'\n'));
    }
    await stage('seq',Buffer.from(JSON.stringify(seq)+'\n'));
}
