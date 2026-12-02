/** Explicit collector contract; sources cannot share a collection. */
export type LexicalSourceType = 'authored_note' | 'raw_dialogue_round' | 'transcript_chunk';
export type LexicalId = string | number;
export interface LexicalProfile<S extends LexicalSourceType = LexicalSourceType> {
    readonly sourceType: S;
    readonly signature: string;
    readonly version: number;
    readonly k1: number;
    readonly b: number;
}
export declare function lexicalProfile<S extends LexicalSourceType>(sourceType: S): LexicalProfile<S>;
/** Text metadata, when supplied, must be genuine author fields, not generated round/chunk labels. */
export interface LexicalFields {
    body: string;
    title?: string;
    description?: string;
    aliases?: readonly string[];
    tags?: readonly string[];
    entities?: readonly string[];
}
export declare function sourceTermBag(sourceType: LexicalSourceType, fields: LexicalFields): { tf: Map<string, number>; len: number };
export interface LexicalDocument<Id extends LexicalId = string> extends LexicalFields {
    id: Id;
    updated?: number;
    created?: number;
}
export interface LexicalSortItem<Id extends LexicalId = string> {
    id: Id;
    score: number;
    updated?: number;
    created?: number;
    ordinal?: number;
}
export declare function bm25TermScore(profile: Pick<LexicalProfile, 'k1' | 'b'>, tf: number, df: number, N: number, len: number, avgLen: number): number;
export declare function lexicalEvidence(base: number, expanded: number): number;
export declare function compareLexical(a: LexicalSortItem<LexicalId>, b: LexicalSortItem<LexicalId>): number;
export interface LexicalHit<Id extends LexicalId = string> {
    id: Id;
    score: number;
    zeroEvidence: boolean;
}
export interface LexicalSearchResult<Id extends LexicalId = string> {
    retrieval: LexicalHit<Id>[];
    zeroEvidence: Id[];
}
export interface LexicalCollection<Id extends LexicalId = string> {
    /** Append in stable source order; duplicate IDs fail without changing the pool. */
    add(doc: LexicalDocument<Id>): void;
    /** Remove all documents after an append-only checkpoint; used by the benchmark rewind adapter. */
    truncate(length: number): void;
    /** Without a limit, return all matches. Only a complete transcript_chunk ranking can include zero evidence. */
    search(query: string, options?: { limit?: number; complete?: boolean }): LexicalSearchResult<Id>;
}
export declare function createLexicalCollection<Id extends LexicalId = string>(options: {
    sourceType: LexicalSourceType;
    synonyms?: ReadonlyMap<string, readonly string[]>;
}): LexicalCollection<Id>;
