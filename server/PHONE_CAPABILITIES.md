# 手机能力接入与 Agent 工具

短信、通话记录、闹钟分别需要打通系统授权、桥接执行和后台查询，授权成功本身不代表已经同步数据。

## 数据链路

手机注册时上报 `smsReadGranted`、`callLogReadGranted`、`exactAlarmGranted`。能力页授权后、App 回前台时重新检查，通过已有 `phone.bridge.register` 更新；授权状态变化或重新上线触发后台同步。无口令和 token 注册均处理更新。

`PhoneDataService` 是上线同步、周期同步和 Agent 查询的共同入口。短信/通话每页最多 200 条，原生游标采用 `dateMs + id`，避免同一时间的多条记录漏页。成功分页后增量同步保留 60 秒重叠，指纹去重。日期和时长统一使用原生 `dateMs / durationSec`。

记录复用后台 `SourceStore`：`sensor-fabric/streams/sms/` 和 `sensor-fabric/streams/call_log/` 按天落盘。查询按连接权威 actor 隔离，直接合并磁盘分区和内存数据，不要求重启后预热，也不受共享热窗口 2,000 条上限限制。没有新增 SQL 数据库。

查询结果包含 `source`、`stale`、`syncedAt`、`complete`、`retentionDays` 和 `persisted`。离线或传输超时可返回后台历史；从未同步返回 `phone_data_not_synced`，不把未同步伪装成空列表。落盘失败或关闭存储时返回 `persisted=false` 和 `storageWarning`，不能宣称数据已持久化。权限拒绝返回失败，不绕过拒绝读取缓存；后台记录撤销状态，重启后仍生效。撤销权限不等同于删除历史文件。

`complete` 仅表示当前保留窗口的分页同步是否完成，不是整个手机全部历史。旧原生客户端不返回分页元数据时 `complete=false`；单轮最多 100 页，超出也返回 `complete=false`，不会宣称完整。

## 配置

- `PHONE_DATA_SYNC_INTERVAL_MIN`：周期同步间隔，默认 30 分钟，兼容 `CALL_LOG_SYNC_INTERVAL_MIN`；0 关闭周期任务，上线/授权后同步和对话查询仍可用。
- `SENSOR_SOURCE_STORE=0`：关闭后台采集库；在线查询仍可读取手机，但不能依赖离线历史。
- `SENSOR_SOURCE_RETENTION_DAYS_SMS`、`SENSOR_SOURCE_RETENTION_DAYS_CALL_LOG`：单独设置保留天数；0 表示不自动清理。未设置时沿用全局 `SENSOR_SOURCE_RETENTION_DAYS`，当前默认 3 天。首次只同步保留窗口内的数据，扩大窗口后会重新补拉。

## 复合工具 action

模型统一调用 `phone`，显式填写 `action`。底层旧工具保留执行器，避免旧调用失效。

| 类别 | action | 后台执行器 |
| --- | --- | --- |
| 短信 | `sms_list` | `phone.sms_list` |
| 通话记录 | `call_log` | `phone.call_log` |
| 闹钟 | `alarm_list / alarm_create / alarm_update / alarm_cancel / alarm_snooze / alarm_dismiss` | 对应 `alarm.*` |
| 实时手机能力 | `battery / notifications / locate / ring / camera_capture / screen_record / dial` | 对应 `phone.*` |
| 原有虚拟通话 | `number / call` | `phone.ensure_my_number / phone.call_user` |

短信/通话支持 `query / since / until / limit`。闹钟修改操作使用 `alarmId`，创建需 `label` 和带时区的 `fireAt`。失败的 `ok:false` 必须穿过复合层，不能包装为成功。

本地闹钟权限是精确调度权限，不是系统时钟 App 数据读取权限。`alarm_list` 查询本应用 `AlarmClockService` 管理的后台记录，支持离线查询；变更复用 `alarm.sync` 下发手机。`deviceSync=requested` 只表示服务端已请求同步，不表示手机已确认或到点必定响铃，可靠性仍取决于系统权限和端侧调度。

## 验证

`node --import tsx --test server/test/phone-capabilities.test.ts` 覆盖分页、去重、重启/离线查询、用户隔离、撤销权限、字段归一、全部 phone action 的执行器以及真实闹钟服务生命周期。

部署须同时更新服务端与 Android App；旧 App 不会上报新增授权状态和分页游标，不能获得完整的自动同步链路。真机验收：授权后不提问先离线，分别问最近短信、未接来电、闹钟；恢复在线后验证新增记录、改钟、取消和贪睡，并撤销权限确认工具失败。
