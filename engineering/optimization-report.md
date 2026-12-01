# 工程、架构与性能优化交付报告

## 结论与边界

本轮完成了并发控制、worker 恢复、启动就绪、资源生命周期、构建流水线、Flutter 历史存储、流式界面刷新、性能与反馈关联这八个方向的代码优化，并补充可复现的对比测试。

验证环境为 Windows x64、Node v22.23.5、Flutter 3.44.4 / Dart 3.12.2。服务端差分基线是提交 `3fc2e590fa950031e94195972e56a8ec01d4424e`。本报告只归因本轮工程优化；工作区同时存在记忆、手机能力、工具能力和鉴权等并行改动，均予以保留，不能把它们全部计为本轮收益。

这是本地代码与测试交付，不是生产部署或线上容量验收。没有调用付费模型、操作真实用户数据、发布镜像或修改线上服务。

## 优化前后对比

| 观察项 | 优化前 | 优化后 | 结论口径 |
| --- | --- | --- | --- |
| 历史存储：已有 1,000 条消息后，突发保存 50 条 | 50 次全量快照 | 0 次新增全量快照、1 次增量日志 | 突发合并 + 增量持久化；初始化迁移不计入此区间 |
| 同一存储场景的数据写入量 | 42,525,700 字节 | 54,248 字节 | 降低约 **99.87%**；只计文件载荷，不计文件系统元数据 |
| 同一场景单次本地耗时样本 | 1,276 ms | 95 ms | 本次减少约 92.6%；不能外推为真机或线上 p95 |
| 100 次无关状态通知时，选择性监听区域的构建次数 | 101 次 | 1 次 | 均包含初始构建；不是整页、所有组件或 GPU 帧率对比 |
| 单泡流式正文：预热后同一突发的 100 个 chunk | 原调用路径每个 chunk 通知 | 回归中 0 次立即通知、20 ms 内 1 次合并通知 | 文本同步更新且无丢失；刷新合并窗口为 16 ms |
| Semaphore 上调到 max=2 后的内部 active 计数 | 3 | 2 | 修复重复计数；这是正确性差分，不是吞吐压测 |
| 同一测试全部释放后的 active 计数 | 1，存在名额泄漏 | 0 | 重复释放也不会扣减两次 |
| Semaphore 缩容到 max=1，释放一个执行者后 | active=2，又放行排队者 | active=1，等待已有任务排空 | 缩容不再错误超发；不会强杀已有任务 |
| worker 执行超时后，无新请求进入时的排队任务 | 未完成，队列仍为 1，旧 worker 未终止 | 自动完成，队列为 0，旧 worker 已终止 | fake worker 的确定性生命周期测试，不是图像模型性能测试 |
| 启动未完成时的业务请求 | 最长等待 120 秒，超时后可能继续进入未初始化业务 | 立即 503 + Retry-After: 2 | 实际系统健康路由与业务路由注入回归通过 |
| 工具失败分类 | 接近预算的普通失败可能被推断为 timeout | 优先使用明确错误码及结果分类 | 保留旧 trace 的兼容推断，不以耗时替代真实失败原因 |

存储基准的另一轮样本是 1,537 ms → 128 ms，写入次数与字节量不变。不同轮次的耗时波动说明这不是稳定延迟 SLA。

### 对比方法

- 服务端脚本通过 `git show` 加载上述基线的原始 Semaphore / WorkerPool 实现，与新运行策略使用相同测试序列比较。运行环境、基线、计数及恢复状态以 JSON 输出。
- 存储基准重现旧版「内存全量 JSON → 临时文件 → flush → rename」算法，与真实的新 `IsarLocalHistoryStore` 比较。它不是启动旧版应用二进制进行 A/B。
- 存储输入为已有 1,000 条、每条 512 字节正文，再突发保存 50 条；对比区间排除首次旧格式迁移和密钥创建。新路径包含 AES-GCM 加密成本；测试使用模拟系统密钥存储，不代表 Keychain / Keystore 真机成本。最后重启读取，验证共 1,050 条均能恢复。
- Widget 测试让原 `ListenableBuilder` 和新 `SelectedBuilder` 接收相同 100 次无关通知，比较 builder 调用计数，不以模拟器渲染帧率替代真实设备数据。

