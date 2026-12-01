// hashPrime is only needed for the per-original source hashes below; seal math is re-derived locally.
import { assertPrimeBinding, hashPrime, primeBinding, sealPrimeFromProjection } from './source-dream-seal.js';

// ---------------------------------------------------------------------------
// The review child must see ONLY what it needs to judge the diff. This module
// is the single place that decides what crosses into that new context:
//   { seal, binding, diff, originals, route }
// Everything else - owner, epoch, evidence revision, draft digests, filesystem
// roots, keys, run bookkeeping - stays in the broker. A projection that carries
// an extra key is refused rather than silently trimmed, so a future field
// cannot leak by accident.
// ---------------------------------------------------------------------------
export const reviewContextKeys = Object.freeze(['binding', 'diff', 'originals', 'route', 'seal']);
const diffKeys = 'alias,content,qualifiers,type';
const originalKeys = 'content,id,title';

export function reviewContext(packet) {
  const binding = primeBinding(packet), diff = packet.diff ?? {};
  // The binding itself must reproduce the seal: a broker that recomposed the descriptor after sealing is caught
  // here, before anything crosses the process boundary.
  if (packet.seal !== sealPrimeFromProjection({ binding, diff: { type: diff.type, content: diff.content ?? null, alias: diff.alias ?? null, qualifiers: diff.qualifiers ?? null } })) throw Error('dream_prime_bad_seal');
  const projection = {
    seal: packet.seal,
    binding,
    diff: { type: diff.type, content: diff.content ?? null, alias: diff.alias ?? null, qualifiers: diff.qualifiers ?? null },
    originals: (packet.originals ?? []).map(row => ({ id: row.id, title: row.title ?? null, content: row.content })),
    route: packet.descriptor?.route,
  };
  return Object.freeze(projection);
}

// Refuse anything that is not exactly the allowed shape. Both the broker (before send) and the child
// (after receive) run this, so a compromised channel cannot widen the context either way.
export function assertReviewContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw Error('dream_prime_context_shape');
  const keys = Object.keys(context).sort();
  if (keys.length !== reviewContextKeys.length || keys.some((key, i) => key !== reviewContextKeys[i])) throw Error('dream_prime_context_shape');
  const diff = context.diff;
  if (!diff || typeof diff !== 'object' || Object.keys(diff).sort().join(',') !== diffKeys) throw Error('dream_prime_context_shape');
  if (!Array.isArray(context.originals) || !context.originals.length ||
      !context.originals.every(row => row && Object.keys(row).sort().join(',') === originalKeys && typeof row.id === 'string' && typeof row.content === 'string')) throw Error('dream_prime_context_shape');
  if (typeof context.route !== 'string' || !context.route) throw Error('dream_prime_context_shape');
  return context;
}

// Re-derive the seal from the projection alone. The child never receives the descriptor, yet it can still
// prove that the bytes it was handed are exactly the bytes the broker sealed.
export function verifyReviewContext(context) {
  assertReviewContext(context);
  const { binding, diff, seal } = context;
  const expected = sealPrimeFromProjection({ binding, diff: { type: diff.type, content: diff.content, alias: diff.alias, qualifiers: diff.qualifiers } });
  if (seal !== expected) throw Error('dream_prime_bad_seal');
  return context;
}

// A projection is only meaningful if its source hashes still describe the originals we are reviewing.
export function verifyContextOriginals(context) {
  verifyReviewContext(context);
  const hashes = context.binding?.sourceHashes ?? [];
  if (hashes.length !== context.originals.length || !context.originals.every((row, i) => hashPrime(row.content) === hashes[i])) throw Error('dream_prime_original_mismatch');
  return context;
}

export { assertPrimeBinding };
