export function personalFact(q) {
  // A request explicitly addressed to the assistant or about prior advice is protected even when it mentions 'I'.
  if (/\byou(?:r|rs|['’]d|['’]ve)?\b|\b(?:advi[cs]e|suggest(?:ion|ed)?|recommend(?:ation|ed)?|remind|instructions?|recipe|tips?)\b|你|您|建议|推荐|提醒|食谱|教程|步骤|列出.{0,6}名单/iu.test(q)) return false;
  return /\b(?:i|my|mine|we|our|ours)\b|[我咱]/iu.test(q);
}

const sq = s => String(s ?? '').replace(/\s+/g, ' ').trim();
export const cutSafe = (s, n) => { const text = String(s ?? ''); let end = Math.max(0, Math.min(Number(n) || 0, text.length)); if (end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--; return text.slice(0, end); };

// Support both ASCII half-width ':' and CJK full-width '：' for LME and Ornn
const TURN_SPLIT = /(?=(?:^|\n)(?:User|Assistant|用户|助手)[：:])/gi;
const IS_TURN = /(?:^|\n)(?:User|Assistant|用户|助手)[：:]\s*/i;
const IS_USER = /^\s*(?:User|用户)[：:]\s*/i;

const EN_STOP = new Set([
  'the','and','for','that','this','with','you','was','were','are','have','has','had','what','when','where','which','who','whom','whose','why','how',
  'can','could','would','should','will','did','does','about','from','into','onto','upon','over','under','again','further','then','once','here','there',
  'all','any','both','each','few','more','most','other','some','such','only','own','same','so','than','too','very','just','don','now','your','our',
  'their','his','her','its','my','me','we','us','they','them','she','him','remind','remember','previous','conversation','chat','discussed','mentioned',
  'told','said','earlier','before','ago','last','time','looking','back','thinking','wondering','going','through','wanted','follow','confirm','many','much',
  'recommend','recommended','suggested','provided','talked','asked'
]);

const ZH_STOP = new Set([
  '我们','之前','上次','记得','提醒','一下','什么','哪些','哪个','哪家','哪一','多少','几次','时候','关于','对话','聊天','讨论','提到','告诉','推荐','建议',
  '请问','能否','能不能','可以','怎么','如何','为什么','因为','所以','如果','但是','不过','或者','以及','还是','已经','正在','打算','回顾','浏览','查看',
  '跟进','确认','回想','翻看','想问','想知道','叫什么','名字','是什么','是哪','里的','中的','的','了','吗','呢','吧','啊','在','是','有','我','你','他','她','它'
]);

const ORD_MAP = {
  'first': '1', '1st': '1', '第一': '1', '第1': '1',
  'second': '2', '2nd': '2', '第二': '2', '第2': '2',
  'third': '3', '3rd': '3', '第三': '3', '第3': '3',
  'fourth': '4', '4th': '4', '第四': '4', '第4': '4',
  'fifth': '5', '5th': '5', '第五': '5', '第5': '5',
  'sixth': '6', '6th': '6', '第六': '6', '第6': '6',
  'seventh': '7', '7th': '7', '第七': '7', '第7': '7',
  'eighth': '8', '8th': '8', '第八': '8', '第8': '8',
  'ninth': '9', '9th': '9', '第九': '9', '第9': '9',
  'tenth': '10', '10th': '10', '第十': '10', '第10': '10'
};

function stemEn(w) {
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
}

export function extractQueryFeatures(query) {
  const q = String(query || '');
  const lower = q.toLowerCase();
  const enWords = (lower.match(/[a-z0-9@._+-]{2,}/g) || [])
    .filter(w => !EN_STOP.has(w) && (w.length >= 3 || /\d/.test(w)))
    .map(stemEn);
  const zhBigrams = [];
  const cjkRuns = q.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!ZH_STOP.has(bg)) zhBigrams.push(bg);
    }
  }
  const targetOrdinals = new Set();
  for (const [k, v] of Object.entries(ORD_MAP)) {
    if (lower.includes(k)) targetOrdinals.add(v);
  }
  const numMatch = lower.match(/(?:第\s*(\d+)|(\d+)(?:st|nd|rd|th))/g) || [];
  for (const m of numMatch) {
    const d = m.replace(/\D+/g, '');
    if (d) targetOrdinals.add(d);
  }
  const recallsAssistant = /(?:you\s+(?:mentioned|recommended|suggested|provided|said|told|gave|listed|made|wrote|outlined)|in\s+the\s+list\s+you|what\s+was\s+the\s+move\s+you|(?:can|could)\s+you\s+remind\s+me|if\s+you\s+remembered\s+what\s+we\s+finally\s+decided|你(?:之前|上次)?(?:提到|推荐|建议|提供|说|告诉|列出|给出|概述|走的那步)|你能(?:否|不能)?提醒我|你还记不记得我们最终决定)/.test(lower);
  return { enSet: new Set(enWords), zhBigrams, targetOrdinals, recallsAssistant };
}

