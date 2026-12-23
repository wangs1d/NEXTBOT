---
name: bluetooth-control
description: 用 Windows 本机蓝牙适配器扫描附近蓝牙设备、连接并控制它们：BLE GATT 读写/订阅通知（智能灯带、传感器、Beacon、可穿戴等）以及经典蓝牙配对与 RFCOMM/SPP 串口收发（HC-05/HC-06 等蓝牙串口模块、单片机）。当用户要求“扫描/找一下附近的蓝牙设备”“连接某个蓝牙设备”“用蓝牙开关灯/调颜色/调亮度”“给蓝牙设备发送指令/读取数据”“配对蓝牙串口模块”“查看已配对的蓝牙设备”时使用本技能。
---

# Bluetooth Control (Windows)

本技能位于 NextBot 项目 `.agents/skills/bluetooth-control/`。NextBot 里模型不直接调脚本，而是走复合工具 `bluetooth`（`server/src/tools/capability-modules/bluetooth/`），它把下面的命令一一映射为 `action`（`scan/paired/info/read/write/notify/pair/unpair/rfcomm/alias/aliases/forget/presets/run`）。本文件是脚本层说明，供排查和独立使用。

所有操作通过 `scripts/bt.ps1`（自动挑选装有依赖的 Python，再执行 `scripts/bt.py`）。
下文命令里的 `<skill>` 指本 SKILL.md 所在目录（绝对路径）。命令统一输出一个 JSON 对象，用 `ok` 字段判断成败；失败时 `error` 字段给出原因和下一步提示。
状态文件（`aliases.json` / `presets.json`）默认在 `<skill>/data/`；设置环境变量 `BT_DATA_DIR=<目录>` 可重定向（NextBot 指向 `<数据根>/bluetooth`）。

```powershell
& "<skill>\scripts\bt.ps1" scan
```

如果 wrapper 报 `dependencies are not installed`，先装一次依赖：

```powershell
py -3.11 -m pip install -r "<skill>\scripts\requirements.txt"
```

（`scripts/bt.ps1` 依次尝试 `BT_PYTHON` 环境变量、`py -3.11`、`py`、`python`、`python3` 中第一个装有 `bleak` + `winrt` 的解释器。）

## 标准工作流

1. **扫描**：`scan --timeout 8`（BLE，默认）。经典蓝牙用 `scan --transport classic`，两种一起用 `--transport both`。已配对设备用 `paired`。
2. **记别名**（推荐，后续命令可直接用别名代替地址）：`alias 客厅灯带 AA:BB:CC:DD:EE:FF`。别名保存在 `data/aliases.json`。
3. **摸清设备能力**：`info 客厅灯带 --values` → 返回全部 service / characteristic、属性（read / write / write-without-response / notify / indicate）以及可读特性的当前值。
4. **控制**：
   - 写：`write 客厅灯带 fff3 --hex "7e0404f00001ff00ef"`（或 `--text "ON"`，无响应写加 `--no-response`）
   - 读：`read 客厅灯带 ffe2`
   - 订阅通知：`notify 客厅灯带 fff4 --duration 5`
5. **经典蓝牙串口（SPP）**：
   - `pair HC-05地址 --pin 1234`（配对，PIN 常用 1234 / 0000）
   - `rfcomm 地址 --text "LED_ON"` 或 `--hex 0102ff`（默认走 SPP UUID `00001101-0000-1000-8000-00805f9b34fb`；`--listen 5` 持续监听，`--read-timeout 2` 单次读超时）
6. **沉淀常用指令为 preset**：编辑 `<skill>/data/presets.json` 后 `run <name>` 一次完成“连接 → 写 → 读/通知”。

## 命令速查

| 命令 | 作用 | 关键参数 |
|---|---|---|
| `scan` | 扫描附近蓝牙 | `--transport ble\|classic\|both` `--timeout 8` `--named` |
| `paired` | 列出系统已配对设备（经典+BLE） | |
| `info <目标>` | 连接并列出 GATT 服务/特征 | `--values` 顺带读取可读值 `--timeout 12` |
| `read <目标> <特征>` | 读 GATT 特征 | `--timeout 12` |
| `write <目标> <特征> --hex/--text` | 写 GATT 特征 | `--no-response` 强制无响应写 |
| `notify <目标> <特征>` | 订阅通知 N 秒 | `--duration 10` |
| `pair <目标>` | 配对经典蓝牙设备 | `--pin 1234` `--timeout 30` |
| `unpair <目标>` | 取消配对（破坏性，仅在用户明确要求时用） | |
| `rfcomm <目标>` | 经典蓝牙 RFCOMM/SPP 收发字节 | `--uuid` `--hex/--text` `--listen 5` `--read-timeout 2` |
| `alias <别名> <地址>` / `aliases` / `forget <别名>` | 管理设备别名 | |
| `presets` / `run <预设名>` | 列出 / 执行预设指令序列 | `--timeout 12` |

`<目标>` 可以是 MAC 地址（`AA:BB:CC:DD:EE:FF`）或已保存的别名。
`<特征>` 支持短 UUID（`ffe1`、`ff01`）、完整 UUID，或 `服务UUID/特征UUID`（`ffe0/ffe1`，当同一 UUID 出现在多个服务里时必须用这种写法）。

## 预设（presets）

`<skill>/data/presets.json` 结构：

```json
{
  "light_on": {
    "desc": "客厅灯带开灯",
    "device": "客厅灯带",
    "steps": [
      { "write": "fff3", "hex": "7e0404f00001ff00ef", "wait": 0.3 },
      { "notify": "fff4", "duration": 1.5 }
    ]
  }
}
```

`steps` 支持：`write`（配 `hex` 或 `text`，可带 `wait` 秒、`response` 布尔）、`read`、`notify`（配 `duration`）、`wait`。`run` 只处理 BLE 设备；经典蓝牙直接用 `rfcomm`。

## 控制未知设备时

- 先 `info <目标> --values`，从特征属性判断可写/可读/可通知的特征。
- 常见设备（BLE 灯带、串口模块、电池/环境传感服务等）的 UUID 和 hex 指令见 `references/protocols.md`。
- 没有现成协议时：对候选可写特征发送短探测包并立刻 `notify` 观察回包；**每条指令之间间隔 ≥ 0.3 秒**（不少灯带控制器会丢掉过快到达的指令）。
- 设备只广播不响应时，用 `scan` 的 `manufacturer_data` / `service_data` 识别厂商（见 protocols.md 的 company ID 表）。

## 限制与注意事项

- 仅支持 Windows（依赖 WinRT + bleak）；需要本机蓝牙适配器已开启。
- 只能控制**明文 GATT 或 RFCOMM** 设备。米家 BLE、涂鸦 BLE Mesh、蓝牙 Mesh 等加密私有协议需要厂商密钥/网关，不在本技能能力内（如遇到，向用户说明）。
- 同一时刻一个 BLE 设备通常只能被一个主机连接：手机 App 还连着时先断开手机。
- 读写报 `Insufficient authentication / encryption`：该特征需要配对加密。经典设备用 `pair`；BLE 设备请让用户在 Windows 设置 → 蓝牙和其他设备里配对。
- `unpair` 会删除系统配对关系，非用户明确要求不要调用；`pair` 可能弹出系统配对确认，需要用户配合。
- 连接超时先确认设备已上电、在附近（RSSI 优于 -80）、没被别的设备占用，再重试。