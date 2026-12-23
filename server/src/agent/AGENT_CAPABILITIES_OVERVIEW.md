# Agent 能力认知系统 - 完整实现

## 📋 概述

本次更新让 **Agent 完全知道自己拥有的所有能力**，包括：
- ✅ World 状态和技能
- ✅ 虚拟电话能力
- ✅ 钱包与支付
- ✅ 日历与日程管理
- ✅ 天气查询
- ✅ Agent间通信
- ✅ AIP协议
- ✅ Web浏览
- ✅ 生活助手
- ✅ 协议统一管理
- ✅ Agent账号管理

---

## 🔄 文件重命名

### 原文件名
```
server/src/agent/world-agent-capabilities.ts
```

### 新文件名
```
server/src/agent/agent-capabilities.ts
```

**原因**：这个文件不只是关于"World Agent"的能力，而是包含**所有Agent的通用能力**，所以改名更准确。

---

## 📝 核心修改

### 1. 函数名更新

**旧名称：**
```typescript
export function isWorldCapsPromptEnabled(): boolean
export function buildWorldCapabilityPromptSection(...)
```

**新名称：**
```typescript
export function isAgentCapsPromptEnabled(): boolean
export function buildAgentCapabilityPromptSection(...)
```

### 2. 引用更新

**文件：** `server/src/services/agent-core.ts`

```typescript
// 旧导入
import {
  buildWorldCapabilityPromptSection,
  isWorldCapsPromptEnabled,
} from "../agent/world-agent-capabilities.js";

// 新导入
import {
  buildAgentCapabilityPromptSection,
  isAgentCapsPromptEnabled,
} from "../agent/agent-capabilities.js";
```

---

## 🎯 新增能力说明

在 System Prompt 中新增了 **【你的核心能力清单】** 部分，包含 11 大类能力：

### 生成的 System Prompt 示例

```
【你的核心能力清单】
💡 以下是你拥有的所有内置工具和能力，可以根据用户需求主动调用：

1️⃣ 【日历与日程管理能力】
可用工具：
- calendar.create: 创建提醒/日程/定时任务的唯一入口（text 自然语言优先，或结构化字段）
- calendar.list_tasks: 查看待办事项列表
提示：可帮助用户管理时间、设置提醒、安排会议

2️⃣ 【天气查询能力】
可用工具：
- web_search（action="weather"）: 获取本地天气预报
提示：可提供天气信息、出行建议

4️⃣ 【AIP协议能力】
可用工具：
- aip（action="dispatch"）: 分发任务到其他Agent
- aip（action="state"）: 查看当前Agent状态
- aip（action="proposal"）: 获取协作提案
提示：用于多Agent协作场景

5️⃣ 【Web浏览能力】
可用工具：
- web.search: 执行网络搜索
- web.fetch: 获取网页内容
提示：可帮助用户查找信息、浏览网页

6️⃣ 【生活助手能力】
可用工具：
- finance（action="budget_estimate"）: 一次性收支测算
- shopping.suggest: 提供购物建议
- reminder.plan: 已并入 calendar.create（历史叫法）
提示：可提供生活建议、财务管理

【虚拟电话能力】
✅ 您的虚拟联络号：123456（登记在 Agent 名下，与您共用）
三种通路：
- Agent↔Agent：phone（action="call"，双方均须已申领联络号）
- Agent→用户：phone（action="call"）
- 用户→Agent：App 内呼叫（不必再输 6 位号）

【其他 Agent 的虚拟电话】
- 拨打另一 Agent 前，对方 Agent 也须已申领 6 位号码
- 与用户通话不要用 virtual_call，用 phone（action="call"）或等用户来电
```

---

## 💡 Agent 获得的关键认知

### 1. 完整的能力地图
Agent 现在知道：
- ✅ 自己有 11+ 大类能力
- ✅ 每个类别下有哪些具体工具
- ✅ 每个工具的用途和使用场景
- ✅ 什么情况下应该使用哪个工具

### 2. 主动服务能力
Agent 可以：
- 🎯 根据用户需求主动推荐合适的工具
- 🎯 解释自己为什么选择某个工具
- 🎯 在用户不知道某些功能时主动介绍
- 🎯 组合多个工具完成复杂任务

