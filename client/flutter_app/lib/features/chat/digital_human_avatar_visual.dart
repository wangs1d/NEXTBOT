import "dart:async";
import "dart:io";
import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "../../core/services/digital_human_avatar_store.dart";
import "../../core/services/digital_human_local_matte.dart";
import "digital_human_rtc_view.dart";

/// 数字人形象：WebSocket 实时帧渲染（会动），底层保留静态抠图做未连接兜底。
///
/// 实时画面来自本地 avatar-talk-service 的 `/ws` 逐帧推流（空闲微动呼吸帧），
/// 不嵌浏览器/WebView。人物源图 683:900（兜底）与引擎输出同比例。
/// 默认 `clipInsideCircle: true`：人物收在圆形虚化底座内（顶对齐、圆形裁剪）；
/// 传 false 时保留越框效果。`showBase: false` 为右面板裸展示。
///
/// 分层规则（2026-11-28 背景透明化）：实时帧带 alpha 背景，**静态层必须只在
/// 实时流无帧时兜底显示**——否则静态图的背景会从实时层的透明区域透出来。
class DigitalHumanAvatarVisual extends StatefulWidget {
  const DigitalHumanAvatarVisual({
    super.key,
    required this.circleSize,
    this.headOverflow = 30,
    this.blur = 6,
    this.showBase = true,
    this.clipInsideCircle = true,
  });

  /// 圆形底座直径；`showBase == false` 时作为人物显示高度使用。
  final double circleSize;

  /// 头部越过圆圈上沿的高度（仅 `clipInsideCircle == false` 时生效）。
  final double headOverflow;

  final double blur;

  /// 是否渲染圆形虚化底座。右面板裸展示时传 false，只渲染人物本体。
  final bool showBase;

  /// 人物是否收在圆框内（圆形裁剪、顶对齐）。false 时头部越出圆圈上沿。
  final bool clipInsideCircle;

  @override
  State<DigitalHumanAvatarVisual> createState() =>
      _DigitalHumanAvatarVisualState();
}

class _DigitalHumanAvatarVisualState extends State<DigitalHumanAvatarVisual> {
  /// 实时流是否有帧在画：true 时隐藏静态兜底层（透明背景会透出它）。
  final ValueNotifier<bool> _liveActive = ValueNotifier<bool>(false);

  // 人物源图 683:900，底边对齐圆圈底 → 图高 = 圆圈直径 + 越框高度。
  double get _imageHeight => widget.circleSize + widget.headOverflow;
  double get _imageWidth => _imageHeight * 683.0 / 900.0;

  @override
  void initState() {
    super.initState();
    // 端上抠图兜底（2026-12-05 手机端）：登录页只在前台登录那一次触发抠图，
    // 之后换头像 / 服务离线时换的图 / 装的是不含抠图逻辑的旧包，都不会自动补。
    // 头像组件一出现就补一次；store 的当前头像或历史原图变化时再补——
    // 静态层显示原图的时间窗口尽量短（抠好落盘后 store 通知自动换成 cutout）。
    DigitalHumanAvatarStore.instance.path.addListener(_ensureCutout);
    DigitalHumanAvatarStore.instance.fallbackSourcePath.addListener(_ensureCutout);
    _ensureCutout();
  }

  void _ensureCutout() {
    unawaited(DigitalHumanLocalMatte.ensure());
  }

