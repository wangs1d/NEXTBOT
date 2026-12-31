# 记忆板块分源改造 —— 前后效果对比（2026-12-31）

> 范围：人格 / 用户画像 / 理解洞察 / 情景记忆 / 关系人物 / 承诺待办 六个板块的写侧准入、读侧口径、夜间加固。
> 数据来源：线上主库只读快照（104 条事实全量，含历史归档）+ 26 条固定写入回归夹具 replay + server 单测。
> 复现：`cd server && npx tsx scripts/eval-memory-boards-compare.ts --db ../scratch/prod-db-20261231/memory-primary.db`（清理前）/ `--db ../scratch/prod-db-20261231-after/memory-primary.db`（清理后）。

## 一、板块分源（`server/src/memory-primary/memory-boards.ts`）

| 板块 | 类比 | 存储 | 写入来源 | 准入规则 |
|---|---|---|---|---|
| 人格 persona | 本性 / 价值观 | `agent/SOUL.md` + 账号副本 | 仅人工编辑 | 冻结文档，**不接受任何记忆写入**；只拼名字 + SOUL 正文 + 称呼 |
| 用户画像 profile | 语义记忆：我是谁 | memory-primary facts（规范槽位） | 用户自述（带原话证据）/ 手动编辑 | 只收 `PROFILE_SLOTS` 槽位 + 固定白名单字段；整句自由谓词拒收；不接受推测 |
| 理解洞察 insight | 推断 / 印象 | facts（category=understanding） | 统一抽取（高置信）/ 手动 | 只收 `literal/preference/correction` 且 `confidence ≥ 0.7`；玩笑/粉丝/比喻/临时情绪不落库 |
| 情景记忆 episodic | 发生过什么 | `memory_episodes` / `memory_events` | 对话事件 / 夜间长尾降级 | 允许大量写入，默认 14 天过期，可提升为 permanent；只作召回证据，不冒充长期设定 |
| 关系人物 relation | 谁是谁 | `memory_relations` + 指代·role | 关系三元组（带原话） | 只记原话出现的实体关系 |
| 承诺待办 commit | 答应了什么 | `commitments` | 跟进抽取 / 明确安排 | 时效状态机，不进画像 |

## 二、本轮改动点

1. 新增 `memory-boards.ts`：板块定义 + `isProfileBoardField` / `admitProfileFactWrite` / `admitUnderstandingWrite` / `boardOfFact`。
2. 写侧：
   - `write-gateway.writeFact`：自动通道只准写画像板块规范字段，否则拒收 `non_profile_board_field`；人工编辑（manual / user-edit / onboarding）不受限。
   - `PrimaryUnderstandingFacade.applyUnderstanding` + 统一抽取理解写入钩子：自动通道 joke/fandom/figurative/other 或低置信理解直接不落库。
   - `unified-extractor` 提示词：理解只收可长期复用的，玩笑/粉丝/一次性情绪不再要求输出；facts / profileOps 只准规范档案字段；`normalize`、`claim-grounding` 加确定性字段过滤。
   - 夜间巩固 `applyNightlyFacts`：认不出规范槽位的长尾条目不再写长期事实，降级写情景记忆（14 天过期）；夜间提示词补「范围纪律」。
3. 读侧：`memory-center` 画像页改用共享 `isProfileBoardField` 判据（与写侧同一口径）。
4. 数据：归档 2 条仍在活跃的污染事实 + 清理 5 条派生分类缓存键。

## 三、前后量化对比

### 1. 历史全量事实（104 条）的板块归属

| 指标 | 数值 |
|---|---|
| 规范画像字段（profile） | 51 条（49.0%） |
| 整句自由谓词（legacy-freeform） | **45 条（43.3%）** |
| 理解档案（insight） | 8 条（7.7%）：literal 4 / joke 3 / other 1 |
| 理解里可长期沉淀（durable） | 4 / 8（4 条 joke/other 会被新准入拒收） |

### 2. 旧自动写入通道过新准入（84 条自动来源事实，含历史）

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 自动写入被拒 | 0（全部落画像/理解） | **49 条（58.3%）** |
| ├ 整句自由谓词 `non_profile_board_field` | — | 45 条 |
| └ 不可长期沉淀的理解 `non_durable_kind` | — | 4 条 |
| 放行 | 84 条 | 35 条（全部为规范槽位/白名单） |

### 3. 线上活跃事实（清理前 → 清理后）

| 指标 | 清理前 | 清理后 |
|---|---|---|
| active 事实总数 | 36 | 34 |
| 画像板块规范字段 | 35 | **34（100%）** |
| 整句自由谓词混在活跃画像里 | 1（`嗯的别重复了`） | **0** |
| 粉丝式调侃写进画像（`爱好：喜欢刘浩存…女星照片`） | 1 | 0（已归档，可追溯） |
| 理解档案 active | 0（已归档 8 条） | 0 |

### 4. 26 条固定写入回归夹具 replay（同一份录制输出）

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 用例通过 | 26 / 26 | **26 / 26** |
| 事实召回 / 精确率 | 100% / 85% | 100% / 85% |
| 错误写入率 / 敏感自动提交 | 0% / 0 | 0% / 0 |
| 画像操作命中 / 投影命中 / 理解命中 / 跟进命中 / 遗忘命中 | 100% × 5 | 100% × 5 |
| grounding 后的理解被新准入拦下 | — | 5 / 20（joke/fandom） |
| grounding 后的规范事实被误拦 | — | **0 / 20** |

结论：新闸门只拦噪音类理解，不误伤规范事实与既有抽取行为。

### 5. 其他板块

| 指标 | 数值 |
|---|---|
| 人格板块被记忆写入条目 | 0（soul-store 7 项契约测试全过） |
| 情景记忆条数 | 46（夜间长尾今后降级到这里，默认 14 天过期，不再固化成长期事实） |
| 关系三元组 / 承诺 | 15 / 0（口径不变） |
| 记忆/画像/理解相关单测 | 439 + 24 项全过（含新增 `memory-boards.test.ts` 6 项） |

## 四、复现与验证命令

```bash
cd server
npx tsx scripts/eval-memory-boards-compare.ts --db ../scratch/prod-db-20261231/memory-primary.db --out ../scratch/memory-boards-compare-before.json
npx tsx scripts/eval-memory-boards-compare.ts --db ../scratch/prod-db-20261231-after/memory-primary.db --out ../scratch/memory-boards-compare-after.json
npx tsx scripts/eval-memory-write.ts --out=../scratch/eval-memory-write-after.json
node --import tsx --test test/memory-boards.test.ts test/soul-store.test.ts
```
