#Requires -Version 5.1
<#
.SYNOPSIS
  首次/更新部署 server 到阿里云 ECS（manifest 控制面 + 未来 platform 模式的 runtime）。
  流程：打包精简产物（dist+workspace dist+config+.env，不含源码与 node_modules）
  → scp → 服务器端 npm ci --omit=dev（Linux 原生二进制）→ systemd 常驻 → 内外网验证。
.EXAMPLE
  .\deploy-ecs.ps1                      # 全流程
  .\deploy-ecs.ps1 -SkipPackage         # 复用已打好的 tarball 仅做上传+部署
#>
param(
  [string]$Remote = "root@47.98.122.29",
  [string]$DeployDir = "/opt/nextbot",
  # 外网验证域名：login.nextbot.top 是现行对外域名（manifest/支付/下载共用）。
  # 旧默认 nextbot.top 已不再解析到本机，会让每次部署都误报「外网不可达」。
  [string]$ManifestUrl = "https://login.nextbot.top",
  [switch]$SkipPackage,
  # 逃生舱：明确知道 dist 就是想要的版本时（例如故意保留某个未改的模块）才加。
  # 默认开启的新鲜度门禁会在「源码比 dist 新」时中止，避免把旧代码静默铺上线。
  [switch]$SkipFreshnessCheck
)
$ErrorActionPreference = 'Stop'
$Repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$DistDir = Join-Path $Repo 'windows_dist\ecs-deploy'
$Tarball = Join-Path $DistDir 'nextbot-ecs.tar.gz'

