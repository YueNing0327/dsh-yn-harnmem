import { join } from 'node:path';
import { committedView } from './committed-view.js';
import { parseFrontmatter, recordFromFrontmatter } from './frontmatter.js';
import { publish } from './generation.js';
import { sensitiveText } from './record-policy.js';

// Use only the ids returned by the hot layout. Never expand through backlinks or successors.
export async function selectedRecord(engine,id) {
    if (!/^mem_[A-Za-z0-9_-]+$/.test(id)) return null;
    for (const shard of [{scope:'user',name:'user'},{scope:'project',project:engine.project.id,name:engine.project.id}]) {
        const record = await engine.store.readRecord(shard,id,true);
        if (record) return {record,shard};
    }
    const dir = engine.config.sharedDir;
    if (!dir) return null;
    const text = committedView(engine.store,dir).optional(join(dir,id+'.md'));
    if (text == null) return null;
    const parsed = parseFrontmatter(text);
    if (parsed.errors.length || parsed.noFrontmatter) throw Error('invalid shared record: '+id);
    return {record:{...recordFromFrontmatter(parsed.data,parsed.body,id,0),scope:'shared'},shard:{scope:'shared',name:'shared'}};
}
export function hotCandidate(record) {
    const {id,title,pinned,validTo}=record;
    const privateText = record.sensitive || sensitiveText(record);
    const text = [title,record.description,record.content].join('\n');
    const transient = text.match(/待重启|待装|在跑|下周末|不可装|临时|止血/)?.[0];
    const closed = text.match(/已装|已解除|已收口/)?.[0];
    let action='keep', reason='未命中白名单，保留。', after={};
    if (privateText || record.status!=='active') reason='敏感或已退场，保留。';
    else if (transient && validTo!=null) reason='命中'+transient+'，已有到期时间。';
    else if (transient) { action='set-validTo'; reason='命中'+transient+'，需人工指定到期时间。'; after={validTo:'<epoch-ms>'}; }
    else if (closed && pinned) { action='rewrite-then-supersede'; reason='命中'+closed+'，置顶项须保留稳定事实。'; after={supersedes:[id],requires:['title','description','content']}; }
    else if (closed) { action='retire'; reason='命中'+closed+'，建议人工确认退场。'; after={status:'archived'}; }
    return {id,title:privateText?'[敏感]':title,action,reason,preview:{dryRun:true,before:{status:record.status,validTo:validTo??null},after},shared:record.scope==='shared'};
}
export async function reviewHot(engine,options={}) {
    if (options.apply!==undefined && typeof options.apply!=='boolean') throw Error('invalid apply');
    if (options.apply && (engine.config.readOnly || !options.id)) throw Error('apply requires writable engine and explicit id');
    const review=async()=>{
        const block=await engine.ensureContext();
        if (options.id && !block.ids.includes(options.id)) throw Error('id outside current hot block');
        const rows=[];
        for (const id of options.id?[options.id]:block.ids) {
            const found=await selectedRecord(engine,id);
            if (!found) {rows.push({id,title:'',action:'keep',reason:'当前源记录不可见。',preview:{dryRun:true,before:null,after:null}});continue;}
            const {record,shard}=found, row=hotCandidate(record);
            rows.push(row);
            if (!options.apply) continue;
            if (row.action==='keep' || options.action!==row.action || row.shared || record.validTo!=null && record.validTo<=engine.now()) throw Error('inactive, shared, expired or stale hot action');
            if (row.action==='retire') return engine.retire({action:'archive',id,reason:row.reason,dryRun:false});
            if (row.action==='set-validTo') {
                if (!Number.isSafeInteger(options.validTo) || options.validTo<=engine.now()) throw Error('future validTo required');
                await publish(engine,shard,[record],[{...record,validTo:options.validTo,updated:engine.now()}],{kind:'dream.validTo',ts:engine.now(),id,validTo:options.validTo});
                return {apply:true,id,validTo:options.validTo};
            }
            const draft=Object.fromEntries(['title','description','content'].map(k=>[k,options[k]]));
            if (!Object.values(draft).every(v=>typeof v==='string'&&v.trim()) || hotCandidate({...record,...draft}).action!=='keep' || sensitiveText(draft)) throw Error('reviewed stable draft required');
            return engine.write({...record,...draft,supersedes:[id]});
        }
        return rows;
    };
    return options.apply ? engine.store.exclusive(review) : review();
}
