# Agent runtime 工程优化记录

## 本轮落地范围

本轮修改的是仓库代码与自动化回归，覆盖当前 13 个中央复合工具、95 个 action 的结构与分发契约。未部署生产、未执行真实付款/下单/外发，也未进行线上容量压测。

| 层次 | 已落地 | 边界 |
| --- | --- | --- |
| 中央复合 action | CapabilityManifest 统一执行器、风险、敏感度、审批、幂等、必填字段；严格 action 解析与执行前输入校验 | 输入校验支持项目使用的 schema 子集，并非完整 JSON Schema 实现；独立模块仍需逐步迁入统一 manifest |
| 可见面与发现 | 同一请求级可用性投影、不可用 action 裁剪、异常时隐藏；冻结工具面刷新同名 schema，撤销的工具不复活 | 可见性不等于授权；执行器仍需检查。现有 access-mode 的授权语义保持不变 |
| 执行安全 | 复合/直连共用风险与幂等身份；同上下文敏感调用 single-flight；回放前重查安全及可用性 | 进程内并发合并不是分布式 exactly-once；两阶段/工具内审批仍由原业务服务执行 |
| 执行结果 | 业务 `ok:false` 回流外层失败；包装层不重复发成功事件；真实执行成功率与 p50/p95/p99 样本 | 指标有界、进程内；不是线上性能改善证明 |
| 发现反馈 | 每个 turn 独立搜索快照、call-id 去重，query/name/domain 路径关联真实执行；未选择 top1 不视为失败 | 原有历史评分、反馈持久化仍是共享统计；租户化和原子多实例更新尚未完成 |
| 目录与图 | 完整 schema/description/intent 内容签名、prepared view 复用；embedding 代际刷新；去除 hash 假语义向量；稀疏邻域图 | 邻域是确定性有界近邻，不是语义 ANN；全量候选扫描尚需分区/预算优化 |
| 延迟加载 | 上下文/版本隔离、single-flight、负缓存、状态/权限复核、对象克隆、资源级失效、依赖兼容性、有界加载、TTL 抖动 | Redis 故障降级与重连有基础保护；未做 SWR、跨实例失效广播或外部 Redis 故障演练 |
| MCP HTTP RPC | 全局及 endpoint 并发/排队上限、总 deadline、取消、唯一 RPC id、响应验证、安全重试、熔断与半开探测、凭据解析扩展点 | 这是 HTTP JSON-RPC 适配器，不是完整 MCP 会话栈；SSE/stdio 无适配器时明确失败 |
| 浏览器 | enum/分发器共享 action manifest，统一必填与定位参数错误；复用原服务的 actor/session/closed/human-handoff 状态 | 未建立第二套会话状态，也不改变人工接管恢复协议 |
| 资源 HTTP | load/execute/依赖替换带 tenant；注册、图关系、健康、版本发布回滚补资源归属检查 | `x-tenant-id` 仍不是可信身份。组织租户成员关系、公开探针信息面和管理权限需要独立认证设计 |

## 兼容性变化

- 缺 action 的写操作、参数签名并列、非字符串/空 action 均失败，要求模型明确重选；只读唯一候选和安全只读默认仍可推断。
- 一个旧执行器别名对应多个 action 时不再任取最后一项；如 finance 自动抓取需显式选 `auto_fetch_on/off/status`。
- payment 的查询类 action 不再按整个 payment 家族一概视为付款；真实付款/退款仍保持资金风险。
- 同名 skill 包与能力域采用并集，不再出现 finance 域被 finance skill 遮蔽。
- 语音直连与复合入口按同一 effective capability 验收召回，不强求复合名字必须 top1。
- MCP 非空鉴权配置必须提供 `resolveHeaders`；写请求重试同时要求 idempotency key 与 `supportsIdempotency` 明确声明。
- MCP 调用方取消、合法 JSON-RPC 业务拒绝不再计为 endpoint 故障，避免参数错误把整个远端熔断；有效远端拒绝使用 `MCP_REMOTE_ERROR`。
- schema/政策更新或权限撤销导致工具前缀变化是必要失效，不应通过保留旧 schema 换取缓存命中。

## 验证入口

使用项目 Node 22 环境，依赖已安装且 workspace 包已预构建后运行：

```sh
node scripts/check-agent-runtime.mjs
```

独立 CI workflow 执行依赖安装、workspace 预构建、server TypeScript 检查与 runtime 回归。
契约检查入口关闭外部 Redis 与 embedding 通道，使用本地 fixture，避免继承开发机的真实服务配置。
测试覆盖全部中央 action 的结构/目标映射、46 条中文代表性召回、discover 转正、冻结 schema 失效、资金风险、幂等与事件去重、100 并发加载、tenant/version/status/依赖边界、MCP 排队/取消/熔断/协议错误，以及 1k/10k 稀疏图边数上限。
这些是确定性测试与结构容量约束，不能替代真实 LLM 的 action 准确率评测或生产 p95/p99 延迟压测。

### 本地验证记录（2026-12-01）

- Windows x64 / Node v22.23.5，18 个相关测试文件合并运行：106 tests，106 pass，0 fail，4 suites；不是多次运行结果相加。
- 任务涉及的已跟踪文件 `git diff --check` 通过。
- 最新 server 全量 TypeScript 检查未通过：工作区并行新增的 `server/src/agentic-memory/memory-erasure.ts` 存在 `TS2339: Property 'exclusive' does not exist on type '() => number'`。本轮未修改该文件，也未绕过编译错误。因此默认完整检查入口当前会在 tsc 步骤停止，不能声称全仓构建已全绿；需待该模块修改收敛后重跑。
- CI workflow 已添加，尚未提交触发远端 CI，也未部署生产。

## 上线与后续验收

1. 在 staging 启用 `TOOL_CONTRACT_STRICT=1` 审计真实装配链，清理缺 executor/错 action 的声明后再考虑生产阻断；本轮不默认开启该开关。
2. 用真实只读任务回放对比 action accuracy、召回 miss、discover→执行转化率、额外 LLM 波数、schema token、加载合并率和队列超时率。外发/资金链使用模拟器与审批回执。
3. 在真实 Redis/MCP 上验证断连、超时、权限撤销及版本发布回滚；接入密钥管理器与需要的 MCP 会话/传输适配器。
4. 为多实例补共享幂等账本/租约、租户反馈命名空间、原子统计、失效广播及分布式熔断。未完成前不能宣称跨实例 exactly-once 或完整多租户隔离。
5. 继续做模块级 manifest 迁移、build-time 索引、result/card/media 契约治理、候选分区与预算、shadow retrieval 和持续中文 golden eval。
6. 生产采用小流量灰度并监控上述指标；本轮未执行部署、环境配置变更或生产状态修改。
