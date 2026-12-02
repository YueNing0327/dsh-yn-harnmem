import os
import subprocess
import sys
import unittest
from pathlib import Path

ENTRY = Path(__file__).resolve().parents[1]
HARNESS = Path(os.environ.get("BENCH22_HARNESS", ENTRY.parent / "upstream" / "benchmark-2.2" / "harness"))
sys.path.insert(0, str(HARNESS))
sys.path.insert(0, str(ENTRY / "adapter"))
os.environ.pop("HMEM_PYTHON_FALLBACK", None)

from harnmem_ornn22 import HarnMemCore


def node_available():
    """True only when the vendored core worker's interpreter can actually be started."""
    try:
        subprocess.run([os.environ.get("HMEM_NODE", "node"), "--version"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def turn(number, user, assistant, time="2030-01-01"):
    return {"turn": number, "time": time, "user": user, "assistant": assistant}


@unittest.skipUnless(node_available(), "the vendored core worker tests need Node.js >=22.15")
class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.system = HarnMemCore()

    def tearDown(self):
        self.system.close()

    def test_cutoff_filter_budget_and_read_only(self):
        self.system.ingest(turn(1, "We planted oregano in the north garden.", "Oregano is thriving."))
        self.system.ingest(turn(2, "A future marker is future-canary-9281.", "Future details future-canary-9281."))
        before = self.system.mark()
        result = self.system.retrieve("future-canary-9281 oregano", "2030-01-03", 1)
        self.assertEqual(self.system.mark(), before)
        self.assertTrue(all(t <= 1 for t in result.used_turns))
        self.assertNotIn("future-canary-9281", result.prompt)
        self.assertTrue(result.prompt.startswith("仅在记忆与问题相关时使用"))
        self.assertIn("[turn 1]", result.prompt)

    def test_checkpoint_truncate_and_reuse(self):
        self.system.ingest(turn(1, "I prefer green tea.", "Noted."))
        token = self.system.mark()
        self.system.ingest(turn(2, "The temporary fruit is quince.", "Quince."))
        self.system.rewind(token)
        self.assertEqual(self.system.mark(), token)
        self.system.ingest(turn(2, "The lasting fruit is plum.", "Plum."))
        result = self.system.retrieve("plum", "2030-01-03", 2)
        self.assertIn(2, result.used_turns)
        self.assertNotIn("quince", result.prompt.lower())

    def test_rejects_nonconsecutive_turns(self):
        with self.assertRaises(ValueError):
            self.system.ingest(turn(2, "skip", "turn"))


class FallbackTests(unittest.TestCase):
    def test_notes_online_runs_without_node(self):
        import harnmem_notes_online
        saved = os.environ.get("HMEM_NODE")
        os.environ["HMEM_NODE"] = "no-such-node-executable"
        try:
            system = harnmem_notes_online.HarnMemNotesOnline()
            try:
                self.assertEqual(type(system.worker).__name__, "_FallbackIndex")
                system.worker.call({"op": "add", "id": 0, "body": "We planted oregano in the north bed."})
                system.worker.call({"op": "add", "id": 1, "body": "The plum tree stands by the shed."})
                hits = system.worker.call({"op": "search", "query": "oregano north bed", "limit": 2})
                self.assertEqual([hit["id"] for hit in hits], [0])
                system.worker.call({"op": "truncate", "length": 1})
                self.assertEqual(system.worker.call({"op": "size"}), {"size": 1})
            finally:
                system.close()
        finally:
            if saved is None:
                os.environ.pop("HMEM_NODE", None)
            else:
                os.environ["HMEM_NODE"] = saved


if __name__ == "__main__":
    unittest.main()