## 代码交付范围

### 1. 并发与回压

- 把无应用依赖的 FIFO Semaphore 提取到 `server/src/runtime/semaphore.ts`，原服务路径保留兼容导出。
- 修复上调双重计数、缩容超发、重复释放；增加队列容量、排队超时与取消清理。
- actor → global 的 turn / background 两级队列使用同一个等待预算，不在第二道闸重新计时。
- 工具全局闸默认有 30 秒等待上限。调用方明确传入超时 0 的队列仍表示无限等待，但有容量限制；并非所有路径都已改成有限截止时间。
- 新增 turn 排队耗时、拒绝耗时与 trace 关联日志。

### 2. Worker 可恢复性

- 策略与应用 worker 创建解耦，依赖可注入，应用 adapter 保留原 `workerPool` 接口。
- 总超时包含队列等待；超时或取消中的运行 worker 会隔离并终止，不立即复用仍在执行的线程。
- 崩溃、退出和超时后主动排空队列，不依赖下一次 submit 才恢复；忽略迟到、错任务响应。
- 关闭时拒绝排队中和运行中的任务，停止新提交，关闭操作幂等。

### 3. 启动、探针与退出

- 启动时记录 composition、runtime-state 与各加载阶段，健康快照包含阶段状态和耗时。
- `/health/live` 仅表示 HTTP 处理可响应；`/health/ready` 在初始化和 drain 期间为 503。旧 `/health` 保持 200 兼容并提供 ready 字段。
- 业务路由在未就绪期间 fail-closed；Compose 探针使用 `/health/ready`。
- 退出先撤销 readiness、停止生产者、通知并关闭 WebSocket，再等待清理；15 秒总 drain 截止，清理失败或超时以非零码退出。
- 新 `RuntimeLifecycle` 支持命名资源、反序清理、失败后继续清理、部分启动回滚及并发 start/stop 协调。生产装配已接入关闭边界，启动尚未全部迁移至该抽象。

### 4. 构建与回归门禁

- `.node-version` 与 CI 固定 Node 22；根 engines 声明兼容范围。新增 `check`、`build:release`、`bench:engineering`。
- 发布构建强制重建共享包，避免依赖本地残留 dist 或文件时间戳；开发仍保留增量预构建。
- Docker 构建包含构建脚本；运行镜像中的 workspace 包路径与 npm 软链接目标对齐；静态下载页使用可跟踪的源码资产。
- 收紧 Docker build context，排除密钥、环境私有配置、数据库、依赖目录和缓存；保留 `.env.example`。
- 新 CI 覆盖服务端类型与回归、发布编译、差分基准、Flutter 定向分析与测试、干净容器构建及运行资产检查。这里只新增了流水线，未触发远程 CI。

### 5. Flutter 历史持久化与安全

- 20 ms 突发写合并，消息按增量日志写入；偏好、会话或压实操作写认证加密 checkpoint。
- 每次保存返回的 Future 等待所属批次持久化；写入失败向调用方传播，后续批次仍可继续。
- AES-256-GCM 使用随机 nonce，随机密钥放系统安全存储，磁盘 JSON 不包含密钥。旧 XOR 字段仅为旧格式兼容编码，不能当作安全加密。
- checkpoint 用临时文件 + flush + rename，不再在替换失败后退回直接截断原文件。
- generation 防止中断的旧 journal 恢复已删除消息；只忽略未完成的末尾追加，完整记录认证失败则阻止覆盖并保留原文件。
- 已使用的系统密钥丢失、检查点缺失但日志仍在、认证失败等场景，不静默生成替代数据覆盖原件。
- 本轮未实现历史数据库分页：启动仍会把历史装入内存；超长历史内存优化属于后续独立工作。

### 6. Flutter 刷新范围与索引

