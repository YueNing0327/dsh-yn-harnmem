/**
 * Trusted production hosts for the HarnMem source bridge and dream maintenance.
 *
 * These adapters never accept caller-supplied booleans: identity comes only from the
 * real DSH tool execution object (`exec.agent.session.id` plus its header), domain
 * grants come from an operator-provisioned trust document pinned by an independent
 * root (Ed25519 signature and/or a fixed SHA-256), and every read is additionally
 * gated by the publisher's own freshness check (`inner.isCurrent`) and, when
 * configured, an independent per-item live policy.
 *
 * Wiring requirements are deliberate: `inner.isCurrent(snapshot)` and the live
 * per-item policy must be supplied by the deployed runtime. Passing stubs only
 * exercises the code paths; it does not prove a production deployment.
 */

export type UnknownRecord = Record<string, unknown>;

/** Real DSH tool execution object (only `agent` is used). */
export interface ProductionExec {
  agent?: {
    session?: {
      id?: string;
      header?: {
        origin?: string;
        delegationDepth?: number;
        parentSession?: string;
        agentPreset?: string;
      };
    };
  };
  [key: string]: unknown;
}

/** Minted identity; opaque and only meaningful to the trust kernel that created it. */
export interface ProductionContext {
  readonly subject: string;
  readonly domain: string;
  readonly question: Record<string, never>;
}

export interface ProductionTrustOptions {
  /** Absolute path of the trust document. */
  file: string;
  /** Optional fixed SHA-256 of the raw file; part of the independent root. */
  sha256?: string;
  /** Optional Ed25519 public key (SPKI PEM) verifying the `{payload, signature}` envelope. */
  operatorPublicKey?: string;
  /**
   * Out-of-band CURRENT reference, read on every trust load (and every call once
   * loaded). Required for a signature-only root: a valid signature proves authorship,
   * not freshness, so a replayed older revision must not be accepted. Accepts a fixed
   * file SHA-256, or `{sha256?, authority?, epoch?}`; any mismatch stops service.
   */
  current?: () => string | {sha256?: string; authority?: string; epoch?: string};
  /** Clock used for expiry/revocation decisions; defaults to Date.now. Every mint, cache hit and per-item delivery re-reads it, and an invalid or throwing clock fails closed. */
  clock?: () => number;
}

export interface ProductionTrustDescription {
  trust: 'loaded' | 'unavailable';
  error?: string;
  file?: string;
  digest?: string;
  authorityDigest?: string;
  epoch?: string;
  domains?: string[];
  principals?: {kind: string; id: string; domain: string; subject: string; role: string; stage: boolean}[];
  /** `session` removes exactly that session; `preset` removes sessions matched only by that preset, never an explicit session grant or a child inheriting one. */
  revoked?: {kind: string; id: string}[];
  reviewers?: string[];
  evidence?: string | null;
  tickets?: string | null;
}

export interface ProductionTrust {
  /**
   * Minted context for this execution, or null when identity/authority is not current.
   * Contexts are partitioned per actual session id (authority, session, principal,
   * domain, subject, role, stage, sensitivity): two sessions matched by the same
   * preset never share a context or its question/audit handles, and an inherited
   * child is read-only.
   */
  context(exec: unknown): ProductionContext | null;
  /** Per-note/event authorization over the snapshot pinned for this context. */
  policy(context: ProductionContext, snapshot?: unknown, livePolicy?: (item: ProductionLiveItem) => unknown, fresh?: (snapshot: unknown) => boolean): unknown;
  pin(context: ProductionContext, inner: ProductionSnapshotSource): unknown;
  rebuildPin?(context: ProductionContext, inner: ProductionSnapshotSource): Promise<unknown>;
  canStage(context: ProductionContext): boolean;
  maintainer(context: ProductionContext): boolean;
  authorityEpoch(context: ProductionContext): string;
  evidenceRevision(context: ProductionContext): string;
  reviewSnapshot(context: ProductionContext, draft: unknown): unknown;
  writeGrant(context: ProductionContext, note: unknown, payload: unknown): {allowed: boolean; scope: string; sensitive: boolean; subjects: string[]};
  /**
   * Verifies a reviewer's Ed25519 ticket only. Ticket bytes are re-read against the
   * attachment's registered digest and the current authority digest on every cache
   * hit; an unpinned attachment is never cached. Any mismatch fails closed.
   */
  approval(context: ProductionContext, seal: string, descriptor: unknown): {approved: true; by: string; seal: string} | null;
  roleOf(context: ProductionContext): {role: string; subject: string; domain: string; sessionId: string; inheritedFrom: string | null} | null;
  describe(): ProductionTrustDescription;
  identityOf(exec: unknown): unknown;
  current(): unknown;
}

