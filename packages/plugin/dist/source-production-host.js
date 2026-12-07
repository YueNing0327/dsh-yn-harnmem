// R3 production trust adapter. Identity comes from the running harness only
// (exec.agent.session + its validated header); authority comes from an operator
// provisioned, digest-pinned trust document. Nothing here reads tool arguments,
// environment variables, paths from callers, or its own boolean callbacks: a
// context object is minted by this module, bound in a private WeakMap, and every
// authorization method rechecks that its binding is still the live trust epoch.
import {createHash, createPublicKey, verify as verifySignature} from 'node:crypto';
import {readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';

const TRUST_MAX_BYTES = 4 * 1024 * 1024;
const EVIDENCE_MAX_BYTES = 64 * 1024 * 1024;
const TICKETS_MAX_BYTES = 8 * 1024 * 1024;
const CONTEXT_CACHE_MAX = 256;
const TICKET_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LIST = 4096;
const ROLES = new Set(['maintainer', 'reader']);
const SCOPES = new Set(['user', 'shared', 'project']);
const PRINCIPAL_KEYS = new Set(['kind', 'id', 'domain', 'subject', 'role', 'stage', 'writeScopes', 'sensitive', 'subagents', 'expiresAt', 'label', 'subjects']);
const DOMAIN_KEYS = new Set(['generation', 'notes', 'events', 'project', 'sensitive']);
const PAYLOAD_KEYS = new Set(['version', 'epoch', 'generation', 'domains', 'principals', 'revoked', 'reviewers', 'evidence', 'tickets', 'comment']);
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/u,
];

const nonempty = value => typeof value === 'string' && value.length > 0;
const label = value => nonempty(value) && value.length <= 512;
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const has = (object, key) => Object.hasOwn(object, key);
const sha256hex = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw Error('production_host:' + message); };

function fileStamp(file) {
  try {
    const s = statSync(file, {bigint: true});
    return s.isFile() ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : null;
  } catch { return null; }
}

// Canonical JSON (sorted object keys) is the signed byte string for trust documents and tickets.
export function canonicalJson(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  fail('unsupported_canonical_value');
}

function ed25519Key(pem, where) {
  let key;
  try { key = createPublicKey({key: String(pem), format: 'pem'}); } catch { fail('invalid_public_key:' + where); }
  if (key.asymmetricKeyType !== 'ed25519') fail('invalid_public_key_type:' + where);
  return key;
}

function verifyEd25519(key, payload, signatureBase64, where) {
  if (typeof signatureBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64)) return false;
  try { return verifySignature(null, Buffer.from(canonicalJson(payload), 'utf8'), key, Buffer.from(signatureBase64, 'base64')) === true; }
  catch { return false; }
}

function pinnedBytes(file, max, where) {
  const real = realpathSync(file);
  const info = statSync(real);
  if (!info.isFile()) fail(where + '_not_file');
  if (info.size > max) fail(where + '_oversize');
  const bytes = readFileSync(real);
  return {real, bytes, digest: sha256hex(bytes), stamp: fileStamp(real)};
}

function inside(dir, rel, where) {
  if (!nonempty(rel) || isAbsolute(rel)) fail(where + '_path');
  const real = realpathSync(resolve(dir, rel));
  const rest = relative(dir, real);
  if (!rest || rest === '..' || rest.startsWith('..' + sep) || isAbsolute(rest) || !statSync(real).isFile()) fail(where + '_path');
  return real;
}

function stringList(value, where, {allowEmpty = true} = {}) {
  if (!Array.isArray(value) || value.length > MAX_LIST) fail(where + '_list');
  if (!allowEmpty && value.length === 0) fail(where + '_empty');
  for (const item of value) if (!label(item)) fail(where + '_entry');
  return [...value];
}

function validatePrincipal(row, index, domains) {
  if (!isPlainObject(row)) fail('principal_shape');
  for (const key of Object.keys(row)) if (!PRINCIPAL_KEYS.has(key)) fail('principal_unknown_key:' + key);
  if (!['session', 'preset'].includes(row.kind)) fail('principal_kind');
  if (!label(row.id)) fail('principal_id');
  if (!label(row.subject)) fail('principal_subject');
  if (!ROLES.has(row.role)) fail('principal_role');
  if (!nonempty(row.domain) || !has(domains, row.domain)) fail('principal_domain');
  const out = {kind: row.kind, id: row.id, subject: row.subject, domain: row.domain, role: row.role,
    stage: row.stage === true, writeScopes: [], sensitive: row.sensitive === true,
    subagents: row.subagents === undefined ? 'none' : row.subagents, expiresAt: null, label: row.label ?? row.id,
    subjects: []};
  if (!['none', 'read'].includes(out.subagents)) fail('principal_subagents');
  if (row.writeScopes !== undefined) {
    out.writeScopes = stringList(row.writeScopes, 'principal_write_scopes');
    for (const scope of out.writeScopes) if (!SCOPES.has(scope)) fail('principal_write_scope');
  }
  if (row.expiresAt !== undefined) {
    if (!Number.isSafeInteger(row.expiresAt) || row.expiresAt <= 0) fail('principal_expires');
    out.expiresAt = row.expiresAt;
  }
  if (row.subjects !== undefined) out.subjects = stringList(row.subjects, 'principal_subjects');
  if (row.label !== undefined && !label(row.label)) fail('principal_label');
  return {...out, index};
}

