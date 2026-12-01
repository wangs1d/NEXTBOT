# 工具面优化落地与前后对比（2026-12-01）

> 承接 `engineering/agent-tool-surface-review.md`（诊断）与 `engineering/agent-runtime-hardening.md`（上一轮契约）。
> 本轮动的是代码：4 项 P0 + 1 项性能项，全部有回归与实测数字。**未部署、未压测、未跑真实 LLM 评测。**

---

## 1. 一句话结果

| 维度 | 优化前 | 优化后 | 量级 |
| --- | --- | --- | --- |
| 会话可见面工具数 | 首轮 ≤20，轮内只增（硬顶 48） | 恒 ≤ 24（常驻 14 + 元工具 2 + 命中 8） | 48 个工具 schema ≈ **8205 → 3415 token**（同一批工具，−58%） |
| 工具 schema 体量（全量） | 触发语瀑布 + 原工具溯源 + 长参数说明 + 行为指令句 | 首句定位 + 参数名/类型（说明 ≤24 字，行为指令整条剔除，交由 Agent 自主判断） | 150 工具 **36,358 → 23,075 token（−36.5%）**；calendar 单工具 1,798 → 1,106 |
| 延迟目录召回 | 3 个工具零召回；@1 70.5% / @5 90.6% | 零召回 0；@1 73.9% / @5 95.7% | 257 条 query 评测，见 §5 |
| 图世界缓存 | 按签名无界增长（40 结构 = 40 份完整图） | LRU 上限 8 | 驻留记录 **1200 → 240**；堆 **36.5MB → 28.1MB**（−23%） |
| 每轮内容签名（1000 工具） | 29.5 ms/次，每轮 2 次 | 12.4 ms/次；同一数组身份 0 ms | 冷路径 **2.4×**，重复调用 **≈0**（实测 50 次 753 ms → 0.04 ms） |
| 懒加载复核查询 | 31.3 µs/次（2 条 SQL + 完整对象） | 13.3 µs/次（1 条 SQL + 6 字段） | **2.4×**；单次 load 的完整记录读取 3 次 → 1 次 |
| action 风险覆盖 | 手写表漏登记不报错（calendar 漏 2 个） | 契约测试反查 schema enum，漏登记即失败 | 从"静默漂移"变"红灯" |
| 失效粒度 | `invalidate(a)` 清空全表负缓存 | 只清该资源负缓存 | 发布期不再自废负缓存 |
| **发现→执行（P1-2）** | discover 命中即把工具塞进 `tools` 数组 | 数组整轮不变，执行走 `tool_invoke` 调度器 | 数组变体 **2 → 1**，`prefix-watchdog` 的 `tools-churn` 告警消失 |

---

## 2. 改动清单

