/**
 * Adapter logger: forwards to `ctx.logger` and, when enabled, appends JSON
 * lines to `<home>/logs/dsh.jsonl` (the pi adapter's `pi.jsonl` counterpart).
 *
 * The silent-write incident was undiagnosable because DSH had no file sink at
 * all (docs/research/dsh-write-silence-2026-10-23.md §2). Logging must never
 * break the host, so every call is guarded and file writes are chained,
 * bounded and swallowed; `flush()` is awaited on plugin unload.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
export const LOG_PREFIX = "[dsh-harnmem]";
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };
export class Logger {
    sink;
    debugEnabled;
    sinkFile;
    fileEnabled;
    fileLevel;
    maxPending;
    chain = Promise.resolve();
    pending = 0;
    dirReady = false;
    constructor(sink, debugEnabled = false, options = {}) {
        this.sink = sink;
        this.debugEnabled = debugEnabled;
        this.sinkFile = options.file;
        this.fileEnabled = options.file !== undefined && options.enabled !== false;
        this.fileLevel = options.level ?? "debug";
        this.maxPending = options.maxPending ?? 2048;
    }
    /** Path of the file sink, when one is configured. */
    get filePath() {
        return this.sinkFile;
    }
    debug(message, data) {
        this.emit("debug", message, data);
    }
    info(message, data) {
        this.emit("info", message, data);
    }
    warn(message, data) {
        this.emit("warn", message, data);
    }
    error(message, data) {
        this.emit("error", message, data);
    }
    /** Resolve when every queued file line has been written (or dropped). */
    async flush() {
        await this.chain;
    }
    emit(level, message, data) {
        this.emitHost(level, message, data);
        this.emitFile(level, message, data);
    }
    emitHost(level, message, data) {
        const sink = this.sink;
        if (!sink)
            return;
        const text = `${LOG_PREFIX} ${message}`;
        try {
            const fn = sink[level];
            if (typeof fn === "function") {
                if (data === undefined)
                    fn.call(sink, text);
                else
                    fn.call(sink, text, data);
                return;
            }
            // Older surfaces may only expose info/warn/error.
            const fallback = level === "debug" ? sink.info : undefined;
            if (typeof fallback === "function") {
                if (data === undefined)
                    fallback.call(sink, text);
                else
                    fallback.call(sink, text, data);
            }
        }
        catch {
            // Never throw into the host from a log statement.
        }
    }
    emitFile(level, message, data) {
        const file = this.sinkFile;
        if (!file || !this.fileEnabled)
            return;
        if (LEVEL_RANK[level] < LEVEL_RANK[this.fileLevel] || this.pending >= this.maxPending)
            return;
        let line;
        try {
            const payload = typeof data === "object" && data !== null && !Array.isArray(data)
                ? data
                : data === undefined
                    ? {}
                    : { data };
            line = `${JSON.stringify({ ts: new Date().toISOString(), level, msg: message, ...payload })}\n`;
        }
        catch {
            return; // circular / non-serialisable data must never throw
        }
        this.pending += 1;
        this.chain = this.chain.then(async () => {
            try {
                if (!this.dirReady) {
                    await fs.mkdir(path.dirname(file), { recursive: true });
                    this.dirReady = true;
                }
                await fs.appendFile(file, line, "utf8");
            }
            catch {
                // file logging is best effort
            }
            finally {
                this.pending -= 1;
            }
        });
    }
}
/** Build a logger with an optional JSONL file sink. */
export function createLogger(options = {}, sink) {
    return new Logger(sink, options.level === "debug", options);
}
/** `<home>/logs/dsh.jsonl` — mirrors pi's `logFilePath`. */
export function logFilePath(home) {
    return path.join(home, "logs", "dsh.jsonl");
}
//# sourceMappingURL=log.js.map