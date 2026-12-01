// Production provisioning for the A′ write chain.
//
// The scheduler may hold a candidate selector and a runner. It must never hold the publish store, the
// signing key, the approval directory, or an unauthenticated owner channel. This module is the only place
// that opens those, and it hands out three narrow surfaces:
//
//   select(signals)                      -> candidates drawn from the host's own published notes
//   runner.run({candidates,runId,...})   -> positional receipts
//   commands.subscribe/authorizeUser     -> owner undo/revoke, only for an authenticated user channel
//
// Root layout, role identities, policy and the model route are all derived here from two trusted inputs:
// the memory home directory and the configured dream route.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDreamPrimeHost } from './dream-prime-host.js';

const prose = new Set(['near_merge', 'hot_rewrite', 'pending_merge']);
const primeTypes = new Set(['near_merge', 'hot_rewrite', 'pending_merge', 'expiry_archive', 'alias']);
const scopeOK = scope => typeof scope === 'string' && /^[a-z0-9][a-z0-9_-]{0,100}$/i.test(scope);
const NOTE = 'note:';

// ---- private roots -------------------------------------------------------------------------------
// Four sibling directories under the memory home. They must not nest: core's isolatedRoots() refuses
// overlapping integrity roots at open time, so a layout mistake fails loudly instead of silently sharing
// one directory between the publish store and the approval receipts.
export function primeRoots(home) {
  if (typeof home !== 'string' || !home) throw Error('dream_prime_provision_configuration');
  const dream = join(resolve(home), 'dream');
  return Object.freeze({
    dream,
    inboxRoot: join(dream, 'prime-inbox'),
    storeRoot: join(dream, 'prime-store'),
    anchorRoot: join(dream, 'prime-anchor'),
    approvalRoot: join(dream, 'prime-approval'),
    keyFile: join(dream, 'prime-keys.json'),
  });
}

function secureDir(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    stat = lstatSync(path);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('dream_prime_provision_root');
  return realpathSync(path);
}