export type ProductionLiveItem =
  | {
      /** The note body itself, authorized separately from its evidence references. */
      kind: 'note';
      noteId: string;
      revision: string;
      domain: string;
      subject: string;
      context: ProductionContext;
      snapshot: unknown;
    }
  | {
      /** One evidence event cited by a note. */
      kind: 'event';
      session: string;
      seq: number;
      domain: string;
      subject: string;
      context: ProductionContext;
      snapshot: unknown;
    };

/** The publisher-side reader the adapter serves pinned bytes from. */
export interface ProductionSnapshotSource {
  pin(context: ProductionContext): unknown;
  /** Rebuild from committed sources, never from the previous cached pin. */
  rebuildPin?(context: ProductionContext): unknown | Promise<unknown>;
  /**
   * Required. Synchronous strict-true freshness: the snapshot must still be the
   * publisher's current projection, with its public control file, anchor, both
   * ledgers and evidence digests matching and its pin still held. Any other value
   * (false, undefined, a promise) stops the read.
   */
  isCurrent(snapshot: unknown): boolean;
  history?(snapshot: unknown, at: number): unknown;
  /**
   * Independent per-item authorization. Called as `policy(context, snapshot)`; it may
   * return a boolean, `{ok: true}`, or a predicate invoked with the live item. It is
   * intersected with the trust grants; it never replaces them. At least one of this or
   * `livePolicy` is required: without a current per-item authority the adapter refuses
   * to start, and a gate that is later removed denies rather than allows.
   */
  policy?(context: ProductionContext, snapshot: unknown): boolean | {ok: boolean} | ((item: ProductionLiveItem) => unknown);
  clock?(): number;
}

export interface ProductionSourceHost {
  context(exec: ProductionExec): ProductionContext | null;
  policy(context: ProductionContext): unknown;
  pin(context: ProductionContext): unknown;
  rebuildPin?(context: ProductionContext): Promise<unknown>;
  history(snapshot: unknown, at: number): unknown;
  maintainer(context: ProductionContext): boolean;
  maintenanceSurface: boolean;
  clock?: () => number;
  describe(): ProductionTrustDescription;
}

export interface ProductionMaintenanceHost {
  context(exec: ProductionExec): ProductionContext | null;
  canStage(context: ProductionContext): boolean;
  maintainer(context: ProductionContext): boolean;
  authorityEpoch(context: ProductionContext): string;
  evidenceRevision(context: ProductionContext): string;
  reviewSnapshot(context: ProductionContext, draft: unknown): unknown;
  writeGrant(context: ProductionContext, note: unknown, payload: unknown): {allowed: boolean; scope: string; sensitive: boolean; subjects: string[]};
  approval(context: ProductionContext, seal: string, descriptor: unknown): {approved: true; by: string; seal: string} | null;
  clock?: () => number;
  describe(): ProductionTrustDescription;
}

/** Canonical JSON (sorted keys, no whitespace) used for digests and signatures. */
export function canonicalJson(value: unknown): string;

export function createProductionTrust(options: ProductionTrustOptions): ProductionTrust;

export interface ProductionSourceHostOptions {
  trust: ProductionTrust;
  inner: ProductionSnapshotSource;
  /** Independent per-item authority; at least one of this or `inner.policy` is required. */
  livePolicy?: (item: ProductionLiveItem) => unknown;
  maintenanceSurface?: boolean;
  clock?: () => number;
}

export function createProductionSourceHost(options: ProductionSourceHostOptions): ProductionSourceHost;

export interface ProductionMaintenanceHostOptions {
  trust: ProductionTrust;
  clock?: () => number;
}

export function createProductionMaintenanceHost(options: ProductionMaintenanceHostOptions): ProductionMaintenanceHost;
