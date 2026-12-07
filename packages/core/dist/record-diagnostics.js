import { dirname, join } from 'node:path';
import { parseFrontmatter, parseStoredRecord, parseYamlSubset } from './frontmatter.js';

// During enumeration the Markdown supplies identity. Direct reads and dream
// source validation still require the exact ID supplied by their caller.
export function parseEnumeratedRecord(raw, filenameId) {
    try {
        return parseStoredRecord(raw, filenameId);
    } catch (error) {
        if (error.code !== 'INVALID_HEADER' || error.field !== 'id') throw error;
        const text = raw.toString('utf8');
        const id = recordErrorId(text, parseFrontmatter(text));
        if (!id || id === filenameId) throw error;
        return parseStoredRecord(raw, id);
    }
}

// Resolve a complete directory before publishing any record from it.
export function resolveInventory(entries, errors) {
    const groups = new Map();
    for (const entry of entries) {
        const id = entry.record.id;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(entry);
    }
    const records = [];
    const occupiedPaths = new Set([...entries.map(entry => entry.file), ...errors.map(error => error.file)]);
    const damagedById = new Map();
    for (const error of errors) {
        if (!error.id) continue;
        if (!damagedById.has(error.id)) damagedById.set(error.id, []);
        damagedById.get(error.id).push(error.file);
        if (!groups.has(error.id)) groups.set(error.id, []);
    }
    for (const [id, group] of groups) {
        const damaged = damagedById.get(id) ?? [];
        const canonical = join(dirname(group[0]?.file ?? damaged[0]), id + '.md');
        const canonicalEntry = group.find(entry => entry.name === id + '.md');
        // An occupied canonical path must validate for this ID before it can be returned.
        const blocked = !canonicalEntry && occupiedPaths.has(canonical);
        const winner = blocked ? undefined : canonicalEntry ?? (group.length === 1 ? group[0] : undefined);
        if (winner) records.push(winner.record);
        const aliases = group.map(entry => entry.file);
        if (blocked) aliases.push(...damaged.filter(file => file !== canonical));
        if ((blocked && aliases.length) || group.length > 1) {
            const paths = [...new Set(blocked ? [canonical, ...aliases] : aliases)].sort();
            errors.push({ kind: 'IDENTITY_CONFLICT', id, file: blocked ? canonical : paths[0], paths,
                authority: winner?.file ?? null, message: 'Conflicting identity ' + id + ': ' + paths.join(', ') });
        }
    }
    return { records, errors };
}

// Recover a diagnostic hint, not a record, from a truncated opening header.
// Never use a line from the body as the identity of a broken note.
export function recordErrorId(raw, parsed) {
    const valid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
    if (valid(parsed.data.id)) return parsed.data.id;
    if ((!parsed.noFrontmatter && !parsed.errors.length) || !/^---\r?\n/.test(raw)) return undefined;
    const header = raw.slice(raw.indexOf('\n') + 1).split(/\r?\n/);
    const end = header.indexOf('---');
    // With no closing delimiter, only the initial run of mapping fields
    // can supply a hint. Stop at prose even when the blank line is missing.
    const boundary = end >= 0 ? end : header.findIndex(line => !/^[A-Za-z_][\w.-]*\s*:/.test(line));
    const lines = boundary < 0 ? header : header.slice(0, boundary);
    const claims = lines.filter(line => /^id\s*:/.test(line));
    if (claims.length !== 1) return undefined;
    const { data, errors } = parseYamlSubset(claims[0]);
    return !errors.length && valid(data.id) ? data.id : undefined;
}

// A canonical filename can identify a bad card in the absence of a header.
// An unidentifiable legacy import makes absence uncertain, not proven.
export function recordReadError(file, name, message, id, code) {
    return { file, message, id: id ?? (/^mem_[A-Za-z0-9_-]+\.md$/i.test(name) ? name.slice(0, -3) : undefined), ...(code ? { code } : {}) };
}