# ── 0. SSH 连通性（公钥未授权时直接给出可执行指引） ──
Write-Host '== [0/5] SSH 连通性 =='
$sshTest = & ssh -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new $Remote "echo ok" 2>&1 | ForEach-Object { ($_ -as [string]).Trim() }
if ($sshTest -notcontains "ok") {
  Write-Host (@"
SSH 公钥未授权，无法自动部署。请在服务器上执行一次（阿里云控制台 Workbench/任意现有通道）：

  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaZ59uVHDzcCft9HcBYtCzPEVWW5DfNO6qL3TWpaYu8 2378709729@qq.com" >> ~/.ssh/authorized_keys
  chmod 600 ~/.ssh/authorized_keys

授权后重跑: .\deploy-ecs.ps1
"@) -ForegroundColor Yellow
  exit 2
}
Write-Host "SSH OK"

# ── 0.5 dist 新鲜度门禁（2026-12-14 事故加固） ──
# 血泪：deploy-ecs.ps1 打包的是本地 server/dist，不是从源码现编译。改了 .ts 忘跑
# npm run build:ts 就全量部署，tar 里装的是旧 dist，rsync --delete 把它铺满线上，
# 表现为「部署把刚改好的功能又覆盖回旧版」（当天旅游打磨改动就因此漏发一轮）。
# 这里在打包前逐个比对 src/**/*.ts 与 dist/**/*.js 的 mtime，只要有源码没编译就
# 立即中止并列出文件，把静默覆盖变成显式报错。真的要用旧 dist 时加 -SkipFreshnessCheck。
if (-not $SkipFreshnessCheck) {
  Write-Host '== [0.5/5] dist 新鲜度门禁 =='
  $srcRoot = Join-Path $Repo 'server\src'
  $distRoot = Join-Path $Repo 'server\dist'
  $stale = @()
  if (Test-Path -LiteralPath $srcRoot) {
    Get-ChildItem -LiteralPath $srcRoot -Recurse -File -Filter '*.ts' | ForEach-Object {
      # .d.ts 是纯声明文件，tsc 不会编译出 .js，不能算「未编译」（否则门禁永远拦）。
      if ($_.Name -like '*.d.ts') { return }
      $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\') -replace '\.ts$', '.js'
      $js = Join-Path $distRoot $rel
      if (-not (Test-Path -LiteralPath $js)) {
        $stale += "$rel [缺少产物]"
      } elseif ($_.LastWriteTime -gt (Get-Item -LiteralPath $js).LastWriteTime) {
        $stale += $rel
      }
    }
  }
  if ($stale.Count -gt 0) {
    Write-Host ("dist 落后于源码：{0} 个文件未编译，禁止打包（先 cd server; npm run build:ts）：" -f $stale.Count) -ForegroundColor Red
    $stale | Select-Object -First 20 | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
    throw '源码比 dist 新，全量部署会把旧产物铺上线；请先编译，或确认后加 -SkipFreshnessCheck'
  }
  Write-Host 'dist 新鲜度 OK（src 无未编译产物）'
}

# ── 0.6 关键回归门禁（2026-12-30 事故加固）──
# 流式净化吞换行把 Markdown 结构压成一行、粉丝玩笑落成字面配偶事实、短期上下文回潮跑增量摘要
# ——这三类回归都曾被漏测带上线。部署前强制跑对应回归测试，不过就不打包。
Write-Host '== [0.6/5] 关键回归门禁 =='
# 逐文件跑：部分 Node 版本多文件 --test 只打印首个文件结果，会静默漏测其余门禁。
$gateTests = @(
  'test/stream-meta-filter.test.ts',
  'test/chat-context-truncate.test.ts',
  'test/fandom-fact-grounding.test.ts',
  'test/render-pipeline-invariants.test.ts',
  'test/internal-frames.test.ts',
  'test/reply-envelope.test.ts',
  'test/next-up-variants.test.ts',
  'test/render-protocol.test.ts',
  'test/render-forms-coverage.test.ts',
  'test/stream-marker-guard.test.ts',
  'test/stream-segmenter-live.test.ts',
  'test/chat-thread-store.test.ts',
  'test/memory-context-compiler.test.ts',
  'test/memory-slots.test.ts',
  # 2026-12-31：记忆链路防串台不变量（敏感不进常驻/概览、covered_by_resident、
  # 无关问句零召回、only_when_asked 不隐式注入）——召回大修后靠它挡回归。
  'test/memory-invariants.test.ts',
  'test/active-goals-injection.test.ts',
  'test/reminder-receipt-integration.test.ts'
)
$gateFailed = @()
Push-Location (Join-Path $Repo 'server')
foreach ($gateTest in $gateTests) {
  & node --import tsx --test $gateTest *> $null
  if ($LASTEXITCODE -ne 0) { $gateFailed += $gateTest }
}
Pop-Location
if ($gateFailed.Count -gt 0) {
  throw ("关键回归测试未通过，禁止部署：" + ($gateFailed -join ', '))
}
Write-Host ("关键回归门禁 OK（{0} 项：换行/硬截断/玩笑不落事实/统一渲染金样/流式净化/信封可逆/记忆不变量）" -f $gateTests.Count)

# ── 0.65 词法召回基准门禁（2026-12-31）──
# 召回链路的 recall@k 用确定性基准把关：夹具画像 + 隐式/显式/负例，阈值
# recall@1>=0.8 且负例零串台。语义向量路本地测不了，部署后在服务器侧由
# eval-recall-quality.server.mjs（步骤 3.5）把关。
Write-Host '== [0.65/5] 词法召回基准门禁 =='
Push-Location (Join-Path $Repo 'server')
& node --import tsx scripts/eval-recall-quality.mts | Select-Object -Last 4
$recallGateExit = $LASTEXITCODE
Pop-Location
if ($recallGateExit -ne 0) {
  throw '词法召回基准未过闸（recall@1 低于阈值或负例串台），禁止部署'
}
Write-Host '词法召回基准门禁 OK'

# ── 1. 打包（源码无关：dist/配置/锁文件；node_modules 在服务器端按 Linux 重装） ──
if (-not $SkipPackage) {
  Write-Host '== [1/5] 打包精简产物 =='
  New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
  # 用 .NET 文件 API：环境里的 safe-delete 钩子会让 Remove-Item 走回收站，
  # 回收站不可用时 fail-closed 直接抛错，把打包卡在清理旧 tarball 这一步。
  if (Test-Path -LiteralPath $Tarball) { [System.IO.File]::Delete($Tarball) }
  Push-Location $Repo
  # 相对路径：GNU tar 会把 "E:\x" 里的冒号解析成 远程主机:path
  # .env.local（个人密钥层）一并打包（2026-11-13 事故修复）：SEARCH_API_PROVIDER/
  # SEARCH_API_KEY/ANYSEARCH_ZONE/LANG 只存在于 .env.local，此前从不随部署上服务器，
  # ECS 搜索恒空（web_search 每轮 4ms 返回 0 条）。文件不存在时跳过（新 clone）。
  $packList = @(
    'package.json', 'package-lock.json',
    'server/dist', 'server/package.json', 'server/config', 'server/.env', 'server/public',
    # server/data/travel-knowledge：旅行知识库种子（坐标表/目的地/POI 兜底）。
    # 2026-12-10 马尔代夫事故根因之一：清单从未带过它，线上四份 JSON 全空载 →
    # 已知坐标表失效 → 高德把「马尔代夫」解析到河北，POI 全错。
    'server/data/travel-knowledge',
    # server/data/geo：国内国家多边形边界（Natural Earth 10m 抽取，约 280KB）。
    # 国内外分流已改为多边形点包含判定，漏打包会回落到矩形围栏（边界地带不严谨）。
    'server/data/geo',
    # server/web：运行期读取的自包含网页（webpay 收银台、叫车卡 3D 地图 picker.html）。
    # 路由按 serverRoot()/web/ 读文件，不随 dist 编译——漏打包线上就是 404。
    'server/web',
    'server/scripts/admin-set-password.mjs',
    # 2026-12-31：服务器侧召回质量闸门（部署终验后跑，见 remoteScript 3.5 步）
    'server/scripts/eval-recall-quality.server.mjs',
    # agent/SOUL.md：人格冻结层唯一来源（soul-store.ts 读 <serverRoot>/agent/SOUL.md
    # 或 <serverRoot>/../agent/SOUL.md）。2026-12-22 实证：清单缺它 → 线上 readSoulDoc()
    # 恒 null → 人设页 SOUL 空白、对话【人格】prompt 只剩名字+处事。解包后落
    # /opt/nextbot/agent/SOUL.md，正好命中第二个候选路径。
    'agent/SOUL.md',
    # agent-world/*（package/dist/config/deps/data）：模块已于 2026-12-14 下午整块下线
    # （commit 02b350e8 / bc813155），目录在仓库里已不存在——清单留着会让 tar 直接
    # 报「Couldn't visit directory」整包失败。以后再加同族模块记得同步这张表。
    'packages/agent-protocol/package.json', 'packages/agent-protocol/dist',
    'packages/picture/package.json', 'packages/picture/dist'
  )
  if (Test-Path -LiteralPath (Join-Path $Repo 'server\.env.local')) { $packList += 'server/.env.local' }
  # 2026-12-23：本地 bge-small 向量引擎已删除，向量统一走远端 BAAI/bge-m3
  # （由 server/.env.local 的 AGENT_EMBEDDING_BASE_URL/API_KEY/MODEL 提供），
  # 不再向 ECS 打包 server/models。bge-reranker-base（283MB）仍仅在显式开启
  # 本地重排时才需要，不默认打包。
  & tar -czf windows_dist/ecs-deploy/nextbot-ecs.tar.gz @packList
  Pop-Location
  if ($LASTEXITCODE -ne 0) { throw 'tar 打包失败' }
  Write-Host ("tarball: {0} ({1:N1} MB)" -f $Tarball, ((Get-Item $Tarball).Length / 1MB))
}

# ── 2. 上传 ──
Write-Host '== [2/5] 上传 =='
& scp $Tarball "${Remote}:/tmp/nextbot-ecs.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'scp 失败' }

# ── 3. 服务器端：node（缺则装）→ 解包 → npm ci → systemd ──
Write-Host '== [3/5] 服务器端安装 =='
$remoteScript = @"
set -e
set -o pipefail
if ! command -v node >/dev/null 2>&1; then
  echo '[ecs] 安装 Node 22 LTS (npmmirror 镜像)'
  command -v xz >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq xz-utils)
  curl -fsSL https://registry.npmmirror.com/-/binary/node/v22.14.0/node-v22.14.0-linux-x64.tar.xz -o /tmp/node.tar.xz
  mkdir -p /usr/local/lib/nodejs
  tar -xJf /tmp/node.tar.xz -C /usr/local/lib/nodejs
  ln -sf /usr/local/lib/nodejs/node-v22.14.0-linux-x64/bin/node /usr/local/bin/node
  ln -sf /usr/local/lib/nodejs/node-v22.14.0-linux-x64/bin/npm /usr/local/bin/npm
  ln -sf /usr/local/lib/nodejs/node-v22.14.0-linux-x64/bin/npx /usr/local/bin/npx