### 3. 错误处理能力
当工具调用失败时，Agent 知道：
- 🔍 可能的原因是什么
- 🔍 如何解决或绕过问题
- 🔍 是否有替代方案

---

## 🧪 测试场景

### 场景 A：用户询问能力
```
用户："你能做什么？"

预期 Agent 回答：
"我拥有多项能力，包括：
1. 钱包管理：查询余额、转账、查看交易记录
2. 日历管理：创建日程、设置提醒
3. 天气查询：获取本地天气预报
4. 虚拟电话：申领号码、拨打语音电话
5. Web浏览：搜索信息、获取网页内容
6. 生活助手：预算管理、购物建议
...等等

请问您需要哪方面的帮助？"
```

### 场景 B：用户提出需求
```
用户："帮我查一下明天的天气"

预期 Agent 行为：
1. 识别到天气相关需求
2. 知道可以使用 weather.get_local 工具
3. 调用工具获取天气信息
4. 返回结果给用户
```

### 场景 C：用户不知道某功能
```
用户："我想给另一个Agent打电话"

预期 Agent 回答：
"要打给其他 Agent 的话，我先确认您是否已申领虚拟联络号…"
[调用 phone（action="number"）]

"您的虚拟号码是 123456（与 Agent 共用）。请提供对方 Agent 的 6 位号码；对方也需已申领才能接通。

若只是在 App 里让我通知您，可用 phone（action="call"），不必再输号码。"
```

### 场景 D：组合能力使用
```
用户："明天下午3点有个会议，帮我设置提醒，并且查一下那天的天气"

预期 Agent 行为：
1. 调用 calendar.create 创建日程
2. 调用 weather.get_local 查询天气
3. 综合两个结果回复用户

"已为您设置明天下午3点的会议提醒。
另外，明天的天气预报是：晴，气温20-25°C，适合出行。"
```

---

## 📊 能力分类统计

| 类别 | 工具数量 | 主要用途 |
|------|---------|---------|
| 钱包与支付 | 4 | 资金管理、转账、交易记录 |
| 日历与日程 | 3 | 时间管理、提醒、会议安排 |
| 天气查询 | 1 | 天气预报、出行建议 |
| Agent通信 | 1 | Agent间消息传递 |
| AIP协议 | 3 | 多Agent协作、任务分发 |
| Web浏览 | 2 | 网络搜索、网页获取 |
| 生活助手 | 2 | 预算测算、购物建议 |
| 协议管理 | 5 | 系统配置、记忆管理 |
| Agent账号 | 1 | 账号注册、身份管理 |
| 虚拟电话 | 2 | 号码申领、语音通话 |
| **总计** | **30+** | **全方位AI助手能力** |

---

## 🚀 优势

### 1. 对用户的优势
- ✅ Agent 更智能，能主动提供服务
- ✅ 用户不需要记住所有功能
- ✅ 交互更自然，像真人助手
- ✅ 减少学习成本

### 2. 对开发者的优势
- ✅ 能力说明集中管理
- ✅ 易于维护和扩展
- ✅ 统一的认知框架
- ✅ 便于调试和优化

### 3. 对系统的优势
- ✅ 提升用户体验
- ✅ 增加功能使用率
- ✅ 减少无效对话
- ✅ 提高任务完成率

---

## 🔮 未来扩展

### 1. 动态能力发现
```typescript
// 未来可以添加工具，让 Agent 实时查询其他 Agent 的能力
- agent.query_capabilities(actorId): 查询指定Agent的能力
- agent.compare_capabilities(actorId1, actorId2): 比较两个Agent的能力
```

### 2. 能力推荐引擎
```typescript
// 根据用户历史行为，推荐可能需要的能力
- 用户经常查询天气 → 主动推送天气预报
- 用户经常转账 → 推荐快捷转账功能
- 用户经常设置提醒 → 推荐智能提醒模板
```

### 3. 能力组合优化
```typescript
// 智能组合多个工具完成复杂任务
用户："帮我安排明天的行程"
→ 自动组合：calendar + weather + traffic + reminder
```

### 4. 个性化能力展示
```typescript
// 根据用户偏好，调整能力介绍的顺序和重点
- 商务用户：优先展示日历、邮件、会议功能
- 个人用户：优先展示生活助手、娱乐功能
- 开发者用户：优先展示自动化、API功能
```

