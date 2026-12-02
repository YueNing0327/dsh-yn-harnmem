// Product API for R3 dream-staging source audit (harnmem.draft-audit/1).
// A located coordinate is not semantic support: publishable output requires host
// review records supplied in the input, and a verbatim title/body approval.

export const DRAFT_SCHEMA: 'harnmem.draft/1';
export const AUDIT_SCHEMA: 'harnmem.draft-audit/1';
export const FINGERPRINT_ALGO: 'sha256-nfkc-utf8';

export interface DraftRef {session: string; seq: number; fingerprint?: string | null}
export interface DraftClaim {
  id: string;
  /** One atomic sentence. A claim with two or more substantive sentences is refused with COMPOUND_CLAIM (SPLIT_REQUIRED) and must be split before review. */
  text: string;
  subject?: string | null;
  refs?: DraftRef[];
  replaces?: string[];
  validFrom?: number;
  /** Conditions the declaration is conditional on. Part of the semantic-change digest a revise vote binds. */
  conditions?: string | string[] | null;
}
export interface DraftNoteMeta {title?: string; scope?: string | null; [key: string]: unknown}
export interface DraftNote {
  op: 'add' | 'revise';
  noteId?: string | null;
  baseRevision?: number;
  claim?: DraftNoteMeta;
  claims: DraftClaim[];
}
export interface Draft {schema: 'harnmem.draft/1'; session: string; id: string; asOf: number; notes: DraftNote[]}
export interface NoteRecordRef {session: string; seq: number; fingerprint?: string | null}
export interface SignedOldClaim {
  id: string;
  text: string;
  subject: string;
  refs?: NoteRecordRef[];
  asOf?: number;
}
export interface NoteRecord {
  id: string;
  revision?: number;
  content?: string;
  title?: string;
  updatedAt?: number;
  evidenceRefs?: NoteRecordRef[];
  /** Archived claims from the immutable record. Trusted only when oldClaimsSigned===true AND oldClaimsRevision===revision; missing either field, an older revision or a duplicate `id`/`<noteId>#id` alias falls back to the legacy punctuation split, whose subject-less claims can never be auto-replaced. */
  oldClaims?: SignedOldClaim[];
  oldClaimsSigned?: boolean;
  oldClaimsRevision?: number;
  [key: string]: unknown;
}
export interface SourceRow {
  session: string;
  seq: number;
  text?: string;
  fingerprint?: string;
  time?: number;
  deleted?: boolean;
  dup?: boolean;
  domain?: string | null;
}
export type AuthorizeQuery = {session: string; seq: number; noteId: string | null; scope: string | null; domain: string | null};
export type AuthorizeVerdict = boolean | {ok: boolean};
export type Authorize = (query: AuthorizeQuery) => AuthorizeVerdict;
export type ReviewDecision = 'supported' | 'unsupported' | 'uncertain' | 'approved';
export interface HostReview {
  reviewer?: string;
  checkedAt: number;
  noteId: string;
  decision: ReviewDecision;
  claimTextHash?: string;
  refsHash?: string;
  /** Required when the claim declares `replaces`: hashReplaces() of the exact old declarations (id + text + refs) taken from the immutable record. A claim-wide or paragraph-wide vote never matches. */
  replacesHash?: string;
  /** Required for a NON-IDENTICAL revise (the sentence is not verbatim old text): the exact record revision the vote was made against. */
  baseRevision?: number;
  /** Required for a NON-IDENTICAL revise: hashRefs() of ONLY the fresh coordinates (located+authorized refs outside the old record); proves the new coordinates support this change. */
  freshRefsHash?: string;
  /** Required for a NON-IDENTICAL revise: hashSemanticChange() of {subject, conditions, validFrom, scope}. */
  semanticChangeHash?: string;
  titleHash?: string;
  bodyHash?: string;
}
export interface OmissionCandidate {session?: string; seq?: number; text: string; fingerprint?: string; score?: number}
export interface NeighborHint {noteId: string; session: string; seqOf: number; seq: number; fingerprint?: string | null}
export type RefState = 'located' | 'no_text' | 'stale' | 'missing' | 'undated' | 'future' | 'malformed' | 'pending';
export interface ResolvedRef {session: string; seq: number | null; fingerprint: string | null; state: RefState; authorized: true | 'unavailable'; time: number | null}
export interface ClaimReport {
  claimId: string; noteId: string; op: 'add' | 'revise'; text: string; refs: ResolvedRef[];
  support: 'supported' | 'unsupported' | 'uncertain' | 'unchecked';
  review: {reviewer: string | null; checkedAt: number; decision: string} | null;
  newCoordinate: boolean; asOf: number; replacedBy: string[];
  /** null for an additive claim; otherwise hashReplaces() of the resolved old declarations this claim removes. */
  replacesHash: string | null;
  /** Record revision this claim was reviewed against (null for add). */
  baseRevision: number | null;
  /** hashRefs() of only the fresh coordinates (null unless non-identical revise); the signer must echo it. */
  freshRefsHash: string | null;
  semanticChangeHash: string; semanticChange: SemanticChange;
  approvalScope: 'new-coordinates-support-this-specific-change';
  reviewConflict: boolean; reviewUnbound: boolean;
}
export interface SemanticChange {subject: string | null; conditions: string[]; validFrom: number | null; scope: string | null}
export interface PlanClaim {claimId: string; text: string; claimTextHash: string; refsHash: string; replacesHash: string | null; refs: Array<{session: string; seq: number; fingerprint: string | null}>; support: string;
  /** Echoes ClaimReport: the signer copies these into the vote for a non-identical revise. */
  baseRevision: number | null; freshRefsHash: string | null; semanticChangeHash: string; semanticChange: SemanticChange; approvalScope: 'new-coordinates-support-this-specific-change'}
