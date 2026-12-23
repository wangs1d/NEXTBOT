# 蓝牙协议速查（BLE GATT / 经典 RFCOMM）

## 1. 常见标准 GATT 服务 UUID

| 服务 | UUID | 用途 |
|---|---|---|
| Generic Access | `1800` | 设备名、外观 |
| Generic Attribute | `1801` | GATT 服务本身 |
| Device Information | `180A` | 型号/固件/厂商 |
| Battery Service | `180F` | 电量，特征 `2A19`（read + notify，1 字节 0-100%） |
| Environmental Sensing | `181A` | 温湿度等传感器 |
| HID | `1812` | 键鼠/遥控 |
| User Data | `181C` | 透传数据 |
| Nordic DFU | `FE59` | 固件升级 |
| 厂商透传（常见） | `FFE0` / `FFF0` | 灯带、BLE 串口模块常用：服务 `FFE0`/`FFF0`，写特征 `FFE1`/`FFF2`/`FFF3` |

常用特征：`2A00` Device Name、`2A29` Manufacturer Name、`2A24` Model Number、`2A26` Firmware Revision、`2A19` Battery Level、`2902` CCCD（订阅开关，bleak 的 `start_notify` 会自动处理）。
16 位 UUID 的完整形式：`0000xxxx-0000-1000-8000-00805f9b34fb`。

## 2. BLE 灯带（ELK-BLEDOM / duoCo / 通用 9 字节协议）

适用：广告名类似 `ELK-BLEDOM*`、`LEDBLE*`、`duoCo_*`，服务 `FFF0`，写特征 `FFF3`（部分型号 `FFE0`/`FFE1` 或 `FFF0`/`FFF2`），通知特征 `FFF4`。
所有包 9 字节，`7E` 开头 `EF` 结尾；不同固件字节略有差异，先用 `info --values` 确认特征，再逐条试写。写入特性多为 write-without-response，**连续两条之间间隔 ≥ 300ms**。

| 动作 | hex（9 字节） |
|---|---|
| 开灯 | `7e 04 04 f0 00 01 ff 00 ef` |
| 关灯 | `7e 04 04 00 00 00 ff 00 ef` |
| 颜色（R,G,B 为 00-FF） | `7e 07 05 03 RR GG BB 10 ef`（旧固件：`7e 00 05 03 RR GG BB 00 ef`） |
| 亮度（XX=00-64） | `7e 04 01 XX 01 ff ff 00 ef`（旧固件：`7e 00 01 XX 00 00 00 00 ef`） |
| 效果速度（XX=00-64） | `7e 04 02 XX ff ff ff 00 ef` |
| 效果模式（XX=模式号，如 06） | `7e 05 03 XX 06 ff ff 00 ef` |
| 色温（warm/cold 00-FF） | `7e 07 05 02 warm cold 10 ef` |

设备是只写的，`notify` 多数只是把命令原样回显，不能用来查询状态。设备休眠或不广播时先唤醒（部分型号需先连一次手机 App）。

## 3. 经典蓝牙串口模块（HC-05 / HC-06 / 兼容模块）

- 配对：默认 PIN `1234`（部分 `0000`）；HC-06 默认名 `HC-06`/`linvor`，HC-05 默认名 `HC-05`。用 `bt.ps1 pair <地址> --pin 1234`，再 `bt.ps1 rfcomm <地址> --text "hello"`（默认走 SPP UUID `00001101-0000-1000-8000-00805f9b34fb`）。
- 默认串口参数：数据模式 9600 8N1；HC-05 的 AT 命令模式 38400 8N1（上电前把 KEY 脚拉高进入）。
- 常见 AT 指令（发送时带 `\r\n`，用 `--text "AT\r\n"`）：`AT`→`OK`；`AT+VERSION`；`AT+NAME<名称>`；`AT+PIN1234`（HC-06）/`AT+PSWD=1234`（HC-05）；`AT+BAUD4`（HC-06，4=9600，8=115200）/`AT+UART=9600,0,0`（HC-05）。
- 波特率由模块端固定，Windows 侧 RFCOMM 直接按字节收发即可。

## 4. 常见 RFCOMM 服务 UUID（`rfcomm --uuid`）

| 服务 | UUID |
|---|---|
| SPP 串口 | `00001101-0000-1000-8000-00805f9b34fb` |
| DUN 拨号 | `00001103-...` |
| HSP 耳机 | `00001108-...` |
| HFP 免提 | `0000111E-...` |
| A2DP 音频 | `0000110D-...` |
| AVRCP 媒体控制 | `0000110E-...` |
| HID | `00001124-...` |
| OBEX 文件 | `00001105-...` / `00001106-...` |

## 5. BLE 广播里的 company ID（`manufacturer_data` 的 key）

| 十进制 | 十六进制 | 厂商 |
|---|---|---|
| 76 | 0x004C | Apple |
| 6 | 0x0006 | Microsoft |
| 117 | 0x0075 | Samsung |
| 224 | 0x00E0 | Google |
| 89 | 0x0059 | Nordic Semiconductor |
| 65535 | 0xFFFF | 测试/未注册 |

服务数据 key 是完整 UUID（如 `0000fdee-...`），可用于识别特定生态（例如 `FDEE` 常见于国内厂商广播）。

## 6. 不具备能力的协议（遇到时向用户说明）

- 米家 / 小米 BLE（MiBeacon 加密广播 + 需绑定密钥）、涂鸦 BLE / BLE Mesh、蓝牙 Mesh（SIG Mesh，需配网密钥）。
- 蓝牙音频输出控制（A2DP/AVRCP 播放控制）：本技能不提供，可在系统层用媒体键。