/**
 * Structural types for the DSH host objects this plugin touches.
 *
 * The real `@deepseek-ai/*` packages are shipped inside DSH's `app.asar` and are
 * not installable into this workspace, so the runtime imports them as bare peer
 * specifiers and these local interfaces describe only the shapes actually used.
 * Evidence baseline: DSH 0.2.1-rc.2 asar string probe + source checkout
 * 0.1.3-alpha.1 (see `docs/design/08-dsh-adapter.md` §3 and
 * `docs/research/dsh-impl-notes.md`). Facts marked in that design as `[verified]`
 * are reflected here; the rest stays structurally tolerant on purpose: a shape
 * mismatch degrades the feature instead of crashing the host.
 */
export {};
//# sourceMappingURL=host.js.map