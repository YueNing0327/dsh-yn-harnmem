import { promises as fs } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { archives, readArchive, rawOwners, validCoordinate } from './archive.js';
import {redactRawText} from './redaction.js';
import {redactFields} from '@harnmem/core';

export const explicitAlias = s => /^(?:记住[，,：:]?\s*)?(mem_[\w-]+)\s*(?:的别名是|又名|也叫|alias:)\s*([\p{L}\p{N}_-]{1,32})$/iu.exec(s);
function tokenize(s){
  const out = new Set(); const low = s.toLowerCase();
  const lat = low.match(/[a-z0-9_@.\-]{2,}/g);
  if (lat) for (const w of lat) out.add(w);
  const runs = low.match(/[\u4e00-\u9fff]+/g);
  if (runs) for (const r of runs) {
    if (r.length === 1) continue;
    for (let j = 0; j + 2 <= r.length; j++) out.add(r.slice(j, j + 2));
  }
  return out;
}
const SIG = [
  [/记住|以后|今后|下次|别再|不要再|不要再|不许|禁止|只准|必须|默认|总是|每次|一律/g, 3, "规则"],
  [/不是[^，。]{0,10}而是|我说的是|你搞错|错了|改成|应该是|别用|不要用|纠正/g, 3, "纠正"],
  [/就这么|按这个|用这个|决定|先这样|定了|口径|约定|标准是/g, 2, "决定"],
  [/我更|我觉得应该|我喜欢|我讨厌|我倾向|受不了|不喜欢|优先|偏好/g, 2, "偏好"],
];
function sentences(txt){
  return txt.split(/[。！？\n；;]+|(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length >= 12 && s.length <= 300);
}
function candidate(s, mems, threshold) {
      let score = 0; const hits = [];
      for (const [re, w, tag] of SIG) { re.lastIndex = 0; if (re.test(s)) { re.lastIndex = 0; const c = (s.match(re) || []).length; score += w * Math.min(c, 2); hits.push(tag); } }
      if (score < 3) return null;
      if (/^[\[（(]?工具|^命令|^\$ /.test(s)) return null;
      if (/##\s|任务：|^# /.test(s)) return null;
      if ((s.match(/禁止/g) || []).length >= 2) return null;
      if (s.length > 200 && (s.match(/[\x60]/g) || []).length >= 3) return null;
      const st = tokenize(s);
      if (st.size < 6) return null;
      let best = 0, bestMem = null;
      for (const mm of mems) {
        let inter = 0;
        for (const tk of st) if (mm.toks.has(tk)) inter++;
        const ov = inter / st.size;
        if (ov > best) { best = ov; bestMem = mm; }
      }
    if (best >= threshold) return null;
    return { sentence: s, score, signals: hits, bestMemory: {id: bestMem?.id ?? null, title: bestMem?.title ?? null, overlap: best} };
}

async function receiptFiles(dir) {
    try {
        const entries = await fs.readdir(dir, {withFileTypes:true});
        return entries.filter(e => e.isFile() && e.name.endsWith('.json')).map(e => e.name).sort();
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
}

async function autoCandidate(dir, name) {
    const row = JSON.parse(await fs.readFile(join(dir, name), 'utf8'));
    if (row?.kind !== 'auto-dream') return null;
    if (!row.candidate || typeof row.candidate !== 'object' || Array.isArray(row.candidate))
        throw new Error('invalid auto-dream candidate');
    return {...row.candidate, receipt:name};
}

function validDecision(row,name) {
    return row?.receipt === name && (row.verdict === 'dropped' ? !Object.hasOwn(row,'memoryId') : row.verdict === 'stored' && typeof row.memoryId === 'string' && !!row.memoryId.trim());
}
function validReviewed(row) {
    return row?.kind === 'presented' || (row?.kind === 'auto-dream' && row.candidate && typeof row.candidate === 'object' && !Array.isArray(row.candidate));
}
async function receiptState(file, valid) {
    let text;
    try { text=await fs.readFile(file,'utf8'); } catch (e) { if(e.code==='ENOENT') return 'absent'; throw e; }
    try { return valid(JSON.parse(text)) ? 'valid' : 'corrupt'; } catch { return 'corrupt'; }
}
// Called under the home lock. Keep damaged bytes for review before retrying.
async function publishReceipt(file,value,valid,authorize,onPublished) {
    const status=await receiptState(file,valid);
    if(status==='valid') return 'valid';
    const tmp=file+'.'+randomUUID()+'.tmp';
    try {
        await fs.writeFile(tmp,JSON.stringify(value)+'\n',{flag:'wx',flush:true});
        if(authorize && !await authorize()) return 'denied';
        if(status==='corrupt') await fs.rename(file,file+'.'+randomUUID()+'.corrupt');
        await fs.rename(tmp,file);
        onPublished?.();
        return status;
    } finally {await fs.rm(tmp,{force:true});}
}
async function pendingAuto(root) {
    const reviewed=join(root,'reviewed'), judged=join(root,'judged'), done=new Set();
    const autoCandidates=[],unreadable=[],corrupt=[];
    for (const name of await receiptFiles(judged)) {
        if(await receiptState(join(judged,name),r=>validDecision(r,name))==='valid') done.add(name);
        else corrupt.push('judged/'+name);
    }
    for (const name of await receiptFiles(reviewed)) {
        if(await receiptState(join(reviewed,name),validReviewed)!=='valid') {unreadable.push(name);corrupt.push('reviewed/'+name);continue;}
        if(!done.has(name)) {const row=await autoCandidate(reviewed,name);if(row) autoCandidates.push(row);}
    }
    return {autoCandidates,unreadable,...(corrupt.length?{corrupt}:{})};
}
async function judgeAuto(engine,root,input,prove,publication,onPublished,onAuthorized) {
    const {receipt,verdict,memoryId}=input??{};
    if(typeof receipt!=='string'||!['stored','dropped'].includes(verdict)) throw Error('invalid judge');
    if(!validDecision(input,receipt)) throw Error('invalid judge.memoryId for '+verdict);
    const reviewed=join(root,'reviewed');
    const cached=(await receiptFiles(reviewed)).includes(receipt) && await autoCandidate(reviewed,receipt);
    if(!cached) throw Error('invalid judge.receipt');
    const dir=join(root,'judged');await fs.mkdir(dir,{recursive:true});
    const file=join(dir,receipt), valid=r=>validDecision(r,receipt);
    if(!await prove(cached)) throw Error('invalid judge.receipt');
    onAuthorized(cached);
    if(await receiptState(file,valid)==='valid') return {receipt,alreadyJudged:true};
    if(verdict==='stored' && !/^mem_[a-zA-Z0-9_-]+$/.test(memoryId)) throw Error('invalid judge.memoryId: record does not exist');
    // 2026-11-25 克：engine.store.findRecord 只查本地 shard，shared 层记录必然查不到，
    // 于是 shared 条目永远判不了。engine.read 走 retriever.read，其在 findShardFor 落空时会回退 sharedRecords(config.sharedDir)。
    if(verdict==='stored' && !(await engine.store.findRecord(memoryId))) {
        let shared=null;
        try { shared=await engine.read(memoryId); } catch { shared=null; }
        if(!shared) throw Error('invalid judge.memoryId: record does not exist');
    }
    const decision={receipt,verdict,...(verdict==='stored'?{memoryId}:{})};
    const status=await publishReceipt(file,{...decision,publication},valid,()=>prove(cached),()=>onPublished(file,cached));
    if(status==='denied') throw Error('invalid judge.receipt');
    return status==='valid' ? {receipt,alreadyJudged:true} : {...decision,alreadyJudged:false};
}

// Legacy scope=all/user scans all archives; project restricts messages to this project tree.
export async function dream(engine, options = {}, onlySession, window, blocked = () => false) {
    async function allowed(session) {
        if (!validCoordinate({session,seq:0}) || blocked(session)) return false;
        try {
            const owners = await rawOwners(session,true);
            return !blocked(session) && owners.length < 2 && !owners.some(o => o.sensitive || o.problem ||
                ((engine.config.sharedDir || scope === 'project') && o.project !== engine.project.id) ||
                o.manifest?.header?.parentSession || o.manifest?.header?.delegationDepth > 0 || o.manifest?.header?.origin === 'subagent');
        } catch { return false; }
    }
    if(engine.config?.readOnly) throw Error('read-only');
    if(options.aliasReview!==undefined)return redactFields(await engine.pendingAliases(options.aliasReview));
    if (options.hotReview!==undefined) return redactFields(await engine.reviewHot(options.hotReview));
    const { hours = 72, limit = 40, scope = 'all' } = options;
    const threshold = engine.config.governance?.dreamThreshold ?? 0.4;
    if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(limit) || limit < 1 || !['user','project','all'].includes(scope)) throw new Error('invalid hours, limit or scope');
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error('dreamThreshold must be in [0,1]');
    if (Object.hasOwn(options, 'judge') && Object.hasOwn(options, 'includeAuto'))
        throw new Error('invalid parameters: judge and includeAuto are mutually exclusive');
    if (Object.hasOwn(options, 'includeAuto') && typeof options.includeAuto !== 'boolean')
        throw new Error('invalid includeAuto: expected boolean');
    const root = join(engine.store.home, 'dream');
    const since = window?.start ?? Date.now() - hours * 3600000, mems = [];
    for (const shard of await engine.store.listShards()) {
        const outOfScope = (scope === 'user' && shard.scope !== 'user') || (scope === 'project' && shard.project !== engine.project.id);
        if (outOfScope) continue;
        for (const m of (await engine.store.readShard(shard)).records) {
            if (m.sensitive || m.status !== 'active') continue;
            const toks = tokenize([m.title, m.description, ...(m.aliases || []), m.content.slice(0,2000)].join(' '));
            mems.push({ id: m.id, title: m.title, toks });
        }
    }
    // All consumers, including old pending receipts, prove against the same source.
    const hash = s => createHash('sha256').update(s).digest('hex');
    async function authorized(session, files, skipped) {
        if ((onlySession && session !== onlySession) || !await allowed(session)) return null;
        try {
            files ??= (await archives(session)).get(session);
            if (!files) return null;
            const archive = await readArchive(files,session,false,undefined,true);
            const h = archive.header;
            if (h?.id !== session || h.sensitive || h.parentSession || h.delegationDepth > 0 || h.origin === 'subagent') return null;
            if ((engine.config.sharedDir || scope === 'project') && h.projectId != null && h.projectId !== engine.project.id) return null;
            if (engine.config.sharedDir && !engine.ownsWorkspace(h.cwd)) return null;
            if (scope === 'project') {
                if (!h.cwd) return null;
                const rel = relative(engine.project.root,h.cwd);
                if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
            }
            return await allowed(session) ? archive.events : null;
        } catch { skipped?.push({session,error:'archive-unreadable'}); return null; }
    }
    function* rows(session,e,fresh,aliases) {
        if(e.type !== 'user/message' || e.source !== 'user' || !Number.isFinite(e.time) ||
            (fresh && !(e.time >= since && e.time < (window?.end ?? Infinity)))) return;
        const body=redactRawText(e.text).replace(/\s+/g,' ').trim();
        if(body.includes('这是来自会话') || body.includes('任务 ID：')) return;
        for(const s of sentences(body)) {
            const c=candidate(s,mems,fresh ? threshold : Infinity) ?? (aliases && explicitAlias(s) ? {sentence:s,score:3,signals:['别名'],bestMemory:{id:null,title:null,overlap:0}} : null);
            if(c) yield {...c,session,seq:e.seq,time:e.time};
        }
    }
    async function prove(ref,fresh=false) {
        if(!validCoordinate(ref) || !Number.isFinite(ref.time)) return null;
        const events=await authorized(ref.session);
        const e=events?.find(e=>e.seq===ref.seq && e.time===ref.time);
        if(!e) return null;
        for(const {score,...row} of rows(ref.session,e,fresh,!fresh || !!window)) {
            const matches=ref.sentenceHash!==undefined ? hash(row.sentence)===ref.sentenceHash
                : typeof ref.sentence==='string' && row.sentence===redactRawText(ref.sentence);
            const receiptOK=ref.receipt===undefined || [row.sentence,ref.sentence].some(s=>typeof s==='string' && hash(s.slice(0,24))+'.json'===ref.receipt);
            if(matches && receiptOK && !blocked(ref.session)) return row;
        }
        return null;
    }
    if (Object.hasOwn(options,'judge')) {
        const publication=randomUUID();
        let written;
        const remember=(file,ref)=>{written={file,ref};};
        const revoke=()=>engine.store.exclusive(async()=>{
            const {file}=written;
            if(await receiptState(file,r=>r?.publication===publication)==='valid') await fs.unlink(file);
        });
        let result, justified, ref;
        try {
            result=await engine.store.exclusive(()=>judgeAuto(engine,root,options.judge,prove,publication,remember,r=>{ref=r;}));
            justified=!!ref && !!await prove(ref);
        } finally {
            if(written && (!justified || blocked(written.ref.session))) { justified=false; await revoke(); }
        }
        if(!justified || blocked(ref.session)) throw Error('invalid judge.receipt');
        return result;
    }
    const seen=new Map(), skipped=[];
    for(const [session,files] of await archives(onlySession,since)) {
        for(const e of await authorized(session,files,skipped) ?? []) for(const c of rows(session,e,true,!!window)) {
            const key=c.sentence.slice(0,24), prev=seen.get(key);
            if(!prev || c.score>prev.score || (c.score===prev.score && c.time<prev.time)) seen.set(key,c);
        }
    }
    const hotReview = await engine.reviewHot();
    const pendingAliases = await engine.pendingAliases({hours});
    const dir=join(root,'reviewed');
    await fs.mkdir(dir,{recursive:true});
    const created=[], publication=randomUUID();
    const out=await engine.store.exclusive(async()=>{
        const recovered=[];
        for(const c of [...seen.values()].sort((a,b)=>b.score-a.score || a.time-b.time)) {
            const row=await prove(c,true);
            if(!row) continue;
            const name=hash(row.sentence.slice(0,24))+'.json';
            const ref={session:row.session,seq:row.seq,time:row.time,sentenceHash:hash(row.sentence)};
            // Persist no sentence, title or model-supplied fields. Recheck after lock acquisition.
            const receipt=onlySession || window ? {kind:'auto-dream',candidate:ref,publication} : {kind:'presented',publication};
            const prior=await publishReceipt(join(dir,name),receipt,validReviewed,()=>prove(ref,true));
            if(prior==='valid' || prior==='denied') continue;
            if(prior==='corrupt') recovered.push('reviewed/'+name);
            created.push({ref,name});
            if(created.length>=limit) break;
        }
        const extra=options.includeAuto ? await pendingAuto(root) : {};
        const corrupt=[...new Set([...recovered,...(extra.corrupt??[])])];
        return {skipped,hotReview,pendingAliases,...extra,...(corrupt.length?{corrupt}:{})};
    });
    const auto=[];
    for(const ref of out.autoCandidates ?? []) {
        const row=await prove(ref);
        if(row) auto.push({...row,receipt:ref.receipt});
    }
    // Recheck after the home lock is released as the host can revoke during its I/O.
    // Compare the publication id before undoing our own write; never delete a prior/replaced receipt.
    const candidates=[], denied=new Set();
    for(const {ref,name} of created) {
        const row=await prove(ref,true);
        if(row) candidates.push(row); else denied.add(name);
    }
    for (;;) {
        for(const {ref,name} of created) if(blocked(ref.session)) denied.add(name);
        const undo=created.filter(entry=>denied.has(entry.name) && !entry.undone);
        if(!undo.length) break;
        await engine.store.exclusive(async()=>{
            for(const entry of undo) {
                const file=join(dir,entry.name);
                if(await receiptState(file,r=>r?.publication===publication)==='valid') await fs.unlink(file);
                entry.undone=true;
            }
        });
    }
    if(out.autoCandidates) out.autoCandidates=auto.filter(r=>!denied.has(r.receipt) && !blocked(r.session));
    return redactFields({...out,candidates:candidates.filter(r=>!denied.has(hash(r.sentence.slice(0,24))+'.json') && !blocked(r.session))});
}
