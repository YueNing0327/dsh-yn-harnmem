import {redactFields} from './record-policy.js';
import {poolOf} from './pool.js';
import {sha256Hex} from './util.js';

// A source record may contain fields deliberately redacted by the search index.
export function projectIndexRecord(source) {
    const record = redactFields(source);
    const metadata = {
        id: record.id,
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
        sensitive: record.sensitive,
        created: record.created,
        updated: record.updated,
        ...(Number.isFinite(record.contentCommittedAt) ? { contentCommittedAt: record.contentCommittedAt } : {}),
        ...(Number.isFinite(record.retiredAt) ? { retiredAt: record.retiredAt } : {}),
        lastUsed: record.lastUsed ?? 0,
        usedCount: record.usedCount,
        validFrom: record.validFrom,
        validTo: record.validTo,
        links: record.links,
        contentHash: record.bodyHash ?? sha256Hex(record.content).slice(0,16),
    };
    return {record,metadata};
}
