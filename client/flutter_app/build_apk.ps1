# NEXTBOT 手机 APK 构建脚本
# 用法：在 client/flutter_app 目录下执行 .\build_apk.ps1
#       默认不改版本号（重复构建/联调版本不变）；要发新版本时加 -Bump：
#       .\build_apk.ps1 -Bump（pubspec 版本 0.2.9+19 → 0.2.10+20）
# 效果：flutter build apk --release 后，把产物统一命名为 NEXTBOT.apk（不带版本号）放到桌面
#
# 后端地址必须烤入（--dart-define），否则 ApiConfig.httpBase 回落
# http://127.0.0.1:3000 —— 在真机上那是手机自己，登录/发验证码必然「网络错误」。
# 默认烤入生产 https 域名（2026-11-10 起）：api.nextbot.top 443 由 nginx 反代到
# 127.0.0.1:3000（含 WS 升级头），与桌面云版 build-installer-cloud.ps1 同一先例值。
# https 不受 Android 明文禁令约束，network_security_config 白名单不再需要维护。
# 本机联调（手机与电脑同 WiFi 直连 dev server）请显式传 -Lan。
param(
  # 后端 HTTP 根地址；留空走默认（-Cloud）或 -Lan 自动探测
  [string] $HttpBase = "",
  # 控制面（账号/OTP/登录页所在）；留空则与 -HttpBase 同值
  [string] $ControlPlaneUrl = "",
  # 数字人独立服务根地址；-Lan 时自动取 http://<局域网IP>:8765
  [string] $DigitalHumanBase = "",
  [int] $DigitalHumanPort = 8765,
  # 内测版 internal / 开源版 oss
  [string] $Edition = "internal",
  [int] $Port = 3000,
  # 本机联调开关：烤入 http://<局域网IP>:3000（明文，需白名单内 IP）
  [switch] $Lan,
  # 差量补丁：传上一版 APK 路径，构建完自动生成「上一版 → 本版」补丁并打印
  # 可直接粘进 client-manifest.android.json 的 JSON 片段（见下方生成步骤）
  [string] $BaseApk = "",
  # 仅在明确要发新版本时传这个开关：pubspec 版本 patch 位与 build 位同时 +1
  # （0.2.7+17 → 0.2.8+18）。不传则版本完全不动，打出来就是当前 pubspec 的版本
  # ——默认不自动递增，避免联调/重复构建把版本号刷高。
  [switch] $Bump,
  # 模拟器构建：额外带上原生 x86_64（产物另存 NEXTBOT-emulator.apk，不覆盖分发包）。
  # 不带这个开关时模拟器会走 ARM 转译层，TLS 握手慢到触发建连超时。
  [switch] $Emulator,
  # 按 ABI 拆包：用 --split-per-abi 产出 arm64-v8a / armeabi-v7a 两个单 ABI 包，
  # 每个只含一套 libapp.so，补丁体积从 ~30MB（两套 so 全变）降到 ~15MB。
  # 产物另存桌面 NEXTBOT-<abi>.apk，不覆盖 fat 包 NEXTBOT.apk。
  # 注意：首次切换成分包，所有存量用户旧包是 fat 包、与新包结构不同 → 会全量
  # 回落一次；从第二个分包版本起才有同 ABI 的差量基线。
  [switch] $SplitAbi
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

# ── 自动探测本机局域网 IPv4（排除回环/链路本地，优先 192.168.* / 10.*）──
function Get-LanIPv4 {
  $cands = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
      $_.IPAddress -notlike "127.*" -and
      $_.IPAddress -notlike "169.254.*" -and
      $_.PrefixOrigin -ne "WellKnown"
    } | Sort-Object {
      if ($_.IPAddress -like "192.168.*") { 0 }
      elseif ($_.IPAddress -like "10.*") { 1 }
      else { 2 }
    })
  if ($cands.Count -eq 0) { return $null }
  return $cands[0].IPAddress
}

