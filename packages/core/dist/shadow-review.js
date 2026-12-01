import { appendShadowRows, windowRows } from './shadow-log.js';
import {join} from 'node:path';
import {selectedRecord} from './hot-review.js';
import {sensitiveText} from './record-policy.js';
import {publish} from './generation.js';
const norm=s=>String(s??'').normalize('NFKC').trim().toLowerCase();
const generic=new Set(['测试','配置','项目','记忆','信息','问题','设置','查询','什么','怎么','如何','当前','可以','继续','处理','执行','谢谢','请问','根据以上','请继续执行','已经完成','如下所示','this','that','test','memory','config']);
function clean(s){return norm(s).replace(/请问|请帮我|麻烦|[的了吗呢]|\b(?:the|a|an|please|is|of|to)\b/giu,' ').replace(/[\p{P}\p{S}]+/gu,' ').trim().replace(/\s+/g,' ');}
const key=r=>JSON.stringify([r.session,r.seq,r.observation??null]);
function meaningful(s){return s && !generic.has(s) && !sensitiveText(s) && /[\p{L}]/u.test(s);}
// Mark character positions covered by complete boilerplate terms in the original run.
// Windows at term boundaries can be boilerplate even when no single term spans them.
const boilerplate = ['已经','完成','如下','所示','继续','执行','请','以下','仅为','界面','模板','示例','相关','注意','事项','一般','内容','说明','根据','以上'];
function templateCoverage(chars) {
    const covered = new Uint8Array(chars.length);
    for (let i=0;i<chars.length;i++) {
        for (const term of boilerplate) {
            if (chars.slice(i,i+term.length).join('')===term) covered.fill(1,i,i+term.length);
        }
    }
    return covered;
}
function fragments(value){
    const text=norm(value);
    const out=new Set();
    for(const run of text.match(/\p{Script=Han}+|[a-z0-9_]+/gu)??[]){
        if(/\p{Script=Han}/u.test(run)){
            const chars=Array.from(run);
            const covered=templateCoverage(chars);
            for(let i=4;i<=chars.length;i++){
                const window=chars.slice(i-4,i).join('');
                if(!covered.subarray(i-4,i).every(Boolean))out.add(window);
            }
        }else if(run.length>=4 && meaningful(run))out.add(run);
    }
    return out;
}
function overlaps(record,output){
    const wanted=fragments([record.title,record.description,...(record.aliases??[])].join(' '));
    for(const part of fragments(output))if(wanted.has(part))return true;
    return false;
}
export function label(row,events,record,complete){
    let status='unknown',signal=null;
    const id=row.top1?.id;
    const reads=[...new Set(events.map(e=>e.read).filter(Boolean))];
    if(complete && reads.length===1 && (row.abstained || reads[0]!==id))
        return {kind:'adoption',session:row.session,seq:row.seq,observation:row.observation,status:'miss_read',adoptedId:reads[0],signal:'read'};
    if(complete && id && !row.abstained && record && !record.sensitive && !sensitiveText(record)){
        for(const name of ['read','link','evidenceRef']){
            if(events.some(e=>name==='read'?e.read===id:e[name]?.includes(id))){signal=name;break;}
        }
        if(!signal && events.some(e=>e.assistant && overlaps(record,e.assistant))) signal='assistant_phrase';
        if(signal)status='adopted';
        else if(!row.top10.some(h=>events.some(e=>e.read===h.id || e.link?.includes(h.id) || e.evidenceRef?.includes(h.id))))status='not_adopted';
    }
    return {kind:'adoption',session:row.session,seq:row.seq,observation:row.observation,top1:row.top1,status,adoptedId:signal?id:null,signal,basis:'session_end'};
}
export async function aliasSuggestions(rows,get){
    const searches=new Map(),labels=new Map(),counts=new Map();
    for await(const r of rows){if(r?.kind==='search')searches.set(key(r),r);if(r?.kind==='adoption')labels.set(key(r),r);}
    for(const [k,r] of searches){const l=labels.get(k), miss=l?.status==='miss_read' && l.confidence==='final', id=miss ? l.adoptedId : r.top1?.id;
        if(!id || (!miss && (l?.status!=='adopted' || l.adoptedId!==id || r.abstained!==false || r.literalAlias!==false)) || r.queryTruncated)continue;
        const alias=clean(r.query);if(!meaningful(alias)||Array.from(alias).length>40)continue;
        const pair=JSON.stringify([id,alias]),v=counts.get(pair)??{id,alias,frequency:0};v.frequency++;if(miss)v.misses=(v.misses??0)+1;counts.set(pair,v);
    }
    const known=new Map(),out=[];
    for(const {id,alias,frequency,misses=0} of [...counts.values()].sort((a,b)=>b.frequency-a.frequency||a.id.localeCompare(b.id)||a.alias.localeCompare(b.alias))){
        if(!known.has(id)){const r=await get(id);known.set(id,r?.status==='active'&&!r.sensitive&&!sensitiveText(r)?{aliases:(r.aliases??[]).map(norm),total:(r.aliases??[]).length}:null);}
        const cur=known.get(id);if(!cur || cur.total>=12 || cur.aliases.includes(norm(alias)))continue;
        cur.total++;cur.aliases.push(norm(alias));out.push({id,suggestion:{kind:'alias',alias,frequency,...(misses ? {misses,reproduced:misses>=2} : {})}});if(out.length===50)break;
    }
    return out;
}
export function shadowPath(engine){const id=engine.project.id;if(!engine.config.baseHome||!/^[a-z0-9_-][a-z0-9._-]*$/i.test(id)||id.endsWith('.'))return null;return join(engine.config.baseHome,'ws',id,'state','router-shadow.jsonl');}
export async function pendingAliases(engine,hours=72){
    const file=shadowPath(engine);if(!file)return [];
    const rows=windowRows(file,engine.now()-hours*3600000);
    return aliasSuggestions(rows,async id=>(await selectedRecord(engine,id))?.record);
}
export async function confirmAlias(engine,{id,alias,apply=false,hours=72}={}){
    if(apply!==true)return pendingAliases(engine,hours);
    if(engine.config.readOnly || !id || !alias)throw Error('explicit alias and id required');
    return engine.store.exclusive(async()=>{
        if(!(await pendingAliases(engine,hours)).some(r=>r.id===id && r.suggestion.alias===alias && r.suggestion.reproduced!==false))throw Error('alias is no longer pending');
        const {record,shard}=await selectedRecord(engine,id);
        if(shard.scope==='shared')throw Error('shared_record_read_only');
        await publish(engine,shard,[record],[{...record,aliases:[...(record.aliases??[]),alias],updated:engine.now()}],{kind:'alias.confirmed',ts:engine.now(),id,alias});
        return {apply:true,id,alias};
    });
}
export async function finishShadow(engine,observations,events,complete){
    if(engine.config.readOnly || !engine.config.shadow || !observations.length)return;
    const rows=[];
    for(const {row,start,end,gapCount=0,confidence='final',truncated=false,basis='session_end'} of observations){
        const found=row.top1 && await selectedRecord(engine,row.top1.id);
        const result=label(row,events.slice(start,end),found?.record,complete && !gapCount && row.seq!=null);
        // A truncated prefix proves positive evidence only.
        if(truncated && result.status==='not_adopted')result.status='unknown';
        rows.push({...result,basis,confidence,gapCount,truncated});
    }
    await appendShadowRows(shadowPath(engine),rows.map(row=>({...row,ts:new Date(engine.now()).toISOString()})));
}
