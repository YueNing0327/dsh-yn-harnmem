# TwinWake R18 移植 1.0.0

集成从 [接口契约](<CONTRACT.md#L7>) 开始。[搜索出口与容量设置](<CONTRACT.md#L59>) 给出开关、`POST /search` 的 `answer` 组装和真实模型记账方法。

## 源码与差异

- 上游为 TwinWake 1.8.1，提交 `a7022432891bffa14298919f6352351e9294a961`。原 worker 的 SHA-256 为 `f4aec6b7bf2e1ec76dd1f614d9178f000030ede81df2b8230085da73abc2521d`。附上完整 MIT 许可和 `Copyright (c) 2026 TwinWake Contributors`。[MIT](<LICENSE>) · [源提交](<https://github.com/azlanders/twinwake/tree/a7022432891bffa14298919f6352351e9294a961>)
- 候选增补直接调用原 `_appendStageASupersetR18`。保留近期窗、同会话延展、未结事项/聚合线索和稀有词二跳的原评分与配额。适配改动让缺时记录跳过时间窗，并按已知相邻轮号和时差判断会话连续性。[上游函数](<https://github.com/azlanders/twinwake/blob/a7022432891bffa14298919f6352351e9294a961/engine/worker.mjs#L5771>) · [本地函数](<upstream/engine/worker.mjs#L5771>) · [宿主调用](<core.mjs#L211>)
- 模型选证沿用 `buildStage2R5` 所用的 R11 pin 指令和 R18 卡 schema。候选改为宿主传入的白名单原文和实际时序，`due_ids` 保留为空，选证块数由宿主决定。`finalizeR5` 的证据校验使用原 `validateEvidenceCardR17`，本移植关闭日期推导文本对核对项的支撑，保留原文 bigram 与数字校验、严格 must、link 与 avoid 规则及核对卡正文格式。出处根据最终实际选入的块计算。上游的校验是词面关联，无法证明自然语言推断。[上游提示](<https://github.com/azlanders/twinwake/blob/a7022432891bffa14298919f6352351e9294a961/engine/worker.mjs#L7246>) · [上游出卡](<https://github.com/azlanders/twinwake/blob/a7022432891bffa14298919f6352351e9294a961/engine/worker.mjs#L9230>) · [本地校验](<core.mjs#L179>)
- 范围为主检索的 R18 候选增补、选证及卡。宿主管原始首轮候选、预算和最终组装。原 worker 的自然榜门控、提醒、查询扩写和原提示词打包未接到此接口。实验入口只收当前问题、宿主合法可见原文和基线候选。核心运行依赖均为同目录源码、Node 标准库和可选 Python 标准库。

## ReMe deployment

- The host entry point uses TwinWake only if `REME_TWINWAKE=1`. Setting `REME_TWINWAKE=0` and restarting the service restores the existing native search path. Production uses the generic Markdown and session JSONL projection only.
- Run `node --test reme/twinwake/core.test.mjs` from the repository root. The persistent bridge cases require ordinary subprocess pipes. The search answer budget is 4,500 `cl100k_base` tokens; a check card is rendered only when supported by displayed evidence.
