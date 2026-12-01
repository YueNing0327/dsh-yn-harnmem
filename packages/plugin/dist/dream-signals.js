import { promises as fs } from 'node:fs';
import { join } from 'node:path';
const DAY = 86_400_000;
const simple = new Set(['sensitive_block','validTo_expired','digest_stale','broken_link','pinned_overflow','index_stale','index_mismatch']);
const debt = new Set(['pending_receipt','near_duplicate','hot_candidate','unresolved_correction']);
const hasScope = s => typeof s?.scope === 'string' && /^[a-z0-9][a-z0-9_-]{0,100}$/i.test(s.scope);
export const symptomKey = s => hasScope(s) ? JSON.stringify([s.scope,s.kind,s.targetId]) : null;
export const evidenceKey = s => hasScope(s) && typeof s.evidenceKey === 'string' && s.evidenceKey ? JSON.stringify([s.scope,s.kind,s.evidenceKey]) : null;
export function classifySignals(signals, ledger, now, debtThreshold, missingDisplayThreshold = 5) {
    if (!Number.isInteger(missingDisplayThreshold) || missingDisplayThreshold < 1) throw Error('invalid missingDisplayThreshold');
    if (!Array.isArray(signals)) throw Error('invalid dream signals');
    const unique = new Map();
    for (const s of signals) {
        if (!s || !hasScope(s) || typeof s.kind !== 'string' || typeof s.targetId !== 'string' || !s.targetId) throw Error('invalid dream signal or missing explicit scope');
        if (s.ts != null && (!Number.isFinite(s.ts) || s.ts > now)) continue;
        unique.set(s.evidenceKey ? JSON.stringify([symptomKey(s),s.evidenceKey]) : symptomKey(s),s);
    }
    const fresh = [...unique.values()].filter(s => ledger.seen[symptomKey(s)] == null || now-ledger.seen[symptomKey(s)] >= DAY);
    const large = fresh.filter(s => s.kind === 'oversize' || s.kind === 'never_presented');
    const largeCount = new Set(large.map(s => JSON.stringify([s.scope,s.targetId]))).size;
    const mechanical = fresh.filter(s => simple.has(s.kind) ||
        s.kind === 'missing_display' && Number.isInteger(s.consecutiveMisses) && s.consecutiveMisses >= missingDisplayThreshold ||
        largeCount >= 3 && large.includes(s));
    const hard = [...unique.values()].filter(s => typeof s.evidenceKey === 'string' && s.evidenceKey && !ledger.evidence[evidenceKey(s)] && (
        s.kind === 'correction' && typeof s.oldId === 'string' && s.oldId ||
        s.kind === 'contradiction' && s.leftEvidence && s.rightEvidence ||
        s.kind === 'recall_difficulty' && s.firstFailed === true && s.rephrasedRead === true && s.replayConfirmed === true));
    const debts = fresh.filter(s => !ledger.evidence[evidenceKey(s)] && debt.has(s.kind) && Number.isFinite(s.score) && s.score > 0);
    const judgment = hard.concat(Number.isFinite(debtThreshold) && debtThreshold > 0 && debts.reduce((n,s)=>n+s.score,0) >= debtThreshold ? debts : []);
    return {mechanical:[...new Map(mechanical.map(s=>[symptomKey(s),s])).values()],judgment:[...new Map(judgment.map(s=>[s.evidenceKey ? evidenceKey(s) : symptomKey(s),s])).values()]};
}
async function names(dir) {
    try { return await fs.readdir(dir,{withFileTypes:true}); } catch(e) { if(e.code === 'ENOENT') return []; throw e; }
}
async function json(file) { return JSON.parse(await fs.readFile(file,'utf8')); }
// Only explicit root + ws shards: never recurse into backups or follow links.
export async function readDreamSignals({home,now}) {
    const roots = [['root',home]];
    for (const d of await names(join(home,'ws'))) if(d.isDirectory() && !d.isSymbolicLink()) roots.push([d.name,join(home,'ws',d.name)]);
    const signals=[];
    for (const [scope,root] of roots) {
        const audit=join(root,'state','audit.jsonl');
        let text='';
        try {
            const stat=await fs.stat(audit);
            if(stat.size > 32*1024*1024) throw Error('dream audit exceeds bounded reader limit');
            text=await fs.readFile(audit,'utf8');
        } catch(e) { if(e.code!=='ENOENT') throw e; }
        const streaks=new Map();
        for (const line of text.split('\n')) {
            if(!line.trim()) continue;
            const row=JSON.parse(line);
            if(!row || typeof row.kind!=='string' || !Number.isFinite(row.ts)) throw Error('invalid dream audit row');
            if(row.ts < now-DAY || row.ts>now) continue;
            if(row.kind==='hot_coverage') {
                const missed=new Set(row.missedIds ?? row.eligibleIds.filter(id=>!row.presentedIds.includes(id)));
                for(const id of streaks.keys()) if(!missed.has(id)) streaks.delete(id);
                for(const id of missed) streaks.set(id,(streaks.get(id)??0)+1);
                continue;
            }
            const ids=Array.isArray(row.ids) ? row.ids : [row.targetId ?? scope];
            const kind=row.kind==='inject' ? 'hot_budget' : row.kind;
            for(const targetId of ids) signals.push({...row,kind,targetId,scope});
            for(const warning of row.warnings ?? []) {
                const match=/^(validTo_expired|digest_stale|broken_link|missing_display):\s*(.+)$/.exec(warning);
                if(match) signals.push({kind:match[1],targetId:match[2],scope,ts:row.ts});
            }
        }
        for(const [targetId,consecutiveMisses] of streaks) if(consecutiveMisses>=1) signals.push({kind:'missing_display',targetId,scope,consecutiveMisses});
        for(const d of await names(join(root,'dream','reviewed'))) {
            if(!d.isFile() || !d.name.endsWith('.json')) continue;
            const row=await json(join(root,'dream','reviewed',d.name));
            if(row.kind!=='auto-dream' || !row.candidate || typeof row.candidate!=='object') continue;
            let judged;
            try { judged=await json(join(root,'dream','judged',d.name)); } catch(e) { if(e.code!=='ENOENT') throw e; }
            if(judged && judged.receipt===d.name && (judged.verdict==='dropped' || judged.verdict==='stored' && typeof judged.memoryId==='string' && judged.memoryId.trim())) continue;
            signals.push({kind:'pending_receipt',targetId:d.name,scope,score:1});
        }
    }
    return signals;
}
