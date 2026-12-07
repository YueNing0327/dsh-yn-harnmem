/** Public surface of @harnmem/core. Harness adapters should import from here only. */
// Deliberately lazy: the legacy path never reads a new manifest or opens the anchored store.
export async function assertSourceAdapterVersion(expected) {
    const {default: pkg} = await import('../package.json', {with:{type:'json'}});
    if (pkg.name !== '@harnmem/core' || pkg.version !== expected) throw Error('incompatible source core');
}
export { createEvidenceBroker } from './dream-p2-broker.js';
export { openDreamP2 } from './dream-p2.js';
export { exclusive as lockHome } from './home-lock.js';
export {redactText,redactTextV1,redactFields,sensitiveText,credentialField,redactedEntries} from './record-policy.js';
export { EXTRACT_WINDOW, LEGACY_EXTRACT_WINDOW, MAX_EXTRACT_UNITS, EXACT_WIKILINK_RE, hasRelationSentenceWithWikilink, resolvePrompt, extractionDigestPrefix, buildDigest } from "./extract.js";
export { parseTimeExpression, extractNoteDates, hasDeadlineIntent } from "./text.js";
export { lexicalProfile, sourceTermBag, bm25TermScore, lexicalEvidence, compareLexical, createLexicalCollection } from './lexical-source.js';
export { HarnMem } from "./harnmem.js";
export { sharedRecords } from './shared-layer.js';
export { HARNMEM_API_VERSION } from "./types.js";
export { resolveHome } from "./home-layout.js";
export { estimateTokens, newMemoryId } from "./util.js";
export { deployDefaultAssets, findAssetRoot, listSynonymFiles, loadPromptAsset, loadSynonymGroups, parsePromptAsset, parseSynonymTable, readAssetRaw, } from "./assets.js";
export { renderHotContextSync, } from "./hot-context.js";
export { isCurrentlyValid, hasVerifiableHistoricalBytes, layoutHotContext, renderContextText, contextFooter, CONTEXT_HEADER, CONTEXT_FOOTER } from "./retrieval.js";
export { pendingSuggestions, resolveSuggestion } from './pending-suggestions.js';
export { MemoryInspector, openInspector } from "./inspect.js";
export { DEFAULT_SUGGEST_PROMPT, buildSuggestCorpus, buildSuggestPrompt, cleanTerm, harvestTerms, parseSuggestionGroups, suggestFromResponse, suggestSynonyms, validateSuggestions, } from "./suggest.js";
export {FIXED_CONTRACT, ANSWER_CONTRACT_CODE, UNVERIFIED_TEXT} from './source-v3-answer.js';
export { classifyV3, adjudicationForBridge, queryAnchors } from './source-abstain-v3.js';
export {createOfflineSourceHost} from './source-host.js';
export {renderSourceHot} from './source-hot.js';
export {buildSourceSidecar,openSourceSidecar} from './source-sidecar.js';
// Lazy import keeps disabled mode independent of the R1 SQLite/runtime requirements.
export function createSourceBridge(host, options) {
    let bridge; return { async execute(...args) { bridge ??= import('./source-bridge.js').then(m=>m.createSourceBridge(host,options)); return (await bridge).execute(...args); } };
}
// The core entry stays side-effect-free. SQLite / filesystem writers load only on explicit maintenance open.
export {hashPrime, verifyPrimePacket, writePrimeApproval} from './source-dream-approval.js';
export {openPublishedReader,publishedSnapshotSource,projectPublishedView} from './source-published-view.js';
export async function openDreamMaintenance(options){return (await import('./source-dream-service.js')).openDreamMaintenance(options)}
export {auditDraft,buildMigrationSidecar,buildFixQueue,renderDraftBody,FINGERPRINT_ALGO} from './source-draft-audit.js';
//# sourceMappingURL=index.js.map