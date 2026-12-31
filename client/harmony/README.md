# NextBot 鸿蒙 NEXT 版（伴侣壳 + 5 款服务卡片）

> 纯血鸿蒙（HarmonyOS NEXT / HarmonyOS 5+）的原生服务卡片。安卓侧 `client/flutter_app` 的 AppWidget 继续保留给安卓手机；这里的 `client/harmony` 解决鸿蒙桌面「服务卡片」列表里没有 NextBot 的问题（卓易通容器不承载 Android AppWidget）。

## 目录结构

```
client/harmony
├─ AppScope/                         应用级配置（bundleName: com.nextbot.harmony）
├─ build-profile.json5               compileSdk 6.1.0(23) / compatible 5.0.0(12)
├─ build-hap.ps1                     一键构建（可传签名材料自动签名）
├─ entry/src/main/
│  ├─ module.json5                   EntryAbility + EntryFormAbility (type: form) + INTERNET / KEEP_BACKGROUND_RUNNING
│  ├─ resources/base/profile/form_config.json  5 张卡片：2×2 A/C + 2×4 A/B/C
│  ├─ resources/base/media/          card_idle/alert/sleep.png（数字人三态帧）、ic_parcel/bill/gift.png、app_icon.png
│  └─ ets/
│     ├─ entryability/EntryAbility.ets         应用入口，读取卡片路由参数
│     ├─ entryformability/EntryFormAbility.ets 服务卡片扩展：onAddForm / onUpdateForm / onFormEvent / onRemoveForm
│     ├─ common/Prefs.ets                      preferences 封装（App 与卡片扩展共用 token / 看板缓存 / 页码 / 头像版本）
│     ├─ common/BoardService.ets               拉 /api/widget/today + /api/agent-avatar、配对码绑定、状态机 → 卡片字段、刷新全部卡片
│     ├─ widget/Widget2x2.ets                  2×2 A「今日 · 下一件」
│     ├─ widget/Widget2x2C.ets                 2×2 C「今日 · 提醒」
│     ├─ widget/Widget4x2.ets                  2×4 A「今日 · 形象」（数字人整高贴左）
│     ├─ widget/Widget4x2B.ets                 2×4 B「今日 · 面板」（当前 + 下一件）
│     ├─ widget/Widget4x2C.ets                 2×4 C「今日 · 日程」
│     └─ pages/Index.ets                       壳页面：输入 6 位配对码绑定、看板摘要、刷新卡片、解绑、添加指引
```

## 能力说明（对齐 Android v10）

- **数据源**：`POST /api/auth/bind`（6 位配对码，保存 Bearer token）+ `GET /api/widget/today`（v2 看板）+ `GET /api/agent-avatar`（自定义数字人头像，账号级云端持久化）。服务端无需任何改动。
- **5 款卡片**：2×2 A 下一件 / 2×2 C 提醒 / 2×4 A 形象 / 2×4 B 面板 / 2×4 C 日程；与 `TodayWidgetRenderer.kt` 同一套状态机（极简 > 现在 > 夜间 23:30–07:00 > 下一件 > 纯提醒 > 空闲/空态 > v1 降级）与字段口径。
- **数字人形象**：优先使用账号上传的自定义头像（`/api/agent-avatar`，通过 `formImages(fd)` 传图，>1.8MB 或未上传时回落包内 `card_idle/alert/sleep` 三态帧）；空态/夜间/空闲时放大撑满整张卡（Hero）。
- **底部信息流**：两行竖向信息流（当前 + 下一条）+ 贴底圆点（最多 8 个，超长窗口跟随），逐条可点直达对应 route；点圆点发 `postCardAction(message: feedNext)` 推进一页。系统限制卡片不能 6 秒自动轮播：每次系统刷新（约 5–30 分钟）或点圆点推进一页。
- **点击**：整卡 → `EntryAbility`（route=chat，与 Android v10 一致）；信息流条目 → route=parcel/bill/schedule。当前壳 App 只显示路由提示条与看板摘要，不做对话/快递页全量移植。
- **刷新节奏**：`updateEnabled: true, updateDuration: 1`（约 30 分钟兜底）；每次更新后 `setFormNextRefreshTime(formId, 5–30 分钟)` 对齐「现在结束 / 下一件开始」；系统 `onUpdateForm` 按实例刷新并推进一页轮播；壳 App 点「刷新卡片」会强制拉最新看板 + 头像并重画全部实例。网络失败沿用缓存。
- **鸿蒙与安卓的差异**：宽版规格写作 `2*4`（2 行 × 4 列），与安卓 4×2 同形态；卡片不能逐秒走字，倒计时为取整到分钟的静态胶囊；卡片不能内嵌实时视频/WebSocket（见下）。

