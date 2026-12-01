# Agent Runtime 工具面架构复盘：调用链 / 可见面 / 延迟目录 / 按需加载 / 复合工具

> 承接 `engineering/agent-runtime-hardening.md`（同轮落地的契约与回归）与 `engineering/optimization-report.md`（并发、存储、启动）。本篇只做**架构层诊断**：现在这条链在"还能再装 5~10 倍工具"的前提下，哪里最先坏、为什么、按什么顺序修。
>
> 口径：基于仓库当前代码静态阅读与计数（2026-12-01 工作区），**不是**线上压测结论。凡标"实测"的均为代码内既有注释记录的校准值，非本轮复测。

---

## 0. 结论先行

1. **这套设计不是"一套目录 + 一个可见面"，而是两套目录并行、六个地方各自描述同一批工具。** 域预载/晋升走 `catalog.ts`（BM25 + 意图先验），`tool_discover` 走 `adaptive-catalog.ts`（L1/L2/L3 + hybrid + 图扩展 + 重排 + top-p），两套排序口径不同、索引缓存不同、调参互不生效。工具数一多，**召回抖动会先于性能成为主要问题**。
2. **可见面的真实问题不是"太大"，而是"首轮限流、轮内只增"。** `applyVisibleToolBudget` 的 cap（默认 20）只在 `resolve-chat-tools.ts:326` 解析期生效；进入工具循环后，`promoteDiscoveredTool` 只受 `SESSION_TOOLS_UNION_MAX=48` 硬顶约束，且注释明确"容量满时只停止转正，不淘汰任何既有工具（避免破坏前缀缓存）"（`openai-compatible-tool-loop.ts:1848-1854`）。**结果是首轮 20 → 会话内单调涨到 48**，token 成本与首字延迟随之线性上涨，而"保留旧工具"vs"前缀失效"这个权衡从未被测过。每发现一次还多花一波（见 2.2）。
3. **`ResourceLazyLoader` 目前不在真实 turn 的 schema 来源路径上。** `adaptive-catalog.ts:460` 用 `resourceRecordFromEntry` 从 `ChatCompletionTool` 现场合成 L1/L2，而 lazy-loader 读的是 SQLite 的 L1/L2/L3 三表（`registry/store.ts:595`，同步 better-sqlite3）。两个"L3 世界"并存，谁也不是权威。
4. **复合工具（13 个 / 95 个 action）现在做的是"命名空间 + 路由"，不是复合。** `additionalProperties: true` + 单一 `action` enum（`composite-chat-tools.ts:70-100`），per-action 必填只写在描述文本里；`collectToolProperties` 首见优先会把跨 action 同名参数静默合并。没有跨 action 的编排、断点、补偿。
5. **扩展到 500~1000 工具时，最先炸的不是 LLM，是这四处 O(n) 热路径**：每轮全量内容签名、每次 discover 全量候选过滤、图服务按签名全量重建（且 `graphServiceCache` 无淘汰）、同步 SQLite 读。

---

## 1. 现状实测（代码计数）

| 项 | 数值 | 来源 |
| --- | --- | --- |
| 复合工具（中央 action 入口） | **13** | `external-model/composite-chat-tools.ts:121` `COMPOSITE_SPECS` |
| 复合 action 分支 | **95** | 同上，`risk:` 出现 95 次 |
| 复合规格源码块体量 | ≈**32,000 字符**（绝大多数是写给模型的描述与关键词） | 同上 `COMPOSITE_SPECS`..`normalizeCompositeAction` 区间 |
| 其中 action 最多 | finance 23 / phone 17 / payment 12 / web_search 10 | 同上 |
| `registry.register(...)` 注册点 | **176** | 全仓 grep |
| 常驻工具声明（SOT） | **20** 条，其中 chat 车道 **14** 条 | `tools/exposure/residency.ts` |
| 可见面数量上限 | **core(14) + 6 = 20** | `visible-tool-stabilizer.ts:37-49`（注释仍写"17 个"，已 stale） |
| 工具检索链路 | 意图路由 → 分层路由 → hybrid → adaptive top-p → 图扩展 → 重排（6 段） | `tools/tool-search/handlers.ts:ADAPTIVE_AGENT_SEARCH_PATH` |
| 单文件体量 | 工具循环 **3,808 行 / 201KB**；复合规格 1,254 行；自适应目录 1,254 行 | `openai-compatible-tool-loop.ts` 等 |

**同一批工具被 6 处分别描述**（这是"承载更多工具"最根本的结构债）：

