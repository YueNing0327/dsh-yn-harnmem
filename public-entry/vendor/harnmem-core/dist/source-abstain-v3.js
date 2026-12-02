// R2/R3 v3 post-read deterministic adjudicator (source-abstain-v3).
//
// Frozen inputs, public development rules only:
// - Type I (library truly silent) = hajimi Tier-1, registered in
//   reports/拒答方案-意见-hajimi-20261129.md:65-73:
//   specific anchor df <= max(2, floor(0.08N)); rare anchor df <= max(1, floor(0.04N));
//   Tier1_Abstain <=> bundleHits === 0 || (rareHits === 0 && bundleHits <= 1 && bundleCov < 0.25).
// - Gap warning = fish library-relative rule, registered in
//   reports/拒答方案-三方汇总-20261129.md:73 and implemented in
//   regress-real/abstain-fish/patch/core/dist/source-notes.js:66-77,135:
//   gap = rank-1 covered query words - p95 covered query words over the rest of the
//   visible library; warn only when gap <= 1 AND rank-1 coverage < 0.60.
// - v3 narrows fish's top window from inspect=3 to rank-1 only (user freeze: top1, not top3).
//
// Purity: no clock, no randomness, no IO, no cross-request cache. Same input -> same output.
// No question ids, gold ids, answers, labels, per-question lists, entity lists, slot tables.
// It never widens or lowers a global threshold; it only classifies material that already exists.

export const ABSTAIN_V3_SCHEMA = 'source-abstain-v3/1';

export const ABSTAIN_V3_POLICY = Object.freeze({
  // Type I anchors (hajimi Tier-1, frozen 2026-11-29).
  specificShare: 0.08,
  rareShare: 0.04,
  specificFloor: 2,
  rareFloor: 1,
  tier1Hits: 1,
  tier1Coverage: 0.25,
  // Library-relative gap warning (fish, frozen 2026-11-29), rank-1 only.
  gapK: 1,
  gapCoverage: 0.6,
  gapQuantile: 0.95,
  // vanilla: no rule; fix-only: defect fixes only, adjudicator stays silent;
  // typeI: strict refusal; typeI-gap: strict refusal + gap warning.
  variants: Object.freeze(['vanilla', 'fix-only', 'typeI', 'typeI-gap']),
  messages: Object.freeze({
    strict_abstain: '当前可查记录里未找到依据',
    unverifiable: '目前无法核实',
    low_confidence: '材料只部分支持所问，请只答已知部分并点名缺项',
    gap_reminder: '材料可能不含答案',
  }),
});

const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
// Generic modern-Chinese grammar/question characters. They are boundaries, never anchors.
// Keeps 年 月 日 生 记 点 分 家 人 on purpose so 生日 / 记账 are not split.
const ZH_BOUNDARY = new Set('我你他她它的是了在过有吗呢么怎哪什些多少请为把给与和及到来去从做能该要将会这那还又再也就都更最很太真只才刚已曾正先'.split(''));
// Conversational frame bigrams that carry no answerable content.
const ZH_FRAME_BIGRAM = new Set(['之前', '以前', '上次', '当时', '分别', '一共']);
const LATIN_STOP = new Set('a an and are as at be by can could do does did for from had has have how i if in into is it its may might more most no not of on or other our should so some such than that the their them then there these they this those to too was we were what when where which who why will with would you your'.split(' '));
const LATIN_FRAME = new Set('previous conversation remind mention first last many much'.split(' '));

const norm = s => String(s === undefined || s === null ? '' : s).normalize('NFKC').toLowerCase();

// Phrase-bounded Han bigrams: split runs at grammar characters, keep bigrams inside the
// remaining spans only, so 给周岑送 yields 周岑 and never 给周 / 岑送.
export function hanAnchors(text) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length >= 2) {
      const s = run.join('');
      for (let i = 0; i + 1 < s.length; i++) {
        const b = s.slice(i, i + 2);
        if (!ZH_FRAME_BIGRAM.has(b)) out.push(b);
      }
    }
    run = [];
  };
  for (const ch of text) {
    if (HAN.test(ch) && !ZH_BOUNDARY.has(ch)) run.push(ch);
    else flush();
  }
  flush();
  return out;
}