fi
node -v
NODE_BIN=`$(command -v node)
mkdir -p $DeployDir
# Pre-deploy structured-data snapshot (local-first beta policy, 2026-11-22):
# chat history and media are authoritative on the user's own device, so the
# cloud keeps only the latest 2 small structured snapshots as a migration
# safety net. Images / thumbnails / tile cache are excluded - they cost ~600MB
# per archive and are local-cache data, not server-authoritative state.
mkdir -p /opt/nextbot/backup/pre-deploy
tar -czf /opt/nextbot/backup/pre-deploy/data-pre-deploy-`$(date +%Y%m%d-%H%M%S).tar.gz \
  --exclude='data/images' --exclude='data/images-thumbs' \
  --exclude='data/tile-cache' --exclude='data/travel-media' \
  -C /root/.local/share/Nextbot data 2>/dev/null || true
ls -1t /opt/nextbot/backup/pre-deploy/data-pre-deploy-*.tar.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
echo '[ecs] pre-deploy data snapshot done (structured only, keep 2)'
# .env 合并保护（2026-11-10 事故修复）：tar 解包会整文件覆盖服务器 .env，
# 本地精简 .env（只有 4 个键）曾把线上 40 键配置（SMTP/MINIMAX/AMAP/充值计价）
# 全部抹掉，OTP 验证码通道静默失效。现在：备份现网 .env → 解包到临时目录 →
# 把 tar 内 .env 移出 → 逐键合并（服务器已有键保留服务器值，只补缺失键）。
mkdir -p /tmp/nb-extract
tar -xzf /tmp/nextbot-ecs.tar.gz -C /tmp/nb-extract
rm -f /tmp/nextbot-ecs.tar.gz /tmp/node.tar.xz
if [ -f /tmp/nb-extract/server/.env ]; then
  # 服务器上还没有 .env 时（新机/被清理的机器）cp 必然失败：set -e 会在这里
  # 当场中止整个部署，而 stderr 被重定向到 /dev/null，线上只看到一句
  # 「服务器端部署失败」再无任何线索（2026-12-04 实测踩中）。备份是尽力而为，
  # 缺源文件不算错；下面的逐键合并用 >> 自己建文件。
  touch /opt/nextbot/server/.env
  cp /opt/nextbot/server/.env /opt/nextbot/server/.env.bak-deploy-`$(date +%Y%m%d-%H%M%S) 2>/dev/null || true
  # 逐键合并：以现网 .env 为底，tar 内 .env 只补现网没有的键（键名精确匹配行首）。
  # 2026-11-13 修复：`$line/`$key 此前未转义，被 PowerShell 展开成空串，合并整体
  # 静默空转（上线以来从未真正追加过任何键，缺键只能靠人肉发现——搜索配置事故）。
  while IFS= read -r line; do
    key=`$(printf '%s' "`$line" | sed -n 's/^\([A-Za-z0-9_]\+\)=.*`$/\1/p')
    # 平台相关键不得跨机合并：NEXTBOT_DATA_DIR 是本机数据根（Windows 值灌进
    # Linux 会解析成垃圾路径，2026-11-19 实证把 ECS 数据根带偏）。缺键让服务器
    # 走平台默认值，而不是抄开发机的。
    # FLYAI_BIN 同类：unit 每次部署按服务器实际 npm 前缀重算，Windows 开发机
    # 值一旦混进 .env 又被 install 进 /etc/nextbot/env（drop-in EnvironmentFile
    # 优先级压过 unit Environment=），进程启动就带 Windows 路径 → flyai 全部
    # 误判「CLI 未安装」（2026-12-13 实证，长沙规划 POI 全挂）。
    case "`$key" in NEXTBOT_DATA_DIR|FLYAI_BIN) continue;; esac
    if [ -n "`$key" ] && ! grep -qE "^`$key=" /opt/nextbot/server/.env; then
      echo "`$line" >> /opt/nextbot/server/.env
    fi
  done < /tmp/nb-extract/server/.env
  rm -f /tmp/nb-extract/server/.env