- 顶栏、连接横幅、输入区通过不可变选择结果监听，避免正文流式更新带动无关区域重建。
- 单泡 chunk 合并通知窗口 16 ms；分泡缓冲尚未揭示时避免重复通知；dispose 后不再异步通知。
- 保留原有约 850 ms 产品分泡揭示间隔，不把改变产品节奏算性能优化。
- 消息列表每次构建预建 messageId → index 映射，避免保留行的 key 查找重复扫描整段历史；列表仍使用虚拟化 ListView。

### 7. 性能指标与错误分类

- 新运行时指标包含内存、累计 CPU、事件循环分位数，以及有界阶段耗时窗口的 p50/p95/p99。
- 覆盖 turn 排队、chat 总耗时、provider 首次 delta / raw 输出，以及端侧 received / visible / done。
- 工具结果区分 success、timeout、cancelled、validation_error、execution_error；重试保留最后一次失败，不再误报最初失败。
- `turn-trace` 默认不输出用户问题正文；调试开关可显式恢复。未对整个项目所有既有日志做全量隐私审计。

### 8. 用户反馈关联

- 从客户端原始 messageId 贯穿队列、模型审计、turn trace 与完成日志。
- 客户端记录单调时钟耗时，最多保留 64 轮近期记录，有效期 30 分钟；重传不会重置已开始轮次。
- 使用既有批量遥测通道，新 feedback 自动附带最近 traceId 和阶段耗时，调用签名不变；显式 diagnostics 可以覆盖自动字段。
- 新 timing 事件仅把已知阶段及合法时长聚合到低基数指标，不把 traceId / 用户输入放进指标标签。
- 新增 timing 事件记录最多保留 50,000 条，14 天过期数据在新批次到来时以最多 1,000 条的批量惰性清理；不改变其他产品事件的保留策略。

## 运维入口与参数

| 入口 / 参数 | 用法 / 默认值 |
| --- | --- |
| `GET /health/live` | 公共存活检查，不代表所有外部依赖健康 |
| `GET /health/ready` | 公共启动 / drain 就绪检查；200 或 503 |
| `GET /health` | 兼容检查，包含 ready、boot 阶段和既有思考预算信息 |
| `GET /system/performance` | 遵循现有业务鉴权；查看运行指标和阶段时延窗口 |
| `GET /system/concurrency` | 遵循现有业务鉴权；查看 actor、全局与工具名额及 worker 队列 |
| `GET /api/admin/telemetry/events` | 需要管理员凭证；现有按天事件汇总，不是 trace 检索 UI |
| `TURN_QUEUE_TIMEOUT_MS` | 30,000 ms；turn 两级队列共享预算 |
| `TOOL_QUEUE_TIMEOUT_MS` | 30,000 ms；有全局工具 limiter 时的等待预算，不等于工具执行超时 |
| `WORKER_POOL_SIZE_IMAGE` | 默认 2，最多 8 |
| `WORKER_POOL_MAX_QUEUED` | 默认 128 |
| Semaphore 队列容量 | 默认每把闸 1,024；不是全进程统一队列容量 |
| `TURN_TRACE_INCLUDE_QUERY` | 默认关闭；设为 `1` 才包含 turn-trace 用户问题，注意隐私 |
| TimingWindow | 每个阶段最多 512 个样本、最多 24 个阶段键；进程重启清零 |

指标解释：阶段分位数只代表最近窗口，count 为累计计数；eventLoop histogram 自收集器启动累计，CPU 是累计微秒计数而不是 CPU 百分比。没有接入外部 APM、跨进程聚合或自动告警。

客户端 `visible` 是活跃会话内容更新后的 post-frame 时间代理，不保证消息进入屏幕视口、应用在前台或 GPU 真正完成绘制。反馈关联的是最近一轮，不保证一定是用户这次投诉的那一轮；需按 trace 核对。

## 验证结果与复现

已通过：

