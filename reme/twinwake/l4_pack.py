"""General-purpose L4 context packaging, inline relative-date annotation,
status-update labeling, sibling-chunk throttling, and anti-fabrication contract.

Zero persona/benchmark literals; strictly enforces the 4,500-token hard cap.
"""

from __future__ import annotations

import calendar
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import os
import re

DEFAULT_BUDGET = 4500
NEIGHBOR_SEEDS = 5
MAX_NEIGHBORS_PER_SOURCE = 2
MAX_NEIGHBOR_TOKENS_PER_SOURCE = 600
MAX_TOTAL_NEIGHBOR_TOKENS = 1200
RECENT_MAX_TURNS = 2
RECENT_MAX_TOKENS = 450

ANTI_FABRICATION_CONTRACT = (
    "【作答契约】\n"
    "1. 若用户提问中的数字、日期或前提与上述记忆冲突，先明确指出并纠偏，不顺着错误前提推算。\n"
    "2. 作答时自然带出与问题紧邻的关键数字、金额、规格、对象关系及动作/未落地状态。\n"
    "3. 若记忆未记载相关细节，或已过计划/约定日期但无后续结果记录，如实说明未知或暂无后续，严禁编造。"
)


def r2_guard_enabled() -> bool:
    """Return whether extended deterministic non-standard date anchors are enabled (default True)."""
    val = os.environ.get("REME_TWINWAKE_R2_GUARD", "1").strip().lower()
    return val not in ("0", "false", "off", "no")

_WEEKDAY_NAMES = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")
_WEEKDAY_INDEX = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}
_CN_DIGITS = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}

_NEGATED_DATE_BEFORE_RE = re.compile(
    r"(?:一直以为是?|原来以为是?|本以为是?|原以为是?|之前以为是?|不是|并非)[^，,。！？；\n]{0,4}$"
)
_ALREADY_ANNOTATED_RE = re.compile(r"^\s*[(（]\s*\d{4}-\d{2}-\d{2}")

_MONTH_DAY_RE = re.compile(
    r"(下个?|上个?|这个?|本)月(\d{1,2}|十[一二三四五六七八九]|二十[一二三四五六七八九]?|廿[一二三四五六七八九]?|三十|[一二三四五六七八九十])[号日]"
)
_MONTH_EDGE_RE = re.compile(r"(下个?|上个?|这个?|本)月(初|底|末)")
_WEEK_DAY_RE = re.compile(r"((?:上|下){1,2}|这|本)(?:周|星期|礼拜)([一二三四五六日天])")
_FIXED_OFFSET_SPECS = (
    (3, re.compile(r"大后天")),
    (-3, re.compile(r"大前天")),
    (-2, re.compile(r"(?<!大)前天")),
    (-1, re.compile(r"昨天|昨日|昨晚")),
    (1, re.compile(r"明天|明日|明早|明晚")),
    (2, re.compile(r"(?<![大往以然最先背午今明休退之])后天(?![气冷热亮黑晴阴雨雪堂院生性天])")),
)
_N_DAYS_LATER_RE = re.compile(
    r"(?:(?:再过|过|等)([一二三四五六七八九十两\d]{1,2})|(?<![一二三四五六七八九十两\d])([一二三四五六七八九十两\d]{1,2}))\s*天(?:后|之后|以后)"
    r"|(?:观察|等|过)?(一|两|二)(?:周|星期|礼拜)(?:后|之后|以后)"
)

# Extended deterministic non-standard relative date anchors (guarded by REME_TWINWAKE_R2_GUARD)
_REL_YEAR_OFFSETS = {
    "大前年": -3,
    "前年": -2,
    "去年": -1,
    "今年": 0,
    "明年": 1,
    "后年": 2,
    "大后年": 3,
}
_WEEKEND_DAY_RE = re.compile(
    r"((?:上|下){1,2}|这|本)周末(?:的)?(?:周|星期|礼拜)([六日天])"
)
_NATIONAL_DAY_OFFSET_RE = re.compile(
    r"(?:(大前年|大后年|前年|后年|去年|明年|今年)(?:的)?)?国庆(?:节)?(?:假期)?(?:的)?(?:第([1-7一二三四五六七])天|头一天)"
)
_NEW_YEAR_DAY_RE = re.compile(
    r"(?:(大前年|大后年|前年|后年|去年|明年|今年)(?:的)?)?元旦(?:节|当天)?"
)
_NEW_YEAR_EVE_RE = re.compile(
    r"(?:(大前年|大后年|前年|后年|去年|明年|今年)(?:的)?)?跨年(?:夜|(?!(?:预算|项目|合同|订单|账|报表|结算|计划|方案|业绩|指标|周期|度|份|龄)))"
)
_EXPLICIT_YEAR_BEFORE_RE = re.compile(r"((?:19|20)\d{2})\s*年(?:的)?$")
_AMBIGUOUS_YEAR_BEFORE_RE = re.compile(
    r"(?:[\u4e00-\u9fff\d]{1,4}年(?:前|后|底|末|初)?|每(?:逢|次|到|个|届|回|一(?:年|次)))(?:的)?$"
)
_CLAUSE_YEAR_CUE_RE = re.compile(
    r"(?:(?:大前年|大后年|前年|后年|去年|明年|今年|那年|当年|往年|历年|每年|某年)|"
    r"[\u4e00-\u9fff\d]{1,4}年(?:前|后|底|末|初)?|每(?:逢|次|到|个|届|回|一(?:年|次)))"
)
_ALREADY_ANCHORED_BEFORE_RE = re.compile(r"[(（]\s*\d{4}-\d{2}-\d{2}[^)）]{0,8}[)）]\s*(?:的)?$")

