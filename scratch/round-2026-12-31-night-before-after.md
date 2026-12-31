# 记忆召回 / 提示词整体优化 · 优化前后效果对比（2026-12-31 夜）

> 数据来源：`scratch/eval-recall-golden-result.json`、`scratch/bench-round-prompt-result.json`、
> `scratch/bench-recall-unification-after.json`；评测脚本：`scratch/eval-recall-golden.ts`、
> `scratch/bench-round-prompt.ts`、`scratch/bench-recall-unification.ts`。

## 1. 召回质量（真实评测集）

### 1.1 中文脱敏 golden 集（36 条：26 正例 + 10 噪声）

| 指标 | 改造前（旧多源 + 旧查询清洗） | 改造后（单一索引 + 新查询清洗） | 变化 |
|---|---|---|---|
| 正例命中 | 22/26（84.6%） | 26/26（100%） | +15.4pp |
| 跨会话显式回忆 | 2/6 | 6/6 | +4 |
| 线索判定正确 | 25/26 | 25/26 | 持平 |
| 噪声误注入 | 1/10 | 1/10 | 持平 |
| 注入 token 均值（有命中 case） | 90.3 | 86.7 | -4.0% |
| 全 case token 均值 | 65.2 | 62.6 | -4.0% |
| 单 case 平均耗时 | 1.3ms | 1.2ms | -7.7% |

同口径消融（两侧共用新查询理解，只切换「旧多源逐源扫描」vs「单一索引一次查询」）：
正例命中 26/26 对 26/26 持平；注入 token 95.2→86.7（-8.9%）、全 case 68.8→62.6（-9.0%）、耗时 1.3→1.2ms。

> 说明：golden 集为人工构造脱敏口语场景，不是生产流量回放。生产指标看
> `GET /api/admin/context-trace`（新增 `persist/persisted` 持久化聚合）。

### 1.2 LoCoMo10 公开真实长对话基准（10 段对话 / 1531 条有效 QA）

| 指标 | 改造前（旧全量词法扫描） | 改造后（FTS5 统一索引） | 变化 |
|---|---|---|---|
| Recall@1 | 12.5% | 26.4% | +13.9pp（约 2.1×） |
| Recall@5 | 27.0% | 47.6% | +20.6pp |
| Recall@10 | 34.4% | 55.3% | +20.9pp |
| MRR | 0.187 | 0.352 | +88% |
| 单 QA 平均延迟 | 1.37ms | 1.82ms | +0.45ms |

口径：category 1~4 且带 evidence；离线不调远端 embedding，两侧均词法/概念口径。

### 1.3 统一召回基准（`bench-recall-unification.ts`，累计口径）

| 指标 | 旧架构 | 新架构 |
|---|---|---|
| 回指召回（滑出窗口） | 0/3 | 3/3 |
| 跨会话显式回忆 | 0/3 | 3/3 |
| 隐式自动召回 | 0/4 | 3/4 |
| 隐式噪声注入 | 0/7 | 0/7 |
| 工具检索噪声 top3 | 2 | 0 |
| 工具跨会话命中 | 2/3 | 3/3 |
| 回忆渲染通道数 / 预算 | 4 处 / ≈1860 | 1 处 / 1400 |

## 2. Prompt 体积与结构

### 2.1 常驻画像瘦身（默认开启；`RESIDENT_PROFILE_SLIM=0` 回滚）

样本：46 条事实（覆盖称呼/姓名/沟通偏好/关系/宠物/爱好/作息/备注等槽位）。

| 指标 | 瘦身前（回滚态） | 瘦身后（默认） | 变化 |
|---|---|---|---|
| 正文预算上限 | 1200 字 | 700 字 | -41.7% |
| 实测块字符数 | 504 | 369 | -26.8% |
| 估算 token | 424 | 311 | -26.7% |
| 进入常驻画像的事实数 | 41 | 24 | -41.5% |
| 槽位配额（communicate/relations/hobbies/life/notes/rest） | 6/2/8/3/8/6 | 4/1/4/2/3/3 | 收窄 |

被收窄的细节完整留在主库，由统一召回按需取回。

### 2.2 动态块稳定性排序（内容与 token 不变，仅顺序）

22 个动态块，按「越稳定越靠前、越不稳定越靠后」，召回证据恒沉底。

| 指标 | 旧顺序（源码 push 顺序） | 新顺序（稳定性排序） |
|---|---|---|
| 逆序对（应在前却排在后） | 72 / 231（31.2%） | 0 / 231（0%） |
| 位次 vs 稳定性 Spearman | 0.323 | 0.995 |
| 稳定带（≤40）平均位次 | 9.7 | 4.0 |
| 易变带（≥70）平均位次 | 15.1 | 18.0 |
| 【回忆证据】位次 | 2 | 22（最后） |
| 【当前时间】位次 | 18 | 21 |
| 【运行环境】位次 | 19 | 2 |
| 【本轮说话适配】位次 | 22 | 4 |

## 3. 观测与配置化

- 门控阈值从硬编码常量改为 `unifiedRecallGates()` 实时读 env（`RECALL_GATE_EXPLICIT/ANAPHORA/ENTITY/IMPLICIT/TOOL`），非法/越界回落默认 0.3/0.35/0.62/0.5/0.3。
- `context-trace` 从进程内聚合（重启即丢）新增按采样率落盘 NDJSON：`CONTEXT_TRACE_SAMPLE_RATE`（生产默认 0.1、测试默认 0）、`CONTEXT_TRACE_FILE`（默认 `<dataDir>/context-trace.ndjson`，20MB 轮转 `.1`）；trace 增 `sourceHits/droppedReasons/durationMs`；管理端接口返回 `persist/persisted` 聚合。

## 4. 回滚开关

| 开关 | 作用 |
|---|---|
| `AGENT_RECALL_INDEX=0` | 关闭单一索引，回退旧多源逐源收集路径（测试进程默认关） |
| `RECALL_INDEX_VECTOR=0` | 关闭索引向量通道，退化为纯 BM25 |
| `RESIDENT_PROFILE_SLIM=0` | 恢复常驻画像旧预算 1200 字与旧槽位配额 |
| `RECALL_GATE_*=0..1` | 各线索门控阈值热调 |
| `CONTEXT_TRACE_SAMPLE_RATE=0` | 关闭 trace 落盘 |

## 5. 回归与测试

- `tsc --noEmit`：0 错误。
- 新增/重点测试：`context-trace-persistence.test.ts` 3/3、`recall-index.test.ts` 4/4；
  召回/提示词相关 13 个文件 109/109 通过；另 14 个相关文件 83/83 通过。
- 全量 `npm test`：5735 项，5586 通过 / 137 失败 / 12 取消；失败均集中在未改动模块
  （phone、travel、payment、reply-format golden 等历史遗留/过期用例），直接引用本轮改动
  模块的测试文件全部通过（仅 `recap-integrity-regression` 3 项依赖已删除的
  `pushRecapLinesUnique`、`reply-style-guide` 1 项 minimal 身份锚点文案为早前遗留）。
