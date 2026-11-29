/** Public surface of @harnmem/core. Harness adapters should import from here only. */
export { exclusive as lockHome } from './home-lock.js';
export { HarnMem } from "./harnmem.js";
export { HARNMEM_API_VERSION } from "./types.js";
export { resolveHome } from "./home-layout.js";
export { estimateTokens, newMemoryId } from "./util.js";
export { deployDefaultAssets, findAssetRoot, listSynonymFiles, loadPromptAsset, loadSynonymGroups, parsePromptAsset, parseSynonymTable, readAssetRaw, } from "./assets.js";
export { renderHotContextSync, } from "./hot-context.js";
export { layoutHotContext, renderContextText, contextFooter, CONTEXT_HEADER, CONTEXT_FOOTER } from "./retrieval.js";
export { pendingSuggestions, resolveSuggestion } from './pending-suggestions.js';
export { MemoryInspector, openInspector } from "./inspect.js";
export { DEFAULT_SUGGEST_PROMPT, buildSuggestCorpus, buildSuggestPrompt, cleanTerm, harvestTerms, parseSuggestionGroups, suggestFromResponse, suggestSynonyms, validateSuggestions, } from "./suggest.js";
//# sourceMappingURL=index.js.map