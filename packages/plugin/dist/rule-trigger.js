// 当前宿主无请求级通道，默认禁用。只允许显式声明 request-only 的传输接收匹配结果。
import {estimateTokens} from '@harnmem/core';
import {textFromContent} from './digest.js';
export function ruleTriggerCapability(settings,transport){
    const capable=transport?.lifetime==='request-only' && typeof transport.addSection==='function';
    return {enabled:settings.ruleTrigger===true && capable,skipReason:!capable?'host-persists-sections':settings.ruleTrigger===true?null:'disabled'};
}
export function applyConditionalRule(settings,transport,state,decision){
    state.ruleCapability = ruleTriggerCapability(settings, transport);
    if (!state.ruleCapability.enabled) return;
    const result=matchRuleTriggers(settings,state,decision);
    if(result.text)transport.addSection(result.text);
}
export function matchRuleTriggers(settings,state,decision){
        const block=state.snapshot.current?.block;
        const normalize=s=>s.normalize('NFKC').toLowerCase().replaceAll('\\','/');
        const query=normalize((decision.messages??[]).filter(m=>!m.source || ['user','tool-result'].includes(m.source.kind)).map(m=>textFromContent(m.content)).join('\n'));
        const lines=[], ids=[];
        if (!block || state.snapshot.stagnation || block.earliestValidTo!=null && state.snapshot.clockNow()>=block.earliestValidTo) return {text:'',ids};
        const seats=Math.min(3,(settings.hotEntries??40)-(block.ids?.length??0));
        const tokens=settings.injectMaxTokens??2048;
        for(const item of block.ruleCandidates??[]) {
            if(ids.length>=seats)break;
            if(!item.triggers.some(t=>t && query.includes(normalize(t))))continue;
            const text=['### 相关规矩',...lines,item.line].join('\n');
            const combined=[block.text,text].filter(Boolean).join('\n\n');
            if(Buffer.byteLength(text)>Math.min(1024,4096-block.ruleBytes) || Buffer.byteLength(combined)>10240 || estimateTokens(combined)>tokens)continue;
            lines.push(item.line);ids.push(item.id);
        }
        return {text:lines.length?['### 相关规矩',...lines].join('\n'):'',ids};
}
// Legacy segments carried by outgoing requests, including repeated historical segments.
export function legacyNoticeSegments(messages){
    return messages.filter(m=>m.role==='user' && m.source?.kind==='dsh-harnmem' && m.source.form==='notice' && textFromContent(m.content).startsWith('### 相关规矩\n')).length;
}