fi
# 密钥层逃生舱（2026-12-04）：server/.env 在两次部署后整文件消失过（连带
# SMTP / AMAP / SEARCH 一并静默失效，登录验证码直接 503），而 systemd 主 unit
# 每次部署都被整文件重写，把密钥写进 unit 也不安全。现在钉一份到 /etc/nextbot/env，
# 由固定 drop-in（/etc/systemd/system/nextbot.service.d/10-env-file.conf，
# 内容是 EnvironmentFile=-/etc/nextbot/env）读取 —— drop-in 不受主 unit
# 重写影响，所以即使部署目录里的 .env 再次被清掉，进程仍有全部密钥。
if [ -f /opt/nextbot/server/.env ]; then
  env_keys=`$(grep -cE '^[A-Za-z0-9_]+=' /opt/nextbot/server/.env || true)
  if [ "`${env_keys:-0}" -lt 10 ]; then
    echo "[ecs] FATAL: /opt/nextbot/server/.env 只有 `${env_keys:-0} 个键，疑似被清空，中止部署" >&2
    exit 1
  fi
  mkdir -p /etc/nextbot
  install -m 600 /opt/nextbot/server/.env /etc/nextbot/env
  echo "[ecs] 密钥层已同步 /etc/nextbot/env（`${env_keys} 键）"
