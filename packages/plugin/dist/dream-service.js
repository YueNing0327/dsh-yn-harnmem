import { resolvePrimeRoutes } from './dream-prime-model.js';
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
    const routes=resolvePrimeRoutes(settings);
    if (!routes) return { source: 'unconfigured' };
    const injected = ctx?.get?.('harnmemDreamPrimeHost');
    // An opaque injected runner cannot attest its actual dispatch destinations.
    if(injected)return {source:'unavailable',reason:'role_routing_unverified'};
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
        provision = await provisionDreamPrime({ ...basis, home: settings?.home, ctx, routes, modelModule, modelRoots, env, log });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log?.error?.('dream.prime.unavailable', { reason });
        return { source: 'failed', reason };
    }
    return { source: 'provisioned', provision,
        prime: { select: (items, signal) => provision.select(items, signal), run: input => provision.runner.run(input) },
        commands: provision.commands };
}

export async function semanticCapability(settings, registry) {
 const reasons=[];
 for(const role of ['dream','review','backup']){
   const route=settings?.dreamRoles?.[role];
   if(!route?.provider || !route.model){reasons.push(role+':missing');continue;}
   try{if(await registry?.hasRoute?.(route.provider,route.model)!==true)reasons.push(role+':unavailable');}
   catch{reasons.push(role+':registry_error');}
 }
 return {enabled:reasons.length===0,reason:reasons.length?'未配置模型线路，语义梦停用':null,reasons};
}
export async function startDreamService(ctx, manager, options = {}) {
    const { settings } = manager;
    if (!settings.governance?.dreamSchedule || settings.readOnly) return { wake() {}, async close() {} };
    const { installDreamActivity } = await import('./dream-activity.js');
    const activity = await installDreamActivity(ctx, manager);
    const log = options.log ?? manager.log;
    let registry=options.registry;try{registry??=ctx.get?.('harnmemModelHost');}catch{}
    const capability=await semanticCapability(settings,registry);
    if(!capability.enabled)log?.warn?.(capability.reason,{reasons:capability.reasons});
    // Route discovery cannot grant any of the identities or ACLs needed for write-back.
    let p3Host;try{p3Host=ctx.get?.('harnmemDreamP3');}catch{}
    const wired=p3Host ? {source:'host'} : capability.enabled ? await wireDreamPrime({...options,ctx,settings,log}) :
        {source:'untrusted'};
    const sourceFor = status => status.enabled ? wired.source : status.reasons.some(reason=>reason.endsWith(':missing')) ? 'unconfigured' : 'unavailable';
    manager.dreamCapability=sourceFor(capability);manager.dreamSemantic=capability;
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
    const scheduler = new DreamScheduler(manager, { activity, capability:manager.dreamCapability, reconcile:runtime.reconcile, missingDisplayThreshold: 20, debtThreshold: 20,
        judgmentIdleMs: 15 * 60_000, runMechanical: runtime.runMechanical, runJudgment: runtime.runJudgment });
    let retentionTimer, maintenanceWork;
    if(p3Host){
        const {openCorrectionService}=await import('./dream-p3.js');
        async function maintenance(){
            const domains=await p3Host.maintenanceBindings?.()??[];
            for(const options of domains){
                const service=await openCorrectionService({...options,ctx,settings,registry});
                await service.maintainer.recover();
            }
        }
        const tick=()=>{if(!maintenanceWork)maintenanceWork=maintenance().catch(()=>log?.warn?.('dream.p3.maintenance_failed')).finally(()=>{maintenanceWork=undefined;});};
        tick();retentionTimer=setInterval(tick,3600000).unref();
    }
    if(p3Host){
        const {openCorrectionService}=await import('./dream-p3.js');
        const run=async input=>{
            await input.assertLease();input.signal?.throwIfAborted();
            const binding=await p3Host.bind(input);
            const service=await openCorrectionService({...binding.options,ctx,settings,registry});
            await service.maintainer.recover();
            const frozen=await service.maintainer.freeze(binding.freeze);
            const proposal=await service.propose(frozen,{ids:binding.noteIds,signal:input.signal});
            await input.assertLease();await p3Host.submitForApproval({runId:input.runId,frozen,proposal});
            return {status:'done',runId:input.runId,changed:0,pending:proposal.accepted.length,produced:true,consumedEvidenceKeys:[],quarantinedCount:0,resolved:[]};
        };
        scheduler.options.runJudgment=input=>activity.exclude(()=>run(input));
    }
    // Registrations and credentials can arrive after apply(). Ignore stale in-flight checks.
    let revision=0,closed=false,retryTimer;
    async function refreshRoutes(){
        if(closed)return;
        clearTimeout(retryTimer);
        const current=++revision, status=await semanticCapability(settings,registry);
        if(closed || current!==revision)return;
        manager.dreamSemantic=status;
        scheduler.options.capability=manager.dreamCapability=sourceFor(status);
        // Catalog guards can become ready after registration without emitting a model event.
        if(scheduler.options.capability==='unavailable' && !status.enabled) retryTimer=setTimeout(refreshRoutes,10000).unref();
        scheduler.wake();
    }
    const subscriptions=[
        ctx.on?.('internal/service',name=>{if(name==='llm'||name==='credentials')return refreshRoutes();}),
        ctx.on?.('llm/adapters-updated',refreshRoutes),
        ctx.on?.('llm/models-updated',refreshRoutes),
        ctx.on?.('credentials/reference-updated',refreshRoutes),
        ctx.on?.('loader/volatile-update',refreshRoutes),
    ];
    void refreshRoutes();
    scheduler.wake();
    return { wake: () => scheduler.wake(), get primeSource(){return manager.dreamCapability;},
        async close() { closed=true;clearTimeout(retryTimer);for(const stop of subscriptions)if(typeof stop==='function')await stop();clearInterval(retentionTimer);await maintenanceWork;try { await scheduler.close(); } finally { try { await detach?.(); } finally { try { await wired.provision?.close(); } finally { await activity.close?.(); } } } } };
}