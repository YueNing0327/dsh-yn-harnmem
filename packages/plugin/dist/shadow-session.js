import {randomUUID} from 'node:crypto';
import {textFromContent} from './digest.js';
export const SHADOW_ITEMS=4096;
function capture(state){
    if(!state || state.readOnly || (state.engine?.config?.shadow ?? state.settings?.shadow)!==true)return null;
    return state.shadowCapture??={events:[],observations:[],last:null,gap:0,chars:0,items:0,overflow:false,refs:new Map()};
}
function schedule(state,c,slot,confidence,engine=state.engine){
    if(!engine || !slot.row || slot.end==null || slot[confidence])return;
    slot[confidence]=true;
    const observation={row:slot.row,start:slot.start,end:slot.end,gapCount:slot.gapCount,confidence,truncated:slot.truncated,basis:slot.basis};
    c.pending=(c.pending??Promise.resolve()).then(()=>engine.finishShadow([observation],c.events,true))
        .catch(error=>state.log?.warn('shadow.flushFailed',{error:String(error)}));
}
function closeWindow(state,c,basis,truncated=false){
    const slot=c.open;
    if(!slot)return;
    slot.end=c.events.length;slot.gapCount=c.gap-slot.gap;slot.basis=basis;slot.truncated=truncated;
    c.open=null;
    if(basis!=='session_end')schedule(state,c,slot,'provisional');
}
function stop(state,c){closeWindow(state,c,'capacity',true);c.overflow=true;}
function reserve(state,c,n=1){
    if(!c || c.overflow)return false;
    if(c.items+n>SHADOW_ITEMS){stop(state,c);return false;}
    c.items+=n;return true;
}
export function observeEvent(state,event){
    const c=capture(state);if(!c || c.overflow)return;
    c.eventCount=(c.eventCount??0)+1;
    if(c.eventCount>SHADOW_ITEMS){stop(state,c);return;}
    const seq=event?.seq;
    if(!Number.isSafeInteger(seq) || seq<0 || c.last!==null && seq!==c.last+1)c.gap++;
    c.last=Number.isSafeInteger(seq)?seq:null;
    const d=event?.data;
    if(event?.type==='user/message' && d && (d.source?.kind??'user')==='user')closeWindow(state,c,'next_user');
    if(!d){if(event?.type==='assistant/message'||event?.type==='tool/result')c.gap++;return;}
    if(event.type==='tool/result') {
        const ids=new Set(textFromContent(d.content??d.result??d.output).match(/\bmem_[A-Za-z0-9_-]+\b/g)??[]);
        if(ids.size===1 && reserve(state,c))c.refs.set(seq,ids.values().next().value);
    }
    if(event.type==='assistant/message' && c.observations.length){
        const text=textFromContent(d.message??d.content);
        if(!text)c.gap++;
        else if(c.chars+text.length>4000000)stop(state,c);
        else if(reserve(state,c)){c.chars+=text.length;c.events.push({assistant:text});}
    }
}
export function searchObservation(state){
    const c=capture(state);if(!c || c.overflow)return {};
    if(c.items>=SHADOW_ITEMS){stop(state,c);return {};}
    closeWindow(state,c,'next_search');
    if(!reserve(state,c))return {};
    const slot={row:null,start:c.events.length,gap:c.gap};c.observations.push(slot);c.open=slot;
    return {shadowSeq:c.last,shadowObservation:randomUUID(),onShadow:row=>{slot.row=row;if(slot.end!=null)schedule(state,c,slot,slot.basis==='session_end'?'final':'provisional');}};
}
export function observeRead(state,id){const c=capture(state);if(c?.observations.length && reserve(state,c))c.events.push({read:id});}
export function observeWrite(state,input,stored){const c=capture(state);if(!c?.observations.length || !reserve(state,c,1+(stored.evidenceRefs?.length??0)+(input.links?.length??0)))return;
    const refs=(stored.evidenceRefs??[]).filter(r=>r.session===state.sessionId && input.evidenceRefs?.some(v=>v.session===r.session && v.seq===r.seq));
    c.events.push({link:(input.links??[]).filter(id=>stored.links?.includes(id)),evidenceRef:refs.map(r=>c.refs.get(r.seq)).filter(Boolean)});
}
export async function endObservations(state,engine,reason){
    const c=state.shadowCapture;if(!c || !['agent_disposed','session_disposed'].includes(reason))return;
    closeWindow(state,c,'session_end');
    for(const slot of c.observations){
        if(!slot.row || slot.truncated)continue;
        schedule(state,c,slot,slot.gapCount?'provisional':'final',engine);
    }
    await c.pending;
}