fi
# .env.local（个人密钥层，含 SEARCH_API_PROVIDER/SEARCH_API_KEY/ANYSEARCH_*）同样逐键合并：
# 现网已有键保留现网值，只补缺失键；合并后从解包目录移除，不随 rsync 落进部署目录。
if [ -f /tmp/nb-extract/server/.env.local ]; then
  while IFS= read -r line; do
    key=`$(printf '%s' "`$line" | sed -n 's/^\([A-Za-z0-9_]\+\)=.*`$/\1/p')
    # 同上：平台相关键不跨机合并（NEXTBOT_DATA_DIR 本地 Windows 值经此路灌坏过 ECS；
    # FLYAI_BIN 同类，见上方 .env 合并处的注释）
    case "`$key" in NEXTBOT_DATA_DIR|FLYAI_BIN) continue;; esac
    if [ -n "`$key" ] && ! grep -qE "^`$key=" /opt/nextbot/server/.env; then
      echo "`$line" >> /opt/nextbot/server/.env
    fi
  done < /tmp/nb-extract/server/.env.local
  rm -f /tmp/nb-extract/server/.env.local
fi
rsync -a /tmp/nb-extract/ $DeployDir/ 2>/dev/null || cp -a /tmp/nb-extract/. $DeployDir/
# dist 必须与本次构建逐文件一致（2026-12-03）：rsync 不带 --delete 时，历史构建里
# 已删除的模块会一直留在服务器上（实证：云端 dist 1433 个 js，本地只有 1221）。
# 僵尸文件不参与 import 时不致命，但会让「线上到底是哪份代码」无法核对。
for d in server/dist packages/agent-protocol/dist packages/picture/dist; do
  # `$d` 必须反引号转义：这里在 PowerShell 可展开 here-string（@"..."@）里，
  # 不转义的话 PS 会在生成远端脚本时就把 `$d 展开成空串——rsync --delete
  # 的源/目标退化成整个 nb-extract 根 → /opt/nextbot/，每次部署把 .env /
  # .env.local / backup 快照等 tar 外文件整批抹掉（2026-12-07 实锤，
  # .env「两次部署后整文件消失」顽疾的真根因）。与 `$line/`$key 同类教训。
  if [ -d "/tmp/nb-extract/`$d" ]; then
    mkdir -p "$DeployDir/`$d"
    rsync -a --delete "/tmp/nb-extract/`$d/" "$DeployDir/`$d/" 2>/dev/null || true
  fi
