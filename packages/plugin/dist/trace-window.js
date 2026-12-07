import { createHash } from 'node:crypto';
import { redactRawText } from './redaction.js';

export const hashWindowText = text => createHash('sha256').update(text).digest('hex');
export const rawCandidateId = (session, seq) => 'raw_' + hashWindowText(JSON.stringify([session, seq]));
const MAX_MESSAGE_BYTES = 32768;
const MAX_SEGMENTS = 256;
const TEXT_FIELDS = new Set(['title','description','summary','snippet','content']);
const rawCoordinate = /(?:^|\s)session=([^\s]+)\s+seq=(\d+)\s+offset=(\d+)\.\.(\d+)\b/u;

// JSON string spans refer to the actual tool message, including original escaping.
// The caller only scans a vetted, bounded tool message, not other request text.
function stringSpans(text) {
    const tokens = /"(?:[^"\\]|\\[\s\S])*"|[\[\]{},:]|[^\s\[\]{},:"]+/gu;
    const next = () => tokens.exec(text);
    const strings = new Map();
    function scan(token, path, depth) {
        if (!token || depth > 16) throw Error('unsupported JSON depth');
        if (token[0] === '{') {
            let key = next();
            while (key?.[0] !== '}') {
                if (!key || next()?.[0] !== ':') throw Error('bad object');
                scan(next(), [...path, JSON.parse(key[0])], depth + 1);
                key = next();
                if (key?.[0] === ',') key = next();
                else if (key?.[0] !== '}') throw Error('bad object end');
            }
        } else if (token[0] === '[') {
            let item = next(), n = 0;
            while (item?.[0] !== ']') {
                scan(item, [...path, n++], depth + 1);
                item = next();
                if (item?.[0] === ',') item = next();
                else if (item?.[0] !== ']') throw Error('bad array end');
            }
        } else if (token[0].startsWith('"')) {
            const key = JSON.stringify(path);
            if (strings.has(key)) throw Error('duplicate JSON path');
            strings.set(key, {offset:token.index+1, encoded:token[0].slice(1,-1)});
        }
    }
    scan(next(), [], 0);
    if (next()) throw Error('trailing data');
    return strings;
}

function escapedOffsets(encoded, start, end) {
    // Walk the original escape spelling rather than reserializing the JSON string.
    let pos = 0, from;
    for (let i = 0; i <= encoded.length;) {
        if (pos === start) from = i;
        if (pos === end) return [from,i];
        i += encoded[i] === '\\' ? (encoded[i+1] === 'u' ? 6 : 2) : 1;
        pos++;
    }
    throw Error('bad decoded coordinates');
}

export function inspectToolWindow(wire, known, quoteOwners = new Map()) {
    const fragments=[];
    if (typeof wire !== 'string' || Buffer.byteLength(wire) > MAX_MESSAGE_BYTES) return {fragments, complete:false};
    let complete=true;
    try {
        const view=JSON.parse(wire), spans=stringSpans(wire);
        function add(candidateId, source, path, field, text, start=0, end=text.length, coordinate, masked=false) {
            if (!text || end===start) return;
            if (!known.has(candidateId) || fragments.length>=MAX_SEGMENTS) { complete=false; return; }
            const span=spans.get(JSON.stringify(path));
            const [from,to]=escapedOffsets(span.encoded,start,end);
            const value=text.slice(start,end);
            const safe=redactRawText(value);
            const withheld=masked || safe!==value;
            if (withheld) complete=false;
            fragments.push({candidateId,source,field,path,coordinate,start:span.offset+from,end:span.offset+to,
                chars:value.length,bytes:Buffer.byteLength(value),...(withheld ? {withheld:true} : {sha256:hashWindowText(value),text:value})});
        }
        for (const [i,row] of (view.results??[]).entries()) for (const field of TEXT_FIELDS) {
            if (typeof row?.[field]==='string') add(row.id,'note',['results',i,field],field,row[field],0,row[field].length,undefined,row.sensitive===true);
        }
        for (const [i,block] of (view.verbatim??[]).entries()) {
            if (typeof block?.text!=='string') { complete=false; continue; }
            const {session,seq}=block.ref??{};
            const coordinate=rawCandidateId(session,seq), owner=quoteOwners.get(coordinate);
            if (!owner || owner.sha256!==hashWindowText(block.text)) { complete=false; continue; }
            add(owner.id,'verbatim',['verbatim',i,'text'],'text',block.text,0,block.text.length,coordinate);
        }
        if (typeof view.rawEvidence==='string' && view.rawEvidence) {
            const text=view.rawEvidence;
            let pos=0, i=0;
            for (const line of view.rawCoordinates??[]) {
                const found=rawCoordinate.exec(line);
                const label=/^\[(\d+) (用户|助手)\] /u.exec(text.slice(pos));
                if (!found || !label || Number(label[1])!==++i) { complete=false; break; }
                const [,session,seq,from,to]=found, start=pos+label[0].length, end=start+Number(to)-Number(from);
                if (!Number.isSafeInteger(end) || end<start || end>text.length) { complete=false; break; }
                const id=rawCandidateId(session,Number(seq));
                add(id,'raw',['rawEvidence'],'text',text,start,end,{id,from:Number(from),to:Number(to)});
                pos=end;
                if (pos<text.length && text.slice(pos,pos+2)==='\n\n') pos+=2;
            }
            if (pos!==text.length) complete=false;
        }
        // Unstructured text or out-of-contract evidence cannot prove absence.
        if (!Array.isArray(view.results) && typeof view.rawEvidence!=='string') complete=false;
    } catch { complete=false; }
    fragments.sort((a,b)=>a.start-b.start||a.end-b.end);
    return {fragments,complete};
}

export function setQuoteOwners(map, visible) {
    for (const {block,hit} of visible.values()) {
        const {session,seq}=block.ref;
        map.set(rawCandidateId(session,seq),{id:hit.id,sha256:hashWindowText(block.text)});
    }
}

// Reuse the bounded, cross-process rotated JSONL writer used by router shadow.
export function createWindowTraceSink(file) {
    const writer=import(new URL('shadow-log.js',import.meta.resolve('@harnmem/core')));
    const pending=[];
    let active=false, dropped=0, completion=Promise.resolve();
    async function drain() {
        try {
            const {appendShadowRows}=await writer;
            while(pending.length) {
                const rows=pending.splice(0,256);
                if (dropped) { rows.unshift({version:2,stage:'trace_sink',reason:'ROWS_DROPPED',count:dropped}); dropped=0; }
                await appendShadowRows(file,rows);
            }
        } catch { pending.length=0; }
        finally { active=false; }
    }
    return {
        push(row) {
            if (pending.length>=4096) { dropped++; return; }
            pending.push(row);
            if (!active) { active=true; completion=drain(); }
        },
        flush:()=>completion,
    };
}