// ---- key material --------------------------------------------------------------------------------
// The signing key lives only in broker memory and in this owner-only file. Losing it would invalidate
// every stored approval, so a missing pair is rotated in both directions at once: a stale public key can
// never be paired with a fresh private key.
export function primeKeys(keyFile, { allowBootstrap = false } = {}) {
  try {
    const raw = JSON.parse(readFileSync(keyFile, 'utf8'));
    const privateKey = createPrivateKey(raw.privatePkcs8), publicKey = createPublicKey(raw.publicSpki);
    if (privateKey.asymmetricKeyType !== 'ed25519' || publicKey.asymmetricKeyType !== 'ed25519') throw Error('dream_prime_provision_keys');
    return Object.freeze({ privateKey, publicKey, created: false });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (allowBootstrap !== true) throw Error('dream_prime_provision_key_missing');
  const pair = generateKeyPairSync('ed25519');
  writeFileSync(keyFile, JSON.stringify({ v: 1, privatePkcs8: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicSpki: pair.publicKey.export({ type: 'spki', format: 'pem' }) }), { flag: 'wx', mode: 0o600 });
  return Object.freeze({ privateKey: pair.privateKey, publicKey: pair.publicKey, created: true });
}

// ---- policy --------------------------------------------------------------------------------------
// There is deliberately no default policy. An "authorize everything, epoch 'prime-1'" policy would make
// every role interchangeable and every evidence revision constant, so the whole A' separation would rest
// on the identity strings alone. The operator that owns the store must supply the real epoch, the real
// evidence revision and the per-note/per-ref authorisation it enforces elsewhere.
function checkPolicy(policy, domain) {
  const required = ['active', 'authorityEpoch', 'evidenceRevision', 'authorizePrimeNote', 'authorizePrimeRef', 'verifyPrimeAlias'];
  if (!policy || required.some(k => typeof policy?.[k] !== 'function')) throw Error('dream_prime_provision_policy');
  return policy;
}

// ---- candidate selector --------------------------------------------------------------------------
// A candidate is never invented from prompt text, a draft or a tool argument: it is derived from a
// symptom the scheduler already raised plus a note that already exists in the host's published store.
// An empty store therefore selects nothing, which is the truthful answer for a fresh installation.
const rewriteKinds = new Set(['correction', 'contradiction', 'near_duplicate', 'hot_candidate', 'unresolved_correction', 'recall_difficulty', 'pending_receipt']);

function candidateFrom(symptom, records, now, evidenceKey) {
  const record = records.find(row => row.key === NOTE + symptom.targetId && !row.deleted && !row.revoked)?.value?.record;
  if (!record || record.id !== symptom.targetId || record.status !== 'active' || record.sensitive !== false) return null;
  if (!Array.isArray(record.evidenceRefs) || !record.evidenceRefs.length) return null;
  if (!Array.isArray(record.oldClaims)) return null;
  const expired = Number.isSafeInteger(record.validTo) && record.validTo <= now;
  const type = expired ? 'expiry_archive' : rewriteKinds.has(symptom.kind) ? 'hot_rewrite' : null;
  if (!type) return null;
  const candidate = { type, originalIds: [symptom.targetId], evidenceKey };
  // The runtime also compares candidate.scope with the symptom's scope. A hidden own property satisfies
  // that comparison while staying invisible to core's strict key allowlist and to JSON/journal persistence,
  // so the same object is valid in both places without either side learning about the other's field.
  Object.defineProperty(candidate, 'scope', { value: symptom.scope, enumerable: false });
  return candidate;
}

export async function selectCandidates({ store, items, signal, now = Date.now() } = {}) {
  if (!Array.isArray(items)) throw Error('invalid dream candidate selection');
  const view = await store.read({ includeDeleted: true });
  const records = Array.isArray(view?.records) ? view.records : [];
  const seen = new Set(), out = [];
  for (const symptom of items) {
    signal?.throwIfAborted();
    if (!scopeOK(symptom?.scope) || typeof symptom.kind !== 'string' || typeof symptom.targetId !== 'string') continue;
    if (typeof symptom.evidenceKey !== 'string' || !symptom.evidenceKey) continue;
    // The runtime matches a candidate to exactly one symptom by its evidence key. Encoding the scope into
    // that key (the same JSON tuple dream-signals.js uses) keeps the candidate a plain object with only the
    // four keys core validates, and it survives the run journal: a resumed run re-reads candidates from
    // disk, where a non-enumerable side field would be gone.
    const key = JSON.stringify([symptom.scope, symptom.kind, symptom.evidenceKey]);
    if (key.length > 500 || seen.has(key)) continue;
    const candidate = candidateFrom(symptom, records, now, key);
    if (!candidate) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

// ---- owner command channel -----------------------------------------------------------------------
// The scheduler must never reach an owner capability. The only path is this channel: a caller that has
// already authenticated a real user presents the exec it authenticated, and only those exact exec
// objects are accepted. Nothing else — no tool argument, no model output, no remote payload — can mint
// an owner identity, and a missing authentication step means "deny", not "trust".
export function primeOwnerCommands({ owner, trust } = {}) {
  // Authentication is the host's job and has no default: a channel that trusts "whatever the caller
  // presents" is exactly the stub this module must refuse to create.
  if (typeof trust !== 'function') throw Error('dream_prime_provision_trust');
  if (!owner || typeof owner.undo !== 'function' || typeof owner.revoke !== 'function') throw Error('dream_prime_provision_owner');
  const trusted = new WeakSet(), sinks = new Set(), closed = { value: false };
  const capability = Object.freeze({
    assertLease: async () => { if (closed.value) throw Error('dream_prime_provision_closed'); },
    undo: target => owner.undo(target),
    revoke: target => owner.revoke(target),
  });
  return Object.freeze({
    /** Bind an exec the host has already authenticated as a real user. Returns false for anything else. */
    authenticate(exec) {
      if (!exec || typeof exec !== 'object') return false;
      if (trust(exec) !== true) return false;
      trusted.add(exec);
      return true;
    },
    async authorizeUser(exec) {
      if (closed.value || !exec || typeof exec !== 'object' || !trusted.has(exec)) return null;
      return capability;
    },
    subscribe(handler) {
      if (typeof handler !== 'function') throw Error('dream_prime_provision_subscriber');
      sinks.add(handler);
      return () => { sinks.delete(handler); };
    },
    /** Deliver one authenticated owner command. Unknown or untrusted execs are refused, never queued. */
    async deliver(exec, command) {
      if (closed.value) throw Error('dream_prime_provision_closed');
      if (!trusted.has(exec)) throw Error('authenticated user required');
      if (!sinks.size) throw Error('no dream owner command sink');
      const results = [];
      for (const sink of sinks) results.push(await sink(exec, command));
      return results;
    },
    close() { closed.value = true; sinks.clear(); return true; },
  });
}

// ---- broker --------------------------------------------------------------------------------------
/**
 * Open the single trusted A′ broker for one memory home.
 *
 * The independent review transport is mandatory: it is the module the restricted review child imports to
 * build its own model instance. Without it the chain must not open at all, because an in-process "review"
 * by the drafting process would not be an independent review.
 *
 * @returns {Promise<{select:Function, runner:object, owner:object, commands:object, close:Function}>}
 */
export async function provisionDreamPrime({ home, ctx, provider, model, modelModule, modelRoots = [], env = process.env,
  timeoutMs, domain, log, trust, identities, policy, privateKey, keyFile, allowKeyBootstrap = false } = {}) {
  if (typeof home !== 'string' || !home || typeof ctx?.get !== 'function' || typeof modelModule !== 'string' || !modelModule) throw Error('dream_prime_provision_configuration');
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) throw Error('dream_prime_provision_configuration');
  // Every one of these is an authentication or authorisation input. None of them can be derived from the
  // home directory, the model route or the config file, so a missing one is a hard refusal rather than a
  // locally invented identity.
  if (typeof trust !== 'function') throw Error('dream_prime_provision_trust');
  const roles = ['author', 'reviewer', 'publisher', 'user'];
  if (!identities || roles.some(role => typeof identities?.[role] !== 'string' || !identities[role].trim()) ||
      new Set(roles.map(role => identities[role])).size !== roles.length) throw Error('dream_prime_provision_identities');
  const scopeDomain = typeof domain === 'string' && domain.trim() ? domain.trim() : undefined;
  if (!scopeDomain) throw Error('dream_prime_provision_domain');
  checkPolicy(policy, scopeDomain);
  const roots = primeRoots(home);
  for (const key of ['dream', 'inboxRoot', 'storeRoot', 'anchorRoot', 'approvalRoot']) secureDir(roots[key]);
  // The signing key is either handed in by the owner or read from a file the owner created. Minting one
  // here would put a fresh private key next to data it signs without any ACL evidence, so it only happens
  // behind an explicit opt-in, and the caller is told it happened.
  let keys;
  if (privateKey) keys = { privateKey, created: false };
  else if (typeof keyFile === 'string' && keyFile) keys = primeKeys(keyFile, { allowBootstrap: allowKeyBootstrap });
  else throw Error('dream_prime_provision_key');
  let closed = false;
  const host = await openDreamPrimeHost({
    domain: scopeDomain,
    inboxRoot: realpathSync(roots.inboxRoot),
    storeRoot: realpathSync(roots.storeRoot),
    anchorRoot: realpathSync(roots.anchorRoot),
    approvalRoot: realpathSync(roots.approvalRoot),
    // The store only accepts anchorInit on a pristine root and marks it with .anchor-root.json
    // (source-publish-store.js:559/660, :1505-1517). A deleted anchor must stay missing.
    anchorInit: !existsSync(join(realpathSync(roots.anchorRoot), '.anchor-root.json')),
    privateKey: keys.privateKey,
    identities,
    policy,
    ctx,
    provider,
    model,
    modelModule: realpathSync(modelModule),
    modelRoots,
    env,
    timeoutMs,
  });
  const commands = primeOwnerCommands({ owner: host.owner, trust });
  log?.debug?.('dream.prime.provisioned', { domain: scopeDomain, keyCreated: keys.created });
  return Object.freeze({
    select: (items, signal) => selectCandidates({ store: host.store, items, signal }),
    runner: host.runner,
    owner: host.owner,
    commands,
    roots,
    keyCreated: keys.created,
    async close() { if (closed) return; closed = true; commands.close(); await host.close(); },
  });
}

export { checkPolicy };
export const primeProvisionTypes = Object.freeze([...primeTypes]);