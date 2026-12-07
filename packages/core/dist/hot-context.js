/**
 * Synchronous hot-index reader for cold starts.
 *
 * Harnesses assemble the prompt before the adapter's async session bootstrap
 * has finished, so a snapshot built from the engine can still be empty on the
 * very first turn. This module renders the same injected block directly from
 * the committed Markdown source files with `node:fs` synchronous calls, never
 * trusting legacy derived `index/<shard>.json` files for ID enumeration or
 * metadata. It is a read-only fallback: the async engine path stays
 * authoritative once ready.
 *
 * The layout itself is shared with `Retriever.buildContext` through
 * `layoutHotContext`, so both paths produce byte-identical blocks.
 */
import { committedView } from './committed-view.js';
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { budgetOf, retrievalOf } from "./config.js";
import { parseFrontmatter, parseStoredRecord } from "./frontmatter.js";
import { poolOf } from "./pool.js";
import { normalizePathKey } from "./project.js";
import { redactFields } from "./record-policy.js";
import { layoutHotContext, renderContextText, contextFooter } from "./retrieval.js";
import { sharedRecords } from './shared-layer.js';
function readJsonSync(path) {
    return JSON.parse(readFileSync(path, "utf8"));
}
/** Enumerate committed Markdown records directly for one authorized shard. */
function readShardRecordsSync(dir, shard, view) {
    let files;
    try {
        files = view.names(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md").sort();
    }
    catch (err) {
        if (err?.code === "ENOENT")
            return [];
        return [];
    }
    const expectedScope = shard === "user" ? "user" : "project";
    const records = [];
    for (const file of files) {
        try {
            const {record} = parseStoredRecord(view.bytes(join(dir,file)),file.slice(0,-3));
            if (record.scope !== expectedScope)
                continue;
            if (expectedScope === "project" && record.project !== shard)
                continue;
            records.push(record);
        }
        catch {
            /* Unknown or unreadable source is not safe to render. */
        }
    }
    records.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
    return records.map((sourceRecord) => {
        const record = redactFields(sourceRecord);
        return {
            id: record.id,
            shard,
            scope: record.scope,
            project: record.project,
            title: record.title,
            description: record.description,
            aliases: record.aliases ?? [],
            triggers: record.triggers ?? [],
            type: record.type,
            tags: record.tags,
            entities: record.entities,
            status: record.status,
            supersededBy: record.supersededBy,
            importance: record.importance,
            confidence: record.confidence,
            pool: poolOf(record),
            pinned: record.pinned,
            sensitive: sourceRecord.sensitive === true ? true : record.sensitive,
            created: record.created,
            updated: record.updated,
            ...(Number.isFinite(record.contentCommittedAt) ? { contentCommittedAt: record.contentCommittedAt } : {}),
            ...(Number.isFinite(record.retiredAt) ? { retiredAt: record.retiredAt } : {}),
            lastUsed: record.lastUsed ?? 0,
            usedCount: record.usedCount,
            validFrom: record.validFrom,
            validTo: record.validTo,
            links: record.links,
        };
    });
}
/** Resolve the project id whose recorded path best contains `cwd`. */
function resolveProjectId(home, cwd) {
    if (!cwd)
        return null;
    const registries = (() => {
        try {
            const parsed = readJsonSync(join(home, "projects.json"));
            if (!parsed || typeof parsed !== "object" || !parsed.projects)
                return null;
            return { version: 1, projects: parsed.projects };
        }
        catch {
            return null;
        }
    })();
    if (!registries)
        return null;
    const target = normalizePathKey(cwd);
    // A registry can hold several ids for the same path (a `path:` entry and a
    // `git:` entry written by different runs). Keep every candidate and prefer
    // the one that actually has memories: returning the first match would
    // silently drop that project's shard from the injected block.
    const candidates = new Map();
    for (const entry of Object.values(registries.projects)) {
        if (!entry || typeof entry.id !== "string" || !Array.isArray(entry.paths))
            continue;
        for (const path of entry.paths) {
            if (typeof path !== "string")
                continue;
            const normalized = normalizePathKey(path);
            if (target !== normalized && !target.startsWith(`${normalized}/`))
                continue;
            const known = candidates.get(entry.id) ?? -1;
            if (normalized.length > known)
                candidates.set(entry.id, normalized.length);
        }
    }
    if (candidates.size === 0)
        return null;
    if (candidates.size === 1)
        return candidates.keys().next().value ?? null;
    let best = null;
    for (const [id, length] of candidates) {
        const records = projectRecordCount(home, id);
        if (!best || records > best.records || (records === best.records && length > best.length)) {
            best = { id, length, records };
        }
    }
    return best?.id ?? null;
}
/** Number of memory files in a project shard (`-1` when the shard is missing). */
function projectRecordCount(home, projectId) {
    try {
        return readdirSync(join(home, "memories", "projects", projectId)).filter((file) => file.endsWith(".md") && file !== "MEMORY.md").length;
    }
    catch {
        return -1;
    }
}
/** Read digest pages for one shard without touching the async store. */
function readDigests(home, shard) {
    const dir = join(home, "digests", shard);
    let files;
    try {
        files = readdirSync(dir).filter((file) => file.endsWith(".md")).sort();
    }
    catch {
        return [];
    }
    const out = [];
    for (const file of files) {
        try {
            const parsed = parseFrontmatter(readFileSync(join(dir, file), "utf8"));
            const firstHeading = parsed.body.split("\n").find((line) => line.trim().startsWith("#"));
            out.push({
                name: file.slice(0, -3),
                title: firstHeading ? firstHeading.replace(/^#+\s*/, "").trim() : file.replace(/\.md$/, ""),
                body: parsed.body.trim(),
                sources: parsed.data.sources,
            });
        }
        catch {
            // skip unreadable digest
        }
    }
    return out;
}
/**
 * Render the injected hot-index block synchronously from disk.
 *
 * @returns the same block shape as `HarnMem.ensureContext()`, or an empty
 * `text` when the store has no active memory for the scopes in play.
 */
export function renderHotContextSync(options) {
    const {docs,digests,shards,projectId,now}=readColdInputs(options);
    return renderColdLayout(options,docs,digests,shards,projectId,now);
}
export function readColdInputs(options) {
    const home = options.home;
    const now = options.now ?? Date.now();
    const projectId = options.projectId ?? (home && resolveProjectId(home, options.cwd));
    const view=committedView({home});
    const shards = !home ? [] : projectId ? ["user", projectId] : ["user"];
    const docs = [];
    for (const shard of shards) {
        const dir = shard === 'user' ? join(home, 'memories', 'user') : join(home, 'memories', 'projects', shard);
        docs.push(...readShardRecordsSync(dir, shard, view));
    }
    const digests = [];
    for (const shard of shards)
        digests.push(...readDigests(home, shard));
    docs.push(...sharedRecords(options.sharedDir));
    return {docs,digests,shards,projectId,now};
}
function renderColdLayout(options,docs,digests,shards,projectId,now) {
    const budgetConfig = budgetOf((options.config ?? {}));
    const retrieval = retrievalOf((options.config ?? {}));
    const layout = layoutHotContext(docs, digests, {
        now,
        budgetTokens: budgetConfig.injectTokens,
        ...budgetConfig, toolPrefix: options.config?.toolPrefix,
        hotEntries: budgetConfig.hotEntries,
        decayPerHour: retrieval.decayPerHour,
    });
    const text = layout.hasContent ? renderContextText(layout.sections, contextFooter(options.config?.toolPrefix)) : "";
    return {
        text,
        ids: layout.ids,
        warnings: layout.warnings,
        earliestValidTo: layout.earliestValidTo,
        tokensEstimate: layout.hasContent ? layout.tokensEstimate : 0,
        projectId,
        shards,
    };
}
//# sourceMappingURL=hot-context.js.map