| # | 文件 | 改了什么 | 对应问题 |
| --- | --- | --- | --- |
| P0-1 | `server/src/tools/tool-search/adaptive-catalog.ts` | `graphServiceCache` 改为有界 LRU（`AGENT_GRAPH_CACHE_MAX`，默认 8，命中续位），新增 `adaptiveGraphCacheStats()`（entries/max/built/evicted） | 图世界按目录签名无界增长 → RSS 单调上涨 |
| P0-2 | `server/src/external-model/openai-compatible-tool-loop.ts`<br>`server/src/external-model/visible-tool-stabilizer.ts` | 转正（discover→可见面）计入 cap：超限淘汰「最久转正 + 本轮未调用」的**非常驻**工具；常驻与桥永不淘汰；新增 `shrinkSessionToolFace()` 真正改写 lock 快照；新增增长/淘汰/拒绝三类计数与 `chooseFaceEviction()` 纯裁决 | cap 只管首轮，轮内一路涨到 48 |
| P0-3 | `server/src/services/tool-risk.ts`<br>`server/test/tool-action-risk-coverage.test.ts` | 补齐 `calendar.skip_occurrence` / `reschedule_occurrence`；未登记 action 一次性告警；导出 `listActionRiskOverrides()` 供契约测试用 schema enum 反查 | 手写 action 风险表漏登记静默回落默认值 |
| P0-4 | `server/src/tools/tool-search/lazy-loader/lazy-loader.ts`<br>`server/src/tools/tool-search/registry/store.ts` | 新增 `getRecordStamp()`（单表单行，不 join level-2）；`isCurrent` 无授权回调时走戳；`invalidate` 只清该资源负缓存；`cacheStats()` 增加 `store_reads` | 每次 load 2~3 次同步 SQLite 读；失效过度 |
| P2 | `server/src/tools/tool-search/catalog-version.ts` | 签名从「canonicalJson 深拷贝 + 全局排序 + sha256」改为**流式双通道哈希**（不建中间字符串、按和合并保持顺序无关）+ 数组身份 memo | 每轮 2 次全量签名，1000 工具时 MB 级分配 |
| 观测 | `scripts/bench-tool-surface.ts`（新） | 旧/新算法同机对比基准：签名、重复签名、可见面 token、懒加载查询、图缓存驻留 | 让"优化了多少"可复现 |
| 守卫 | `scripts/check-agent-runtime.mjs` | 回归入口追加 6 个新测试文件 | CI 覆盖 |
| **P1-2** | `server/src/tools/tool-search/bridge-tools.ts`<br>`server/src/tools/tool-search/core-tools.ts`<br>`server/src/external-model/openai-compatible-tool-loop.ts` | 新增恒定工具 `tool_invoke({name, arguments})` 作为延迟工具执行通道；`promoteDiscoveredTool` 默认关闭（`AGENT_TOOL_DISCOVER_PROMOTE=1` 回滚）；调度器改派走同一条执行管线（超时/幂等/风险/审计），目标名必须存在于延迟目录，资金类目标在前台车道要求确认 | 发现改了 `tools` 数组 → 前缀整段失效 + strict provider 的两难 |
| **瘦身** | `server/src/tools/tool-search/schema-slimmer.ts`（新）<br>`server/src/tools/tool-search/search-text-registry.ts`（新）<br>`server/src/external-model/composite-chat-tools.ts`<br>`server/src/tools/tool-search/catalog.ts`<br>`server/src/tools/tool-search/handlers.ts` | 统一出站瘦身（首句 + 一句硬约束 + 参数名/类型/枚举）；复合工具展示面只留 `action=一句话`；完整文本（原工具名/触发语/必填）注册到检索旁路，索引仍按原文；discover 载荷参数同步瘦身 | schema 里大半是触发语和参数手册，纯上下文税；但 description 又是召回语料，直接删会打穿召回 |
| **召回修复** | `server/src/tools/tool-search/intent-metadata.ts`<br>`scripts/eval-tool-recall.ts`（新） | `getToolIntentMetadata` 改 exact 规则优先（原先 prefix 在前，家族泛别名淹没具体别名）；补 `finance` / `shopping.order.search` / `shopping.order.place` 的中文意图元数据；新增全量召回评测脚本 | 3 个工具零召回、自然语言 @1 仅 44.8% |

**行为变化（需要知道的三条）**

1. 可见面在会话中后期可能比过去更小：过去靠"不淘汰"换前缀稳定，现在到 cap 会真的摘掉久未使用的转正工具。被摘掉的工具仍在延迟目录里，可再次 discover。
2. 常驻工具与桥工具（`tool_discover`/`obs_recall`）**永不淘汰**——淘汰它们等于让模型失去兜底能力。
3. 签名算法换实现，签名值本身变了（不再等于旧 sha256）。它只是进程内缓存键，不参与鉴权、不落盘，跨版本不兼容无影响。

---

## 3. 前后对比（实测）

环境：Windows x64 / Node v22.23.4 / 同机同进程内数据；命令见 §4。合成工具面的 description/parameters 按真实工具量级构造。

### 3.1 每轮内容签名（`computeToolsSignature`）

