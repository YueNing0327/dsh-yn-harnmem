/**
 * Adapter logger: forwards to `ctx.logger` and, when enabled, appends JSON
 * lines to `<home>/logs/dsh.jsonl` (the pi adapter's `pi.jsonl` counterpart).
 *
 * The silent-write incident was undiagnosable because DSH had no file sink at
 * all (docs/research/dsh-write-silence-2026-10-23.md §2). Logging must never
 * break the host, so every call is guarded and file writes are chained,
 * bounded and swallowed; `flush()` is awaited on plugin unload.
 */
import type { HostLogger } from "./host.js";
export declare const LOG_PREFIX = "[dsh-harnmem]";
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LoggerOptions {
    /** Absolute path of the JSONL sink; omit for a host-only logger. */
    file?: string;
    /** false disables the file sink entirely (`log: "off"`). */
    enabled?: boolean;
    /** Minimum level written to the file. Default "debug". */
    level?: LogLevel;
    /** Cap on queued-but-unwritten lines; beyond it, lines are dropped. */
    maxPending?: number;
}
export declare class Logger {
    private readonly sink?;
    readonly debugEnabled: boolean;
    private readonly sinkFile?;
    private readonly fileEnabled;
    private readonly fileLevel;
    private readonly maxPending;
    private chain;
    private pending;
    private dirReady;
    constructor(sink?: HostLogger | undefined, debugEnabled?: boolean, options?: LoggerOptions);
    /** Path of the file sink, when one is configured. */
    get filePath(): string | undefined;
    debug(message: string, data?: unknown): void;
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
    /** Resolve when every queued file line has been written (or dropped). */
    flush(): Promise<void>;
    private emit;
    private emitHost;
    private emitFile;
}
/** Build a logger with an optional JSONL file sink. */
export declare function createLogger(options?: LoggerOptions, sink?: HostLogger): Logger;
/** `<home>/logs/dsh.jsonl` — mirrors pi's `logFilePath`. */
export declare function logFilePath(home: string): string;
//# sourceMappingURL=log.d.ts.map