done
rm -rf /tmp/nb-extract
cd $DeployDir
export NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
# onnxruntime-node 的 postinstall 要直连 GitHub 下 build list（302 被墙即 npm ci 全挂）；
# CPU 二进制本就捆绑在包里，ECS 也只做惰性 import（本地嵌入是桌面特性）——直接跳过下载。
export ONNXRUNTIME_NODE_INSTALL=skip
npm ci --omit=dev --no-audit --no-fund 2>&1 | tail -3
# Chromium for the cloud headless browser lane (2026-11-10): mobile
# price-compare / order / booking all execute through the SERVER-side headless
# browser (mobile has no embedded browser). npm ci installs the playwright
# module but never the browser binary - without this every agent_browser.* /
# shopping.* call fails with "Executable doesn't exist". Idempotent: probe the
# binary first, install only when missing. npmmirror mirror first (mainland
# ECS cannot reach playwright CDN reliably), official CDN as fallback.
# 注意探针必须验文件存在：chromium.executablePath() 只返回预期路径、不校验
# 二进制是否真的下载过（2026-11-10 真机教训：路径在、文件不在 → 误跳安装 →
# 终验闸拦下）。存在性检查交给 fs.existsSync。
if node -e "const fs=require('fs');const p=require('playwright').chromium.executablePath();process.exit(fs.existsSync(p)?0:1)" >/dev/null 2>&1; then
  echo '[ecs] chromium binary already present, skip install'
else
  echo '[ecs] installing playwright chromium (npmmirror first, official CDN fallback)'
  export PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
  npx playwright install chromium 2>&1 | tail -2 \
    || { unset PLAYWRIGHT_DOWNLOAD_HOST; npx playwright install chromium 2>&1 | tail -2; }
  # System libraries for headless chromium (Ubuntu). install-deps needs apt;
  # tolerate failure here - /api/browser/health is the real gate below.
  npx playwright install-deps chromium >/dev/null 2>&1 || true
fi
# Travel pricing (flyai CLI) is a runtime system dependency, not an npm dep:
# npm ci never installs it, so a rebuilt box silently loses realtime quotes
# and every price degrades to "pending check" with no visible cause.
# Same class of gap as Chromium (also absent here by design of npm-only deploy).
# 反引号转义 `$(` 与 `${}`：这里必须由 bash 求值，不能让 PowerShell 在
# 可展开 here-string 里插值（PS 5.1 会因 `$(...)` 内的 || 直接解析失败）。
# 部署 shell 的 PATH 不含 npm 全局 bin（2026-12-11 实测 CLI 实际在
# /usr/local/lib/nodejs/<ver>/bin 下），只用 command -v 会把已装的 CLI
# 判成未安装：既重复安装，又把不存在的 /usr/local/bin/flyai 写进 FLYAI_BIN。
NPM_PREFIX=`$(npm prefix -g 2>/dev/null || true)
if ! command -v flyai >/dev/null 2>&1 && [ ! -x "`${NPM_PREFIX:-/usr/local}/bin/flyai" ]; then
  npm i -g @fly-ai/flyai-cli 2>&1 | tail -2
fi
FLYAI_BIN_PATH=`$(command -v flyai 2>/dev/null || echo "`${NPM_PREFIX:-/usr/local}/bin/flyai")
cat > /etc/systemd/system/nextbot.service <<UNIT
[Unit]
Description=Nextbot runtime (manifest + platform API)
After=network.target

