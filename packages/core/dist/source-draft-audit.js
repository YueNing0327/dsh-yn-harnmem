// R3 dream-staging source audit. Pure and synchronous: no filesystem, clock, network
// or SQLite. Coordinates are resolved against an event snapshot supplied by the
// caller. A located coordinate is NOT semantic support: support and the verbatim
// title/body signature come only from host review records in this input.
import {createHash} from 'node:crypto';
import {openSourceSidecar} from './source-sidecar.js';

export const DRAFT_SCHEMA = 'harnmem.draft/1';
export const AUDIT_SCHEMA = 'harnmem.draft-audit/1';
export const FINGERPRINT_ALGO = 'sha256-nfkc-utf8';

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const finite = x => typeof x === 'number' && Number.isFinite(x);
const safeSeq = x => Number.isSafeInteger(x) && x >= 0;
const collapse = s => String(s).replace(/[\s\u3000]+/g, ' ').trim();
const norm = s => collapse(String(s).normalize('NFKC'));
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');

// Same algorithm as source-archive.js: sha256 over NFKC text (not whitespace-collapsed).
export const fingerprintOf = text => typeof text === 'string' && text.length > 0 ? sha(text.normalize('NFKC')) : null;
export const hashClaimText = text => sha(norm(text));
export const hashTitle = title => sha(String(title));
export const hashBody = body => sha(String(body));
export function hashRefs(refs) {
  return sha([...refs].map(r => r.session + '|' + r.seq + '|' + (r.fingerprint ?? '')).sort().join('\n'));
}
// A replacement vote must name the exact old declaration it removes: id + text + refs.
export function hashReplaces(oldClaims) {
  return sha([...oldClaims].map(o => [o.id, hashClaimText(o.text), hashRefs(o.refs)].join('|')).sort().join('\n'));
}
// A revise vote is not "this paragraph is fine": it asserts that the NEW coordinates
// support THIS specific change. The context below is what the signer is naming.
export const APPROVAL_SCOPE = 'new-coordinates-support-this-specific-change';
function conditionsOf(claim) {
  const raw = claim?.conditions;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
  return [...new Set(list.filter(nonempty).map(norm))].sort();
}
function semanticContextOf(claim, claimMeta) {
  return {subject: subjectOf(claim?.subject), conditions: conditionsOf(claim),
    validFrom: finite(claim?.validFrom) ? claim.validFrom : null,
    scope: nonempty(claimMeta?.scope) ? norm(claimMeta.scope) : null};
}
export function hashSemanticChange(s) {
  if (!isObj(s)) throw Error('invalid semantic context');
  const conditions = Array.isArray(s.conditions) ? [...new Set(s.conditions.filter(nonempty).map(norm))].sort() : [];
  return sha(JSON.stringify([subjectOf(s.subject), conditions, finite(s.validFrom) ? s.validFrom : null, nonempty(s.scope) ? norm(s.scope) : null]));
}
// A claim must be one atomic declaration: ordinary multi-sentence prose shares one
// support vote and therefore cannot prove each sentence. Lexical only, fail closed.
function substantiveSegments(text) {
  return String(text).split(/[。！？!?；;\n]+|(?<=[.!?])\s+/)
    .map(s => s.trim()).filter(s => tokenize(s).size >= 2).length;
}
const refKey = r => JSON.stringify([r.session, r.seq]);

const NEG = /(?:不|没|未|无|别|取消|停止|停用|删除|撤销|作废|不再|禁止|不要)/g;
function polarity(text) {
  NEG.lastIndex = 0;
  const n = (String(text).match(NEG) || []).length;
  return n % 2 === 0 ? 1 : -1;
}
export function tokenize(s) {
  const out = new Set();
  const low = norm(s).toLowerCase();
  for (const w of low.match(/[a-z0-9_@.\-]{2,}/g) ?? []) out.add(w);
  for (const run of low.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) { out.add(run); continue; }
    for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}
function overlap(a, b) {
  const A = tokenize(a), B = tokenize(b);
  if (!A.size || !B.size) return norm(a) === norm(b) ? 1 : 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.min(A.size, B.size);
}
const subjectOf = s => nonempty(s) ? norm(s).toLowerCase() : null;
// Same-fact test used before any replacement is allowed. Different topics never replace.
export function sameFact(a, b) {
  if (!isObj(a) || !isObj(b)) return false;
  const sa = subjectOf(a.subject), sb = subjectOf(b.subject);
  // A replacement needs BOTH sides to name the same stable subject; legacy claims
  // without a recorded subject must be grouped by a human first (never auto-replaced).
  if (!sa || !sb || sa !== sb) return false;
  const left = String(a.text ?? ''), right = String(b.text ?? '');
  if (overlap(left, right) === 0) return false;
  const A = tokenize(left), B = tokenize(right);
  const shared = [...A].filter(t => B.has(t)).length;
  const containment = shared / Math.min(A.size, B.size);
  const substring = norm(left).includes(norm(right)) || norm(right).includes(norm(left));
  return containment >= 0.34 || (shared >= 2 && substring);
}
// Only the immutable old record may define old claims. Caller-supplied oldClaims
// are ignored: a draft must not be able to author the history it is compared to.
const recordRefs = note => (Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [])
  .filter(r => isObj(r) && nonempty(r.session) && safeSeq(r.seq))
  .map(r => ({session: r.session, seq: r.seq, ...(nonempty(r.fingerprint) ? {fingerprint: r.fingerprint} : {})}));