| 工具数 | 旧实现 | 新实现（冷） | 提升 | 说明 |
| --- | --- | --- | --- | --- |
| 176 | 7.39 ms/次 | 2.46 ms/次 | **3.0×** | 冷路径：每次新数组 |
| 500 | 14.83 ms/次 | 6.14 ms/次 | **2.4×** | |
| 1000 | 29.48 ms/次 | 12.36 ms/次 | **2.4×** | 旧实现已到"线性分配"瓶颈 |
| 同一数组重复 50 次 | 753 ms | 0.04 ms | **≈0** | 身份 memo：内置工具数组每轮复用 |

真实热路径收益比表格更大：`resolve-chat-tools` 的两次签名用的都是模块级缓存数组，命中 memo 后**每轮省掉 2 次全量签名**。

### 3.2 图世界缓存（40 个不同目录结构 × 30 工具）

| 指标 | 无界（旧行为） | 有界（现在，默认 8） |
| --- | --- | --- |
| 驻留图世界 | 40 | **8** |
| 驻留资源记录 | 1200 | **240** |
| GC 后堆 | 36.5 MB | **28.1 MB**（−23%） |
| 构建次数 | 40 | 40（LRU 8 下每结构仍各建一次） |
| 淘汰次数 | 0 | 32 |

注：这是"每个会话一个可见面"的最坏情形。收益随并发会话数线性放大；代价是结构再次命中时可能重建（重建 O(n) upsert，176 工具约毫秒级）。

### 3.3 懒加载复核查询（SQLite 50 条记录，5 万次）

| 路径 | 每次查询 | 说明 |
| --- | --- | --- |
| 旧：`getRecord` | 31.3 µs | 2 条 SQL（record + capability join）+ 完整对象构造 |
| 新：`getRecordStamp` | 13.3 µs | 1 条 SQL + 6 字段 |

单次 load 的完整记录读取：**3 次 → 1 次**（`loadValidated` 1 次 + 复核走戳）。热路径仍是同步 better-sqlite3，但单次成本降到原来的 42%。

### 3.4 可见面 token（同批 48 个工具）

| 口径 | token（估算） |
| --- | --- |
| cap=20 的可见面 | 3,415 |
| 增长到 48（旧行为上限） | 8,205 |
| 差额 | **+4,790 token/轮（+140%）** |

这就是 P0-2 要守的东西：不是"少几个工具"，而是每轮多付近 5k token 的 prefill。

### 3.5 发现→执行：数组是否变化（P1-2 前后）

同一段脚本（discover → 执行 → 收尾，3 波），分别跑两种模式：

| 指标 | promote（旧） | invoke（现行默认） |
| --- | --- | --- |
| `tools` 数组去重变体数 | **2**（第 2 波追加了目标工具） | **1**（整轮不变） |
| 波间数组是否变化 | 是 | 否 |
| `prefix-watchdog` 告警 | **⚠ tools-churn → 前缀从 tools 段分叉** | 无 |
| 可见面 token（首波 → 末波） | 42 → 98（+133%） | 42 → 42（0） |
| 目标工具执行结果 | 一致 | 一致（同一管线） |
| trace acquisition | `viaRequestCard:true / deferred` | `deferred`（不再误记幻觉） |

注：上面 token 是合成小工具（每个 ~20 token），绝对值无意义，看的是**增长斜率**——真实工具面下这条曲线就是 3415 → 8205 那条。

---

## 4. 可见面该给到多少（结论：24）

**24 = 常驻 14 + 元工具 2（discover/invoke）+ 命中余量 8。**

| 组成 | 个数 | token（瘦身后） | 说明 |
| --- | --- | --- | --- |
| 常驻（`RESIDENT_TOOLS` chat 车道） | 14 | ≈4,600 | 瘦身前 5,637+；calendar 1,798→1,148 |
| 元工具 | 2 | **248** | discover 231→…+invoke 149→… |
| 命中余量 | 8 | ≈3,200 | 瘦身后平均 ~400/个 |
| 合计 | 24 | **≈8,000** | 与旧口径 20 个未瘦身工具（≈9,500）大致持平，但多带 8 个候选 |

