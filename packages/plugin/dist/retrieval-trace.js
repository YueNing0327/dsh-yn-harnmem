import { randomUUID } from 'node:crypto';
import { textFromContent } from './digest.js';
import {hashWindowText as digest, inspectToolWindow, setQuoteOwners} from './trace-window.js';
const MAX_SESSIONS = 128, MAX_CALLS = 32, MAX_ROWS = 128, MAX_WINDOWS = 16, CHUNK_CHARS = 1024;
const boundSet = (map,key,value,limit) => {
    if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
    map.set(key,value);
};
const textOnly = message => {
    const content = message?.content;
    return typeof content === 'string' ? content : Array.isArray(content) && content.every(x => x?.type === 'text' && typeof x.text === 'string') ? content.map(x=>x.text).join('\n') : null;
};
const wireRows = wire => { try { const x = JSON.parse(wire).results; return Array.isArray(x) ? x : []; } catch { return []; } };
const rawKey = (session,seq) => 'raw_'+digest(JSON.stringify([session,seq]));
function rawIds(wire) {
    const ids = new Set();
    try {
        const view=JSON.parse(wire);
        if (typeof view.rawEvidence !== 'string' || !view.rawEvidence.trim() || !Array.isArray(view.rawCoordinates)) return ids;
        for (const line of view.rawCoordinates) {
            const m = /(?:^|\s)session=([^\s]+)\s+seq=(\d+)(?!\d)/u.exec(line);
            if (m) ids.add(rawKey(m[1],Number(m[2])));
        }
    } catch {}
    return ids;
}
const cmp = (value, expected) => value == null ? 'UNVERIFIED' : digest(value) === expected ? 'EXACT' : 'REWRITTEN';
const fragmentKey = f => JSON.stringify([f.candidateId,f.source,f.field,f.coordinate??null,f.sha256??null]);
const fragmentMeta = ({text,...metadata}) => metadata;
// Observes the existing host boundary; does not wrap, await, or mutate the stream.
export function createRetrievalTrace(sink) {
    const sessions = new Map();
    const safe = fn => (...args) => { try { return fn(...args); } catch { return undefined; } };
    const emit = safe((call,stage,reason,id=null,meta={})=>sink({version:2,observation:call.id,stage,reason,id,...meta}));
    const get = id => {
        if (typeof id !== 'string' || !id) return;
        if (!sessions.has(id)) boundSet(sessions,id,{calls:new Map(),tools:new Map()},MAX_SESSIONS);
        return sessions.get(id);
    };
    const finish = (state,answer) => {
        for (const call of state.calls.values()) {
            if (!call.final) continue;
            for (const [id,row] of call.rows) {
                const receipt = answer ? call.received?.get(answer.step) : undefined;
                const host = receipt?.ids.has(id);
                const answerReason = !answer ? 'NO_FINAL_ANSWER' : !receipt ? 'ANSWER_WITHOUT_INPUT_RECEIPT'
                    : !host ? 'CANDIDATE_NOT_IN_HOST_INPUT' : row.kind === 'note' && answer.ids.has(id) ? 'ANSWER_EXPLICIT_NOTE_ID' : 'ANSWER_LINKED_NO_EXPLICIT_ID';
                if (!call.received) emit(call,'delivery','NO_HOST_INPUT_RECEIPT',id);
                emit(call,'answer_join',answerReason,id,answer ? {answerSeq:answer.seq,answerSha256:answer.sha,receiptStep:receipt ? answer.step : null,windowId:receipt?.windowId??null} : {});
            }
        }
        state.calls.clear(); state.tools.clear(); state.answer = undefined;
    };
    return {
        start: safe(exec => {
            const callId = exec?.callId, sid = exec?.agent?.session?.id;
            const state = typeof callId === 'string' && callId ? get(sid) : undefined;
            if (!state) return;
            const observed = state.tools.get(callId), call = {id:randomUUID(), turn:observed?.turn, rows:new Map(), quoteOwners:new Map(), windowCount:0};
            boundSet(state.calls,callId,call,MAX_CALLS);
            const add = (row,reason) => {
                if (typeof row?.id !== 'string' || !row.id || row.id.length>180 || call.rows.has(row.id) || call.rows.size>=MAX_ROWS) return;
                call.rows.set(row.id,row);
                emit(call,'host_input',observed?.input?'ORIGIN_REQUEST_OBSERVED':'ORIGIN_REQUEST_UNOBSERVED',row.id,observed?.input??{});
                emit(call,'candidates',reason,row.id,{kind:row.kind});
            };
            const markWire = (stage,wire) => {
                const rows = wireRows(wire), byId = new Map(rows.map(r=>[r?.id,r]));
                // The raw lane exposes source coordinates rather than memory IDs.
                const raw = rawIds(wire);
                for (const [id,row] of call.rows) {
                    const found = row.kind==='raw' ? raw.has(id) : byId.has(id);
                    if (stage==='pack') row.packed=found;
                    if (stage==='delivery') row.final=found;
                    const packable = ['CANDIDATE_LANDED','DELIVERED','DELIVERED_SENSITIVE_MASKED','RAW_CANDIDATE_AUTHORIZED'].includes(row.reason);
                    const reason = stage==='pack'
                        ? found?'PACKED':row.packReason??(packable?'PACK_RENDERER_OMITTED':'NOT_PACKABLE')
                        : found?(byId.get(id)?.sensitive===true?'WIRE_RETURNED_SENSITIVE_STUB':'WIRE_RETURNED')
                            : row.deliveryReason??(row.packed?'PACKED_CANDIDATE_REMOVED':'NOT_IN_TOOL_RETURN');
                    emit(call,stage,reason,id);
                }
            };
            const wireFragments = (wire,stage) => {
                const found = inspectToolWindow(wire,call.rows,call.quoteOwners);
                const byKey = new Map(found.fragments.map(f=>[fragmentKey(f),fragmentMeta(f)]));
                for (const fragment of byKey.values()) emit(call,stage,
                    fragment.withheld?'FRAGMENT_WITHHELD':stage==='pack'?'FRAGMENT_PACKED':'FRAGMENT_RETURNED',fragment.candidateId,{fragment});
                if (stage==='delivery') for (const [key,fragment] of call.packedFragments??[]) {
                    if (!byKey.has(key)) emit(call,stage,'PACKED_FRAGMENT_REMOVED_OR_REWRITTEN',fragment.candidateId,{fragment});
                }
                return byKey;
            };
            return {
                candidates:safe((rows,packedIds)=>{
                    for (const {id,reason} of rows) add({id,kind:'note',reason},reason);
                    if (packedIds) for (const [id,row] of call.rows) emit(call,'pack',packedIds.includes(id)?'PACKED':row.reason==='CANDIDATE_LANDED'?'PACK_FILTERED_OR_BUDGET':'NOT_PACKABLE',id);
                }),
                raw:safe((seen,allowed)=>{
                    const keys = new Set(allowed.map(h=>JSON.stringify([h.session,h.row?.seq])));
                    for (const h of seen) if(typeof h.session==='string' && Number.isSafeInteger(h.row?.seq)) {
                        const k=JSON.stringify([h.session,h.row.seq]), reason=keys.has(k)?'RAW_CANDIDATE_AUTHORIZED':'RAW_CANDIDATE_WITHHELD';
                        add({id:rawKey(h.session,h.row.seq),kind:'raw',reason},reason);
                    }
                }),
                packOmit:safe((kind,item,reason)=>{
                    const id=kind==='note'?item.id:rawKey(item.session,item.row.seq);
                    const row=call.rows.get(id);
                    if(row)row.packReason=reason;
                }),
                rawRevoked:safe(()=>{for(const row of call.rows.values())if(row.kind==='raw'&&row.packed)row.deliveryReason='RAW_AUTHORIZATION_REVOKED';}),
                pack:safe(wire=>{markWire('pack',wire);call.packedFragments=wireFragments(wire,'pack');}),
                quotes:safe((wire,visible)=>{
                    if (!visible.size) return;
                    setQuoteOwners(call.quoteOwners,visible);
                    const view = JSON.parse(wire);
                    const shipped = new Set((view.verbatim??[]).map(({ref})=>JSON.stringify([ref.session,ref.seq])));
                    const byId = new Map();
                    for (const {block,hit} of visible.values()) {
                        if (!call.rows.has(hit.id)) continue;
                        const counts = byId.get(hit.id)??{planned:0,shipped:0};
                        counts.planned++;
                        if (shipped.has(JSON.stringify([block.ref.session,block.ref.seq]))) counts.shipped++;
                        byId.set(hit.id,counts);
                    }
                    for (const [id,counts] of byId) emit(call,'delivery',counts.shipped===counts.planned?'QUOTE_RETURNED':counts.shipped?'QUOTES_PARTIALLY_RETURNED':'QUOTE_REMOVED_BEFORE_RETURN',id,counts);
                }),
                delivery:safe(wire=>{
                    markWire('delivery',wire); call.final=true; call.sha=digest(wire);
                    call.returnedFragments=wireFragments(wire,'delivery');
                }),
            };
        }),
        request:safe(request=>{
            const state=get(request?.sessionId); if(!state || !Array.isArray(request.messages)) return;
            state.input={turn:state.turn??null,step:state.step??null,messageCount:request.messages.length};
            for (const [callId,call] of state.calls) {
                if(!call.final || call.turn==null || call.turn!==state.turn || state.step==null) continue;
                const indices=[];
                for (const [index,message] of request.messages.entries()) {
                    if (message?.role==='tool' && message.toolCallId===callId) indices.push(index);
                }
                const ids=new Set(), windowId=randomUUID();
                let complete=indices.length<=4, fragmentCount=0;
                const confirmedFragments=new Set();
                if (++call.windowCount>MAX_WINDOWS) {
                    boundSet(call.received??=new Map(),state.step,{ids,windowId},MAX_CALLS);
                    emit(call,'delivery','WINDOW_LIMIT_REACHED',null,{...state.input,windowId});
                    continue;
                }
                for (const messageIndex of indices.slice(0,4)) {
                    const text=textOnly(request.messages[messageIndex]), integrity=cmp(text,call.sha);
                    const parsedIds=new Set([...rawIds(text),...wireRows(text).map(r=>r?.id)]);
                    if(integrity==='EXACT') for(const [id,row] of call.rows) if(row.final) parsedIds.add(id);
                    for(const id of parsedIds) ids.add(id);
                    const inspected=inspectToolWindow(text,call.rows,call.quoteOwners);
                    complete &&= inspected.complete;
                    emit(call,'delivery','HOST_TOOL_MESSAGE',null,{...state.input,windowId,messageIndex,integrity,
                        ...(text==null?{}:{messageChars:text.length,messageSha256:digest(text)})});
                    for (const {text:body,...fragment} of inspected.fragments) {
                        if (fragmentCount>=256) { complete=false; break; }
                        confirmedFragments.add(fragmentKey(fragment));
                        const fragmentIndex=fragmentCount++;
                        const descriptor={windowId,messageIndex,fragmentIndex,...fragment};
                        emit(call,'delivery',fragment.withheld?'WINDOW_FRAGMENT_WITHHELD':'WINDOW_FRAGMENT_PRESENT',fragment.candidateId,descriptor);
                        if (body===undefined) continue;
                        for (let at=0;at<body.length;at+=CHUNK_CHARS) {
                            emit(call,'delivery','WINDOW_FRAGMENT_TEXT',fragment.candidateId,{windowId,fragmentIndex,at,text:body.slice(at,at+CHUNK_CHARS)});
                        }
                    }
                    for(const [id,row] of call.rows) emit(call,'delivery',parsedIds.has(id)?'HOST_INPUT_'+integrity:row.final?'WIRE_CANDIDATE_NOT_CONFIRMED':'NOT_IN_HOST_INPUT',id,{...state.input,windowId});
                }
                if (!indices.length) for (const id of call.rows.keys()) emit(call,'delivery','TOOL_MESSAGE_OMITTED_FROM_WINDOW',id,{...state.input,windowId});
                for (const [key,fragment] of call.returnedFragments??[]) {
                    if (!confirmedFragments.has(key)) emit(call,'delivery',
                        complete?'RETURNED_FRAGMENT_OMITTED_OR_REWRITTEN':'RETURNED_FRAGMENT_UNVERIFIED',fragment.candidateId,{windowId,fragment});
                }
                emit(call,'delivery',complete?'WINDOW_DERIVATION_COMPLETE':'WINDOW_DERIVATION_PARTIAL',null,{...state.input,windowId,fragmentCount,messageIndices:indices});
                boundSet(call.received??=new Map(),state.step,{ids,windowId},MAX_CALLS);
            }
        }),
        event:safe((sessionId,event)=>{
            const state=get(sessionId), d=event?.data; if(!state || !d) return;
            if(event.type==='turn/start') { finish(state,undefined); state.turn=d.turn; state.step=undefined; state.input=undefined; }
            if(event.type==='step/start' && d.turn===state.turn) {state.step=d.step;state.input=undefined;}
            if(event.type==='tool/call' && d.turn===state.turn && typeof d.callId==='string') boundSet(state.tools,d.callId,{turn:d.turn,input:state.input?.step===d.step?state.input:undefined},MAX_CALLS);
            if(event.type==='assistant/message' && d.turn===state.turn && d.step===state.step) {
                const content=d.message?.content; if(Array.isArray(content) && content.some(x=>x?.type==='tool-call')) return;
                const text=textFromContent(content);
                if(text) state.answer={step:d.step,seq:event.seq,sha:digest(text),ids:new Set(text.match(/\bmem_[A-Za-z0-9_-]+\b/g)??[])};
            }
            if(event.type==='turn/end' && d.turn===state.turn) {finish(state,(d.reason?.kind??d.reason)==='completed'?state.answer:undefined);state.turn=undefined;state.step=undefined;state.input=undefined;}
        }),
        dispose:safe(sid=>{const s=sessions.get(sid);if(s)finish(s,undefined);sessions.delete(sid);}),
    };
}
