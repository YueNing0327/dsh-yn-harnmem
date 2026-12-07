#!/usr/bin/env node
// Run from a maintainer-owned host profile. The private adapter authenticates
// the invoking principal, binds the home and exposes only maintainer capabilities.
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const [action,batch,...args]=process.argv.slice(2);
const adapter=process.env.HARNMEM_MAINTAINER_ADAPTER;
if(!adapter||!path.isAbsolute(adapter)||!['approve','commit','undo','discard','report'].includes(action)) throw Error('MAINTAINER_CONFIG');
const {openOperator}=await import(pathToFileURL(adapter));
const {maintainer,leaseFor,close}=await openOperator();
try {
 if(action==='approve'){const [seal,...keys]=args;console.log(JSON.stringify(await maintainer.approve(batch,seal,keys)));}
 if(action==='commit')console.log(JSON.stringify(await maintainer.commit(batch,await leaseFor(batch))));
 if(action==='undo')console.log(JSON.stringify(await maintainer.undo(batch,args.find(arg=>arg!=='--skip-modified'),{skipModified:args.includes('--skip-modified')})));
 if(action==='report')await maintainer.daily(batch);
 if(action==='discard')await maintainer.discard(batch);
}finally{await close?.();}
