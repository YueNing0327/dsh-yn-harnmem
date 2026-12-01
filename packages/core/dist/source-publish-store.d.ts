/**
 * source-publish-store — R3 immutable generation publish store (types).
 *
 * Contract summary: all writers go through one cross-process serial commit
 * queue with expected head (gen + digest) CAS; each publish creates an
 * immutable generation directory, journaled and fsynced before the atomic
 * CURRENT pointer switch; readers can pin a generation so GC cannot reclaim it
 * mid-read; revocations and deletions are independent append-only ledgers that
 * cover every generation, so a rollback can never restore them; rollback
 * publishes a NEW compensating generation and never rewinds CURRENT.
 */

export const STORE_VERSION: 1;
export const GENESIS_GEN: 0;
export const GENESIS_DIGEST: string;
export const GENESIS_CREATED_AT: string;
export const ERROR_CODES: Readonly<Record<string, string>>;

export type ErrorCode =
    | 'E_INVALID_ARG'
    | 'E_STORE_CORRUPT'
    | 'E_GEN_MISSING'
    | 'E_REVISION_CONFLICT'
    | 'E_REVOCATION_CONFLICT'
    | 'E_GUARD_REJECTED'
    | 'E_REVOKED'
    | 'E_ROLLBACK_DIRTY'
    | 'E_RESURRECT_FORBIDDEN'
    | 'E_NAMESPACE_MISMATCH'
    | 'E_PIN_NOT_FOUND'
    | 'E_PIN_EXPIRED'
    | 'E_LOCK_TIMEOUT'
    | 'E_CLOSED'
    | 'E_ANCHOR_REQUIRED'
    | 'E_ANCHOR_ROOT_MISSING'
    | 'E_ANCHOR_MISSING'
    | 'E_ANCHOR_CORRUPT'
    | 'E_ANCHOR_MISMATCH'
    | 'E_ANCHOR_ROLLBACK'
    | 'E_ANCHOR_UNCONFIRMED'
    | 'E_ANCHOR_INTENT_CONFLICT'
    | 'E_ANCHOR_INSIDE_STORE'
    | 'E_ANCHOR_LINK_MISMATCH'
    | 'E_ANCHOR_SEAL_FAILED'
    | 'E_ADOPT_CONFIRM_REQUIRED'
    | 'E_ADOPT_EVIDENCE_REQUIRED'
    | 'E_ADOPT_EVIDENCE_MISMATCH';

export class PublishError extends Error {
    constructor(code: ErrorCode | string, message: string, details?: unknown);
    readonly name: 'PublishError';
    code: ErrorCode | string;
    details: unknown;
}

export function isPublishError(err: unknown, code?: string): err is PublishError;

export interface PublishStoreOptions {
    /** Absolute or relative directory owned by this store. Created if missing. */
    root: string;
    namespace?: string;
    /** Default writer id recorded in manifests (opaque; do not embed host/user paths). */
    writer?: string;
    /** Cross-process lock wait budget; default 15000 ms. */
    lockTimeoutMs?: number;
    /** Generations always retained besides CURRENT and live pins; default 8. */
    keepGenerations?: number;
    /** Default pin TTL; default 300000 ms. */
    pinDefaultTtlMs?: number;
    /**
     * Trusted anchor root: an EXISTING absolute directory in a different protected root.
     * It must not equal, contain or live inside the store root (E_ANCHOR_INSIDE_STORE).
     * Optional only for explicit testOnlyUnanchored stores; otherwise E_ANCHOR_REQUIRED.
     */
    anchorRoot?: string;
    /** Brand-new store bootstrap: writes .anchor-root.json + anchor.json, then genesis, then seals gen 0. */
    anchorInit?: boolean;
    /**
     * Deliberately re-adopt a legacy store that never had an anchor (migration only).
     * Requires anchorAdoptConfirm AND anchorAdoptExpectation: the out-of-band evidence is the only
     * trusted description of the store, and it is matched exactly against what is on disk.
     * A root that was already initialized (a lingering .anchor-root.json or publish intent) is
     * NEVER re-adopted: that is E_ANCHOR_MISSING with reason 'anchor-file-missing' /
     * 'anchor-root-initialized'. Ordinary production start never auto-adopts.
     */
    anchorAdoptExisting?: boolean;
    /** Literal confirmation string required by anchorAdoptExisting (necessary, not sufficient). */
    anchorAdoptConfirm?: 'ADOPT-EXISTING-STORE';
    /**
     * Out-of-band adoption evidence captured from the legacy store BEFORE it was copied/migrated:
     * exact head gen/digest plus the exact seq/digest of both ledgers. Any mismatch is
     * E_ADOPT_EVIDENCE_MISMATCH; missing evidence is E_ADOPT_EVIDENCE_REQUIRED. Never derive this
     * from the store you are about to adopt.
     */
    anchorAdoptExpectation?: {
        gen: number;
        digest: string;
        revocations: AnchorLedgerRef;
        deletions: AnchorLedgerRef;
    };
    /**
     * External rollback floor. Opening (or reading) with an anchor below it fails E_ANCHOR_ROLLBACK.
     * This is how a same-fault-domain whole-disk restore is detected: the restored anchor is older
     * than a floor recorded elsewhere.
     * The ledger refs make the floor effective for a SAME-GENERATION revocation/deletion rollback:
     * the recomputed rolling-chain prefix over the first seq rows of each ledger must match digest,
     * at any generation. A gen-only floor only protects the generation number and digest, and
     * cannot detect a same-generation revocation rollback.
     */
    anchorRequireFloor?: {
        gen: number;
        digest?: string | null;
        revocations?: AnchorLedgerRef;
        deletions?: AnchorLedgerRef;
    };
    /**
     * Test-only escape hatch preserving the legacy unanchored layout. Mutually exclusive with
     * anchorRoot. Production entry points (openDreamMaintenance / openPublishedReader) MUST NOT
     * expose or set it.
     */
    testOnlyUnanchored?: boolean;
}

