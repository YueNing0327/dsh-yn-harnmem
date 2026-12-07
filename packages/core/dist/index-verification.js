// The Markdown files, not seq or the derived JSON, are the source of truth.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Hash exact bytes and names (including frontmatter), retaining the very bytes parsed on a miss. */
export function captureShard(dir, keepBytes = true) {
    let files;
    try { files = readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') files = []; else throw error; }
    const names = files.filter(e => e.isFile() && e.name.endsWith('.md') && e.name !== 'MEMORY.md').map(e => e.name).sort();
    const hash = createHash('sha256');
    const bytes = keepBytes ? new Map() : null;
    for (const name of names) {
        const data = readFileSync(join(dir, name));
        // Length framing makes this unambiguous even if a file contains separators.
        hash.update(JSON.stringify([name, data.length])).update(data);
        bytes?.set(name, data);
    }
    return { digest: hash.digest('hex'), bytes };
}

const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
// Keep inspector metadata flat. A v3 disk marker invalidates v2-only engines.
// Bump the header version when build/tokenization semantics change.
export function encodeVerifiedIndex(value, sourceKey) {
    // The v3 disk marker makes 0447 rebuild from Markdown on downgrade.
    const body = JSON.stringify({ ...value, version: 3 }).slice(1);
    return '{"harnmemVerification":[1,"' + sourceKey + '","' + digest(body) + '"],' + body + '\n';
}

// Inspect the bytes from the committed view, including any journal before-image.
export function validIndexPayload(text, raw) {
    if (!raw || (raw.version !== 3 && !Object.hasOwn(raw, 'harnmemVerification'))) return raw?.version === 2;
    const header = /^\{"harnmemVerification":\[1,"[0-9a-f]{64}","([0-9a-f]{64})"\],/u.exec(text);
    return !!header && text.endsWith('\n') && digest(text.slice(header[0].length, -1)) === header[1];
}

/** Fast reject of legacy indexes, then validate the exact bytes from the same descriptor. */
export function readVerifiedIndex(file, sourceKey) {
    let fd;
    try { fd = openSync(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
        const prefix = Buffer.alloc(180);
        const length = readSync(fd, prefix, 0, prefix.length, 0);
        const header = /^\{"harnmemVerification":\[1,"([0-9a-f]{64})","([0-9a-f]{64})"\],/u.exec(prefix.toString('utf8', 0, length));
        if (!header || header[1] !== sourceKey) return null;
        const text = readFileSync(fd, 'utf8');
        if (!text.startsWith(header[0]) || !text.endsWith('\n') || digest(text.slice(header[0].length, -1)) !== header[2]) return null;
        try { return JSON.parse(text); }
        catch (error) { if (error instanceof SyntaxError) return null; throw error; }
    } finally { closeSync(fd); }
}

/** Derived-file change hint only; never used to prove Markdown freshness. */
export function indexFileStamp(file) {
    try {
        const s = lstatSync(file, { bigint: true });
        if (!s.isFile()) return null;
        return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