export function splitUnits(text) {
  const pre = String(text || '').replace(/(?<=\S)\s+(?=\d+[.)、]\s*[A-Z\u4e00-\u9fa5"“])/g, '\n');
  const lines = pre.split(/\n+/).map(l => l.trim()).filter(Boolean);
  const units = [];
  for (const line of lines) {
    const isListOrTable = /^(?:\d+[.)、]|[-*•]|\|)/.test(line);
    if (isListOrTable || line.length <= 150) {
      units.push(line);
    } else {
      const sents = line.split(/(?<=[。！？；])|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
      for (const s of sents) units.push(s);
    }
  }
  return units;
}

export function scoreUnit(u, qFeat, prevUnit) {
  let score = 0;
  const lower = u.toLowerCase();
  let qHits = 0;
  for (const w of qFeat.enSet) {
    if (lower.includes(w)) {
      qHits++;
      score += w.length >= 6 ? 8.0 : 4.0;
    }
  }
  for (const bg of qFeat.zhBigrams) {
    if (u.includes(bg)) {
      qHits++;
      score += 5.0;
    }
  }
  const ordMatch = u.match(/^(\d+)[.)、]/);
  if (ordMatch && qFeat.targetOrdinals.has(ordMatch[1])) {
    score += 25.0;
  }
  if (prevUnit && prevUnit.length <= 40 && /[:：]$/.test(prevUnit)) {
    let prevHits = 0;
    const prevLower = prevUnit.toLowerCase();
    for (const w of qFeat.enSet) if (prevLower.includes(w)) prevHits++;
    for (const bg of qFeat.zhBigrams) if (prevUnit.includes(bg)) prevHits++;
    if (prevHits > 0) score += prevHits * 10.0;
  }
  if (/(?:\$\d|\d+:\d+|\d+%)/.test(u)) score += 2.0;
  if (/^(?:\d+[.)、]|[-*•]|\|)/.test(u)) score += 0.8;
  if (/@[a-z0-9_]+|["“”'‘’][^"“”'‘’]{2,30}["“”'‘’]/.test(u)) score += 0.8;
  return { score, qHits };
}

export function foldPartSalient(part, qFeat, { headLen = 150, cap = 180 } = {}) {
  const cleanFull = sq(part);
  if (cleanFull.length <= cap) return cleanFull;
  const headPrefix = cutSafe(cleanFull, headLen);
  const units = splitUnits(part);
  const picked = new Set();
  let used = headPrefix.length + 1;

  const cand = [];
  for (let i = 0; i < units.length; i++) {
    const uNorm = sq(units[i]);
    if (headPrefix.includes(uNorm)) continue;
    const { score, qHits } = scoreUnit(units[i], qFeat, i > 0 ? units[i - 1] : '');
    cand.push({ i, score, qHits, len: uNorm.length, text: uNorm });
  }
  cand.sort((a, b) => b.score - a.score || a.i - b.i);

  for (const c of cand) {
    if (c.score <= 0) break;
    if (used + 1 + c.len <= cap) {
      picked.add(c.i);
      used += 1 + c.len;
      if ((c.qHits >= 2 || (units[c.i].length <= 40 && /[:：]$/.test(units[c.i]))) && c.i + 1 < units.length && !picked.has(c.i + 1)) {
        const nextNorm = sq(units[c.i + 1]);
        if (!headPrefix.includes(nextNorm) && used + 1 + nextNorm.length <= cap) {
          picked.add(c.i + 1);
          used += 1 + nextNorm.length;
        }
      }
    }
  }

  if (!picked.size) return headPrefix + '…';
  const tail = [...picked].sort((a, b) => a - b).map(idx => sq(units[idx])).join(' ');
  const res = headPrefix + '… ' + tail;
  return res.length > cap ? cutSafe(res, cap - 1) + '…' : res;
}

