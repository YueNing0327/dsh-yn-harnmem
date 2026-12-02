import type { DedupeSuggestion } from './types.js';
/** Local audit only. Supersede, keep-both and dismissed close a pair permanently.
 * Both endpoints must currently be active for an unclosed suggestion to appear. */
export declare function pendingSuggestions(home: string): Promise<Array<{id: string; suggestion: DedupeSuggestion}>>;
export declare function resolveSuggestion(home:string, review:{id:string; verdict:"keep-both"|"dismissed"; readOnly?:boolean},config?:{readOnly?:boolean}):Promise<void>;
