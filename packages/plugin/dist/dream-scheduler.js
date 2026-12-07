import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lockHome } from '@harnmem/core';
import { classifySignals, readDreamSignals, symptomKey, evidenceKey } from './dream-signals.js';
const MINUTE=60_000, DAY=86_400_000, RETRY=[MINUTE,5*MINUTE,30*MINUTE,120*MINUTE];
const localDay = d => [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
function shift(day,n) { const d=new Date(day+'T12:00:00'); d.setDate(d.getDate()+n); return localDay(d); }
export function calendar(now,time='23:00') {
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('invalid dreamTime');
    const today=localDay(new Date(now)), at=+new Date(today+'T'+time+':00');
    return {day:now>=at?today:shift(today,-1),next:now<at?at:+new Date(shift(today,1)+'T'+time+':00')};
}
async function save(file,data) {
    const bytes=JSON.stringify(data)+'\n';
    if(file.endsWith('ledger-v2.json')) {
        const previous=await fs.readFile(file,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
        if(previous===bytes || (!previous && bytes===JSON.stringify(blank())+'\n')) return;
        if(previous) {
            const prior=JSON.parse(previous);
            for(const [lane,run] of Object.entries(data.runs)) {
                const old=prior.runs[lane];
                if(run?.status!=='pending' || old?.status!=='pending' || run.attempts!==0 || old.attempts!==0)continue;
                // A never-executed queue entry gets a fresh id/creation time each tick.
                prior.runs[lane]={...old,id:run.id,createdAt:run.createdAt};
            }
            if(JSON.stringify(prior)===JSON.stringify(data))return;
        }
    }
    const tmp=file+'.'+randomUUID()+'.prepare';
    try { await fs.writeFile(tmp,bytes,{flag:'wx',flush:true}); await fs.rename(tmp,file); }
    finally { await fs.rm(tmp,{force:true}); }
}
const blank=()=>({version:2,seen:{},evidence:{},days:{},last:{},runs:{mechanical:null,judgment:null},fallbackThrough:null});
async function load(file) {
    let row;
    try { row=JSON.parse(await fs.readFile(file,'utf8')); } catch(e) { if(e.code==='ENOENT') return blank(); throw e; }
    // This file is exclusively v2. Legacy session-delivery state is never imported.
    if(row.version!==2 || !row.runs || !row.seen || !row.evidence || !row.days || !row.last) throw Error('invalid dream ledger v2; explicit migration required');
    for(const r of Object.values(row.runs)) if(r && (!['pending','running','done','partial_done','failed'].includes(r.status) || !Number.isInteger(r.attempts) || r.attempts<0 || r.attempts>5 || !Array.isArray(r.items) || r.items.length>20)) throw Error('invalid dream run');
    return row;
}
function pidAlive(pid) {
    if(!Number.isInteger(pid) || pid<=0) return true;
    try { process.kill(pid,0); return true; } catch(e) { return e.code!=='ESRCH'; }
}
export class DreamScheduler {
    constructor(manager,options={}) {
        if(typeof options!=='object' || options===null) throw Error('dream scheduler requires options object');
        this.manager=manager; this.options=options; this.cfg=manager.settings.governance ?? {};
        this.dir=join(manager.settings.home,'dream','scheduler'); this.file=join(this.dir,'ledger-v2.json');
        this.clock=options.now ?? Date.now; this.leaseMs=options.leaseMs ?? 120_000;
        this.judgmentIdleMs=options.judgmentIdleMs ?? 30*MINUTE;
        this.dailyLimit=options.judgmentDailyLimit ?? 2;
        this.missingDisplayThreshold=options.missingDisplayThreshold ?? 5;
        if(!Number.isInteger(this.missingDisplayThreshold) || this.missingDisplayThreshold<1) throw Error('invalid missingDisplayThreshold');
        if(this.judgmentIdleMs<15*MINUTE || this.judgmentIdleMs>30*MINUTE || ![1,2].includes(this.dailyLimit) || this.leaseMs<1000) throw Error('invalid dream scheduler limits');
        this.readSignals=options.readSignals ?? readDreamSignals;
    }
    idle(now,lane) {
        const s=this.options.activity?.snapshot(now);
        return s?.known===true && s.busy===false && Number.isFinite(s.idleSince) && s.idleSince<=now && now-s.idleSince >= (lane==='mechanical'?3*MINUTE:this.judgmentIdleMs);
    }
    wake() {
        if(this.closed || this.halted || !this.cfg.dreamSchedule) return;
        clearTimeout(this.timer);
        if(this.busy) return;
        this.busy=this.tick().then(ms=>{ this.infraFailures=0; return ms; }).catch(e=>{
            this.manager.log?.error('dream.schedulerFailed',{code:'SCHEDULER_FAILED'});
            this.infraFailures=(this.infraFailures??0)+1;
            return RETRY[Math.min(this.infraFailures-1,RETRY.length-1)];
        }).then(ms=>{
            this.busy=null;
            if(!this.closed) this.timer=setTimeout(()=>this.wake(),Math.max(1,Math.min(ms,MINUTE))).unref();
        });
    }
    async close() { this.closed=true; clearTimeout(this.timer); this.controller?.abort(Error('scheduler closed')); await this.busy; await this.inFlight; await this.scanWork; }
    tick(now=this.clock()) {
        if(this.inFlight) return this.inFlight;
        this.inFlight=this.step(now).finally(()=>{this.inFlight=null;});
        return this.inFlight;
    }
    async locked(fn) { return lockHome({home:this.dir},fn,false); }
    async leaseLive(run,now) {
        if (!Number.isSafeInteger(run?.pid) || !Number.isFinite(run.startedAt) || !Number.isFinite(run.expiresAt) ||
            typeof run.token!=='string' || !run.token) return false;
        let heartbeat;
        try { heartbeat=JSON.parse(await fs.readFile(join(this.dir,run.token+'.heartbeat.json'),'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
        const heartbeatValid = heartbeat?.token===run.token && heartbeat.pid===run.pid && heartbeat.startedAt===run.startedAt &&
            Number.isFinite(heartbeat.heartbeatAt) && Number.isFinite(heartbeat.expiresAt) && heartbeat.expiresAt>=heartbeat.heartbeatAt;
        const expires=heartbeatValid ? Math.max(run.expiresAt,heartbeat.expiresAt) : run.expiresAt;
        // Never steal from a living/unknown process even after a long event-loop pause.
        return expires>now || pidAlive(run.pid);
    }
    // One due-date cursor on the existing calendar tick. Do not hold the home
    // lock across model calls. A process that exits leaves its claim recoverable.
    async scanDue(day){
        if(!this.manager.settings.autoExtract || !this.manager.sweepExtraction)return;
        const claim=await this.locked(async()=>{
            const ledger=await load(this.file);
            if(ledger.extractedThrough>=day || ledger.extractOwner && pidAlive(ledger.extractOwner.pid))return;
            ledger.extractOwner={pid:process.pid,id:randomUUID()};
            await save(this.file,ledger);return ledger.extractOwner.id;
        });
        if(!claim)return;
        let finished=false;
        try{finished=await this.manager.sweepExtraction(()=>!this.closed && this.idle(this.clock(),'judgment'),day);}
        finally{await this.locked(async()=>{
            const ledger=await load(this.file);
            if(ledger.extractOwner?.id!==claim)return;
            if(finished)ledger.extractedThrough=day;
            delete ledger.extractOwner;await save(this.file,ledger);
        });}
    }
    async step(now) {
        if(this.closed || !this.cfg.dreamSchedule || this.manager.settings.readOnly) return Infinity;
        await fs.mkdir(this.dir,{recursive:true});
        if(!this.legacyChecked) {
            // Read-only compatibility probe; old done/delivered/target/seq never authorize or suppress v2 work.
            try { await fs.readFile(join(this.dir,'ledger.json'),'utf8'); } catch(e) { if(e.code!=='ENOENT') throw e; }
            this.legacyChecked=true;
        }
        const due=calendar(now,this.cfg.dreamTime??'23:00').day;
        if(this.idle(now,'judgment') && this.scannedDay!==due){
            // Limit time spent on scanning in the calendar tick, including disk I/O.
            // Keep the claim until the in-flight window settles; close() joins it.
            if(!this.scanWork){
                this.scanWork=this.scanDue(due).finally(()=>{this.scanWork=null;});
            }
            let timeout;
            try{await Promise.race([this.scanWork,new Promise(resolve=>{timeout=setTimeout(resolve,this.manager.settings.calendarBudgetMs??30000);})]);}
            finally{clearTimeout(timeout);}
            if((await load(this.file)).extractedThrough===due)this.scannedDay=due;
        }
        if(this.closed)return Infinity;
        const signals=await this.readSignals({home:this.manager.settings.home,now});
        const reserved=await this.locked(async()=>{
            const ledger=await load(this.file), {day,next}=calendar(now,this.cfg.dreamTime ?? '23:00');
            const today=localDay(new Date(now));
            for(const r of Object.values(ledger.runs)) {
                if(r?.status!=='running') continue;
                if(await this.leaseLive(r,now)) return null;
                r.status=r.attempts>=5?'failed':'pending'; r.error='expired lease after owner exit'; r.retryAt=now;
            }
            const candidates=classifySignals(signals,ledger,now,this.options.debtThreshold,this.missingDisplayThreshold);
            // Retry eligible reports in least-recently-reported order. Keep history
            // only for live mechanical symptoms, separate from the repair watermark.
            const mechanicalReports=ledger.mechanicalReports;
            if(mechanicalReports){
                const eligible=new Set(candidates.mechanical.map(symptomKey));
                for(const key of Object.keys(mechanicalReports)) if(!eligible.has(key)) delete mechanicalReports[key];
            }
            // One fallback for the latest due date; never replay every missed day.
            const fallback=(!ledger.fallbackThrough || ledger.fallbackThrough<day);
            if(!this.reconciled && this.options.reconcile){await this.options.reconcile(ledger);await save(this.file,ledger);this.reconciled=true;}
            ledger.parked??=[];
            const legacyJudgment=ledger.runs.judgment;
            if(legacyJudgment?.status==='done' && Array.isArray(legacyJudgment.items) && !legacyJudgment.items.length){
                ledger.scan??={at:legacyJudgment.finishedAt??legacyJudgment.createdAt??now,status:'no_candidates'};
                ledger.runs.judgment=null;
            }
            if(!candidates.judgment.length && ledger.scan?.status==='candidates_blocked') ledger.scan={at:now,status:'no_candidates'};
            if(fallback && !candidates.judgment.length && this.idle(now,'judgment')){
                ledger.scan={at:now,status:'no_candidates'};ledger.fallbackThrough=day;
            }
            let chosen;
            for(const lane of ['mechanical','judgment']) {
                let run=ledger.runs[lane];
                if(run?.status==='failed'){
                    ledger.parked.push({...run,retryAt:now+6*60*MINUTE});ledger.runs[lane]=run=null;
                }
                if(lane==='judgment' && ['unconfigured','untrusted','unavailable','failed'].includes(this.options.capability)){
                    if(candidates.judgment.length)ledger.scan={at:now,status:'candidates_blocked',count:candidates.judgment.length};
                    continue;
                }
                if(!run || ['done','partial_done'].includes(run.status)){
                    const ix=ledger.parked.findIndex(p=>p.lane===lane && p.retryAt<=now);
                    if(ix>=0){run=ledger.parked.splice(ix,1)[0];Object.assign(run,{status:'pending',attempts:0,serviceRetry:true});ledger.runs[lane]=run;}
                }
                const callback=lane==='mechanical'?this.options.runMechanical:this.options.runJudgment;
                if(typeof callback!=='function') continue;
                // Re-evaluate queued, never-executed work: symptoms may have been repaired elsewhere.
                if(run?.status==='pending' && run.attempts===0 && !run.serviceRetry) {
                    ledger.runs[lane]=null; run=null;
                }
                if(!run || ['done','partial_done'].includes(run.status)) {
                    const reservedScopes=new Set(ledger.parked.filter(p=>p.lane===lane).flatMap(p=>p.items.map(s=>s.scope)));
                    const priority=(a,b)=>(b.score??0)-(a.score??0)||symptomKey(a).localeCompare(symptomKey(b));
                    const reportTime=s=>mechanicalReports?.[symptomKey(s)]??Number.NEGATIVE_INFINITY;
                    const order=lane==='mechanical' ? (a,b)=>reportTime(a)-reportTime(b)||priority(a,b) : priority;
                    const items=candidates[lane].filter(s=>!reservedScopes.has(s.scope)).sort(order).slice(0,20);
                    if(!items.length) continue;
                    run={id:'dream-'+randomUUID(),lane,status:'pending',attempts:0,items,day:today,dueDay:lane==='judgment'&&fallback?day:null,reason:items.length?'symptoms':'fallback',createdAt:now};
                    ledger.runs[lane]=run;
                }
                if(!this.idle(now,lane)) {run.deferred='activity';continue;}
                const cooldown=lane==='mechanical'?10*MINUTE:6*60*MINUTE;
                if(now-(ledger.last[lane]??-Infinity)<cooldown || now<(run.retryAt??0)) continue;
                if(lane==='judgment' && run.attempts===0 && !run.serviceRetry && (ledger.days[today]??0)>=this.dailyLimit) continue;
                if(run.attempts>=5) {run.status='failed';continue;}
                if(lane==='judgment' && run.attempts===0 && !run.serviceRetry) ledger.days[today]=(ledger.days[today]??0)+1;
                run.status='running'; run.attempts++; run.pid=process.pid; run.startedAt=now; run.heartbeatAt=now; run.token=randomUUID(); run.expiresAt=now+this.leaseMs;
                delete run.deferred;
                chosen=structuredClone(run); break;
            }
            await save(this.file,ledger);
            return chosen ?? {wait:Math.min(MINUTE,next-now)};
        });
        if(!reserved || reserved.wait!=null) return reserved?.wait??MINUTE;
        return this.execute(reserved);
    }
    async execute(run) {
        const controller=new AbortController(); this.controller=controller;
        const assertLease=async()=>{
            if(controller.signal.aborted) throw controller.signal.reason;
            if(this.closed || !this.idle(this.clock(),run.lane)) throw Error('foreground activity resumed');
            return this.locked(async()=>{
                const current=(await load(this.file)).runs[run.lane];
                if(current?.status!=='running' || current.token!==run.token) throw Error('dream lease lost');
                return true;
            });
        };
        const heartbeatFile=join(this.dir,run.token+'.heartbeat.json');
        let heartBusy=false, heartWork=Promise.resolve();
        const heartbeat=()=>{
            if(heartBusy) return;
            heartBusy=true;
            heartWork=(async()=>{await assertLease(); const heartbeatAt=this.clock(); run.heartbeatAt=heartbeatAt; run.expiresAt=heartbeatAt+this.leaseMs; await save(heartbeatFile,{pid:run.pid,startedAt:run.startedAt,heartbeatAt,token:run.token,expiresAt:run.expiresAt});})()
                .catch(e=>controller.abort(e)).finally(()=>{heartBusy=false;});
        };
        const timer=setInterval(heartbeat,Math.min(1000,this.leaseMs/3)).unref();
        let result,error;
        let consumed=new Set();
        try {
            await assertLease();
            const callback=run.lane==='mechanical'?this.options.runMechanical:this.options.runJudgment;
            result=await callback({runId:run.id,lane:run.lane,items:structuredClone(run.items),day:run.day,reason:run.reason,maxItems:20,signal:controller.signal,assertLease});
            if(result?.status!=='done' && !(run.lane==='mechanical' && result?.status==='partial_done')) throw Error('dream runner did not acknowledge done');
            if(run.lane==='judgment') {
                const keys=result.consumedEvidenceKeys ?? [];
                const allowed=new Set(run.items.filter(s=>typeof s.evidenceKey==='string' && s.evidenceKey).map(evidenceKey));
                if(!Array.isArray(keys) || keys.some(k=>typeof k!=='string' || !allowed.has(k))) throw Error('invalid consumedEvidenceKeys');
                consumed=new Set(keys);
            }
            if(controller.signal.aborted) throw controller.signal.reason;
        } catch(e) {error=e;}
        finally { clearInterval(timer); await heartWork; if(controller.signal.aborted && !error) error=controller.signal.reason; this.controller=null; }
        const now=this.clock();
        await this.locked(async()=>{
            const ledger=await load(this.file), current=ledger.runs[run.lane];
            if(current?.token!==run.token || current.status!=='running') throw Error('dream lease lost before commit');
            if(error) {
                current.error='LANE_FAILED';
                this.manager.log?.warn?.('dream.laneFailed',{lane:run.lane,runId:run.id,attempt:current.attempts,code:'LANE_FAILED'}); current.status=current.attempts>=5?'failed':'pending';
                current.retryAt=now+(RETRY[current.attempts-1]??0);
            } else {
                delete current.error;
                const previousCounts=ledger.quarantineCounts??{};
                for(const [domain,count] of Object.entries(result.quarantineCounts??{})){
                    if(count && count!==previousCounts[domain])this.manager.log?.warn?.('dream.quarantined',{lane:run.lane,runId:run.id,domain,count,code:'INVALID_RECORD'});
                }
                ledger.quarantineCounts={...previousCounts,...result.quarantineCounts};
                current.status=result.status; current.finishedAt=now; ledger.last[run.lane]=now;
                if(run.lane==='judgment')ledger.scan={at:now,status:'candidates_found',count:run.items.length};
                if(result.status==='done'){ledger.lastSuccess??={};ledger.lastSuccess[run.lane]=now;}
                const resolved = run.lane==='mechanical' ? new Set((result.resolved??[]).map(symptomKey)) : null;
                for(const s of run.items) {
                    if(resolved) {
                        const key=symptomKey(s);
                        ledger.mechanicalReports??={};
                        if(resolved.has(key)) {
                            ledger.seen[key]=now;
                            delete ledger.mechanicalReports[key];
                        } else ledger.mechanicalReports[key]=now;
                    }
                    else if(s.evidenceKey && consumed.has(evidenceKey(s))) {
                        ledger.seen[symptomKey(s)]=now;
                        ledger.evidence[evidenceKey(s)]=run.id;
                    }
                }
                if(run.lane==='judgment') ledger.fallbackThrough=run.dueDay??calendar(run.startedAt,this.cfg.dreamTime??'23:00').day;
                if(current.deferredBatch)ledger.runs[run.lane]=current.deferredBatch;
                // Result bodies can contain memory text: persist counts only.
                current.summary={changed:Number.isFinite(result.changed)?result.changed:null,pending:Number.isFinite(result.pending)?result.pending:null};
            }
            await save(this.file,ledger);
            if(this.options.reconcile) await this.options.reconcile(ledger,current);
        });
        await fs.rm(heartbeatFile,{force:true});
        return error ? RETRY[run.attempts-1]??MINUTE : MINUTE;
    }
}
