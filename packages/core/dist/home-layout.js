import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizePathKey } from './project.js';
import { resolveHome as baseHome } from './util.js';

// String form is the original public base-directory API. The object form is
// read-only and synchronous so the first prompt and panel use the same registry.
export function resolveHome(options) {
    if (!options || typeof options === 'string') return baseHome(options);
    const base = baseHome(options.home);
    const layout = options.homeLayout ?? 'per-workspace';
    if (layout === 'shared') return { base, home: base };
    if (layout !== 'per-workspace') throw Error('invalid homeLayout: '+layout);
    let projects = {};
    try { projects = JSON.parse(readFileSync(join(base,'projects.json'),'utf8')).projects; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const cwd = normalizePathKey(options.cwd);
    let best;
    for (const [key, entry] of Object.entries(projects)) {
        for (const root of entry.paths) {
            const p = normalizePathKey(root);
            if ((cwd === p || cwd.startsWith(p+'/')) && (!best || p.length > best.length))
                best = { length:p.length, project:{ id:entry.id, key, root, slug:entry.slug, name:entry.name } };
        }
    }
    const detected = options.detected;
    const project = best?.project ?? (detected && { ...detected, id:projects[detected.key]?.id ?? detected.id });
    const sharedDir = join(base,'shared');
    if (!project) return { base, sharedDir }; // Unknown before asynchronous detection; never fall back to base.
    if (!/^[a-z0-9_-][a-z0-9._-]*$/i.test(project.id) || /[.]$/.test(project.id)) throw Error('unsafe registered project id');
    return { base, sharedDir, home:join(base,'ws',project.id), project };
}