口径说明（2026-12-01 定档）：离线评测显示延迟目录的自然语言召回是短板（aliases@1 只有 45%），
多带 4 个命中工具的代价（~1.6k token / 0.6s）小于多一次 discover 往返（1.5~4s）。
24 是"召回优先"取向下的位置，不是理论最优；`AGENT_TOOL_VISIBLE_CAP` 可覆盖，
`AGENT_TOOL_VISIBLE_TOKEN_BUDGET`（默认 4,000）按 token 兜住"胖工具挤出瘦工具"。

---

## 5. Schema 瘦身与延迟目录召回（2026-12-01 追加；12-02 收紧）

### 5.1 瘦身规则（`server/src/tools/tool-search/schema-slimmer.ts`）

| 保留（缺了模型就错） | 砍掉（纯上下文税 / 行为指挥） |
| --- | --- |
| name / type / required / enum / items / 数值边界 | 触发语瀑布（"触发语：a、b、c…"） |
| 一句定位描述（≤100 字） | "原工具 xxx" 溯源 |
| 复合工具的 `action=一句话` 清单 | **行为指令句（必须/禁止/不要/否则/先问/停止本轮…）——一律不进展示面，交由 Agent 自主判断** |
| 参数名 + 类型 + enum + 极短说明（≤24 字） | 命中行为指令的参数说明整条剔除（"必填/单位/格式"是结构信息，保留） |
| — | 多段口径解释、参数级长说明、`additionalProperties` / `$schema` / `title` / `examples` / `default` |

**关键设计：展示与检索分离。** description 一直是 BM25/embedding 的语料，直接瘦身必然打穿召回。
所以新增 `search-text-registry`（WeakMap 旁路）：复合工具在构建时把「完整分支文本（含原工具名、
触发语、必填）」注册进旁路，`buildDeferredCatalog` 建索引时读旁路；展示面照瘦不误。
用 WeakMap 而不是给 tool 加字段——多一个字段就多一份 wire payload。

### 5.2 瘦身结果（150 工具，实测估算；12-02 剔除行为指令后）

| 指标 | 瘦身前 | 瘦身后 | 变化 |
| --- | --- | --- | --- |
| 全量 schema token | 36,358 | 23,075 | **−36.5%** |
| 平均每工具 | 242 | 154 | −36% |
| calendar | 1,798 | 1,106 | −38% |
| finance | 1,617 | 1,178 | −27% |
| phone | 943 | 750 | −20% |
| web_search | 399 | 258 | −35%（强制调用规则整段消失） |
| 元工具（discover+invoke） | 380 | 248 | −35% |

### 5.3 延迟目录召回评测（`scripts/eval-tool-recall.ts`）

方法：150 个工具按「常驻 vs 延迟」切分，对 140 个延迟工具各用 3 条自己的别名 + 2 条例句造 query，
走真实 `tool_discover` 链路，统计自召回 rank。这是**检索面上界**（query 来自工具自己的元数据），
不是真实用户分布。

| 指标 | 修前 | 修后 |
| --- | --- | --- |
| 零召回工具 | **3**（finance、shopping.order.search、shopping.order.place） | **0** |
| recall@1 | 70.5% | 73.9% |
| recall@3 | 83.5% | 88.3% |
| recall@5 | 90.6% | **95.7%** |
| 按 query 来源：别名 @1 | 44.8% | — |
| 按 query 来源：名称兜底 @1 | 98.2% | — |

两个根因与修法：

1. **`finance` / 订单类工具没有中文意图元数据**（只有英文别名或完全没有）→ 补 3 条 exact 规则
   （`shopping.order.search` / `shopping.order.place` / `finance`），中文别名在前。
2. **exact 规则被 prefix 规则淹没**：`getToolIntentMetadata` 原先把 prefix 别名排在 exact 之前，
   所有 `shopping.*` 兄弟工具先吃到家族级泛别名（"购物/比价/查订单"），无法区分。
   改为 **exact 优先**——越具体的证据越先被消费。

