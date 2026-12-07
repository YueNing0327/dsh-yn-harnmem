import { hashPrime } from '@harnmem/core';
// Same shape the core seal validator enforces (see source-dream-approval.js validSeal); kept local so the
// runner does not depend on that symbol being re-exported from the package entry.
const validSeal = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export const primeReceiptStatuses = Object.freeze(['published', 'needs_review', 'stale', 'report_only', 'rejected', 'disabled', 'unchanged']);
export const primeReceiptRejections = Object.freeze(['not_expired', 'alias_conflict', 'alias_limit', 'alias_archived']);

// Fail closed at the runner boundary. A receipt is the only evidence the runtime has that a candidate was
// handled, and it is matched to the candidate by position, not by content.
export function checkPrimeReceipt(receipt, candidate, runId, index) {
  const where = 'dream_prime_receipt_' + index;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw Error(where + '_invalid');
  const status = receipt.status;
  if (!primeReceiptStatuses.includes(status)) throw Error(where + '_unknown_status');
  // Only the account of a successful publication may influence bookkeeping; it must be complete enough to
  // undo later and to prove it belongs to this run and this candidate.
  if (status !== 'published') {
    if ('effectId' in receipt || 'noteId' in receipt) throw Error(where + '_leaked_publication_fields');
    if (status === 'rejected' && !primeReceiptRejections.includes(receipt.reason)) throw Error(where + '_unknown_reason');
    return receipt;
  }
  if (!validSeal(receipt.effectId) || !Number.isSafeInteger(receipt.generation) || receipt.generation < 1 ||
      receipt.runId !== runId || typeof candidate?.evidenceKey !== 'string' ||
      (receipt.noteId !== null && !(typeof receipt.noteId === 'string' && /^[a-zA-Z0-9_:-]{1,160}$/.test(receipt.noteId))) ||
      (receipt.replayed !== undefined && typeof receipt.replayed !== 'boolean')) throw Error(where + '_invalid_publication');
  return receipt;
}

export function createDreamPrimeRunner({ writer, authorExec, review, model, backup, reviewRoute, loadOriginal }) {
  if (!writer || !['preflight','stage','audit'].every(k => typeof writer[k] === 'function') || !authorExec ||
      typeof review !== 'function' || typeof model?.draft !== 'function' || typeof model.route !== 'string' || typeof reviewRoute !== 'string' || !reviewRoute ||
      (loadOriginal != null && typeof loadOriginal !== 'function')) throw Error('dream_prime_runner_configuration');
  return Object.freeze({ async run({ candidates, runId, signal, assertLease } = {}) {
    if (!Array.isArray(candidates) || !candidates.length || candidates.length > 20) throw Error('dream_prime_missing_or_invalid_candidates');
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_:-]{1,120}$/.test(runId) || typeof assertLease !== 'function') throw Error('dream_prime_missing_run_or_lease');
    const check = async () => { signal?.throwIfAborted(); await assertLease(); signal?.throwIfAborted(); };
    await check();
    const batch = structuredClone(candidates), results = [];
    const handled = new Set();
    for (const candidate of batch) {
      signal?.throwIfAborted();
      const identity = hashPrime([candidate?.type, candidate?.evidenceKey]);
      if (handled.has(identity)) throw Error('dream_prime_duplicate_candidate');
      handled.add(identity);
    }
    // Check the full fixture before any model call or write.
    for (const candidate of batch) await writer.preflight(authorExec, candidate, runId);
    for (const candidate of batch) {
      signal?.throwIfAborted();
      const pre = await writer.preflight(authorExec, candidate, runId);
      if (pre.status !== 'ready') { results.push(pre); continue; }
      if (loadOriginal) for (const original of pre.originals) {
        const loaded = await loadOriginal(original.id);
        if (!loaded || original.content !== loaded.content) throw Error('dream_prime_original_mismatch');
      }
      let summary = null, drafting=model;
      if (['near_merge','hot_rewrite','pending_merge'].includes(candidate.type)) {
        const request={type:candidate.type,originals:pre.originals,signal};
        try {summary=await drafting.draft(request);} catch(error){
          if(!backup || error?.code!=='ROUTE_UNAVAILABLE')throw error;
          await check();drafting=backup;summary=await drafting.draft(request);
        }
        if (summary === null) { results.push({ status: 'needs_review' }); continue; }
      }
      signal?.throwIfAborted();
      const staged = await writer.stage(authorExec, { candidate, route: reviewRoute, runId, summary, originalDigests: pre.originals.map(r => hashPrime(r.content)) }, check);
      if (staged.status !== 'staged') { results.push(staged); continue; }
      const audited = await writer.audit(authorExec, staged.draftId);
      if (audited.status !== 'audited') { results.push(audited); continue; }
      signal?.throwIfAborted();
      await check();
      results.push(await review({ draftId: staged.draftId, seal: audited.seal, signal, assertLease: check }));
    }
    // The caller (the host runtime) treats this array positionally against its own candidate batch, so a
    // malformed receipt must never travel further: a "published" without effectId/runId would be counted as
    // handled, and an unknown status would abort a batch that already published earlier entries.
    return results.map((receipt, i) => checkPrimeReceipt(receipt, batch[i], runId, i));
  } });
}
