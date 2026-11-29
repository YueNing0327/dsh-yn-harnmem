import {committedView} from './committed-view.js';
import {entryDisabled} from './record-policy.js';
import { parseModelObject } from './model-json.js';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tokenize, idf } from './text.js';
import { aliasesOf, evidenceRefs } from './metadata.js';
import { supersedeOld } from './lifecycle.js';
import { parseFrontmatter, serializeRecord } from './frontmatter.js';
import { newMemoryId } from './util.js';
import { publish } from './generation.js';
import { loadPromptAsset } from './assets.js';

// Complete-link clustering: a topic bridge cannot join unrelated endpoints.
export function clusters(records, {includePinned=false, limit=5}={}) {
    const rows = records.filter(r => r.status === 'active' && !r.sensitive && (!r.pinned || includePinned === true));
    const df = new Map();
    const vectors = rows.map(r => {
        const v = new Map();
        for (const [field, weight] of [[r.title,2],[r.description,1],[(r.aliases??[]).join(' '),1],[(r.entities??[]).join(' '),2]]) {
            for (const t of new Set(tokenize(field, {stopwords:true,query:true}))) v.set(t,(v.get(t)??0)+weight);
        }
        for (const t of v.keys()) df.set(t,(df.get(t)??0)+1);
        return v;
    });
    const norms = vectors.map(v => {
        for (const [t,w] of v) v.set(t,w*(1+idf(rows.length,df.get(t))));
        return Math.hypot(...v.values()) || 1;
    });
    const edges = [], neighbors = rows.map(()=>new Set());
    for (let i=0;i<rows.length;i++) for(let j=i+1;j<rows.length;j++) {
        let dot=0; for (const [t,w] of vectors[i]) dot += w*(vectors[j].get(t)??0);
        const score=dot/(norms[i]*norms[j]);
        if (score>=0.24) { edges.push({i,j,score}); neighbors[i].add(j); neighbors[j].add(i); }
    }
    edges.sort((a,b)=>b.score-a.score || a.i-b.i || a.j-b.j);
    const used=new Set(), groups=[];
    for(const {i,j} of edges) {
        if(groups.length>=limit) break;
        if(used.has(i)||used.has(j)) continue;
        const group=[i,j];
        for(const k of neighbors[i]) if(group.length<6&&!used.has(k)&&group.every(n=>neighbors[n].has(k))) group.push(k);
        group.forEach(n=>used.add(n)); groups.push(group.map(n=>rows[n]).sort((a,b)=>a.updated-b.updated||a.id.localeCompare(b.id)));
    }
    return groups;
}

function selectedAliases(rows, suggested) {
    const lists=rows.map(r=>r.aliases??[]), pool=[];
    for(let i=0;i<Math.max(0,...lists.map(l=>l.length));i++) for(const list of lists) if(list[i]) pool.push(list[i]);
    return aliasesOf([...pool,...suggested]).slice(0,8);
}

