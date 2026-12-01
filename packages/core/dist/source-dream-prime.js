import { randomUUID } from 'node:crypto';
import { serializeRecord, indexLine } from './frontmatter.js';
import { sensitiveText } from './record-policy.js';
import { hashPrime, primeBinding, sealPrime, sourceSubject, primeEffect, primeUndo, validSeal } from './source-dream-approval.js';
import { composeProseDiff, qualifierAudit } from './source-dream-qualifier.js';

const types = new Set(['near_merge', 'hot_rewrite', 'pending_merge', 'expiry_archive', 'alias']);
const prose = new Set(['near_merge', 'hot_rewrite', 'pending_merge']);
const qualifiers = /除非|之外|但是|除|仅|只|不/gu;
const idOK = id => typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,120}$/.test(id);
const text = (value, limit = 512) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const same = (a, b) => hashPrime(a) === hashPrime(b);
const noteKey = id => 'note:' + id;
const term = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const fail = code => { throw Error('dream_prime_' + code); };
const base = head => [head.gen, head.digest, head.revocationSeq];
const live = row => !!row && !row.deleted && !row.revoked;
const refsOf = record => record.evidenceRefs.map(ref => sourceSubject(ref.session, ref.seq));
const effectId = candidate => hashPrime([candidate.type, candidate.evidenceKey]);
const stableSubject = row => [...new Set(row.subjects)].sort();
const published = (effect, id, replayed = false) => ({ status: 'published', generation: effect.order, effectId: id, noteId: effect.noteId, runId: effect.runId, ...(replayed ? { replayed: true } : {}) });
function priorPublication(view, candidate, runId, owner) {
  const id = effectId(candidate), row = view.records.find(r => r.key === primeEffect + id);
  if (!row) return null;
  if (live(row) && row.value.runId === runId && row.value.owner === owner) {
    if (row.value.candidateDigest !== hashPrime(candidate)) fail('candidate_changed');
    return published(row.value, id, true);
  }
  return { status: 'unchanged' };
}
function leaseCheck(fn) { if (typeof fn !== 'function') fail('missing_lease'); }


export function validatePrimeCandidate(candidate) {
  if (!candidate || Object.keys(candidate).some(k => !['type','originalIds','evidenceKey','alias'].includes(k)) ||
      !types.has(candidate.type) || !text(candidate.evidenceKey) || !Array.isArray(candidate.originalIds) ||
      !candidate.originalIds.every(idOK) || new Set(candidate.originalIds).size !== candidate.originalIds.length ||
      candidate.originalIds.length < 1 || candidate.originalIds.length > 8 ||
      (['near_merge','pending_merge'].includes(candidate.type) && candidate.originalIds.length < 2) ||
      (['alias','expiry_archive','hot_rewrite'].includes(candidate.type) && candidate.originalIds.length !== 1) ||
      (candidate.type === 'alias' ? !text(candidate.alias, 160) || candidate.alias.trim() !== candidate.alias || /[\u0000-\u001f\u007f]/u.test(candidate.alias) : 'alias' in candidate)) fail('invalid_candidate');
  return structuredClone(candidate);
}

export function primeProjection(records, undoEffects = []) {
  const effects = new Map(), undone = new Set(undoEffects);
  for (const row of records) {
    if (row.key.startsWith(primeUndo) && live(row)) undone.add(row.key.slice(primeUndo.length));
    if (row.key.startsWith(primeEffect) && live(row)) effects.set(row.key.slice(primeEffect.length), row.value);
  }
  const hidden = new Set(), archived = new Set(), aliases = new Map();
  for (const [id, effect] of effects) {
    if (undone.has(id)) { if (effect.noteId) hidden.add(effect.noteId); continue; }
    if (effect.type === 'expiry_archive') archived.add(effect.originalIds[0]);
    if (effect.type === 'alias') {
      const target = effect.originalIds[0];
      aliases.set(target, [...(aliases.get(target) ?? []), effect.alias]);
    }
  }
  return { effects, undone, hidden, archived, aliases };
}