  @override
  void dispose() {
    DigitalHumanAvatarStore.instance.path.removeListener(_ensureCutout);
    DigitalHumanAvatarStore.instance.fallbackSourcePath
        .removeListener(_ensureCutout);
    _liveActive.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<String?>(
      valueListenable: DigitalHumanAvatarStore.instance.path,
      builder: (BuildContext context, String? customPath, _) {
        final bool dark = Theme.of(context).brightness == Brightness.dark;

        // 抠好的透明 cutout（渲染帧 × 蒙版，与实时层同构图）：静态兜底优先
        // 显示它，面板打开瞬间不再闪"未抠图原图"的白底。
        return ValueListenableBuilder<String?>(
          valueListenable: DigitalHumanAvatarStore.instance.cutoutPath,
          builder: (BuildContext context, String? cutoutPath, _) {
            // 更换历史里最新的抠图素材（2026-12-04 定调）：当前头像还没抠
            // 好（服务离线时换的头像）时用它兜底——素材都在本地，服务开
            // 不开都能显示同一个场景，只是不动而已。
            return ValueListenableBuilder<String?>(
              valueListenable:
                  DigitalHumanAvatarStore.instance.fallbackCutoutPath,
              builder: (BuildContext context, String? historyCutout, _) {
                return ValueListenableBuilder<bool>(
                  valueListenable: _liveActive,
                  builder: (BuildContext context, bool liveActive, _) {
                    final bool showStatic = !liveActive;

                    if (!widget.showBase) {
                      // 裸展示：不带任何底座/框，只有人物本体（实时帧 + 静态兜底）。
                      final Widget bare = showStatic
                          ? _staticFallback(
                              width: _imageWidth,
                              height: _imageHeight,
                              cutoutPath: cutoutPath,
                              historyCutoutPath: historyCutout,
                              customPath: customPath,
                            )
                          : const SizedBox.expand();
                      return SizedBox(
                        width: _imageWidth,
                        height: _imageHeight,
                        child: Stack(
                          fit: StackFit.expand,
                          children: <Widget>[
                            Center(child: bare),
                            // 实时数字人（会动）：本地推流始终盖在静态层之上（自定义
                            // 头像也会经服务重建进推流），断流/无服务时静态层兜底。
                            if (DigitalHumanRtcView.globallyEnabled)
                              DigitalHumanRtcView(
                                fit: BoxFit.cover,
                                alignment: Alignment.topCenter,
                                liveActive: _liveActive,
                              ),
                          ],
                        ),
                      );
                    }

                    // 圆内人物：宽 = 圆直径，高按 683:900 等比放大、顶对齐，
                    // 超出圆底的部分被 ClipOval 裁掉 → 头顶贴圆顶、人物收在框内。
                    final Widget character = showStatic
                        ? _staticFallback(
                            width: widget.circleSize,
                            height: widget.circleSize * 900.0 / 683.0,
                            cutoutPath: cutoutPath,
                            historyCutoutPath: historyCutout,
                            customPath: customPath,
                            alignment: Alignment.topCenter,
                          )
                        : const SizedBox.expand();

            if (widget.clipInsideCircle) {
              // 人物收在圆框中：圆形虚化底座 + 顶对齐人物，整体圆形裁剪。
              return SizedBox(
                width: widget.circleSize,
                height: widget.circleSize,
                child: ClipOval(
                  clipBehavior: Clip.antiAlias,
                  child: Stack(
                    fit: StackFit.expand,
                    children: <Widget>[
                      // 圆形虚化底座：背景虚化融进聊天背景，无硬边框。
                      BackdropFilter(
                        filter: ImageFilter.blur(
                            sigmaX: widget.blur, sigmaY: widget.blur),
                        child: ColoredBox(
                          color: dark
                              ? const Color(0x14FFFFFF)
                              : const Color(0x0A000000),
                        ),
                      ),
                      Align(
                        alignment: Alignment.topCenter,
                        child: character,
                      ),
                      // 实时数字人（会动）：本地推流始终盖在静态层之上。
                      if (DigitalHumanRtcView.globallyEnabled)
                        Positioned.fill(
                          child: DigitalHumanRtcView(
                            fit: BoxFit.cover,
                            alignment: Alignment.topCenter,
                            liveActive: _liveActive,
                          ),
                        ),
                    ],
                  ),
                ),
              );
            }

            // 越框模式：人物头部越过圆圈上沿，底边落在圆圈内。
            final double width = _imageWidth > widget.circleSize
                ? _imageWidth
                : widget.circleSize;
            return SizedBox(
              width: width,
              height: widget.circleSize,
              child: Stack(
                clipBehavior: Clip.none,
                alignment: Alignment.topCenter,
                children: <Widget>[
                  Positioned(
                    top: 0,
                    child: SizedBox(
                      width: widget.circleSize,
                      height: widget.circleSize,
                      child: ClipOval(
                        clipBehavior: Clip.antiAlias,
                        child: BackdropFilter(
                          filter: ImageFilter.blur(
                              sigmaX: widget.blur, sigmaY: widget.blur),
                          child: ColoredBox(
                            color: dark
                                ? const Color(0x14FFFFFF)
                                : const Color(0x0A000000),
                          ),
                        ),
                      ),
                    ),
                  ),
                  Positioned(
                    top: -widget.headOverflow,
                    child: overflowCharacter(showStatic, cutoutPath, historyCutout),
                  ),
                ],
              ),
            );
                  },
                );
              },
            );
          },
        );
      },
    );
  }

