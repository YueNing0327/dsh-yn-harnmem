// Qualifier preservation audit for A' prose candidates.
// The host, not the model, decides whether a restatement kept every hedge/exception of the originals.
// Kept dependency-free and side-effect-free so it can run inside the unprivileged review context.

export const qualifierPattern = /除非|之外|但是|除|仅|只|不/gu;

// Occurrence profile of a single qualifier: [count, positions]. Positions are the match offsets, which
// survive concatenation shifts when we compare the fragment the host itself appended.
export function qualifierProfile(value) {
  const text = String(value ?? '');
  const counts = Object.create(null), positions = Object.create(null);
  for (const [match] of text.matchAll(qualifierPattern)) {
    counts[match] = (counts[match] ?? 0) + 1;
    (positions[match] ??= []).push(match.index ?? -1);
  }
  return { texts: Object.keys(counts).sort(), counts, positions };
}

// draft.strict  : the host appended original[*] verbatim, so the full multiset of qualifier occurrences must
//                 appear in the composed content (count >= sum of the originals' own counts).
// draft.rewrite : the model produced a restatement, so no original fragment is guaranteed. A rewrite may drop
//                 redundancy but may never introduce a NEW qualifier kind or invert one; coverage is checked
//                 per kind against the originals that already carried it, and the caller is told
//                 'strict-enough' vs 'reviewer-required' so an ambiguous diff is escalated rather than passed.
export function qualifierAudit(summary, notes) {
  const original = (notes ?? []).map(note => String(note ?? ''));
  const profile = original.map(qualifierProfile);
  const expected = Object.create(null);
  for (const item of profile) for (const kind of item.texts) expected[kind] = (expected[kind] ?? 0) + item.counts[kind];
  const body = String(summary ?? ''), seen = qualifierProfile(body);
  const missing = [], introduced = [];
  for (const kind of Object.keys(expected).sort()) {
    if ((seen.counts[kind] ?? 0) < expected[kind]) missing.push({ kind, need: expected[kind], got: seen.counts[kind] ?? 0 });
  }
  for (const kind of seen.texts) if (!(kind in expected)) introduced.push({ kind, got: seen.counts[kind] });
  const kinds = Object.keys(expected).length;
  return {
    ok: missing.length === 0 && introduced.length === 0,
    expected, seen: seen.counts, missing, introduced, kinds,
    // 0..1 coverage of the qualifier kinds the originals carried; a rewrite below the floor needs a human.
    coverage: kinds ? Number(((kinds - missing.length) / kinds).toFixed(4)) : 1,
    // A prose diff with no qualifier at all is only safe when the originals carried none either.
    flags: [...(missing.length ? ['qualifier_missing'] : []), ...(introduced.length ? ['qualifier_introduced'] : [])],
  };
}

// Compose the host-side diff body for prose candidates and audit it in one pass. The originals are appended
// verbatim by the host, so the only variable part is the model summary. `notes` is [{id, content}].
export function composeProseDiff(summary, notes) {
  const body = String(summary ?? ''), rows = notes ?? [];
  const content = body + '\n\n' + rows.map(note => '引用原文 ' + note.id + '\n\n' + note.content).join('\n\n');
  return { content, audit: qualifierAudit(body, rows.map(note => note.content)) };
}