// Circuit breaker over live publication/undo rows. Two independent rules:
//  * undo_ratio   - more than 20% of the most recent (<= 50) publications were undone, counted only
//                   once the sample is meaningful (> 20 publications). A short history never trips it;
//                   the previous implementation silently required a full 50-row window.
//  * repeat_undo  - the two most recent publications of THIS type were both undone.
export const circuitWindow = 50;
export const circuitMinSamples = 20;
export const circuitUndoRatio = 0.2;
export function primeCircuit(records, type, options = {}) {
  const window = Number.isSafeInteger(options.window) && options.window > 1 ? options.window : circuitWindow;
  const minSamples = Number.isSafeInteger(options.minSamples) && options.minSamples > 0 ? options.minSamples : circuitMinSamples;
  const ratio = Number.isFinite(options.ratio) && options.ratio > 0 && options.ratio < 1 ? options.ratio : circuitUndoRatio;
  const { effects, undone } = primeProjection(records);
  const latest = [...effects.entries()].sort((a, b) => b[1].order - a[1].order);
  const recent = latest.slice(0, window);
  const undoneRecent = recent.filter(([id]) => undone.has(id)).length;
  const ratioHit = recent.length > minSamples && undoneRecent > recent.length * ratio;
  // A run is "undone" when any effect published by it is undone; runs are ordered newest-first.
  const runs = new Map();
  for (const [id, effect] of latest) {
    if (effect.type !== type) continue;
    const run = runs.get(effect.runId);
    if (run) { run.undone = run.undone || undone.has(id); continue; }
    runs.set(effect.runId, { runId: effect.runId, undone: undone.has(id) });
  }
  const ordered = [...runs.values()];
  const repeatHit = ordered.length >= 2 && ordered[0].undone === true && ordered[1].undone === true;
  return { circuit: ratioHit || repeatHit, rule: ratioHit ? 'undo_ratio' : repeatHit ? 'repeat_undo' : null,
    window: recent.length, undone: undoneRecent, runs: ordered.length };
}
const circuit = (view, type) => primeCircuit(view.records, type).circuit;