| # | 位置 | 描述什么 | 与其他处的一致性保障 |
| --- | --- | --- | --- |
| 1 | `registry.register` | 执行体 | 无 |
| 2 | `COMPOSITE_SPECS` | 暴露名 / action / required / risk / 关键词 | 部分，运行时校验 |
| 3 | `tools/tool-search/intent-metadata.ts`（663 行） | 召回先验、别名、例句 | 无（新工具忘了写 → 只能靠描述词面召回） |
| 4 | `tools/tool-search/tool-category.ts`（366 行） | 能力域归属 | 无 |
| 5 | `tools/exposure/residency.ts` | 是否常驻 | 有守卫测试（`exposure-guard.test.ts`） |
| 6 | `services/tool-risk.ts:55` `COMPOSITE_ACTION_RISK` | action 级风险 | 与 #2 的 `risk` 字段**重复且可冲突** |

第 6 项的实际风险不是"两表打架"，而是**覆盖缺口**：`classifyToolRisk` 的优先级是
"manifest（`COMPOSITE_SPECS.risk`）→ 手写 action 表 → 按名正则 → 默认 write"，优先级本身是
定义清楚的；问题是 `calendar` / `geofence` / `place` 这三个"形状是复合、但没进 manifest"的工具，
只能靠手写表，**漏登记不报错、只静默回落默认值**。代码里已经能看到这个漂移：calendar 的
schema 有 8 个 action，手写表只登记了 6 个（`skip_occurrence` / `reschedule_occurrence` 漏了）。

---

## 2. 调用链逐段：真实成本与断点

### 2.1 一轮对话的工具面解析（`resolve-chat-tools.ts`）

```
userText → 曝光档位(contextual/full/scoped/delegate)
        → 常驻(14) ∪ 域预载(≤12, BM25+域投票) ∪ 高频晋升(≤6) ∪ 桥工具
        → applyVisibleToolBudget(cap=20)          ← 只在解析期生效
        → stabilizeToolOrderForSession(lock)      ← 冻结后只增不减，cap 不再约束
```

问题：

- **P0 · cap 与 lock 只在首轮一致。** budget 在解析期裁到 20，随后 lock 快照把"历史见过"的工具全部留在面上（`SESSION_TOOLS_UNION_MAX=48`）。首轮 20 → 每发现一次 +k → 会话中后期实际可见面可达 48，`AGENT_TOOL_VISIBLE_CAP` 对轮内增长完全无效。**这不是漏改：代码是有意选择"不淘汰以保前缀缓存"，但从未量化过这笔交易**（48 个工具 schema ≈ 20~30k token/轮，代价并不小）。
- **P1 · 缓存键脆弱。** `resolvedToolsCacheKey` 把 userText 前 96 字符纳入键（`resolve-chat-tools.ts:47-56`），会话内几乎每轮都是新键，`MAX_RESOLVED_TOOLS_CACHE=32` 基本无命中；真正的复用靠下游 `_fullCatalogCache`（全局单份、TTL 5 分钟，`index.ts:60-61`）——**多 actor 共享同一份目录缓存，靠签名比对保证正确性，但签名成本见 2.3**。
- **P2 · 车道名单已是派生，注释仍是双轨。** `lane-tool-sets.ts:48/57` 已改为 `residentNamesForLane()`，但 40~56 行注释、`visible-tool-stabilizer.ts:26-32` 的"当前就有 17 个"仍在描述旧结构，容易误导下一个人再往这里加名单。

### 2.2 发现 → 执行（两波代价）

`tool_discover` 是唯一桥（`bridge-tools.ts`），命中后：

1. schema 以工具结果回流给模型（`compacted`，受 `budgetForTool` 截断）；
2. `promoteDiscoveredTool()` 把工具塞进本轮可见面（定义在 `openai-compatible-tool-loop.ts:1826`，调用点 2965/2971/2982）；
3. 下一波模型才能真正 `tool_calls`。

**代价是双份的**：多一次模型往返（弱模型 1.5~4s 量级），加上工具数组变化导致的 **prefix cache 失效**（tools 在请求最前部，多数 provider 的前缀缓存含 tools）。现有缓解是"排序稳定 + 追加在尾部"，但**数组一变，前缀就不是前缀**。

这条链在"工具不多、模型很强"时是对的；工具过千后，"每次都靠 discover 摸索"会成为首字延迟的主项。

### 2.3 每轮都在做的 O(n) 全量计算