function validateDomain(name, row) {
  if (!nonempty(name) || name.length > 200) fail('domain_name');
  if (!isPlainObject(row)) fail('domain_shape');
  for (const key of Object.keys(row)) if (!DOMAIN_KEYS.has(key)) fail('domain_unknown_key:' + key);
  if (!nonempty(row.generation) || row.generation.length > 200) fail('domain_generation');
  const notes = row.notes ?? {};
  const events = row.events ?? {};
  const project = row.project ?? {};
  for (const [kind, part, keys] of [['notes', notes, ['allow', 'deny']], ['events', events, ['sessions']], ['project', project, ['denyPatterns']]]) {
    if (!isPlainObject(part)) fail('domain_' + kind);
    for (const key of Object.keys(part)) if (!keys.includes(key)) fail('domain_' + kind + '_unknown_key:' + key);
  }
  const out = {
    generation: row.generation,
    sensitive: row.sensitive === true,
    notes: {allow: stringList(notes.allow ?? ['*'], 'domain_notes_allow'), deny: stringList(notes.deny ?? [], 'domain_notes_deny')},
    events: {sessions: stringList(events.sessions ?? [], 'domain_events_sessions')},
    project: {denyPatterns: stringList(project.denyPatterns ?? [], 'domain_project_deny')},
  };
  for (const pattern of out.project.denyPatterns) { try { new RegExp(pattern, 'u'); } catch { fail('domain_project_pattern'); } }
  return out;
}

function validatePayload(payload) {
  if (!isPlainObject(payload)) fail('trust_payload');
  for (const key of Object.keys(payload)) if (!PAYLOAD_KEYS.has(key)) fail('trust_unknown_key:' + key);
  if (payload.version !== 1) fail('trust_version');
  if (!nonempty(payload.epoch) || payload.epoch.length > 200) fail('trust_epoch');
  if (!isPlainObject(payload.domains) || Object.keys(payload.domains).length === 0) fail('trust_domains');
  const domains = Object.fromEntries(Object.entries(payload.domains).map(([name, row]) => [name, validateDomain(name, row)]));
  if (!Array.isArray(payload.principals) || payload.principals.length > MAX_LIST) fail('trust_principals');
  const principals = payload.principals.map((row, index) => validatePrincipal(row, index, domains));
  const seen = new Set();
  for (const row of principals) {
    const key = row.kind + ':' + row.id;
    if (seen.has(key)) fail('trust_principal_duplicate:' + key);
    seen.add(key);
  }
  const revoked = [];
  for (const row of payload.revoked ?? []) {
    if (!isPlainObject(row)) fail('trust_revoked');
    for (const key of Object.keys(row)) if (!['kind', 'id', 'at', 'reason'].includes(key)) fail('trust_revoked_key:' + key);
    if (!['session', 'preset'].includes(row.kind) || !label(row.id)) fail('trust_revoked_entry');
    revoked.push({kind: row.kind, id: row.id});
  }
  const reviewers = {};
  for (const [name, pem] of Object.entries(payload.reviewers ?? {})) {
    if (!label(name)) fail('trust_reviewer_name');
    reviewers[name] = ed25519Key(pem, 'reviewer:' + name);
  }
  return {
    version: 1,
    epoch: payload.epoch,
    generation: payload.generation ?? null,
    domains,
    principals,
    revoked,
    reviewers,
    evidence: payload.evidence ?? null,
    tickets: payload.tickets ?? null,
  };
}

// Authority is everything that decides *who may do what*: identity, domain grants,
// revocation and reviewer keys. Evidence and ticket attachments are deliberately
// excluded, so rotating a review attachment keeps live contexts valid while any
// authority change mints a new trust object and kills every old context.
function authorityDigestOf(payload) {
  return sha256hex(Buffer.from(canonicalJson({
    version: payload.version,
    epoch: payload.epoch,
    domains: payload.domains,
    principals: payload.principals,
    revoked: payload.revoked ?? [],
    reviewers: payload.reviewers ?? {},
  }), 'utf8'));
}

function validateSource(spec, where, keys) {
  if (!isPlainObject(spec)) fail(where + '_spec');
  for (const key of Object.keys(spec)) if (!keys.includes(key)) fail(where + '_key:' + key);
  if (!nonempty(spec.file)) fail(where + '_file');
  if (spec.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(spec.sha256))) fail(where + '_sha256');
  return {file: spec.file, sha256: spec.sha256 ?? null};
}