// A note's own archived claims are trusted only when the immutable record marks them
// as signed for THIS revision, every claim keeps the note prefix, names a subject and
// points only at refs the record already owns. Anything else falls back to a legacy
// punctuation split whose claims have no subject and can never be auto-replaced.
function trustedOldClaims(note, warnings) {
  const declared = Array.isArray(note.oldClaims) ? note.oldClaims : null;
  if (!declared) return null;
  const refuse = why => {
    if (warnings) warnings.push(note.id + ': signed oldClaims ignored (' + why + ')');
    return null;
  };
  // Contract: a claim list is history only when the immutable record signs it for
  // exactly this revision. Missing either field, an older revision or an unsigned
  // record means the claims are unknown and fall back to human grouping.
  if (note.oldClaimsSigned !== true) return refuse('unsigned');
  if (!Number.isSafeInteger(note.oldClaimsRevision) || note.oldClaimsRevision !== note.revision) return refuse('generation');
  const owned = new Set(recordRefs(note).map(refKey));
  const asOf = finite(note.updatedAt) ? note.updatedAt : null;
  const out = [];
  const seenBare = new Set();
  for (const c of declared) {
    if (!isObj(c) || !nonempty(c.id) || !nonempty(c.text) || !nonempty(c.subject)) return refuse('malformed claim');
    // Claim ids are either note-scoped (`<noteId>#<claimId>`) or the bare id the
    // publish path stores; a foreign note prefix is never trusted.
    if (!c.id.startsWith(note.id + '#') && c.id.includes('#')) return refuse('claim id outside record');
    // `p1` and `<noteId>#p1` name the same declaration: a record that lists
    // both is ambiguous, so it is never trusted and never auto-supersedes.
    const bare = c.id.startsWith(note.id + '#') ? c.id.slice(note.id.length + 1) : c.id;
    if (seenBare.has(bare)) return refuse('duplicate claim id');
    seenBare.add(bare);
    const refs = (Array.isArray(c.refs) ? c.refs : []).filter(r => isObj(r) && nonempty(r.session) && safeSeq(r.seq));
    if (refs.length === 0) return refuse('claim without refs');
    if (!refs.every(r => owned.has(refKey(r)))) return refuse('claim ref outside record');
    out.push({id: c.id, text: c.text, subject: c.subject, refs: refs.map(r => ({session: r.session, seq: r.seq, ...(nonempty(r.fingerprint) ? {fingerprint: r.fingerprint} : {})})), asOf: finite(c.asOf) ? c.asOf : asOf});
  }
  if (out.length === 0) return refuse('empty');
  return out;
}
function oldClaimsOf(note, warnings) {
  const trusted = trustedOldClaims(note, warnings);
  if (trusted) return trusted;
  const refs = recordRefs(note);
  const text = typeof note.content === 'string' ? note.content : '';
  const sentences = text.split(/[。！？\n；;]|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
  const asOf = finite(note.updatedAt) ? note.updatedAt : null;
  return sentences.map((s, i) => ({id: note.id + '#o' + (i + 1), text: s, refs: refs.map(r => ({...r})), subject: null, asOf}));
}
export function synthesizeOldClaims(note) {
  if (!isObj(note) || !nonempty(note.id)) throw Error('invalid note record');
  return oldClaimsOf(note, null);
}
const SELF_ATTEST = ['support', 'verified', 'semanticSupport', 'supportConfirmed', 'reviews', 'approved'];

function resolveRefs(claim, ctx) {
  return (Array.isArray(claim.refs) ? claim.refs : []).map(raw => {
    const session = raw?.session, seq = raw?.seq;
    if (!nonempty(session) || !safeSeq(seq)) return {session: String(session ?? ''), seq: typeof seq === 'number' ? seq : null, fingerprint: null, state: 'malformed', authorized: 'unavailable', fresh: false, time: null};
    const row = ctx.events.get(JSON.stringify([session, seq])) ?? null;
    let state, fingerprint = nonempty(raw.fingerprint) ? raw.fingerprint : null;
    let time = null;
    let readable = false;
    if (!row || row.deleted === true) state = 'missing';
    else {
      time = finite(row.time) ? row.time : null;
      const text = typeof row.text === 'string' ? row.text : null;
      const computed = text === null ? null : fingerprintOf(text);
      const declared = nonempty(row.fingerprint) ? row.fingerprint : null;
      if (row.dup === true) state = 'stale';
      else if (text !== null && text.length > 0) {
        if (declared && computed !== declared) state = 'stale';
        else if (fingerprint && computed !== fingerprint) state = 'stale';
        else {state = 'located'; readable = true; fingerprint = computed;}
      } else if (declared && fingerprint && declared !== fingerprint) state = 'stale';
      else state = 'no_text';
    }
    if (state === 'located' && time === null) state = 'undated';
    else if (state === 'located' && ctx.asOf !== null && time > ctx.asOf) state = 'future';
    let authorized = false;
    if (state === 'located' || state === 'no_text') {
      const scope = ctx.scopeOf.get(claim.__noteId) ?? null;
      try {
        const verdict = typeof ctx.authorize === 'function'
          ? ctx.authorize({session, seq, noteId: claim.__noteId, scope, domain: row?.domain ?? null})
          : false;
        authorized = verdict === true || (isObj(verdict) && verdict.ok === true);
      } catch { authorized = false; }
    }
    return {session, seq, fingerprint: readable ? fingerprint : (fingerprint ?? row?.fingerprint ?? null), state, authorized: authorized ? true : 'unavailable', time};
  });
}

// `binding` is null for an additive claim; for a correction it is the hash of the
// exact old declarations being replaced, so a paragraph-level vote cannot cover it.
// Every vote that matches the paragraph/claim hashes is collected. A later supported
// ticket never overrides an earlier opposing one: approval requires no opposing vote.
// For a non-identical revise, only a ticket that names the exact base revision, the
// fresh-coordinate subset and the semantic-change context counts at all.
function matchClaimReview(reviews, noteId, claim, resolved, binding, extra) {
  const wantText = hashClaimText(claim.text), wantRefs = hashRefs(resolved);
  const base = reviews.filter(rv => isObj(rv) && rv.noteId === noteId && finite(rv.checkedAt)
    && rv.claimTextHash === wantText && rv.refsHash === wantRefs
    && (binding === null || rv.replacesHash === binding)
    && ['supported', 'unsupported', 'uncertain'].includes(rv.decision));
  if (base.length === 0) return {state: 'unchecked', review: null, unbound: false, contradictory: false};
  let pool = base;
  if (extra.nonIdentical) {
    pool = base.filter(rv => rv.baseRevision === extra.baseRevision
      && rv.freshRefsHash === extra.freshRefsHash
      && rv.semanticChangeHash === extra.semanticChangeHash);
    if (pool.length === 0) return {state: 'unchecked', review: null, unbound: true, contradictory: false};
  }
  const decisions = new Set(pool.map(rv => rv.decision));
  const contradictory = decisions.size > 1;
  const state = decisions.has('unsupported') ? 'unsupported' : decisions.has('uncertain') ? 'uncertain' : 'supported';
  return {state, review: pool.find(rv => rv.decision === state) ?? null, unbound: false, contradictory};
}
function matchApproval(reviews, noteId, title, body) {
  return reviews.find(rv => isObj(rv) && rv.noteId === noteId && finite(rv.checkedAt)
    && rv.decision === 'approved' && rv.titleHash === hashTitle(title) && rv.bodyHash === hashBody(body)) ?? null;
}
const SUPPORT_STATE = rv => rv === null ? 'unchecked' : rv.decision === 'supported' ? 'supported' : rv.decision === 'unsupported' ? 'unsupported' : 'uncertain';

export function renderDraftBody(claims, retained) {
  const head = claims.map(c => c.text).join('\n');
  if (!Array.isArray(retained) || retained.length === 0) return head;
  const lines = retained.map(r => '- ' + r.text + '（as-of ' + new Date(r.asOf ?? 0).toISOString() + '）');
  return head + '\n\n历史记录（不删除旧结论）：\n' + lines.join('\n');
}

function scaffold(detail) {
  return {
    schema: AUDIT_SCHEMA, ok: false, detail, asOf: null,
    plans: [], publishable: [], blocked: [],
    manifest: {claims: [], omissions: [], buckets: {orphan: [], no_text: [], stale: [], missing: [], future: [], undated: []},
      conflicts: [], supersedeCandidates: [], warnings: [],
      coverage: {exhaustive: false, conflictDetection: 'lexical-negation-v1', humanReviewRequired: true,
        caveat: 'Conflict and omission detection is lexical and advisory: it compares verbatim normalized subjects only, both across notes and inside one note (same-subject non-identical claims are held for manual split; no compatibility witness is accepted). It does not detect semantic equivalence, numeric/logical compatibility or completeness, and absence of a finding is not evidence of absence.'}},
    fixQueue: [], modelView: null,
  };
}

export function auditDraft(input) {
  if (!isObj(input)) throw Error('invalid audit input');
  const detail = input.detail === 'full' || input.detail === undefined ? 'full' : 'model';
  const draft = input.draft;
  if (!isObj(draft) || draft.schema !== DRAFT_SCHEMA || !Array.isArray(draft.notes)) throw Error('invalid draft');
  if (!finite(draft.asOf)) throw Error('invalid draft.asOf');
  if (!nonempty(draft.session) || !nonempty(draft.id)) throw Error('invalid draft identity');
  const now = finite(input.now) ? input.now : draft.asOf;
  const asOf = draft.asOf;
  if (now < asOf) throw Error('invalid audit now');
  // Only a review dated at or before "now" can vouch for anything; future reviews are ignored.
  const reviews = Array.isArray(input.reviews) ? input.reviews.filter(rv => isObj(rv) && finite(rv.checkedAt) && rv.checkedAt <= now) : [];
  const out = scaffold(detail);
  out.asOf = asOf;

  // Reject any attempt by the draft to testify for itself (including nested review lists).
  const attested = [];
  const scanAttested = (obj, where) => {
    if (!isObj(obj)) return;
    for (const k of SELF_ATTEST) if (Object.hasOwn(obj, k)) attested.push(where + '.' + k);
  };
  scanAttested(draft, 'draft');
  draft.notes.forEach((n, i) => {
    scanAttested(n, 'note[' + i + ']');
    (Array.isArray(n?.claims) ? n.claims : []).forEach((c, j) => scanAttested(c, 'note[' + i + '].claim[' + j + ']'));
  });
  if (attested.length) {
    out.blocked.push({noteId: null, code: 'SELF_ATTESTED_SUPPORT', claimId: null, modelReason: 'SELF_ATTESTED_SUPPORT', detail: attested.join(',')});
    if (detail === 'model') return buildModelView(out);
    out.modelView = buildModelView(out);
    return out;
  }
  if (Object.hasOwn(draft, 'oldClaims')) out.manifest.warnings.push('draft.oldClaims ignored: history comes from the immutable record only');

  // Event snapshot: duplicate keys with divergent text are ambiguous and never locate.
  const events = new Map();
  for (const row of Array.isArray(input.sources) ? input.sources : []) {
    if (!isObj(row) || !nonempty(row.session) || !safeSeq(row.seq)) continue;
    const k = JSON.stringify([row.session, row.seq]);
    const prev = events.get(k);
    if (prev) {
      const same = (prev.text ?? null) === (row.text ?? null) && (prev.fingerprint ?? null) === (row.fingerprint ?? null);
      if (!same) events.set(k, {...prev, dup: true});
      continue;
    }
    events.set(k, row);
  }
  const existing = new Map();
  const dupIds = new Set();
  for (const note of Array.isArray(input.existing) ? input.existing : []) {
    if (!isObj(note) || !nonempty(note.id)) continue;
    if (existing.has(note.id)) dupIds.add(note.id);
    else existing.set(note.id, note);
  }
  const ctx = {events, asOf, authorize: input.authorize, scopeOf: new Map()};

  // Intra-batch competition: one draft may not push two different declarations about
  // the same subject (or both create and revise one subject) on the strength of its
  // own review tickets. This compares normalized subjects and verbatim text only.
  const batchBlocked = new Map();
  const batchDecls = [];
  draft.notes.forEach((note, index) => {
    if (!isObj(note) || !['add', 'revise'].includes(note.op)) return;
    const noteId = note.op === 'add' ? 'draft-' + sha([draft.session, draft.id, String(index)].join('|')).slice(0, 16) : note.noteId;
    for (const claim of (Array.isArray(note.claims) ? note.claims : [])) {
      if (!isObj(claim) || !nonempty(claim.id) || !nonempty(claim.text)) continue;
      const subject = subjectOf(claim.subject);
      if (!subject) continue;
      batchDecls.push({noteId, claimId: claim.id, op: note.op, subject, text: norm(claim.text)});
    }
  });
  const bySubject = new Map();
  for (const d of batchDecls) {
    if (!bySubject.has(d.subject)) bySubject.set(d.subject, []);
    bySubject.get(d.subject).push(d);
  }
  for (const [subject, group] of bySubject) {
    // Same-subject claims compete even inside one note: two conflicting values are
    // not "conjunctive facts" just because one draft wrote them together. Identical
    // text is allowed (duplicate wording), and no compatibility witness is accepted
    // in this build; a human must split or re-review such a note.
    const pairs = [];
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i], b = group[j];
      const sameNote = a.noteId === b.noteId;
      const competing = sameNote ? a.text !== b.text : (a.text !== b.text || (a.op === 'add' && b.op === 'revise'));
      if (competing) pairs.push({a, b, code: sameNote ? 'SAME_NOTE_SUBJECT_CONFLICT' : 'BATCH_SUBJECT_CONFLICT', why: sameNote ? 'same_note_same_subject' : 'batch_same_subject'});
    }
    const hit = new Map();
    for (const {a, b, code, why} of pairs) {
      for (const [self, other] of [[a, b], [b, a]]) {
        const key = self.noteId + '|' + self.claimId;
        if (!hit.has(key)) hit.set(key, {noteId: self.noteId, claimId: self.claimId, code, why, labels: new Set()});
        const h = hit.get(key);
        if (code === 'SAME_NOTE_SUBJECT_CONFLICT') { h.code = code; h.why = why; }
        h.labels.add(other.noteId + '#' + other.claimId);
      }
    }
    for (const h of hit.values()) {
      if (!batchBlocked.has(h.noteId + '|' + h.claimId)) batchBlocked.set(h.noteId + '|' + h.claimId, []);
      batchBlocked.get(h.noteId + '|' + h.claimId).push({code: h.code, modelReason: 'CONFLICT_OPEN',
        detail: 'same subject in one batch: ' + [...h.labels].join(', ')});
      out.manifest.conflicts.push({noteId: h.noteId, claimId: h.claimId, oldClaimId: null, subject, why: h.why, kind: 'batch', signedByReview: false});
    }
  }
  const replaceOwner = new Map();

  // Plans are produced even when blocked: the host signs the exact title/body.
  const planFor = (note, index) => {
    const noteId = note.op === 'add' ? 'draft-' + sha([draft.session, draft.id, String(index)].join('|')).slice(0, 16) : note.noteId;
    if (note.op === 'add' && note.noteId !== null && note.noteId !== undefined) {
      // Caller may pass a precomputed canonical id; only accept the stable derivation.
      const canon = 'draft-' + sha([draft.session, draft.id, String(index)].join('|')).slice(0, 16);
      if (note.noteId !== canon) return {error: {code: 'NONCANONICAL_NOTE_ID', modelReason: 'NONCANONICAL_NOTE_ID'}};
    }
    return {noteId};
  };

  draft.notes.forEach((note, index) => {
    const fails = [];
    const block = (code, claimId, extra) => fails.push({noteId: null, code, claimId: claimId ?? null, modelReason: extra?.modelReason ?? code, ...(detail === 'full' && extra?.detail ? {detail: extra.detail} : {})});
    if (!isObj(note) || !['add', 'revise'].includes(note.op)) {
      out.blocked.push({noteId: null, code: 'INVALID_OP', claimId: null, modelReason: 'INVALID_OP'});
      return;
    }
    const identity = planFor(note, index);
    if (identity.error) {
      out.blocked.push({noteId: note.noteId ?? null, ...identity.error, claimId: null});
      return;
    }
    const noteId = identity.noteId;
    const claimsIn = Array.isArray(note.claims) ? note.claims : [];
    const claimMeta = isObj(note.claim) ? note.claim : {};
    const title = nonempty(claimMeta.title) ? claimMeta.title : '';
    const scope = nonempty(claimMeta.scope) ? claimMeta.scope : null;
    ctx.scopeOf.set(noteId, scope);
    if (claimsIn.length === 0) fails.push({noteId, code: 'NO_CLAIMS', claimId: null, modelReason: 'NO_CLAIMS'});
    if (!title) fails.push({noteId, code: 'MISSING_TITLE', claimId: null, modelReason: 'MISSING_TITLE'});

    let oldClaims = [], target = null, replaced = new Set(), retained = [];
    if (note.op === 'revise') {
      if (!nonempty(note.noteId) || !Number.isSafeInteger(note.baseRevision)) {
        out.blocked.push({noteId: note.noteId ?? null, code: 'CAS_MISMATCH', claimId: null, modelReason: 'CAS_MISMATCH'});
        return;
      }
      if (dupIds.has(note.noteId) || !existing.has(note.noteId)) {
        out.blocked.push({noteId, code: dupIds.has(note.noteId) ? 'STALE_RECORD' : 'CAS_MISMATCH', claimId: null, modelReason: 'CAS_MISMATCH'});
        return;
      }
      target = existing.get(note.noteId);
      if (target.revision !== note.baseRevision) {
        out.blocked.push({noteId, code: 'CAS_MISMATCH', claimId: null, modelReason: 'CAS_MISMATCH', ...(detail === 'full' ? {detail: 'expected revision ' + target.revision} : {})});
        return;
      }
      oldClaims = oldClaimsOf(target, out.manifest.warnings);
    }
    // Resolve a declared replacement by the record's own id, the bare claim id or
    // the note-scoped form; canonical ids win over aliases.
    const oldById = new Map();
    for (const c of oldClaims) {
      const bare = c.id.startsWith(noteId + '#') ? c.id.slice(noteId.length + 1) : c.id;
      for (const key of new Set([c.id, bare, noteId + '#' + bare])) if (!oldById.has(key)) oldById.set(key, c);
    }
    const oldRecordRefs = new Set((Array.isArray(target?.evidenceRefs) ? target.evidenceRefs : [])
      .filter(r => isObj(r) && nonempty(r.session) && safeSeq(r.seq)).map(refKey));

    const claimReports = [];
    const claimIds = new Set();
    for (const claim of claimsIn) {
      if (!isObj(claim) || !nonempty(claim.id) || !nonempty(claim.text)) {
        fails.push({noteId, code: 'INVALID_CLAIM', claimId: null, modelReason: 'INVALID_CLAIM'}); continue;
      }
      if (claimIds.has(claim.id)) { fails.push({noteId, code: 'DUPLICATE_CLAIM_ID', claimId: claim.id, modelReason: 'INVALID_CLAIM'}); continue; }
      claimIds.add(claim.id);
      for (const bc of batchBlocked.get(noteId + '|' + claim.id) ?? []) {
        fails.push({noteId: null, code: bc.code, claimId: claim.id, modelReason: bc.modelReason, ...(detail === 'full' ? {detail: bc.detail} : {})});
      }
      // One support vote signs one sentence; a paragraph must be split first.
      const segments = substantiveSegments(claim.text);
      if (segments >= 2) {
        fails.push({noteId, code: 'COMPOUND_CLAIM', claimId: claim.id, modelReason: 'SPLIT_REQUIRED',
          ...(detail === 'full' ? {detail: 'text contains ' + segments + ' independent sentences'} : {})});
      }
      const resolved = resolveRefs({...claim, __noteId: noteId}, ctx);
      const trusted = resolved.filter(r => r.state === 'located' && r.authorized === true);
      const fresh = trusted.filter(r => !oldRecordRefs.has(refKey(r)));
      const replacedIds = Array.isArray(claim.replaces) ? claim.replaces : [];
      const replaceTargets = [];
      const claimKey = noteId + '#' + claim.id;
      const seenTargets = new Set();
      if (replacedIds.length && !subjectOf(claim.subject)) {
        fails.push({noteId, code: 'SUBJECT_REQUIRED', claimId: claim.id, modelReason: 'SUBJECT_REQUIRED'});
      }
      for (const oid of replacedIds) {
        const old = oldById.get(oid);
        if (!old) { fails.push({noteId, code: 'UNKNOWN_OLD_CLAIM', claimId: claim.id, modelReason: 'UNKNOWN_OLD_CLAIM'}); continue; }
        if (!sameFact(claim, old)) {
          const legacy = !old.subject;
          fails.push({noteId, code: legacy ? 'LEGACY_CLAIM_UNGROUPED' : 'CROSS_TOPIC_REPLACE', claimId: claim.id, modelReason: legacy ? 'SUBJECT_UNKNOWN' : 'CROSS_TOPIC_REPLACE'});
          continue;
        }
        // The same old declaration may be replaced only once per batch, and an alias
        // pair inside one claim is not a second replacement.
        if (seenTargets.has(old.id)) continue;
        seenTargets.add(old.id);
        const owner = replaceOwner.get(old.id);
        if (owner && owner !== claimKey) {
          fails.push({noteId, code: 'DUPLICATE_REPLACE', claimId: claim.id, modelReason: 'CONFLICT_OPEN'});
          out.manifest.conflicts.push({noteId, claimId: claim.id, oldClaimId: old.id, subject: subjectOf(claim.subject), why: 'duplicate_replacement', kind: 'batch', signedByReview: false});
          continue;
        }
        replaceOwner.set(old.id, claimKey);
        replaceTargets.push(old);
        replaced.add(old.id);
        if (polarity(claim.text) !== polarity(old.text)) {
          out.manifest.conflicts.push({noteId, claimId: claim.id, oldClaimId: old.id, subject: subjectOf(claim.subject), why: 'replacement_contradiction', kind: 'declared', signedByReview: true});
        }
      }
      const identicalOld = oldClaims.find(o => norm(o.text) === norm(claim.text));
      // Any sentence that is not verbatim old history must carry a coordinate
      // outside the target record's old evidence refs.
      if (note.op === 'revise') {
        if (trusted.length === 0) {
          fails.push({noteId, code: 'NO_TRUSTED_COORDINATE', claimId: claim.id, modelReason: 'NO_TRUSTED_COORDINATE'});
        } else if (!identicalOld && fresh.length === 0) {
          fails.push({noteId, code: 'NO_NEW_COORDINATE', claimId: claim.id, modelReason: 'NO_NEW_COORDINATE'});
        }
        if (!identicalOld) {
          const oldSameSubject = oldClaims.filter(o => !replaced.has(o.id) && polarity(o.text) !== polarity(claim.text) && sameFact(claim, o));
          if (oldSameSubject.length) {
            fails.push({noteId, code: 'UNDECLARED_SUPERSEDE', claimId: claim.id, modelReason: 'CONFLICT_OPEN'});
            for (const o of oldSameSubject) out.manifest.supersedeCandidates.push({noteId, claimId: claim.id, oldClaimId: o.id, why: 'same_subject_opposite_polarity'});
          }
          // Legacy claims carry no subject: flag the possible same-fact flip for a
          // human to group, but never supersede history automatically.
          for (const o of oldClaims) {
            if (o.subject || replaced.has(o.id)) continue;
            if (polarity(o.text) !== polarity(claim.text) && overlap(o.text, claim.text) >= 0.5)
              out.manifest.supersedeCandidates.push({noteId, claimId: claim.id, oldClaimId: o.id, why: 'legacy_subject_unknown'});
          }
        }
      } else if (trusted.length === 0) {
        fails.push({noteId, code: 'NO_TRUSTED_COORDINATE', claimId: claim.id, modelReason: 'NO_TRUSTED_COORDINATE'});
      }
      const binding = replacedIds.length ? hashReplaces(replaceTargets) : null;
      const claimBaseRevision = note.op === 'revise' ? note.baseRevision : null;
      const semanticChange = semanticContextOf(claim, claimMeta);
      const semanticChangeHash = hashSemanticChange(semanticChange);
      const nonIdenticalRevise = note.op === 'revise' && !identicalOld;
      const freshRefsHash = nonIdenticalRevise ? hashRefs(fresh) : null;
      const match = matchClaimReview(reviews, noteId, claim, resolved, binding,
        {nonIdentical: nonIdenticalRevise, baseRevision: claimBaseRevision, freshRefsHash, semanticChangeHash});
      const review = match.review;
      const support = match.state;
      if (binding !== null && support === 'unchecked') fails.push({noteId, code: 'REPLACE_UNREVIEWED', claimId: claim.id, modelReason: 'REPLACE_UNREVIEWED'});
      if (match.unbound) fails.push({noteId, code: 'REVISE_BINDING_REQUIRED', claimId: claim.id, modelReason: 'REVISE_BINDING_REQUIRED',
        ...(detail === 'full' ? {detail: 'non-identical revise vote must bind baseRevision, freshRefsHash and semanticChangeHash'} : {})});
      if (match.contradictory) fails.push({noteId, code: 'CONTRADICTORY_REVIEW', claimId: claim.id, modelReason: 'CONTRADICTORY_REVIEW'});
      if (support === 'unchecked') fails.push({noteId, code: 'NO_HOST_REVIEW', claimId: claim.id, modelReason: 'NO_HOST_REVIEW'});
      if (support === 'unsupported') fails.push({noteId, code: 'SEMANTIC_REJECTED', claimId: claim.id, modelReason: 'SEMANTIC_REJECTED'});
      if (support === 'uncertain') fails.push({noteId, code: 'SEMANTIC_UNCERTAIN', claimId: claim.id, modelReason: 'SEMANTIC_UNCERTAIN'});
      // Cross-note contradictions are advisory only; lexical detection cannot replace human review.
      for (const [otherId, other] of existing) {
        if (otherId === note.noteId) continue;
        for (const old of synthesizeOldClaims(other)) {
          if (polarity(old.text) !== polarity(claim.text) && overlap(old.text, claim.text) >= 0.6)
            out.manifest.conflicts.push({noteId: otherId, claimId: claim.id, oldClaimId: old.id, subject: subjectOf(claim.subject), why: 'subject_conflict', kind: 'cross_note', signedByReview: false});
        }
      }
      claimReports.push({claimId: claim.id, noteId, op: note.op, text: claim.text, refs: resolved, support, replacesHash: binding, review: review ? {reviewer: review.reviewer ?? null, checkedAt: review.checkedAt, decision: review.decision} : null,
        newCoordinate: note.op === 'revise' ? fresh.length > 0 : trusted.length > 0, asOf: finite(claim.validFrom) ? claim.validFrom : asOf, replacedBy: replaceTargets.map(o => o.id),
        baseRevision: claimBaseRevision, freshRefsHash, semanticChangeHash, semanticChange, approvalScope: APPROVAL_SCOPE,
        reviewConflict: match.contradictory, reviewUnbound: match.unbound});
    }

    retained = oldClaims.filter(o => !replaced.has(o.id)).map(o => ({oldClaimId: o.id, text: o.text, subject: o.subject ?? null, asOf: o.asOf, reason: 'not_replaced'}));
    if (note.op === 'revise') {
      const body = renderDraftBody(claimReports, retained);
      const plan = {noteId, op: note.op, baseRevision: note.baseRevision, nextRevision: (target.revision ?? 0) + 1,
        title, body, titleHash: hashTitle(title), bodyHash: hashBody(body),
        frontmatter: {...claimMeta},
        claims: claimReports.map(c => ({claimId: c.claimId, text: c.text, claimTextHash: hashClaimText(c.text), refsHash: hashRefs(c.refs), replacesHash: c.replacesHash, refs: c.refs.map(r => ({session: r.session, seq: r.seq, fingerprint: r.fingerprint})), support: c.support,
          baseRevision: c.baseRevision, freshRefsHash: c.freshRefsHash, semanticChangeHash: c.semanticChangeHash, semanticChange: c.semanticChange, approvalScope: c.approvalScope})),
        retained, supersede: oldClaims.filter(o => replaced.has(o.id)).map(o => ({oldClaimId: o.id, text: o.text, subject: o.subject ?? null, asOf: o.asOf, reason: 'superseded'})),
        oldRecordRefs: [...oldRecordRefs]};
      out.plans.push(plan);
      const approval = matchApproval(reviews, noteId, title, body);
      if (!approval) fails.push({noteId, code: 'NO_HOST_REVIEW', claimId: null, modelReason: 'NO_HOST_REVIEW', detail: detail === 'full' ? 'title/body not signed verbatim' : undefined});
      if (fails.length === 0 && claimReports.every(c => c.support === 'supported')) {
        out.publishable.push({...plan, approval: {reviewer: approval.reviewer ?? null, checkedAt: approval.checkedAt}});
      }
    } else {
      const body = renderDraftBody(claimReports, []);
      const plan = {noteId, op: 'add', baseRevision: null, nextRevision: 1, title, body, titleHash: hashTitle(title), bodyHash: hashBody(body),
        frontmatter: {...claimMeta},
        claims: claimReports.map(c => ({claimId: c.claimId, text: c.text, claimTextHash: hashClaimText(c.text), refsHash: hashRefs(c.refs), replacesHash: c.replacesHash, refs: c.refs.map(r => ({session: r.session, seq: r.seq, fingerprint: r.fingerprint})), support: c.support,
          baseRevision: c.baseRevision, freshRefsHash: c.freshRefsHash, semanticChangeHash: c.semanticChangeHash, semanticChange: c.semanticChange, approvalScope: c.approvalScope})),
        retained: [], supersede: [], oldRecordRefs: []};
      out.plans.push(plan);
      const approval = matchApproval(reviews, noteId, title, body);
      if (!approval) fails.push({noteId, code: 'NO_HOST_REVIEW', claimId: null, modelReason: 'NO_HOST_REVIEW', detail: detail === 'full' ? 'title/body not signed verbatim' : undefined});
      if (fails.length === 0 && claimReports.every(c => c.support === 'supported')) {
        out.publishable.push({...plan, approval: {reviewer: approval.reviewer ?? null, checkedAt: approval.checkedAt}});
      }
    }
    out.manifest.claims.push(...claimReports);
    for (const f of fails) out.blocked.push({...f, noteId});
  });

  // Omission candidates: passed by the scanner; only those no note covers surface.
  const existingClaims = [];
  for (const note of existing.values()) existingClaims.push(...synthesizeOldClaims(note));
  const draftClaims = [...out.manifest.claims];
  for (const cand of Array.isArray(input.omissions) ? input.omissions : []) {
    if (!isObj(cand) || !nonempty(cand.text)) continue;
    const covered = [...existingClaims, ...draftClaims].some(c => overlap(c.text, cand.text) >= 0.6);
    if (covered) continue;
    out.manifest.omissions.push({session: cand.session ?? null, seq: safeSeq(cand.seq) ? cand.seq : null,
      fingerprint: nonempty(cand.fingerprint) ? cand.fingerprint : fingerprintOf(cand.text),
      text: cand.text, reason: 'no_note_covers', ...(finite(cand.score) ? {score: cand.score} : {})});
  }
  out.manifest.omissions.sort((a, b) => String(a.session).localeCompare(String(b.session)) || (a.seq ?? 0) - (b.seq ?? 0));

  // Buckets: what the current library claims to point at, by state.
  const bucketOf = state => ({'no_text': 'no_text', stale: 'stale', missing: 'missing', future: 'future', undated: 'undated', malformed: 'missing'})[state] ?? null;
  for (const note of existing.values()) {
    for (const r of (Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [])) {
      if (!isObj(r) || !nonempty(r.session) || !safeSeq(r.seq)) continue;
      const [view] = resolveRefs({refs: [r], __noteId: note.id}, ctx);
      const b = bucketOf(view.state);
      if (!b) continue;
      out.manifest.buckets[b].push({noteId: note.id, revision: note.revision ?? null, session: r.session, seq: r.seq, state: view.state});
      if (!['orphan', 'no_text'].includes(b)) { /* nothing */ }
    }
  }
  for (const k of Object.keys(out.manifest.buckets)) out.manifest.buckets[k].sort((a, b) => a.noteId.localeCompare(b.noteId) || a.seq - b.seq);
  // A note whose every ref is unusable is an orphan claim: it points somewhere but nowhere verifiable.
  for (const note of existing.values()) {
    const refs = (Array.isArray(note.evidenceRefs) ? note.evidenceRefs : []).filter(r => isObj(r) && nonempty(r.session) && safeSeq(r.seq));
    if (!refs.length) continue;
    const states = refs.map(r => resolveRefs({refs: [r], __noteId: note.id}, ctx)[0].state);
    if (states.every(s => s !== 'located')) out.manifest.buckets.orphan.push({noteId: note.id, revision: note.revision ?? null, states});
  }
  out.manifest.buckets.orphan.sort((a, b) => a.noteId.localeCompare(b.noteId));

  out.fixQueue = buildFixQueue({notes: [...existing.values()], events: [...events.values()].map(e => e.dup ? {...e, dup: true} : e), authorize: input.authorize, neighbors: input.neighbors, asOf: out.asOf});
  out.blocked.sort((a, b) => String(a.noteId).localeCompare(String(b.noteId)) || String(a.claimId).localeCompare(String(b.claimId)) || a.code.localeCompare(b.code));
  out.manifest.claims.sort((a, b) => String(a.noteId).localeCompare(String(b.noteId)) || String(a.claimId).localeCompare(String(b.claimId)));
  out.manifest.conflicts.sort((a, b) => String(a.noteId).localeCompare(String(b.noteId)) || String(a.claimId).localeCompare(String(b.claimId)));
  out.ok = out.blocked.length === 0;
  if (detail === 'model') return buildModelView(out);
  out.modelView = buildModelView(out);
  return out;
}