| 热点 | 位置 | 现状量级 | 1000 工具时 |
| --- | --- | --- | --- |
| 全量内容签名（canonical JSON + sort + sha256） | `catalog-version.ts:computeToolsSignature`，被 `index.ts:275` 与 `resolve-chat-tools.ts:35-36` 各调一次 | 176 工具 × (schema+intent) 序列化，**每轮 2 次** | ~1~2MB 序列化 + 排序，单轮数十 ms，纯 CPU 阻塞 |
| discover 候选过滤 | `adaptive-catalog.ts:allFilteredRecords(index, tenantId)` | 全量遍历 | 每次 discover O(n)，无分区/预算 |
| 图扩展触发 | `adaptive-catalog.ts`：`intent.confidence < 0.85` 即扩展（**大多数真实 query 都低于 0.85**） | 每次 discover 至少一次图查询 + 二次 hybrid 检索 | 串行等待放大，p95 不可控 |
| 图服务重建 | `adaptive-catalog.ts:514-531` | 每个新目录签名 → `memoryOnly` store 全量 `upsertRecord` + 灌边；每条依赖边做一次可达性 DFS（`seedGraphEdges`） | **O(n) 写 + O(deps×n) 环检测**，且 `graphServiceCache` **无淘汰**（只增不减）→ 内存随签名数线性膨胀 |

`graphServiceCache` 无上限是最容易被忽略的一条：它不报错、不 OOM、只是 RSS 缓慢上涨，直到容器被杀。

### 2.4 按需加载（`lazy-loader.ts`）

设计本身是对的（上下文/版本隔离、single-flight、负缓存、TTL 抖动、依赖替换），但**接入位置不对**：

- 真实 turn 的 L3 schema 来自 `ChatCompletionTool`（内存对象），不来自 `ResourceLazyLoader.load()`；lazy-loader 主要被能力注册/资源 HTTP 面使用。
- `loadValidated` 每次至少 **2 次同步 SQLite 读**（`store.getRecord` + `isCurrent` 内再一次 `getRecord`），`better-sqlite3` 是同步 API → **直接在事件循环上阻塞**。单次 0.1~0.5ms 无所谓，并发 100 就是 50ms 卡顿。
- `invalidate(resourceId)` 会 `this.negative.clear()`（`lazy-loader.ts:146`）——**一个资源的失效清掉全表负缓存**，热点工具频繁发布时会让"不存在"的探测重新打到存储。
- 缓存键含 `epoch`（每次 `load` 开头若 `generations` 缺省就 `randomUUID()`），**首访永远 miss**，且同一资源在不同请求间几乎不共享内存命中。

---

## 3. 复合工具：现在的样子，和它真正的问题

### 3.1 现在的契约

```ts
// buildSchema(): composite-chat-tools.ts:70-100
parameters: {
  type: "object",
  properties: {
    action: { type: "string", enum: [...95 个分支] },
    ...spec.properties,          // 跨 action 平铺
  },
  required: ["action"],
  additionalProperties: true,     // ← per-action 必填没有 schema 约束
}
```

问题：

- **P0 · 没有 per-action 参数契约。** 必填只以中文写在 description（`buildSchema` 的"必填 xxx"）。模型填错的兜底是运行时 `validateCapabilityInput`（自研 JSON Schema 子集），错误发生在**执行前一刻**，不是调用前。严格模式（`strict: true`）无法启用。
- **P1 · 参数平铺会静默吞冲突。** `collectToolProperties`（`composite-chat-tools.ts:99`）"首见优先"，两个 action 都有 `query` 但语义不同时，后者的说明直接丢失。
- **P1 · 描述膨胀进了固定成本。** 32k 字符规格里大部分是 `action 选择` 文本 + 触发词 + "原工具 X"。而这些工具多数**常驻**（web_search / phone / agent / calendar…）→ 是**每轮都付的 token**；同时它们又是 BM25 语料（代码注释明确写"少一个原名就等于少一个入口"）——**描述既当提示词又当索引文本**，两个目标互相拉扯，注定一方吃亏。
- **P2 · 没有复合语义。** handler 只是 `registry.execute(effectiveTool)` 的同步代理（`composite-chat-tools.ts:1231-1250`）。缺跨 action 的编排：payment 的 `quote → 审批 → 确认 → 回执` 仍是模型自己串，失败回滚、断点续跑、补偿都没有。

### 3.2 什么时候该复合，什么时候不该（建议判据）

现在 13 个复合工具基本按"域"划分（finance 23 个 action 尤甚）。更稳的判据是**三步之内可完成、且中间状态不需要模型决策**：

