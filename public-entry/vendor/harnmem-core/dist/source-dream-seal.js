import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// A' seal v2. The seal must bind every byte a reviewer actually relied on, so
// it covers the draft identity, the composed diff AND the source hashes, not
// only the descriptor/diff pair. v1 seals stay verifiable (see verifyPrimePacket)
// so receipts written by an older broker keep their meaning during the rollout.
// ---------------------------------------------------------------------------
export const primeSealVersion = 'harnmem.dream.prime/2';
export const primeSealLegacy = 'harnmem.dream.prime/1';
export const legacySealField = 'legacySeal';

export function canonicalPrime(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalPrime).join(',') + ']';
  if (!value || typeof value !== 'object') throw Error('dream_prime_noncanonical');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalPrime(value[key])).join(',') + '}';
}
export const hashPrime = value => createHash('sha256').update(canonicalPrime(value)).digest('hex');
export const validSeal = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.length > 0 &&
  a.every((row, i) => Array.isArray(row) && Array.isArray(b[i]) && row.length === b[i].length && row.every((cell, j) => cell === b[i][j]));

// The binding is the reviewable projection of the packet: which draft, over which base, produced by which run,
// carrying which composed content, over which source hashes. Nothing volatile (clock, route, order) is here.
export function primeBinding(packet) {
  const d = packet?.descriptor, diff = packet?.diff;
  return {
    v: 2,
    domain: d?.domain,
    draftId: d?.draftId,
    draftDigest: d?.draftDigest,
    base: d?.base,
    runId: d?.runId,
    effect: d?.effect,
    type: diff?.type,
    contentHash: diff?.content === null || diff?.content === undefined ? null : hashPrime(diff.content),
    alias: diff?.alias === undefined ? null : diff.alias,
    sourceHashes: Array.isArray(packet?.originals) ? packet.originals.map(row => hashPrime(row?.content)) : [],
    originRevs: Array.isArray(d?.origins) ? d.origins.map(row => (Array.isArray(row) ? row[1] : null)) : [],
  };
}

export function assertPrimeBinding(packet) {
  const d = packet?.descriptor, diff = packet?.diff;
  if (!text(d?.draftId, 128) || !validSeal(d?.draftDigest) || !text(d?.runId, 120) || !validSeal(d?.effect)) throw Error('dream_prime_unbound_draft');
  if (typeof d?.base !== 'string' || !d.base) throw Error('dream_prime_unbound_base');
  if (!['near_merge','hot_rewrite','pending_merge','expiry_archive','alias'].includes(diff?.type)) throw Error('dream_prime_unbound_diff');
  if (diff.type === 'alias' ? !text(diff.alias, 160) : diff.alias !== null) throw Error('dream_prime_unbound_diff');
  if (['near_merge','hot_rewrite','pending_merge'].includes(diff.type) ? !text(diff.content, 70_000) : diff.content !== null) throw Error('dream_prime_unbound_diff');
  if (!Array.isArray(packet.originals) || !packet.originals.length || packet.originals.length > 8 ||
      !packet.originals.every(row => text(row?.id, 120) && typeof row?.content === 'string')) throw Error('dream_prime_unbound_originals');
  const binding = primeBinding(packet);
  if (!binding.sourceHashes.every(validSeal) || binding.sourceHashes.length !== packet.originals.length ||
      binding.originRevs.length !== packet.originals.length) throw Error('dream_prime_unbound_originals');
  if (packet.binding !== undefined && hashPrime(packet.binding) !== hashPrime(binding)) throw Error('dream_prime_binding_mismatch');
  return binding;
}

// Seal over (binding, diff). originals are covered through binding.sourceHashes, so a swapped body with a
// preserved hash list cannot ride along, and a re-flowed diff cannot keep the old seal.
export const sealPrimeFromProjection = ({ binding, diff } = {}) => hashPrime([primeSealVersion, binding, diff]);

export function sealPrime(packet) {
  const binding = assertPrimeBinding(packet);
  const diff = packet.diff;
  const content = diff.content === null || diff.content === undefined ? null : diff.content;
  // qualifiers travel with the diff: the reviewer must see the host's own preservation verdict, and a broker
  // that edits it (e.g. flips flags to []) invalidates the seal.
  return sealPrimeFromProjection({ binding, diff: { type: diff.type, content, alias: diff.alias ?? null, qualifiers: diff.qualifiers ?? null } });
}

// v1 sealed (descriptor, originals, diff) verbatim. A packet that kept a v1 seal has to reproduce it exactly,
// otherwise an old seal would keep validating content that was edited after the fact.
function legacyDigest(packet) {
  if (!Array.isArray(packet?.originals) || !packet.descriptor) throw Error('dream_prime_bad_seal');
  return hashPrime([primeSealLegacy, packet.descriptor, packet.originals, packet.diff]);
}

// The review child only has {seal, binding, diff, originals}. It must be able to prove those bytes are the sealed
// bytes without ever seeing a descriptor.
export function verifyProjectedSeal({ seal, binding, diff, originals } = {}) {
  if (!validSeal(seal) || !binding || !diff || !Array.isArray(originals) || !originals.length) throw Error('dream_prime_bad_seal');
  const hashes = binding.sourceHashes;
  if (!Array.isArray(hashes) || hashes.length !== originals.length || !originals.every((row, i) => hashPrime(row?.content) === hashes[i])) throw Error('dream_prime_bad_seal');
  const expected = sealPrimeFromProjection({ binding, diff: { type: diff.type, content: diff.content ?? null, alias: diff.alias ?? null, qualifiers: diff.qualifiers ?? null } });
  if (seal !== expected) throw Error('dream_prime_bad_seal');
  return { seal, binding, diff, originals };
}

export function verifyPrimePacket(packet) {
  if (!validSeal(packet?.seal)) throw Error('dream_prime_bad_seal');
  let current = null, legacy = null;
  try { current = sealPrime(packet); } catch { current = null; }
  if (current !== null && packet.seal === current) return packet;
  try { legacy = legacyDigest(packet); } catch { legacy = null; }
  if (legacy !== null && packet.seal === legacy && packet[legacySealField] === legacy) return packet;
  throw Error('dream_prime_bad_seal');
}
