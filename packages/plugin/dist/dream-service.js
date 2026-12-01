import { DreamScheduler } from './dream-scheduler.js';
import { createDreamRuntime } from './dream-runtime.js';
import { provisionDreamPrime } from './dream-prime-provision.js';

// Only the host holds the candidate resolver, the independent review transport and the undo capability.
// This service receives three narrow surfaces and never the store, the signing key or an unauthenticated
// owner path.

/**
 * Resolve the A' write chain.
 *
 * There are exactly two ways a chain may exist, and both start from an authenticated host:
 *
 *   1. an injected host — an operator or another plugin already opened the broker and provided
 *      harnmemDreamPrimeHost (and, with it, harnmemDreamOwnerCommands);
 *   2. an authenticated trust basis — the host provided harnmemDreamTrust: the user-channel predicate,
 *      the four role identities, the real policy (epoch, evidence revision, per-note/per-ref
 *      authorisation) and the signing key. This plugin then opens its own broker around them.
 *
 * Nothing else counts. The home directory and the dreamLlm route say *where* a store lives and *which*
 * model to call; they say nothing about who may stage, review, publish or revoke. Deriving trust from
 * "the exec says source.kind === 'user'" would let any caller mint an owner, and inventing role names, a
 * constant epoch or a self-generated key would make the four roles interchangeable. Both are refused:
 * with no authenticated basis the chain does not open, the judgment lane stays report-only, and the
 * reason is logged and returned rather than papered over with a stub host.
 *
 * Returns {prime, commands, provision, source, reason}. prime is undefined whenever no chain exists.
 */
export async function wireDreamPrime({ ctx, settings, modelModule, modelRoots = [], env, log, trustBasis } = {}) {
    const route = settings?.dreamLlm ?? {};
    if (!route.provider || !route.model) return { source: 'unconfigured' };
    const injected = ctx?.get?.('harnmemDreamPrimeHost');
    if (injected) {
        // The provisioning broker owns the keys and owner operations. Only pass its limited runner here.
        if (typeof injected.select !== 'function' || typeof injected.runner?.run !== 'function') throw Error('incomplete dream prime host');
        return { source: 'host', prime: { select: injected.select.bind(injected), run: input => injected.runner.run(input) },
            commands: ctx.get?.('harnmemDreamOwnerCommands') };
    }
    // An authenticated host hands the basis over directly (argument) or publishes it as a service;
    // a bag of unverified fields spread from config is not a basis and is not looked for here.
    const basis = trustBasis ?? ctx?.get?.('harnmemDreamTrust');
    if (!basis) {
        log?.warn?.('dream.prime.untrusted', { reason: 'no authenticated prime trust: harnmemDreamPrimeHost and harnmemDreamTrust are both absent' });
        return { source: 'untrusted', reason: 'no authenticated prime trust' };
    }
    // A review child is the only place the independent model may run, so the chain is refused outright
    // rather than falling back to an in-process "review" that would not be independent.
    if (typeof modelModule !== 'string' || !modelModule) return { source: 'unavailable', reason: 'dream_prime_provision_configuration' };
    let provision;
    try {
        provision = await provisionDreamPrime({ home: settings?.home, ctx, provider: route.provider, model: route.model,
            modelModule, modelRoots, env, log, ...basis });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log?.error?.('dream.prime.unavailable', { reason });
        return { source: 'failed', reason };
    }
    return { source: 'provisioned', provision,
        prime: { select: (items, signal) => provision.select(items, signal), run: input => provision.runner.run(input) },
        commands: provision.commands };
}

export async function startDreamService(ctx, manager, options = {}) {
    const { settings } = manager;
    if (!settings.governance?.dreamSchedule || settings.readOnly) return { wake() {}, async close() {} };
    const { installDreamActivity } = await import('./dream-activity.js');
    const activity = await installDreamActivity(ctx, manager);
    const log = options.log ?? manager.log;
    const wired = await wireDreamPrime({ ctx, settings, log, ...options });
    const prime = wired.prime && { select: wired.prime.select, run: input => activity.exclude(() => wired.prime.run(input)) };
    const actions = ctx.get?.('harnmemDreamActions');
    const runtime = createDreamRuntime({ settings, prime, lookup: actions?.lookup?.bind(actions), validateRefs: actions?.validateRefs?.bind(actions) });
    // This is a host-only, authenticated user command sink. Never register owner commands as agent tools.
    const commands = wired.commands;
    const detach = commands?.subscribe?.(async (exec, command) => {
        const owner = await commands.authorizeUser(exec);
        if (!owner || typeof owner.assertLease !== 'function') throw Error('authenticated user required');
        await owner.assertLease();
        if (command?.action === 'undo') return runtime.undo({ runId: command.runId, assertLease: owner.assertLease.bind(owner), owner });
        if (command?.action === 'revoke' && typeof owner.revoke === 'function') return owner.revoke(command.target);
        throw Error('unknown dream owner action');
    });
    const scheduler = new DreamScheduler(manager, { activity, missingDisplayThreshold: 20, debtThreshold: 20,
        judgmentIdleMs: 15 * 60_000, runMechanical: runtime.runMechanical, runJudgment: runtime.runJudgment });
    scheduler.wake();
    return { wake: () => scheduler.wake(), primeSource: wired.source,
        async close() { try { await scheduler.close(); } finally { try { await detach?.(); } finally { try { await wired.provision?.close(); } finally { await activity.close?.(); } } } } };
}