# Only calendar-date / weekday labels are computable from relative date words;
# NEVER strip clock time / duration / meeting-time slots (e.g. 会议时间, 具体时间).
_COMPUTABLE_DATE_AVOID_SPLIT_RE = re.compile(
    r"(?:[、，,；;/]+|(?<=日期)[与及和]|(?<=日子)[与及和]|(?<=星期几)[与及和]|(?<=星期)[与及和]|(?<=周几)[与及和]|(?<=几号)[与及和])"
)
_GENERIC_DATE_AVOID_TOKEN_RE = re.compile(
    r"^(?:具体|确切|准确|详细|实际|公历|阳历)?(?:的)?(?:公历|阳历|开始|结束)?(?:公历|阳历)?(?:日期|日子|星期几|星期|周几|几号)$"
)
_EVENT_DATE_AVOID_TOKEN_RE = re.compile(
    r"^(?:具体|确切|准确|详细|实际|公历|阳历)?(?:的)?(会议|截止|交付|到期|计划|约定|出发|返程|复查|复诊|举办|开会|活动|提交|归还|取件|到货|签约|付款)(?:公历|阳历)?(?:日期|日子|星期几|星期|周几|几号)$"
)
_UNSCHEDULED_EVENT_RE = re.compile(r"(?:未定|待定|尚未排期|未排期|没定|还没定|另行通知|未安排|尚未确定)")
_CLAUSE_SPLIT_RE = re.compile(r"[。！？；;\n，,]+")

_UPDATE_CUE_RE = re.compile(
    r"(?:改成|改到|改期|改为|改报|取消|推迟|延后|提前到|作废|不算数|换了|换成|换人|"
    r"其实|原来不是|记岔|搞混|弄错|最新|更新|后来|最终|已还清|还清了|结清|已取消|"
    r"不挪了|按原来说的|重新定|改主意|推掉)"
)
_TEMPLATE_PREFIX_RE = re.compile(
    r"(?:^|\n)\s*(?:\[(?:(?:user|assistant|system)\s*@\s*)?[^\]]+\]\s*)*"
    r"(?:[^：:\n]{0,16}(?:通知|公告|通告|提示|说明|提醒)|用户|我)\s*[：:]\s*"
)
_TEMPLATE_SUFFIX_RE = re.compile(
    r"(?:请(?:互相|相互)?转告|特此(?:通知|公告|说明|告知)|望周知|敬请谅解|请知悉|谢谢配合|感谢配合|恢复时间另行通知|另行通知|请提前做好准备|请注意安全)"
)
_UNDATED_ROLE_HEADER_RE = re.compile(r"^\s*\[(?:user|assistant|system)\]\s*")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
_STOP_BIGRAMS = frozenset(
    "今天|明天|昨天|现在|刚才|最近|几天|时候|什么|怎么|因为|所以|如果|要是|虽然|但是|不过|而且|"
    "或者|还是|已经|一直|一下|一点|一些|一个|一起|一般|一样|肯定|可能|应该|大概|估计|觉得|感觉|"
    "知道|看到|听到|想到|记得|好像|不用|不要|不能|不会|可以|需要|准备|打算|开始|出来|出去|回来|"
    "回去|过来|过去|起来|下来|这边|那边|这里|那里|这么|那么|这样|那样|多少|几个|咱们|我们|你们|"
    "他们|她们|自己|人家|大家|别人|东西|事情|地方|问题|情况|意思|样子|用户|对了|顺便|还有|"
    "物业|通知|公告|提醒|提示|消息|安排|活动|时间|周一|周二|周三|周四|周五|周六|周日|"
    "上午|下午|晚上|临时|最新|关于|各位|业主|老师|同学".split("|")
)
_LINE_ISO_RE = re.compile(
    r"\[(?:(?:user|assistant|system)\s*@\s*)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\]"
)


