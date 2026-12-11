# TwinWake R18 检索与核对卡接口 v1

冻结实现 `twinwake-r18-port/1.0.0`。

供 ReMe 查询宿主和矩阵测试台调用。入口位于本目录，宿主负责冻结授权可见原文、调用额度、模型账本和最终上下文预算。

## 调用

- Node ESM：` await retrieve(request, { select, audit }) `，从 `core.mjs` 导入。回调可同步或异步。
- Python：`await retrieve(request, select=None, audit=None, node="node")`，从本目录的 `twinwake_core.py` 导入。使用相同字典字段和回调签名。
- 运行环境：Node 20+。Python 桥使用 Python 3.10+ 标准库。复制整个 core 目录即可。

## 请求

	schema_version: 1
	request_id: "宿主关联 ID（可选）"
	question: "当前用户消息"
	now: "2026-12-11T18:00:00+08:00"  # ISO 8601 明确时区，或整数 epoch 毫秒
	cutoff_turn: 123                   # 正整数或 0，可省略或 null
	sources: [                         # 白名单原文，按历史顺序排列
	  {source_id: "稳定的宿主块 ID", turn: 117, time: "2026-12-11T11:00:00+08:00",
	   path: "可选原路径", start_line: 1, end_line: 4,
	   utterances: [{speaker: "user", text: "逐字原话"},
	                {speaker: "assistant", text: "逐字原话"}]}
	]
	base_candidate_ids: ["稳定的宿主块 ID"]  # 宿主融合后的顺序
	limits: {max_append: 12, max_candidates: 72, max_selected: 6,
	         max_model_tokens: 250}          # 宿主按实验臂传各上限
	profile: "short"                        # short（默认）或 long

- 一次请求只含当前会话或历史域获准的原文。`turn`、`time` 可省略或为 null。两个字段已知时都校验上界。缺失元数据的可见性由宿主提供的白名单担保。模型与输出均沿用实有元数据。
- 支持同一轮对应多个来源块。保留每个块的  `source_id` 和原有定位。同一来源 ID 只能定义一次。`speaker` 允许非空说话人标签，未知可传 null。块只有原始 Markdown 时，可原样作为一条  `speaker:null` 的 utterance。合成角色和时间均不得写入。
- 优先映射 ReMe 的真实原文对话与行区间。矩阵可用  `chunk_id` 作为 source_id。若块正文含索引面包屑，使用可定位到文件的正文。题面之外的评测字段不属于协议。
-  `max_candidates`、`max_append`、`max_selected` 按来源块计。基线候选先按宿主顺序纳入，R18 在余量内追加新来源。模型可选整个轮次，输出来源仍受块预算约束。`max_model_tokens` 由宿主决定，数字为模型输出上限。请求数和最终读者 token 上限由宿主管理。

## 模型与回执

-  `select(call) -> string | object | null`。`call` 含  `{request_id, stage, messages, max_tokens, candidates}`。将  `messages` 和  `max_tokens` 交给宿主现有授权模型接口。`stage="r11-pin"`。`candidates` 供宿主诊断，含本次数字模型 ID 和稳定 ID 对照。模型返回 JSON 文本或已解析对象  `{ids:[数字模型ID], due_ids:[], link:"", must:[], avoid:""}`。框架的模型响应由宿主先取文本或解析。核心单次请求最多调用一次 select。
-  `audit(event)` 收到本次选择阶段终态。模型调用账本由宿主在 select 内记录服务回执、用量、花费；核心审计只记录请求 ID、路径、原因与计数。模型异常文本和凭据不进入审计。
- 无模型、空候选、调用失败、模型输出无有效 ID 时，按候选原有顺序选择，卡置空。`trace` 中返回  `selection_path` 和  `fallback_reason`。

## 响应

	{
	  schema_version: 1,
	  candidate_source_ids: [...],
	  appended_source_ids: [...],
	  selected_source_ids: [...],
	  appended_sources: [{source_id, turn, time, path?, start_line?, end_line?, utterances}],
	  selected_sources: [{source_id, turn, time, path?, start_line?, end_line?, utterances}],
	  card: {link: "", must: [], avoid: "", active: false,
	         sources: {link: [], must: [], avoid: []}},
	  rendered_card: "【作答核对】\n…",
	  trace: {selection_path, fallback_reason, stage, model_called, rejected_source_count, ...}
	}

`card.sources.must` 与 must 按下标对齐。每项列出通过原版规则的出处。跨块或跨轮联合核对时，列表可包含共同支持的来源。avoid 的出处表示被核对的已选原文范围。卡的出处限于本次实际返回的已选来源。卡为空时 `rendered_card` 为空字符串。

## 对接 POST /search

1. 开关关闭时直接运行宿主现有搜索路径。若实验另需只测选证，调用核心并传 `max_append=0`。只测增补时传 `max_model_tokens=0` 并由宿主现有选证器消费 `candidate_source_ids`。
2. 开关打开时在融合和权限筛选后、原有最终 limit 和组装前调用。设 B 为获准传给该臂的基础候选块数，A 为允许增加的块数。保留全部 B 且允许增长时用 `max_candidates=B+A`、`max_append=A`。若实验的候选硬顶为 C，希望预留 A 个位置，就由宿主传基础候选前 `max(0,C-A)` 块并设置 `max_candidates=C`、`max_append=A`。比较记录实际 B、A 和返回数。剩余容量为 0 时增补为 0。核心沿用原版 lean 单题最多 12 轮、聚合最多 22 轮，再按宿主块预算截断。已在基础候选中的轮不会被 R18 重新追加。
3. `max_selected` 由宿主依搜索 limit 和试验预算设置。用 `selected_sources` 的逐字原句及原 path/行区间构建 `answer`。正文成功容纳所有核对卡出处后，将 `rendered_card` 作为独立段落附在 `answer`。核对卡本身也计入读者 token 上限。出处正文经过删切时，宿主可省略整张卡。
4. `trace.selection_path="model"` 表示用了回调返回的有效候选 ID。证明真实模型还需用 `request_id` 和 `stage="r11-pin"` 对齐宿主账本、成功服务回执和用量。`model_called=true` 也可能是一次失败调用，注入的模拟回调也能产生 `selection_path="model"`。`fallback_reason` 响应值为 `empty_candidates`、`selection_disabled`、`model_budget_zero`、`model_unavailable`、`invalid_model_response`、`no_valid_model_ids` 或 `model_error`。成功选证时为 null。

Python 宿主可给整个请求设置总超时，并在回调中设置服务请求超时。核心保留宿主提供的原样说话人和时间。缺失或不一致时间的轮次仍参与词汇增补，跳过依赖时间窗或真实相邻轮的证据计算。