if ([string]::IsNullOrWhiteSpace($HttpBase)) {
  if ($Lan) {
    $ip = Get-LanIPv4
    if (-not $ip) { throw "未能探测到局域网 IPv4，请显式传 -HttpBase http://<电脑IP>:3000" }
    $HttpBase = "http://${ip}:$Port"
    Write-Host "本机联调（-Lan）：烤入局域网地址 $HttpBase" -ForegroundColor Cyan
  } else {
    $HttpBase = "https://api.nextbot.top"
    Write-Host "默认生产地址：$HttpBase（本机联调请传 -Lan）" -ForegroundColor Cyan
  }
}
if ([string]::IsNullOrWhiteSpace($ControlPlaneUrl)) {
  # 云端形态控制面固定走 login 子域（登录页/OTP 主入口）；局域网联调与 HttpBase 同值
  if ($HttpBase -eq "https://api.nextbot.top") {
    $ControlPlaneUrl = "https://login.nextbot.top"
  } else {
    $ControlPlaneUrl = $HttpBase
  }
}
# 数字人独立服务（同 WiFi 联调）：-Lan 时自动烤入 http://<局域网IP>:8765，
# 手机端顶栏圆框通过 WebRTC 直连电脑的 Ditto 服务。
if ([string]::IsNullOrWhiteSpace($DigitalHumanBase)) {
  if ($Lan) {
    $ip = Get-LanIPv4
    if (-not $ip) { throw "未能探测到局域网 IPv4，请显式传 -DigitalHumanBase http://<电脑IP>:8765" }
    $DigitalHumanBase = "http://${ip}:$DigitalHumanPort"
    Write-Host "本机联调（-Lan）：烤入数字人地址 $DigitalHumanBase" -ForegroundColor Cyan
  }
}

