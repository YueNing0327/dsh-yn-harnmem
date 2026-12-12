"""Unit tests for twinwake L4 packaging, relative-date annotation, status updates,
long-letter sibling throttling, 4,500-token hard cap, zero persona literals, and REME_TWINWAKE=0.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import sys
import unittest

# Allow direct import of reme.twinwake package from repository root.
_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from reme.twinwake import enabled
from reme.twinwake.l4_pack import (
    ANTI_FABRICATION_CONTRACT,
    DEFAULT_BUDGET,
    annotate_entry_body,
    annotate_relative_dates,
    detect_status_updates,
    pack_l4_context,
    r2_guard_enabled,
    sanitize_card_avoid,
    select_neighbors,
)


def _count_tokens(text: str) -> int:
    try:
        import tiktoken

        enc = tiktoken.get_encoding("cl100k_base")
        return len(enc.encode_ordinary(text))
    except Exception:
        # Deterministic conservative fallback (~1.3 tokens per CJK char, ~0.35 per ASCII char)
        cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
        other = len(text) - cjk
        return int(cjk * 1.3 + other * 0.35) + (1 if text else 0)


@dataclass
class _Chunk:
    id: str
    path: str
    start_line: int
    end_line: int
    metadata: dict = field(default_factory=dict)


@dataclass
class _Entry:
    chunk: _Chunk
    source: dict
    body: str
    first_time: datetime | None
    last_time: datetime | None


@dataclass
class _Scored:
    scores: float


def _make_entry(
    cid: str,
    body: str,
    *,
    path: str = "daily/2026-11-18/note-1.md",
    start_line: int = 3,
    end_line: int = 5,
    turn: int | None = 1,
    ts: str | None = "2026-11-18T06:22:40+08:00",
    section_idx: int = 0,
) -> _Entry:
    dt = datetime.fromisoformat(ts) if ts else None
    chunk = _Chunk(cid, path, start_line, end_line, {"section_idx": section_idx})
    source = {
        "source_id": cid,
        "path": path,
        "start_line": start_line,
        "end_line": end_line,
        "turn": turn,
        "time": ts,
        "utterances": [{"speaker": "user", "text": body}],
    }
    return _Entry(chunk, source, body, dt, dt)


class TestL4Pack(unittest.TestCase):
    def test_relative_date_inline_annotations(self):
        anchor = datetime.fromisoformat("2026-11-18T06:22:40+08:00")  # Wednesday
        text = "昨天去现场，前天测了数据，明天整理，后天发图，大后天复核，下周五交报告，上周六加班，下个月5号验收。"
        out = annotate_relative_dates(text, anchor)
        self.assertIn("昨天(2026-11-17 周二)", out)
        self.assertIn("前天(2026-11-16 周一)", out)
        self.assertIn("明天(2026-11-19 周四)", out)
        self.assertIn("后天(2026-11-20 周五)", out)
        self.assertIn("大后天(2026-11-21 周六)", out)
        self.assertIn("下周五(2026-11-27 周五)", out)
        self.assertIn("上周六(2026-11-14 周六)", out)
        self.assertIn("下个月5号(2026-12-05 周六)", out)
        # Idempotent on second pass
        self.assertEqual(annotate_relative_dates(out, anchor), out)

    def test_negated_date_not_annotated(self):
        anchor = datetime.fromisoformat("2026-10-01T02:43:07+08:00")  # Thursday
        text = "一直以为是下周四，翻出来一看，其实是下周五。"
        out = annotate_relative_dates(text, anchor)
        self.assertNotIn("下周四(2026-10-08", out)
        self.assertIn("下周五(2026-10-09 周五)", out)

    def test_sanitize_card_avoid(self):
        self.assertEqual(sanitize_card_avoid("具体日期、后续结果", True), "后续结果")
        self.assertEqual(sanitize_card_avoid("具体会议日期与参会人", True), "参会人")
        self.assertEqual(sanitize_card_avoid("具体开始日期与周几", True), "")
        self.assertEqual(sanitize_card_avoid("具体公历日期、展会后续结果", True), "展会后续结果")
        self.assertEqual(sanitize_card_avoid("具体星期几、快递结果", True), "快递结果")
        self.assertEqual(sanitize_card_avoid("具体星期几、价格、签约结果", True), "价格、签约结果")
        self.assertEqual(sanitize_card_avoid("具体日期", True), "")
        self.assertEqual(sanitize_card_avoid("具体日期、后续结果", False), "具体日期、后续结果")
        self.assertEqual(sanitize_card_avoid("价格、他人反应", True), "价格、他人反应")
        # Must NEVER strip clock-time / meeting-time slots
        self.assertEqual(sanitize_card_avoid("会议时间、具体时间、后续结果", True), "会议时间、具体时间、后续结果")
        self.assertEqual(sanitize_card_avoid("具体日期、会议时间、具体时间", True), "会议时间、具体时间")

    def test_empty_selected_returns_empty_and_explicit_fallback_is_bounded(self):
        evidence = {
            f"o{i}": _make_entry(
                f"o{i}",
                f"第{i}条补充记录：明天要核对第{i}批资料。",
                path=f"daily/2026-11-0{i}/orig-{i}.md",
                turn=i,
                ts=f"2026-11-0{i}T10:00:00+08:00",
            )
            for i in range(1, 7)
        }
        empty_card = {"link": "", "must": [], "avoid": "", "active": False, "sources": {"link": [], "must": [], "avoid": []}}

        # 1) Zero hits / zero limit / all-seen (selected=[], no fallback_ids) MUST return empty string, never dump evidence
        empty_ans, empty_asm, empty_out_card = pack_l4_context(
            evidence, [], empty_card, {}, lambda s: str(s), _count_tokens, budget=DEFAULT_BUDGET,
        )
        self.assertEqual(empty_ans, "")
        self.assertEqual(empty_asm["tokens"], 0)
        self.assertEqual(empty_asm["sections"], [])
        self.assertFalse(empty_out_card["active"])

        # 2) Explicit bounded fallback_ids (e.g. offline M01-K18 replay) outputs ONLY specified blocks up to cap
        fb_ans, fb_asm, _ = pack_l4_context(
            evidence, [], empty_card, {}, lambda s: str(s), _count_tokens,
            budget=DEFAULT_BUDGET, fallback_ids=["o1", "o2", "o3", "o4"], max_fallback_items=2,
        )
        self.assertIn("【相关记忆】", fb_ans)
        self.assertIn("【作答契约】", fb_ans)
        self.assertEqual([s["source_id"] for s in fb_asm["sections"]], ["o1", "o2"])
        self.assertTrue(all(s["kind"] == "fallback" for s in fb_asm["sections"]))
        self.assertNotIn("orig-3.md", fb_ans)
        self.assertLessEqual(fb_asm["tokens"], DEFAULT_BUDGET)

    def test_status_update_labeling_and_chronological_order(self):
        e_old = _make_entry(
            "t1",
            "周三开沉降观测方案评审会，暂定上午十点在三楼会议室。",
            path="daily/2026-11-10/n1.md",
            turn=10,
            ts="2026-11-10T10:00:00+08:00",
        )
        e_new = _make_entry(
            "t2",
            "沉降观测方案评审会改到下周五下午两点了，原定上午十点作废。",
            path="daily/2026-11-12/n2.md",
            turn=20,
            ts="2026-11-12T15:00:00+08:00",
        )
        evidence = {"t1": e_old, "t2": e_new}
        updates = detect_status_updates(["t1", "t2"], evidence)
        self.assertEqual(updates, {"t2"})

        card = {
            "link": "沉降观测方案评审会改期",
            "must": ["改到下周五下午两点"],
            "avoid": "具体日期、参会人名单",
            "active": True,
            "sources": {"link": ["t2"], "must": [["t2"]], "avoid": ["t1", "t2"]},
        }
        # Selected in reverse relevance order (t2 before t1), but displayed chronologically (t1 before t2)
        answer, assembly, clean_card = pack_l4_context(
            evidence,
            ["t2", "t1"],
            card,
            {"t2": _Scored(0.95), "t1": _Scored(0.80)},
            lambda s: f"score={s:.2f}",
            _count_tokens,
        )
        self.assertLess(answer.index("daily/2026-11-10/n1.md"), answer.index("daily/2026-11-12/n2.md"))
        self.assertIn("daily/2026-11-12/n2.md:3-5 [score=0.95] [后续更新·以此为准]", answer)
        self.assertNotIn("daily/2026-11-10/n1.md:3-5 [score=0.80] [后续更新·以此为准]", answer)
        # Order: 【相关记忆】 -> 【作答核对】 -> 【作答契约】
        self.assertLess(answer.index("【相关记忆】"), answer.index("【作答核对】"))
        self.assertLess(answer.index("【作答核对】"), answer.index("【作答契约】"))
        self.assertEqual(clean_card["avoid"], "参会人名单")
        self.assertLessEqual(assembly["tokens"], DEFAULT_BUDGET)

    def test_recent_dialogue_non_duplicate_and_no_persona_literals(self):
        e1 = _make_entry("h1", "昨天提交了第一版预算表，一共四千元。", path="daily/2026-11-01/n1.md", turn=10, ts="2026-11-01T09:00:00+08:00")
        e2 = _make_entry("r1", "刚才核对完材料清单，准备发邮件。", path="daily/2026-11-20/n9.md", turn=99, ts="2026-11-20T18:00:00+08:00")
        e3 = _make_entry("r2", "明天早上九点去现场复测。", path="daily/2026-11-21/n10.md", turn=100, ts="2026-11-21T20:00:00+08:00")
        evidence = {"h1": e1, "r1": e2, "r2": e3}
        answer, _, _ = pack_l4_context(
            evidence,
            ["h1"],
            {"link": "", "must": [], "avoid": "", "active": False, "sources": {"link": [], "must": [], "avoid": []}},
            {"h1": _Scored(0.9)},
            lambda s: f"score={s:.2f}",
            _count_tokens,
        )
        self.assertIn("【相关记忆】", answer)
        self.assertIn("【最近对话】", answer)
        self.assertIn("【作答契约】", answer)
        self.assertIn("daily/2026-11-20/n9.md", answer)
        self.assertIn("daily/2026-11-21/n10.md", answer)
        # h1 must only appear once (not duplicated in recent)
        self.assertEqual(answer.count("daily/2026-11-01/n1.md"), 1)
        # Zero Ornn persona literals in contract/headers
        for forbidden in ("伴侣", "小满", "宋老师", "远舟", "栗子", "薇薇"):
            self.assertNotIn(forbidden, ANTI_FABRICATION_CONTRACT)
            self.assertNotIn(forbidden, answer)

    def test_long_letter_sibling_throttling_and_proximity(self):
        # Single long letter file with 8 chunks in same section_idx=0; hit is chunk 4 (lines 12-14).
        path = "daily/2027-02-03/letter.md"
        evidence = {}
        for i in range(1, 9):
            cid = f"c{i}"
            evidence[cid] = _make_entry(
                cid,
                f"第{i}段内容：" + ("这是一段很长的日常流水账记录用于测试兄弟块限流。" * 8),
                path=path,
                start_line=i * 3,
                end_line=i * 3 + 2,
                turn=100,
                ts="2027-02-03T21:30:00+08:00",
                section_idx=0,
            )
        neighbors = list(select_neighbors(["c4"], evidence, _count_tokens, max_per_source=2, max_tokens_per_source=600))
        self.assertLessEqual(len(neighbors), 2)
        # Should prefer adjacent paragraphs c3 and c5 over distant greeting c1
        self.assertEqual(set(neighbors), {"c3", "c5"})

    def test_hard_4500_token_budget(self):
        evidence = {}
        selected = []
        scored = {}
        base_dt = datetime(2026, 10, 1, 9, 0, tzinfo=timezone(timedelta(hours=8)))
        for i in range(30):
            cid = f"big{i}"
            dt = base_dt + timedelta(days=i)
            body = f"第{i}条记录：明天要交第{i}批沉降观测数据，共{100 + i}组样本。" + ("补充技术细节与现场记录。" * 25)
            evidence[cid] = _make_entry(
                cid,
                body,
                path=f"daily/{dt.date().isoformat()}/doc-{i}.md",
                start_line=3,
                end_line=10,
                turn=i + 1,
                ts=dt.isoformat(),
                section_idx=0,
            )
            if i < 15:
                selected.append(cid)
                scored[cid] = _Scored(1.0 - i * 0.01)
        answer, assembly, _ = pack_l4_context(
            evidence,
            selected,
            {"link": "", "must": [], "avoid": "", "active": False, "sources": {"link": [], "must": [], "avoid": []}},
            scored,
            lambda s: f"score={s:.2f}",
            _count_tokens,
            budget=DEFAULT_BUDGET,
        )
        self.assertLessEqual(assembly["tokens"], DEFAULT_BUDGET)
        self.assertLessEqual(_count_tokens(answer), DEFAULT_BUDGET)
        self.assertIn("【作答契约】", answer)

    def test_reme_twinwake_zero_unchanged(self):
        prev = os.environ.get("REME_TWINWAKE")
        try:
            os.environ["REME_TWINWAKE"] = "0"
            self.assertFalse(enabled())
            os.environ.pop("REME_TWINWAKE", None)
            self.assertFalse(enabled())
            os.environ["REME_TWINWAKE"] = "1"
            self.assertTrue(enabled())
        finally:
            if prev is None:
                os.environ.pop("REME_TWINWAKE", None)
            else:
                os.environ["REME_TWINWAKE"] = prev

    def test_status_update_no_false_positive_on_template_prefix_and_mixed_source_chronological(self):
        # Astra counterexample #6a: arbitrary announcement prefix + closing boilerplate MUST NOT mark update
        e_power = _make_entry(
            "p1",
            "小区物业服务中心通知：地下车库周六停电，请互相转告。",
            path="notes/notice-1.md",
            turn=None,
            ts="2026-11-05T09:00:00+08:00",
        )
        e_lib = _make_entry(
            "p2",
            "小区物业服务中心通知：图书馆讲座取消，请互相转告。",
            path="notes/notice-2.md",
            turn=None,
            ts="2026-11-06T09:00:00+08:00",
        )
        updates = detect_status_updates(["p1", "p2"], {"p1": e_power, "p2": e_lib})
        self.assertEqual(updates, set())

        # Astra counterexample #6b: mixed turned + unturned timestamped blocks sort by true absolute time
        e_turned_later = _make_entry(
            "m_later",
            "周四去取修好的表。",
            path="daily/2026-11-10/n1.md",
            turn=1,
            ts="2026-11-10T10:00:00+08:00",
        )
        evidence = {"p1": e_power, "m_later": e_turned_later, "p2": e_lib}
        ans, asm, _ = pack_l4_context(
            evidence,
            ["m_later", "p2", "p1"],
            {"link": "", "must": [], "avoid": "", "active": False, "sources": {"link": [], "must": [], "avoid": []}},
            {"p1": _Scored(0.8), "p2": _Scored(0.85), "m_later": _Scored(0.9)},
            lambda s: f"score={s:.2f}",
            _count_tokens,
        )
        self.assertEqual([s["source_id"] for s in asm["sections"]], ["p1", "p2", "m_later"])
        self.assertNotIn("[后续更新·以此为准]", ans)

    def test_timezone_unification_and_role_timestamp_line_anchoring(self):
        # Astra counterexample #5: 2026-11-22T23:30:00Z matches JS under both UTC (tz=0 -> 11/23) and +08:00 (tz=480 -> 11/24)
        dt_utc = datetime.fromisoformat("2026-11-22T23:30:00+00:00")
        self.assertIn("明天(2026-11-23 周一)", annotate_relative_dates("明天交巡检报告。", dt_utc, tz_offset_minutes=0))
        self.assertIn("明天(2026-11-24 周二)", annotate_relative_dates("明天交巡检报告。", dt_utc, tz_offset_minutes=480))
        # Negative offset -05:00
        dt_neg5 = datetime.fromisoformat("2026-11-22T23:30:00-05:00")
        self.assertIn("明天(2026-11-23 周一)", annotate_relative_dates("明天交巡检报告。", dt_neg5, tz_offset_minutes=-300))
        # Null anchor
        self.assertEqual(annotate_relative_dates("明天交巡检报告。", None), "明天交巡检报告。")

        # Astra counterexample #1: multi-timestamp [role @ timestamp] per-line date anchoring
        multi_body = (
            "[user @ 2026-11-20T09:00:00+08:00] 明天去现场。\n"
            "[assistant @ 2026-11-22T23:30:00Z] 好的，明天记得带仪器。"
        )
        t1 = datetime.fromisoformat("2026-11-20T09:00:00+08:00")
        t2 = datetime.fromisoformat("2026-11-22T23:30:00+00:00")
        annotated_utc = annotate_entry_body(multi_body, t1, t2, tz_offset_minutes=0)
        self.assertIn("明天(2026-11-21 周六)", annotated_utc)
        self.assertIn("明天(2026-11-23 周一)", annotated_utc)
        annotated_plus8 = annotate_entry_body(multi_body, t1, t2, tz_offset_minutes=480)
        self.assertIn("明天(2026-11-21 周六)", annotated_plus8)
        self.assertIn("明天(2026-11-24 周二)", annotated_plus8)

        # Astra round-2 counterexample #1: multi-line continuation inherits current_line_anchor_ts
        multiline_body = (
            "[user @ 2026-11-20T09:00:00+08:00] 巡检安排：\n"
            "明天交报告。\n"
            "[assistant @ 2026-11-22T09:00:00+08:00] 明天带设备。"
        )
        t_m1 = datetime.fromisoformat("2026-11-20T09:00:00+08:00")
        t_m2 = datetime.fromisoformat("2026-11-22T09:00:00+08:00")
        annotated_ml = annotate_entry_body(multiline_body, t_m1, t_m2, tz_offset_minutes=480)
        self.assertIn("明天(2026-11-21 周六)交报告。", annotated_ml)
        self.assertIn("明天(2026-11-23 周一)带设备。", annotated_ml)

        # Astra round-2 counterexample #3: event-bound avoid preserves unscheduled event date
        e_ev = _make_entry(
            "ev1",
            "明天交付巡检报告，会议尚未排期。",
            path="daily/2026-11-22/ev.md",
            turn=1,
            ts="2026-11-22T10:00:00+08:00",
        )
        card_ev = {
            "link": "巡检报告明天交付",
            "must": [],
            "avoid": "具体交付日期、具体会议日期、会议时间",
            "active": True,
            "sources": {"link": ["ev1"], "must": [], "avoid": ["ev1"]},
        }
        _, _, clean_ev = pack_l4_context(
            {"ev1": e_ev}, ["ev1"], card_ev, {"ev1": _Scored(0.9)},
            lambda s: f"score={s:.2f}", _count_tokens, tz_offset_minutes=480,
        )
        self.assertEqual(clean_ev["avoid"], "具体会议日期、会议时间")

    def test_r2_guard_ablation_zero_matches_p0_byte_for_byte(self):
        prev = os.environ.get("REME_TWINWAKE_R2_GUARD")
        try:
            os.environ.pop("REME_TWINWAKE_R2_GUARD", None)
            self.assertTrue(r2_guard_enabled())

            e1 = _make_entry(
                "ab1",
                "国庆第二天去看展，这周末整理笔记，明天先买票，元旦前发总结。",
                path="daily/2026-09-29/n1.md",
                turn=1,
                ts="2026-09-29T10:00:00+08:00",
            )
            card = {
                "link": "国庆看展安排",
                "must": ["明天先买票"],
                "avoid": "具体日期、展馆人数",
                "active": True,
                "sources": {"link": ["ab1"], "must": [["ab1"]], "avoid": ["ab1"]},
            }

            os.environ["REME_TWINWAKE_R2_GUARD"] = "0"
            self.assertFalse(r2_guard_enabled())
            ans_p0, asm_p0, card_p0 = pack_l4_context(
                {"ab1": e1}, ["ab1"], card, {"ab1": _Scored(0.9)},
                lambda s: f"score={s:.2f}", _count_tokens, tz_offset_minutes=480,
            )
            expected_p0 = (
                "【相关记忆】\n"
                "========== daily/2026-09-29/n1.md:3-5 [score=0.90] ==========\n"
                "国庆第二天去看展，这周末整理笔记，明天(2026-09-30 周三)先买票，元旦前发总结。\n\n"
                "【作答核对】\n"
                "·眼下话头对应：国庆看展安排（自然带出，别生硬复述）\n"
                "·须一并说到：明天先买票\n"
                "·记忆未写、勿补：展馆人数\n\n"
                + ANTI_FABRICATION_CONTRACT
            )
            self.assertEqual(ans_p0, expected_p0)
            self.assertEqual(card_p0["avoid"], "展馆人数")
            self.assertEqual(asm_p0["tokens"], _count_tokens(expected_p0))

            os.environ["REME_TWINWAKE_R2_GUARD"] = "1"
            self.assertTrue(r2_guard_enabled())
            ans_r2, _, _ = pack_l4_context(
                {"ab1": e1}, ["ab1"], card, {"ab1": _Scored(0.9)},
                lambda s: f"score={s:.2f}", _count_tokens, tz_offset_minutes=480,
            )
            self.assertIn("国庆第二天(2026-10-02 周五)", ans_r2)
            # Unqualified weekend is NOT forced to Saturday
            self.assertNotIn("这周末(2026-10-03", ans_r2)
            self.assertIn("明天(2026-09-30 周三)", ans_r2)
            self.assertIn(ANTI_FABRICATION_CONTRACT, ans_r2)
        finally:
            if prev is None:
                os.environ.pop("REME_TWINWAKE_R2_GUARD", None)
            else:
                os.environ["REME_TWINWAKE_R2_GUARD"] = prev

    def test_r2_nonstandard_relative_date_anchors(self):
        prev = os.environ.get("REME_TWINWAKE_R2_GUARD")
        try:
            os.environ["REME_TWINWAKE_R2_GUARD"] = "1"

            # 1) 国庆第一天 / 头一天 / 第二天 / 第7天 + 本周三 / 这周五；未限定单日的"这周末"不强压成周六
            anchor_oct = datetime.fromisoformat("2026-10-01T09:00:00+08:00")  # Thursday
            txt_oct = "国庆第一天休整，国庆头一天在家，国庆第二天出发，国庆第7天返程；本周三预热，这周五碰头，这周末复盘。"
            out_oct = annotate_relative_dates(txt_oct, anchor_oct)
            self.assertIn("国庆第一天(2026-10-01 周四)", out_oct)
            self.assertIn("国庆头一天(2026-10-01 周四)", out_oct)
            self.assertIn("国庆第二天(2026-10-02 周五)", out_oct)
            self.assertIn("国庆第7天(2026-10-07 周三)", out_oct)
            self.assertIn("本周三(2026-09-30 周三)", out_oct)
            self.assertIn("这周五(2026-10-02 周五)", out_oct)
            self.assertNotIn("这周末(2026-10-03", out_oct)
            # Idempotent on second pass
            self.assertEqual(annotate_relative_dates(out_oct, anchor_oct), out_oct)
            # Negated non-standard holiday not annotated
            neg_out = annotate_relative_dates("不是国庆第二天，是国庆第三天。", anchor_oct)
            self.assertNotIn("国庆第二天(2026-10-02", neg_out)
            self.assertIn("国庆第三天(2026-10-03 周六)", neg_out)

            # 2) 12月提元旦 -> 次年01-01，跨年/跨年夜 -> 当年12-31，跨年预算不误标
            anchor_dec = datetime.fromisoformat("2026-12-20T12:00:00+08:00")
            txt_dec = "跨年夜聚餐，元旦去郊游，但跨年预算还没批。"
            out_dec = annotate_relative_dates(txt_dec, anchor_dec)
            self.assertIn("跨年夜(2026-12-31 周四)", out_dec)
            self.assertIn("元旦(2027-01-01 周五)", out_dec)
            self.assertNotIn("跨年(2026-12-31 周四)预算", out_dec)

            # 3) 跨年相对日：12-31 明天 -> 次年 01-01，01-01 昨天 -> 上年 12-31
            anchor_nye = datetime.fromisoformat("2026-12-31T20:00:00+08:00")
            self.assertIn("明天(2027-01-01 周五)", annotate_relative_dates("明天一早去爬山。", anchor_nye))
            anchor_nyd = datetime.fromisoformat("2027-01-01T08:30:00+08:00")
            self.assertIn("昨天(2026-12-31 周四)", annotate_relative_dates("昨天熬夜看烟花了。", anchor_nyd))

            # 4) Astra 终审反例：显式四位年份不覆盖 + 紧邻已标相对日不重复/不冲突
            anchor_dec10 = datetime.fromisoformat("2026-12-10T10:00:00+08:00")
            out_explicit_yr = annotate_relative_dates("2025年元旦领的证，2024年国庆第二天拍的照片。", anchor_dec10)
            self.assertIn("2025年元旦(2025-01-01 周三)", out_explicit_yr)
            self.assertNotIn("2027-01-01", out_explicit_yr)
            self.assertIn("2024年国庆第二天(2024-10-02 周三)", out_explicit_yr)
            self.assertEqual(annotate_relative_dates(out_explicit_yr, anchor_dec10), out_explicit_yr)

            anchor_jan1_2026 = datetime.fromisoformat("2026-01-01T09:00:00+08:00")
            out_adj = annotate_relative_dates("昨晚跨年夜值班。", anchor_jan1_2026)
            self.assertEqual(out_adj, "昨晚(2025-12-31 周三)跨年夜值班。")
            self.assertNotIn("2026-12-31", out_adj)
            # Idempotent on second pass (already anchored immediately before holiday)
            self.assertEqual(annotate_relative_dates(out_adj, anchor_jan1_2026), out_adj)

            # 5) Astra #3 回归用例：前年/大前年/后年/大后年精确偏移 + 未知年份修饰语跳过 + 周末仅标单日
            anchor_dec12 = datetime.fromisoformat("2026-12-12T10:00:00+08:00")  # Saturday
            out_qian_nian = annotate_relative_dates("前年元旦我入职", anchor_dec12)
            self.assertEqual(out_qian_nian, "前年元旦(2024-01-01 周一)我入职")
            self.assertNotIn("2027-01-01", out_qian_nian)
            self.assertEqual(annotate_relative_dates(out_qian_nian, anchor_dec12), out_qian_nian)

            out_rel_yrs = annotate_relative_dates("大前年元旦毕业，后年跨年夜再聚，大后年国庆第一天出发。", anchor_dec12)
            self.assertIn("大前年元旦(2023-01-01 周日)", out_rel_yrs)
            self.assertIn("后年跨年夜(2028-12-31 周日)", out_rel_yrs)
            self.assertIn("大后年国庆第一天(2029-10-01 周一)", out_rel_yrs)

            # Unknown/ambiguous preceding year modifiers must be skipped (never mis-anchored)
            ambig_txt = "往年元旦都下雪，历年国庆头一天很堵，每年跨年夜放烟花，某年元旦拍了照，几年前元旦认识的。"
            self.assertEqual(annotate_relative_dates(ambig_txt, anchor_dec12), ambig_txt)

            # Non-adjacent year modifiers in same clause must NOT fall back to next-year December rollover
            non_adj_1 = annotate_relative_dates("去年的那个元旦我入职", anchor_dec12)
            self.assertNotIn("2027-01-01", non_adj_1)
            self.assertEqual(non_adj_1, "去年的那个元旦我入职")
            non_adj_2 = annotate_relative_dates("两年前的那个元旦我入职", anchor_dec12)
            self.assertNotIn("2027-01-01", non_adj_2)
            self.assertEqual(non_adj_2, "两年前的那个元旦我入职")

            # Weekend with explicit weekday annotates the exact day; never inserts Saturday before 周日
            out_wknd_sun = annotate_relative_dates("这周末的周日才交付", anchor_dec12)
            self.assertEqual(out_wknd_sun, "这周末的周日(2026-12-13 周日)才交付")
            self.assertNotIn("2026-12-12", out_wknd_sun)
            self.assertEqual(annotate_relative_dates(out_wknd_sun, anchor_dec12), out_wknd_sun)

            out_wknd_qual = annotate_relative_dates("下周末的周六去爬山，上周末的星期天复盘。", anchor_dec12)
            self.assertIn("下周末的周六(2026-12-19 周六)", out_wknd_qual)
            self.assertIn("上周末的星期天(2026-12-06 周日)", out_wknd_qual)

            # Unqualified multi-day weekends must NOT be forced into Saturday
            unqual_wknd = "这周末整理笔记，本周末休息，下周末出差，上周末加班。"
            self.assertEqual(annotate_relative_dates(unqual_wknd, anchor_dec12), unqual_wknd)
        finally:
            if prev is None:
                os.environ.pop("REME_TWINWAKE_R2_GUARD", None)
            else:
                os.environ["REME_TWINWAKE_R2_GUARD"] = prev

    def test_p0_default_contract_zero_literals_and_hard_cap_with_r2_anchors(self):
        c_p0 = ANTI_FABRICATION_CONTRACT
        self.assertIn("【作答契约】", c_p0)
        self.assertIn("不顺着错误前提推算", c_p0)
        self.assertIn("严禁编造", c_p0)

        # Zero benchmark/persona literals
        for forbidden in ("伴侣", "小满", "宋老师", "远舟", "栗子", "薇薇", "汤团", "穗穗"):
            self.assertNotIn(forbidden, c_p0)

        # Strictly obeys 4,500-token hard cap with extended date anchors enabled
        prev = os.environ.get("REME_TWINWAKE_R2_GUARD")
        try:
            os.environ["REME_TWINWAKE_R2_GUARD"] = "1"
            evidence = {}
            selected = []
            scored = {}
            base_dt = datetime(2026, 12, 20, 9, 0, tzinfo=timezone(timedelta(hours=8)))
            for i in range(25):
                cid = f"r2big{i}"
                dt = base_dt + timedelta(days=i % 12)
                body = f"第{i}条记录：跨年夜和元旦值班安排，这周末的周日复核第{i}批数据。" + ("详细核对台账与现场记录。" * 25)
                evidence[cid] = _make_entry(
                    cid,
                    body,
                    path=f"daily/{dt.date().isoformat()}/r2-{i}.md",
                    start_line=3,
                    end_line=10,
                    turn=i + 1,
                    ts=dt.isoformat(),
                    section_idx=0,
                )
                if i < 15:
                    selected.append(cid)
                    scored[cid] = _Scored(1.0 - i * 0.01)
            answer, assembly, _ = pack_l4_context(
                evidence,
                selected,
                {"link": "", "must": [], "avoid": "", "active": False, "sources": {"link": [], "must": [], "avoid": []}},
                scored,
                lambda s: f"score={s:.2f}",
                _count_tokens,
                budget=DEFAULT_BUDGET,
            )
            self.assertLessEqual(assembly["tokens"], DEFAULT_BUDGET)
            self.assertLessEqual(_count_tokens(answer), DEFAULT_BUDGET)
            self.assertIn(ANTI_FABRICATION_CONTRACT, answer)
        finally:
            if prev is None:
                os.environ.pop("REME_TWINWAKE_R2_GUARD", None)
            else:
                os.environ["REME_TWINWAKE_R2_GUARD"] = prev


if __name__ == "__main__":
    unittest.main(verbosity=2)