export function latinAnchors(text) {
  const out = [];
  for (const w of text.match(/[a-z0-9]+/g) || []) {
    if (w.length < 2 || LATIN_STOP.has(w) || LATIN_FRAME.has(w)) continue;
    out.push(w);
  }
  return out;
}

// Sorted unique anchors: deterministic order, and the coverage denominator is |anchors|.
export function queryAnchors(query) {
  const text = norm(query);
  return [...new Set([...hanAnchors(text), ...latinAnchors(text)])].sort();
}

export function specificThreshold(n) {
  return Math.max(ABSTAIN_V3_POLICY.specificFloor, Math.floor(ABSTAIN_V3_POLICY.specificShare * n));
}

export function rareThreshold(n) {
  return Math.max(ABSTAIN_V3_POLICY.rareFloor, Math.floor(ABSTAIN_V3_POLICY.rareShare * n));
}

function noteText(row) {
  return norm((row.title === undefined ? '' : row.title) + '\n' + (row.description === undefined ? '' : row.description) + '\n' + (row.content === undefined ? '' : row.content));
}

// Every visible note of this request, never a cached view from another request.
function corpusTexts(corpus) {
  const texts = [];
  const ids = [];
  let hidden = 0;
  for (const row of Array.isArray(corpus) ? corpus : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.visible === false || row.sensitive === true) { hidden++; continue; }
    const text = noteText(row);
    if (!text.trim()) { hidden++; continue; }
    texts.push(text);
    ids.push(row.id === undefined ? null : row.id);
  }
  return { texts, ids, hidden };
}

function coveredCount(anchors, text) {
  let k = 0;
  for (const a of anchors) if (text.includes(a)) k++;
  return k;
}

// fish:coverage-verdict narrowed to rank-1. Percentile position is identical to
// abstain-fish/patch/core/dist/source-notes.js:73 (ascending rest, index floor(q*len)).
export function gapOf(anchors, texts, ids, ranking) {
  if (!anchors.length || !texts.length) return null;
  const rank1 = Array.isArray(ranking) && ranking.length ? ranking[0] : null;
  let topIndex = rank1 === null ? 0 : ids.indexOf(rank1);
  if (topIndex < 0) topIndex = 0;
  const top1 = coveredCount(anchors, texts[topIndex]);
  const rest = [];
  for (let i = 0; i < texts.length; i++) {
    if (i === topIndex) continue;
    rest.push(coveredCount(anchors, texts[i]));
  }
  rest.sort((a, b) => a - b);
  const q95 = rest.length ? rest[Math.min(rest.length - 1, Math.floor(ABSTAIN_V3_POLICY.gapQuantile * rest.length))] : 0;
  const score = top1 - q95;
  const coverage = top1 / anchors.length;
  const warning = score <= ABSTAIN_V3_POLICY.gapK && coverage < ABSTAIN_V3_POLICY.gapCoverage;
  return { signal: warning ? 'warning' : 'none', score, top1, p95: q95, coverage, deficit: q95 - top1 };
}

// ---- gap (Type II) ---------------------------------------------------------------
// Library-relative gap warning, deliberately independent of the Type I full-read witness:
// it is computable while the material is still note-only or a source return is still
// pending, and it never produces, upgrades or widens a strict refusal on its own.
//
// Fixed signature for external callers:
//   gapStats({ query, corpus, ranking, scope }) -> GapStats
// scope defaults to 'notes' (every visible note of this request). Warning wording is the
// single line GAP_REMINDER; when warning === false the reminder is '' so the material text
// stays byte-identical to the no-reminder baseline.
export const GAP_REMINDER = ABSTAIN_V3_POLICY.messages.gap_reminder;

