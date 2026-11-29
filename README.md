# dsh-yn-harnmem

基于 [ys118/harnmem](https://github.com/ys118/harnmem)（MIT）的个人改版，面向 DeepSeek Harness（DSH）桌面版使用。当前版本 **0.4.54**。

包名沿用上游：`@harnmem/core` 与 `dsh-harnmem`，工具名 `harnmem_*`，数据目录 `~/.harnmem`。实际只在 DSH 桌面版 + Node 24 上验证过；从上游 0.4.x 切换前请先备份 `~/.harnmem`，不承诺升级或降级无损。

## 目录

```
packages/core     @harnmem/core 0.4.54（编译产物 dist/）
packages/plugin   dsh-harnmem 0.4.54（DSH 插件，含 cordis.patch.yml）
LICENSE           上游 MIT 许可，原版权行保留
```

本仓库基于两份 0.4.54 发布归档，移除了其中的备份文件，只提供预编译产物（dist）。不含 TypeScript 构建源、测试、外置 prompts/data，也不含任何评测数据或个人记忆库，因此不支持从本仓库重新构建。

## 相对上游 0.4.5 / 0.4.4 的主要改动

- **双池热层**：规矩池与画像池分开封顶，写入闸门在放不下时降级并如实告知，不静默挤掉旧条目。
- **证据锚点**：写入要求 `evidenceRefs`（会话与事件序号），或显式声明 `anchorException`；`harnmem_audit` 可对照原文核查。
- **别名落盘**：记录可带用户自然问法别名，参与检索。
- **做梦 / 整理 / 退场**：`harnmem_dream` 列候选与回执；`harnmem_consolidate` 可预览或刷新合成建议，手动提交已停用；`harnmem_retire` 归档或以新记录取代旧记录；`harnmem_restore` 从回收站恢复。
- **共享层**：`shared` 作用域跨工作区可见。
- **并发与只读**：home 锁、提交视图隔离、子代理只读。
- **检索**：拒答判定后若仍有候选，返回候选并标记 `lowConfidence`（0.4.53）。对带对话轮次标记（User:/Assistant:）的记录，问到个人事实时折叠助手长回复，折叠输出最多 4400 字符，放不下时按旧版格式返回；开关 `searchFold`，关闭后在已验证的 611 条用例上与 0.4.53 输出逐字节一致（0.4.54）。
- 工具从上游 5 个扩展为 10 个：write / search / read / forget / status / restore / retire / dream / audit / consolidate。

记忆文件按是否带证据写 schema 1 或 schema 2，启动时不会整库重写。

## 安装（DSH 桌面版 profile）

1. 在本仓库目录分别打包：`npm pack ./packages/core`、`npm pack ./packages/plugin`。
2. 在 profile 的 `package.json` 里把 `@harnmem/core`、`dsh-harnmem` 指向两个 tgz（`file:` 路径），并在 `pnpm-workspace.yaml` 的 overrides 中同样覆盖 `@harnmem/core`。
3. `pnpm install`，然后修改 profile 的 `cordis.patch.yml` 内容触发热重载（只改 mtime 不会重新加载）。

插件包必须带 `cordis.patch.yml`，否则 DSH 不会加载该插件。注意该文件默认开启每天 23:00 的定时做梦，并会向活跃会话追加提醒；不需要可在 profile 的 `cordis.patch.yml` 里关掉 `governance.dreamSchedule`。

## 许可

MIT。原作者版权见 LICENSE（两个包目录内各有一份）；本改版的修改同样以 MIT 发布。