export function createProductionTrust({file, sha256, operatorPublicKey, current, clock = Date.now} = {}) {
  if (!nonempty(file)) fail('trust_file_required');
  if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(sha256))) fail('trust_sha256');
  if (current !== undefined && typeof current !== 'function') fail('trust_current');
  if (typeof clock !== 'function') fail('trust_clock');
  const operatorKey = operatorPublicKey === undefined ? null : ed25519Key(operatorPublicKey, 'operator');
  // No independent trust root, no service: an unsigned, unpinned document could be swapped by
  // anything that can write the file, so the adapter refuses to start rather than trust it.
  if (!operatorKey && sha256 === undefined) fail('trust_root_required');
  // A signature proves authorship, not freshness: an older validly signed revision can be
  // replayed. With no fixed digest, the operator must hand in the expected current reference
  // out of band; otherwise the adapter refuses to start instead of accepting a rollback.
  if (operatorKey && sha256 === undefined && current === undefined) fail('trust_freshness_required');
  const realFile = realpathSync(file);
  const trustDir = dirname(realFile);
  let active = null;
  let activeStamp = null;
  let lastError = null;
  const cache = new Map();
  const records = new WeakMap();
  const pins = new WeakMap();
  const evidenceCache = new Map();
  const ticketsCache = new Map();

  // The out-of-band CURRENT reference: a fixed file digest, or an object naming the file
  // digest, authority digest and/or epoch. Reading it every time means a rollback to an
  // older-but-valid signature stops service as soon as the operator's current moves.
  function expectedCurrent() {
    if (current === undefined) return null;
    let raw;
    try { raw = current(); } catch { fail('trust_current_unavailable'); }
    if (typeof raw === 'string') {
      if (!/^[0-9a-f]{64}$/.test(raw)) fail('trust_current_shape');
      return {sha256: raw};
    }
    if (!isPlainObject(raw)) fail('trust_current_shape');
    const keys = Object.keys(raw);
    if (keys.length === 0 || keys.some(key => !['sha256', 'authority', 'epoch'].includes(key))) fail('trust_current_shape');
    return raw;
  }

  function assertCurrent(digest, authority, epoch) {
    const expect = expectedCurrent();
    if (!expect) return;
    if (expect.sha256 !== undefined && String(expect.sha256) !== digest) fail('trust_stale');
    if (expect.authority !== undefined && String(expect.authority) !== authority) fail('trust_stale');
    if (expect.epoch !== undefined && String(expect.epoch) !== String(epoch)) fail('trust_stale');
  }

  function readTrust() {
    const stamp = fileStamp(realFile);
    if (!stamp) fail('trust_missing');
    if (active && stamp === activeStamp) {
      assertCurrent(active.digest, active.authorityDigest, active.payload.epoch);
      return active;
    }
    const packed = pinnedBytes(realFile, TRUST_MAX_BYTES, 'trust');
    if (sha256 !== undefined && packed.digest !== sha256) fail('trust_digest_mismatch');
    let document;
    try { document = JSON.parse(packed.bytes.toString('utf8')); } catch { fail('trust_json'); }
    let payload;
    if (isPlainObject(document) && has(document, 'payload')) {
      for (const key of Object.keys(document)) if (!['payload', 'signature'].includes(key)) fail('trust_envelope_key:' + key);
      payload = document.payload;
      const signature = document.signature;
      if (!isPlainObject(signature)) fail('trust_signature_shape');
      for (const key of Object.keys(signature)) if (!['alg', 'by', 'value'].includes(key)) fail('trust_signature_key:' + key);
      if (signature.alg !== 'ed25519') fail('trust_signature_alg');
      if (!label(signature.by)) fail('trust_signature_by');
      if (!operatorKey) fail('trust_signature_unverifiable');
      if (!verifyEd25519(operatorKey, payload, signature.value, 'trust')) fail('trust_signature_invalid');
    } else {
      if (operatorKey) fail('trust_signature_required');
      payload = document;
    }
    const parsed = validatePayload(payload);
    const authority = authorityDigestOf(payload);
    assertCurrent(packed.digest, authority, parsed.epoch);
    activeStamp = stamp;
    lastError = null;
    if (active && active.authorityDigest === authority) {
      // Same authority, new attachment bytes: keep the object identity so contexts
      // minted before the edit stay live, but refresh the attachment specs.
      active.payload.evidence = parsed.evidence;
      active.payload.tickets = parsed.tickets;
      active.digest = packed.digest;
      return active;
    }
    active = {payload: parsed, digest: packed.digest, authorityDigest: authority, realFile, trustDir};
    return active;
  }

  // Construction fails loudly: a misconfigured trust document must never start serving.
  readTrust();

  function trustNow() {
    try {
      const trust = readTrust();
      return trust;
    } catch (error) {
      lastError = error;
      return null;
    }
  }

  function revokedKind(trust, kind, id) {
    return trust.payload.revoked.some(row => row.kind === kind && row.id === id);
  }

  function isRevoked(trust, id) {
    return revokedKind(trust, 'session', id);
  }

  // One trusted clock for every decision. A clock that throws, drifts below zero or
  // returns a non-integer is not a time source: callers must treat it as "no answer"
  // and fail closed rather than compare against NaN.
  function clockNow() {
    let value;
    try { value = clock(); } catch { return null; }
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  // A principal without an explicit expiry is unlimited; anything malformed counts as
  // expired. A cached context is re-checked against this on every single use.
  function expired(principal, now) {
    if (!principal || !has(principal, 'expiresAt')) return true;
    const at = principal.expiresAt;
    if (at === null) return false;
    if (!Number.isSafeInteger(at) || at <= 0) return true;
    return now >= at;
  }

  function principalFor(trust, identity, now) {
    const rows = trust.payload.principals;
    const own = rows.find(row => row.kind === 'session' && row.id === identity.id);
    let found = null;
    let inheritedFrom = null;
    if (own) found = own;
    else if (identity.subagent) {
      if (!identity.parentSession) return null;
      if (isRevoked(trust, identity.parentSession)) return null;
      const parent = rows.find(row => row.kind === 'session' && row.id === identity.parentSession);
      if (!parent || parent.subagents !== 'read') return null;
      found = {...parent, role: parent.role === 'maintainer' ? 'reader' : parent.role, stage: false, subjects: parent.subjects, writeScopes: []};
      inheritedFrom = parent.id;
    } else if (identity.agentPreset) {
      // A preset is only a grant while that exact preset is not revoked. An explicit
      // session row above is independent: revoking a preset never strips a session that
      // was authorized directly, and never touches any other session or preset.
      if (revokedKind(trust, 'preset', identity.agentPreset)) return null;
      const preset = rows.find(row => row.kind === 'preset' && row.id === identity.agentPreset);
      if (preset) found = preset;
    }
    if (!found) return null;
    if (found.expiresAt !== null && found.expiresAt <= now) return null;
    if (identity.subagent && found.role === 'maintainer' && inheritedFrom === null) {
      // An explicit child-session grant may carry maintainer; inheritance never does.
    }
    const domain = trust.payload.domains[found.domain];
    if (!domain) return null;
    return {
      id: found.kind + ':' + found.id,
      subject: found.subject,
      domain: found.domain,
      expiresAt: found.expiresAt,
      role: found.role,
      stage: found.stage === true,
      writeScopes: [...found.writeScopes],
      sensitive: found.sensitive === true,
      subjects: [...found.subjects],
      subagents: found.subagents,
      inheritedFrom,
      subagent: identity.subagent,
    };
  }

  function identityOf(exec) {
    const agent = isPlainObject(exec) ? exec.agent : undefined;
    if (!agent || typeof agent !== 'object') return null;
    const session = agent.session;
    const id = nonempty(session?.id) ? session.id : (nonempty(agent.id) ? agent.id : null);
    if (!id) return null;
    const header = isPlainObject(session?.header) ? session.header : null;
    const origin = header?.origin === 'subagent' ? 'subagent' : null;
    const delegationDepth = Number.isSafeInteger(header?.delegationDepth) ? header.delegationDepth : 0;
    const parentSession = nonempty(header?.parentSession) ? header.parentSession : null;
    const agentPreset = nonempty(header?.agentPreset) ? header.agentPreset : null;
    // DSH itself documents that parentSession alone does not classify a session as a subagent
    // (ordinary forks may retain it); origin/delegationDepth do.
    const subagent = origin === 'subagent' || delegationDepth > 0;
    return {id, origin, delegationDepth, parentSession, agentPreset, subagent};
  }

  function live(record) {
    const trust = trustNow();
    if (!trust || !record || record.trust !== trust) return null;
    const now = clockNow();
    if (now === null) return null;
    // Identity changes produce a new trust object, but a clock crossing expiry does not:
    // the same cached context must stop authorizing the moment its principal expires.
    if (expired(record.principal, now)) return null;
    return {record, trust};
  }

  function context(exec) {
    const now = clockNow();
    const trust = trustNow();
    if (!trust || now === null) return null;
    const identity = identityOf(exec);
    if (!identity) return null;
    if (isRevoked(trust, identity.id)) return null;
    const principal = principalFor(trust, identity, now);
    if (!principal) return null;
    // The cache key includes the actual session id: two sessions matched by the same
    // preset, or a child inheriting from its parent, share a principal but must never
    // share a context, its question object or its audit handles.
    const key = [trust.authorityDigest, identity.id, principal.id, principal.domain, principal.subject, principal.role, principal.stage ? '1' : '0', principal.sensitive ? '1' : '0'].join('\u0000');
    const cached = cache.get(key);
    if (cached) {
      const held = records.get(cached.c);
      if (held && held.trust === trust && !expired(held.principal, now)) return cached.c;
      cache.delete(key);
    }
    if (cache.size >= CONTEXT_CACHE_MAX) cache.clear();
    const c = Object.freeze({subject: principal.subject, domain: principal.domain, question: {}});
    records.set(c, {trust, principal, domain: trust.payload.domains[principal.domain], sessionId: identity.id, identity, mintedAt: now});
    cache.set(key, {c});
    return c;
  }

  function ruleMatches(rules, value) {
    for (const rule of rules) {
      if (rule === value) return true;
      if (rule === '*') return true;
      const at = rule.indexOf('*');
      if (at >= 0 && value.startsWith(rule.slice(0, at)) && value.endsWith(rule.slice(at + 1))) return true;
    }
    return false;
  }

  function noteAllowed(record, id) {
    const rules = record.domain.notes;
    if (ruleMatches(rules.deny, id)) return false;
    if (rules.allow.length === 0) return false;
    return ruleMatches(rules.allow, id);
  }

  function eventAllowed(record, session) {
    const list = record.domain.events.sessions;
    return list.includes('*') || list.includes(session);
  }

  // Per-item live authority. The item names exactly what is being served: a note body
  // (kind:'note', noteId/revision) or one evidence event (kind:'event', session/seq).
  // A missing or throwing authority denies: there is no default-allow path.
  function gate(live, record, item, c, snapshot) {
    if (typeof live !== 'function') return false;
    try {
      const verdict = live({...item, domain: c.domain, subject: record.principal.subject, context: c, snapshot});
      return verdict === true || (isPlainObject(verdict) && verdict.ok === true);
    } catch { return false; }
  }

  // Called as trust.policy(c, snapshot, livePolicy); the third argument is an optional
  // independent live policy, never the internal identity check.
  function policy(c, snapshot, livePolicy, fresh) {
    const state = live(records.get(c));
    if (!state) return null;
    const snapshot0 = snapshot ?? pins.get(c);
    if (!snapshot0) return null;
    // Freshness is not authorization: the pinned bytes must still be the publisher's
    // current projection (reader.isCurrent), otherwise no item is served from them.
    if (typeof fresh === 'function') {
      let current = false;
      try { current = fresh(snapshot0) === true; } catch { current = false; }
      if (!current) return null;
    }
    const {record, trust} = state;
    const domain = record.domain;
    return {
      epoch: [trust.payload.epoch, trust.authorityDigest.slice(0, 16)].join('#'),
      generation: snapshot0.generation,
      noteRevision: snapshot0.noteRevision,
      note(id) {
        // Re-check at delivery time, not only when the policy object was built.
        if (!live(records.get(c))) return null;
        if (!label(id) || !noteAllowed(record, id)) return null;
        const row = snapshot0.notes.get(id);
        if (!row || !label(row.revision) || row.domain !== c.domain || !isPlainObject(row.record)) return null;
        // The note body and its evidence references are authorized separately. A note is
        // served whole or not at all: there is no verifiable per-claim projection here, so
        // a body that cites any evidence this grant does not cover is withheld entirely
        // rather than trimmed down to the references that happen to pass.
        if (!gate(livePolicy, record, {kind: 'note', noteId: id, revision: row.revision}, c, snapshot0)) return null;
        const cited = Array.isArray(row.record.evidenceRefs) ? row.record.evidenceRefs : null;
        if (!cited) return null;
        const sidecar = snapshot0.sidecar?.get?.(id);
        const located = sidecar?.revision === row.revision && Array.isArray(sidecar.refs) ? sidecar.refs : [];
        const refs = new Set();
        for (const ref of cited) {
          if (!isPlainObject(ref) || !label(ref.session) || !Number.isSafeInteger(ref.seq)) return null;
          if (!eventAllowed(record, ref.session)) return null;
          const event = snapshot0.events.get(JSON.stringify([ref.session, ref.seq]));
          if (!event || !nonempty(event.fingerprint) || event.domain !== c.domain) return null;
          const mirror = located.find(x => x.session === ref.session && x.seq === ref.seq);
          if (!mirror || mirror.location !== 'located' || mirror.readability !== 'text' || mirror.fingerprint !== event.fingerprint) return null;
          if (!gate(livePolicy, record, {kind: 'event', session: ref.session, seq: ref.seq}, c, snapshot0)) return null;
          refs.add(JSON.stringify([ref.session, ref.seq]));
        }
        return {
          revision: row.revision,
          visible: true,
          active: row.record.status === 'active',
          sensitive: domain.sensitive === true || row.record.sensitive === true,
          allowSensitive: record.principal.sensitive === true,
          refs,
        };
      },
      event(session, seq) {
        if (!live(records.get(c))) return null;
        if (!label(session) || !Number.isSafeInteger(seq) || !eventAllowed(record, session)) return null;
        const row = snapshot0.events.get(JSON.stringify([session, seq]));
        if (!row || !nonempty(row.fingerprint) || row.domain !== c.domain) return null;
        if (!gate(livePolicy, record, {kind: 'event', session, seq}, c, snapshot0)) return null;
        // Cross-domain bytes are never delegated implicitly: they must arrive in this domain.
        return {
          allowed: true,
          domain: row.domain,
          sensitive: domain.sensitive === true || row.sensitive === true,
          allowSensitive: record.principal.sensitive === true,
          fingerprint: row.fingerprint,
          searchable: true,
          independentRead: true,
        };
      },
      project(text, meta) {
        if (!live(records.get(c))) return null;
        if (typeof text !== 'string') return null;
        for (const pattern of domain.project.denyPatterns) {
          let hit = false;
          try { hit = new RegExp(pattern, 'u').test(text); } catch { hit = true; }
          if (hit) return null;
        }
        return {text, redacted: false};
      },
    };
  }

  function acceptPin(c, inner, snapshot) {
    if (!live(records.get(c))) fail('pin_without_identity');
    if (!snapshot) return null;
    if (freshness(inner, snapshot) !== true) return null;
    pins.set(c, snapshot);
    return snapshot;
  }
  function pin(c, inner) {
    if (!live(records.get(c))) fail('pin_without_identity');
    if (typeof inner?.pin !== 'function') fail('pin_unavailable');
    pins.delete(c);
    return acceptPin(c, inner, inner.pin(c));
  }
  async function rebuildPin(c, inner) {
    if (!live(records.get(c))) fail('pin_without_identity');
    return acceptPin(c, inner, await inner.rebuildPin?.(c));
  }

  // Strict freshness: only an explicit synchronous true counts. A missing check, a
  // throw, a promise (unverifiable here) or any non-true value fails closed.
  function freshness(inner, snapshot) {
    if (!snapshot || typeof inner?.isCurrent !== 'function') return false;
    try { return inner.isCurrent(snapshot) === true; } catch { return false; }
  }

  function evidence(trust) {
    const spec = trust.payload.evidence;
    if (!spec) return null;
    const source = validateSource(spec, 'evidence', ['file', 'sha256']);
    let real;
    try { real = inside(trust.trustDir, source.file, 'evidence'); } catch { return null; }
    const stamp = fileStamp(real);
    if (!stamp) return null;
    const cached = evidenceCache.get(real);
    const expected = source.sha256 ? {stamp, digest: source.sha256} : null;
    if (cached && cached.stamp === stamp && expected && cached.digest === expected.digest) return cached;
    if (cached && cached.stamp === stamp && !expected) return cached;
    const packed = pinnedBytes(real, EVIDENCE_MAX_BYTES, 'evidence');
    if (source.sha256 && packed.digest !== source.sha256) return null;
    let body;
    try { body = JSON.parse(packed.bytes.toString('utf8')); } catch { return null; }
    if (!isPlainObject(body) || body.version !== 1) return null;
    if (!nonempty(body.domain) || !nonempty(body.generation) || !Number.isSafeInteger(body.asOf)) return null;
    if (!Array.isArray(body.events) || !Array.isArray(body.watermarks ?? [])) return null;
    const events = [];
    for (const row of body.events) {
      if (!isPlainObject(row) || !label(row.session) || !Number.isSafeInteger(row.seq) || !Number.isSafeInteger(row.time) || !Number.isSafeInteger(row.committedAt)) return null;
      if (!nonempty(row.fingerprint) || !nonempty(row.domain) || !nonempty(row.text)) return null;
      events.push({
        session: row.session, seq: row.seq, time: row.time, committedAt: row.committedAt,
        domain: row.domain, text: row.text, fingerprint: row.fingerprint,
        role: ['user', 'assistant'].includes(row.role) ? row.role : 'user',
        deleted: row.deleted === true, state: 'located',
      });
    }
    const marks = new Map();
    for (const pair of body.watermarks ?? []) {
      if (!Array.isArray(pair) || !label(pair[0]) || !Number.isSafeInteger(pair[1])) return null;
      marks.set(pair[0], pair[1]);
    }
    const reviews = [];
    for (const row of body.reviews ?? []) {
      if (!isPlainObject(row) || !label(row.reviewer) || !Number.isSafeInteger(row.checkedAt)) return null;
      reviews.push(row);
    }
    const omissions = [];
    for (const row of body.omissions ?? []) {
      if (!isPlainObject(row) || !label(row.session) || !Number.isSafeInteger(row.seq)) return null;
      omissions.push({session: row.session, seq: row.seq});
    }
    const record = {stamp, digest: packed.digest, domain: body.domain, generation: body.generation, asOf: body.asOf, events, watermarks: marks, reviews, omissions, neighbors: body.neighbors};
    if (evidenceCache.size >= 8) evidenceCache.clear();
    evidenceCache.set(real, record);
    return record;
  }

  function evidenceRevisionFor(record, trust) {
    const found = evidence(trust);
    if (!found || found.domain !== record.principal.domain) return '';
    const now = clockNow();
    if (now === null || found.asOf > now) return '';
    return 'sha256:' + found.digest;
  }

  function reviewSnapshot(c, draft) {
    const state = live(records.get(c));
    if (!state) return null;
    const {record, trust} = state;
    const found = evidence(trust);
    if (!found || found.domain !== c.domain) return null;
    const now = clockNow();
    if (now === null || found.asOf > now) return null;
    const revision = 'sha256:' + found.digest;
    if (record.principal.role !== 'maintainer') return null;
    if (!isPlainObject(draft) || !Number.isSafeInteger(draft.asOf) || draft.asOf > now) return null;
    const sources = found.events.filter(row => row.domain === c.domain).map(row => ({...row}));
    const byKey = new Map(sources.map(row => [JSON.stringify([row.session, row.seq]), row]));
    const authorize = ref => {
      if (!live(records.get(c))) return false;
      if (!isPlainObject(ref)) return false;
      if (ref.domain !== c.domain) return false;
      const row = byKey.get(JSON.stringify([ref.session, ref.seq]));
      return !!row && row.domain === c.domain && !row.deleted && nonempty(row.text);
    };
    const reviews = found.reviews
      .filter(row => label(row.reviewer) && has(trust.payload.reviewers, row.reviewer) && row.reviewer !== c.subject)
      .map(row => ({...row}));
    return {
      revision,
      domain: c.domain,
      generation: found.generation,
      watermarks: new Map(found.watermarks),
      sources,
      reviews,
      omissions: found.omissions.map(row => ({...row})),
      neighbors: found.neighbors,
      asOf: found.asOf,
      authorize,
    };
  }

  function sensitiveText(text) {
    return SECRET_PATTERNS.some(pattern => pattern.test(String(text)));
  }

  function writeGrant(c, note, plan) {
    const state = live(records.get(c));
    if (!state) return {allowed: false, scope: 'user', sensitive: false, subjects: []};
    const principal = state.record.principal;
    const denial = {allowed: false, scope: 'user', sensitive: false, subjects: []};
    if (principal.role !== 'maintainer') return denial;
    if (!isPlainObject(note) || !isPlainObject(note.claim) || !isPlainObject(plan)) return denial;
    const scope = note.claim.scope;
    if (!SCOPES.has(scope) || !principal.writeScopes.includes(scope)) return denial;
    const content = [String(plan.body ?? ''), ...(Array.isArray(note.claims) ? note.claims.map(claim => String(claim?.text ?? '')) : [])].join('\n');
    const needsSensitive = sensitiveText(content);
    if (needsSensitive && !principal.sensitive) return denial;
    const subjects = principal.subjects.length ? [...principal.subjects] : [];
    if (subjects.length === 0) return denial;
    for (const subject of subjects) if (!label(subject)) return denial;
    return {allowed: true, scope, sensitive: needsSensitive, subjects};
  }

  function tickets(trust) {
    const spec = trust.payload.tickets;
    if (!spec) return [];
    const source = validateSource(spec, 'tickets', ['file', 'sha256']);
    let real;
    try { real = inside(trust.trustDir, source.file, 'tickets'); } catch { return []; }
    const stamp = fileStamp(real);
    if (!stamp) return [];
    // A cache hit is evidence only for the exact expectations it was verified under: the
    // same file stamp, the digest this trust attachment currently registers and the
    // current authority. A registration change must re-read and re-verify, never reuse
    // rows or expectations from an earlier pin; an unpinned attachment is never cached.
    const cached = ticketsCache.get(real);
    if (cached && source.sha256 && cached.stamp === stamp && cached.digest === source.sha256 && cached.authority === trust.authorityDigest) {
      return cached.rows;
    }
    const packed = pinnedBytes(real, TICKETS_MAX_BYTES, 'tickets');
    if (source.sha256 && packed.digest !== source.sha256) {
      ticketsCache.delete(real);
      return [];
    }
    let body;
    try { body = JSON.parse(packed.bytes.toString('utf8')); } catch { return []; }
    const rows = Array.isArray(body) ? body : (isPlainObject(body) && Array.isArray(body.tickets) ? body.tickets : null);
    if (!rows) return [];
    // Without a registered digest there is no evidence that a cached row set still
    // matches this attachment, so nothing is remembered for it.
    if (!source.sha256) return rows;
    if (ticketsCache.size >= 8) ticketsCache.clear();
    ticketsCache.set(real, {stamp, digest: packed.digest, authority: trust.authorityDigest, rows});
    return rows;
  }

  function approval(c, seal, descriptor) {
    const state = live(records.get(c));
    if (!state) return null;
    const {record, trust} = state;
    if (record.principal.role !== 'maintainer') return null;
    if (!label(seal) || !isPlainObject(descriptor)) return null;
    const now = clockNow();
    if (now === null) return null;
    for (const entry of tickets(trust)) {
      if (!isPlainObject(entry) || !isPlainObject(entry.payload)) continue;
      const payload = entry.payload;
      if (!label(entry.by) || !has(trust.payload.reviewers, entry.by)) continue;
      if (!['ed25519', undefined].includes(entry.alg)) continue;
      if (!verifyEd25519(trust.payload.reviewers[entry.by], payload, entry.value, 'ticket:' + entry.by)) continue;
      if (payload.seal !== seal || payload.by !== entry.by) continue;
      if (!label(payload.by) || payload.by === c.subject) continue;
      // The draft owner is named for the reviewer's benefit; the binding check that the
      // approver differs from the owner is enforced by the maintenance workflow itself.
      if (payload.owner !== undefined && !label(payload.owner)) continue;
      if (payload.domain !== descriptor.domain || payload.draftId !== descriptor.draftId) continue;
      if (payload.epoch !== descriptor.epoch || payload.evidence !== descriptor.evidence || payload.archive !== descriptor.archive) continue;
      if (!Number.isSafeInteger(payload.issuedAt) || payload.issuedAt > now) continue;
      if (!Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= now) continue;
      if (payload.expiresAt - payload.issuedAt > TICKET_MAX_TTL_MS) continue;
      return {approved: true, by: payload.by, seal};
    }
    return null;
  }

  function roleOf(c) {
    const state = live(records.get(c));
    return state ? {role: state.record.principal.role, subject: state.record.principal.subject, domain: c.domain, sessionId: state.record.sessionId, inheritedFrom: state.record.principal.inheritedFrom} : null;
  }

  function describe() {
    const trust = trustNow();
    if (!trust) return {trust: 'unavailable', error: lastError ? String(lastError.message) : 'trust_unavailable'};
    return {
      trust: 'loaded',
      file: realFile,
      digest: trust.digest,
      authorityDigest: trust.authorityDigest,
      epoch: trust.payload.epoch,
      domains: Object.keys(trust.payload.domains),
      principals: trust.payload.principals.map(row => ({kind: row.kind, id: row.id, domain: row.domain, subject: row.subject, role: row.role, stage: row.stage})),
      revoked: trust.payload.revoked.map(row => ({kind: row.kind, id: row.id})),
      reviewers: Object.keys(trust.payload.reviewers),
      evidence: trust.payload.evidence ? evidence(trust)?.digest ?? null : null,
      tickets: trust.payload.tickets ? trust.payload.tickets.file : null,
    };
  }

  return {
    file: realFile,
    context,
    policy,
    pin,
    rebuildPin,
    history: null,
    canStage: c => live(records.get(c))?.record.principal.stage === true && live(records.get(c))?.record.principal.role === 'maintainer',
    maintainer: c => live(records.get(c))?.record.principal.role === 'maintainer',
    authorityEpoch: c => { const state = live(records.get(c)); return state ? String(state.trust.payload.epoch) : ''; },
    evidenceRevision: c => { const state = live(records.get(c)); return state ? evidenceRevisionFor(state.record, state.trust) : ''; },
    reviewSnapshot,
    writeGrant,
    approval,
    roleOf,
    describe,
    identityOf,
    current: () => trustNow(),
  };
}