---

## 6. 复现

```sh
# 前后对比基准（有界图缓存 / 签名 / 懒加载 / 可见面 token）
node --import tsx --expose-gc scripts/bench-tool-surface.ts

# 延迟目录召回评测 + schema 瘦身 token 对比
node --import tsx scripts/eval-tool-recall.ts

# 模拟旧的无界图缓存（对照）
AGENT_GRAPH_CACHE_MAX=10000 node --import tsx --expose-gc scripts/bench-tool-surface.ts

# P1-2 前后对比（tools 数组是否在波间变化）
node --import tsx scripts/bench-tool-invoke.ts

# 类型 + 回归
node scripts/check-agent-runtime.mjs
```

本轮实跑：

- 回归（23 个 runtime 文件）：**131 tests / 131 pass / 0 fail**（含新增 7 个测试文件）。
- `tsc --noEmit -p server/tsconfig.json`：**本轮文件无错误**；全量检查当前停在另一路会话正在改的
  `agent-capabilities` / `browser-worker` / `shared-browser`（`WorkerStep` 等未定义），与本轮无关。
- 新增用例覆盖：可见面裁决与端到端不变量、action 风险覆盖反查、懒加载存储 IO 与负缓存粒度、
  签名契约、图缓存边界、`tool_invoke` 调度（数组不变 / 非法目标 / 资金确认 / 字符串参数自愈）、
  schema 瘦身契约（首句+硬约束 / 形状不丢 / 描述不进语料 / 检索旁路仍在 / 别名可召回）。

---

## 7. 边界与没做的事

1. **不是线上结论。** 没有真实流量、真实 LLM 波次、真实 Redis/MCP 故障演练；§3 是同一台机器的确定性对比。
1.5 **行为指令已全部撤出展示面（2026-12-02 拍板），交由 Agent 自主判断。** 已知会让出的行为：calendar 的
    "alarmIntent 漏传只弹窗不响铃 / 用户没说时间先追问"、web_search 的"时效话题强制先检索"。若这些行为回归
   （闹钟不响、时效凭训练数据作答），第一嫌疑就是这里；找回方式 = 检索旁路原文（`getRegisteredToolSearchText`），
   或把该约束上移到系统 prompt（一处管全部工具），不要回填到 schema。
2. **cap 24 是取向选择，不是实测最优。** 淘汰/转正都做了计数（`visibleFaceGrowthStats()`），但还没有用 `usage.cached_tokens` 对比 19 / 24 / 28 三档的净收益。
3. **P1-2 的效果取决于模型是否愿意用 tool_invoke。** 数组稳定性是确定性收益（可测），但"模型会不会在拿到 schema 后正确改调 `tool_invoke`"只能靠真实模型评测。已做的减压：discover 结果里直接写明调用方式、参数支持字符串自愈、非法目标回填候选。
4. **图世界仍是"每结构一份"。** LRU 只解决内存上界，没解决"同一批工具因可见面不同而重复建图"的根因（彻底做法是把图键改成全量工具集，属 P1）。
5. **lazy-loader 仍不在真实 turn 的 schema 路径上。** 本轮只把它自己的热路径修快，接回主链属于"目录双轨收敛"（P1-1）。
6. **瘦身的天花板在复合工具的参数平铺。** calendar 60+ 个参数全 action 共用，即使说明压到 24 字仍占 1,148 token。真正的解法是 per-action 参数裁剪（P1-3），本轮没动。
7. **召回评测是上界估计**：query 来自工具自己的别名/例句，天然偏袒词面命中；真实用户措辞的低召回（别名 @1 仅 44.8%）只能靠线上样本继续修。
8. **tsc 被并行改动阻塞**：本次运行时，`agent-capabilities` / `browser-worker` / `shared-browser` 三处正在被另一路会话改造（`WorkerStep`、`SharedBrowserRiskAssessment` 未定义），全量 `tsc` 会先停在那里——与本轮文件无关，本轮的 23 个 runtime 文件 131 用例全过。
9. **未动**：复合工具 per-action 契约（P1-3）、意图元数据自动生成（P1-4）、finance/payment 按只读/资金拆面（P1-5）、目录双轨收敛（P1-1）。
10. **回滚开关**：
   - `AGENT_TOOL_DISCOVER_PROMOTE=1` — 恢复"发现即转正"（数组会变，P1-2 失效）
   - `AGENT_TOOL_VISIBLE_CAP` — 覆盖 cap（默认 24）
   - `AGENT_TOOL_VISIBLE_TOKEN_BUDGET` — 额外命中 token 预算（默认 4,000；0 = 关闭）
   - `AGENT_GRAPH_CACHE_MAX` — 图世界上限（默认 8）
   - `AGENT_TOOL_FACE=union` — 整体回滚到旧并集语义

