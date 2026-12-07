import path from 'node:path';
import {readdir,writeFile,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
async function writeQuarantine(file,rows){
    const tmp=file+'.'+randomUUID()+'.tmp';
    await writeFile(tmp,JSON.stringify(rows),{flag:'wx',mode:0o600,flush:true});
    await rename(tmp,file);
}
import {bytes,directory,entry,hash,journal,validId} from './dream-mechanical-journal.js';
const core = name => import(new URL(name,import.meta.resolve('@harnmem/core')));
const [{exclusive},{derived},{recoverAuditTail}] = await Promise.all([
    core('home-lock.js'),core('dream-mechanical-derived.js'),core('generation.js')]);
// The A rules never come from a mutable file path: the pinned loader hashes the
// validator's bytes and executes those same bytes, so an edited rule file fails
// closed instead of silently running. See dream-mechanical-rules.js.
const {loadPinnedRules} = await import('./dream-mechanical-rules.js');
const rules = await loadPinnedRules();
const rulesReceipt = Object.freeze({validator:rules.validatorSha256,rules:rules.rulesSha256,config:rules.configDigest});
const readSource = rules.parseSource;
const decide = rules.evaluate;
const symptomKinds = new Set(rules.RULES.symptoms);
const contained=(a,b)=>{const rel=path.relative(a,b);return rel==='' || (!path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep));};
const isRunId = id => typeof id==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id);