def _parse_cn_int(token: str) -> int | None:
    if not token:
        return None
    if token.isdigit():
        return int(token)
    if token == "十":
        return 10
    if token.startswith("廿"):
        tail = token[1:]
        return 20 + (_CN_DIGITS.get(tail, 0) if tail else 0)
    if "十" in token:
        left, _, right = token.partition("十")
        tens = _CN_DIGITS.get(left, 1) if left else 1
        ones = _CN_DIGITS.get(right, 0) if right else 0
        return tens * 10 + ones
    return _CN_DIGITS.get(token)


def _shift_month(year: int, month: int, delta: int) -> tuple[int, int]:
    total = year * 12 + (month - 1) + delta
    return total // 12, (total % 12) + 1


def _fmt_date(d: date) -> str:
    return f"{d.isoformat()} {_WEEKDAY_NAMES[d.weekday()]}"


def _anchor_date(anchor: datetime | date | None, tz_offset_minutes: int | None = None) -> date | None:
    if anchor is None:
        return None
    if isinstance(anchor, datetime):
        if tz_offset_minutes is not None and anchor.tzinfo is not None:
            target_tz = timezone(timedelta(minutes=tz_offset_minutes))
            anchor = anchor.astimezone(target_tz)
        return anchor.date()
    return anchor


def annotate_relative_dates_with_hits(
    text: str,
    anchor: datetime | date | None,
    *,
    tz_offset_minutes: int | None = None,
) -> tuple[str, list[str]]:
    """Deterministically inline-annotate relative dates as `相对词(YYYY-MM-DD 周X)` and return derived YMD list."""
    if not text or anchor is None:
        return text, []
    base = _anchor_date(anchor, tz_offset_minutes)
    if base is None:
        return text, []
    monday = base - timedelta(days=base.weekday())
    taken: set[int] = set()
    hits: list[tuple[int, int, str, str]] = []

    def overlaps(start: int, end: int) -> bool:
        return any(pos in taken for pos in range(start, end))

    def add_hit(start: int, end: int, target: date) -> None:
        if overlaps(start, end):
            return
        before = text[max(0, start - 12):start]
        if _NEGATED_DATE_BEFORE_RE.search(before):
            return
        if _ALREADY_ANNOTATED_RE.match(text[end:]):
            return
        taken.update(range(start, end))
        hits.append((start, end, _fmt_date(target), target.isoformat()))

    # 1) Explicit month + day (e.g. 下个月5号)
    for m in _MONTH_DAY_RE.finditer(text):
        mod, day_tok = m.group(1), m.group(2)
        day = _parse_cn_int(day_tok)
        if not day or day < 1 or day > 31:
            continue
        delta = 1 if mod.startswith("下") else (-1 if mod.startswith("上") else 0)
        yy, mm = _shift_month(base.year, base.month, delta)
        max_day = calendar.monthrange(yy, mm)[1]
        if day <= max_day:
            add_hit(m.start(), m.end(), date(yy, mm, day))

    # 2) Month edge (e.g. 下个月底 / 本月初)
    for m in _MONTH_EDGE_RE.finditer(text):
        mod, edge = m.group(1), m.group(2)
        delta = 1 if mod.startswith("下") else (-1 if mod.startswith("上") else 0)
        yy, mm = _shift_month(base.year, base.month, delta)
        dd = 1 if edge == "初" else calendar.monthrange(yy, mm)[1]
        add_hit(m.start(), m.end(), date(yy, mm, dd))

    # 3) Explicit week + weekday (e.g. 本周三 / 下周五 / 上周六)
    for m in _WEEK_DAY_RE.finditer(text):
        mod, wk = m.group(1), m.group(2)
        weeks = -len(mod) if mod.startswith("上") else (len(mod) if mod.startswith("下") else 0)
        target = monday + timedelta(days=weeks * 7 + _WEEKDAY_INDEX[wk])
        add_hit(m.start(), m.end(), target)

    # 4) Relative N days / weeks later
    for m in _N_DAYS_LATER_RE.finditer(text):
        day_tok = m.group(1) or m.group(2)
        if day_tok:
            n_days = _parse_cn_int(day_tok)
        else:
            wk_n = _parse_cn_int(m.group(3)) or 1
            n_days = wk_n * 7
        if n_days and 1 <= n_days <= 60:
            add_hit(m.start(), m.end(), base + timedelta(days=n_days))

    # 5) Fixed day offsets (昨天/昨晚/前天/明天/后天/大后天; naturally handles cross-year 12-31/01-01)
    for delta, pattern in _FIXED_OFFSET_SPECS:
        for m in pattern.finditer(text):
            add_hit(m.start(), m.end(), base + timedelta(days=delta))

    # 6) Extended deterministic non-standard anchors (single-day qualified weekends & fixed Gregorian holidays)
    if r2_guard_enabled():
        def _preceded_by_date_anchor(start: int) -> bool:
            pos = start
            while pos > 0 and text[pos - 1] in (" ", "\t", "的"):
                pos -= 1
            if pos > 0 and (pos - 1) in taken:
                return True
            before = text[max(0, start - 24):start]
            return bool(_ALREADY_ANCHORED_BEFORE_RE.search(before))

        def _explicit_year_before(start: int) -> int | None:
            before = text[max(0, start - 8):start]
            m_yr = _EXPLICIT_YEAR_BEFORE_RE.search(before)
            return int(m_yr.group(1)) if m_yr else None

        def _resolve_holiday_year(
            yr_mod: str | None,
            start: int,
            *,
            dec_rolls_next_year: bool = False,
        ) -> int | None:
            if yr_mod is not None:
                return base.year + _REL_YEAR_OFFSETS[yr_mod]
            explicit_yr = _explicit_year_before(start)
            if explicit_yr is not None:
                return explicit_yr
            before = text[max(0, start - 10):start]
            if _AMBIGUOUS_YEAR_BEFORE_RE.search(before):
                return None
            clause_prefix = _CLAUSE_SPLIT_RE.split(text[max(0, start - 16):start])[-1]
            if _CLAUSE_YEAR_CUE_RE.search(clause_prefix):
                return None
            if dec_rolls_next_year and base.month == 12:
                return base.year + 1
            return base.year

        for m in _WEEKEND_DAY_RE.finditer(text):
            mod, wk = m.group(1), m.group(2)
            weeks = -len(mod) if mod.startswith("上") else (len(mod) if mod.startswith("下") else 0)
            target = monday + timedelta(days=weeks * 7 + _WEEKDAY_INDEX[wk])
            add_hit(m.start(), m.end(), target)

        for m in _NATIONAL_DAY_OFFSET_RE.finditer(text):
            if _preceded_by_date_anchor(m.start()):
                continue
            yy = _resolve_holiday_year(m.group(1), m.start())
            if yy is None:
                continue
            day_tok = m.group(2)
            day = _parse_cn_int(day_tok) if day_tok else 1
            if day and 1 <= day <= 7:
                add_hit(m.start(), m.end(), date(yy, 10, day))

        for m in _NEW_YEAR_DAY_RE.finditer(text):
            if _preceded_by_date_anchor(m.start()):
                continue
            yy = _resolve_holiday_year(m.group(1), m.start(), dec_rolls_next_year=True)
            if yy is None:
                continue
            add_hit(m.start(), m.end(), date(yy, 1, 1))

        for m in _NEW_YEAR_EVE_RE.finditer(text):
            if _preceded_by_date_anchor(m.start()):
                continue
            yy = _resolve_holiday_year(m.group(1), m.start())
            if yy is None:
                continue
            add_hit(m.start(), m.end(), date(yy, 12, 31))

    if not hits:
        return text, []
    out = text
    derived_ymds = [ymd for _, _, _, ymd in sorted(hits, key=lambda item: item[0])]
    for start, end, tag, _ in sorted(hits, key=lambda item: item[0], reverse=True):
        out = f"{out[:end]}({tag}){out[end:]}"
    return out, derived_ymds


