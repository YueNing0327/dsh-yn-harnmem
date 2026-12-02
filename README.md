# dsh-yn-harnmem

这个 DeepSeek Harness（DSH）桌面插件基于[上游 HarnMem](https://github.com/ys118/harnmem)，把跨会话要用的事写成笔记，给笔记里的说法留下回查对话的证据坐标。实测范围仅限 Windows 桌面 DSH，Linux 和 macOS 分支仍待实机验证。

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

- **写笔记，再查笔记。** 用 `harnmem_write` 写入，`harnmem_search` 按词和别名找候选，`harnmem_read` 读全文。排在最前只能说明它最符合这次检索，答案还得看证据。
- **从笔记回到对话。** `harnmem_read` 按证据坐标先读独立原文区，缺档或缺对应事件时才回读 DSH 原档。回读仍受原档访问权限约束。
- **给原文去噪。** 冻结副本的磁盘文件总量减少 **25.86%**，恢复档能被宿主加载，抽查的 **4924/4924** 份 PTC 工具结果均与原件按同一规则脱敏后的文本一致。保真承诺只到脱敏后的文本为止。
- **接着旧会话记。** 恢复会话时先读原文区，能核对旧抽取进度就从断点处理新增内容。补抽只在恢复时按需触发，存量历史要等相应会话恢复。
- **整理重复笔记。** 做梦会列出候选和处理回执，整理时能预览合成建议。预览只给出建议，旧笔记仍留在原处。
- **收起敏感内容。** 普通搜索默认隐藏敏感笔记的描述和正文。保护范围只到搜索结果，磁盘加密仍需另行处理。

## 评测结果

- **检索。** 与同口径强 BM25 比较，新排序在冻结的 **13/13** 项中达标。门槛允许小幅差异，证据只支持基本打平。
- **中文 PerLTQA。** 单列检查发现，前五命中率相对旧核心为 **−0.6pp**。这项回落单列为观察项，达标门槛只覆盖前述冻结比较。

### 端到端回答（较早的 `r2r3.10`，当前装机版尚待单独重测）

| 题集 | 最终回答成绩（括号内为置信区间） | 成绩适用范围 |
|---|---|---|
| LongMemEval oracle 英文 | 准确率 78.8%（75.2%–82.2%） | 只测给定 oracle 证据后的回答。 |
| LongMemEval oracle 中文 | 准确率 81.6%（78.2%–85.0%） | 同样只测给定证据后的回答，自行找证据还要看检索评测。 |
| Ornn | 通过率 85.85%（83.3%–88.4%） | 只适用于这次端到端答题，提交包另按加权综合分计。 |

## 已知局限与下一步

- **当前装机版。** 显式启用 `sourceBridge` 的路径可以按严格策略拒答。本文装机配置关闭了这个开关，主路径没有拒答能力，空结果只能读作“这次没找到”。

### 隔离验证通过，待装机

- **笔记缺证据时查原文。** `r2r3.14` 的原文切块在 LME-S 上取得 raw R@5 **398/500**，对照中 **60/60** 保持不变。命中只说明证据进了前五块，回答是否正确要另测。模型重排和向量检索都要等真实库评估后再决定是否采用。
- **端到端回答。** 原文切块的隔离验证中，英文为 **77.6%（+9.0）**，中文为 **82.2%（+4.0）**。收益只在本次对照中成立，实测代价是 p95 延迟 **+36.7ms**。
- **两步拒答。** 先看已有证据，不足时再扩大读取范围。隔离验证中，LME typeI 拒答 **13/42**，Ornn 拒答 **8/12**，误拒 **0/82**。覆盖范围仍有限，typeII 拒答为 **0/72**。
- **真实库拒答。** 隔离配置中 `mainAbstain` 默认为 `true`，真实库严格拒答 **2/60**（RQ-012、RQ-014），平均 **7184B/题**。这个默认值只属于待装机配置，桌面主路径仍按上节所述运行。

## Ornn8 记忆榜提交包

- **冻结配置可查。** [提交包](./public-entry/ENTRY.md)记录了 [Ornn8 Chat Memory Benchmark 2.2](https://github.com/Ornn8/chat-memory-benchmark) 的配置和冻结时点，[适配器](./public-entry/adapter/harnmem_notes_online.py)与桌面插件共用 `vendor/harnmem-core` 的笔记抽取和检索代码。共用范围限于这套核心，复现榜单仍要用提交包的配置。
- **按问题分配提示词。** 问题含时间表达时才附事件日期，自然对话榜只在词法得分和标题命中词数都达到门槛时增加预算。调整只依据问题措辞，日期或预算本身都不能补上笔记里缺的事实。
- **开发集综合分。** 按 Ornn 2.2 官方 `C_ref` 口径两轮重测，加权综合 S 从基线 **38.79** 到只开日期标注的 **40.47**，两项都开为 **41.91**。分数只属于开发集，封存题面另计。
- **开发集自然榜。** 想起率从 **25.93%** 升至 **29.63%**，克制率 **88.24%**，记忆泄漏与尾轮污染均为 **0**。零值只对应后两项，编造仍有 **1/79**。
- **无 Node 时回落。** 真实数据的排序 **110/110** 全同，端到端提示词同为 **539 字节**，SHA256 前缀同为 `87469364a4279ce6`。等价范围只到输出，单查耗时分别为 **14ms** 和 **3.4ms**，延迟不计分。

## 许可证

沿用上游 [MIT 许可证](./LICENSE)，保留原版权行：

> Copyright (c) 2026 HarnMem contributors