export function gapStats(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const scope = typeof raw.scope === 'string' && raw.scope ? raw.scope : 'notes';
  const anchors = queryAnchors(raw.query);
  const library = corpusTexts(raw.corpus);
  const base = {
    schema: ABSTAIN_V3_SCHEMA,
    scope,
    notes: library.texts.length,
    hidden: library.hidden,
    anchors: anchors.length,
    top1: null,
    p95: null,
    score: null,
    coverage: null,
    deficit: null,
  };
  if (!library.texts.length) return { ...base, status: 'no_index', warning: false, signal: 'none', reminder: '' };
  if (!anchors.length) return { ...base, status: 'no_anchors', warning: false, signal: 'none', reminder: '' };
  const stats = gapOf(anchors, library.texts, library.ids, Array.isArray(raw.ranking) ? raw.ranking : []);
  const warning = !!stats && stats.signal === 'warning';
  return {
    ...base,
    ...(stats || {}),
    status: 'ok',
    warning,
    signal: warning ? 'warning' : 'none',
    reminder: warning ? GAP_REMINDER : '',
  };
}

// '' unless the stats say warning, so callers can prepend this line unconditionally and
// still compare byte-for-byte against the no-reminder baseline.
export function gapReminderText(stats) {
  return stats && typeof stats === 'object' && stats.warning === true ? GAP_REMINDER : '';
}

const DIAGNOSTIC_ORDER = ['permission', 'noIndex', 'budget', 'trunc', 'stale', 'unverified'];
const DIAGNOSTIC_REASON = Object.freeze({
  permission: 'unavailable',
  noIndex: 'unavailable',
  budget: 'resource_limit',
  trunc: 'missing_evidence',
  stale: 'stale',
  unverified: 'missing_evidence',
});
const DIAGNOSTIC_LABEL = Object.freeze({
  permission: 'perm', noIndex: 'no_index', budget: 'budget', trunc: 'trunc', stale: 'stale', unverified: 'unverified',
});

function materialsOf(materials) {
  const bag = materials && typeof materials === 'object' ? materials : {};
  const items = Array.isArray(bag.items) ? bag.items.filter(x => x && typeof x === 'object') : [];
  const kind = bag.kind === 'notes' || bag.kind === 'snippets' || bag.kind === 'full' ? bag.kind : 'notes';
  return { kind, items };
}

// A full read means: real original text, untruncated and not redacted, and every authorised
// target of this request actually read. Notes and snippets never satisfy it.
function readWitnessOf(diagnostics) {
  const raw = diagnostics && typeof diagnostics === 'object' ? diagnostics.readWitness : null;
  const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const targets = raw ? num(raw.targets) : 0;
  const read = raw ? num(raw.read) : 0;
  const complete = raw ? num(raw.complete) : 0;
  return { targets, read, complete, present: !!raw, full: targets > 0 && read === targets && complete === read };
}