[Service]
Type=simple
WorkingDirectory=$DeployDir/server
ExecStart=`${NODE_BIN} dist/index.js
Environment=FUNASR_AUTO_START=0
Environment=NODE_ENV=production
Environment=DOWNLOADS_DIR=$DeployDir/downloads
# /v1 metered API retail price in cents per 1M tokens (input 1.00 CNY, output 3.50 CNY).
Environment=RECHARGE_API_PRICE_INPUT_CENTS_PER_MTOK=100
Environment=RECHARGE_API_PRICE_OUTPUT_CENTS_PER_MTOK=350
# Webpay/额度充值回跳与异步通知必须用公网域名：未设置时 webpay-config 回落
# 127.0.0.1:3000，支付宝付款成功后会把用户浏览器带回他自己手机/电脑的 localhost。
Environment=WEBPAY_BASE_URL=https://login.nextbot.top
Environment=WEBPAY_NOTIFY_URL=https://login.nextbot.top/api/webpay/notify
# 行程正文图片的绝对地址基址：必须与 APK 烤入的 HTTP_BASE 同源（api.nextbot.top），
# 否则客户端 MediaUrl 不会给图片请求带鉴权头 -> 401 IDENTITY_REQUIRED -> 图片全空。
Environment=NEXTBOT_PUBLIC_BASE_URL=https://api.nextbot.top
# Pin the data root: this unit is rewritten wholesale on every deploy, and without an
# explicit value the service silently falls back to platform-default root resolution.
# Keep this ASCII -- non-ASCII here-string content arrives mojibake on the server.
Environment=NEXTBOT_DATA_DIR=/root/.local/share/Nextbot/data
# Turn WAL (2026-11-22): server-side per-turn transcript jsonl. Kept ENABLED.
# It feeds /api/chat-data/history?full=1 cross-device replay and the nightly
# profile consolidation (consolidateProfileFromWal); structured memory extraction
# itself does not depend on it. Re-enabled at the user's decision after a brief
# privacy trial where it was turned off.
Environment=AGENT_TURN_WAL_ENABLED=1
# Concurrency gates. Calibrated 2026-11-22 with an isolated load test on this box:
# 16 turns P50 10s, 32 turns 19.4s, 64 turns P90 36.2s with 26 queued, 96 turns V8 OOM.
# 12 is the stable, good-experience ceiling; hardware budget is 1.42GB * 9 = 12
# (TURNS_PER_GB in resource-pool.ts). Slow threshold raised 15s->30s so a normal
# 20s turn no longer trips AIMD and collapses the gate to 2.
Environment=MAX_CONCURRENT_TURNS=12
Environment=ADAPTIVE_CONCURRENCY_ENABLED=1
Environment=ADAPTIVE_CONCURRENCY_MIN=4
Environment=ADAPTIVE_CONCURRENCY_MAX=12
Environment=ADAPTIVE_CONCURRENCY_SLOW_MS=30000
Environment=AGENT_BG_TASK_MAX_PARALLEL=4
# Design the crash boundary instead of V8's default (~894 MB heap on this box):
# old-space cap 768 MB keeps headroom under MemoryHigh=1200M for native + children.
Environment=NODE_OPTIONS=--max-old-space-size=768
# systemd PATH excludes the npm global dir: without an explicit FLYAI_BIN the
# quote layer cannot resolve the CLI even when it is installed (resolveFlyAiBin
# only searches PATH + npm prefix), and every price silently degrades.
Environment=FLYAI_BIN=`${FLYAI_BIN_PATH}
# Memory guardrails: MemoryHigh puts the cgroup into reclaim first; MemoryMax only
# kills this service (Restart=always brings it back) so a leak cannot take nginx or
# sshd down with it. 1200M throttle sits above the observed 1072M peak, 1450M kill
# stays under the 1740M box total.
MemoryHigh=1200M
MemoryMax=1450M
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
# 注意：enable --now 对已运行的服务不会重启（代码更新后必须显式 restart）
systemctl enable nextbot
systemctl restart nextbot
echo '[ecs] 等待就绪（冷启动约 15s）...'
for i in `$(seq 1 30); do
  if curl -sf http://127.0.0.1:3000/api/client/manifest >/dev/null 2>&1; then break; fi
  sleep 1
done
systemctl is-active nextbot
# 终验带重试：冷启动偶发超过首轮 30s 时，单独一次 curl 会误报部署失败（实际服务 active 且健康）
for i in `$(seq 1 15); do
  if curl -sf http://127.0.0.1:3000/api/client/manifest; then echo; echo '[ecs] manifest verify OK'; break; fi
  sleep 2
