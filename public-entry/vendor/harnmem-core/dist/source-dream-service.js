// Explicit single-domain maintenance service. Opening this initializes private stores;
// do not mount it on a read host. Roots and policy callbacks are provisioned out-of-band.
import {isolatedRoots,deploymentFloor} from './source-integrity-roots.js';
import {createPrimeWorkflow} from './source-dream-prime.js';
import {createPrimeApprovalVerifier} from './source-dream-approval.js';
import {openDreamInbox} from './source-dream-inbox.js';import {openPublishStore} from './source-publish-store.js';import {createDreamWorkflow} from './source-dream-workflow.js';
export async function openDreamMaintenance({domain,inboxRoot,storeRoot,anchorRoot,anchorRequireFloor,anchorInit,host,prime,primeOnly=false}){
 if(typeof domain!=='string'||!domain||!host)throw Error('invalid maintenance configuration');
 const [a,b,c,approvalRoot]=isolatedRoots(inboxRoot,storeRoot,anchorRoot,...(prime ? [prime.approvalRoot] : []));
 const approve=prime&&createPrimeApprovalVerifier({approvalRoot,otherRoots:[a,b,c],reviewer:prime.reviewer,publicKey:prime.publicKey,clock:host.clock});
 const store=await openPublishStore({root:b,anchorRoot:c,anchorInit:anchorInit===true,anchorRequireFloor:deploymentFloor(anchorRequireFloor),namespace:domain,writer:'dream'});let inbox;
 try{inbox=openDreamInbox(a);const writer=primeOnly?undefined:createDreamWorkflow({...host,inbox,storeFor:d=>{if(d!==domain)throw Error('wrong domain');return store}});
 const primeWriter=prime&&createPrimeWorkflow({domain,store,inbox,host,approve,clock:host.clock});
 return {writer,prime:primeWriter,async close(){try{inbox.close()}finally{await store.close()}},store};}catch(e){try{inbox?.close()}finally{await store.close()}throw e;}
}