// Narrow, permission-safe projection for an untrusted model: generic gate codes and
// counts only. Note ids, claim text, coordinates, bodies and reviewer identities stay
// in the host-only full result.
function buildModelView(out) {
  const states = {};
  for (const row of out.fixQueue) states[row.state] = (states[row.state] ?? 0) + 1;
  const perCode = new Map();
  for (const b of out.blocked) {
    const row = perCode.get(b.code) ?? {code: b.code, modelReason: b.modelReason, count: 0};
    row.count += 1;
    perCode.set(b.code, row);
  }
  return {
    schema: AUDIT_SCHEMA, ok: out.ok, asOf: out.asOf,
    next: out.publishable.length ? 'publish' : 'review',
    counts: {publishable: out.publishable.length, claims: out.manifest.claims.length, omissions: out.manifest.omissions.length, fixQueue: out.fixQueue.length},
    blocked: [...perCode.values()].sort((a, b) => a.code.localeCompare(b.code)),
    fixQueue: {count: out.fixQueue.length, states},
  };
}

function candidateUsable(e, noteId, authorize, asOf) {
  if (!isObj(e) || !nonempty(e.session) || !safeSeq(e.seq)) return false;
  if (e.deleted === true || e.dup === true) return false;
  if (!(typeof e.text === 'string' && e.text.length > 0)) return false;
  if (!finite(e.time)) return false;
  if (finite(asOf) && e.time > asOf) return false;
  if (typeof authorize !== 'function') return false;
  try {
    const v = authorize({session: e.session, seq: e.seq, noteId, scope: null, domain: e.domain ?? null});
    return v === true || (isObj(v) && v.ok === true);
  } catch { return false; }
}