export interface Plan {
  noteId: string; op: 'add' | 'revise'; baseRevision: number | null; nextRevision: number;
  title: string; body: string; titleHash: string; bodyHash: string;
  frontmatter: DraftNoteMeta; claims: PlanClaim[];
  retained: Array<{oldClaimId: string; text: string; subject: string | null; asOf: number | null; reason: string}>;
  supersede: Array<{oldClaimId: string; text: string; subject: string | null; asOf: number | null; reason: string}>;
  oldRecordRefs: string[];
}
export interface BlockedFinding {noteId: string | null; claimId: string | null; code: string; modelReason: string; detail?: string}
export type BucketName = 'orphan' | 'no_text' | 'stale' | 'missing' | 'future' | 'undated';
export interface Manifest {
  claims: ClaimReport[];
  omissions: Array<{session: string | null; seq: number | null; fingerprint: string | null; text: string; reason: 'no_note_covers'; score?: number}>;
  buckets: Record<BucketName, Array<{noteId: string; revision: number | null; session: string; seq: number; state: RefState}>> & {orphan: Array<{noteId: string; revision: number | null; states: RefState[]}>};
  conflicts: Array<{noteId: string; claimId: string; oldClaimId: string | null; subject: string | null; why: string; kind: 'declared' | 'cross_note' | 'batch'; signedByReview: boolean}>;
  supersedeCandidates: Array<{noteId: string; claimId: string; oldClaimId: string; why: string}>;
  warnings: string[];
  coverage: {exhaustive: false; conflictDetection: 'lexical-negation-v1'; humanReviewRequired: true; caveat: string};
}
export interface FixQueueRow {
  noteId: string; revision: number | null;
  ref: {session: string; seq: number; fingerprint: string | null};
  state: RefState; action: 'keep_old_ref';
  candidates: Array<{session: string; seq: number; fingerprint: string | null; why: 'neighbor'; autoApply: false}>;
  note: string;
}
export interface AuditResult {
  schema: 'harnmem.draft-audit/1'; ok: boolean; detail: 'full' | 'model'; asOf: number;
  plans: Plan[]; publishable: Array<Plan & {approval: {reviewer: string | null; checkedAt: number}}>;
  blocked: BlockedFinding[]; manifest: Manifest; fixQueue: FixQueueRow[]; modelView: ModelView;
}
/** Narrow, permission-safe projection: no note ids, claim text, coordinates or bodies. */
export interface ModelView {
  schema: 'harnmem.draft-audit/1'; ok: boolean; asOf: number;
  next: 'publish' | 'review';
  counts: {publishable: number; claims: number; omissions: number; fixQueue: number};
  blocked: Array<{code: string; modelReason: string; count: number}>;
  fixQueue: {count: number; states: Record<string, number>};
}
export interface AuditInput {
  draft: Draft; now?: number; detail?: 'full' | 'model';
  existing?: NoteRecord[]; sources?: SourceRow[]; authorize?: Authorize;
  reviews?: HostReview[]; omissions?: OmissionCandidate[]; neighbors?: NeighborHint[];
}
export interface MigrationSidecarRef {
  session: string; seq: number; fingerprint: string | null; archiveRevision: string | null;
  watermark: number | null; indexGeneration: string; location: 'located' | 'missing' | 'stale' | 'pending';
  readability: 'text' | 'no_text' | 'unknown'; support: 'unchecked'; checkedAt: number;
}
export interface MigrationSidecarDoc {
  version: 1; namespace: string; noteRevision: string; generation: string;
  entries: Array<{id: string; revision: string; conflict?: true; refs: MigrationSidecarRef[]}>;
}
export interface MigrationSidecarInput {
  namespace: string; noteRevision: string; generation: string;
  notes: Array<{id: string; revision: string; conflict?: boolean; evidenceRefs: Array<NoteRecordRef & {archiveRevision?: string; watermark?: number; location?: string; readability?: string}>}>;
  checkedAt: number; conflicts?: string[];
}

