// Maintenance only: fingerprint original bytes. This is not a writer or a grant.
import {createHash} from 'node:crypto';
import {parseFrontmatter} from './frontmatter.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const validRef=r=>r && typeof r.session==='string' && r.session && Number.isSafeInteger(r.seq)&&r.seq>=0;
export function inspectLegacyBytes(bytes){
 if(!Buffer.isBuffer(bytes))throw Error('legacy_bytes_required');
 const rev=sha(bytes), {data:a,errors,noFrontmatter}=parseFrontmatter(bytes.toString('utf8').replace(/^﻿/,''));
 // Unknown or malformed fields are not silently repaired or marked verified.
 if(noFrontmatter||errors.length||!a.id||typeof a.id!=='string'||![1,2].includes(a.schema)||!['active','archived','superseded','dropped'].includes(a.status))return {rev,bucket:'malformed',indexable:false};
 const refs=a.evidenceRefs, valid=Array.isArray(refs)&&refs.every(validRef);
 const bucket=valid&&refs.length?'anchored':(refs!==undefined&&!valid)?'malformed_refs':['seed','preference','external','general'].includes(a.anchorException)?'exception':a.schema===1?'legacy_unanchored':'missing';
 return {id:a.id,schema:a.schema,status:a.status,rev,bucket,indexable:a.status==='active',refsDigest:sha(JSON.stringify(refs??null)),refCount:valid?refs.length:0};
}