// The benchmark's alternation consumes code/path first. Matches are already disjoint;
// count only the payload of code spans, and count every occurrence in every source.
const budgetLiteral = /\x60([^\x60\n]+)\x60|(?:[A-Za-z]:[\\/]|(?:[.\w-]+[\\/])+)[\w./\\:-]+|\d+(?:\.\d+)*(?:%|KB|MB|GB|ms)?/gi;
// Consume the entire candidate before checking its neighbors: a rejected identifier,
// date or version must never yield a second match starting at its internal digits.
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const numericToken = /\d{4}-\d{2}-\d{2}|(\d{1,3}(?:\.\d{3})+,\d+|\d+(?:,\d{3})*(?:\.\d+)*)(?:[ \t]*(%|(?:KB|MB|GB|ms|s)(?![\w$])|字|条))?/gi;
const tokenNeighbor = /[\w$./\\-]/;
const memoryId = /(?<![\w-])mem_[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*(?![\w-])/g;
function* numbers(text) {
    for (const m of text.matchAll(numericToken)) {
        if (m[1] === undefined) continue; // An ISO date is optional as a whole.
        const before = text[m.index - 1] ?? '', after = text[m.index + m[0].length] ?? '';
        if (tokenNeighbor.test(before) || (tokenNeighbor.test(after) && !(after === '.' && !/[\w$./\\-]/.test(text[m.index+m[0].length+1] ?? ''))) || (!m[1].includes(',') && /\..*\./.test(m[1]))) continue;
        yield {value: m[1] + (m[2] ?? ''), required: Boolean(m[2]) || m[1].replace(/[.,]/g, '').length >= 2};
    }
}
function sourcePolicy(rows) {
    let total = 0, lit = 0;
    const facts = new Set(), counts = new Map(), requiredNumbers = new Set();
    const requiredIds = new Set();
    for (const {content} of rows) {
        total += content.length;
        for (const m of content.matchAll(budgetLiteral)) {
            const fact = m[1] ?? m[0];
            lit += fact.length;
            if ((m[1] !== undefined || /[\\/]/.test(fact)) && !isoDate.test(fact)) facts.add(fact);
        }
        for (const id of content.matchAll(memoryId)) requiredIds.add(id[0]);
        for (const {value, required} of numbers(content)) {
            const count = (counts.get(value) ?? 0) + 1;
            counts.set(value, count);
            if (required || count >= 2) requiredNumbers.add(value);
        }
    }
    const nar = total - lit, budget = Math.min(total, 4000, lit + Math.floor(0.8 * nar));
    return {stats: {total, lit, nar, budget}, facts, requiredNumbers, requiredIds};
}
class ContentTooLong extends Error {}
// 2026-11-25 克：模型可在下一稿自行改正的缺陷（漏字面/字段不合规）。原实现一律 throw Error，
// generate() 只捕获 ContentTooLong，导致 missing source literal 直接透传、整个簇失败且不给模型改正机会。
class RevisableDraft extends Error {}
function validate(raw, rows, {stats, facts, requiredNumbers, requiredIds}) {
    for(const key of ['title','description','content']) if(typeof raw?.[key]!=='string'||!raw[key].trim()) throw new RevisableDraft('invalid-schema: expected synthesis draft, missing '+key);
    for(const key of ['aliases','entities','tags']) if(!Array.isArray(raw[key])||raw[key].some(v=>typeof v!=='string')) throw new RevisableDraft('invalid-schema: invalid '+key);
    const content=raw.content.trim();
    if(content.length>stats.budget) throw new ContentTooLong('content exceeds '+stats.budget);
    for(const fact of facts) if(!content.includes(fact)) throw new RevisableDraft('missing source literal: '+fact);
    const ids = new Set(Array.from(content.matchAll(memoryId), m => m[0]));
    for (const id of requiredIds) if (!ids.has(id)) throw new RevisableDraft('missing source literal: '+id);
    const present = new Set(Array.from(numbers(content), t => t.value));
    for (const value of requiredNumbers) if (!present.has(value)) throw new RevisableDraft('missing source literal: '+value);
    return {title:raw.title.trim(),description:raw.description.trim(),content,aliases:selectedAliases(rows,raw.aliases),entities:aliasesOf(raw.entities),tags:aliasesOf(raw.tags),evidenceRefs:evidenceRefs(rows.flatMap(r=>r.evidenceRefs??[])),supersedes:rows.map(r=>r.id)};
}

// Protect literal occurrences in the draft, including source code quoted without backticks.
function trimNarrative(text, policy) {
    const protectedAt = new Uint8Array(text.length);
    for (const regex of [budgetLiteral, numericToken, memoryId]) {
        for (const m of text.matchAll(regex)) protectedAt.fill(1, m.index, m.index + m[0].length);
    }
    for (const fact of policy.facts) {
        for (let i = text.indexOf(fact); i !== -1; i = text.indexOf(fact, i + 1))
            protectedAt.fill(1, i, i + fact.length);
    }
    const nar = text.length - protectedAt.reduce((a,b) => a+b, 0);
    const limit = Math.floor(nar * 0.3), budget = policy.stats.budget;
    const reason = 'content exceeds '+budget+'; ';
    if (text.length - budget > limit) throw Error('would remove >30% of draft narrative: content exceeds '+budget);
    const sentences = [];
    let start = 0;
    // Consume punctuation with its sentence. A dot inside a word/path is not a boundary.
    for (const m of text.matchAll(/[。！？!?]+|\.(?=\s|$)|\n+/g)) {
        const end = m.index + m[0].length;
        if (protectedAt[end-1]) continue;
        sentences.push([start,end]); start = end;
    }
    if (start < text.length) sentences.push([start,text.length]);
    let removed = 0;
    const keep = Array(sentences.length).fill(true);
    for (let i=sentences.length-1; i>=0 && text.length-removed>budget; i--) {
        const [a,b] = sentences[i];
        if (protectedAt.subarray(a,b).includes(1) || removed+b-a>limit) continue;
        keep[i]=false; removed+=b-a;
    }
    if (text.length-removed>budget) throw Error(reason+'no whole-sentence trim within 30% of draft narrative');
    const result = sentences.map(([a,b],i)=>keep[i]?text.slice(a,b):'').join('').trim();
    if (text.length-result.length>limit) throw Error('would remove >30% of draft narrative: content exceeds '+budget);
    return result;
}

async function generate(engine, system, sources, rows, policy, entry) {
    const {total,budget}=policy.stats;
    const request={sources,budget,target:Math.floor(0.78*total),instruction:'先把内容写全，再压到 target 左右，且绝不超过 budget。'};
    for (;;) {
        entry.attempts++;
        entry.draftLength = null;
        const reply=await engine.config.llm({system,purpose:'consolidation',temperature:0,maxTokens:8192,prompt:JSON.stringify(request)});
        const raw = parseModelObject(reply.text, reply.finish);
        entry.draftLength=typeof raw?.content==='string' ? raw.content.trim().length : null;
        try { return validate(raw,rows,policy); }
        catch (err) {
            const tooLong = err instanceof ContentTooLong;
            if (!tooLong && !(err instanceof RevisableDraft)) throw err;
            if (entry.attempts===3) {
                // 缺字面内容不能靠裁剪救：trimNarrative 只会删更多，改由上层记 failed 并保留原文。
                if (!tooLong) throw err;
                const content=trimNarrative(raw.content.trim(),policy);
                const draft=validate({...raw,content},rows,policy);
                entry.trimmed=true;
                return draft;
            }
            const short = Math.max(0,(entry.draftLength??0)-budget);
            entry.retryReason = tooLong ? 'content exceeds' : err.message.slice(0,160);
            request.previousDraft = typeof raw?.content==='string' ? raw.content : '';
            request.feedback = tooLong
                ? '上一稿实际 '+(entry.draftLength??0)+' 字，上限 '+budget+' 字，至少要删 '+short+' 字。不得删除行内代码/路径/数字、不得新增源里没有的事实。返回完整 JSON。'
                : '上一稿不合格：'+err.message+'。这些字面内容必须原样保留在 content 中（不得改写、不得省略、不得换成同义说法），同时不得新增源里没有的事实。返回完整 JSON。';
        }
    }
}

// Each engine owns a bounded in-memory cache. Source or prompt changes invalidate a hit.
const previewCaches = new WeakMap();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

import {literalFields, sensitiveText} from './record-policy.js';
async function commit(engine,shard,rows,draft,audit) {
    const now=engine.now(), id=newMemoryId(now), newest=rows.at(-1);
    const record={...newest,...draft,...literalFields(draft.title,draft.description),id,status:'active',created:now,updated:now,validFrom:now,validTo:null,supersededBy:null,lastUsed:undefined,usedCount:0,
        pinned:rows.some(r=>r.pinned),sensitive:sensitiveText(draft) || sensitiveText(newest.extra) || rows.some(r=>r.sensitive),links:aliasesOf(rows.flatMap(r=>r.links)).filter(x=>!draft.supersedes.includes(x)),
        anchorException: draft.evidenceRefs.length ? undefined : (rows[0].anchorException && rows.every(r=>r.anchorException===rows[0].anchorException) ? rows[0].anchorException : 'general'),
        evidence:draft.evidenceRefs.length,provenance:aliasesOf(rows.flatMap(r=>r.provenance)),source:{harness:engine.config.harness,session:engine.session.id,ts:now}};
    await publish(engine,shard,rows,[...rows.map(r=>supersedeOld(r,id,now)),record],{...audit,status:'applied',newId:id});
    return id;
}

export async function synthesize(engine,options={}) {
    if (options.apply || options.commit) entryDisabled();
    const {scope='project',limit=5,includePinned=false}=options, apply=options.apply===true;
    if(apply && (!Array.isArray(options.only) || options.only.length === 0)) throw Error('apply requires non-empty only source IDs');
    if(!['project','user'].includes(scope)||!Number.isInteger(limit)||limit<1||limit>50) throw Error('invalid scope or limit (1–50)');
    if(apply && engine.config.readOnly) throw Error('read-only');
    const shard=engine.store.shardRef(scope,engine.project.id);
    const groups=clusters((await engine.store.readShard(shard)).records,{limit,includePinned});
    if(options.only!==undefined && (!Array.isArray(options.only)||options.only.some(id=>typeof id!=='string'||!id))) throw Error('only must contain source IDs');
    const only=options.only===undefined?null:new Set(options.only);
    const excludedGroups=[], result=[];
    const log=(key,data)=>{try{engine.config.log?.('info',key,data);}catch{}};
    for(const rows of groups) {
        if(only && !rows.every(r=>only.has(r.id))) {
            excludedGroups.push({sourceIds:rows.map(r=>r.id),reason:'not all source IDs selected'});continue;
        }
        const entry={kind:'consolidate',ts:engine.now(),sourceIds:rows.map(r=>r.id),newId:null,ratio:null,attempts:0,retryReason:null,trimmed:false,draftLength:null,cached:false,status:'preview'};
        const item={sources:rows.map(({id,title})=>({id,title})),draft:null};
        try {
            // Store.readShard normalizes content with trimEnd. Recover trailing whitespace
            // only for the selected sources; keep the original records for commit's comparison.
            const originals = await Promise.all(rows.map(async row => {
                const raw = committedView(engine.store).text(engine.store.recordPath(shard,row.id));
                const {body, noFrontmatter} = parseFrontmatter(raw);
                if (noFrontmatter || body.trimEnd() !== row.content) throw Error('source changed: '+row.id);
                return {...row, content: body};
            }));
            const policy = sourcePolicy(originals);
            Object.assign(entry, policy.stats);
            const system=loadPromptAsset(engine.store.home,'consolidate')?.system;
            if (!system) throw Error('missing consolidation prompt');
            const sources=originals.map(({id,title,description,content,aliases,entities,tags,updated})=>({id,title,description,content,aliases,entities,tags,updated}));
            let cache=previewCaches.get(engine);
            if (!cache) { cache=new Map(); previewCaches.set(engine,cache); }
            const key=hash([shard.name,[...entry.sourceIds].sort()]);
            const version=hash([system,originals]);
            const prior=cache.get(key);
            if (options.refresh !== true && prior?.version===version) {
                item.draft=validate(structuredClone(prior.draft),rows,policy);
                entry.cached=true; entry.trimmed=prior.trimmed;
            } else {
                cache.delete(key);
                if (!engine.config.llm) throw Error('missing consolidation LLM');
                item.draft=await generate(engine,system,sources,rows,policy,entry);
                if (!apply) {
                    cache.set(key,{version,draft:structuredClone(item.draft),trimmed:entry.trimmed});
                    if (cache.size>128) cache.delete(cache.keys().next().value);
                }
            }
            entry.draftLength=item.draft.content.length;
            entry.ratio=entry.draftLength/policy.stats.total;
            if(apply) { entry.newId=await commit(engine,shard,rows,item.draft,entry); entry.status='applied'; cache.delete(key); }
        } catch(err) {
            entry.status='failed';
            if(entry.draftLength!==null && entry.total) entry.ratio=entry.draftLength/entry.total;
            entry.error=err.message+(entry.budget === undefined ? '' : ' ('+['total','lit','nar','budget'].map(k=>k+'='+entry[k]).join(' ')+')');
            if(apply && err.code!=='ECONFLICT') await engine.store.audit(entry);
        }
        log('consolidate.cluster',entry); result.push({...entry,...item});
    }
    log('consolidate.done',{apply,scope,count:result.length,failed:result.filter(r=>r.status==='failed').length});
    return {apply,scope,clusters:result,excluded:excludedGroups.length,excludedGroups};
}
