import type { Store, ShardRef } from './store.js';
import type { ShardIndexJson } from './indexer.js';
import type { LexicalProfile } from './lexical-source.js';
export declare const POINTER: '.lexical-current.pointer';
export interface ShardEntry {name:string; scope:'user'|'project'; seq:number; docs:number; hash:string; sourceKey:string}
export interface LexicalManifest {version:1; seq:number; builtAt:number; lexicalProfile:LexicalProfile<'authored_note'>; shards:ShardEntry[]}
export type BeforePublish = (candidate:{store:Store; manifest:LexicalManifest; pointerFile:string}) => void | Promise<void>;
export declare function compatibleProfile(value:unknown): boolean;
export declare function objectFile(store:Store, hash:string):string;
export declare function readSnapshot(store:Store): LexicalManifest | null;
export declare function cacheFiles(store:Store): {manifest:LexicalManifest;pointerFile:string;files:{name:string;file:string}[]} | null;
export declare function readObject(store:Store, entry?:ShardEntry): ShardIndexJson | null;
export declare function stageObject(store:Store, shard:ShardRef, data:ShardIndexJson, sourceKey:string): Promise<ShardEntry>;
export declare function publishSnapshot(store:Store, seq:number, shards:ShardEntry[], hooks?:{beforePublish?:BeforePublish;verifySources?:()=>Promise<void>}): Promise<LexicalManifest>;
