import path from 'node:path';
import {appendEvents} from './raw-layer.js';
// The host resolves opaque evidence IDs to the original session, sequence and role.
// Only the approved projection supplied by the broker is encoded in the new archive.
export function shadowEvidenceWriter(locate) {
  return async ({shadow,domain,ref,text,at}) => {
    const c=await locate(domain,ref);
    if(c?.domain!==domain || !/^[a-zA-Z0-9_-]{1,100}$/.test(c.session) || !Number.isSafeInteger(c.seq) || c.seq<0 || !['user','assistant'].includes(c.role))throw Error('BAD_COORDINATE');
    if(![c.createdAt,c.time,c.committedAt].every(Number.isFinite))throw Error('BAD_EVENT_CLOCK');
    await appendEvents({root:path.join(shadow,'raw'),project:domain,sessionId:c.session,
      header:{type:'session',version:4,id:c.session,projectId:domain,createdAt:c.createdAt,isSeeded:false,delegationDepth:0,sensitive:false},
      events:[{seq:c.seq,time:c.time,committedAt:c.committedAt,session:c.session,type:c.role+'/message',data:{content:[{type:'text',text}]}}]});
    return {session:c.session,seq:c.seq};
  };
}
