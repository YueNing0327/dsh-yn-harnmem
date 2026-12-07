import {createHash} from 'node:crypto';
import {storageBody} from './frontmatter.js';
import {supersedeOld} from './lifecycle.js';

// P2 keeps a stable public note ID. Only its immutable superseded copies use this ID space.
export function versionId(head, at) {
    return 'mem_p2v_' + createHash('sha256').update(JSON.stringify([head,at])).digest('hex').slice(0,48);
}
export function historyHead(record) {
    if (record.status !== 'superseded' || !record.supersededBy || !record.id.startsWith('mem_p2v_')) return null;
    return record.id === versionId(record.supersededBy, record.validTo) ? record.supersededBy : null;
}
export function previousVersion(before, at) {
    const previous = supersedeOld(before, before.id, at);
    previous.id = versionId(before.id, at);
    if (before[storageBody]) previous[storageBody] = {...before[storageBody], id:previous.id};
    return previous;
}
