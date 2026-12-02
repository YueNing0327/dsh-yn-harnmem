# dsh-yn-harnmem

这是基于[上游 HarnMem](https://github.com/ys118/harnmem) 改的 DeepSeek Harness（DSH）桌面记忆插件。它把值得跨会话保留的事写成笔记；需要核对时，可以从笔记追到当时的对话。

## 安装

本文按已装好 **plugin `0.4.55-r2r3.13b` + core `0.4.55-r2r3.13`** 的配置说明，`sourceBridge` 保持关闭，使用常规记忆工具。

只在符合以下依赖范围的 Windows 桌面版 DSH 上实测过：插件列出的 `@deepseek-ai/dsh-*` 宿主包要求 `>=0.1.5-rc.2 <0.3.0`，`@deepseek-ai/cordis` 要求 `>=4.0.2 <5.0.0`。Linux 和 macOS 有非 Windows 代码分支，但没有实测。

**用本地 tgz 安装。** 先取得本节指定版本的两个发布 tgz，不能用仓库源码压缩包代替。以下适用于由 pnpm 管理、采用 `nodeLinker: hoisted` 的已有桌面 profile（如 `~/.dsh/profiles/<名字>`），不用 npm。实测的是隔离副本上的脚本安装和回退；下面的手工步骤按相同的依赖关系整理，未逐条实机验证。

1. **停机、备份。** 完全退出 DSH，等正在操作该 profile 的 pnpm 进程结束。把整个 `<profile>`（含隐藏文件与 `node_modules`）和 `~/.harnmem` 备份到别处；改过目录的，备份实际记忆库和原文区。下面都在目标 `<profile>` 中操作，使用该 profile 原有版本的 pnpm。
2. **先装 core。** 在 profile 下建 `harnmem-pkgs/`，放入配套的两个 tgz，并保留它们。在 `pnpm-workspace.yaml` 的现有 `overrides` 下设置 `'@harnmem/core': 'file:./harnmem-pkgs/harnmem-core-0.4.55-r2r3.13.tgz'`（没有该段就添加，其他项保留）。运行 `pnpm add -w --offline --ignore-scripts ./harnmem-pkgs/harnmem-core-0.4.55-r2r3.13.tgz`。离线安装要求其他依赖已在 pnpm 缓存里；报缺包就先停下，不要重启半装好的 profile。
3. **再装 plugin。** 在 `<profile>/package.json` 的 `dependencies` 中把 `dsh-harnmem` 设为 `file:./harnmem-pkgs/dsh-harnmem-0.4.55-r2r3.13b.tgz`。若上一步是首次把 core 加为直接依赖，现在只删这条临时记录，保留 workspace 的 core 覆盖项；插件会依赖它。在同一文件的 `dsh.profile.bundles` 数组中加入 `"dsh-harnmem"`，已有则不重复。运行 `pnpm install --offline --ignore-scripts --no-frozen-lockfile`。让 pnpm 更新 `pnpm-lock.yaml` 和安装目录中的锁，不手改；核对锁中 plugin 的依赖指向上述 core tgz。插件自带的 `dsh.bundle.patch` 会让宿主加载包内的 `cordis.patch.yml`，不要覆盖 profile 自己的同名文件。
4. **重启、验收。** 先核对 `<profile>/node_modules/@harnmem/core/package.json` 和 `<profile>/node_modules/dsh-harnmem/package.json` 的 `version` 与本节开头一致；再重启 DSH，在调试日志中确认 `plugin.ready`，并查看 `harnmem_search` 是否可用。就绪日志本身不含版本号。
5. **回退。** 完全退出 DSH，把当前 profile 移到一旁，恢复升级前的整个 profile，再重启核对旧版本。只回退插件不必覆盖记忆库；若还要撤销数据变更，先另存升级后新增的数据，再恢复相应的记忆库或原文区备份。

要改存储位置，用 `HARNMEM_HOME` 指定记忆库、`HARNMEM_RAW_ROOT` 指定原文区；回读 DSH 会话原档时从 `DSH_HOME` 下查找。做梦的计划时间默认是本地时间 `23:00`，可用 `governance.dreamTime` 调整。只有装了 `dsh-chatroom` 并生成互联账本，才有互联活动统计；没有账本时跳过这项统计，其他记忆功能照常使用。

## 功能

- 目标：留下可核对的笔记｜目前做到：用 `harnmem_write` 写入、`harnmem_search` 按词和别名检索、`harnmem_read` 读全文，但不代表排在最前的就是正确答案。
- 目标：查回当时说了什么｜目前做到：`harnmem_read` 按证据坐标先查独立原文区，缺档或缺失对应事件时才按权限回退到 DSH 原档，但不代表一次拒绝访问能靠换来源绕过。
- 目标：给原文去噪而不截掉工具结果｜目前做到：保留按规则脱敏后的完整 PTC 工具结果，冻结副本的磁盘文件总量减少 **25.86%**；保真抽查中，恢复的 **4,924/4,924** 份结果与原件按同一规则脱敏后的文本一致，恢复档也能被宿主加载，但不代表保留了脱敏前的字节。
- 目标：接着旧会话往下记｜目前做到：抽取先读原文区，恢复旧会话时按需补抽一次，能核对旧抽取进度就从那里接续、只处理新增内容，但不代表安装时会重扫全部历史。
- 目标：少留重复笔记｜目前做到：做梦时列出记忆候选和处理回执，整理时可预览合成建议，但不代表预览就会合并旧笔记。
- 目标：少暴露敏感内容｜目前做到：普通搜索默认隐藏敏感笔记的描述和正文，但不代表磁盘上的记忆已加密。

## 评测结果

**检索和同口径的强 BM25 基本打平，没有超过。** 新排序在冻结的 **13/13** 项比较中达标；达标允许小幅差异，不是每项命中数都相同。单列的中文 PerLTQA 上，前五项命中率比旧核心低约 **0.6 个百分点**，是观察项，不计入上述门槛。

**端到端测的是最后的回答，不是检索命中率。** 下表来自较早的 `r2r3.10`，沿用评测的固定展示方式，不是当前装机版的重测成绩。

| 题集 | 指标 | 结果（95% 置信区间） |
|---|---|---:|
| LongMemEval oracle 英文 | 回答准确率 | 78.8%（75.2%–82.2%） |
| LongMemEval oracle 中文 | 回答准确率 | 81.6%（78.2%–85.0%） |
| Ornn | 回答通过率 | 85.85%（83.3%–88.4%） |

## 已知局限与下一步

**主路径目前没有判定“库里没有”并据此拒答的能力。** 严格拒答策略 `tier1-gap` 只在显式启用的 `sourceBridge` 路径生效；本文配置没有启用它。搜索没有命中，只能说明这次没找到。

下一步计划先做原文切块检索，让笔记没记全时还能找回相关对话；再试两步拒答，只在证据不足时扩大读取范围。模型重排和可选向量检索留到真实库评估后再决定是否采用，目前都不是默认功能。

## Ornn8 记忆榜提交包

`public-entry/` 是参加 [Ornn8 Chat Memory Benchmark 2.2](https://github.com/Ornn8/chat-memory-benchmark) 的冻结配置，与桌面插件共用同一套笔记抽取与检索代码（`vendor/harnmem-core`），适配器见 `public-entry/adapter/harnmem_notes_online.py`。冻结时点与配置见 [public-entry/ENTRY.md](./public-entry/ENTRY.md)。

两项配置相对旧版有变化，都只看问题文本，不看题型或题目 ID：

- **日期标注按需开启。** 笔记里本来就带事件日期，但当问题不含时间表达（何时、多久、上次、去年……）时不再往提示词里塞日期，减少噪声。问题含时间词时照常标注。
- **自然对话榜预算按命中强度上浮。** 默认 1500 token；当最高词法分数达到 16、且该笔记标题命中至少 3 个不同的问题词时，升到 2500。

按官方 dev 榜口径（`S = A - 3·log2(c_eff/C_ref)`，短/长/自然权重 25/25/50）两轮重测的加权综合分：基线 **38.79**，只开日期标注 **40.47**，两项都开 **41.91**。自然榜想起率由 **25.93%** 升至 **29.63%**，克制率 88.24%、编造 1/79、记忆泄漏与尾轮污染均为 0。以上为开发集成绩，封存跑的题面不同，不作为最终结果。

## 许可证

沿用上游 [MIT 许可证](./LICENSE)，保留原版权行：

> Copyright (c) 2026 HarnMem contributors