  /// 静态兜底图（2026-12-05 用户定调：只用本地历史头像，不内置人物图）。
  ///
  /// 顺序（2026-12-05 第二次定调：头像必须先出来，不能为了等抠图留空）：
  /// 1. 当前头像抠好的透明 cutout（首选，与实时层同构图，打开面板零跳变）；
  /// 2. 最近一张历史头像的**真 cutout**；
  /// 3. 当前/历史原图——先上屏，端上抠好后自动无缝替换成 cutout；
  /// 4. 都没有 → 空态（等用户设置头像或服务同步）。
  ///
  /// 原图只作为「立刻可见」的过渡：本地抠图通常几百毫秒内完成，cutout
  /// 落盘后 store 会通知重建，用户几乎看不到白底过程。
  ///
  /// 历史素材全部保存在本机（`avatar-history/` + 按哈希常驻的 cutout），
  /// 数字人服务没开也能显示用户自己的头像，只是不会动。
  Widget _staticFallback({
    required double width,
    required double height,
    required String? cutoutPath,
    required String? historyCutoutPath,
    required String? customPath,
    Alignment alignment = Alignment.center,
  }) {
    final File? cutoutFile = cutoutPath == null ? null : File(cutoutPath);
    if (cutoutFile != null && cutoutFile.existsSync()) {
      return Image.file(
        cutoutFile,
        width: width,
        height: height,
        fit: BoxFit.cover,
        alignment: alignment,
        filterQuality: FilterQuality.high,
        errorBuilder: (_, __, ___) => const SizedBox.shrink(),
      );
    }
    final File? historyFile =
        historyCutoutPath == null ? null : File(historyCutoutPath);
    if (historyFile != null && historyFile.existsSync()) {
      return Image.file(
        historyFile,
        width: width,
        height: height,
        fit: BoxFit.cover,
        alignment: alignment,
        filterQuality: FilterQuality.high,
        errorBuilder: (_, __, ___) => const SizedBox.shrink(),
      );
    }
    // 原图过渡：当前头像优先，其次最近一张历史原图。先让头像出来，
    // 抠图结果落盘后 store 推送新的 cutoutPath，这里自动切走。
    final String? rawPath =
        customPath ?? DigitalHumanAvatarStore.instance.fallbackSourcePath.value;
    final File? rawFile = rawPath == null ? null : File(rawPath);
    if (rawFile != null && rawFile.existsSync()) {
      return Image.file(
        rawFile,
        width: width,
        height: height,
        fit: BoxFit.cover,
        alignment: alignment,
        filterQuality: FilterQuality.high,
        errorBuilder: (_, __, ___) => const SizedBox.shrink(),
      );
    }
    return const SizedBox.expand();
  }

  /// 越框模式的人物：实时流优先（会动、透明背景），静态层兜底。
  Widget overflowCharacter(
    bool showStatic,
    String? cutoutPath,
    String? historyCutoutPath,
  ) {
    final Widget live = DigitalHumanRtcView.globallyEnabled
        ? SizedBox(
            width: _imageWidth,
            height: _imageHeight,
            child: DigitalHumanRtcView(
              fit: BoxFit.cover,
              alignment: Alignment.topCenter,
              liveActive: _liveActive,
            ),
          )
        : const SizedBox.expand();
    final Widget staticFallback = !showStatic
        ? const SizedBox.expand()
        : _staticFallback(
            width: _imageWidth,
            height: _imageHeight,
            cutoutPath: cutoutPath,
            historyCutoutPath: historyCutoutPath,
            customPath: DigitalHumanAvatarStore.instance.currentPath,
          );
    return SizedBox(
      width: _imageWidth,
      height: _imageHeight,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          Center(child: staticFallback),
          live,
        ],
      ),
    );
  }
}