---

## 8. 建议的下一步（按性价比）

1. **复合工具按 action 裁参（P1-3）**：calendar 60+ 参数、finance 23 个 action 共用一套 properties，这是瘦身后剩下的最大一块（单个 1,148 token）。做法与 P1-2 同源：参数按 action 分组，discover 时只下发目标 action 的那一小组。
2. **用真实会话标定 cap**：采样 `usage.cached_tokens` + 首字延迟，对比 19 / 24 / 28 三档，再决定是否微调。
3. **继续修召回**：别名 @1 只有 44.8%，说明"用户怎么说"和"元数据怎么写"仍有 gap；用线上 miss 样本（`tool-recall-miss-samples.ndjson`）回流别名，比继续调算法更划算。
4. **P1-1 目录双轨收敛**：让域预载与 discover 共用一套打分（现在两套排序口径互不生效）。

---

## 9. 行为约束的根源修复（2026-12-02：calendar 交付信号 + 路线 B 前置检索）

Schema 瘦身把行为指令撤出展示面后，三个依赖约束兜底的行为做了**根修**——共同口径：
**服务端只做确定性检测与检索，把事实放进模型视野，决策权全部留给 Agent，零 prompt 指令。**

### 9.1 alarmIntent 漏传（只弹窗不响铃）——根源是静默降级

`createLinkedAlarmIfRequested` 返回 null 后回执与纯提醒无异，模型无从纠正。
修复（`tools/schedule-create-signal.ts`）：创建回执带 `deliverySignal = { alarmWordsFound, realAlarmCreated }`
——原句提到响铃但没建真闹钟时，模型当轮即可补一次 `create({alarmIntent:true})`。
词表只报告不决策（2026-11-23 废正则废的是"正则决定"，现在是"正则只报告"）。

### 9.2 猜时间落库——结构化路径的 runAt 无法溯源

text 路径早有 `parseForCreate` 兜底；真漏洞在结构化路径：runAt 由模型直给，服务端无法区分
"用户真说了时间"和"模型猜的"。修复：用户原句（`ToolContext.userText`）无任何时间词时，
回执带 `timeNotInUserText: true`。误报代价 = 多问一句；漏报代价 = 错误时刻落库。不对称，宁标。

### 9.3 时效幻觉——检索能力没被训练进模型 + 前置检索管道曾被退役

主流调研结论：ChatGPT/Claude API 是模型自决，但检索行为是 **RL 训练内化**的（第三方模型没有）；
ChatGPT 产品层靠"阶段一内部分类器"判定 → 命中即自动检索注入；跨模型实测触发率 14%~82%
（模型本身是最大变量）；Perplexity/Kimi 每轮必搜。关键事实：**通常不搜的提示得分反而更高**——
一刀切默认搜索伤质量。

仓库历史：2026-09-13 做过扣子式前置检索（`runFreshEvidenceSearch`），2026-10-21 退役。
退役三理由已逐一解除：投机证据质量差（→ 只在分类器命中轮触发 + 双查询）、时间快照事故
（→ 时间问句走本地时钟，绝不入搜索）、教模型偷懒（→ 只对时效轮注入）。