export function buildFixQueue({notes, events, authorize, neighbors, asOf}) {
  const map = new Map();
  for (const row of Array.isArray(events) ? events : []) {
    if (isObj(row) && nonempty(row.session) && safeSeq(row.seq)) {
      const k = JSON.stringify([row.session, row.seq]);
      const prev = map.get(k);
      if (!prev) map.set(k, row);
      else if ((prev.text ?? null) !== (row.text ?? null) || (prev.fingerprint ?? null) !== (row.fingerprint ?? null)) map.set(k, {...prev, dup: true});
    }
  }
  const used = new Set();
  for (const note of Array.isArray(notes) ? notes : []) for (const r of (Array.isArray(note?.evidenceRefs) ? note.evidenceRefs : [])) if (isObj(r) && nonempty(r.session) && safeSeq(r.seq)) used.add(refKey(r));
  const explicit = new Map();
  for (const n of Array.isArray(neighbors) ? neighbors : []) {
    if (!isObj(n) || !nonempty(n.session) || !safeSeq(n.seqOf) || !nonempty(n.noteId)) continue;
    const k = n.noteId + '|' + n.session + '|' + n.seqOf;
    if (!explicit.has(k)) explicit.set(k, []);
    explicit.get(k).push(n);
  }
  const queue = [];
  for (const note of Array.isArray(notes) ? notes : []) {
    if (!isObj(note) || !nonempty(note.id)) continue;
    for (const r of (Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [])) {
      if (!isObj(r) || !nonempty(r.session) || !safeSeq(r.seq)) continue;
      const [view] = resolveRefs({refs: [r], __noteId: note.id}, {events: map, asOf: finite(asOf) ? asOf : null, authorize, scopeOf: new Map()});
      if (view.state === 'located') continue;
      const seenCand = new Set();
      const auto = [];
      for (const e of map.values()) {
        if (e.session !== r.session || !safeSeq(e.seq) || Math.abs(e.seq - r.seq) > 2 || e.seq === r.seq) continue;
        if (used.has(refKey(e))) continue;
        if (!candidateUsable(e, note.id, authorize, asOf)) continue;
        if (seenCand.has(refKey(e))) continue;
        seenCand.add(refKey(e));
        auto.push({session: e.session, seq: e.seq, fingerprint: nonempty(e.fingerprint) ? e.fingerprint : fingerprintOf(e.text), why: 'neighbor', autoApply: false});
      }
      const explicitCands = [];
      for (const c of (explicit.get(note.id + '|' + r.session + '|' + r.seq) ?? [])) {
        if (c.session !== r.session || !safeSeq(c.seq) || Math.abs(c.seq - r.seq) > 2 || c.seq === r.seq) continue;
        const row = map.get(JSON.stringify([c.session, c.seq]));
        if (!candidateUsable(row, note.id, authorize, asOf)) continue;
        if (seenCand.has(refKey(row))) continue;
        seenCand.add(refKey(row));
        explicitCands.push({session: row.session, seq: row.seq, fingerprint: nonempty(row.fingerprint) ? row.fingerprint : fingerprintOf(row.text), why: 'neighbor', autoApply: false});
      }
      auto.sort((a, b) => Math.abs(a.seq - r.seq) - Math.abs(b.seq - r.seq) || a.seq - b.seq);
      queue.push({noteId: note.id, revision: note.revision ?? null, ref: {session: r.session, seq: r.seq, fingerprint: nonempty(r.fingerprint) ? r.fingerprint : null},
        state: view.state === 'malformed' ? 'missing' : view.state, action: 'keep_old_ref',
        candidates: [...auto, ...explicitCands],
        note: 'Keep the old ref. Neighbours are candidates only and are never evidence until a human re-verifies the target event.'});
    }
  }
  queue.sort((a, b) => a.noteId.localeCompare(b.noteId) || a.ref.seq - b.ref.seq);
  return queue;
}

