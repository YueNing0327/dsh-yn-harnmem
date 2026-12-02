import { committedView } from './committed-view.js';
import { recordFileName, serializeRecord } from './frontmatter.js';
import { atomicWriteFile } from './util.js';
import { join } from 'node:path';
import { parseFrontmatter, recordFromFrontmatter } from './frontmatter.js';
import { ShardIndex } from './indexer.js';

// No Store or IndexManager here: both may create files while reading.
export function sharedRecords(dir, strict = false, store) {
    if (!dir) return [];
    const view=committedView(store,dir);
    let files;
    try { files = view.names(dir); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    const records = [];
    for (const name of files.sort()) {
        if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
        const parsed = parseFrontmatter(view.text(join(dir,name)));
        if (parsed.noFrontmatter || parsed.errors.length) {
            if (strict) throw Error(name + ': ' + (parsed.errors.join('; ') || 'missing frontmatter'));
            continue;
        }
        const r = recordFromFrontmatter(parsed.data,parsed.body,name.slice(0,-3),0);
        records.push({...r, scope:'shared', project:undefined});
    }
    return records;
}
// This narrow writer is constructed only by an explicit shared write, under the
// shared directory lock. It cannot follow supersedes links into a private home.
export function sharedWriter(dir,store) {
    return {
        readShard: async () => ({records:sharedRecords(dir,false,store)}),
        findRecord: async id => {
            const record=sharedRecords(dir,false,store).find(r=>r.id===id);
            return record && {record,shard:{scope:'shared',name:'shared'}};
        },
        writeRecord: async (_,record) => {
            if(recordFileName(record.id)!==record.id+'.md') throw Error('invalid shared id');
            await atomicWriteFile(join(dir,recordFileName(record.id)),serializeRecord(record));
        },
    };
}
export function sharedIndex(records,config) {
    return ShardIndex.build('shared',records,0,config,{name:'shared'});
}
