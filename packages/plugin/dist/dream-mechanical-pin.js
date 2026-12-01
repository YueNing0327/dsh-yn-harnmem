// Independent pin for the A mechanical lane.
//
// The A rules are only authorised while ALL of this binding holds:
//   1. the validator's own bytes hash to VALIDATOR_SHA256, and those exact bytes
//      are the ones executed (data: URL) — one read, one hash, one execution, so
//      there is no verify-then-load window to race;
//   2. the validator's rule table hashes to RULES_SHA256;
//   3. the search configuration A rebuilds derived indexes with hashes to
//      CONFIG_DIGEST, so the cache A rewrites is provably the same one the
//      reader would have built.
// The frozen review requires these digests to appear in the final
// cordis.patch.yml; the test suite prints them for exactly that copy step.
//
// This file is deliberately data: it imports nothing, performs no I/O, reads no
// clock and takes no decision. Editing it cannot widen authority; a missing,
// placeholder or unknown value is a hard failure, never a default.

export const PIN_VERSION = 1;
export const PIN_NAME = 'dream-mechanical-a';

/** SHA-256 of core/dist/validator.js, byte for byte. */
export const VALIDATOR_SHA256 = '5bb9e092bb432f1f7d440bff31fccfcf805541917bf565457fedec6068f01725';
/** SHA-256 of the validator's canonical rule table (RULES_SHA256). */
export const RULES_SHA256 = '1e36f24fc917252026b2f612c6dfd602912eb9e3e6d9afc0abea504363dde430';
/** SHA-256 of CONFIG as the validator projects it (configDigest(CONFIG)). */
export const CONFIG_DIGEST = 'fbb75a61ac5aeac703838ca3302b87cbc183d20d9052aa613b6f54d3314d45c7';
/** The search configuration A rebuilds derived indexes with. */
export const CONFIG = Object.freeze({
    retrieval: Object.freeze({
        fields: Object.freeze({ title: 3, description: 2, aliases: 1, tags: 2.5, entities: 2, body: 1 }),
        ttlDays: Object.freeze({}),
    }),
});
/** Hard stop for one mechanical run; the design freezes >20 items as a stop. */
export const MAX_ITEMS_PER_RUN = 20;
/** Only these are executable without a revision-bound host grant. */
export const DEFAULT_ALLOWANCE = Object.freeze(['validTo_expired']);

/** Fail closed: a placeholder or half-provisioned pin authorises nothing. */
export function assertComplete(pin) {
    const p = pin ?? {};
    if (p.PIN_VERSION !== PIN_VERSION) throw Error('pin version mismatch');
    if (p.PIN_NAME !== PIN_NAME) throw Error('pin name mismatch');
    for (const key of ['VALIDATOR_SHA256', 'RULES_SHA256', 'CONFIG_DIGEST']) {
        if (!/^[0-9a-f]{64}$/.test(String(p[key] ?? ''))) throw Error('pin is not provisioned: ' + key);
        if (/^0{64}$/.test(p[key])) throw Error('pin is a placeholder: ' + key);
    }
    return p;
}
