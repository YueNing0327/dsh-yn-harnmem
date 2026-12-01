import { createPublicKey, sign, verify } from 'node:crypto';
import { constants, fstatSync, lstatSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolatedRoots } from './source-integrity-roots.js';
import { assertPrimeBinding, canonicalPrime, hashPrime, primeBinding, sealPrime, sealPrimeFromProjection, validSeal, verifyPrimePacket, verifyProjectedSeal } from './source-dream-seal.js';

// The seal math lives in source-dream-seal.js so the unprivileged review context can re-derive a seal without
// importing the signing module. Re-exported here to keep every existing import path working.
export { assertPrimeBinding, canonicalPrime, hashPrime, primeBinding, sealPrime, sealPrimeFromProjection, validSeal, verifyPrimePacket, verifyProjectedSeal };
export const approvalTTL = 5 * 60_000;
export const sourceSubject = (session, seq) => 'source:' + hashPrime([session, seq]);
export const primeEffect = 'dream-prime:effect:';
export const primeUndo = 'dream-prime:undo:';
// A v2 receipt names the reviewed binding explicitly, so re-signing a receipt can never re-point it at another
// draft that happens to reuse a seal-shaped string.
// Accepts either a full packet or the projected {seal, binding, diff, originals} the reviewer holds.
export const bindingHash = packet => hashPrime(packet?.binding ?? primeBinding(packet));
function receiptPath(root, seal) {
  if (!validSeal(seal) || !lstatSync(root).isDirectory()) throw Error('dream_prime_bad_receipt_path');
  return join(root, seal + '.json');
}
function readReceipt(root, seal) {
  const file = receiptPath(root, seal), pre = lstatSync(file);
  if (!pre.isFile() || pre.nlink !== 1 || pre.size > 4096) throw Error('dream_prime_bad_receipt_file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const live = fstatSync(fd);
    if (!live.isFile() || live.ino !== pre.ino || live.dev !== pre.dev || live.size !== pre.size) throw Error('dream_prime_bad_receipt_file');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}
export function createPrimeApprovalVerifier({ approvalRoot, otherRoots, reviewer, publicKey, clock = Date.now }) {
  const [root] = isolatedRoots(approvalRoot, ...otherRoots);
  const key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519' || typeof reviewer !== 'string' || !reviewer.trim()) throw Error('dream_prime_bad_reviewer');
  return packet => {
    try {
      verifyPrimePacket(packet);
      const { receipt, signature } = readReceipt(root, packet.seal);
      const now = clock(), d = packet.descriptor;
      return receipt?.v === 1 && receipt.by === reviewer && receipt.by !== d.owner &&
          receipt.seal === packet.seal && receipt.route === d.route && receipt.decision === 'approve' &&
          receipt.binding === bindingHash(packet) &&
          Number.isSafeInteger(now) && Number.isSafeInteger(receipt.issuedAt) && receipt.issuedAt <= now &&
          receipt.issuedAt + approvalTTL > now && verify(null, Buffer.from(canonicalPrime(receipt)), key, Buffer.from(signature, 'base64'));
    } catch { return false; }
  };
}

// Only the independent reviewer receives the private key capability.
export function writePrimeApproval({ approvalRoot, reviewer, privateKey, packet, route, owner, clock = Date.now }) {
  // Two accepted shapes: a full broker packet, or the projection the review child was handed. Both must prove
  // their bytes before anything is signed.
  const projected = !packet?.descriptor;
  if (projected) verifyProjectedSeal(packet);
  else verifyPrimePacket(packet);
  // The reviewer process never sees the descriptor, so the broker supplies the owner it intends to exclude and
  // the writer refuses to sign for its own publication.
  const holder = packet.descriptor?.owner ?? owner;
  if (privateKey?.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private' || typeof holder !== 'string' ||
      typeof reviewer !== 'string' || !reviewer.trim() || reviewer === holder || route !== (packet.descriptor?.route ?? route)) throw Error('dream_prime_bad_reviewer');
  const issuedAt = clock();
  if (!Number.isSafeInteger(issuedAt)) throw Error('dream_prime_bad_clock');
  // v1 receipts (no binding field) stay acceptable for packets sealed under the legacy scheme only.
  const receipt = { v: 1, by: reviewer, route, seal: packet.seal, binding: bindingHash(packet), decision: 'approve', issuedAt };
  const signature = sign(null, Buffer.from(canonicalPrime(receipt)), privateKey).toString('base64');
  const file = receiptPath(approvalRoot, packet.seal);
  try {
    // 'wx' is atomic and refuses a concurrent duplicate; every field here is a pure function of the inputs, so
    // a collision is a retry of the same approval, never a second opinion.
    writeFileSync(file, JSON.stringify({ receipt, signature }) + '\n', { flag: 'wx', mode: 0o600, flush: !process.permission });
    return { seal: packet.seal, path: file, reused: false };
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  let stored;
  try { stored = JSON.parse(readFileSync(file, 'utf8')); } catch { throw Error('dream_prime_receipt_conflict'); }
  const prior = stored?.receipt;
  if (prior?.binding === receipt.binding && prior?.by === reviewer && prior?.route === receipt.route && prior?.seal === receipt.seal &&
      prior?.decision === 'approve' && prior?.v === 1 && typeof stored?.signature === 'string') {
    // Identical approval: keep the first signature (the reviewer verdict is the same) and report the reuse.
    return { seal: packet.seal, path: file, reused: true, issuedAt: prior.issuedAt };
  }
  throw Error('dream_prime_receipt_conflict');
}
