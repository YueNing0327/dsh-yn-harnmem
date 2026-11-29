import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lockHome } from '@harnmem/core';
import { archives, readArchive } from './archive.js';
import { runReview } from './dream-review.js';
import { checkMaintenance, maintenanceSuffix } from './maintenance.js';

const delays = [1000,5000,15000,30000,60000];
const localDay = d => [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
function shift(day, n) { const date = new Date(day+'T12:00:00'); date.setDate(date.getDate()+n); return localDay(date); }
export function calendar(now,time) {
    const today = localDay(new Date(now));
    const at = +new Date(today+'T'+time+':00');
    const fireDay = now >= at ? today : shift(today,-1);
    return {day:shift(fireDay,time<'12:00'?-1:0),next:now<at?at:+new Date(shift(today,1)+'T'+time+':00')};
}
function windowOf(day) { return {start:+new Date(day+'T00:00:00'),end:+new Date(shift(day,1)+'T00:00:00')}; }
async function save(file,data) {
    const tmp=file+'.prepare';
    await fs.writeFile(tmp,JSON.stringify(data)+'\n',{flush:true});
    await fs.rename(tmp,file);
}
async function archived(target,id) {
    const files=(await archives(target)).get(target);
    return files && (await readArchive(files,target)).events.some(e=>e.type==='user/message' && e.id===id && e.source==='harnmem-dream');
}
// The reservation records the exact destination BEFORE append. A missing ack is
// reconciled against the destination log, never blindly redirected to another session.
export class DreamScheduler {
    constructor(manager, review=runReview) {
        this.manager=manager; this.review=review; this.cfg=manager.settings.governance;
        this.dir=join(manager.settings.home,'dream','scheduler'); this.file=join(this.dir,'ledger.json');
    }
    active(id) {
        return [...this.manager.states.values()].filter(s=>s.engine && !s.engine.config?.readOnly && !s.readOnly && !s.closed && !s.ending && (!id || s.sessionId===id))
            .sort((a,b)=>(b.lastActive??b.startedAt)-(a.lastActive??a.startedAt))[0];
    }
    wake() {
        if (this.closed || !this.cfg.dreamSchedule) return;
        clearTimeout(this.timer);
        if (this.busy) { this.again=true; return; }
        this.busy=this.tick().catch(e=>{this.manager.log.error('dream.schedulerFailed',{error:e.message});return delays[0];}).then(ms=>{
            this.busy=null;
            if (!this.closed) this.timer=setTimeout(()=>this.wake(),this.again?1:Math.max(1,Math.min(ms,60000))).unref();
            this.again=false;
        });
    }
    async close() {this.closed=true;clearTimeout(this.timer);await this.busy;}
    async tick(now=Date.now()) {
        if (!this.cfg.dreamSchedule || this.manager.settings.readOnly || (this.manager.states.size && [...this.manager.states.values()].every(s=>s.readOnly || s.engine?.config?.readOnly))) return Infinity;
        await fs.mkdir(this.dir,{recursive:true});
        return lockHome({home:this.dir},async()=>{
            let row;
            try {row=JSON.parse(await fs.readFile(this.file,'utf8'));}
            catch(e){if(e.code!=='ENOENT')throw e;}
            if (row && (!['pending','delivered','done'].includes(row.status) || !/^\d{4}-\d{2}-\d{2}$/.test(row.day))) throw Error('invalid dream ledger');
            const {day,next}=calendar(now,this.cfg.dreamTime);
            if (!row || row.day<day && (row.status==='done' || row.status==='pending' && !row.target)) {
                const due = row?.time && row.time!==this.cfg.dreamTime && row.status==='done' ? shift(row.day,1) : day;
                row={day:due,time:this.cfg.dreamTime,status:'pending',id:'dream-'+randomUUID(),lastDone:row?.lastDone??null};
                await save(this.file,row); (this.active()?.log??this.manager.log).info('dream.pending',{day:row.day});
            }
            if (row.status==='done') return next-now;
            if (now<row.retryAt) return row.retryAt-now;
            const state=this.active(row.target), log=state?.log??this.manager.log;
            try {
                if (row.status==='pending') {
                    if (!state && row.target) {
                        if (await archived(row.target,row.id)) row.status='delivered';
                        else throw Error('awaiting original destination checkpoint');
                    } else if (!state) return next-now;
                    else {
                        const session=state.agent.session;
                        const reserved=Boolean(row.target);
                        if (!row.target) {
                            const facts={...row.facts,...await this.review(state,windowOf(row.day),this.cfg)};
                            if (this.cfg.maintenanceCheck !== false) facts.maintenance=await checkMaintenance(state.engine.config,now);
                            else delete facts.maintenance;
                            if (state.closed || state.ending) return 1;
                            Object.assign(row,{facts,target:state.sessionId,seq:session.seq,pid:process.pid});
                            await save(this.file,row);
                        }
                        let found=false;
                        if (reserved) {
                            found=session.deriveMessages().some(m=>m.id===row.id && m.source?.kind==='harnmem-dream');
                            if (!found) {
                                // Compaction hides messages. Only contiguous raw archive evidence
                                // for the entire suffix can establish absence at this destination.
                                const files=(await archives(row.target)).get(row.target);
                                const history=files && await readArchive(files,row.target);
                                found=history?.events.some(e=>e.id===row.id && e.source==='harnmem-dream');
                                if (!found && session.seq!==row.seq && (!history || session.seq<row.seq || history.events.filter(e=>e.seq>=row.seq && e.seq<session.seq).length!==session.seq-row.seq)) throw Error('incomplete original destination history');
                            }
                        }
                        if (!found) {
                            const f=row.facts;
                            const text='该做梦了。回顾日 '+row.day+'；候选 '+f.candidates+'；回执待判 '+f.pending+'；上次定时做梦 '+(row.lastDone??'无记录')+'；回执目录 '+f.reviewed+(this.cfg.maintenanceCheck === false ? '' : maintenanceSuffix(f.maintenance));
                            session.append('user/message',{id:row.id,role:'user',source:{kind:'harnmem-dream'},content:[{type:'text',text}]},{surfaceOp:'append'});
                        }
                        const durable = await this.manager.ctx.sessions.flush(session);
                        if (durable !== true) throw Error('no durability listener');
                        row.status='delivered';
                    }
                    await save(this.file,row);log.info('dream.delivered',{day:row.day,target:row.target});
                }
                row.status='done';row.lastDone=new Date(now).toISOString();delete row.retryAt;
                await save(this.file,row); log.info('dream.done',{day:row.day});return row.day<day?1:next-now;
            } catch(e) {
                // Re-read the last committed stage: a failed rename must not advance it.
                const prior=JSON.parse(await fs.readFile(this.file,'utf8'));
                const ms=delays[Math.min(prior.failures??0,delays.length-1)];
                prior.failures=(prior.failures??0)+1;prior.retryAt=now+ms;
                await save(this.file,prior);log.error('dream.retry',{day:prior.day,delayMs:ms,error:e.message});return ms;
            }
        },false);
    }
}
