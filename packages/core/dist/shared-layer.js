import { committedView } from './committed-view.js';
import { recordFileName, serializeRecord } from './frontmatter.js';
import { atomicWriteFile } from './util.js';
import { join } from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { ShardIndex } from './indexer.js';
import { parseEnumeratedRecord, recordErrorId, recordReadError, resolveInventory } from './record-diagnostics.js';

// No Store or IndexManager here: both may create files while reading.
export function readSharedInventory(dir, store, { strict = false } = {}) {
    const records = [], errors = [];
    if (!dir) return { records, errors };
    let view, files;
    try { view = committedView(store,dir); files = view.names(dir); }
    catch (err) {
        if (err.code !== 'ENOENT') throw err;
        return { records, errors };
    }
    const entries = [];
    for (const name of files.sort()) {
        if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
        const file = join(dir,name);
        const raw = view.bytes(file);
        try {
            const {record} = parseEnumeratedRecord(raw,name.slice(0,-3));
            entries.push({ name, file, record: {...record, scope:'shared', project:undefined} });
        } catch (error) {
            if (strict || !['INVALID_HEADER','INVALID_SOURCE'].includes(error.code)) throw error;
            const text = raw.toString('utf8');
            errors.push(recordReadError(file, name, error.message, recordErrorId(text, parseFrontmatter(text))));
        }
    }
    return resolveInventory(entries, errors);
}
export function sharedRecords(dir, strict = false, store, errors) {
    const inventory = readSharedInventory(dir, store, { strict });
    if (errors) errors.push(...inventory.errors);
    return inventory.records;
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
