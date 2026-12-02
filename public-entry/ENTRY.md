# Ornn8 Chat Memory Benchmark 2.2: freeze submission draft

| Field | Value |
|---|---|
| Kind | 提交冻结版本 |
| System name | HarnMem Online Notes |
| Repository (proposed) | https://github.com/YueNing0327/dsh-yn-harnmem — package in `public-entry/` |
| License | MIT |
| Frozen configuration | Both main histories use `harnmem-notes-online`, a 2500-token budget and note date annotations when the question contains a time expression. Natural uses `harnmem-notes-online-natural` with note date annotations and a 1500-token budget. It expands to 2500 when the top lexical score reaches 16 and its title matches at least three distinct question bigrams. |
| Frozen commit or tag | Tag `ornn22-freeze-2026-12-03` (annotated tag on the frozen state of `public-entry/`); the commit it points at is authoritative. |
| Models | `deepseek-v4.1-flash` only: online note extraction via the evaluator gateway, and official answering and judging via the same gateway. No local, embedding, or reranking models. |
| Contact | GitHub [@YueNing0327](https://github.com/YueNing0327); replies on the submission issue. |

Setup and commands: [README_ornn22.md](README_ornn22.md). The adapter contains no benchmark-persona customization, provider keys, or offline notes cache. All model requests go through the evaluator gateway. The submitter must confirm the rules and the published MIT-licensed commit or tag before filing the form.

Estimated sealed-run total, including ingestion, answering and judging: **¥21.9** central (about **¥28.1** below the ¥50 ceiling); **¥40.11** conservative stress scenario (about **¥9.89** below the ceiling). These are planning estimates, not an upper bound; full natural-board grading volume is uncertain. The official ¥50 stop and invalidation rule still applies.
