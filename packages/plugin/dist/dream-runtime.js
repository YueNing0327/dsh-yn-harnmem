// Host-owned scheduler callbacks. Model-facing tools never receive this object.
import {createHash,randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {lockHome} from '@harnmem/core';
import {evidenceKey as signalEvidenceKey} from './dream-signals.js';
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const token = s => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,100}$/i.test(s);
async function plainDir(p, create=false) {
    if (create) await fs.mkdir(p,{recursive:true,mode:0o700});
    if (path.relative(path.resolve(p),await fs.realpath(p)) !== '' || !(await fs.lstat(p)).isDirectory()) throw Error('unsafe dream directory');
    return p;
}
async function read(p) { try {return JSON.parse(await fs.readFile(p,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;return null;} }
async function save(p,data) {
    const tmp=p+'.'+randomUUID()+'.tmp';
    await fs.writeFile(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
    await fs.rename(tmp,p);
}
async function regular(p) {
    try {const s=await fs.lstat(p);return s.isFile() && path.relative(path.resolve(p),await fs.realpath(p))==='';}
    catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')return false;throw e;}
}
export function createDreamRuntime({settings,prime,lookup,validateRefs,clock=Date.now,journalRoot}) {
    const base=path.resolve(settings.home);
    const root=path.resolve(journalRoot ?? (base+'.dream-journal'));
    if(root===base || !path.relative(base,root).startsWith('..'+path.sep)) throw Error('dream journal must be outside the memory store');
    const safeItem=x=>({scope:x.scope,kind:x.kind,targetId:x.targetId});
    function home(scope){if(!token(scope))throw Error('invalid dream scope');return scope==='root'?base:path.join(base,'ws',scope);}
    async function runner(group){
        const target=await plainDir(home(group.scope));
        const dir=await plainDir(path.join(root,'mechanical',hash([group.scope,group.project])),true);
        const {createDreamMechanicalRunner}=await import('./dream-mechanical.js');
        return createDreamMechanicalRunner({home:target,journalDir:dir,scope:group.scope,project:group.project??undefined,clock,lookup,validateRefs});
    }
    async function buildGroups(items){
        const groups=new Map(), reports=[];
        const seen = new Set();
        for(const item of items){
            const key = JSON.stringify([item.scope,item.kind,item.targetId]);
            if (seen.has(key)) continue;
            seen.add(key);
            const {scope,kind,targetId}=safeItem(item);
            const dir=await plainDir(home(scope));
            if(!/^mem_[0-9A-Z]{12,40}$/.test(targetId)){reports.push({scope,kind,targetId,reason:'no_record_target'});continue;}
            const locations=[];
            if(await regular(path.join(dir,'memories','user',targetId+'.md')))locations.push(null);
            if(scope!=='root' && await regular(path.join(dir,'memories','projects',scope,targetId+'.md')))locations.push(scope);
            if(locations.length!==1){reports.push({scope,kind,targetId,reason:'no_unique_private_record'});continue;}
            const project=locations[0], groupKey=hash([scope,project]);
            if(!groups.has(groupKey))groups.set(groupKey,{scope,project,items:[]});
            groups.get(groupKey).items.push({scope,kind,targetId});
        }
        return {groups:[...groups.values()],reports};
    }
    async function withRun(runId,fn){
        if(!token(runId))throw Error('invalid dream run id');
        const d=await plainDir(path.join(root,'runs',runId),true);
        // This private run journal is a lock domain, not a recoverable memory store.
        return lockHome({home:d},()=>fn(path.join(d,'run.json')),false);
    }
    async function execute(ctx){
        const {runId,lane}=ctx;
        const items=ctx.items;
        if(!Array.isArray(items)||items.length>20||!['mechanical','judgment'].includes(lane)||typeof ctx.assertLease!=='function')throw Error('invalid dream batch');
        if (items.some(s => !token(s?.scope))) throw Error('dream signal requires explicit scope');
        if(!items.length && lane==='mechanical')throw Error('empty mechanical batch');
        const digest=hash([lane,items]);
        return withRun(runId,async file=>{
            await ctx.assertLease();
            let row=await read(file);
            if(row && (row.digest!==digest || row.runId!==runId))throw Error('dream run id reused');
            if(row?.status==='done')return row.summary;
            if(row && row.status!=='running')throw Error('dream run closed');
            if(!row){
                const plan=lane==='mechanical'?await buildGroups(items):{groups:[],reports:[]};
                row={v:1,runId,lane,digest,status:'running',...plan,completed:[],createdAt:clock()};
                await save(file,row);
            }
            let changed=0, pending=row.reports.length;
            const consumedEvidenceKeys=[];
            if(lane==='mechanical'){
                for(let i=row.completed.length;i<row.groups.length;i++){
                    const g=row.groups[i],id='m-'+hash([runId,g.scope,g.project]).slice(0,32);
                    await ctx.assertLease();
                    const m=await runner(g), out=await m.run({...ctx,runId:id,items:g.items});
                    if(out?.status!=='done')throw Error('mechanical shard incomplete');
                    row.completed.push({id,changed:out.changed,reported:out.reported});await save(file,row);
                }
                changed=row.completed.reduce((n,x)=>n+x.changed,0);pending+=row.completed.reduce((n,x)=>n+x.reported,0);
            }else{
                // Signals can only identify work. A provisioned host resolves allowed originals, evidence and domain.
                const selection = items.length && prime ? await prime.select(structuredClone(items),ctx.signal) : [];
                if (!Array.isArray(selection) || selection.length > items.length) throw Error('invalid dream candidate selection');
                if (items.length && (!prime || selection.length === 0)) throw Error('dream reviewer unavailable or no candidate selected');
                // Resolve each candidate to exactly one source *before* granting the runner a write opportunity.
                // Never use a bare evidence id outside its own scope, or pick a winner in an ambiguous group.
                const mapped = selection.map(candidate => {
                    const matches = items.filter(s => typeof s.evidenceKey === 'string' && s.evidenceKey &&
                        candidate?.scope === s.scope &&
                        (candidate?.evidenceKey === signalEvidenceKey(s) || candidate.evidenceKey === s.evidenceKey));
                    return matches.length === 1 ? signalEvidenceKey(matches[0]) : null;
                });
                const indices = mapped.flatMap((key,i) => key && mapped.indexOf(key) === mapped.lastIndexOf(key) ? [i] : []);
                const candidates = indices.map(i => selection[i]);
                if (items.length && (!candidates.length || candidates.length !== selection.length)) throw Error('no unambiguous scoped candidate');
                if(candidates.length && prime){
                    await ctx.assertLease();
                    const out=await prime.run({...ctx,candidates});
                    if(!Array.isArray(out)||out.length!==candidates.length)throw Error('incomplete prime receipts');
                    const {checkPrimeReceipt}=await import('./dream-prime.js');
                    const effects = new Set();
                    for (const [i,receipt] of out.entries()) {
                        checkPrimeReceipt(receipt,candidates[i],runId,i);
                        if(receipt.status==='needs_review') consumedEvidenceKeys.push(mapped[indices[i]]);
                        if(receipt.status==='published') {
                            if (effects.has(receipt.effectId)) throw Error('duplicate publish receipt');
                            effects.add(receipt.effectId);
                            consumedEvidenceKeys.push(mapped[indices[i]]);
                            changed++;
                        }
                    }
                    row.prime=out;pending=items.length-changed;
                }else pending=items.length;
                row.reports=items.map(safeItem);
            }
            row.status='done';row.summary={status:'done',runId,changed,pending,produced:true,consumedEvidenceKeys};
            await save(file,row);return row.summary;
        });
    }
    async function undo({runId,assertLease,signal,owner}){
        if(typeof assertLease!=='function')throw Error('undo requires an exclusive operator guard');
        return withRun(runId,async file=>{
            const row=await read(file);if(row?.status==='undone')return {status:'undone',runId};
            if(!['done','undoing'].includes(row?.status))throw Error('unknown or incomplete run');
            await assertLease();row.status='undoing';row.reversed??=[];await save(file,row);
            if(row.prime && row.summary.changed){
                if(typeof owner?.undo!=='function')throw Error('authenticated owner undo capability required');
                for(const receipt of [...row.prime].reverse()){
                    if(receipt.status!=='published')continue;
                    await assertLease();const out=await owner.undo({effectId:receipt.effectId});
                    if(!['undone','unchanged'].includes(out?.status))throw Error('prime undo incomplete');
                }
            }
            for(let i=row.completed.length-1;i>=0;i--){
                if(row.reversed.includes(i))continue;
                await assertLease();const m=await runner(row.groups[i]);await m.undo({runId:row.completed[i].id,signal,assertLease});
                row.reversed.push(i);await save(file,row);
            }
            row.status='undone';await save(file,row);return {status:'undone',runId};
        });
    }
    return Object.freeze({runMechanical:execute,runJudgment:execute,undo,journalRoot:root});
}