| 应该复合 | 不该复合 |
| --- | --- |
| 同一实体上的 CRUD/状态机（`calendar.create/list/delete`） | 需要多轮外部交互（浏览器登录、扫码支付） |
| 参数形状一致、只是目标资源不同（`device.*`） | 每个 action 有独立审批/风控语义（`payment.*` 混着"查账单"和"付款"） |
| 高频共现、模型经常串着调（quote→book） | action 之间可任意顺序组合（那是编排，不该塞进 enum） |

按这条判据，**finance 23 个 action 和 payment 12 个 action 是超载的**：一个 enum 里同时装"只读行情"和"资金动作"，风险分级只能靠 `tool-risk.ts` 的旁表打补丁，这正是 §1 第 6 项冲突的来源。

---

## 4. 承载 500 / 1000 工具：容量模型

假设线性增长到 1000 工具（schema 平均 800~1200 token）：

| 维度 | 176 工具（现状） | 500 | 1000 | 先炸点 |
| --- | --- | --- | --- | --- |
| 常驻面 token | 20 × ~600 ≈ 12k | 若仍 20 → 不变 | 不变 | 只要**坚持不扩常驻**就不炸；风险在"临时加一个"的惯性 |
| 全量内容签名 | 每轮 ~2 次 × 176 | 2.8× | 5.7× | **CPU 阻塞**，与并发叠加 |
| discover 全量过滤 / BM25 重建 | O(n) 毫秒级 | 数十 ms | 上百 ms | **首字延迟加 discover p95** |
| 图服务重建 | 每签名 O(n) upsert + 每条依赖一次 DFS | 6× | 12× | **冷启动/发布后首轮**；并发发布时内存翻倍 |
| `graphServiceCache` | 无淘汰 | 无淘汰 | 无淘汰 | **OOM（缓慢）** |
| 单 action enum | 最大 23 | 会继续长（finance 已 23） | 不适用 | **模型选错 action 的比例**，随 enum 长度上升 |
| 意图元数据（663 行手写） | 176 工具 | 需 3× 手写 | 6× | **人力线性成本**，是真正的天花板 |

结论：**token 不是瓶颈，人的维护成本和 O(n) 热路径才是。** 1000 工具的真正门槛是"意图元数据还靠手写"。

---

## 5. 目标架构：三面分离 + 单一 manifest

```
              ┌──────────── 能力 manifest（单一事实源，构建期生成索引）────────────┐
              │ name / actions[] / required / risk / approval / idempotency /      │
              │ domain / aliases / examples / exposureTier / deps                  │
              └───────────────┬──────────────────────┬──────────────────────────┘
                              │                      │
        ┌─────────────────────▼────┐    ┌────────────▼─────────────────┐
        │ 常驻面（≤20，人工批准）    │    │ 目录面（分区索引，按需引用）   │
        │ 只放"看不到就嘴硬"的工具   │    │ discover 返回 ref + 一句摘要  │
        └─────────────────────┬────┘    └────────────┬─────────────────┘
                              │                      │ schema 以 tool 消息注入，
                              │                      │ 不进 tools 数组（保 prefix）
                    ┌─────────▼──────────────────────▼─────────┐
                    │ 执行面：risk/approval/idempotency 由 manifest 派生 │
                    └──────────────────────────────────────────┘
```

四条关键改动：

1. **manifest 单一事实源，构建期生成**：`intent-metadata` / `tool-category` / `residency` / `COMPOSITE_ACTION_RISK` 全部改为**从 manifest 派生**（或反向：现有手写表迁进 manifest）。验收：删除任一手写表，回归全绿。
2. **发现返回"引用"而非"schema 全量"**：discover 只回 `{name, 一句话, 必填字段名}`，schema 以 `role:"tool"` 消息或系统补充块注入，**tools 数组不动** → prefix 稳定、可缓存、少一波。已加载集合按会话计，不放进程全局。
3. **分区 + 预算**：目录按 domain 分片（`shard`），discover 只在意图命中的 1~3 个分片内检索，每分片 top-k 预算。消除 `allFilteredRecords` 全量 O(n)。
4. **索引离线化 + epoch 失效**：构建期产出倒排/向量文件，运行时只做"epoch 变化 → 重载"，把每轮 `computeToolsSignature` 从热路径拿掉（保留为发布期/自检工具）。

---

## 6. 路线图（P0 → 验收）

### P0（先止血，1~2 天，可独立上线）