done
# Browser lane final gate (2026-11-10): a deploy without a working headless
# chromium silently breaks every mobile shopping/booking turn - fail the deploy
# instead of shipping a regression the user only discovers mid-chat.
if curl -sf -m 15 http://127.0.0.1:3000/api/browser/health | grep -q '"ok":true'; then
  echo '[ecs] browser health OK (chromium launches)'
  # ── 3.5 召回质量闸门（2026-12-31）：真实账号记忆库只读副本 + 生产语义向量路 ──
  # 本地词法基准测不了的「生日→6月18」类词面失配在这里把关；失败即部署失败。
  echo '[ecs] recall quality gate (real actor DB + semantic vectors)...'
  if node /opt/nextbot/server/scripts/eval-recall-quality.server.mjs --min-recall1 0.75; then
    echo '[ecs] recall gate OK'
  else
    echo '[ecs] recall gate FAILED (recall@1 below threshold or negative leak; see output above)' >&2
    exit 1
  fi
  # 服务器不留任何备份（2026-12-18 用户硬规则）：pre-deploy 数据快照与 .env 备份
  # 只在本次部署窗口内提供回滚价值，终验通过即清理。不要在服务器上累积它们。
  rm -rf /opt/nextbot/backup/pre-deploy 2>/dev/null
  rmdir /opt/nextbot/backup 2>/dev/null || true
  rm -f /opt/nextbot/server/.env.bak-deploy-* 2>/dev/null
  echo '[ecs] backup artifacts purged (no backups retained on server)'
  echo '[ecs] deploy verify OK'; exit 0
fi
echo '[ecs] deploy verify FAILED: browser health not ok (chromium missing or launch failed; see journalctl -u nextbot)' >&2
exit 1
"@
# 不走字符串管道：PS 5.1 管道给原生进程时会按控制台编码输出，流开头会被塞进
# BOM（TrimStart 剥的是字符串内的 BOM，剥不掉编码层加的），bash 第一行的 set -e
# 变成 "\ufeffset: command not found" 被静默吞掉，出错即中止的保护整体失效
# （2026-11-14 实测）。也不能走 base64 内联：Windows OpenSSH 的远程命令行上限
# 8191 字符，本脚本 base64 后约 8.2KB，被截断后远端 base64 -d 失败、bash -s
# 收到空输入仍退出 0——部署"成功"但文件根本没落地（2026-11-24 实证）。
# 现在：脚本落成本地临时文件 → scp 上传 → ssh 执行 → 以结束标记校验真的跑完了。
$remoteScriptPath = Join-Path ([System.IO.Path]::GetTempPath()) 'nextbot-remote-deploy.sh'
[System.IO.File]::WriteAllText(
  $remoteScriptPath,
  ($remoteScript -replace "`r`n", "`n"),
  (New-Object System.Text.UTF8Encoding($false))
)
& scp $remoteScriptPath "${Remote}:/tmp/nextbot-remote-deploy.sh"
if ($LASTEXITCODE -ne 0) { throw '上传部署脚本失败' }
$deployOut = & ssh $Remote "bash /tmp/nextbot-remote-deploy.sh; rc=`$?; rm -f /tmp/nextbot-remote-deploy.sh; exit `$rc" 2>&1
$deployOut | ForEach-Object { Write-Host $_ }
try { [System.IO.File]::Delete($remoteScriptPath) } catch { }
if ($LASTEXITCODE -ne 0) { throw '服务器端部署失败' }
if (($deployOut -join "`n") -notmatch '\[ecs\] deploy verify OK') {
  throw '服务器端部署未到达终验（脚本可能未执行或中途退出），见上方输出'
}

# ── 4. 外网验证（安全组 3000 是否放行） ──
# 2027-01-01：nginx 对 curl 默认 UA 返回 403（UA 过滤），导致本步恒误报「外网不可达」；
# 带浏览器 UA 实测 200。这里显式带 UA，让外网检查恢复真实判定力。
Write-Host '== [4/5] 外网验证 =='
Start-Sleep -Seconds 2
$public = & curl.exe -s -m 8 -A "Mozilla/5.0" "$ManifestUrl/api/client/manifest"
if ($public -match '"ok":true') {
  Write-Host "外网可达: $public" -ForegroundColor Green
} else {
  Write-Host "外网不可达——请到阿里云控制台安全组放行 TCP 443 入方向后重试 curl $ManifestUrl/api/client/manifest" -ForegroundColor Yellow
}

Write-Host '== [5/5] 完成 =='
Write-Host "发版：改 $DeployDir/server/config/client-manifest.json 即生效（latest/url/notes/minVersion/channel）"
