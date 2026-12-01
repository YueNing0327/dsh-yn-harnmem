// Synchronous host section: never opens a Store and never logs. No previously
// authorized frame is reused after revocation. A missing sync pin gives no section.
import {layoutHotContext,renderContextText,contextFooter} from './retrieval.js';
import {budgetOf,retrievalOf} from './config.js';
import {suitable,noteAt,project} from './source-policy.js';
export function renderSourceHot(host,exec,config={}){try{const c=host.context(exec),s=host.pinHot?.(c);if(!s)return '';const p=host.policy(c),now=host.clock?.()??Date.now();if(!suitable(s,p))return '';const t={s,c,p,at:now,marks:s.watermarks,sensitive:false};const docs=[];
 for(const [id] of s.notes){const item=noteAt(t,id);if(!item||item.g.sensitive||item.r.sensitive)continue;const r=item.r,title=project(t,r.title,{kind:'note',id,field:'title'}),desc=project(t,r.description,{kind:'note',id,field:'description'});if(!title||!desc)continue;docs.push({...r,title:title.text,description:desc.text})}
 // Only the host can supply already-authorized digest rows; default to none.
 const digests=host.hotDigests?.(c,s)??[];const budget=budgetOf(config);const layout=layoutHotContext(docs,digests,{now,budgetTokens:budget.injectTokens,...budget,toolPrefix:config.toolPrefix,decayPerHour:retrievalOf(config).decayPerHour});
 // The re-check must re-read the context, not just its policy: an epoch can
 // advance while the frame the layout was built from is already stale. A second
 // context+policy pair is what proves the sent bytes still belong to the current
 // authorized frame.
 const current=host.context(exec),pc=host.policy(current);if(!suitable(s,pc)||pc.epoch!==p.epoch)return '';return layout.hasContent?renderContextText(layout.sections,contextFooter(config.toolPrefix)):'';
 }catch{return ''}}