// Default parameters frozen from F_intent_salient_K6: headLen=150, r0AsstCap=280, asstCap=180, r0ChunkCap=600, chunkCap=500
export function foldBody(body, query = '', rank = 0, opts = {}) {
  const raw = String(body ?? '');
  const isTurnBased = IS_TURN.test(raw);
  if (!isTurnBased && raw.length <= 600 && !opts.foldShortNonDialog) {
    return raw;
  }
  const qFeat = extractQueryFeatures(query);
  if (opts.protectWhenRecallsAsst && qFeat.recallsAssistant && rank <= 1) return raw;

  const headLen = opts.headLen ?? 150;
  const asstCap = rank === 0 ? (opts.r0AsstCap ?? 280) : (opts.asstCap ?? 180);
  const chunkCap = rank === 0 ? (opts.r0ChunkCap ?? 600) : (opts.chunkCap ?? 500);

  if (!isTurnBased) {
    return foldPartSalient(raw, qFeat, { headLen, cap: chunkCap });
  }

  const parts = raw.split(TURN_SPLIT).filter(p => p.trim());
  const outParts = [];
  for (const p of parts) {
    if (IS_USER.test(p)) {
      outParts.push(sq(p));
    } else {
      outParts.push(foldPartSalient(p, qFeat, { headLen, cap: asstCap }));
    }
  }
  while (outParts.join(' ').length > chunkCap) {
    let maxIdx = -1, maxLen = 150;
    for (let i = 0; i < outParts.length; i++) {
      if (!IS_USER.test(parts[i]) && outParts[i].length > maxLen) {
        maxLen = outParts[i].length;
        maxIdx = i;
      }
    }
    if (maxIdx === -1) break;
    const excess = outParts.join(' ').length - chunkCap;
    const target = Math.max(150, outParts[maxIdx].length - excess - 2);
    const nextStr = cutSafe(outParts[maxIdx], target) + '…';
    if (nextStr.length >= outParts[maxIdx].length) break;
    outParts[maxIdx] = nextStr;
  }
  const joined = outParts.join(' ');
  return joined.length > chunkCap ? cutSafe(joined, chunkCap - 1) + '…' : joined;
}


export function selectFold(hits, query, callerLimit = 5) {
  const q = String(query || '');
  const personal = personalFact(q);
  const picked = (hits || []).slice(0, personal ? Math.max(Number(callerLimit) || 0, 6) : Number(callerLimit || 5));
  if (!personal) return { results: picked, folded: false };
  const folded = picked.map((h, idx) => {
    if (!Object.prototype.hasOwnProperty.call(h, 'content')) return h;
    // Product gate: M folds only dialog-turn records; non-dialog material remains 0453.
    if (!IS_TURN.test(String(h.content ?? ''))) return h;
    const content = foldBody(h.content, q, idx, { headLen: 150, r0AsstCap: 280, asstCap: 180, r0ChunkCap: 600, chunkCap: 500 });
    return content === h.content ? h : { ...h, content };
  });
  const changed = folded.some((h, i) => h !== picked[i]);
  const results = changed ? folded : (hits || []).slice(0, Number(callerLimit || 5));
  return { results, folded: changed };
}
