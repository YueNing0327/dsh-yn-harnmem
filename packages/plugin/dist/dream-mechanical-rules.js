// Pinned loader for the A mechanical rules.
//
// Reads the validator's bytes ONCE, hashes exactly those bytes, compares them to
// the pin, and then executes the same buffer through a data: URL. Nothing is
// re-read between the check and the execution, so there is no TOCTOU window for
// a swap to land in; and because the module is only ever handed its own bytes,
// an edited validator fails closed instead of running.
//
// Every failure here is a hard failure. A missing pin, a placeholder digest, a
// byte mismatch, a rule-table drift and a configuration drift all throw: the
// mechanical lane never degrades to "run with the defaults".

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as pin from './dream-mechanical-pin.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const VALIDATOR_URL = () => new URL('validator.js', import.meta.resolve('@harnmem/core'));
const DATA_URL = 'data:text/javascript;base64,';

let cache = null;
/** Reads performed by this module. The TOCTOU claim is exactly "one per load". */
export const stats = { reads: 0 };

/**
 * Verify and execute one byte buffer. The buffer that is hashed is the buffer
 * that is imported: there is no path back to the filesystem here, so a swap on
 * disk after the hash cannot change what runs, and a byte that was not hashed
 * cannot execute.
 */
export async function loadFromBytes(bytes, expected) {
    const actual = sha(bytes);
    if (actual !== expected.VALIDATOR_SHA256) throw Error('validator bytes do not match the pin: ' + actual);
    const mod = await import(DATA_URL + Buffer.from(bytes).toString('base64'));
    if (mod.RULES_SHA256 !== expected.RULES_SHA256) throw Error('mechanical rule table does not match the pin: ' + mod.RULES_SHA256);
    const configDigest = mod.configDigest(pin.CONFIG);
    if (configDigest !== expected.CONFIG_DIGEST) throw Error('mechanical search configuration does not match the pin: ' + configDigest);
    const frozen = Object.freeze({
        validatorSha256: actual,
        rulesSha256: mod.RULES_SHA256,
        configDigest,
        config: pin.CONFIG,
        digestConfig: mod.configDigest,
        canonicalJSON: mod.canonicalJSON,
        maxItemsPerRun: mod.RULES.maxItemsPerRun,
        defaultAllowance: Object.freeze([...mod.RULES.defaultAllowance]),
        RULES: mod.RULES,
        parseSource: mod.parseSource,
        evaluate: mod.evaluate,
        projectIndex: mod.projectIndex,
        classOf: mod.classOf,
        isSymptom: mod.isSymptom,
        selfTest: mod.selfTest,
    });
    if (frozen.maxItemsPerRun !== pin.MAX_ITEMS_PER_RUN) throw Error('pinned batch ceiling drifted from the validator');
    if (JSON.stringify([...frozen.defaultAllowance]) !== JSON.stringify([...pin.DEFAULT_ALLOWANCE])) throw Error('pinned default allowance drifted from the validator');
    for (const name of ['parseSource', 'evaluate', 'projectIndex', 'classOf', 'isSymptom', 'selfTest', 'digestConfig', 'canonicalJSON']) {
        if (typeof frozen[name] !== 'function') throw Error('pinned validator is missing ' + name);
    }
    return frozen;
}

/**
 * Load the pinned validator.
 * @param {{fresh?: boolean}} [options] fresh forces a new read (tests only).
 */
export async function loadPinnedRules({ fresh = false } = {}) {
    if (cache && !fresh) return cache;
    const expected = pin.assertComplete(pin);
    const file = VALIDATOR_URL();
    if (!String(file).startsWith('file:')) throw Error('validator must be a local module');
    // Exactly one read per load. That single buffer is hashed and executed; there
    // is no second read that a swap could win.
    stats.reads += 1;
    const bytes = await fs.readFile(file);
    cache = await loadFromBytes(bytes, expected);
    return cache;
}

/** The digests that must be copied into the final cordis.patch.yml. */
export async function pinDigests() {
    const rules = await loadPinnedRules();
    return Object.freeze({ validator: rules.validatorSha256, rules: rules.rulesSha256, config: rules.configDigest });
}
export const pinIdentity = Object.freeze({ version: pin.PIN_VERSION, name: pin.PIN_NAME });
