/** Public surface of @harnmem/core. Harness adapters should import from here only. */
export declare function assertSourceAdapterVersion(expected:string):Promise<void>;
export declare function lockHome<T>(store:{home:string}, fn:()=>Promise<T>, recover:false):Promise<T>;
export * from './lexical-source.js';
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
export {openPublishedReader,projectPublishedView,openDreamMaintenance,auditDraft,buildMigrationSidecar,buildFixQueue,renderDraftBody,FINGERPRINT_ALGO} from './source-dream-contract.js';
//# sourceMappingURL=index.d.ts.map