实现（`agent/freshness-signal.ts` + `agent-core.ts`）：
- 分类器：7 类话题词表（新闻/赛事/行情/影视/版本/价格/近况），裸时间词不触发；
- 触发判定 `shouldPreSearch`：命中 ∧ 未禁网 ∧ 非时间问句 ∧ 非 `AGENT_PRESEARCH=off`；
- 复用 `runFreshEvidenceSearch`：双查询（原词+最新）并行、9s 超时（`AGENT_PRESEARCH_TIMEOUT_MS` 可配）、
  去重、【实时检索结果】注入（含 0 结果诚实声明）；
- 查询改写轻量版 `buildPresearchQuery`：剥对话引导前缀（"帮我/我想知道…"）、截 60 字；
  语义级改写（拆多查询）是后续深化项。

触发判定/分类器测试见 `server/test/freshness-signal.test.ts`（8 例）、
`server/test/calendar-create-signal.test.ts`（6 例）。

**已知代价**：命中轮首字延迟最多 +9s（有超时，失败静默回退模型自决）；真机感觉明显时压
`AGENT_PRESEARCH_TIMEOUT_MS`。**风险备忘**：行为指令已全部撤出展示面——若闹钟漏传/时效
幻觉回归，第一嫌疑是数据源（词表覆盖/检索质量），找回原文用 `getRegisteredToolSearchText`。

---

## 10. P1-3 落地：按 action 裁参（2026-12-02，协议不变）

### 10.1 方案

复合工具的 `spec.properties` 是全 action 共享的，长尾可选参数的描述是最后的 token 大头。
本轮裁参**不换协议**（不上 oneOf，弱模型兼容性风险大），两条腿：

1. **calendar（手工裁，builtin）**：11 个长尾参数退出展示面
   （shortTitle / category / timezone / remindBeforeMinutes / httpAction / actionUrl /
   agentTask / prompt / dailyWindow / excludeTaskId / limit）；
   `additionalProperties` false→true 保证被裁字段仍可透传；batch_create 的 items
   内层描述清空（保留 required + 类型 + 枚举）。
2. **复合工具通用规则（自动）**：required 联集（所有 action.required 的并集）里的参数
   保留描述；其余可选参数出站去描述（保留 name/type/enum/items）。
   经新 `schema-display-registry.ts`（WeakMap）注册展示参数表，出站瘦身优先取用——
   **原始 schema 一字不动**，检索语料与既有测试按原文工作。

### 10.2 结果（出站 token 实测）

| 工具 | 前 | 后 | 变化 |
| --- | --- | --- | --- |
| calendar | 1,284 | **675** | −47% |
| finance | 1,627 | **803** | −51% |
| phone | 953 | 580 | −39% |
| web_search | 409 | 212 | −48% |
| ride_hailing | 354 | 208 | −41% |
| payment | 632 | 432 | −32% |

### 10.3 被裁参数的兜底链（为什么不破坏行为）

- **服务端默认值齐全**：shortTitle 服务端生成、timezone 默认 Asia/Shanghai、
  remindBeforeMinutes 自动分级、find_free_slots 窗口默认 09:00–21:00——模型不填，
  服务端按默认走，行为与从前一致。
- **缺字段自愈**：kind=action/agent_task 缺 httpAction.url/prompt 时，创建回执
  报错指路（"需要 httpAction.url"/"需要 prompt"），模型凭 additionalProperties
  补一次参数即可—— rare flow 多付一轮，高频 flow 每轮省 token，划算。
- **alarmIntent 保留**在展示面（闹钟交付的结构性开关），配合 §9.1 的 deliverySignal
  事实回执形成完整闭环。

**验证**：151/151 用例、tsc 0 错误；calendar/finance 的 action 路由、转发、幂等测试全过
（composite-action-dispatch/routing/downstream 46 action 逐一断言）。