def annotate_relative_dates(
    text: str,
    anchor: datetime | date | None,
    *,
    tz_offset_minutes: int | None = None,
) -> str:
    """Deterministically inline-annotate relative dates as `相对词(YYYY-MM-DD 周X)`."""
    return annotate_relative_dates_with_hits(text, anchor, tz_offset_minutes=tz_offset_minutes)[0]


def annotate_entry_body_with_dates(
    body: str,
    first_time: datetime | None,
    last_time: datetime | None,
    *,
    tz_offset_minutes: int | None = None,
) -> tuple[str, list[str]]:
    """Annotate relative dates in a memory block and return (annotated_body, derived_ymds).

    For multi-timestamp transcripts, tracks `current_line_anchor_ts` across continuation lines
    within the same message until a new timestamped or undated role header appears.
    """
    if first_time is not None and first_time == last_time:
        return annotate_relative_dates_with_hits(body, first_time, tz_offset_minutes=tz_offset_minutes)
    lines = body.split("\n")
    changed = False
    all_derived: list[str] = []
    current_line_anchor_ts: datetime | None = None
    for i, line in enumerate(lines):
        m = _LINE_ISO_RE.search(line)
        if m:
            try:
                current_line_anchor_ts = datetime.fromisoformat(m.group(1))
            except ValueError:
                current_line_anchor_ts = None
        elif _UNDATED_ROLE_HEADER_RE.match(line):
            current_line_anchor_ts = None
        if current_line_anchor_ts is not None and line.strip():
            updated, derived = annotate_relative_dates_with_hits(
                line, current_line_anchor_ts, tz_offset_minutes=tz_offset_minutes
            )
            if derived:
                all_derived.extend(derived)
            if updated != line:
                lines[i] = updated
                changed = True
    return ("\n".join(lines) if changed else body), all_derived