## 实时数字人限制（重要）

ArkTS 服务卡片**不能承载实时数字人流**：

- 卡片运行在受限的 FormExtensionAbility 沙箱，只支持声明式组件子集（无 Web / Video / 长连接能力）；`Image` 在卡片上不支持 `http://` / `file://` 字符串，只支持 `$r` 资源、base64 或 `formImages` 传图（本工程用后者传头像静帧）。
- 系统对卡片刷新有硬约束：`setFormNextRefreshTime` 最小 5 分钟，每张卡每天最多 50 次定时刷新；FormExtensionAbility 生命周期短，不能维持 WebSocket / WebRTC 连接。
- 因此桌面数字人只能是**状态定格帧**（自定义头像 / 三态帧 + 状态文案），互动入口是**整卡点击回到 App**；App 内的实时数字人（`DigitalHumanRtcView` WebRTC）保持不变。数字人云端化后，可把云端状态（说话/提醒/夜间）同步成卡片帧，但仍不是逐帧直播。

## 构建

```powershell
cd E:\ws-project\NextBot\client\harmony
# 未签名（本机无华为证书时的默认产物）
.\build-hap.ps1 -BuildMode release
# 或手工：
$env:DEVECO_SDK_HOME = "D:\command-line-tools\sdk"
& "D:\command-line-tools\bin\hvigorw.bat" assembleHap --mode module -p module=entry@default -p product=default -p buildMode=debug --no-daemon
```

产物：`entry\build\default\outputs\default\entry-default-unsigned.hap`。

## 真机安装（需要华为签名）

纯血鸿蒙真机只接受**华为签发**的签名包（调试包也要 AGC 调试证书 + 设备 UDID 的调试 profile；OpenHarmony 测试证书/自签名包装不上）。本机无 DevEco Studio、无华为证书、无连接设备，所以只能产出 unsigned HAP；拿到签名材料后一条命令即可签：

```powershell
.\build-hap.ps1 -BuildMode release `
  -P12 .\keys\app.p12 -P12Password *** -KeyAlias "debugKey" `
  -Cer .\keys\app.cer -Profile .\keys\app.p7b
```

签名材料获取二选一：
1. **DevEco Studio 自动签名（推荐）**：在装有 DevEco Studio 的机器上打开 `client/harmony` 工程 → 登录华为开发者账号 → `File > Project Structure > Signing Configs` 勾选 `Automatically generate signature` → 手机开启开发者模式与 USB 调试并连接 → Run（或 `Build > Build Hap(s)/APP(s)` 后 `hdc install`）。
2. **已有 AGC 证书**：在 AppGallery Connect 申请调试/发布证书与 profile（调试 profile 需登记设备 UDID），导出 `.p12` / `.cer` / `.p7b` 后用上面的命令签名，再 `hdc install entry-default-signed.hap`。

签名装到手机后：打开 NextBot 壳 App → 填 6 位配对码绑定（服务器默认 `https://api.nextbot.top`）→ 回桌面长按空白 / 双指捏合 →「服务卡片」→ 找「NextBot 今日卡片」→ 添加「今日 · 形象 / 面板 / 日程」（2×4）或「今日 · 下一件 / 提醒」（2×2）。
