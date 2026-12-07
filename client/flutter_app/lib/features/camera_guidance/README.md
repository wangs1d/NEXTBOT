# 实时拍摄引导

本轮按“打开即识别、自动构图、实时指导、自动倍率”实现。普通拍摄不需要先选择任务；Agent 的分步计划和参考图叠加继续使用同一取景页。

## 用户可见行为

- 顶部显示识别的类型：人像、美食、动物、静物、花草、风景、建筑。没有可靠结果时显示识别中，不把空画面当作风景。
- 取景区显示浅色目标范围、主体角标、实心点和目标圆环。按照箭头移动镜头，让实心点靠近圆环；风景和建筑显示三分网格与设备水平参考。
- 底部指导卡只呈现一个动作。对齐后显示稳定进度，连续稳定后标绿快门并轻振动。这里的进度表示对齐稳定程度，不是照片审美评分。
- 默认自动调整倍率。先确认主体与位置，再小步调整，同时保护主体宽高；普通自动取景最高 3×，且始终受设备能力限制。风景和建筑回到设备支持的广角范围。
- 点击手动倍率会停止自动控制，点击“自动”恢复。变焦、抖动、丢检和过期结果会撤销就绪状态。快门始终允许用户主动拍摄。
- 保持原有本地保存、原图保留与风格选择；识别和指导不上传相机帧。
- 自由辅助拍照（无拍摄计划，从聊天附件面板进入）：照片只进相册，不回传聊天/Agent；左上角关闭退出，左下角按钮查看本次拍摄。拍给 Agent 的照片走附件面板的「拍照」组件。
- Agent 发起的拍摄计划（带 plan）拍完最后一步向发起方回执张数，不回传图片本身；中途关闭按取消处理。

## 结构与节奏

| 模块 | 职责 |
|---|---|
| `vision/mediapipe_vision_engine.dart` | 独立初始化姿态、物体、场景三个本地模型；前景主体选择；场景分类异步刷新 |
| `vision/frame_pixels.dart` | 在 worker isolate 进行有界 YUV/BGRA 转换和旋转，最长边不超过 384px |
| `auto_composition.dart` | 类别映射、主要主体选择、场景内固定构图目标、有迟滞和限速的倍率策略 |
| `camera_guidance_controller.dart` | 单帧在途、动态节流、类别稳定确认、丢检保留、过期清除、计划约束、稳定判断 |
| `preview_coordinates.dart` | Android 传感器方向补偿；iOS 已旋转的流不重复旋转 |
| `camera_guidance_overlay.dart` / `camera_guidance_painter.dart` | 框与进度插值动画，绘制隔离，按场景选择辅助图形 |
| `camera_coach_card.dart` | 识别、移动、自动变焦、保持、就绪等状态的单动作指导 |
| `horizon_sensor.dart` | 横竖屏重力方向补偿、平放降级、陀螺仪移动信号 |

基准分析间隔 120ms，慢设备自适应降频且不积压帧。物体更新间隔约 300ms，场景分类间隔约 1400ms；这些是调度参数，不等于已测得的 FPS。类别切换需要持续证据 650ms，提示防抖 350ms，短暂丢检保留框 500ms 但立即取消就绪，超过 1000ms 没有结果会清除旧跟踪。默认稳定时长 700ms，计划按各步 `requiredStableMs` 执行。

自动倍率使用 13% 容差区间、450ms 稳定等待、至少 150ms 指令间隔和每步最多 0.075× 的变化。倍率调用串行执行；手动请求优先，拍照会等待当前倍率调用结束。

三个模型通过 `mediapipe_core:bundle_models` 打包到 `assets/mediapipe/`，合计约 36.4 MiB。模型失败彼此独立降级，失败不阻塞手动拍照。

## 验证

在 `client/flutter_app` 中运行：

```powershell
$cameraTests = @(rg --files test -g '*camera_guidance*test.dart')
flutter test --no-pub @cameraTests
flutter analyze --no-pub lib/features/camera_guidance
dart run mediapipe_core:bundle_models --check
flutter build apk --debug --no-pub
```

设置 `CAMERA_GUIDANCE_QA=1` 后运行 `test/camera_guidance_ui_test.dart`，会将实际页面组件和模拟取景背景导出到 `build/camera-guidance-qa/portrait-ui.png`。此图验证 UI 布局，不代表真实相机或模型识别精度。

测试覆盖：倍率收敛/上限/离中心抑制、主要主体选择、类别切换、丢检和断流失效、计划主体与稳定时长、异步旧结果丢弃、YUV/BGRA 步长和旋转、镜像关键点、水平仪、小屏/横屏布局、手动接管，以及识别更新不重建相机预览。

## 实际边界

场景判断依赖本地模型支持的标签，构图来自类别规则；还没有多模态语义审美规划、复杂背景理解、深度机位测量或背景特征复刻。风景/建筑的就绪表示识别结果及设备稳定条件满足，不表示已验证天空地面比例或建筑透视。自动倍率调用平台变焦接口，能否切换物理超广角镜头由设备和相机插件决定。

当前开发环境没有连接手机。需要真机继续测量模型准确率、持续预览 FPS、端到端延迟、发热、相机实际倍率平滑度，以及 Android/iOS 前后镜头坐标。不能仅凭单元测试和 APK 构建宣称达到 30 FPS 或真机验收完成。

2026-12-04 本轮验证：71 项相机相关测试通过；相机模块及相关测试静态检查通过；三个模型打包校验通过；Android debug APK 构建成功。全项目静态检查还存在相机模块之外的既有 lint 提示和警告，因此不声称全项目检查零问题。

设计参考：[Doka](https://apps.apple.com/cn/app/id6751240418) 的目标引导、[Slay](https://apps.apple.com/us/app/id6807513456) 的到位反馈、[KAIM](https://apps.apple.com/us/app/id6821210947) 的自动取景流程；继续保留参考叠加与计划姿势指导，适配 CamPose/Superpose 这类参考辅助的使用方式。