// These are trusted host capabilities. An opaque exec must be authenticated on every use.
export function createPrimeWorkflow({ domain, store, inbox, host, approve, clock = Date.now }) {
  for (const name of ['context','canStage','maintainer','canReviewPrime','canPublishPrime','canUndoPrime','isUserPrime','authorityEpoch','evidenceRevision','authorizePrimeNote','authorizePrimeRef','verifyPrimeAlias']) {
    if (typeof host?.[name] !== 'function') fail('missing_' + name);
  }
  if (typeof approve !== 'function') fail('missing_approval');
  function principal(exec, role) {
    const c = host.context(exec);
    if (c?.domain !== domain || !text(c.subject) || host[role](c) !== true) fail('forbidden');
    return c;
  }
  function current(exec, role, descriptor) {
    const c = principal(exec, role);
    if (host.authorityEpoch(c) !== descriptor.epoch || host.evidenceRevision(c) !== descriptor.evidence) fail('authority_changed');
    return c;
  }
  async function state() {
    const h = await store.head(), v = await store.read({ includeDeleted: true });
    if (!same(base(h), base(v))) fail('stale');
    return { h, v };
  }
  function originals(v, candidate, c) {
    const ids = candidate.originalIds;
    const projection = primeProjection(v.records);
    const rows = ids.map(id => v.records.find(row => row.key === noteKey(id)));
    for (const [index, row] of rows.entries()) {
      const r = row?.value?.record;
      if (!live(row) || projection.hidden.has(ids[index]) || row.value.domain !== domain || !r || r.id !== ids[index] ||
          !['active','archived'].includes(r.status) || r.sensitive !== false || r.pool === 'rule' || r.category === 'rule' ||
          !text(r.content, 36_000) || !text(r.title, 512) || sensitiveText([r.content, r.title]) ||
          !Array.isArray(r.evidenceRefs) || !r.evidenceRefs.length || !Array.isArray(r.oldClaims) ||
          !r.evidenceRefs.every(e => text(e?.session) && Number.isSafeInteger(e.seq) && e.seq >= 0 && host.authorizePrimeRef(c, e) === true) ||
          host.authorizePrimeNote(c, r, row.rev) !== true) fail('original_unavailable');
    }
    const audience = row => stableSubject(row).filter(s => !s.startsWith('source:') && !s.startsWith('note:'));
    const first = rows[0].value.record, subjects = audience(rows[0]);
    if (!subjects.length || rows.some(row => row.value.record.scope !== first.scope || row.value.record.project !== first.project || !same(audience(row), subjects))) fail('scope_mismatch');
    return rows;
  }
  function build({ row, v, c }) {
    const draft = row.payload, cand = validatePrimeCandidate(draft.candidate), id = effectId(cand);
    const rows = originals(v, cand, c), notes = rows.map(x => x.value.record), first = notes[0];
    if (!rows.every((x, i) => draft.originalDigests[i] === hashPrime(x.value.record.content))) fail('stale_original');
    const at = draft.at;
    const originalView = notes.map((r, i) => ({ id: r.id, revision: rows[i].rev, title: r.title, content: r.content, scope: r.scope,
      validTo: r.validTo ?? null, aliases: r.aliases ?? [], evidenceRefs: r.evidenceRefs }));
    const diff = { type: cand.type, originalIds: [...cand.originalIds], content: null, alias: null, qualifiers: null };
    if (prose.has(cand.type)) {
      if (!text(draft.summary, 8192) || sensitiveText(draft.summary) || !notes.every(r => (r.validTo == null || r.validTo > at) && r.status === 'active')) fail('invalid_summary');
      const composed = composeProseDiff(draft.summary, notes);
      if (Buffer.byteLength(composed.content) > 70_000 || !notes.every(r => composed.content.includes(r.content))) fail('original_loss');
      // The model's restatement may introduce or drop a hedge. Verdict is the host's, sealed with the diff, and a
      // manifest loss is a hard refusal rather than something the reviewer is asked to notice.
      const audit = qualifierAudit(draft.summary, notes.map(r => r.content));
      // Tier 1 (hard): the restatement drops every hedge the originals relied on -> an unqualified permission.
      // Tier 2 (sealed, reviewer-visible): individual kinds dropped or added. A restatement may legitimately
      // reword a hedge, so the broker refuses to decide alone and records the verdict inside the seal.
      if (audit.kinds > 0 && audit.coverage === 0) fail('qualifier_loss');
      diff.content = composed.content;
      diff.qualifiers = { ok: audit.ok, kinds: audit.kinds, coverage: audit.coverage,
        expected: audit.expected, missing: audit.missing.map(m => m.kind), introduced: audit.introduced.map(m => m.kind),
        flags: audit.flags };
    } else if (cand.type === 'expiry_archive') {
      if (!Number.isSafeInteger(first.validTo) || first.validTo > at || first.status !== 'active') fail('not_expired');
    } else {
      const projection = primeProjection(v.records), requested = term(cand.alias);
      if (!requested || sensitiveText(cand.alias) || host.verifyPrimeAlias(c, { alias: cand.alias, evidenceKey: cand.evidenceKey, noteId: first.id }) !== true ||
          (first.aliases?.length ?? 0) + (projection.aliases.get(first.id)?.length ?? 0) >= 8 || projection.archived.has(first.id) ||
          v.records.some(r => live(r) && !projection.hidden.has(r.value?.record?.id) && r.value?.record &&
            [r.value.record.title, ...(r.value.record.aliases ?? []), ...(projection.aliases.get(r.value.record.id) ?? [])].some(value => term(value) === requested))) fail('alias_conflict');
      diff.alias = cand.alias;
    }
    const descriptor = { v: 1, domain, draftId: row.id, owner: row.owner, draftDigest: row.digest, base: row.base,
      epoch: host.authorityEpoch(c), evidence: host.evidenceRevision(c), route: draft.route, origins: rows.map(r => [r.key, r.rev, r.valueDigest]),
      runId: draft.runId, effect: id, originalPolicy: rows.map(r => [r.key, stableSubject(r)]) };
    if (![descriptor.epoch, descriptor.evidence, descriptor.route].every(x => text(x))) fail('missing_authority');
    const packet = { descriptor, originals: originalView, diff };
    // Seal v2 binds the draft identity, the source hashes and the composed diff (see source-dream-seal.js).
    packet.seal = sealPrime(packet);
    packet.binding = primeBinding(packet);
    return { cand, id, notes, rows, packet };
  }
  async function load(exec, role, { draftId, seal } = {}) {
    const c = principal(exec, role), row = inbox.load(domain, draftId);
    if (!row || row.payload?.schema !== 'harnmem.dream.prime/1') fail('draft_unavailable');
    if (role === 'maintainer' ? c.subject !== row.owner : c.subject === row.owner) fail('forbidden');
    const { h, v } = await state();
    if (row.base !== JSON.stringify(base(h))) return { status: 'stale' };
    const candidate = validatePrimeCandidate(row.payload.candidate);
    if (v.records.some(r => r.key === primeEffect + effectId(candidate))) return { status: 'unchanged' };
    if (circuit(v, candidate.type)) return { status: 'report_only' };
    const plan = build({ row, v, c });
    current(exec, role, plan.packet.descriptor);
    if (seal !== undefined && (!validSeal(seal) || plan.packet.seal !== seal)) fail('bad_seal');
    return { h, v, c, ...plan };
  }
  // Type-specific eligibility, decided before any model call or staging write. The same rules are
  // re-checked in build(); this only moves the failure forward so a hopeless candidate costs nothing.
  function typeGate(cand, rows, v, c) {
    const first = rows[0].value.record, projection = primeProjection(v.records);
    if (cand.type === 'expiry_archive') {
      const at = clock();
      return Number.isSafeInteger(first.validTo) && first.validTo <= at && first.status === 'active' ? null : { status: 'rejected', reason: 'not_expired' };
    }
    if (cand.type !== 'alias') return null;
    const requested = term(cand.alias);
    if (!requested || sensitiveText(cand.alias) || host.verifyPrimeAlias(c, { alias: cand.alias, evidenceKey: cand.evidenceKey, noteId: first.id }) !== true) return { status: 'rejected', reason: 'alias_conflict' };
    if ((first.aliases?.length ?? 0) + (projection.aliases.get(first.id)?.length ?? 0) >= 8) return { status: 'rejected', reason: 'alias_limit' };
    if (projection.archived.has(first.id)) return { status: 'rejected', reason: 'alias_archived' };
    if (v.records.some(r => live(r) && !projection.hidden.has(r.value?.record?.id) && r.value?.record &&
      [r.value.record.title, ...(r.value.record.aliases ?? []), ...(projection.aliases.get(r.value.record.id) ?? [])].some(value => term(value) === requested))) return { status: 'rejected', reason: 'alias_conflict' };
    return null;
  }
  return Object.freeze({
    async preflight(exec, candidate, runId) {
      if (!idOK(runId)) fail('invalid_run_id');
      const c = principal(exec, 'maintainer'), cand = validatePrimeCandidate(candidate), { v } = await state();
      const prior = priorPublication(v, cand, runId, c.subject);
      if (prior) return prior;
      if (circuit(v, cand.type)) return { status: 'report_only' };
      const rows = originals(v, cand, c);
      const gate = typeGate(cand, rows, v, c);
      if (gate) return gate;
      return { status: 'ready', originals: rows.map(r => ({ id: r.value.record.id, content: r.value.record.content, title: r.value.record.title })) };
    },
    async stage(exec, input, assertLease) {
      leaseCheck(assertLease);
      const c = principal(exec, 'maintainer');
      if (host.canStage(c) !== true || !idOK(input?.runId) || !text(input?.route) || !Array.isArray(input.originalDigests)) fail('invalid_draft');
      const candidate = validatePrimeCandidate(input.candidate), { h, v } = await state(), at = clock();
      if (!Number.isSafeInteger(at) || at < 0) fail('bad_clock');
      if (v.records.some(r => r.key === primeEffect + effectId(candidate))) return { status: 'unchanged' };
      if (circuit(v, candidate.type)) return { status: 'report_only' };
      const rows = originals(v, candidate, c);
      if (!same(input.originalDigests, rows.map(r => hashPrime(r.value.record.content)))) fail('stale_original');
      await assertLease();
      if (principal(exec, 'maintainer').subject !== c.subject || host.canStage(c) !== true) fail('forbidden');
      const payload = { schema: 'harnmem.dream.prime/1', runId: input.runId, route: input.route, at, candidate, summary: input.summary ?? null, originalDigests: input.originalDigests };
      const saved = inbox.stage({domain, owner: c.subject, base: JSON.stringify(base(h)), payload, delivery: 'prime:' + randomUUID()});
      return { status: 'staged', draftId: saved.id, ...(saved.replayed ? { replayed: true } : {}) };
    },
    async audit(exec, draftId) {
      const plan = await load(exec, 'maintainer', { draftId });
      return plan.status ? { status: plan.status } : { status: 'audited', seal: plan.packet.seal };
    },
    async reviewPacket(exec, request) {
      const plan = await load(exec, 'canReviewPrime', request);
      return plan.status ? { status: plan.status } : { status: 'audited', packet: plan.packet };
    },
    async publish(exec, request, assertLease) {
      leaseCheck(assertLease);
      await assertLease();
      if (!validSeal(request?.seal)) fail('bad_seal');
      const plan = await load(exec, 'canPublishPrime', request);
      if (plan.status) return { status: plan.status };
      const { h, c, cand, id, notes, rows, packet } = plan;
      const subjects = [...new Set(rows.flatMap(r => [...r.subjects, r.key, ...refsOf(r.value.record)]))].sort();
      const ops = [], noteId = prose.has(cand.type) ? 'prime_' + id : null;
      if (noteId) {
        const first = notes[0], now = clock(), refMap = new Map(), oldClaims = [];
        for (const r of notes) {
          for (const ref of r.evidenceRefs) refMap.set(sourceSubject(ref.session, ref.seq), ref);
          for (const claim of r.oldClaims) oldClaims.push({ ...claim, id: 'prime:' + hashPrime([r.id, claim.id]) });
        }
        const validTo = Math.min(...notes.map(r => r.validTo ?? Infinity));
        const record = { ...first, id: noteId, revision: 1, category: 'dream', title: first.title, description: first.description,
          content: packet.diff.content, aliases: [], tags: [], entities: [], links: notes.map(r => r.id), supersedes: [], supersededBy: null,
          importance: Math.min(...notes.map(r => Number.isFinite(r.importance) ? r.importance : 0)),
          confidence: Math.min(...notes.map(r => Number.isFinite(r.confidence) ? r.confidence : 0)), pinned: false, usedCount: 0, created: now, updated: now, updatedAt: now, validFrom: now,
          validTo: Number.isFinite(validTo) ? validTo : null, oldClaims, oldClaimsRevision: 1, evidenceRefs: [...refMap.values()] };
        for (const key of ['pool','triggers','sourceTrail','retiredAt','retirementReason']) delete record[key];
        const value = { version: 1, domain, record, markdown: serializeRecord(record), index: indexLine(record), sidecar: { revision: 1, seal: packet.seal }, parentRevision: null };
        ops.push({ key: noteKey(noteId), ifRevision: null, subjects, value });
      }
      const effect = { schema: 'harnmem.dream.effect/1', owner: packet.descriptor.owner, runId: packet.descriptor.runId, type: cand.type, noteId,
        originalIds: cand.originalIds, alias: cand.alias ?? null, candidateDigest: hashPrime(cand), seal: packet.seal, order: h.gen + 1 };
      ops.push({ key: primeEffect + id, ifRevision: null, value: effect, subjects });
      const guard = () => {
        const fresh = current(exec, 'canPublishPrime', packet.descriptor);
        if (fresh.subject !== c.subject || fresh.subject === packet.descriptor.owner || !approve(packet) ||
            rows.some(r => host.authorizePrimeNote(fresh, r.value.record, r.rev) !== true || r.value.record.evidenceRefs.some(ref => host.authorizePrimeRef(fresh, ref) !== true)) ||
            (cand.type === 'alias' && host.verifyPrimeAlias(fresh, { alias: cand.alias, evidenceKey: cand.evidenceKey, noteId: cand.originalIds[0] }) !== true)) fail('approval_required');
      };
      guard();
      const guardedCommit = async () => { await assertLease(); guard(); };
      const result = await store.commit({ expected: h, expectedRevocationSeq: h.revocationSeq, writer: 'dream-prime',
        assertNotRevoked: [...subjects, ...ops.map(o => o.key)], watermark: { prime: packet.seal }, ops, guard: guardedCommit, finalAwaitGuard: guardedCommit, finalGuard: guard });
      if (result.committed && result.gen !== effect.order) fail('publication_generation_mismatch');
      return result.committed ? published(effect, id) : { status: 'unchanged' };
    },
    async undo(exec, { effectId: id } = {}) {
      const c = principal(exec, 'canUndoPrime');
      if (!validSeal(id)) fail('invalid_effect');
      const { h, v } = await state(), undoKey = primeUndo + id;
      const effect = v.records.find(r => r.key === primeEffect + id);
      if (!live(effect) || (c.subject !== effect.value.owner && host.isUserPrime(c) !== true)) fail('forbidden');
      if (v.records.some(r => r.key === undoKey)) return { status: 'unchanged', generation: h.gen };
      const guard = () => { if (principal(exec, 'canUndoPrime').subject !== c.subject || (c.subject !== effect.value.owner && host.isUserPrime(principal(exec, 'canUndoPrime')) !== true)) fail('forbidden'); };
      const commit = await store.commit({ expected: h, expectedRevocationSeq: h.revocationSeq, writer: 'dream-prime-undo',
        assertNotRevoked: [...effect.subjects, effect.key], watermark: { undo: id }, guard, finalGuard: guard,
        ops: [{ key: undoKey, ifRevision: null, value: { schema: 'harnmem.dream.undo/1', effect: id, noteId: effect.value.noteId }, subjects: [] }] });
      return { status: commit.committed ? 'undone' : 'unchanged', generation: commit.gen };
    },
    async revoke(exec, target) {
      const c = principal(exec, 'isUserPrime');
      const subject = target?.kind === 'note' && idOK(target.id) ? noteKey(target.id) :
        target?.kind === 'source' && text(target.session) && Number.isSafeInteger(target.seq) && target.seq >= 0 ? sourceSubject(target.session, target.seq) : null;
      if (!subject) fail('invalid_revocation');
      const h = await store.head();
      const guard = () => { if (principal(exec, 'isUserPrime').subject !== c.subject) fail('forbidden'); return true; };
      guard();
      const result = await store.revoke({ subject, expectedRevocationSeq: h.revocationSeq, writer: 'user', guard });
      return { status: 'revoked', sequence: result.seq };
    },
  });
}