export interface AnchorLedgerRef {
    seq: number;
    digest: string;
}

export interface AnchorStatus {
    anchorId: string;
    gen: number;
    digest: string;
    revocations: AnchorLedgerRef;
    deletions: AnchorLedgerRef;
    updatedAt: string;
}

export interface AnchorInfo extends AnchorStatus {
    phase: 'sealed' | 'initializing';
    recordsDigest: string | null;
    revisionSeq: number | null;
    recordCount: number | null;
    namespace: string;
    storePathHash: string;
    adoptedFrom: string | null;
    createdAt: string;
}

export interface Head {
    gen: number;
    digest: string;
    recordsDigest: string;
    revisionSeq: number;
    revocationSeq: number;
    recordCount: number;
    parentGen: number | null;
    createdAt: string;
    namespace: string;
    /** Opaque audit-seal digest supplied by the caller (never a path). */
    watermark: string | null;
    /** Sealed trusted anchor this head is confirmed against (absent in testOnlyUnanchored mode). */
    anchor?: AnchorStatus | null;
}

export interface PublishRecord {
    key: string;
    rev: number;
    value: unknown;
    valueDigest: string | null;
    subjects: string[];
    deleted: boolean;
    createdAt: string;
    updatedAt: string;
    updatedBy: string;
    /** read(): subject is revoked in the live ledger; value is withheld. */
    revoked?: boolean;
    /** read(): key is hidden by a committed tombstone in the CURRENT generation (the permanent deletion mask). */
    ledgerDeleted?: boolean;
    deletedBy?: string | null;
    deletedAt?: string | null;
}

export interface ReadResult {
    gen: number;
    digest: string;
    recordsDigest: string;
    revisionSeq: number;
    revocationSeq: number;
    /**
     * Write-side deletion-ledger sequence, informational only. Visibility never depends on it:
     * deletion masking is derived from committed tombstones in the CURRENT generation.
     */
    deletionSeq: number;
    createdAt: string;
    namespace: string;
    watermark: string | null;
    records: PublishRecord[];
    redactedCount: number;
}

export type DeleteAction = 'delete' | 'restore';

export interface CommitOp {
    key: string;
    /** Present unless delete: true. Must be JSON-serializable. */
    value?: unknown;
    /** Subject ids this record is bound to; revocation of any subject redacts it. */
    subjects?: string[];
    /** Expected live revision of the key (null = key must be absent/deleted). */
    ifRevision?: number | null;
    delete?: boolean;
    /**
     * @deprecated Same-key resurrection is refused: a key removed by the independent deletion ledger
     * cannot be re-created under the same key (a restore event would re-expose deleted content to
     * historical reader pins). Publish a new key instead; the op fails with E_RESURRECT_FORBIDDEN.
     */
    resurrect?: boolean;
}

