import { ensureRawReady } from './raw-recovery.mjs';
import { appendEvents } from './raw-layer.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

export function mountRawLayer(ctx, sessions, log) {
  const queues = new Map(), sensitiveIds = new Set(), unresolved = new Map();
  let failures = 0, lastFailure = null;
  const blocked = id => sensitiveIds.has(id) || marked(queues.get(id)?.session) || sessions.get(id)?.sensitive === true || marked(sessions.get(id)?.agent?.session);
  const health = () => ({failures, unresolvedSessions:unresolved.size,
    lastFailure, lifetime:'since plugin mount'});
  const root = () => process.env.HARNMEM_RAW_ROOT ?? join(homedir(), '.harnmem', 'raw');
  // Start recovery even when the host reopens an idle session. Each later flush
  // checks again before interpreting an absent manifest as a new session.
  const ready = ensureRawReady(root());
  void ready.catch(error => log.warn('raw.startupBlocked', {error:String(error)}));
  const marked = s => s?.sensitive === true || s?.header?.sensitive === true;

  async function projectFor(session, state, q) {
    const engineId = state?.engine?.project?.id;
    if (engineId) return engineId;
    const cwd = session.header?.cwd;
    if (!cwd) throw Error('waiting for engine project or session cwd');
    if (q.resolvedCwd === cwd && q.project) return q.project;
    const core = await sessions.selectCore();
    const engine = await core.HarnMem.open({ home: sessions.settings.home,
      homeLayout: sessions.settings.homeLayout, cwd, harness: 'dsh', sessionId: session.id, readOnly: true });
    const id = engine.project?.id;
    if (!id) throw Error('waiting for resolved engine project');
    return id;
  }

  function flush(state) {
    const q = queues.get(state?.sessionId);
    if (!q) return;
    const session = q.session;
    q.running = q.running.then(async () => {
      if (!q.events.length) return;
      const rawRoot = root();
      await ensureRawReady(rawRoot);
      const current = sessions.get(session.id);
      const ownState = current?.agent?.session && current.agent.session !== session ? undefined : current;
      const project = await projectFor(session, ownState, q);
      if (q.project && project !== q.project) throw Error('session project changed; waiting for original project');
      const header = session.header;
      if (!header) throw Error('waiting for session header');
      let batch = q.events.slice();
      const count = batch.length;
      if (!q.project && typeof session.ownEvents === 'function') {
        let last = -1;
        try { last = JSON.parse(await readFile(join(rawRoot, project, session.id, 'manifest.json'), 'utf8')).lastSeq; }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
        const first = batch[0].seq;
        if (first > last + 1) batch = session.ownEvents().filter(e => e.seq > last && e.seq < first).concat(batch);
      }
      if (q.sensitive || ownState?.sensitive || marked(session)) sensitiveIds.add(session.id);
      await appendEvents({root:rawRoot, project, sessionId:session.id, header, events:batch,
        sensitive:q.sensitive || ownState?.sensitive === true || marked(session)});
      q.project = project;
      q.resolvedCwd = header.cwd;
      q.events.splice(0, count);
      if ((batch.at(-1)?.seq ?? -1) >= (unresolved.get(session.id) ?? Infinity)) unresolved.delete(session.id);
    }).catch(error => {
      failures++;
      lastFailure = {at:new Date().toISOString(), code:/^[A-Z][A-Z_0-9]{0,40}$/.test(error?.code ?? '') ? error.code : 'RAW_FLUSH_FAILED'};
      unresolved.set(session.id,Math.max(unresolved.get(session.id) ?? -1,q.events.at(-1)?.seq ?? -1));
      log.warn('raw.flushFailed', {sessionId:session.id, error:String(error)});
    });
    return q.running;
  }

  ctx.on('session/event', (session, event) => {
    if (!session?.id || !Number.isSafeInteger(event?.seq)) return;
    let q = queues.get(session.id);
    if (q?.session !== session) {
      q = {session, events:[], running:q?.running ?? Promise.resolve(), sensitive:false};
      queues.set(session.id, q);
    }
    q.sensitive ||= marked(session) || sessions.get(session.id)?.sensitive === true;
    if (q.sensitive) sensitiveIds.add(session.id);
    q.events.push(event);
    if (event.type === 'turn/end' || /^compaction\/(start|begin)$/.test(event.type)) return flush({sessionId:session.id});
  });
  for (const name of ['agent/disposed', 'session/disposed']) ctx.on(name, async payload => {
    const session = payload?.agent?.session ?? payload?.session ?? payload;
    const q = queues.get(session?.id);
    if (!q || q.session !== session) return;
    try { await flush({sessionId:session.id}); }
    finally { if (queues.get(session.id) === q) queues.delete(session.id); }
  });
  return {ready,flush,blocked,health};
}