| # | 动作 | 验收 |
| --- | --- | --- |
| P0-1 | `graphServiceCache` 加 LRU（上限 8）+ 签名级引用计数；目录签名变化时**复用**同构图的边，不全量重建 | 连续 50 次签名变化后 RSS 稳定；`/system/performance` 可见缓存条目 ≤8 |
| P0-2 | 让 cap 对轮内增长也生效：转正计入 cap，超限时按"本轮未调用 + 最久未用"淘汰，并把每次转正记一条 `face_growth` 埋点（先量化 cap 20 vs 48 的 token 与首字延迟差） | 会话内可见面 ≤ cap；埋点可出"保留旧工具换来的 prefix 命中"与"多付的 token"两条曲线 |
| P0-3 | 合并 action 风险来源：`COMPOSITE_SPECS.risk` 为唯一来源，`COMPOSITE_ACTION_RISK` 改为派生 + 冲突时启动期报错 | 启动时若两表不一致 → 抛错；`tool-risk` 单测全绿 |
| P0-4 | lazy-loader 热路径去同步 IO：`getRecord` 结果在 `load()` 内复用一次（不再 `isCurrent` 二次查）；`invalidate` 只清该资源负缓存 | 单次 load 的 `getRecord` 调用数 = 1（埋点断言） |

### P1（结构性，1~2 周）

| # | 动作 | 验收 |
| --- | --- | --- |
| P1-1 | 目录双轨收敛：`catalog.ts` 与 `adaptive-catalog.ts` 只保留**一条打分链**（建议：域预载/晋升/discover 共用 hybrid+priors），另一条降级为离线评测基线 | 同一 query 在三条路径（预载、discover、晋升）返回的 top-1 一致率 ≥95%（golden set） |
| P1-2 | discover 返回引用 + schema 走消息注入；已加载集合按会话 | ✅ **已落地（2026-12-01）**：改为"数组不变 + `tool_invoke` 调度器"，详见 `agent-tool-surface-optimization.md` §3.5；剩余"schema 走 tool 消息"未做 |
| P1-3 | 复合工具 per-action 契约：`parameters.oneOf` 或 `action` + 子对象（`{action:"pay", pay:{...}}`），启用 `strict` | 少参/错参在**调用前**被 provider 拒绝；`validateCapabilityInput` 仅作兜底 |
| P1-4 | 意图元数据自动生成：从 manifest 的 `aliases/examples` 生成，手写只留覆盖项 | 新增工具 0 手写即可被召回（golden set 召回率不降） |
| P1-5 | 风险面收敛：finance / payment 按"只读 / 资金"拆成两个暴露面（同一域两个工具），action enum 各 ≤10 | 资金类 action 不再与查询类共享 enum；误触发资金动作的评测集全过 |

### P2（规模化，按需）

- 目录分区 + 每片预算 + shadow retrieval（离线跑新排序，线上只比指标不切换）。
- 构建期索引（倒排 + 向量），运行时 epoch 重载。
- 复合工具加**受限编排**：仅支持 `manifest.flow` 声明的固定序列（quote→confirm→book），带断点与补偿，不做通用 DAG。
- 跨实例失效广播（Redis pub/sub）+ 分布式熔断（hardening 文档第 4 条未完成项）。

---

## 7. 指标（上线前必须先有基线）

| 指标 | 采集点 | 现状 | 目标 |
| --- | --- | --- | --- |
| action accuracy（选定正确 action 比例） | `turn-trace` + golden set | 未系统采集 | ≥95%（资金类 100%） |
| discover → execute 转化率 | `recordToolSearchExecution` | 有埋点，无基线 | ≥70% |
| 单轮额外 LLM 波数（discover 引起） | tool-loop wave 计数 | 未拆出 | ≤0.3 波/轮 |
| 可见面工具数 / schema token per turn | `prepareToolsForChatApi` | cap 名义 20，实际可超 | 恒 ≤20，且 p95 token 下降 |
| prefix cache 命中率 | provider usage.cached_tokens | 未统计 | ≥60%（多轮会话） |
| discover p95 | 桥超时埋点 `bridge timeout` 邻近 | 未统计 | ≤300ms（不含模型） |
| 进程 RSS / 图缓存条目 | `/system/performance` | 无图缓存计数 | 稳定，不随会话数增长 |

---

## 8. 明确不做 / 边界

- 本轮**未改动任何代码**，本文是诊断与路线图；上述 P0 均需独立提交与回归。
- 未做线上压测、未接入真实 LLM 的 action accuracy 评测；文中的"1000 工具"是**结构性推演**，不是实测。
- 不建议把现有 3,808 行工具循环整体重写：先做 §6 的 P0/P1，让契约与目录收敛，再决定是否拆分（拆 `tool-face` / `discovery` / `execution` / `result` 四段，前提是 P1-1/P1-2 已完成）。
- 复合工具不建议继续按"域"扩张；新增复合必须过 §3.2 判据，且默认**不常驻**。
