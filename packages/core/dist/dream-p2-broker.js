import {hash,requireValue as check} from './dream-p2-gate.js';
import {sensitiveText} from './record-policy.js';

// Host-only dependencies: the ACL service and a read-only archive resolver.
// Cache extracted text by domain, purpose, audience, immutable revision and ID.
// Permissions and the current source fingerprint are checked on every access.
export function createEvidenceBroker({permission,readOriginal,clock=Date.now}) {
  const cache = new Map();
  return async function resolve(request) {
    const {domain,ref,purpose,audience}=request;
    check(purpose==='dream' && audience==='maintainer','REF_DENIED');
    const acl=await permission({domain,ref,purpose,audience});
    check(acl?.authorized===true && acl.domain===domain && acl.id===ref && acl.purpose===purpose && acl.audience===audience && acl.until>clock(),'REF_DENIED');
    check(acl.sensitive===false,'SENSITIVE');
    const source=await readOriginal({domain,ref,readOnly:true});
    check(source?.domain===domain && source.id===ref && typeof source.text==='string','REF_DENIED');
    check(source.sensitive===false && !sensitiveText(source.text),'SENSITIVE');
    const revision=hash(source.text);
    check(acl.sha256===revision,'REF_DENIED');
    const key=JSON.stringify([domain,purpose,audience,ref,revision]);
    if(!cache.has(key)){
      if(cache.size>=128)cache.delete(cache.keys().next().value);
      cache.set(key,source.text);
    }
    return {...acl,text:cache.get(key)};
  };
}