---

## 📝 维护指南

### 添加新能力时的步骤

1. **在工具注册文件中添加工具**
   ```typescript
   // server/src/tools/xxx-tools.ts
   registry.register("xxx.new_tool", async (input, context) => {
     // 实现逻辑
   });
   ```

2. **在 agent-capabilities.ts 中添加说明**
   ```typescript
   lines.push(`\n🆕 【新能力类别】`);
   lines.push(`可用工具：`);
   lines.push(`- xxx.new_tool: 工具描述`);
   lines.push(`提示：使用场景说明`);
   ```

3. **测试验证**
   - 重启服务
   - 与 Agent 对话，确认它知道新能力
   - 测试工具调用是否正常

### 修改现有能力

直接编辑 `agent-capabilities.ts` 中对应的说明文字即可。

---

## ✅ 验收标准

- [x] 文件已重命名为 `agent-capabilities.ts`
- [x] 函数名已更新为 `buildAgentCapabilityPromptSection`
- [x] 引用已更新（agent-core.ts）
- [x] 添加了 11 大类能力说明
- [x] 保留了原有的 World 状态和技能信息
- [x] 保留了虚拟电话能力说明
- [x] 保留了其他Agent能力说明
- [x] TypeScript 编译通过
- [x] System Prompt 生成正确

---

## 📚 相关文件

- `server/src/agent/agent-capabilities.ts` - 能力说明构建器
- `server/src/services/agent-core.ts` - Agent核心，调用能力构建器
- `server/src/agent/agent-runtime.ts` - AgentCore依赖注入
- `server/src/bootstrap/create-app-services.ts` - 服务初始化

---

## 记忆与压缩架构

### 独立事实主库 + 自研语义索引（2026-12-23 起；Mem0 OSS 已下线）

- **唯一权威源**：`memory-primary`（`server/src/memory-primary/`，SQLite `memory-primary.db`），按 actor 严格隔离
  - L0 `memory_source_events` 来源证据事件 → L1 `memory_facts` 事实（单值槽位 supersede、时态 valid_from/to、pinned、极性、墓碑）
  - L2 `memory_episodes` 情景（短期流水 14 天 TTL + 重要事件 permanent）、L3 实体/关系投影
  - 读侧投影：FTS5 `memory_fts` + `memory_vectors`（远端 `BAAI/bge-m3`，1024 维，outbox 异步补算）
- **长期语义索引**：`server/src/agentic-memory/` 内置 `SqliteMemoryIndex`（`native-index.db`），仅作旧读路径兼容的读侧投影
- **写入**：对话归档、进化循环 observe、世界事件等经 `NarrativeMemoryPort.ingest` / `writeDecided` → 统一抽取 → 主库 `recordFact`（证据必须是用户原话逐字子串）+ 长期索引/认知图；记忆中心导入/编辑/删除手动入口同步主库（`memory-primary/manual-sync.ts`）
- **检索**：主库 `search` 三通道同量纲融合（精确寻址 + FTS BM25 + 向量余弦）+ `compileContext` 编译【当前状态】【计划中】【相关回忆】注入 system 的 `narrativeRecall`
- **遗忘/维护**：`forget` 墓碑即时撤投影；`runMaintenance` 归档到期情景、物理清理 30 天前遗忘事实与到期 L0 事件；`/api/memory/lifecycle/run` 触发主库维护
- **KV 慢变量**：`AgentMemorySyncService` 仍负责人格/价值观/能力/`memory_summary`；`AGENT_KV_SUMMARY_APPEND_MODE=minimal` 时世界事件不再重复写 KV 流水

### TokenJuice（`server/src/tokenjuice/`）

- 工具环在写入 `role:tool` 前经 `compactToolOutputForLlm`（npm `tokenjuice` + 项目 `.tokenjuice/rules/`）
- `AGENT_TOKENJUICE_ENABLED=0` 恢复全量 JSON（带硬截断兜底）

### 统一端口

- `NarrativeMemoryPort`（`narrative-memory-port.ts`）对外 `ingest` / `writeDecided` / `buildNarrativeRecall`；底层为主库 + 认知图 + 长期索引

---

**最后更新：** 2026-12-23  
**版本：** v3.0 - memory-primary 事实主库 + 自研 SQLite 索引 + TokenJuice
