# Agent runtime 工程优化记录

## 本轮落地范围

本轮修改的是仓库代码与自动化回归，覆盖当前 13 个中央复合工具、95 个 action 的结构与分发契约。未部署生产、未执行真实付款/下单/外发，也未进行线上容量压测。

| 层次 | 已落地 | 边界 |
| --- | --- | --- |
| 中央复合 action | CapabilityManifest 统一执行器、风险、敏感度、审批、幂等、必填字段；严格 action 解析与执行前输入校验 | 输入校验支持项目使用的 schema 子集，并非完整 JSON Schema 实现；独立模块仍需逐步迁入统一 manifest |
| 可见面与发现 | 同一请求级可用性投影、不可用 action 裁剪、异常时隐藏；冻结工具面刷新同名 schema，撤销的工具不复活；瘦身展示与完整检索旁路分离 | 可见性不等于授权；执行器仍需检查。本轮不变更 access-mode，不能据此宣称沙箱或完整租户隔离 |
| 延迟工具调用 | 默认 discover 不扩充当前工具面；通过恒定 `tool_invoke` 分发到真实目标，并经过原执行安全链路 | `AGENT_TOOL_DISCOVER_PROMOTE=1` 可恢复 discover 转正；固定工具面不代表目标已获授权 |
| 执行安全 | 复合/直连共用风险与幂等身份；同上下文敏感调用 single-flight；每个 follower 独立检查安全及可用性，回放也需复核 | 进程内并发合并不是分布式 exactly-once；两阶段/工具内审批仍由原业务服务执行 |
| 执行结果 | 业务 `ok:false` 回流外层失败；包装层不重复发成功事件；真实执行成功率与 p50/p95/p99 样本 | 指标有界、进程内；不是线上性能改善证明 |
| 发现反馈 | 每个 turn 独立搜索快照、call-id 去重，query/name/domain 路径关联真实执行；未选择 top1 不视为失败 | 原有历史评分、反馈持久化仍是共享统计；租户化和原子多实例更新尚未完成 |
| 目录与图 | 完整工具定义/schema/description/intent/检索与展示旁路内容签名、prepared view 复用；embedding 代际刷新；去除 hash 假语义向量；稀疏邻域图 | 内容签名使用流式双通道非密码学哈希，仅用于缓存失效；邻域不是语义 ANN；全量候选扫描尚需分区/预算优化 |
| 延迟加载 | 上下文/版本/授权回调身份隔离、single-flight、负缓存、状态/权限复核、对象克隆、资源级失效、依赖兼容性、有界加载、TTL 抖动；无回调时用轻量戳复核 | Redis 故障降级与重连有基础保护；未做 SWR、跨实例失效广播或外部 Redis 故障演练 |
| MCP HTTP RPC | 全局及 endpoint 并发/排队上限、总 deadline、取消、唯一 RPC id、响应验证、安全重试、熔断与半开探测、凭据解析扩展点 | 这是 HTTP JSON-RPC 适配器，不是完整 MCP 会话栈；SSE/stdio 无适配器时明确失败 |
| 浏览器 | enum/分发器共享 action manifest，统一必填与定位参数错误；复用原服务的 actor/session/closed/human-handoff 状态 | 未建立第二套会话状态，也不改变人工接管恢复协议 |
| 资源 HTTP | load/execute/依赖替换带 tenant；注册、图关系、健康、版本发布回滚补资源归属检查 | `x-tenant-id` 仍不是可信身份。组织租户成员关系、公开探针信息面和管理权限需要独立认证设计 |

## 续作完成性审计

- 启动漂移守卫已接入真实 bootstrap：`TOOL_CONTRACT_STRICT=1` 的异常不再被外围诊断 catch 吞掉；检查实际 schema 的 action 类型、枚举缺失/未知/重复分支、action 必填声明及各分支必填字段是否存在。默认仍只告警，不启用生产阻断。
- 同一 `accessScope` 不再意味着可共用他人的授权结果：single-flight 同时区分授权回调身份；异步权限复核后及缓存写入完成后检查资源代际，失效中的调用返回 `RESOURCE_CHANGED`，不交付旧 schema。无回调冷加载仍保持一次完整记录加一次轻量戳的 IO 契约。
- 内容签名覆盖 `strict`、完整工具定义、检索/展示旁路及动态 intent；去掉未满足深度不可变条件的数组身份 memo，原地更新也会触发失效，保留流式哈希以控制临时分配。
- 可用性投影未裁剪时保留原工具对象，避免丢失 WeakMap 旁路；部分裁剪同步收窄检索语料和展示 action enum，不会因工具面瘦身重新开放隐藏分支。
- 敏感调用 follower 不能借 owner 的回执绕过自身 wrapper/target 可用性或 brain safety；等待前和交付回执前复核，保留 follower 独立取消能力。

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
测试覆盖全部中央 action 的结构/目标映射与暴露 schema 对齐、46 条中文代表性召回、discover 默认不转正及转正兼容、`tool_invoke` 真实分发、冻结 schema 失效、展示瘦身与检索旁路、资金风险、幂等与事件去重、100 并发加载、tenant/version/status/授权/依赖与异步失效边界、MCP 排队/取消/熔断/协议错误，以及 1k/10k 稀疏图边数上限。
这些是确定性测试与结构容量约束，不能替代真实 LLM 的 action 准确率评测或生产 p95/p99 延迟压测。

### 本地验证记录（2026-12-02）

- Windows x64 / Node v22.23.5，正式入口合并运行 25 个相关测试文件：148 tests，148 pass，0 fail，7 suites，无取消或跳过；不是多次运行结果相加。
- 正式入口先执行完整 server TypeScript 检查（`--noEmit --incremental false`），当前通过；此前并行 memory 模块的编译阻塞已消失，本轮未修改该模块来绕过检查。此结论不等于已验证客户端构建或所有仓库测试。
- 13 个中央复合工具、95 个 action 的全量 schema/manifest/目标路由一致性断言通过；这证明确定性契约对齐，不证明真实模型每次都能选对 action。
- 任务涉及的已跟踪文件 `git diff --check` 通过。
- CI workflow 已添加，尚未提交触发远端 CI，也未部署生产。

## 上线与后续验收

1. 在 staging 启用 `TOOL_CONTRACT_STRICT=1` 审计真实装配链，清理缺 executor/错 action 的声明后再考虑生产阻断；本轮不默认开启该开关。
2. 用真实只读任务回放对比 action accuracy、召回 miss、discover→执行转化率、额外 LLM 波数、schema token、加载合并率和队列超时率。外发/资金链使用模拟器与审批回执。
3. 在真实 Redis/MCP 上验证断连、超时、权限撤销及版本发布回滚；接入密钥管理器与需要的 MCP 会话/传输适配器。
4. 为多实例补共享幂等账本/租约、租户反馈命名空间、原子统计、失效广播及分布式熔断。未完成前不能宣称跨实例 exactly-once 或完整多租户隔离。
5. 继续做模块级 manifest 迁移、build-time 索引、result/card/media 契约治理、候选分区与预算、shadow retrieval 和持续中文 golden eval。
6. 生产采用小流量灰度并监控上述指标；本轮未执行部署、环境配置变更或生产状态修改。
