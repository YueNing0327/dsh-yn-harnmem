"""Ornn8 Chat Memory Benchmark 2.2 adapter using vendored HarnMem core."""
from __future__ import annotations
import atexit, collections, json, math, os, re, subprocess, threading
from pathlib import Path
from bench22.systems import Retrieval, System

_ROOT = Path(__file__).resolve().parent
_WORKER = _ROOT / "worker.mjs"
_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]+|[a-z0-9]+")

def _tokens(text):
    out = []
    for run in _TOKEN_RE.findall(text.lower()):
        if ord(run[0]) < 128: out.append(run)
        else:
            out.extend(run)
            out.extend(run[i - 1:i + 1] for i in range(1, len(run)))
    return out

class _PythonBM25:
    """No-Node compatibility implementation of raw-dialogue BM25."""
    def __init__(self):
        self.docs, self.lengths, self.postings, self.total = [], [], collections.defaultdict(list), 0
    def add(self, text):
        idx = len(self.docs); tf = collections.Counter(_tokens(text))
        self.docs.append(tf); self.lengths.append(sum(tf.values())); self.total += self.lengths[-1]
        for term, count in tf.items(): self.postings[term].append((idx, count))
    def truncate(self, length):
        for idx in range(len(self.docs) - 1, length - 1, -1):
            for term in self.docs[idx]:
                self.postings[term].pop()
                if not self.postings[term]: del self.postings[term]
            self.total -= self.lengths[idx]
        del self.docs[length:]; del self.lengths[length:]
    def search(self, query, limit):
        n = len(self.docs)
        if not n or not self.total or not query.strip(): return []
        avg = self.total / n; scores = collections.defaultdict(float)
        for term in set(_tokens(query)):
            posting = self.postings.get(term, ()); df = len(posting)
            if not df: continue
            idf = math.log(1 + (n - df + 0.5) / (df + 0.5))
            for idx, tf in posting:
                length = self.lengths[idx]
                scores[idx] += idf * tf * 2.5 / (tf + 1.5 * (0.25 + 0.75 * length / avg))
        return [{"id": idx, "score": score} for idx, score in sorted(scores.items(), key=lambda pair: (-pair[1], pair[0]))[:limit]]

class _CoreWorker:
    def __init__(self):
        node = os.environ.get("HMEM_NODE", "node")
        try:
            self.proc = subprocess.Popen([node, str(_WORKER)], cwd=str(_ROOT), stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8", bufsize=1)
        except OSError as exc:
            raise RuntimeError("HarnMem adapter needs Node.js >=22.15; set HMEM_NODE to its executable") from exc
        self.lock = threading.Lock(); self.size = 0; atexit.register(self.close)
    def call(self, payload):
        with self.lock:
            if self.proc.poll() is not None: raise RuntimeError("HarnMem Node worker exited unexpectedly")
            self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n"); self.proc.stdin.flush()
            line = self.proc.stdout.readline()
            if not line: raise RuntimeError("HarnMem Node worker closed its protocol stream")
            response = json.loads(line)
            if not response.get("ok"): raise RuntimeError("HarnMem core: " + str(response.get("error", "unknown error")))
            return response.get("result")
    def close(self):
        proc = getattr(self, "proc", None)
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try: proc.wait(timeout=2)
            except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=2)