def annotate_entry_body(
    body: str,
    first_time: datetime | None,
    last_time: datetime | None,
    *,
    tz_offset_minutes: int | None = None,
) -> str:
    """Annotate relative dates in a memory block using its deterministic timestamp."""
    return annotate_entry_body_with_dates(body, first_time, last_time, tz_offset_minutes=tz_offset_minutes)[0]


def _extract_derived_clauses(annotated_bodies: list[str]) -> tuple[list[str], list[str]]:
    """Return (clauses_with_derived_dates, all_clauses) from annotated memory bodies."""
    derived_clauses: list[str] = []
    all_clauses: list[str] = []
    for body in annotated_bodies:
        for clause in _CLAUSE_SPLIT_RE.split(body or ""):
            c = clause.strip()
            if not c:
                continue
            all_clauses.append(c)
            if re.search(r"\(\d{4}-\d{2}-\d{2}\s+周[一二三四五六日]\)", c):
                derived_clauses.append(c)
    return derived_clauses, all_clauses


def _event_has_derived_date(event_mod: str, derived_clauses: list[str], all_clauses: list[str]) -> bool:
    if any(event_mod in c and _UNSCHEDULED_EVENT_RE.search(c) for c in all_clauses):
        return False
    return any(event_mod in c and not _UNSCHEDULED_EVENT_RE.search(c) for c in derived_clauses)


def sanitize_card_avoid(
    avoid: str,
    has_computable_date: bool,
    *,
    annotated_bodies: list[str] | None = None,
) -> str:
    """Strip computable-date self-sabotage from card.avoid when dates are deterministically resolved.

    Event-qualified tokens (e.g. 具体会议日期) are stripped ONLY if the event modifier appears
    in a clause that actually produced a derived date (and is not marked unscheduled/TBD).
    """
    if not avoid or not has_computable_date:
        return avoid
    derived_clauses, all_clauses = (
        _extract_derived_clauses(annotated_bodies) if annotated_bodies is not None else (None, None)
    )
    parts = [p.strip() for p in _COMPUTABLE_DATE_AVOID_SPLIT_RE.split(avoid) if p.strip()]
    kept = []
    for p in parts:
        if _GENERIC_DATE_AVOID_TOKEN_RE.match(p):
            continue
        m_ev = _EVENT_DATE_AVOID_TOKEN_RE.match(p)
        if m_ev:
            if derived_clauses is None or _event_has_derived_date(m_ev.group(1), derived_clauses, all_clauses):
                continue
        kept.append(p)
    return "、".join(kept)


def clear_card() -> dict:
    return {
        "link": "",
        "must": [],
        "avoid": "",
        "active": False,
        "sources": {"link": [], "must": [], "avoid": []},
    }


def render_card(
    card: dict,
    displayed: set[str],
    *,
    has_computable_date: bool = False,
    annotated_bodies: list[str] | None = None,
) -> tuple[str, dict]:
    refs = card.get("sources") or {"link": [], "must": [], "avoid": []}

    def cites(ids) -> bool:
        return bool(ids) and set(ids).issubset(displayed)

    clean = clear_card()
    lines = []
    if card.get("link") and cites(refs.get("link")):
        clean["link"] = card["link"]
        clean["sources"]["link"] = list(refs["link"])
        lines.append("·眼下话头对应：" + clean["link"] + "（自然带出，别生硬复述）")

    must_items = card.get("must") or []
    must_refs = refs.get("must") or []
    paired = [(text, ids) for text, ids in zip(must_items, must_refs) if text and cites(ids)]
    if paired:
        clean["must"] = [text for text, _ in paired]
        clean["sources"]["must"] = [list(ids) for _, ids in paired]
        lines.append("·须一并说到：" + "；".join(clean["must"]))

    raw_avoid = card.get("avoid") or ""
    avoid_text = sanitize_card_avoid(raw_avoid, has_computable_date, annotated_bodies=annotated_bodies)
    if avoid_text and cites(refs.get("avoid")):
        clean["avoid"] = avoid_text
        clean["sources"]["avoid"] = list(refs["avoid"])
        lines.append("·记忆未写、勿补：" + avoid_text)

    clean["active"] = bool(lines)
    return ("\n".join(["【作答核对】", *lines]) if lines else ""), clean


def _strip_template_prefixes(text: str) -> str:
    s = _TEMPLATE_PREFIX_RE.sub("\n", text or "")
    s = _TEMPLATE_SUFFIX_RE.sub("", s)
    return s


