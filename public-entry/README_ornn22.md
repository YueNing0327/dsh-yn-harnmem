# HarnMem Online Notes for Ornn8 Chat Memory Benchmark 2.2

The submitted entry extracts notes online from ingested turns and searches them using the vendored HarnMem core r2r3.13 lexical index. It ships no benchmark data, extraction cache, or persona-specific configuration.

## Requirements

- Python 3.10+ with the official harness dependencies already installed; the adapter itself uses only the standard library.
- Node.js >=22.15 on PATH, or set `HMEM_NODE` to a compatible executable. The resident worker uses JSON Lines over stdin/stdout, makes no network requests, and needs no npm install.
- Node.js is optional. If the interpreter cannot be started, the adapter falls back to a standard-library BM25 index built into `adapter/harnmem_ornn22.py`; no environment variable enables or disables it. On the 2.2 dev histories both backends return identical rankings (M01: first 2500 turns x 30 questions; M02: all 5413 turns x 80 questions, identical top-20 and identical top-5). The fallback is slower per query on long histories (about 14 ms vs 3.4 ms over 5413 turns) and does not change the memory text returned.
- The vendored `@harnmem/core` version 0.4.55-r2r3.13 declares zero runtime dependencies.
- The evaluator supplies the release data and `OPENAI_BASE_URL`. Only the official gateway is used. The model list is `deepseek-v4.1-flash`: the adapter uses it for online extraction (`X-Bench-Phase: ingest`); the official harness uses it for answering and judging. There are no embedding or reranking models and no provider credentials in the adapter.

## Run from a clean checkout

Place `public-entry` and a clean `chat-memory-benchmark` checkout side by side. In PowerShell, from their parent directory:

```powershell
$env:PYTHONPATH = (Resolve-Path ./public-entry/adapter).Path
Set-Location ./chat-memory-benchmark/benchmark-2.2/harness
python -B -m unittest discover -s ../../tests -p "test_bench22*.py"
```

Set `OPENAI_BASE_URL` to the evaluator-provided gateway. From the harness directory, with the dev release already present at `../dataset` (or substitute the supplied release path):

```powershell
python -B -m harnmem_entry main --release ../dataset --split dev --run harnmem-dev-smoke --limit 3 --workers 6
# Natural board (optional):
python -B -m harnmem_entry natural run --release ../dataset --natural ../dataset/natural --split dev --run harnmem-natural-smoke --sample 3 --workers 6
python -B -m harnmem_entry main --release ../dataset --split dev --run harnmem-sentinel --sentinel --sentinel-n 12
```

The sentinel skips answering and judging, but online ingestion still calls the gateway. Sampling or limiting questions does not preclude ingesting substantial history. Use a fresh run name for a clean scored smoke. No network other than the gateway is needed once the harness dependencies and release files are in place. For a local metering shim, ensure its gateway usage ledger is available to the harness at `runs/bench22/spend-ledger.jsonl` before scoring summarizes the run.

The launcher registers the entry before loading the official runner; it does not edit the harness. Use `main` for both personas in one run (do not pass `--persona`), and `natural run` for the separate natural-use board (also pass the official `--natural` release argument). An evaluator embedding the entry directly can call `harnmem_entry.register(bench22.systems.REGISTRY)` before importing the runner.

| Board | System | Estimated memory-token budget | Note date annotations |
|---|---|---:|---|
| Main (both personas) | `harnmem-notes-online` | 2500 | On for questions matching a time expression |
| Natural | `harnmem-notes-online-natural` | 1500, expanding to 2500 when the top lexical score is at least 16 and its title matches at least three distinct question bigrams | On |

## Behavior

On the main board, `TIME_TERMS` and `DATE_PATTERN` in the online adapter match time expressions in the question. A match enables source dates and relative-date annotations for notes. Raw excerpts always carry their source dates. Both histories use the same rule.

A gap strictly greater than 45 minutes closes a segment. Ingest schedules extraction for closed segments using only the turn number, logical time, user text, and assistant text. Extraction concurrency can be configured with `HMEM_NOTES_WORKERS` (default 18). Nothing is pre-extracted, loaded from disk as memory, or persisted across runs.

Retrieval waits for ingestion work already scheduled for the eligible prefix. It searches the eligible notes and includes original text as a fallback, including the six most recent eligible rounds. It performs no model calls or updates to stored memory. The reported `used_turns` lists the source turns included in the rendered memory, never beyond the cutoff. Natural-use probes do not schedule tail extraction; rewind removes the probe tail without replay. The official answer and judge prompts are unchanged.

The standalone raw-round adapter in `adapter/harnmem_ornn22.py` is a development baseline, not the registered entry. Its optional stdlib BM25 fallback (`HMEM_PYTHON_FALLBACK=1`) is not supported by the submitted online adapter. The submitted entry requires Node.

## License and provenance

The package is MIT licensed; the vendored core retains its own MIT license. The existing lexical collection extension provides a tail truncation operation for the raw-round baseline. See the vendored package metadata for upstream provenance and [ENTRY.md](ENTRY.md) for submission metadata.