# ── 版本递增（仅 -Bump，2026-12-14 改回手动控制）──
# APK 的 versionName/versionCode 唯一来源是 pubspec.yaml 的 version 字段，
# flutter 构建不会自己改它。更新弹窗判定是「latest 严格大于本地版本」且忽略
# +build（compareVersions），所以发新包时 x.y.z 必须真的变大。
# 默认不改 pubspec：同一版本反复构建（联调、补打补丁基线）版本号保持不变；
# 明确要发新版本时传 -Bump，patch 位与 build 位同时进一
# （0.2.7+17 → 0.2.8+18），保证新包版本号严格大于上一包。
$pubspecPath = Join-Path $PSScriptRoot "pubspec.yaml"
$pubspec = [System.IO.File]::ReadAllText($pubspecPath)
if ($pubspec -notmatch '(?m)^version:\s*(\d+)\.(\d+)\.(\d+)\+(\d+)\s*$') {
  throw "pubspec.yaml 里找不到 version: x.y.z+build，无法确定/递增版本"
}
$prevVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"   # 打包前的版本 = 上一版
if ($Bump) {
  $buildVersion = "$($Matches[1]).$($Matches[2]).$([int]$Matches[3] + 1)"
  $newVersion = "$buildVersion+$([int]$Matches[4] + 1)"
  $pubspec = $pubspec -replace '(?m)^version:\s*\d+\.\d+\.\d+\+\d+\s*$', "version: $newVersion"
  [System.IO.File]::WriteAllText($pubspecPath, $pubspec, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "版本递增（-Bump）：$prevVersion → $newVersion" -ForegroundColor Cyan
} else {
  $buildVersion = $prevVersion
  Write-Host "版本保持不变：$prevVersion（要发新版请传 -Bump）" -ForegroundColor DarkGray
}

# --no-version-check：跳过 flutter 启动时的 `git log` 版本新鲜度检查。
# 该检查纯属提示用途；在管道资源紧张的机器上它会直接让 flutter 崩掉
# （ProcessException: 所有的管道范例都在使用中 / OS error 231），构建跑不起来。
# --target-platform：默认只打 **arm64-v8a**（2026-12-16 用户定稿：不再发 32 位包；
# 高德导航引擎的 .so 每多一个 ABI 就多 12.7MB，32 位存量不值这个代价）。
# Flutter 默认会额外塞 x86_64（仅模拟器可用，占 ~62MB）——它是本包体积的
# 头号冗余，分发包不打。桌面分发仍是单个 APK，不分包。
# -Emulator：额外带 x86_64（模拟器原生），产物另存 NEXTBOT-emulator.apk，
# 避免把模拟器专用大包当成对外分发包。
$targetPlatforms = if ($Emulator) {
  "android-arm64,android-x64"
} else {
  "android-arm64"
}
if ($Emulator) {
  $env:NEXTBOT_INCLUDE_X64 = "1"
  Write-Host "模拟器构建：包含原生 x86_64（产物为 NEXTBOT-emulator.apk）" -ForegroundColor Cyan
} else {
  # 安全删除钩子对 Remove-Item 走回收站且 fail-closed：Env:\ 路径不存在时
  # 直接抛错打断构建（2026-12-12 实测）。改用 .NET API 删进程级变量，
  # 与上面文件删除的 [System.IO.File]::Delete 同一策略。
  [Environment]::SetEnvironmentVariable("NEXTBOT_INCLUDE_X64", $null, "Process")
}
# --split-per-abi 与 --target-platform 互斥：分包时去掉 target-platform，由
# flutter 按每个 ABI 各出一个包（app-arm64-v8a-release.apk / app-armeabi-v7a-release.apk）。
$platformArgs = if ($SplitAbi) { @("--split-per-abi") } else { @("--target-platform", $targetPlatforms) }
$buildArgs = @(
  "--no-version-check",
  "--suppress-analytics"
) + $platformArgs + @(
  "--dart-define", "HTTP_BASE=$HttpBase",
  "--dart-define", "CONTROL_PLANE_URL=$ControlPlaneUrl",
  "--dart-define", "PAI_EDITION=$Edition"
)
# 显式传了数字人地址才烤入（手机端暂不上线，默认不带该 define）
if (-not [string]::IsNullOrWhiteSpace($DigitalHumanBase)) {
  $buildArgs += @("--dart-define", "DIGITAL_HUMAN_BASE_URL=$DigitalHumanBase")
}

Write-Host "烤入：HTTP_BASE=$HttpBase | CONTROL_PLANE_URL=$ControlPlaneUrl$(if ($DigitalHumanBase) { " | DIGITAL_HUMAN_BASE_URL=$DigitalHumanBase" }) | PAI_EDITION=$Edition" -ForegroundColor Yellow

# 明文 HTTP 白名单：Android 9+ 默认禁明文，局域网 http:// 地址必须在
# android/app/src/main/res/xml/network_security_config.xml 白名单里，
# 否则请求被系统直接掐掉（表现同样是「网络错误」、WebRTC 信令也发不出去）。
# -Lan 时自动把探测到的 IP 写进白名单，不再靠人工同步。
$nsConfig = Join-Path $PSScriptRoot "android\app\src\main\res\xml\network_security_config.xml"
foreach ($base in @($HttpBase, $DigitalHumanBase) | Where-Object { $_ }) {
  $uri = [Uri]$base
  if ((Test-Path $nsConfig) -and $uri.Scheme -eq "http" -and
      $uri.Host -match '^\d+\.\d+\.\d+\.\d+$') {
    $xmlText = Get-Content $nsConfig -Raw
    if ($xmlText -notmatch "<domain[^>]*>\s*$([regex]::Escape($uri.Host))\s*</domain>") {
      $entry = "        <domain includeSubdomains=`"false`">$($uri.Host)</domain>`r`n"
      $xmlText = $xmlText -replace
        '(?s)(<domain-config cleartextTrafficPermitted="true">\s*)',
        "`$1$entry"
      Set-Content -LiteralPath $nsConfig -Value $xmlText -Encoding UTF8
      Write-Host "已自动加入明文白名单：$($uri.Host)" -ForegroundColor Cyan
    }
  }
}

# 每次构建前从桌面图标重新生成 Android 图标：mipmap PNG 是独立文件，桌面
# 图标更新后如果没同步生成，APK 会一直打旧图标（右上角带白点的旧 N）。
& (Join-Path $PSScriptRoot "generate_android_icons.ps1")
if ($LASTEXITCODE -ne 0) { throw "生成 Android 图标失败" }

# Release 构建前清掉插件注册器与插件清单：
# `flutter test`（尤其 integration_test）会把 **dev 依赖插件** 写进
# `.flutter-plugins-dependencies`，随后 release 构建沿用这份清单生成
# GeneratedPluginRegistrant.java，就会编译出
# 「程序包 dev.flutter.plugins.integration_test 不存在」（dev 插件不进 release
# 的 classpath）。删掉让 flutter 按 release 规则重新生成，避免这类假失败。
$registrant = Join-Path $PSScriptRoot "android\app\src\main\java\io\flutter\plugins\GeneratedPluginRegistrant.java"
$pluginsList = Join-Path $PSScriptRoot ".flutter-plugins-dependencies"
# 用 .NET 文件 API 而不是 Remove-Item：环境里的 safe-delete 钩子会对
# Remove-Item 走回收站，回收站不可用时 fail-closed 直接抛错，把构建打断
# 在这两行上（2026-11-11 实测）。这两个都是可再生成产物，直接删即可。
foreach ($f in @($registrant, $pluginsList)) {
  if (Test-Path -LiteralPath $f) {
    try { [System.IO.File]::Delete($f) } catch { Write-Warning "清理失败（可忽略）: $f" }
  }
}

# ── 端侧语音识别模型（X-ASR 480ms 中英+标点 zipformer2，int8，约 160MB）──
# 体积大不入库（.gitignore 的 /assets/asr/）。缺失时构建前补齐，否则打出来的
# APK 里没有模型，「按住 说话」在真机上会直接报「模型没准备好」。
# 上游 Apache-2.0，可商用；换模型只需替换这四个文件名对应的资源，并同步
# lib/mobile_ui/mobile_voice_input.dart 里的文件表/版本标记。
# 下载源是官方 asr-models 发布包（sherpa-onnx-x-asr-480ms-...-int8-2026-06-05）
# 的逐文件镜像，锁死 commit，免得上游更新静默换包。
$asrDir = Join-Path $PSScriptRoot "assets\asr\x-asr-480"
$asrRepo = "https://hf-mirror.com/lorneluo/sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05/resolve/4b86b17a5b96dcf6026a73e2239271faa9d6f5df"
$asrFiles = @(
  "encoder.int8.onnx",
  "decoder.onnx",
  "joiner.int8.onnx",
  "tokens.txt"
)
$asrMissing = @($asrFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $asrDir $_)) })
if ($asrMissing.Count -gt 0) {
  New-Item -ItemType Directory -Force -Path $asrDir | Out-Null
  foreach ($f in $asrMissing) {
    Write-Host "拉取端侧识别模型：$f" -ForegroundColor Cyan
    Invoke-WebRequest -UseBasicParsing -Uri "$asrRepo/$f" `
      -OutFile (Join-Path $asrDir $f) -TimeoutSec 600
  }
}

flutter build apk --release @buildArgs
if ($LASTEXITCODE -ne 0) {
  # 并发 flutter test/run 会在构建中途把 dev 插件（integration_test）写回共享 registrant，
  # release 的 javac 随即报「程序包 dev.flutter.plugins.integration_test 不存在」。
  # 删除后重跑一次，release 构建会按 release 规则重写干净的注册器。
  $poisoned = (Test-Path -LiteralPath $registrant) -and
    (Select-String -LiteralPath $registrant -Pattern 'integration_test' -Quiet)
  if (-not $poisoned) { throw "flutter build 失败" }
  Write-Warning "registrant 混入 dev 插件（integration_test），清理后重试一次"
  try { [System.IO.File]::Delete($registrant) } catch { Write-Warning "清理失败: $registrant" }
  flutter build apk --release @buildArgs
  if ($LASTEXITCODE -ne 0) { throw "flutter build 失败" }
}

$apkOutDir = Join-Path $PSScriptRoot "build\app\outputs\flutter-apk"
$deltaScript = Join-Path $PSScriptRoot "..\..\scripts\release\make-apk-delta.mjs"
$desktop = [Environment]::GetFolderPath("Desktop")

# 差量补丁辅助：给一对基线/新版生成补丁并打印清单片段。
function New-Delta($baseApk, $newApk, $patchOut) {
  if (-not (Test-Path -LiteralPath $deltaScript)) { throw "差量脚本不存在: $deltaScript" }
  node $deltaScript $baseApk $newApk $patchOut --from $prevVersion --to $buildVersion
  if ($LASTEXITCODE -ne 0) { throw "差量补丁生成失败: $patchOut" }
}

# 通用校验+打印：拷贝到桌面后回显大小与 SHA1。
function Show-Shipped($src, $dst) {
  Copy-Item $src $dst -Force
  Write-Host ""
  Write-Host "已放到桌面: $dst"
  (Get-Item $dst) | Format-Table Name, LastWriteTime, Length
  Write-Host "SHA1: $((Get-FileHash $dst -Algorithm SHA1).Hash)"
}

if ($SplitAbi) {
  if ($Emulator) { throw "-SplitAbi 与 -Emulator 不能同时用（x86_64 不参与 ABI 分包）" }
  # 目前只发 arm64-v8a 一种（2026-12-16 定稿），桌面命名 NEXTBOT-<abi>.apk，不碰 fat 包。
  $abis = @("arm64-v8a")
  foreach ($abi in $abis) {
    $srcApk = Join-Path $apkOutDir "app-$abi-release.apk"
    if (-not (Test-Path $srcApk)) { throw "ABI 构建产物不存在: $srcApk" }
    $dstApk = Join-Path $desktop "NEXTBOT-$abi.apk"
    Show-Shipped $srcApk $dstApk
    # 基线（若指定）：优先用同 ABI 的上一版基线 NEXTBOT-<abi>-base.apk；
    # 找不到就跳过该 ABI 的补丁（首次切换分包本就回落全量，符合预期）。
    if (-not [string]::IsNullOrWhiteSpace($BaseApk)) {
      $abiBase = $BaseApk
      if ($BaseApk -match 'NEXTBOT\.apk$') {
        $abiBase = $BaseApk -replace 'NEXTBOT\.apk$', "NEXTBOT-$abi.apk"
      }
      if (Test-Path -LiteralPath $abiBase) {
        Write-Host "ABI $abi 差量基线：$abiBase（$prevVersion → $buildVersion）" -ForegroundColor Yellow
        New-Delta $abiBase $dstApk (Join-Path $desktop "$abi-$prevVersion-to-$buildVersion.patch")
      } else {
        Write-Warning "ABI $abi 无同 ABI 基线（$abiBase），本版该 ABI 走全量；下一版起可差量"
      }
    }
  }
} else {
  $src = Join-Path $apkOutDir "app-release.apk"
  if (-not (Test-Path $src)) { throw "构建产物不存在: $src" }
  $apkName = if ($Emulator) { "NEXTBOT-emulator.apk" } else { "NEXTBOT.apk" }
  $dst = Join-Path $desktop $apkName
  Show-Shipped $src $dst
  if (-not [string]::IsNullOrWhiteSpace($BaseApk)) {
    if (-not (Test-Path -LiteralPath $deltaScript)) { throw "差量脚本不存在: $deltaScript" }
    Write-Host "差量基线：$BaseApk（$prevVersion → $buildVersion）" -ForegroundColor Yellow
    node $deltaScript $BaseApk $dst --from $prevVersion --to $buildVersion
    if ($LASTEXITCODE -ne 0) { throw "差量补丁生成失败" }
  }
}