export interface CommitOptions {
    /** Full head returned by head(): { gen, digest }. */
    expected: { gen: number; digest: string };
    ops: CommitOp[];
    expectedRevocationSeq?: number;
    assertNotRevoked?: string[];
    /** Synchronous (or async) authority re-check executed INSIDE the cross-process lock,
     * after head/revocation reads and before the journal is persisted. Must not read
     * a snapshot; use ctx.revocationSeq / ctx.isRevoked(). */
    guard?: (ctx: GuardContext) => void | Promise<void>;
    /** Last-instant synchronous authority re-check. Called AFTER staging is validated and
     * immediately BEFORE the CURRENT pointer is atomically replaced. Must be synchronous:
     * returning a Promise is rejected with E_INVALID_ARG. Throw or return false /
     * { ok: false, message? } to abort; the old pointer stays in force, the staged generation
     * is discarded, deletion-ledger events are compensated and the store stays usable.
     * Narrow the window to external authority expiry; it does NOT make the store
     * linearizable with a separate authority service (that needs its own lease/CAS). */
    finalGuard?: (ctx: FinalGuardContext) => FinalGuardVerdict;
    /** Opaque audit seal (e.g. hash of a review signature); never a path. */
    watermark?: string | null;
    meta?: unknown;
    writer?: string;
}

export interface GuardContext {
    namespace: string;
    writer: string;
    head: Head;
    revocationSeq: number;
    isRevoked(subject: string): boolean;
    revocations: RevocationEntry[];
    snapshot: {
        get(key: string): PublishRecord | null;
        has(key: string): boolean;
        records: PublishRecord[];
    };
    ops: CommitOp[];
}

export interface FinalGuardContext {
    namespace: string;
    writer: string;
    /** Generation that is about to become CURRENT. */
    gen: number;
    parentGen: number;
    digest: string;
    commitId: string;
    kind: 'commit' | 'rollback';
    recordCount: number;
    /** Freshly read inside the lock at this instant (revocation cannot change while held). */
    revocationSeq: number;
    isRevoked(subject: string): boolean;
}

export type FinalGuardVerdict = boolean | void | { ok: boolean; message?: string; code?: string };

export interface CommitResult {
    committed: boolean;
    changed?: true;
    reason?: 'no-change';
    gen: number;
    parentGen?: number;
    digest: string;
    recordsDigest?: string;
    revisionSeq?: number;
    recordCount?: number;
    commitId?: string;
    createdAt?: string;
    revocationSeq?: number;
    manifest?: GenerationManifest;
    /** Anchor advanced to this generation (null in testOnlyUnanchored mode). */
    anchor?: AnchorStatus | null;
}

export type RollbackMode = 'preserve' | 'refuse' | 'force';

export interface RollbackOptions {
    /** Same last-instant synchronous check as CommitOptions.finalGuard. */
    finalGuard?: (ctx: FinalGuardContext) => FinalGuardVerdict;
    /** Base generation whose pre-image is restored for keys changed by undoGen. */
    toGen: number;
    /** Generation whose changes are undone; defaults to toGen + 1. */
    undoGen?: number;
    expected?: { gen: number; digest: string };
    mode?: RollbackMode;
    watermark?: string | null;
    meta?: unknown;
    writer?: string;
}

export interface RollbackResult {
    committed: boolean;
    reason?: 'no-change' | 'already-at-target';
    mode?: RollbackMode;
    revertedTo: number;
    undoneGen?: number;
    preserved?: Array<{ key: string; currentRev: number | null; undoRev: number | null; reason: string }>;
    reverted?: Array<{ key: string; action: 'restored' | 'deleted'; fromRev: number | null; toRev: number }>;
    /**
     * Force-mode compensation plan for writes that happened after the undo point. Revoked subjects
     * and revoked keys are reported as { blocked: 'revoked', rev } and NEVER carry a value, so a
     * replay plan can never hand out plaintext the current revocation ledger would redact.
     */
    replay?: { ops: Array<
        | { key: string; value: unknown; subjects: string[] }
        | { key: string; delete: true }
        | { key: string; blocked: 'revoked'; rev: number }
    > };
    blockedResurrections?: Array<{ key: string; rev: number; deletionSeq: number }>;
    gen: number;
    digest: string;
    commitId?: string;
}

export interface RevocationEntry {
    seq: number;
    subject: string;
    reason: string | null;
    revokedAt: string;
    by: string;
    commitId: string;
}

