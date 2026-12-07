import { createPublicKey } from 'node:crypto';
import { openDreamMaintenance } from '@harnmem/core';
import { createDreamPrimeModel } from './dream-prime-model.js';
import { createDreamPrimeRunner } from './dream-prime.js';
import { createDreamPrimeDraftProcess, createDreamPrimeReview } from './dream-prime-worker.js';

export async function primeTransports({ctx,routes,reviewTransport,draftModelModule,modelRoots,env,timeoutMs}){
  const encode=r=>JSON.stringify([r.provider,r.model]);
  async function transportEnv(route){
    const transport=await reviewTransport(route);
    if(transport?.provider!==route.provider || transport.model!==route.model || !transport.env?.PRIME_BASE_URL)throw Error('dream_prime_transport_mismatch');
    return {...transport.env,PRIME_PROVIDER:route.provider,PRIME_MODEL:route.model};
  }
  async function makeDraft(route){
    if(draftModelModule===undefined)return createDreamPrimeModel({ctx,...route,timeoutMs});
    return createDreamPrimeDraftProcess({route:encode(route),modelModule:draftModelModule,modelRoots,env:await transportEnv(route),timeoutMs});
  }
  return {primary:await makeDraft(routes.dream),backup:await makeDraft(routes.backup),reviewRoute:encode(routes.review),reviewEnv:await transportEnv(routes.review)};
}

// Call only in the trusted maintenance broker. Export runner, not these capabilities, to the scheduler.
export async function openDreamPrimeHost({ domain, inboxRoot, storeRoot, anchorRoot, anchorRequireFloor, anchorInit,
  approvalRoot, privateKey, identities, policy, ctx, routes, reviewTransport,
  modelModule, draftModelModule, modelRoots, env, timeoutMs }) {
  const roles = ['author','reviewer','publisher','user'];
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519' ||
      !roles.every(role => typeof identities?.[role] === 'string' && identities[role].trim()) ||
      new Set(roles.map(role => identities[role])).size !== roles.length ||
      !['active','authorityEpoch','evidenceRevision','authorizePrimeNote','authorizePrimeRef','verifyPrimeAlias'].every(k => typeof policy?.[k] === 'function')) throw Error('dream_prime_host_configuration');
  const {primary,backup,reviewRoute,reviewEnv}=await primeTransports({ctx,routes,reviewTransport,modelModule,draftModelModule,modelRoots,env,timeoutMs});
  const contexts = new WeakMap(), execs = Object.fromEntries(roles.map(role => {
    const exec = Object.freeze({});
    contexts.set(exec, Object.freeze({ domain, role, subject: identities[role] }));
    return [role, exec];
  }));
  const roleIs = role => c => c?.role === role;
  const host = {
    context(exec) { const c = contexts.get(exec); return c && policy.active(c) === true ? c : null; },
    canStage: roleIs('author'), maintainer: roleIs('author'), canReviewPrime: roleIs('reviewer'),
    canPublishPrime: roleIs('publisher'), canUndoPrime: roleIs('user'), isUserPrime: roleIs('user'),
    canPublish: () => false,
    authorityEpoch: c => policy.authorityEpoch(c), evidenceRevision: c => policy.evidenceRevision(c),
    authorizePrimeNote: (c, note, rev) => policy.authorizePrimeNote(c, note, rev),
    authorizePrimeRef: (c, ref) => policy.authorizePrimeRef(c, ref),
    verifyPrimeAlias: (c, item) => policy.verifyPrimeAlias(c, item),
  };
  const service = await openDreamMaintenance({ domain, inboxRoot, storeRoot, anchorRoot, anchorRequireFloor, anchorInit,
    host, primeOnly: true, prime: { approvalRoot, reviewer: identities.reviewer, publicKey: createPublicKey(privateKey) } });
  try {
    const writer = service.prime;
    const review = createDreamPrimeReview({ writer, reviewerExec: execs.reviewer, publisherExec: execs.publisher,
      approvalRoot, reviewer: identities.reviewer, privateKey, modelModule, modelRoots, env:reviewEnv, route:reviewRoute,
      timeoutMs: timeoutMs === undefined ? undefined : timeoutMs + 10_000 });
    const runner = createDreamPrimeRunner({ writer, authorExec: execs.author, model:primary, backup, review, reviewRoute });
    // The caller must expose owner operations exclusively through an authenticated user channel.
    return Object.freeze({ runner, store: service.store, close: service.close,
      owner: Object.freeze({ undo: target => writer.undo(execs.user, target), revoke: target => writer.revoke(execs.user, target) }) });
  } catch (error) { await service.close(); throw error; }
}