def _content_bigrams(text: str) -> set[str]:
    cleaned = _strip_template_prefixes(text)
    out: set[str] = set()
    for run in _CJK_RUN_RE.findall(cleaned):
        for i in range(len(run) - 1):
            bg = run[i : i + 2]
            if bg not in _STOP_BIGRAMS:
                out.add(bg)
    return out


def detect_status_updates(
    ordered_keys: list[str],
    evidence: dict,
    *,
    displayed_bodies: dict[str, str] | None = None,
) -> set[str]:
    """Identify newer records that update/correct an earlier record on the same topic.

    Uses actual displayed text (not truncated tails) and requires genuine core content
    overlap after stripping announcement prefixes and boilerplate closing phrases.
    """
    updated_ids: set[str] = set()
    prior_bigrams: list[tuple[str, set[str]]] = []
    for key in ordered_keys:
        body = displayed_bodies[key] if (displayed_bodies is not None and key in displayed_bodies) else evidence[key].body
        bgs = _content_bigrams(body)
        if prior_bigrams and bgs and _UPDATE_CUE_RE.search(body):
            for prev_key, prev_bgs in prior_bigrams:
                if prev_key == key or not prev_bgs:
                    continue
                shared = bgs & prev_bgs
                union = bgs | prev_bgs
                jaccard = len(shared) / len(union) if union else 0.0
                if len(shared) >= 2 and (len(shared) >= 3 or jaccard >= 0.25):
                    updated_ids.add(key)
                    break
        prior_bigrams.append((key, bgs))
    return updated_ids


def _chronological_key(entry):
    """Sort primarily by known absolute timestamp across mixed sources; turn breaks ties or orders undated records."""
    src = entry.source
    turn = src.get("turn")
    ft = entry.first_time
    if ft is not None:
        return (
            0,
            ft.timestamp(),
            turn is None,
            turn or 0,
            src["path"],
            src["start_line"],
            entry.chunk.id,
        )
    return (
        1,
        0.0,
        turn is None,
        turn or 0,
        src["path"],
        src["start_line"],
        entry.chunk.id,
    )


def select_neighbors(
    selected: list[str],
    evidence: dict,
    count_tokens_fn,
    *,
    neighbor_seeds: int = NEIGHBOR_SEEDS,
    max_per_source: int = MAX_NEIGHBORS_PER_SOURCE,
    max_tokens_per_source: int = MAX_NEIGHBOR_TOKENS_PER_SOURCE,
    max_total_tokens: int = MAX_TOTAL_NEIGHBOR_TOKENS,
):
    """Yield nearby sibling chunks with per-source count/token soft caps to prevent long-letter bloat."""
    local = defaultdict(list)
    for entry in evidence.values():
        section = entry.chunk.metadata.get("section_idx")
        if type(section) is int:
            local[(entry.source["path"], section)].append(entry)

    seen = set(selected)
    per_source_count: dict[str, int] = defaultdict(int)
    per_source_tokens: dict[str, int] = defaultdict(int)
    total_tokens = 0

    for key in selected[:neighbor_seeds]:
        anchor = evidence[key]
        path = anchor.source["path"]
        section = anchor.chunk.metadata.get("section_idx")
        if type(section) is not int:
            continue
        anchor_start = anchor.source["start_line"]
        anchor_end = anchor.source["end_line"]

        candidates = []
        for neighbor_sec in (section, section - 1, section + 1):
            for entry in local.get((path, neighbor_sec), ()):
                if entry.chunk.id in seen:
                    continue
                if entry.source["end_line"] < anchor_start:
                    line_dist = anchor_start - entry.source["end_line"]
                elif entry.source["start_line"] > anchor_end:
                    line_dist = entry.source["start_line"] - anchor_end
                else:
                    line_dist = 0
                candidates.append((abs(neighbor_sec - section), line_dist, entry.source["start_line"], entry.source["end_line"], entry.chunk.id, entry))

        candidates.sort(key=lambda item: item[:5])
        for _, _, _, _, cid, entry in candidates:
            if cid in seen:
                continue
            if per_source_count[path] >= max_per_source:
                break
            est_tokens = count_tokens_fn(entry.body) + 16
            if per_source_tokens[path] + est_tokens > max_tokens_per_source:
                continue
            if total_tokens + est_tokens > max_total_tokens:
                continue
            seen.add(cid)
            per_source_count[path] += 1
            per_source_tokens[path] += est_tokens
            total_tokens += est_tokens
            yield cid