export type RevokeResult = RevocationEntry & { anchor?: AnchorStatus | null };
export interface RevokeOptions {
    subject: string;
    reason?: string | null;
    expectedRevocationSeq?: number;
    writer?: string;
}

export interface Pin {
    pinId: string;
    gen: number;
    digest: string;
    revisionSeq: number;
    owner: string | null;
    createdAt: string;
    expiresAt: string;
}

export interface PinOptions {
    ttlMs?: number;
    owner?: string;
}

export interface GenerationManifest {
    version: number;
    namespace: string;
    gen: number;
    parentGen: number | null;
    parentDigest: string | null;
    revisionSeq: number;
    createdAt: string;
    writer: string;
    recordCount: number;
    recordsDigest: string;
    watermark: string | null;
    meta: unknown;
    rollback: null | {
        toGen: number;
        toDigest: string;
        undoGen: number;
        undoDigest: string;
        mode: RollbackMode;
        preservedKeys: string[];
        revertedKeys: string[];
        at: string;
    };
    digest: string;
}

export interface GcResult {
    current: number;
    removedGenerations: number[];
    keptGenerations: number[];
    pinnedGenerations: number[];
    removedPins: string[];
}

export interface RecoverResult {
    /**
     * Unanchored: 'init' | 'finalize-init' | 'discard-aborted' | 'discard-uncommitted' |
     * 'finalize-published' | 'none'. Anchored: 'init' (fresh bootstrap and gen 0 sealed) |
     * 'init-finalized' (interrupted bootstrap completed) | 'adopted' (explicit adoption) |
     * 'anchored' (verified, nothing to change) | 'anchored-forward' (an intent whose store
     * publish had completed is now sealed) | 'anchored-rollback' (an intent whose store publish
     * had NOT completed is discarded and the parent watermark re-sealed). A damaged genesis or
     * leftover artifacts with no pointer throw instead of re-initializing.
     */
    action: string;
    gen?: number;
    anchor?: unknown;
    [k: string]: unknown;
}

export class PublishStore {
    constructor(options: PublishStoreOptions);
    readonly root: string;
    readonly namespace: string;
    readonly defaultWriter: string;
    readonly keepGenerations: number;
    readonly pinDefaultTtlMs: number;
    /** Result of the most recent open-time or explicit recovery pass. */
    lastRecovery: RecoverResult | null;
    /** Reads the anchor gate first; fails closed when the anchor is missing/older/damaged. */
    head(): Promise<Head>;
    /**
     * Zero-write, lock-free read. Never creates a lock file, never recovers, never writes a ledger,
     * never leases a pin. Deleted keys are masked by committed tombstones of the CURRENT generation,
     * which also overlay historical pins. `pin` must be leased out of band by the maintenance side.
     */
    read(options?: { pin?: string; keys?: string[]; includeDeleted?: boolean }): Promise<ReadResult>;
    pin(options?: PinOptions): Promise<Pin>;
    releasePin(pinId: string): Promise<{ released: boolean; pinId: string }>;
    listPins(): Promise<Array<Pin & { expired: boolean }>>;
    commit(options: CommitOptions): Promise<CommitResult>;
    rollback(options: RollbackOptions): Promise<RollbackResult>;
    revoke(options: RevokeOptions): Promise<RevokeResult>;
    isRevoked(subject: string): Promise<boolean>;
    revocations(): Promise<{ seq: number; entries: RevocationEntry[]; subjects: string[] }>;
    collectGarbage(): Promise<GcResult>;
    recover(): Promise<RecoverResult>;
    close(): Promise<void>;
}

export const ANCHOR_VERSION: 1;
export const ANCHOR_MAGIC: string;
export const ANCHOR_INTENT_MAGIC: string;
export const ANCHOR_ROOT_MAGIC: string;
export const ANCHOR_ADOPT_CONFIRM: 'ADOPT-EXISTING-STORE';
export const ANCHOR_LEDGER_SEEDS: Readonly<{ revocations: string; deletions: string }>;

/** Rolling digest over RAW ledger lines: H_0 = seed, H_i = sha256(H_{i-1} + "\n" + line). */
export function anchorLedgerDigest(seed: string, lines: string[]): string;

/** Zero-write inspection of an anchor root (no store access, no lock, no mkdir). */
export function inspectAnchor(options: { anchorRoot: string }): Promise<AnchorInfo>;

export function openPublishStore(options: PublishStoreOptions): Promise<PublishStore>;
export default openPublishStore;