export function createDreamMechanicalRunner({home,journalDir,scope,project,lookup,validateRefs,clock=Date.now,config={}}) {
    if (!path.isAbsolute(home)||!path.isAbsolute(journalDir)||!scope||typeof scope!=='string'||config.readOnly)throw Error('explicit writable domain required');
    if(project!=null && (!validId(project)||/^(?:manifest|user|__proto__|constructor|prototype)$/i.test(project)))throw Error('invalid project');
    home=path.resolve(home);journalDir=path.resolve(journalDir);
    if(contained(home,journalDir)||contained(journalDir,home))throw Error('journal must be separate from home');
    const domain={home,journalDir,scope,project:project??null};
    const shard=project?{name:project,scope:'project',project}:{name:'user',scope:'user'};
    const dir=project?path.join(home,'memories','projects',project):path.join(home,'memories','user');
    const fixed={seq:path.join(home,'state','seq.json'),audit:path.join(home,'state','audit.jsonl'),cache:path.join(home,'index',shard.name+'.json'),manifest:path.join(home,'index','manifest.json'),markdown:path.join(dir,'MEMORY.md')};
    function target(key){
        if(Object.hasOwn(fixed,key))return fixed[key];
        const [kind,id,...rest]=key.split(':');
        if(!validId(id)||rest.length)throw Error('invalid journal destination');
        if(kind==='record')return path.join(dir,id+'.md');
        if(kind==='hot')return path.join(journalDir,'hot-'+hash(id)+'.json');
        throw Error('invalid journal key');
    }
    async function inspect(){
        const sources=new Map(), quarantine=[];
        const cacheFile=path.join(journalDir,'quarantine.json');
        const old=JSON.parse((await bytes(cacheFile))?.toString() ?? '[]');
        if(!Array.isArray(old)) throw Error('invalid quarantine registry');
        for(const name of await readdir(await directory(dir))){
            if(!name.endsWith('.md')||name==='MEMORY.md')continue;
            const id=name.slice(0,-3);if(!validId(id))throw Error('unsafe record filename');
            const raw=await bytes(target('record:'+id));
            if(raw===null) throw Object.assign(Error('record disappeared'),{code:'EAGAIN'});
            const revision=hash(raw), code='INVALID_RECORD', domain=scope+'/'+shard.name;
            const prior=old.find(q=>q.domain===domain && q.id===id && q.revision===revision && q.code===code && q.validator===rules.validatorSha256);
            if(prior){quarantine.push(prior);continue;}
            try { sources.set(id,readSource(raw,id,project)); }
            catch(error) {
                const position=/ field=([A-Za-z0-9_.-]+) line=(\d+)$/.exec(error.message);
                quarantine.push({domain,id,revision,code,validator:rules.validatorSha256,
                    ...(position?{field:position[1],line:Number(position[2])}:{})});
            }
        }
        quarantine.sort((a,b)=>a.id.localeCompare(b.id));
        if(JSON.stringify(old)!==JSON.stringify(quarantine)) await writeQuarantine(cacheFile,quarantine);
        if(!sources.size && !quarantine.length)throw Error('empty mechanical fixture/shard');
        return {sources,quarantine};
    }
    async function plan(items,sources,ctx,quarantine){
        const now=clock();if(!Number.isSafeInteger(now)||now<=0)throw Error('invalid clock');
        const staged=new Map(),results=[],edits=new Set(),keepers=new Set(),guards={};
        const read=async key=>staged.has(key)?staged.get(key).after:bytes(target(key));
        async function stage(key,after){const before=staged.has(key)?staged.get(key).before:await bytes(target(key));staged.set(key,{before,after});}
        for(const item of items){
            const {kind,targetId:id}=item,source=sources.get(id);
            const report=why=>results.push({kind,targetId:id,action:'report',why});
            if(item.scope!==scope || !source?.bound || !symptomKinds.has(kind)){report('unknown target, scope or symptom');continue;}
            if(kind==='missing_display'){report('pinned record omitted from hot context');continue;}
            if(edits.has(id)||keepers.has(id)){report('target already used');continue;}
            const grant=kind==='validTo_expired'?null:await lookup?.({home,scope,kind,targetId:id});
            let refs,keep;
            if(grant?.kind==='append_refs' && grant.targetId===id && grant.beforeSha256===hash(source.raw) && validateRefs && Array.isArray(grant.refs) && grant.refs.length){
                const checked=await validateRefs(grant.refs,{home,scope,targetId:id});
                if(Array.isArray(checked)&&checked.length===grant.refs.length && checked.every((r,i)=>r?.verified===true && typeof r.session==='string' && r.session.trim() && Number.isSafeInteger(r.seq) && r.seq>=0 && r.seq===grant.refs[i].seq && r.session===grant.refs[i].session))refs=checked.map(({session,seq})=>({session,seq,verified:true}));
            }
            if(grant?.kind==='fold_exact'&&!edits.has(grant.keepId))keep=sources.get(grant.keepId);
            const diff=decide({source,kind,grant,now,verifiedRefs:refs,keep});
            if(diff.action==='edit' && quarantine.length){report('incomplete shard');continue;}
            if(diff.action==='report'){report(diff.why);continue;}
            const class_=rules.classOf(diff.action==='hot_archive'?'hot_archive':grant.kind);
            if(diff.action==='hot_archive'){
                const key='hot:'+id, before=await read(key);
                const after=Buffer.from(JSON.stringify({scope,targetId:id,validTo:diff.validTo,sourceSha256:diff.sourceSha256})+'\n');
                if(before?.equals(after)){report('already archived');continue;}
                await stage(key,after);guards[id]=hash(source.raw);
            }else{
                const after=Buffer.from(diff.after),next=readSource(after,id,project);
                await stage('record:'+id,after);sources.set(id,next);
                // MEMORY.md is rebuilt separately from committed notes.
                if(keep){keepers.add(keep.record.id);guards[keep.record.id]=hash(keep.raw);}
            }
            edits.add(id);results.push({kind,targetId:id,action:diff.action==='edit'?grant.kind:diff.action,class:class_});
        }
        if([...staged.keys()].some(k=>k.startsWith('record:'))){
            // Only now is the search configuration load-bearing: the derived cache
            // must be the one the pin froze, or A would rewrite indexes the reader
            // would otherwise build differently.
            const configDigest=rules.digestConfig(config);
            if(configDigest!==rules.configDigest)throw Error('mechanical config does not match the pin: '+configDigest);
            const files = new Map([...sources].map(([id,s])=>[id+'.md',s.raw]));
            await derived({files,shard,config,now,stage,read});
            for(const [id,s] of sources)if(!staged.has('record:'+id))guards[id]=hash(s.raw);
        }
        const entries=[...staged].map(([key,{before,after}])=>entry(key,before,after)).filter(e=>e.beforeHash!==e.afterHash);
        return {runId:ctx.runId,guards,entries,summary:{status:'done',runId:ctx.runId,changed:edits.size,reported:results.length-edits.size,items:results,quarantinedCount:quarantine.length,mechanical:rulesReceipt}};
    }
    async function execute(ctx,undo){
        if(!isRunId(ctx?.runId)||typeof ctx.assertLease!=='function')throw Error('invalid runId or missing lease');
        let items,key;
        if(!undo){
            const ceiling=Math.min(rules.maxItemsPerRun,Number.isInteger(ctx.maxItems)?Math.min(ctx.maxItems,20):rules.maxItemsPerRun);
            if(!Number.isInteger(ctx.maxItems??rules.maxItemsPerRun) || ctx.lane!=='mechanical'||!Array.isArray(ctx.items)||!ctx.items.length || ctx.items.length>ceiling)throw Error('invalid lane or empty/oversize batch');
            items=ctx.items.map(({kind,targetId,scope})=>({kind,targetId,scope}));key=hash(JSON.stringify(items));
        }
        await directory(home);await directory(journalDir);
        return exclusive({home},async()=>{
            const wal=journal(domain,target,ctx);await wal.lease();
            let j=await wal.load();
            for (const name of ['maintenance.undo.json','maintenance.undo.json.prepare']) {
                if (await bytes(path.join(home,'state',name))!==null)throw Error('core maintenance recovery required');
            }
            await recoverAuditTail(home);
            if(undo && j && j.status!=='undone')await wal.reserve(j,'undoing');
            const {sources,quarantine}=await inspect();
            if(j && !undo && j.key!==key)throw Error('runId reused with different items');
            if(undo && !j)throw Error('unknown runId');
            if(j?.status==='undone'){await wal.clear();if(!undo)throw Error('run already undone');return {status:'undone',runId:j.runId};}
            if(!undo && j?.status==='done'){await wal.clear();return j.summary;}
            if(j?.status==='undoing' && !undo)throw Error('undo in progress');
            if(!j){j=await plan(items,new Map(sources),ctx,quarantine);j.key=key;
                if(j.entries.some(e=>e.key==='cache'))j.sourceIds=[...sources.keys()].sort();
            }
            if(quarantine.length && (j.sourceIds || j.entries.some(e=>e.key==='cache')))throw Error('incomplete shard during mechanical recovery');
            if(!undo)await wal.reserve(j,'prepared');
            if(j.sourceIds && JSON.stringify(j.sourceIds)!==JSON.stringify([...sources.keys()].sort()))throw Error('shard membership conflict');
            for(const [id,digest] of Object.entries(j.guards))if(!sources.has(id)||hash(sources.get(id).raw)!==digest)throw Error('source revision conflict: '+id);
            await wal.transfer(j,undo);
            return undo?{status:'undone',runId:j.runId}:j.summary;
        },false);
    }
    return {run:ctx=>execute(ctx,false),undo:ctx=>execute(ctx,true)};
}