export function fingerprintOf(text: string): string | null;
export function hashClaimText(text: string): string;
export function hashTitle(title: string): string;
export function hashBody(body: string): string;
export function hashRefs(refs: Array<{session: string; seq: number; fingerprint?: string | null}>): string;
/** Stable binding of a replacement to exact old declarations: sorted id|hashClaimText|hashRefs. */
export function hashReplaces(oldClaims: Array<{id: string; text: string; refs?: NoteRecordRef[]}>): string;
/** Stable digest of the semantic context a revise vote binds: [subject, conditions, validFrom, scope]. */
export function hashSemanticChange(context: SemanticChange): string;
export const APPROVAL_SCOPE: 'new-coordinates-support-this-specific-change';
export function tokenize(text: string): Set<string>;
export function sameFact(a: {text?: string; subject?: string | null}, b: {text?: string; subject?: string | null}): boolean;
export function synthesizeOldClaims(note: NoteRecord): Array<{id: string; text: string; refs: NoteRecordRef[]; subject: string | null; asOf: number | null}>;
export function renderDraftBody(claims: Array<{text: string}>, retained: Array<{text: string; asOf: number | null}>): string;
export function auditDraft(input: AuditInput & {detail: 'model'}): ModelView;
export function auditDraft(input: AuditInput): AuditResult;
/** Repair queue for non-located coordinates. Candidates (auto neighbours and explicit hints) are offered only when the host authorizes that coordinate AND the event has a finite, non-future (<= asOf) time and real text; they stay candidates (autoApply:false) and are never evidence. */
export function buildFixQueue(input: {notes?: NoteRecord[]; events?: SourceRow[]; authorize?: Authorize; neighbors?: NeighborHint[]; asOf?: number}): FixQueueRow[];
export function buildMigrationSidecar(input: MigrationSidecarInput): MigrationSidecarDoc;