/**
 * Incremental transcript digest for session-end extraction (08 §6).
 *
 * The adapter accumulates `session/event` payloads instead of replaying all
 * session events at dispose: user/assistant texts and tool names only, bounded
 * to 200 entries and 2 KB per entry. Eviction removes non-user entries first,
 * so real user prompts are never lost to tool-call noise (N2). Core enforces
 * the extraction gates (minimum user messages, digest size).
 */
import type { TranscriptMessage } from "@harnmem/core";
export declare const MAX_DIGEST_ENTRIES = 200;
export declare const MAX_ENTRY_CHARS = 2000;
export interface DigestItem {
    role: TranscriptMessage["role"];
    text: string;
    seq?: number;
    name?: string;
    /** Event timestamp, when the host event carries one (keeps the journal stable). */
    ts?: number;
}
/** Extract plain text from the many content shapes a host message can use. */
export declare function textFromContent(content: unknown): string;
/** Normalize one `session/event` payload into a digest item (or null). */
export declare function digestFromEvent(event: unknown): DigestItem | null;
export declare class TranscriptDigest {
    private readonly items;
    add(item: DigestItem): void;
    addUser(text: string): void;
    addAssistant(text: string): void;
    addTool(name: string): void;
    get size(): number;
    userMessages(): number;
    /**
     * Preload the digest with a transcript persisted by an earlier process
     * (oldest first). DSH does not replay old events on resume, so without this
     * the digest of every restarted session starts empty and the quit-time
     * extraction always skips with `too_few_messages` (N2).
     */
    seed(messages: TranscriptMessage[]): void;
    snapshot(): TranscriptMessage[];
    clear(): void;
}
//# sourceMappingURL=digest.d.ts.map