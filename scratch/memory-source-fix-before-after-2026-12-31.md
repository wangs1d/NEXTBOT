# 记忆根源修复前后对比（2026-12-31 第四轮：真实对话那一刻）

> 前一轮做的是「板块分源 + 写入准入」（挡在下游）；本轮按用户要求把修复挪到**根源**：
> 记忆抽取发生的「真实对话那一刻」——让抽取器看到真实的用户 + 助手对话，并结合语境做判断；
> 同时优化「对用户的了解」的抽取质量与呈现。下游准入只保留为兜底安全网。

## 一、根因定位（全在「抽取输入」这一层）

| 链路 | 抽取发生位置 | 优化前抽取器看到的内容 | 问题 |
|---|---|---|---|
| 实时热路径（chat:fast_path / turn_archive） | `memory-consolidation-service` → `extractUnified(candidate.text)` | **只有用户单句**（`assistantText` 在 `turn-lifecycle` 被丢弃，候选也没带） | 分不清「用老婆的语气跟我说话」是请求/扮演还是自述；看不到助手回应 |
| 画像夜间批（profile:nightly_batch） | `profile-write-scheduler.consolidateProfileFromWal` | `renderTurn` 只渲染 `[时间] 用户: …`，WAL 里的 `assistantText` 整列未用 | 同上；且一条「扮演我老婆」的请求可被沉淀成长期理解 |
| 夜间事实提炼（nightly-extract） | `nightly-memory-task-service.buildNightlyTranscript` | `shouldSolidifyJournalLine` 对 A 行一律返回 `solidify:false`，transcript 里 A 行全被丢掉 | 用户单句没有助手回应作语境，玩笑/扮演被当自述 |
| 画像候选触发（T0） | `unified-extractor.PROFILE_EXTRACT_HINT_RE` | `我的(…|老婆|老公|…)` 直接命中「我现在让你**扮演我的老婆**」→ `profileCandidate=true` | 扮演请求在**入口**就被当成画像候选送去抽取 |

### 线上真实样本（2378709729@qq.com，待处理 WAL 12-30 15:48Z 之后）

- 折叠后 21 轮用户发言，其中 **18 轮带助手回应（86%）**——优化前这些回应在实时候选、夜间批、夜间提炼三处全部不可见。
- 21 轮中 4 轮被标成画像候选，其中 **1 轮是角色扮演请求**：
  - 用户：「我现在让你扮演我的老婆，你现在当我老婆。」
  - 助手：「这不行，大哥。我是你表弟，不是老婆。这角色对不上…」
  - 优化前：`profileCandidate=true`，夜间批抽取看到的只有用户那一句。
  - 优化后：`isRoleplayRequest` 判定成立 → 不再是画像候选；抽取时看到用户+助手整段语境，按「请求/扮演」处理，不写任何长期板块。

## 二、根源修复做了什么

1. **真实对话进抽取（那一刻的语境）**
   - `unified-extractor.extractUnified` 新增 `dialogueContext`；user prompt 拆成「对话上下文（只判断语气/意图，不能当证据）」+「本轮用户发言（抽取对象；证据只能逐字取自这里）」。grounding 仍只认用户发言，助手的话永远不落事实。
   - 实时链路：`turn-lifecycle` 把助手回应挂到候选（`dialogueContext`），`memory-consolidation-service` 传给 `extractUnified`。
   - 画像夜间批：`profile-write-scheduler.renderTurn` 渲染「用户 + 助手」两行（助手 ≤260 字，行内带同一时间戳），`sources` 仍只收用户文本。
   - 夜间事实提炼：`buildNightlyTranscript` 把 A 行作为语境纳入 transcript（截断 240 字、跳过噪声），`evidenceEligibleLine` 仍只认 U/fact/prefer，A 行不能当证据；提示词补「语境纪律」。
2. **源头判据（先判断对话性质，再决定写不写）**
   - 系统提示新增【先判断这段话在对话中的性质】：自述 / 请求指令 / 玩笑扮演 / 转述第三方 / 疑问情绪，五类分开处理；请求与扮演里出现的角色、称谓（老婆/老公/表弟/哥哥…）绝不写进 facts、关系、理解。
   - 新增【对用户的了解（understandings）】定义：只提炼「用户这个人稳定特点」（性格/做事风格/沟通风格/在意的事），kind 只用 preference/correction/literal，note ≤50 字且具体可用，一轮 ≤2 条；不复述 facts 槽位、不写请求/玩笑/情绪。
   - 入口判据：`isRoleplayRequest` 让「扮演/当我老婆/做我女朋友…」不再命中 `isProfileExtractHint`、不再算 `personal_fact`、读 WAL 时也纠正旧标记。
3. **「对用户的了解」的呈现**
   - 常驻画像新增「了解」行：只收源头干净的 `preference`/`correction` 理解（≤3 条、每条 ≤60 字、剥掉「（原话：…）」），`literal`/`fandom`/旧式推测仍不进常驻块（留在主库可溯源）。
   - 下游准入（`memory-boards.ts` 的自由谓词/非持久理解拒收）保留为兜底安全网，但不再是主修复路径。

## 三、优化前后对比

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 实时抽取看到的助手回应 | 0（候选只有用户单句） | 候选携带 `dialogueContext`，抽取 prompt 明示语境块 |
| 画像夜间批渲染含助手回应的轮次（该账号待处理 21 轮） | 0 / 21（0%） | **18 / 21（86%）**（另 3 轮无助手回应） |
| 夜间事实提炼 transcript 的 A 行 | 全部被丢弃 | 作为语境保留（≤240 字），仍不可作证据 |
| 待处理 WAL 中被误标画像候选的角色扮演请求 | 1（「扮演我的老婆」） | **0**（`isRoleplayRequest` 源头拦截；候选 4→3） |
| 「了解」来源 | 理解档案 8 条里 4 条是玩笑/粉丝/other，全部堆在理解档案 | 只从「结合语境的 preference/correction」来；旧 8 条已全部归档，当前活跃 0 条垃圾 |
| 常驻画像「了解」行 | 无（上一轮把理解整体排除） | 仅干净的 preference/correction（≤3 条）进入 |
| 活跃事实（主库快照） | 36 条含 1 条噪声 | 34 条，100% 规范槽位，自由谓词 0 |
| 回归测试 | 475 / 476（新增 1 例因提示词含 `profileOps` 触发旧断言） | **476 / 476 通过**；新增 5 项（语境块/证据只认用户/两方渲染/了解行/角色扮演判据） |

## 四、验证

- `npx tsc --noEmit` 0 错误；记忆/画像/夜间/人设/抽取相关 476 项测试全过。
- `deploy-ecs.ps1` 上线：dist 新鲜度门禁、16 项关键回归门禁通过，`nextbot` 服务 active；线上 `dist` 已确认包含 `对话上下文`、`isRoleplayRequest`、`dialogueContext`、`助手:` 渲染、「了解：」行、夜间语境纪律。

## 五、说明与遗留

- 今晚夜间批会首次用新渲染处理该账号 12-30 15:48Z 以来的 21 轮（含 18 轮助手回应）；届时可看 `[NightlyMemory] 画像批抽取` 日志确认效果与多轮「了解」产出。
- 手机端（人设页/画像页展示改动）仍未重新打包 APK。