// Read path: the adapter supplies the trusted context and the current policy; the
// pinned bytes still come from an independently configured offline host.
export function createProductionSourceHost({trust, inner, livePolicy, maintenanceSurface = true, clock} = {}) {
  if (!trust || typeof trust.context !== 'function') fail('trust_kernel_required');
  if (!inner || typeof inner.pin !== 'function') fail('inner_host_required');
  // Without the publisher's freshness check there is no way to tell a current projection
  // from a stale cached one, so the adapter refuses to start rather than serve blind.
  if (typeof inner.isCurrent !== 'function') fail('inner_freshness_required');
  // Without an independent, current per-item authority the trust document's static grants
  // cannot revoke an already-issued pin, so there is nothing to serve safely.
  const configuredLive = typeof livePolicy === 'function';
  const configuredInner = typeof inner.policy === 'function';
  if (!configuredLive && !configuredInner) fail('live_authorization_required');

  const fresh = snapshot => {
    try { return inner.isCurrent(snapshot) === true; } catch { return false; }
  };
  // Independent per-item authorization. livePolicy(item) is the documented hook; when the
  // anchored reader exposes inner.policy(c, snapshot) it is intersected too: a boolean,
  // {ok:true}, or a returned predicate must allow the item, never merely abstain.
  const innerGate = item => {
    let verdict;
    try { verdict = inner.policy(item.context, item.snapshot); } catch { return false; }
    if (typeof verdict === 'function') {
      let row;
      try { row = verdict(item); } catch { return false; }
      return row === true || (isPlainObject(row) && row.ok === true);
    }
    return verdict === true || (isPlainObject(verdict) && verdict.ok === true);
  };
  // Every request consults the very authority configured at construction. A gate that was
  // configured and is later removed fails closed; an empty set is never an allow.
  const live = item => {
    const gates = [];
    if (configuredLive) {
      if (typeof livePolicy !== 'function') return false;
      gates.push(livePolicy);
    }
    if (configuredInner) {
      if (typeof inner.policy !== 'function') return false;
      gates.push(innerGate);
    }
    if (gates.length === 0) return false;
    for (const fn of gates) {
      let verdict;
      try { verdict = fn(item); } catch { return false; }
      if (verdict !== true && !(isPlainObject(verdict) && verdict.ok === true)) return false;
    }
    return true;
  };

  return {
    context: trust.context,
    // Freshness is re-checked on every policy call, including the bridge's pre-send
    // refresh; live (when configured) is intersected item by item and never replaces
    // the identity grants in the trust document.
    policy: c => trust.policy(c, undefined, live, fresh),
    pin: c => trust.pin(c, inner),
    ...(typeof inner.rebuildPin === 'function' && typeof trust.rebuildPin === 'function' ? {rebuildPin:c=>trust.rebuildPin(c,inner)} : {}),
    history: (snapshot, at) => (typeof inner.history === 'function' ? inner.history(snapshot, at) : snapshot?.watermarks),
    maintainer: trust.maintainer,
    maintenanceSurface,
    clock: clock ?? inner.clock,
    describe: trust.describe,
  };
}

// Maintenance path: identity, review evidence and approval tickets all come from
// operator provisioned files; nothing is passed in as a boolean by the caller.
export function createProductionMaintenanceHost({trust, clock} = {}) {
  if (!trust || typeof trust.context !== 'function') fail('trust_kernel_required');
  const surface = {
    context: trust.context,
    canStage: trust.canStage,
    maintainer: trust.maintainer,
    authorityEpoch: trust.authorityEpoch,
    evidenceRevision: trust.evidenceRevision,
    reviewSnapshot: trust.reviewSnapshot,
    writeGrant: trust.writeGrant,
    approval: trust.approval,
    clock: clock ?? trust.clock,
    describe: trust.describe,
  };
  return surface;
}
