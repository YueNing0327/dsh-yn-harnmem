/** Scoped capability for one engine and its attached DSH session. No directory search. */
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join,resolve,dirname,parse,sep} from 'node:path';
import {readSession} from './raw-layer.js';
import {rawRoot} from './archive.js';
import {redactRawText} from './redaction.js';
import {redactTextV1} from '@harnmem/core';

// Old text is an in-process hash witness, not part of the transcript frame.
const witnesses = new WeakMap();
export const legacyWitness = frame => witnesses.get(frame);
import {digestFromEvent,TranscriptDigest} from './digest.js';

const deny=()=>Object.assign(Error('extraction source not authorized'),{code:'EXTRACT_DENIED'});
const valid=s=>typeof s==='string' && /^[A-Za-z0-9_~-][A-Za-z0-9_.~-]{0,254}$/.test(s) && !s.includes('..') && !s.endsWith('.') && !/^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s);
async function probe(path){try{return await lstat(path)}catch(e){if(e.code==='ENOENT')return null;throw deny()}}
async function plain(path,file=false){
    const parts=[], root=parse(path).root;
    for(let p=path;p!==root;p=dirname(p))parts.push(p);
    for(const p of parts.reverse()){
        const s=await probe(p); if(!s)return null;
        if(s.isSymbolicLink() || (p===path && file ? !s.isFile() || s.nlink!==1 : !s.isDirectory()))throw deny();
        if(p===path)return s;
    }
}
function projected(events,legacy){
    const all=[];
    for(const e of events){
        const item=digestFromEvent(e);if(!item)continue;
        legacy.push({...item,text:redactTextV1(item.text)});
        item.text=redactRawText(item.text);if(item.name)item.name=redactRawText(item.name);all.push(item);
    }
    return all;
}
function projectEvents(events,state,check){
    const legacy=[], all=projected(events,legacy), digest=new TranscriptDigest();digest.seed(all);
    // Same authorized read, including coordinates evicted from the 200-row gate.
    // Never re-open DSH on raw success, or use legacy journal text in a prompt.
    state.extractionFrame={all,check};
    witnesses.set(state.extractionFrame,legacy);
    return digest.snapshot();
}
// Enumeration grants no text access. Validate the same manifest again in acl().
export async function* archivedSessions(){
    const root=resolve(rawRoot());
    if(!await plain(root))return;
    for(const p of await readdir(root,{withFileTypes:true})){
        if(!p.isDirectory() || !valid(p.name) || ['shared','blobs'].includes(p.name))continue;
        for(const s of await readdir(join(root,p.name),{withFileTypes:true})){
            if(s.isDirectory() && valid(s.name))yield {project:p.name,id:s.name};
        }
    }
}
export async function archiveHeader(project,id){
    if(!valid(project)||!valid(id))throw deny();
    const path=join(resolve(rawRoot()),project,id,'manifest.json');
    if(!await plain(path,true))throw Object.assign(Error('archive manifest missing'),{code:'ENOENT'});
    const m=JSON.parse(await readFile(path,'utf8'));
    if(m.project!==project||m.sessionId!==id||m.header?.id!==id||typeof m.sensitive!=='boolean'||!m.header.cwd)throw deny();
    if(m.sensitive||m.header.sensitive||m.header.parentSession||m.header.origin==='subagent'||m.header.delegationDepth>0)return null;
    return m;
}
export function extractionSource(state){
    const session=state.agent?.session, sessionId=state.sessionId, project=state.engine?.project?.id;
    const root=resolve(rawRoot()); let authority=null;
    function authorize(){
        if(state.extractionDenied || !valid(sessionId) || !valid(project) || /^(shared|blobs)$/i.test(sessionId) || state.readOnly || !session || session!==state.agent?.session || project!==state.engine?.project?.id || session.id!==sessionId || session.header?.id!==sessionId || !session.header?.cwd || session.header.cwd!==state.cwd || session.header.origin==='subagent' || session.header.parentSession || session.header.delegationDepth>0)throw deny();
        if(state.sensitive || session.sensitive || session.header.sensitive){state.extractionDenied=true;throw deny();}
    }
    async function read(path,encoding){
        if(!path.startsWith(root+sep))throw deny();
        if(!await plain(path,true))throw Object.assign(Error('source component unavailable'),{code:'ENOENT'});
        return readFile(path,encoding);
    }
    async function acl(){
        authorize(); if(await probe(root+'.raw-migrate.lock'))throw deny();
        const dir=join(root,project,sessionId);
        if(!await plain(dir))return null;
        const bytes=await read(join(dir,'manifest.json'),'utf8');let m;try{m=JSON.parse(bytes)}catch{throw deny()}
        if(m?.sessionId!==sessionId || m.project!==project || typeof m.sensitive!=='boolean' || !m.header || m.header.id!==sessionId || m.header.cwd!==session.header.cwd || m.header.createdAt!==session.header.createdAt || !['harnmem-raw/v1','harnmem-raw/v3'].includes(m.schema))throw deny();
        if(m.sensitive || m.header.sensitive || m.header.origin==='subagent' || m.header.parentSession || m.header.delegationDepth>0){state.extractionDenied=true;throw deny();}
        return m;
    }
    const readOwn=()=>typeof session.ownEvents==='function'?session.ownEvents():null;
    let prefix;
    async function check(){
        const now=await acl();
        if(JSON.stringify(now)!==JSON.stringify(authority)){
            // A changed manifest is admissible only after proving a strict append
            // to this exact authorized event sequence, with the same header/ACL.
            if(!prefix || !now || !authority || now.schema!==authority.schema || JSON.stringify(now.header)!==JSON.stringify(authority.header) || now.lastSeq<=authority.lastSeq || now.sourceEvents<=authority.sourceEvents)throw deny();
            const snap=await readSession({root,project,sessionId,read,readOnly:true});
            const old=snap.events.filter(e=>e.seq<=authority.lastSeq);
            if(JSON.stringify(snap.manifest)!==JSON.stringify(now) || JSON.stringify(old)!==prefix || JSON.stringify(await acl())!==JSON.stringify(now))throw deny();
        }
        authorize();
    }
    return {sessionId,async readRaw(){
        authority=await acl();if(!authority)return null;
        const m=authority, file=join(root,project,sessionId,'events.jsonl.zst');
        // Missing data is distinct from a missing/untrusted sticky ACL.
        try{
            const st=await plain(file,true);if(!st || !Number.isSafeInteger(m.eventBytes) || m.eventBytes!==st.size)return null;
            const a=await readSession({root,project,sessionId,read});
            // v1's omitted is whole-event count; v3 explicitly classifies it.
            const omitted=m.omittedByClass?.event??(a.legacy?m.omitted:undefined);
            let last=-1;for(const e of a.events){if(!Number.isSafeInteger(e.seq) || e.seq<=last || e.seq>m.lastSeq)return null;last=e.seq;}
            if(!Number.isSafeInteger(m.lastSeq) || !Number.isSafeInteger(omitted) || omitted<0 || m.storedEvents!==a.events.length || m.sourceEvents!==a.events.length+omitted || m.sourceEvents!==m.lastSeq+1)return null;
            // The official Session.seq is the next log offset, not the last seq.
            // Read only that scalar on raw success, never materialize DSH rows.
            if(JSON.stringify(a.manifest)!==JSON.stringify(m) && !a.legacy)throw deny();
            prefix=JSON.stringify(a.events);
            const messages=projectEvents(a.events,state,check);await check();
            const tip=session.seq;
            // prepare() can append exactly one non-message end-of-seed marker.
            const markerOnly=tip===m.sourceEvents+1 && session.firstLiveSeq===m.sourceEvents && session.eventAt?.(m.sourceEvents)?.type==='session/end-seed';
            if((state.transcriptLastSeq??-1)>m.lastSeq || (!Number.isSafeInteger(tip) || (tip!==m.sourceEvents && !markerOnly)))return null;
            state.transcriptSource='raw';return messages;
        }catch(e){if(e.code==='EXTRACT_DENIED' || e.code==='EACCES' || e.code==='EPERM' || /^RAW_(MIGRATING|RECOVERY)/.test(e.code??''))throw deny();return null;}
    },async readDsh(){
        if(state.archiveOnly)throw Object.assign(Error('archived event data unavailable'),{code:'RAW_UNAVAILABLE'});
        prefix=null;
        await check();const rows=readOwn();
        // This is the attached host's own persisted v4 log, never a global id lookup.
        if(!Array.isArray(rows) || !rows.length || rows.length!==session.seq || !rows.every((e,i)=>e?.seq===i) || rows.at(-1).seq<Math.max(state.transcriptLastSeq??-1,Number.isSafeInteger(authority?.lastSeq)?authority.lastSeq:-1))return [];
        const messages=projectEvents(rows,state,check);authorize();state.transcriptSource='dsh';return messages;
    }};
}