function adjudicate(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const options = raw.options && typeof raw.options === 'object' ? raw.options : {};
  const variant = ABSTAIN_V3_POLICY.variants.includes(options.variant) ? options.variant : 'vanilla';
  const diagnostics = raw.diagnostics && typeof raw.diagnostics === 'object' ? raw.diagnostics : {};
  const anchors = queryAnchors(raw.query);
  const library = corpusTexts(raw.corpus);
  const materials = materialsOf(raw.materials);
  const witness = readWitnessOf(diagnostics);
  const N = library.texts.length;

  const failed = DIAGNOSTIC_ORDER.filter(key => diagnostics[key] === true);
  const base = {
    schema: ABSTAIN_V3_SCHEMA,
    variant,
    evidence: { class: 'ok', anchors: anchors.length },
    typeI: { triggered: false, rule: null, provable: false, gate: { full: false, read: false, representative: N > 0 && library.hidden === 0 } },
    typeII: { requested: variant === 'typeI' || variant === 'typeI-gap', applied: false },
    gap: null,
    reminder: null,
    message: null,
  };

  // 1. Unverifiable first: no permission, no index, budget spent, truncated, stale or
  // unverified material can never become a strict refusal, and never counts as abstain.
  if (failed.length) {
    const reason = 'unverifiable:' + failed.map(k => DIAGNOSTIC_LABEL[k]).join('+');
    return {
      ...base,
      status: 'unverifiable',
      abstained: false,
      lowConfidence: false,
      verdict: 'unverifiable',
      evidenceDecision: 'unverifiable',
      keep: materials.items.map(x => x.id).filter(x => x !== undefined && x !== null),
      reason,
      message: ABSTAIN_V3_POLICY.messages.unverifiable,
      next: { action: 'stop', parameters: {}, reason: DIAGNOSTIC_REASON[failed[0]] },
      diagnostics: { failed, readWitness: witness },
    };
  }

  // 2. No readable library: absence over the library cannot be proven.
  if (!N) {
    return {
      ...base,
      status: 'unverifiable',
      abstained: false,
      lowConfidence: false,
      verdict: 'unverifiable',
      evidenceDecision: 'unverifiable',
      keep: materials.items.map(x => x.id).filter(x => x !== undefined && x !== null),
      reason: 'unverifiable:no_index',
      message: ABSTAIN_V3_POLICY.messages.unverifiable,
      next: { action: 'stop', parameters: {}, reason: 'unavailable' },
      diagnostics: { failed: ['no_index'], readWitness: witness },
    };
  }

  // 3. A query with no content words cannot be adjudicated either way.
  if (!anchors.length) {
    return {
      ...base,
      status: 'ok',
      abstained: false,
      lowConfidence: false,
      verdict: 'ok',
      evidenceDecision: 'ok',
      keep: materials.items.map(x => x.id).filter(x => x !== undefined && x !== null),
      reason: 'no_anchors',
      next: { action: 'stop', parameters: {}, reason: 'authorized_evidence' },
      diagnostics: { failed: [], readWitness: witness },
    };
  }

  // 4. Ablation baselines: vanilla has no rule at all; fix-only only carries the two
  // retrieval/fixture defect fixes, so the adjudicator stays silent.
  if (variant === 'vanilla' || variant === 'fix-only') {
    return {
      ...base,
      status: 'ok',
      abstained: false,
      lowConfidence: false,
      verdict: 'ok',
      evidenceDecision: 'ok',
      keep: materials.items.map(x => x.id).filter(x => x !== undefined && x !== null),
      reason: variant === 'vanilla' ? 'vanilla' : 'fix_only',
      next: { action: 'stop', parameters: {}, reason: 'authorized_evidence' },
      diagnostics: { failed: [], readWitness: witness },
    };
  }

  // 5. Tier-1 anchors over the bundle = shown notes + actually-read originals.
  const specThr = specificThreshold(N);
  const rareThr = rareThreshold(N);
  const df = new Map();
  for (const text of library.texts) for (const a of anchors) if (text.includes(a)) df.set(a, (df.get(a) || 0) + 1);
  const bundleText = materials.items.map(x => norm(x.text)).join('\n');
  const bundleHits = coveredCount(anchors, bundleText);
  const bundleCov = anchors.length ? bundleHits / anchors.length : 0;
  let rareHits = 0;
  const missingSpec = [];
  for (const a of anchors) {
    const seen = bundleText.includes(a);
    const freq = df.get(a) || 0;
    if (seen && freq <= rareThr) rareHits++;
    if (!seen && freq <= specThr) missingSpec.push(a);
  }
  const tier1HitsZero = bundleHits === 0;
  const tier1Low = rareHits === 0 && bundleHits <= ABSTAIN_V3_POLICY.tier1Hits && bundleCov < ABSTAIN_V3_POLICY.tier1Coverage;
  const zeroDf = anchors.length - df.size;

  // Provable silence needs the whole authorised scope actually read: kind=full, every
  // item complete with sourceStatus ok, witness targets=read=complete>0, representative library.
  const itemsFull = materials.items.length > 0 && materials.items.every(x => x.complete === true && (x.sourceStatus === undefined || x.sourceStatus === 'ok'));
  const full = materials.kind === 'full' && itemsFull;
  const representative = N > 0 && library.hidden === 0;
  const provable = full && witness.full && representative;
  // Extend A only inside an already proven read; never downgrade partial evidence on this basis.
  const majorityAbsent = provable && diagnostics.allFieldsShown === true && zeroDf >= 2 &&
    zeroDf * 3 >= anchors.length * 2 && bundleHits * 2 < anchors.length;
  const tier1Triggered = tier1HitsZero || tier1Low || majorityAbsent;
  const rule = tier1HitsZero ? 'tier1:bundleHits=0' : tier1Low ? 'tier1:rare0&hits<=1&cov<0.25' : majorityAbsent ? 'tier1:majority_absent' : null;
  const blocked = !full ? 'not_full_material' : !witness.full ? 'not_read' : !representative ? 'library_not_representative' : null;

  // Same helper external callers use, so report.gap and gapStats() cannot drift.
  const gap = variant === 'typeI-gap' ? gapStats({ query: raw.query, corpus: raw.corpus, ranking: raw.ranking }) : null;

  const evidence = { class: 'ok', anchors: anchors.length, covered: bundleHits, coverage: bundleCov, rareHits, specHits: anchors.length - missingSpec.length, missingSpec, thresholds: { specific: specThr, rare: rareThr, notes: N } };

  if (tier1Triggered && provable) {
    return {
      ...base,
      evidence: { ...evidence, class: 'strict_abstain' },
      typeI: { triggered: true, rule, provable: true, gate: { full, read: witness.full, representative } },
      status: 'abstain',
      abstained: true,
      lowConfidence: false,
      verdict: 'strict_abstain',
      evidenceDecision: 'strict_abstain',
      keep: [],
      reason: rule,
      message: ABSTAIN_V3_POLICY.messages.strict_abstain,
      next: { action: 'stop', parameters: {}, reason: 'strict_abstain' },
      diagnostics: { failed: [], readWitness: witness },
    };
  }

  // A rule that fires without a provable full read is only a confidence downgrade:
  // snippets / truncated spans / unread targets never become a strict refusal.
  const downgrade = tier1Triggered && !provable ? 'not_provable:' + blocked : null;
  const gapWarning = !!gap && gap.warning === true;
  const low = !!downgrade || gapWarning;
  const reason = downgrade || (gapWarning ? 'gap_warning' : 'authorized_evidence');
  return {
    ...base,
    evidence: { ...evidence, class: low ? 'low_confidence' : 'ok' },
    typeI: { triggered: tier1Triggered, rule, provable, gate: { full, read: witness.full, representative } },
    gap,
    reminder: gapWarning ? ABSTAIN_V3_POLICY.messages.gap_reminder : null,
    status: 'ok',
    abstained: false,
    lowConfidence: low,
    verdict: low ? 'low_confidence' : 'ok',
    evidenceDecision: low ? 'low_confidence' : 'ok',
    keep: materials.items.map(x => x.id).filter(x => x !== undefined && x !== null),
    reason,
    message: low ? ABSTAIN_V3_POLICY.messages.low_confidence : null,
    next: { action: 'stop', parameters: {}, reason: low ? 'note_only' : 'authorized_evidence' },
    diagnostics: { failed: [], readWitness: witness },
  };
}

// Single entry point. Pure: same input -> same output, no IO, no clock, no randomness.
export function classifyV3(input) {
  return adjudicate(input);
}

// What the answerer is allowed to see: class, fixed wording, and the gap reminder.
// Never the corpus, the full report or any id/count.
export function adjudicationForBridge(report) {
  const r = report && typeof report === 'object' ? report : {};
  return {
    class: r.verdict || 'unverifiable',
    message: r.message || null,
    reminder: r.reminder || null,
    abstained: r.abstained === true,
    lowConfidence: r.lowConfidence === true,
  };
}
