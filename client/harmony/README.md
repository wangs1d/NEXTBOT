# NextBot 鸿蒙 NEXT 版（伴侣壳 + 服务卡片）

> 纯血鸿蒙（HarmonyOS NEXT / HarmonyOS 5+）的原生服务卡片。安卓侧 `client/flutter_app` 的 AppWidget（2×2 与 4×2）继续保留，供 vivo / 小米等安卓用户使用；这里的 `client/harmony` 专门解决鸿蒙桌面「服务卡片」列表里没有 NextBot 的问题。

## 目录结构

```
client/harmony
├─ AppScope/                         应用级配置（bundleName: com.nextbot.harmony）
├─ build-profile.json5               compileSdk 6.1.0(23) / compatible 5.0.0(12)
├─ entry/src/main/
│  ├─ module.json5                   EntryAbility + EntryFormAbility (type: form) + INTERNET 权限
│  ├─ resources/base/profile/
│  │  ├─ form_config.json            两张服务卡片：widget_2x2（2*2）与 widget_2x4（2*4，即横版 4 列×2 行）
│  │  └─ main_pages.json
│  ├─ resources/base/media/          card_idle/alert/sleep.png（数字人三态帧）、ic_mic/parcel/bill/gift.png、app_icon.png
│  └─ ets/
│     ├─ entryability/EntryAbility.ets        应用入口，读取卡片路由参数
│     ├─ entryformability/EntryFormAbility.ets 服务卡片扩展：onAddForm / onUpdateForm / onFormEvent / onRemoveForm
│     ├─ common/Prefs.ets                      preferences 封装（App 与卡片扩展共用同一份 token / 看板缓存）
│     ├─ common/BoardService.ets               拉 /api/widget/today、配对码绑定、状态机 → 卡片字段、刷新全部卡片
│     ├─ widget/Widget2x2.ets                  2×2 卡片 UI（数字人贴右下 + 状态 + 标题 + 倒计时胶囊）
│     ├─ widget/Widget4x2.ets                  2×4 卡片 UI（数字人整高贴左 + 状态/倒计时 + 麦克风 + 两条提醒）
│     └─ pages/Index.ets                       壳页面：输入 6 位配对码绑定、看板摘要、刷新卡片、解绑、添加指引
```

## 能力说明

- **数据源**：复用现有后端 `POST /api/auth/bind`（6 位配对码绑定，保存 Bearer token）与 `GET /api/widget/today`（v2 看板），服务端无需任何改动。
- **状态机**（与安卓 Android `TodayWidgetRenderer` 同口径）：极简 > 现在 > 夜间(23:30–07:00) > 下一件 > 空闲 > 空态 > v1 降级；字段映射在 `BoardService.buildCardData`。
- **数字人三态帧**：`card_idle`（原图）/ `card_alert`（提醒，暖亮提饱和）/ `card_sleep`（夜间，去饱和压暗冷调），与安卓 `WidgetAvatarFrames` 同一组 ColorMatrix。
- **刷新节奏**：`form_config.json` 里 `updateEnabled: true, updateDuration: 1`（系统约每 30 分钟兜底触发）；每次更新后调 `formProvider.setFormNextRefreshTime(formId, 5–30 分钟)`，把下一次刷新对齐到「现在结束 / 下一件开始」的边界；App 内点「刷新卡片」会立刻 `updateForm` 所有已添加实例。网络失败沿用上次缓存。
- **卡片交互**：整卡点击 → 拉起 `EntryAbility`（route=schedule）；2×4 右上麦克风 → route=chat；底部提醒条逐条 → route=parcel / bill / schedule。当前壳 App 只显示路由提示条与看板摘要，不做对话/快递页全量移植。
- **鸿蒙与安卓的差异**：鸿蒙服务卡片规格里宽版写作 `2*4`（2 行 × 4 列），与安卓 4×2 是同一种形态；卡片不能像 Android `Chronometer` 那样逐秒走字，倒计时是刷新时刻取整到分钟的静态胶囊（2×2 窄卡用总分钟数「还有 100 分」防遮挡）。卡片内的轮播为静态展示最多两条（快递/账单/纪念日），逐条可点，不做自动轮播（避免依赖卡片不支持的集合视图）。

## 构建

```powershell
cd E:\ws-project\NextBot\client\harmony
$env:DEVECO_SDK_HOME = "D:\command-line-tools\sdk"
& "D:\command-line-tools\bin\hvigorw.bat" assembleHap --mode module -p module=entry@default -p product=default -p buildMode=debug --no-daemon
```

产物：`entry\build\default\outputs\default\entry-default-unsigned.hap`（1.4 MB，未签名）。

## 真机安装（需要华为签名）

纯血鸿蒙真机只接受华为签发的签名包（调试包也要 AGC 调试证书 + 设备 UDID 的调试 profile）。本机无 DevEco Studio、无签名证书、无连接设备，因此这里只能产出 unsigned HAP。二选一：

1. **DevEco Studio 自动签名（推荐）**：在装有 DevEco Studio 的机器上打开 `client/harmony` 工程 → 登录华为开发者账号 → `File > Project Structure > Signing Configs` 勾选 `Automatically generate signature` → 手机开启开发者模式与 USB 调试并连接 → 点 Run 运行（或 `Build > Build Hap(s)/APP(s) > Build Hap(s)` 出签名包，再用 `hdc install`）。
2. **已有签名材料**：把 `.p12` / `.cer` / `.p7b` 与密码配进 `build-profile.json5` 的 `signingConfigs`（可参考 DevEco 生成的配置格式），再执行上面的构建命令。

签名装到手机后：打开 NextBot 壳 App → 填 6 位配对码绑定（服务器默认 `https://api.nextbot.top`）→ 回桌面长按空白 / 双指捏合 →「服务卡片」→ 找「NextBot 今日卡片」→ 添加「今日 · 小 2×2」或「今日 · 宽 2×4」。

## 预览

`docs/design/mobile-widget/harmony_preview.html` / `harmony_preview.png` 是按 `Widget2x2.ets`、`Widget4x2.ets` 实装数值 1:1 做的状态预览（2×4：现在 / 下一件 / 夜间；2×2：现在 / 下一件 / 空闲），数字人帧与图标直接用包内 PNG。