- `npm run check`：WS 事件对账 80 个服务端出站事件 / 35 条客户端归属；共享包强制构建；完整服务端 TypeScript noEmit；**37 / 37** 工程回归，无跳过。
- `npm run build:release`：共享包与服务端完整发布编译通过。
- `npm run render:test` 等效直接测试命令：**54 / 54** 渲染场景、协议与契约回归通过，无跳过。
- 下面列出的 Flutter 定向套件：**44 / 44** 通过，覆盖存储恢复 / 防覆盖 / 密钥丢失、选择性构建、流式合并、反馈 HTTP 请求、聊天分泡 / reset 与心跳。
- Flutter 依赖通过官方 pub.dev 的 `pub get --enforce-lockfile` 校验。新 DB / selector / telemetry 模块与相关改动无分析 error / warning；扩展检查仍有控制器中既有的 **5 项 info 级样式建议**。

在依赖与 Node 22 已正确安装的仓库根目录运行：

```sh
npm ci
npm run check
npm run build:release
npm run render:test
npm run bench:engineering
```

本机已有 SQLite 原生模块按 Node 22 ABI 编译，直接用全局 Node 24 会产生 ABI 不匹配错误。实际验证使用 `npm exec --yes --package=node@22 -- node scripts/check.mjs` 等方式，不重建或替换用户原有依赖目录。切换 Node 大版本后，应使用对应版本重新安装原生依赖，不能复用另一 ABI 的 node_modules。

Flutter 目录中运行：

```sh
flutter pub get --enforce-lockfile
dart analyze lib/core/db lib/core/widgets/selected_builder.dart lib/core/services/chat_turn_telemetry.dart
flutter test test/history_storage_benchmark_test.dart test/history_storage_engineering_test.dart test/voice_message_persistence_test.dart test/selected_builder_test.dart test/chat_turn_telemetry_test.dart test/feedback_trace_test.dart test/mobile_chat_bubble_split_test.dart test/mobile_chat_intro_pacing_test.dart test/mobile_chat_stream_reset_test.dart test/feedback_dialog_test.dart test/ws_chat_heartbeat_test.dart
```

本机 Flutter 启动包装脚本存在更新阻塞，实际通过同一 SDK 的 flutter_tools.snapshot 运行等效测试。部分既有 headless 聊天测试会输出 Binding 未初始化的降级日志，测试通过不等于日志完全无噪声。

## 发布前仍需验证与后续架构工作

1. **历史迁移先做备份并真机冒烟。** 旧格式首次加载成功后会迁移为 v2 认证加密格式。只备份 JSON 而没有可恢复的系统密钥，不能保证恢复；需要同时保留 checkpoint / journal，并设计平台适用的密钥恢复策略。旧版应用不能直接读取 v2，不应把仅降级二进制当作回滚方案；恢复升级前备份或实现显式兼容工具。
2. **Android / Windows 原生集成待验收。** 已更新 secure storage 的依赖、锁与生成插件注册，但没有执行真机 Keychain / Keystore 测试、APK / Windows release 打包、系统重装 / 备份恢复测试。系统密钥丢失时以保全文件为先，不承诺自动恢复。
3. **容器待实际构建。** 本机没有 Docker，不能宣称干净镜像已通过；新增 CI 会做干净构建与 workspace 链接、worker、静态页和模型资产检查。该 smoke 不等于完整服务启动验收。
4. **生产性能待采样。** 尚无同等流量、同模型、同机器的优化前后线上 p95 / p99、吞吐、RSS 峰值和丢包率结果；也没有实际外部模型 / 图像 worker 负载测试。建议先小范围灰度，收集队列拒绝率、首段接收、post-frame 代理、完成时延及存储错误率，再决定扩大发布。
5. **大装配文件并未彻底拆域。** 本轮把运行策略和关闭资源所有权抽成可测试边界；`create-app-services.ts` 仍是大型装配根，生产启动仍有内联副作用。下一步可以沿记忆、会话、工具、主动触达等领域分批迁移装配和所有权，不能把此次交付描述为完整模块化重构或微服务化。
6. **长历史与全局隐私治理未完成。** 当前存储解决写放大和认证加密，不解决全量历史内存驻留；附件实际媒体文件、云端数据及所有既有日志也不属于本次全量加密 / 隐私审计的承诺范围。

后续验收应以这些明确边界为准，不能用本地合成测试的 99.87% 写入量收益代替整体应用性能提升比例。