export function buildMigrationSidecar({namespace, noteRevision, generation, notes, checkedAt, conflicts}) {
  const states = {location: ['located', 'missing', 'stale', 'pending'], readability: ['text', 'no_text', 'unknown'], support: ['unchecked']};
  const pick = (x, list, def) => list.includes(x) ? x : def;
  if (!nonempty(namespace) || !nonempty(noteRevision) || !nonempty(generation)) throw Error('invalid sidecar identity');
  if (!safeSeq(checkedAt)) throw Error('invalid sidecar checkedAt');
  const conflictIds = new Set(Array.isArray(conflicts) ? conflicts : []);
  const rows = [...(Array.isArray(notes) ? notes : [])].map(n => {
    if (!isObj(n) || !nonempty(n.id) || !nonempty(n.revision)) throw Error('invalid note revision');
    const refs = [];
    for (const r of (Array.isArray(n.evidenceRefs) ? n.evidenceRefs : [])) {
      if (!isObj(r) || !nonempty(r.session) || !safeSeq(r.seq)) throw Error('invalid coordinate');
      refs.push({session: r.session, seq: r.seq, fingerprint: nonempty(r.fingerprint) ? r.fingerprint : null,
        archiveRevision: nonempty(r.archiveRevision) ? r.archiveRevision : null,
        watermark: safeSeq(r.watermark) ? r.watermark : null,
        indexGeneration: generation,
        location: pick(r.location, states.location, 'pending'),
        readability: pick(r.readability, states.readability, 'unknown'),
        // Migration cannot mint semantic support; only a host review can.
        support: 'unchecked', checkedAt});
    }
    const conflict = n.conflict === true || conflictIds.has(n.id);
    return {id: n.id, revision: n.revision, ...(conflict ? {conflict: true} : {}), refs};
  }).sort((a, b) => a.id.localeCompare(b.id));
  const doc = {version: 1, namespace, noteRevision, generation, entries: rows};
  openSourceSidecar(doc, {namespace, noteRevision, generation}); // fail closed on any malformed row
  return doc;
}