class HarnMemCore(System):
    name = "harnmem-core-r2r3.13"
    TOP_K, RECENT = 10, 6
    def __init__(self, gw=None):
        self.turns = []
        try: budget = int(os.environ.get("HMEM_BUDGET_TOKENS", "1500"))
        except ValueError as exc: raise ValueError("HMEM_BUDGET_TOKENS must be 1500 or 3000") from exc
        if budget not in (1500, 3000): raise ValueError("HMEM_BUDGET_TOKENS must be 1500 or 3000")
        self.budget_tokens, self.max_chars = budget, int(budget / 0.70)
        self.worker = None; self.fallback = None
        try:
            self.worker = _CoreWorker(); self.worker.call({"op": "size"})
        except RuntimeError:
            if self.worker: self.worker.close(); self.worker = None
            if os.environ.get("HMEM_PYTHON_FALLBACK") != "1": raise
            self.fallback = _PythonBM25()
    @staticmethod
    def _round_text(turn):
        return "用户：" + str(turn.get("user", "") or "") + "\n助手：" + str(turn.get("assistant", "") or "")
    def _add(self, idx, text):
        if self.worker: self.worker.call({"op": "add", "id": idx, "body": text})
        else: self.fallback.add(text)
    def _search(self, query, limit):
        return self.worker.call({"op": "search", "query": query, "limit": limit}) if self.worker else self.fallback.search(query, limit)
    def _truncate(self, length):
        if self.worker: self.worker.call({"op": "truncate", "length": length})
        else: self.fallback.truncate(length)
    def ingest(self, turn):
        record = dict(turn); number = int(record.get("turn", len(self.turns) + 1))
        if number != len(self.turns) + 1: raise ValueError("ingest turns must be consecutive and 1-based")
        self._add(len(self.turns), self._round_text(record)); record["turn"] = number; self.turns.append(record)
    def mark(self): return len(self.turns)
    def rewind(self, token):
        if isinstance(token, bool) or not isinstance(token, int) or token < 0 or token > len(self.turns): raise ValueError("invalid HarnMem checkpoint")
        self._truncate(token); del self.turns[token:]
    @staticmethod
    def _time_label(turn): return str(turn.get("time", "") or "").strip() or "时间未知"
    def _render(self, selected):
        groups = []
        for rec in sorted(selected, key=lambda item: item["turn"]):
            label = self._time_label(rec)
            if groups and groups[-1]["time"] == label and groups[-1]["last"] + 1 == rec["turn"]:
                groups[-1]["records"].append(rec); groups[-1]["last"] = rec["turn"]
            else: groups.append({"time": label, "first": rec["turn"], "last": rec["turn"], "records": [rec]})
        blocks = []
        for group in groups:
            first, last = group["first"], group["last"]
            tag = str(first) if first == last else f"{first}-{last}"
            body = "\n".join(self._round_text(rec) for rec in group["records"])
            blocks.append(f"[{group['time']}] [turn {tag}]\n{body}")
        guide = "仅在记忆与问题相关时使用；不确定时请明确表示不确定。"
        return guide if not blocks else guide + "\n\n【过去的聊天记忆】\n" + "\n\n".join(blocks)
    def retrieve(self, question, now, cutoff_turn, item_id=None):
        cutoff = int(cutoff_turn); eligible = [rec for rec in self.turns if rec["turn"] <= cutoff]
        priority, seen = [], set()
        if eligible:
            for hit in self._search(str(question or ""), len(self.turns)):
                idx = hit.get("id")
                if isinstance(idx, int) and 0 <= idx < len(self.turns):
                    number = self.turns[idx]["turn"]
                    if number <= cutoff and number not in seen:
                        priority.append(number)
                        seen.add(number)
                        if len(priority) >= self.TOP_K:
                            break
            recent = [rec["turn"] for rec in eligible[-self.RECENT:]][::-1]
            priority.extend(n for n in recent if n not in seen)
        by_turn = {rec["turn"]: rec for rec in eligible}; selected = []
        for number in priority:
            candidate = selected + [by_turn[number]]
            if len(self._render(candidate)) <= self.max_chars: selected = candidate
        prompt = self._render(selected); used = sorted(rec["turn"] for rec in selected)
        if used and used[-1] > cutoff: raise AssertionError("retrieval exceeded cutoff")
        return Retrieval(prompt, used, {"retrieved_turns": used, "budget_tokens": self.budget_tokens})
    def close(self):
        if self.worker: self.worker.close()

def build(gw=None): return HarnMemCore(gw)
