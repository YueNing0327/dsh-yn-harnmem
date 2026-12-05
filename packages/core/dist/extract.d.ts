import type { HarnMemConfig, LlmFn, MemoryType, TranscriptMessage } from "./types.js";
import { type PromptAsset } from "./assets.js";
export interface ExtractedMemory {
    title: string;
    description: string;
    content: string;
    type: MemoryType;
    scope?: "user" | "project";
    category?: string;
    tags?: string[];
    entities?: string[];
    importance?: number;
    confidence?: number;
    links?: string[];
    supersedes?: string[];
    evidenceRefs?: { session: string; seq: number; verified?: boolean }[];
    aliases?: string[];
}
export interface ExistingMemoryRef {
    id: string;
    title: string;
    type: string;
    description: string;
}
export interface ExtractionInput {
    sessionId?: string;
    messages: TranscriptMessage[];
    existing: ExistingMemoryRef[];
    projectName?: string;
    date: string;
    signal?: AbortSignal;
    /** Require at least one verified coordinate per output candidate. */
    requireVerifiedEvidence?: boolean;
}
/** Extraction output budget bounds (tokens). */
export declare const EXTRACT_TOKEN_FLOOR = 4096;
export declare const EXTRACT_TOKEN_CEILING = 16384;
/** Hard extraction deadline; write.llmTimeoutMs overrides it explicitly. */
export declare const DEFAULT_EXTRACT_TIMEOUT_MS = 120000;
/**
 * Output ceiling for one extraction call:
 * clamp(ceil((4096 + 2*digestChars)/1024)*1024, 4096, cap).
 */
export declare function extractMaxTokens(digestChars: number, cap?: number): number;
export declare const DEFAULT_EXTRACT_PROMPT: string;
export declare const DEFAULT_CONSOLIDATE_PROMPT = "You consolidate a personal memory store into a topical digest.\nReturn JSON only: {\"digest\": {\"title\": string, \"content\": string (markdown, <=40 lines), \"sources\": string[] (memory ids)}}\nMerge overlapping facts, resolve contradictions in favor of the newest observation, drop stale details, keep concrete numbers and dates. Do not invent facts.";
/**
 * Resolve a prompt asset: user copy in <home>/prompts first, shipped default
 * second, inline constant last. Returns the parsed asset so callers can use the
 * stable system text and fill the user template with data.
 */
export declare function resolvePrompt(home: string, name: string, fallbackSystem: string): PromptAsset;
/** Build the bounded transcript digest sent to the extraction model. */
export declare function buildDigest(messages: TranscriptMessage[], maxChars?: number): string;
/** Existing-memory list for dedupe context: `[id] (type) title — description`. */
export declare function buildExistingList(existing: ExistingMemoryRef[], max?: number): string;
/** Parse the JSON payload from a (possibly chatty) model response. */
export declare function parseExtractionResponse(text: string, allowed?: { session: string; seq: number; role?: string; verified?: boolean }[]): ExtractedMemory[];
/** One bounded extraction call. Returns [] when the LLM is absent or output is unusable. */
export declare function runExtraction(llm: LlmFn | undefined, config: HarnMemConfig, input: ExtractionInput): Promise<ExtractedMemory[]>;
export interface ExtractionAttempt {
    /** Writes the caller may persist. Always empty when responseStatus is truncated. */
    records: ExtractedMemory[];
    responseStatus: string;
    inputCount?: number;
    passedCount?: number;
    rejectionReasons?: Record<string, number>;
    /** Records parsed from a truncated payload, kept for the log only. */
    parsedRecords?: number;
    elapsedMs?: number;
    maxTokens?: number;
    digestChars?: number;
    /** Model that answered ("provider/model") when the adapter reports it. */
    model?: string | null;
}
/** Completion-aware variant used by the session audit owner. */
export declare function runExtractionAttempt(llm: LlmFn | undefined, config: HarnMemConfig, input: ExtractionInput): Promise<ExtractionAttempt>;
/** Read a session journal file back into messages (adapter-free harnesses). */
export declare function readSessionJournal(file: string): Promise<TranscriptMessage[]>;
export declare function ensurePromptFiles(home: string): Promise<void>;
//# sourceMappingURL=extract.d.ts.map