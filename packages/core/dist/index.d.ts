/** Public surface of @harnmem/core. Harness adapters should import from here only. */
export type DreamPatch = {key:string;kind:'correct'|'suppress'|'pin';domain:string;refs:{id:string;quote:string;sha256:string}[];changes:{id:string;base:string;revision:number;content:string;pinned?:boolean}[]};
export interface DreamEvidenceRequest {domain:string;ref:string;purpose:'dream';audience:'maintainer'}
export interface DreamEvidenceGrant {domain:string;id:string;purpose:'dream';audience:'maintainer';authorized:boolean;sensitive:boolean;until:number;sha256:string}
export declare function createEvidenceBroker(options:{permission:(request:DreamEvidenceRequest)=>Promise<DreamEvidenceGrant|null>;readOriginal:(request:{domain:string;ref:string;readOnly:true})=>Promise<{id:string;domain:string;text:string;sensitive:boolean}|null>;clock?:()=>number}):(request:DreamEvidenceRequest)=>Promise<DreamEvidenceGrant & {text:string}>;
export declare function openDreamP2(options:{engine:import('./harnmem.js').HarnMem;vault:string;broker:(request:DreamEvidenceRequest)=>Promise<(DreamEvidenceGrant & {text:string})|null>;listRefs:(domain:string)=>Promise<string[]>;authorize:(request:{action:string;domain:string;id:string})=>Promise<{role:'maintainer'|'committer';id:string;authorized:boolean}|null>;authorizeWorker:(request:{action:'stage';domain:string;batch:string})=>Promise<{role:'worker';id:string;authorized:boolean}|null>;settings?:{dreamRoles?:Partial<Record<'dream'|'review'|'backup',{provider:string;model:string}>>;dreamReaderDenyList?:string[]};semanticStatus?:{enabled:boolean;reasons?:string[]};authorizeReader?:(context:{domain:string;batch:string})=>Promise<{authorized:boolean;kind?:'comparison';role?:'dream'|'review'|'backup';route?:{provider:string;model:string}}|null>;readShadowEvidence?:(request:{root:string;project:string;sessionId:string;messagesOnly:true;readOnly:true})=>Promise<unknown>;writeShadowEvidence?:(event:{shadow:string;domain:string;ref:string;text:string;at:number})=>Promise<{session:string;seq:number}>;clock?:()=>number}):Promise<{
  domain:string;reader:{issueComparison(batch:string,ttl?:number):Promise<{batch:string;token:string;expiresAt:number}>;readComparison(grant:{batch:string;token:string}):Promise<{batch:string;domain:string;at:number;expiresAt:number;parentSha256:string;sessions:Record<string,unknown[]>}>;readInputs(batch:string):Promise<{domain:string;at:number;until:number;records:{id:string;sha256:string;revision:number;content:string}[];coordinates:Record<string,{session:string;seq:number}>;watermark:Record<string,string>}>;readRaw(batch:string,sessionId:string):Promise<unknown>};worker:{stage(batch:string,token:string,items:DreamPatch[]):Promise<{seal:string;accepted:string[];omitted:{code:string}[]}>};
  maintainer:{revokeComparison(batch:string):Promise<void>;listReports():Promise<{batch:string;rows:{key:string;status:string}[];actions:{batch:string;key:string}[];batchUndo:boolean}[]>;recover():Promise<void>;finishDream(batch:string):Promise<void>;freeze(input:{shadowRoot:string;bank:string;caseId:string;ttl?:number}):Promise<{id:string;token:string;shadow:string;off:string;manifest:string;parentSha256:string}>;approve(batch:string,seal:string,keys:string[]):Promise<{shadow:string;manifest:string;seal:string;keys:string[]}>;commit(batch:string,token:string):Promise<{key:string;status:string;auditError?:string}[]>;undo(batch:string,key?:string,options?:{skipModified?:boolean}):Promise<{restored:string[];skipped:string[];reportError?:string;auditError?:string}>;discard(batch:string):Promise<void>;daily(batch:string):Promise<void>;listUndo():Promise<{batch:string;key:string;kind:string}[]>};
}>;
export declare function assertSourceAdapterVersion(expected:string):Promise<void>;
export { isCurrentlyValid } from "./retrieval.js";
export declare function lockHome<T>(store:{home:string}, fn:()=>Promise<T>, recover:false):Promise<T>;
export * from './lexical-source.js';
export declare function redactTextV1(text: string): string;
export declare function credentialField(key: unknown, value: unknown): boolean;
export declare function redactedEntries<K extends string | symbol>(keys: K[]): [K, string | symbol][];
export { HarnMem, type SessionStartInput } from "./harnmem.js";
export type { BudgetConfig, ConsolidateOptions, ConsolidationReport, ContextBlock, ContextReason, HarnMemConfig, ExtractLlmConfig, ExtractResult, ExtractStatus, DedupeSuggestion, ForgetResult, GovernanceConfig, HarnessId, ImportOptions, ImportRecord, ImportResult, LlmFn, LlmRequest, LlmResponse, MemoryCategory, MemoryRecord, MemoryScope, MemorySource, MemoryStatus, MemoryType, ReadOptions, ReadResult, RestoreResult, RetrievalConfig, SearchHit, SearchOptions, SearchResult, ScoreParts, SessionEndInput, Stats, TranscriptMessage, WriteAction, WriteConfig, WriteInput, WriteResult, } from "./types.js";
export { HARNMEM_API_VERSION } from "./types.js";
export { resolveHome } from "./home-layout.js";
export { estimateTokens, newMemoryId } from "./util.js";
export { deployDefaultAssets, findAssetRoot, listSynonymFiles, loadPromptAsset, loadSynonymGroups, parsePromptAsset, parseSynonymTable, readAssetRaw, } from "./assets.js";
export type { PromptAsset } from "./assets.js";
export type { ProjectInfo } from "./project.js";
export { renderHotContextSync, type SyncHotContextOptions, type SyncHotContextResult, } from "./hot-context.js";
export { layoutHotContext, renderContextText, contextFooter, CONTEXT_HEADER, CONTEXT_FOOTER } from "./retrieval.js";
export type { HotContextLayout, HotContextOptions, HotDigest } from "./retrieval.js";
export { pendingSuggestions, resolveSuggestion } from './pending-suggestions.js';
export { MemoryInspector, openInspector } from "./inspect.js";
export type { InspectContext, InspectContextOptions, InspectFileError, InspectIndexOptions, InspectIndexStatus, InspectIndexText, InspectIssue, InspectList, InspectListOptions, InspectMemory, InspectOverview, InspectOverviewOptions, InspectProject, InspectReadOptions, InspectRow, InspectShard, MemoryInspectorOptions, } from "./inspect.js";
export { DEFAULT_SUGGEST_PROMPT, buildSuggestCorpus, buildSuggestPrompt, cleanTerm, harvestTerms, parseSuggestionGroups, suggestFromResponse, suggestSynonyms, validateSuggestions, } from "./suggest.js";
export type { HarvestedTerm, SuggestMessage, SuggestOptions, SuggestPrompt, SuggestProposal, SuggestRecord, SuggestRejection, SuggestRunResult, } from "./suggest.js";
export declare const FIXED_CONTRACT: '先核对材料是否直接说到所问之事；只部分支持时，只答已知部分并点名缺项。';
export declare const ANSWER_CONTRACT_CODE: 'fixed';
export declare const UNVERIFIED_TEXT: '目前无法核实';
export {createOfflineSourceHost,createSourceBridge,buildSourceSidecar,openSourceSidecar,renderSourceHot} from './source-contract.js';
export type {PublishedCheckpoint} from './source-dream-contract.js';
export {openPublishedReader,publishedSnapshotSource,projectPublishedView,openDreamMaintenance,auditDraft,buildMigrationSidecar,buildFixQueue,renderDraftBody,FINGERPRINT_ALGO} from './source-dream-contract.js';
//# sourceMappingURL=index.d.ts.map