def pack_l4_context(
    evidence: dict,
    selected: list[str],
    card: dict,
    scored: dict,
    format_score,
    count_tokens_fn,
    *,
    budget: int = DEFAULT_BUDGET,
    max_neighbors_per_source: int = MAX_NEIGHBORS_PER_SOURCE,
    max_neighbor_tokens_per_source: int = MAX_NEIGHBOR_TOKENS_PER_SOURCE,
    max_total_neighbor_tokens: int = MAX_TOTAL_NEIGHBOR_TOKENS,
    recent_max_turns: int = RECENT_MAX_TURNS,
    recent_max_tokens: int = RECENT_MAX_TOKENS,
    fallback_ids: list[str] | tuple[str, ...] | None = None,
    max_fallback_items: int = 4,
    tz_offset_minutes: int | None = None,
) -> tuple[str, dict, dict]:
    """Assemble L4 answer under strict token budget:
    1. 【相关记忆】 (chronological, inline relative-date notes, [后续更新·以此为准])
    2. 【最近对话】 (lightweight non-duplicate recent turns window)
    3. 【作答核对】 (after memories, avoiding premature closure)
    4. 【作答契约】 (general anti-fabrication contract)
    """
    primary_keys = [k for k in selected if k in evidence]
    primary_kind = "hit"
    if not primary_keys:
        if fallback_ids:
            primary_keys = [k for k in dict.fromkeys(fallback_ids) if k in evidence][:max(0, max_fallback_items)]
            primary_kind = "fallback"
        if not primary_keys:
            return "", {"tokens": 0, "sections": []}, clear_card()

    admitted: list[dict] = []  # each item: {key, kind, status, start, end, body, score_label, derived_dates}
    complete: set[str] = set()
    covered: set[tuple] = set()

    contract_text = ANTI_FABRICATION_CONTRACT
    contract_reserve = count_tokens_fn(contract_text) + 4 if contract_text else 0

    def render_memory_item(item: dict, is_update: bool) -> str:
        entry = evidence[item["key"]]
        path = entry.source["path"]
        badge = " [后续更新·以此为准]" if is_update else ""
        header = f"========== {path}:{item['start']}-{item['end']} [{item['score_label']}]{badge} ==========\n"
        return header + item["body"]

    def build_answer(mem_items: list[dict], recent_items: list[dict], card_text: str, include_contract: bool) -> tuple[str, list[dict]]:
        ordered_mem = sorted(mem_items, key=lambda it: _chronological_key(evidence[it["key"]]))
        displayed_map = {it["key"]: it["body"] for it in ordered_mem}
        update_ids = detect_status_updates([it["key"] for it in ordered_mem], evidence, displayed_bodies=displayed_map)
        mem_blocks = [render_memory_item(it, it["key"] in update_ids) for it in ordered_mem]

        parts = []
        if mem_blocks:
            parts.append("【相关记忆】\n" + "\n\n".join(mem_blocks))
        if recent_items:
            recent_ordered = sorted(recent_items, key=lambda it: _chronological_key(evidence[it["key"]]))
            recent_blocks = [render_memory_item(it, False) for it in recent_ordered]
            parts.append("【最近对话】\n" + "\n\n".join(recent_blocks))
        if card_text:
            parts.append(card_text)
        if include_contract and mem_blocks and contract_text:
            parts.append(contract_text)

        sections = [
            dict(
                section=it["key"],
                source_id=it["key"],
                path=evidence[it["key"]].source["path"],
                start_line=it["start"],
                end_line=it["end"],
                kind=it["kind"],
                status=it["status"],
                updated=it["key"] in update_ids,
            )
            for it in ordered_mem
        ] + [
            dict(
                section=it["key"],
                source_id=it["key"],
                path=evidence[it["key"]].source["path"],
                start_line=it["start"],
                end_line=it["end"],
                kind="recent",
                status="packed",
            )
            for it in sorted(recent_items, key=lambda it: _chronological_key(evidence[it["key"]]))
        ]
        return "\n\n".join(parts), sections

    def make_item(key: str, kind: str) -> dict | None:
        entry = evidence[key]
        src = entry.source
        path, start, end = src["path"], src["start_line"], src["end_line"]
        identity = (path, start, end, entry.body)
        if identity in covered:
            complete.add(key)
            return None
        score_label = format_score(scored[key].scores) if key in scored else "original"
        annotated, derived_dates = annotate_entry_body_with_dates(
            entry.body,
            entry.first_time,
            entry.last_time,
            tz_offset_minutes=tz_offset_minutes,
        )
        return dict(
            key=key,
            kind=kind,
            status="packed",
            start=start,
            end=end,
            body=annotated,
            raw_body=entry.body,
            derived_dates=derived_dates,
            score_label=score_label,
            identity=identity,
        )

    # 1) Admit core hits (or explicit bounded fallback_ids) in ranked order, reserving space for contract.
    for key in primary_keys:
        item = make_item(key, primary_kind)
        if item is None:
            continue
        trial, _ = build_answer([*admitted, item], [], "", include_contract=True)
        if count_tokens_fn(trial) <= budget:
            admitted.append(item)
            complete.add(key)
            covered.add(item["identity"])
        elif not admitted:
            # Oversized first block: retain literal prefix within budget (leaving room for contract if possible).
            entry = evidence[key]
            path, start, end = entry.source["path"], entry.source["start_line"], entry.source["end_line"]
            target_budget = max(64, budget - contract_reserve - 16)
            header = f"========== {path}:{start}-{end} [{item['score_label']}] ==========\n"
            body_text = item["body"]
            lo, hi = 0, len(body_text)
            while lo < hi:
                mid = (lo + hi + 1) // 2
                if count_tokens_fn("【相关记忆】\n" + header + body_text[:mid]) <= target_budget:
                    lo = mid
                else:
                    hi = mid - 1
            excerpt = body_text[:lo]
            stop = end if path.endswith(".jsonl") else min(end, start + excerpt.count("\n"))
            if excerpt.strip():
                partial = {**item, "end": stop, "body": excerpt, "status": "partial"}
                trial_p, _ = build_answer([partial], [], "", include_contract=True)
                if count_tokens_fn(trial_p) <= budget:
                    admitted.append(partial)
                else:
                    trial_nc, _ = build_answer([partial], [], "", include_contract=False)
                    if count_tokens_fn(trial_nc) <= budget:
                        admitted.append(partial)

    # 2) Render evidence card (after hits, with structured event-bound computable-date avoid guard).
    has_date_hint = any(bool(it["derived_dates"]) for it in admitted)
    annotated_bodies = [it["body"] for it in admitted]
    card_text, clean_card = render_card(
        card, complete, has_computable_date=has_date_hint, annotated_bodies=annotated_bodies
    )
    if card_text:
        trial_c, _ = build_answer(admitted, [], card_text, include_contract=True)
        if count_tokens_fn(trial_c) > budget:
            card_text, clean_card = "", clear_card()

    # 3) Admit capped neighbor chunks without crowding out hits, card, or contract.
    for key in select_neighbors(
        selected,
        evidence,
        count_tokens_fn,
        max_per_source=max_neighbors_per_source,
        max_tokens_per_source=max_neighbor_tokens_per_source,
        max_total_tokens=max_total_neighbor_tokens,
    ):
        item = make_item(key, "neighbor")
        if item is None:
            continue
        trial_n, _ = build_answer([*admitted, item], [], card_text, include_contract=True)
        if count_tokens_fn(trial_n) <= budget:
            admitted.append(item)
            complete.add(key)
            covered.add(item["identity"])

    # 4) Lightweight non-duplicate recent turns window (only for normal hits, strictly within remaining budget).
    recent_items: list[dict] = []
    if admitted and primary_kind == "hit" and recent_max_turns > 0 and recent_max_tokens > 0:
        recent_candidates = [
            entry
            for cid, entry in evidence.items()
            if cid not in complete
            and (entry.source.get("turn") is not None or entry.first_time is not None)
            and (entry.source["path"], entry.source["start_line"], entry.source["end_line"], entry.body) not in covered
        ]
        recent_candidates.sort(key=_chronological_key, reverse=True)
        used_recent_tokens = 0
        for entry in recent_candidates:
            if len(recent_items) >= recent_max_turns:
                break
            cid = entry.chunk.id
            item = make_item(cid, "recent")
            if item is None:
                continue
            item_tokens = count_tokens_fn(item["body"]) + 16
            if used_recent_tokens + item_tokens > recent_max_tokens:
                continue
            trial_r, _ = build_answer(admitted, [*recent_items, item], card_text, include_contract=True)
            if count_tokens_fn(trial_r) <= budget:
                recent_items.append(item)
                covered.add(item["identity"])
                used_recent_tokens += item_tokens

    # 5) Final assembly + hard budget safeguard.
    include_contract = bool(admitted)
    answer, sections = build_answer(admitted, recent_items, card_text, include_contract=include_contract)
    while count_tokens_fn(answer) > budget and recent_items:
        recent_items.pop()
        answer, sections = build_answer(admitted, recent_items, card_text, include_contract=include_contract)
    while count_tokens_fn(answer) > budget and any(it["kind"] == "neighbor" for it in admitted):
        for idx in range(len(admitted) - 1, -1, -1):
            if admitted[idx]["kind"] == "neighbor":
                admitted.pop(idx)
                break
        answer, sections = build_answer(admitted, recent_items, card_text, include_contract=include_contract)
    if count_tokens_fn(answer) > budget and card_text:
        card_text, clean_card = "", clear_card()
        answer, sections = build_answer(admitted, recent_items, card_text, include_contract=include_contract)
    if count_tokens_fn(answer) > budget and include_contract:
        include_contract = False
        answer, sections = build_answer(admitted, recent_items, card_text, include_contract=False)

    return answer, {"tokens": count_tokens_fn(answer), "sections": sections}, clean_card
