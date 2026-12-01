/**
 * Consolidation: mechanical dedupe, lifecycle transitions and capacity
 * enforcement; optional LLM digest writing. Never destructive: removals go to
 * `trash/` and every action is audited.
 */
import { contentSimilarity, recordSimhash, retentionDecision, trashDecision, retention as retentionValue, valueScore, } from "./lifecycle.js";
import { ensurePromptFiles } from "./extract.js";
import { hamming64, newMemoryId } from "./util.js";
import { governanceOf } from "./config.js";
export class Consolidator {
    store;
    index;
    config;
    constructor(store, index, config) {
        this.store = store;
        this.index = index;
        this.config = config;
    }
    now() {
        return (this.config.now ?? Date.now)();
    }
    async run(opts = {}) {
        if(this.config.readOnly) throw Error('read-only');
        const startedAt = this.now();
        const dryRun = Boolean(opts.dryRun);
        const report = {
            runId: newMemoryId(startedAt),
            startedAt,
            finishedAt: startedAt,
            merged: [],
            suggestions: [],
            supersededChainsCompressed: 0,
            archived: [],
            digestsWritten: [],
            skipped: 0,
            llmCalls: 0,
            dryRun,
        };
        if (!dryRun)
            await ensurePromptFiles(this.store.home);
        const governance = governanceOf(this.config);
        if (!dryRun) await (await import('./trash-expiry.js')).archiveExpiredTrash(this.store, startedAt, governance.trashGraceDays);
        let trashed = false;
        const canTrash = !opts.scheduled && governance.autoTrash === true;
        const shards = await this.store.listShards();
        for (const shard of shards) {
            const { records } = await this.store.readShard(shard);
            const remaining = new Map(records.map(record => [record.id, record]));
            for (const {keep,drop} of this.findDuplicates(records))
                report.suggestions.push({into:keep.id, from:[drop.id]});
            const initial = [...remaining.values()];
            for (const record of initial.filter((r) => r.status === "active")) {
                const now = startedAt;
                if (governance.autoArchive !== true || record.type === "user" || record.type === "feedback" || retentionDecision(record, now) !== "archive")
                    continue;
                report.archived.push(this.archiveEntry(record, now, "decayed"));
                remaining.delete(record.id);
                if (dryRun)
                    continue;
                await this.store.writeRecord(shard, { ...record, status: "archived", updated: this.now() });
                await this.store.audit({ ts: this.now(), kind: "archive", ids: [record.id], reason: "decayed" });
            }
            for (const record of initial.filter((r) => r.status === "archived")) {
                if (!canTrash || !trashDecision(record, this.now()))
                    continue;
                if (dryRun) {
                    report.skipped++;
                    continue;
                }
                trashed = true;
                await this.store.moveToTrash(shard, record, this.now());
                await this.store.audit({ ts: this.now(), kind: "trash", ids: [record.id], reason: "cold-archive" });
            }
            // Supersede chains: compress metadata only (history stays on disk).
            for (const record of initial) {
                if (record.supersededBy && record.status === "superseded" && record.validTo === null) {
                    report.supersededChainsCompressed++;
                    if (!dryRun)
                        await this.store.writeRecord(shard, { ...record, validTo: record.updated });
                }
            }
            // Capacity: archive lowest-value active records beyond the per-shard cap.
            const cap = shard.scope === "user" ? governance.maxUserRecords : governance.maxProjectRecords;
            const active = [...remaining.values()].filter((r) => r.status === "active");
            if (governance.autoArchive === true && active.length > cap) {
                const excess = active
                    .filter((r) => !r.pinned)
                    .sort((a, b) => valueScore(a, this.now()) - valueScore(b, this.now()) || a.updated - b.updated)
                    .slice(0, active.length - cap);
                for (const record of excess) {
                    report.archived.push(this.archiveEntry(record, this.now(), "capacity"));
                    if (dryRun)
                        continue;
                    await this.store.writeRecord(shard, { ...record, status: "archived", updated: this.now() });
                    await this.store.audit({ ts: this.now(), kind: "archive", ids: [record.id], reason: "capacity" });
                }
            }
        }
        if (!dryRun && (!opts.mechanicalOnly || trashed || report.archived.length || report.supersededChainsCompressed))
            await this.index.rebuildAll();
        report.finishedAt = this.now();
        return report;
    }
    archiveEntry(record, now, reason) {
        const idleSince = record.lastUsed || record.updated || record.created;
        return { id: record.id, title: record.title, type: record.type, importance: record.importance, usedCount: record.usedCount, idleDays: Math.max(0, Math.floor((now - idleSince) / 86400000)), retention: retentionValue(record, now), reason };
    }
    findDuplicates(records) {
        const active = records.filter((record) => record.status === "active" && !record.sensitive);
        const hashes = active.map(recordSimhash);
        const used = new Set();
        const pairs = [];
        for (let i = 0; i < active.length; i++) {
            const a = active[i];
            if (used.has(a.id))
                continue;
            for (let j = i + 1; j < active.length; j++) {
                const b = active[j];
                if (used.has(b.id))
                    continue;
                if (a.type !== b.type || a.scope !== b.scope)
                    continue;
                if (a.scope === "project" && a.project !== b.project)
                    continue;
                if (hamming64(hashes[i], hashes[j]) > 3)
                    continue;
                if (contentSimilarity(a, b) < 0.82)
                    continue;
                const keep = a.created <= b.created ? a : b;
                const drop = keep === a ? b : a;
                used.add(drop.id);
                pairs.push({ keep, drop });
                break;
            }
        }
        return pairs;
    }
}
//# sourceMappingURL=consolidate.js.map