/**
 * Incremental transcript digest for session-end extraction (08 §6).
 *
 * The adapter accumulates `session/event` payloads instead of replaying all
 * session events at dispose: user/assistant texts and tool names only, bounded
 * to 200 entries and 2 KB per entry. Eviction removes non-user entries first,
 * so real user prompts are never lost to tool-call noise (N2). Core enforces
 * the extraction gates (minimum user messages, digest size).
 */
export const MAX_DIGEST_ENTRIES = 200;
export const MAX_ENTRY_CHARS = 2000;
function truncate(text, max) {
    if (text.length <= max)
        return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
}
/** Extract plain text from the many content shapes a host message can use. */
export function textFromContent(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const item of content) {
            const text = textFromContent(item);
            if (text)
                parts.push(text);
        }
        return parts.join("\n");
    }
    if (typeof content === "object" && content !== null) {
        const record = content;
        if (typeof record["text"] === "string")
            return record["text"];
        if (typeof record["content"] === "string")
            return record["content"];
        if (Array.isArray(record["content"]))
            return textFromContent(record["content"]);
        if (typeof record["message"] === "object" && record["message"] !== null) {
            return textFromContent(record["message"]);
        }
        return "";
    }
    return "";
}
function readString(record, key) {
    const value = record?.[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
/** Normalize one `session/event` payload into a digest item (or null). */
export function digestFromEvent(event) {
    if (typeof event !== "object" || event === null)
        return null;
    const record = event;
    const type = readString(record, "type");
    const seq = Number.isSafeInteger(record.seq) && record.seq >= 0 ? { seq: record.seq } : {};
    const eventTs = record["ts"];
    const ts = typeof eventTs === "number" && Number.isFinite(eventTs) ? eventTs : undefined;
    const data = record["data"];
    const dataRecord = typeof data === "object" && data !== null ? data : null;
    switch (type) {
        case "user/message": {
            const source = dataRecord?.["source"];
            const kind = typeof source === "object" && source !== null ? source["kind"] : undefined;
            // Only a real user prompt counts; tool results and system reminders do not.
            if (kind !== undefined && kind !== "user")
                return null;
            if (kind === undefined && dataRecord?.["role"] !== undefined && dataRecord["role"] !== "user")
                return null;
            const text = textFromContent(dataRecord?.["message"] ?? dataRecord?.["content"] ?? data);
            if (!text.trim())
                return null;
            return { role: "user", text: truncate(text, MAX_ENTRY_CHARS), ...seq, ...(ts !== undefined ? { ts } : {}) };
        }
        case "assistant/message": {
            const text = textFromContent(dataRecord?.["message"] ?? dataRecord?.["content"] ?? data);
            if (!text.trim())
                return null;
            return { role: "assistant", text: truncate(text, MAX_ENTRY_CHARS), ...seq, ...(ts !== undefined ? { ts } : {}) };
        }
        case "tool/call": {
            const tool = dataRecord?.["tool"];
            const toolRecord = typeof tool === "object" && tool !== null ? tool : null;
            const name = readString(dataRecord, "name") ?? readString(dataRecord, "toolName") ?? readString(toolRecord, "name");
            if (!name)
                return null;
            // Tool name only: arguments can be large and are not needed for extraction.
            return { role: "tool", text: name, name, ...seq, ...(ts !== undefined ? { ts } : {}) };
        }
        default:
            return null;
    }
}
/**
 * Bounded transcript buffer. Every bound it applies is counted, because a silent
 * truncation is indistinguishable from a short prompt at extraction time: the
 * counters below are what `digest_bound` audit rows report (see hot-audit.js),
 * and they carry numbers only, never the dropped text.
 */
export class TranscriptDigest {
    items = [];
    counts = {truncated: 0, truncatedChars: 0, evicted: 0, userEvicted: 0, seeded: 0};
    /** High-water mark handed out by `takeCounts`; see that method. */
    reported = {truncated: 0, truncatedChars: 0, evicted: 0, userEvicted: 0, seeded: 0};
    get statusCounts() { return {...this.counts}; }
    add(item) {
        if (!item.text.trim())
            return;
        if (this.items.length >= MAX_DIGEST_ENTRIES) {
            // Evict the oldest entry that is NOT a real user prompt, so prompts
            // survive the ring: in a tool-heavy DSH session one tool event per call
            // would otherwise push every user message out of the 200-entry window and
            // extraction would always skip with `too_few_messages` (N2).
            const evictable = this.items.findIndex((entry) => entry.role !== "user");
            const at = evictable >= 0 ? evictable : 0;
            // Count which bound bit: losing tool noise is cheap, losing a real user
            // prompt shrinks the extraction window (N2).
            if (this.items[at]?.role === "user")
                this.counts.userEvicted++;
            else
                this.counts.evicted++;
            this.items.splice(at, 1);
        }
        const text = truncate(item.text, MAX_ENTRY_CHARS);
        if (text !== item.text) {
            this.counts.truncated++;
            this.counts.truncatedChars += item.text.length - text.length;
        }
        this.items.push({ ...item, text });
    }
    addUser(text) {
        this.add({ role: "user", text });
    }
    addAssistant(text) {
        this.add({ role: "assistant", text });
    }
    addTool(name) {
        this.add({ role: "tool", text: name, name });
    }
    get size() {
        return this.items.length;
    }
    userMessages() {
        return this.items.filter((item) => item.role === "user").length;
    }
    /**
     * Preload the digest with a transcript persisted by an earlier process
     * (oldest first). DSH does not replay old events on resume, so without this
     * the digest of every restarted session starts empty and the quit-time
     * extraction always skips with `too_few_messages` (N2).
     */
    seed(messages) {
        for (const message of messages) {
            this.counts.seeded++;
            this.add(message);
        }
    }
    /**
     * Counter delta since the last call, then rebase. Extraction-time bounding
     * (truncation, eviction) is invisible in the items themselves, so a caller
     * that samples this can report "this turn truncated N entries" instead of a
     * lifetime total that never moves again.
     */
    takeCounts() {
        const delta = {
            truncated: this.counts.truncated - this.reported.truncated,
            truncatedChars: this.counts.truncatedChars - this.reported.truncatedChars,
            evicted: this.counts.evicted - this.reported.evicted,
            userEvicted: this.counts.userEvicted - this.reported.userEvicted,
            seeded: this.counts.seeded - this.reported.seeded,
        };
        this.reported = { ...this.counts };
        return delta;
    }
    snapshot() {
        return this.items.map((item) => {
            const message = { role: item.role, text: item.text };
            if (item.seq !== undefined) message.seq = item.seq;
            if (item.name)
                message.name = item.name;
            if (item.ts !== undefined)
                message.ts = item.ts;
            return message;
        });
    }
    clear() {
        this.items.length = 0;
    }
}
//# sourceMappingURL=digest.js.map