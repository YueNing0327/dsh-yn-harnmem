import { fork } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateKey } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { writePrimeApproval } from '@harnmem/core';
import { reviewContext, verifyContextOriginals } from '../../@harnmem/core/dist/source-dream-context.js';

const workerPath = fileURLToPath(import.meta.url);

// Bind in a trusted broker process. Give the scheduler only the returned function.
export function createDreamPrimeReview({ writer, reviewerExec, publisherExec, approvalRoot, reviewer, privateKey, modelModule, modelRoots = [], route, env = {}, timeoutMs = 100_000 }) {
  if (!writer || !reviewerExec || !publisherExec || typeof privateKey?.export !== 'function' || typeof modelModule !== 'string' || !isAbsolute(modelModule) ||
      !isAbsolute(approvalRoot) || !Array.isArray(modelRoots) || !modelRoots.every(isAbsolute) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 360_000) throw Error('dream_prime_worker_configuration');
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const reads = [...new Set([realpathSync(fileURLToPath(new URL('../../', import.meta.url))), realpathSync(workerPath), realpathSync(modelModule), ...modelRoots.map(p => realpathSync(p))])];
  const writes = realpathSync(approvalRoot);
  return async ({ draftId, seal, signal, assertLease }) => {
    await assertLease();
    signal?.throwIfAborted();
    const result = await writer.reviewPacket(reviewerExec, { draftId, seal });
    if (result.status !== 'audited') return result;
    signal?.throwIfAborted();
    // The child gets the projection, never the packet: no owner, epoch, evidence revision, draft digest,
    // filesystem root or key crosses the process boundary.
    const context = verifyContextOriginals(reviewContext(result.packet));
    if (context.route !== route || context.seal !== seal) throw Error('dream_prime_worker_route_or_seal');
    const deadline = AbortSignal.timeout(timeoutMs), cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const approved = await new Promise((resolve, reject) => {
      // No inherited Node options, session, tool IPC, child-process permission or filesystem write outside approvalRoot.
      const child = fork(workerPath, ['--review'], { execArgv: ['--permission', ...[...reads, writes].map(p => '--allow-fs-read=' + p), '--allow-fs-write=' + writes],
        env: { ...env, NODE_OPTIONS: '', NODE_PATH: '' }, stdio: ['ignore','ignore','ignore','ipc'], signal: cancellation, windowsHide: true });
      let verdict;
      child.once('error', reject);
      child.once('message', message => { verdict = message; });
      child.once('exit', (code, exitSignal) => {
        if (code !== 0 || exitSignal || verdict?.pid !== child.pid || verdict.pid === process.pid || verdict.seal !== seal || typeof verdict.approved !== 'boolean') reject(Error('dream_prime_reviewer_failed'));
        else resolve(verdict.approved);
      });
      // `owner` is the author identity as a plain label, not a capability: the child needs it only to refuse
      // signing its own publication.
      child.send({ context, route, modelModule, approvalRoot: writes, reviewer, owner: result.packet.descriptor.owner, key }, error => { if (error) { child.kill(); reject(error); } });
    });
    cancellation.throwIfAborted();
    if (!approved) return { status: 'needs_review' };
    await assertLease();
    return writer.publish(publisherExec, { draftId, seal }, assertLease);
  };
}

// The draft child receives no filesystem write grant, review packet or signing key.
export function createDreamPrimeDraftProcess({ route, modelModule, modelRoots = [], env = {}, timeoutMs = 100_000 }) {
  if (typeof route !== 'string' || !isAbsolute(modelModule) || !Array.isArray(modelRoots) || !modelRoots.every(isAbsolute) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 360_000) throw Error('dream_prime_draft_worker_configuration');
  const reads = [...new Set([realpathSync(fileURLToPath(new URL('../../', import.meta.url))), realpathSync(workerPath), realpathSync(modelModule), ...modelRoots.map(p => realpathSync(p))])];
  return Object.freeze({ route, async draft({ type, originals, signal }) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return new Promise((resolve, reject) => {
      const child = fork(workerPath, ['--draft'], { execArgv: ['--permission', ...reads.map(p => '--allow-fs-read=' + p)],
        env: { ...env, NODE_OPTIONS: '', NODE_PATH: '' }, stdio: ['ignore','ignore','ignore','ipc'], signal: cancellation, windowsHide: true });
      let reply;
      child.once('error', reject);
      child.once('message', message => { reply = message; });
      child.once('exit', (code, exitSignal) => {
        if (code !== 0 || exitSignal || reply?.pid !== child.pid || reply.pid === process.pid ||
            (reply.summary !== null && (typeof reply.summary !== 'string' || !reply.summary.trim() || reply.summary.length > 8192))) reject(Error('dream_prime_draft_worker_failed'));
        else resolve(reply.summary);
      });
      child.send({ modelModule, route, type, originals }, error => { if (error) { child.kill(); reject(error); } });
    });
  } });
}

if (process.argv[2] === '--draft' && typeof process.send === 'function') {
  process.once('message', async ({ modelModule, route, type, originals }) => {
    try {
      if (!process.permission) throw Error('dream_prime_worker_permissions');
      const { createDraftModel } = await import(pathToFileURL(modelModule).href);
      const model = await createDraftModel();
      if (model?.route !== route || typeof model.draft !== 'function') throw Error('dream_prime_worker_model');
      const summary = await model.draft({ type, originals });
      process.send({ summary, pid: process.pid }, error => { process.exitCode = error ? 1 : 0; process.disconnect(); });
    } catch { process.exitCode = 1; process.disconnect(); }
  });
}

// The child receives exactly one broker packet on an anonymous inherited channel.
if (process.argv[2] === '--review' && typeof process.send === 'function') {
  process.once('message', async ({ context, route, modelModule, approvalRoot, reviewer, owner, key }) => {
    try {
      if (!process.permission || !process.permission.has('fs.write', approvalRoot)) throw Error('dream_prime_worker_permissions');
      verifyContextOriginals(context);
      if (context.route !== route) throw Error('dream_prime_worker_route_or_seal');
      const { createReviewModel } = await import(pathToFileURL(modelModule).href);
      const model = await createReviewModel();
      if (model?.route !== route || typeof model.review !== 'function') throw Error('dream_prime_worker_model');
      const { binding, diff, originals, seal } = context;
      // Model input shape stays {seal, diff, originals}; the host's qualifier verdict travels inside diff.
      const approved = await model.review({ seal, diff, originals });
      if (typeof approved !== 'boolean') throw Error('dream_prime_invalid_review');
      if (approved) writePrimeApproval({ approvalRoot, reviewer, owner, privateKey: createPrivateKey(key), packet: { seal, binding, diff, originals }, route });
      process.send({ approved, seal, pid: process.pid }, error => { process.exitCode = error ? 1 : 0; process.disconnect(); });
    } catch { process.exitCode = 1; process.disconnect(); }
  });
}
