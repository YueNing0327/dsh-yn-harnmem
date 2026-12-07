import {readHeader,readRecordEnvelope,parseSource} from './validator.js';
import {isDeepStrictEqual} from 'node:util';
import { poolOf } from './pool.js';
import { validException, evidenceRefs, aliasesOf } from "./metadata.js";
import { normalizeNewlines } from "./util.js";
import {identity, validatedProof, sensitiveText, redactFields} from './record-policy.js';
const FIELD_ORDER = [
    'core_identity_v1',
    "schema",
    "id",
    "type",
    "category",
    "scope",
    "project",
    "project_name",
    "title",
    "description",
    "tags",
    "entities",
    "importance",
    "confidence",
    "pool",
    "pinned",
    "status",
    "created",
    "updated",
    "content_committed_at",
    "retired_at",
    "last_used",
    "used_count",
    "valid_from",
    "valid_to",
    "observed_at",
    "evidence",
    "evidenceRefs",
    "anchorException",
    "triggers",
    "unverified_write",
    "aliases",
    "source",
    "provenance",
    "links",
    "supersedes",
    "superseded_by",
    "sensitive",
    "migrated_from",
];
function splitFrontmatter(raw) {
    const text = normalizeNewlines(raw);
    if (!text.startsWith("---"))
        return { yaml: "", body: text, hadMarker: false };
    const end = text.indexOf("\n---", 3);
    if (end === -1)
        return { yaml: "", body: text, hadMarker: false };
    const yaml = text.slice(3, end).replace(/^\n/, "");
    let body = text.slice(end + 4);
    if (body.startsWith("\n"))
        body = body.slice(1);
    return { yaml, body, hadMarker: true };
}
/** Minimal YAML subset parser. */
export function parseYamlSubset(yaml) {
    try { return {data:{...readHeader(yaml,'record')}, errors:[]}; }
    catch (err) { return {data:{},errors:[err.message]}; }
}
// Retain the storage envelope separately from the normalized read-side body.
// The symbol survives metadata-only spreads but never enters indexes or JSON.
export const storageBody = Symbol('storageBody');
export function exactBody(record) {
    const storage = record[storageBody];
    if (!storage || storage.id !== record.id || storage.content !== record.content) return record.content;
    return storage.body;
}
// Reuse the exact source envelope. Only the changed span takes bytes from the proposal.
export function replaceDreamBody(before, next) {
    const storage = before[storageBody];
    if (!storage || storage.id !== before.id || storage.content !== before.content) throw Error('missing source envelope');
    const tail = storage.tail;
    const source = normalizeNewlines(tail);
    const prefix = source.match(/^\n*/)[0];
    const suffix = source.slice(source.trimEnd().length);
    const old = source.slice(prefix.length, source.length - suffix.length);
    const updated = normalizeNewlines(next.content).replace(/^\n+/, '').trimEnd();
    let left = 0, right = 0;
    while (left < old.length && left < updated.length && old[left] === updated[left]) left++;
    while (right < old.length-left && right < updated.length-left && old.at(-1-right) === updated.at(-1-right)) right++;
    const offsets = [0];
    for (let i=0;i<tail.length;) { i+=tail.startsWith('\r\n',i)?2:1; offsets.push(i); }
    const start = offsets[prefix.length+left], end = offsets[prefix.length+old.length-right];
    const replacement = updated.slice(left,updated.length-right).replaceAll('\n',storage.eol);
    const revised = tail.slice(0,start)+replacement+tail.slice(end);
    const data = {};rememberStorageBody(data,revised,storage.eol);
    const content=normalizeNewlines(revised).trimEnd();
    return {...next,content,[storageBody]:{...data[storageBody],id:before.id,content}};
}
export function parseFrontmatter(raw) {
    const { yaml, body, hadMarker } = splitFrontmatter(raw);
    if (!hadMarker)
        return { data: {}, body, noFrontmatter: true, errors: [] };
    const { data, errors } = parseYamlSubset(yaml);
    const marker = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
    if (marker) rememberStorageBody(data,raw.slice(marker[0].length),marker[0].endsWith('\r\n') ? '\r\n' : '\n');
    return { data, body, noFrontmatter: false, errors };
}
function rememberStorageBody(data,tail,eol) {
    // Strip exactly the separator and final writer newline, never source whitespace.
    let literal = tail.startsWith(eol) ? tail.slice(eol.length) : tail;
    if (literal.endsWith(eol)) literal = literal.slice(0,-eol.length);
    data[storageBody] = {tail, eol, body:literal};
}
/** Read persisted record bytes, rejecting malformed sources before applying defaults. */
export function parseStoredRecord(raw,id,now=0) {
    const {text,data,body:tail} = readRecordEnvelope(raw,id);
    const end = text.length-tail.length;
    rememberStorageBody(data,tail,text.slice(end-2,end)==='\r\n' ? '\r\n' : '\n');
    const body = normalizeNewlines(tail);
    return {body,record:recordFromFrontmatter(data,body,id,now)};
}
export function validateExtra(extra, nested = false) {
    if (extra === undefined || extra === null) return;
    if (Array.isArray(extra)) { for (const item of extra) validateExtra(item,true); return; }
    if (typeof extra !== 'object') return;
    for (const [key,value] of Object.entries(extra)) {
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key) || /^(?:core_|__proto__$|constructor$|prototype$)/i.test(key) || (nested && FIELD_ORDER.includes(key))) throw Error('invalid extra field name: '+key);
        validateExtra(value,true);
    }
}
export function serializeRecord(record) {
    record = redactFields(record);
    validateExtra(record.extra);
    const data = {
        schema: validatedProof(record) ? 2 : 1,
        id: record.id,
        type: record.type,
        category: record.category,
        scope: record.scope,
        project: record.project,
        project_name: record.projectName,
        title: record.title,
        description: record.description,
        tags: record.tags,
        entities: record.entities,
        importance: record.importance,
        confidence: record.confidence,
        pool: poolOf(record),
        pinned: record.pinned,
        status: record.status,
        created: record.created,
        updated: record.updated,
        content_committed_at: Number.isFinite(record.contentCommittedAt) ? record.contentCommittedAt : undefined,
        retired_at: Number.isFinite(record.retiredAt) ? record.retiredAt : undefined,
        last_used: record.lastUsed,
        used_count: record.usedCount,
        valid_from: record.validFrom,
        valid_to: record.validTo,
        observed_at: record.observedAt,
        evidence: record.evidence,
        evidenceRefs: evidenceRefs(record.evidenceRefs),
        triggers: record.triggers?.length ? record.triggers : undefined,
        unverified_write: record.unverified_write || undefined,
        anchorException: validException(record.anchorException),
        aliases: aliasesOf(record.aliases),
        source: record.source,
        provenance: record.provenance,
        links: record.links,
        supersedes: record.supersedes,
        superseded_by: record.supersededBy,
        sensitive: record.sensitive,
        core_identity_v1: validatedProof(record) ?? undefined,
    };
    if (record.source?.migratedFrom)
        data["migrated_from"] = record.source.migratedFrom;
    const extra = record.extra ?? {};
    for (const [k, v] of Object.entries(extra)) {
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(k)) throw Error("invalid extra field name");
        if (k in data)
            continue;
        data[k] = v;
    }
    const keys = [
        ...FIELD_ORDER.filter((k) => k in data && data[k] !== undefined),
        ...Object.keys(data).filter((k) => !FIELD_ORDER.includes(k)),
    ];
    const lines = ["---"];
    for (const key of keys) {
        const value = data[key];
        if (value === undefined)
            continue;
        lines.push(key + ': ' + JSON.stringify(value));
    }
    const storage = record[storageBody];
    const raw = storage?.id === record.id && storage.content === record.content
        ? lines.join('\n') + '\n---' + storage.eol + storage.tail
        : [...lines, '---', '', record.content, ''].join('\n');
    let parsed;
    try { parsed = parseSource(Buffer.from(raw), record.id, record.project); }
    catch(cause){throw Object.assign(Error('record validation failed: '+record.id+' '+cause.message,{cause}),{code:'ERR_FRONTMATTER_CONTRACT'});}
    for (const key of keys) {
        if(data[key] === undefined) continue;
        if (!isDeepStrictEqual(parsed.data[key], data[key]) && !((typeof data[key]==='object' && data[key]!==null) && isDeepStrictEqual(parsed.data[key], JSON.parse(JSON.stringify(data[key])))))
            throw Error('record roundtrip mismatch: ' + record.id + ' field=' + key);
    }
    if(Buffer.from(raw).toString('utf8')!==raw) throw Error('invalid Unicode record: '+record.id);
    return raw;
}
function asString(value, fallback = "") {
    if (typeof value === "string")
        return value;
    if (typeof value === "number" || typeof value === "boolean")
        return String(value);
    return fallback;
}
function asNumber(value, fallback) {
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()))
        return Number(value);
    return fallback;
}
function asBoolean(value, fallback) {
    if (typeof value === "boolean")
        return value;
    if (value === "true")
        return true;
    if (value === "false")
        return false;
    return fallback;
}
function asStringArray(value) {
    if (!Array.isArray(value))
        return [];
    return value.map((v) => asString(v)).filter((v) => v.length > 0);
}
const TYPES = ["user", "feedback", "project", "reference"];
const STATUSES = ["active", "superseded", "archived", "dropped"];
export function recordFromFrontmatter(data, body, fallbackId, now) {
    const id = asString(data["id"], fallbackId);
    const typeRaw = asString(data["type"], "project");
    const type = TYPES.includes(typeRaw) ? typeRaw : "project";
    const scopeRaw = asString(data["scope"], "project");
    const scope = scopeRaw === "user" ? "user" : "project";
    const statusRaw = asString(data["status"], "active");
    const status = STATUSES.includes(statusRaw) ? statusRaw : "active";
    const created = asNumber(data["created"], now);
    const updated = asNumber(data["updated"], created);
    const sourceRaw = (data["source"] ?? {});
    const migrated = (data["migrated_from"] ?? sourceRaw["migrated_from"]);
    const source = {
        harness: asString(sourceRaw["harness"], "unknown"),
        session: asString(sourceRaw["session"]) || undefined,
        turn: typeof sourceRaw["turn"] === "number" ? sourceRaw["turn"] : undefined,
        ts: asNumber(sourceRaw["ts"], created),
        migratedFrom: migrated && typeof migrated === "object"
            ? {
                system: asString(migrated["system"], "unknown"),
                path: asString(migrated["path"]) || undefined,
                originalId: asString(migrated["original_id"] ?? migrated["originalId"]) || undefined,
            }
            : undefined,
    };
    const validFrom = asNumber(data["valid_from"], created);
    const validToRaw = data["valid_to"];
    const validTo = validToRaw === null || validToRaw === undefined || validToRaw === "" ? null : asNumber(validToRaw, validFrom);
    return {
        schema: 1,
        id,
        type,
        category: asString(data["category"]) || undefined,
        scope,
        project: asString(data["project"]) || undefined,
        projectName: asString(data["project_name"]) || undefined,
        title: asString(data["title"], "(untitled)"),
        description: asString(data["description"]),
        content: body.trimEnd(),
        tags: asStringArray(data["tags"]),
        entities: asStringArray(data["entities"]),
        importance: asNumber(data["importance"], 5),
        confidence: asNumber(data["confidence"], 0.8),
        pool: poolOf({pool: data.pool, type, tags: asStringArray(data.tags)}),
        pinned: asBoolean(data["pinned"], false),
        status,
        created,
        updated,
        ...(data["content_committed_at"] === undefined || data["content_committed_at"] === null ? {} : { contentCommittedAt: asNumber(data["content_committed_at"], undefined) }),
        ...(data["retired_at"] === undefined || data["retired_at"] === null ? {} : { retiredAt: asNumber(data["retired_at"], undefined) }),
        lastUsed: data["last_used"] === undefined || data["last_used"] === null ? undefined : asNumber(data["last_used"], 0),
        usedCount: asNumber(data["used_count"], 0),
        validFrom,
        validTo,
        observedAt: data["observed_at"] === undefined ? undefined : asNumber(data["observed_at"], created),
        evidence: asNumber(data["evidence"], 0),
        evidenceRefs: evidenceRefs(data.evidenceRefs),
        triggers: asStringArray(data.triggers),
        unverified_write: data.unverified_write === true || undefined,
        anchorException: validException(data.anchorException),
        aliases: aliasesOf(data.aliases),
        source,
        provenance: asStringArray(data["provenance"]),
        links: asStringArray(data["links"]),
        supersedes: asStringArray(data["supersedes"]),
        supersededBy: asString(data["superseded_by"]) || null,
        sensitive: sensitiveText(data) || sensitiveText(body) || (data.sensitive === undefined ? undefined : asBoolean(data.sensitive, false)),
        ...(data.schema === 2 && data.core_identity_v1 ? {[identity]:data.core_identity_v1} : {}),
        extra: Object.fromEntries(Object.entries(data).filter(([k]) => !FIELD_ORDER.includes(k))),
        ...(data[storageBody] ? {[storageBody]:{...data[storageBody], id, content:body.trimEnd()}} : {}),
    };
}
/** Filename for a record: `<id>.md` is enough; title is in frontmatter.
 * Ids are engine-generated [a-z0-9]{26}, so this is a no-op for them; it
 * guards imported/legacy ids so `${id}` cannot escape the shard directory. */
export function recordFileName(id) {
    return `${id.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 80)}.md`;
}
/** Human-readable index line, e.g. `- [Title](mem_x.md) 📌 — description`. */
export function indexLine(record) {
    if (record.sensitive || sensitiveText(record)) return `- [敏感记忆](${recordFileName(record.id)})`;
    record = redactFields(record);
    const pin = record.pinned ? " 📌" : "";
    const type = record.type ? `[${record.type}] ` : "";
    const desc = record.description ? ` — ${record.description}` : "";
    return `- ${type}[${record.title}](${recordFileName(record.id)})${pin}${desc}`;
}
//# sourceMappingURL=frontmatter.js.map