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
    DigitalHumanAvatarStore.instance.fallbackSourcePath
        .addListener(_ensureCutout);
    DigitalHumanAvatarStore.instance.cutoutVersion.addListener(_onCutoutVersion);
    _ensureCutout();
  }

  void _ensureCutout() {
    unawaited(DigitalHumanLocalMatte.ensure());
  }

  /// cutout 内容版本变化（同一路径被服务端抠图覆盖）→ 重建静态层。
  void _onCutoutVersion() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    DigitalHumanAvatarStore.instance.path.removeListener(_ensureCutout);
    DigitalHumanAvatarStore.instance.fallbackSourcePath
        .removeListener(_ensureCutout);
    DigitalHumanAvatarStore.instance.cutoutVersion
        .removeListener(_onCutoutVersion);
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
                    if (!widget.showBase) {
                      // 裸展示：不带任何底座/框，只有人物本体（实时帧 + 静态兜底）。
                      final Widget bare = _staticLayer(
                        liveActive: liveActive,
                        child: _staticFallback(
                          width: _imageWidth,
                          height: _imageHeight,
                          cutoutPath: cutoutPath,
                          historyCutoutPath: historyCutout,
                          customPath: customPath,
                        ),
                      );
                      return SizedBox(
                        width: _imageWidth,
                        height: _imageHeight,
                        child: Stack(
                          fit: StackFit.expand,
                          children: <Widget>[
                            // 实时数字人（会动）：本地推流铺在静态层之下，静态层
                            // 在首帧真正可显示后淡出（见 [_staticLayer]）。
                            if (DigitalHumanRtcView.globallyEnabled)
                              DigitalHumanRtcView(
                                fit: BoxFit.cover,
                                alignment: Alignment.topCenter,
                                liveActive: _liveActive,
                              ),
                            Center(child: bare),
                          ],
                        ),
                      );
                    }

                    // 圆内人物：宽 = 圆直径，高按 683:900 等比放大、顶对齐，
                    // 超出圆底的部分被 ClipOval 裁掉 → 头顶贴圆顶、人物收在框内。
                    final Widget character = _staticLayer(
                      liveActive: liveActive,
                      child: _staticFallback(
                        width: widget.circleSize,
                        height: widget.circleSize * 900.0 / 683.0,
                        cutoutPath: cutoutPath,
                        historyCutoutPath: historyCutout,
                        customPath: customPath,
                        alignment: Alignment.topCenter,
                      ),
                    );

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
                              // 实时数字人（会动）：铺在静态层之下，静态层最后淡出。
                              if (DigitalHumanRtcView.globallyEnabled)
                                Positioned.fill(
                                  child: DigitalHumanRtcView(
                                    fit: BoxFit.cover,
                                    alignment: Alignment.topCenter,
                                    liveActive: _liveActive,
                                  ),
                                ),
                              Align(
                                alignment: Alignment.topCenter,
                                child: character,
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
                            child: overflowCharacter(
                              liveActive,
                              cutoutPath,
                              historyCutout,
                            ),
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

  /// 静态层淡入淡出（2026-12-06 用户要求「平滑过渡」）。
  ///
  /// 实时层真正出帧之前静态层保持可见；首帧就绪后淡出，断流后淡入。
  /// 之前是硬切：连接一建立静态图就被撤掉，蒙版/首帧还没到，圆框里只剩
  /// 背景（用户看到的「中间一个黑影」），再突然出现实时形象。
  static const Duration _fadeDuration = Duration(milliseconds: 260);

  Widget _staticLayer({required bool liveActive, required Widget child}) {
    return AnimatedOpacity(
      opacity: liveActive ? 0.0 : 1.0,
      duration: _fadeDuration,
      curve: Curves.easeOut,
      child: child,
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
  /// 换图统一走 [AnimatedSwitcher] 淡入淡出：端上抠图落盘 / 服务端 cutout
  /// 覆盖时不会先空一帧再跳新图（那一下也会被看成黑影）。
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
    final String? path =
        _staticPath(cutoutPath, historyCutoutPath, customPath);
    // 服务端 cutout 覆盖端上 cutout 时路径不变，用版本号让 Image 换 key，
    // 配合 store 里的图片缓存 evict 真正重新解码；原图路径不受影响。
    final int revision = path != null &&
            (path == cutoutPath ||
                path == historyCutoutPath ||
                path ==
                    DigitalHumanAvatarStore.instance.localCutoutPath.value)
        ? DigitalHumanAvatarStore.instance.cutoutRevision
        : 0;
    return AnimatedSwitcher(
      duration: _fadeDuration,
      switchInCurve: Curves.easeOut,
      switchOutCurve: Curves.easeIn,
      child: path == null
          ? const SizedBox.expand()
          : Image.file(
              File(path),
              key: ValueKey<String>("$path#$revision"),
              width: width,
              height: height,
              fit: BoxFit.cover,
              alignment: alignment,
              // 同一路径的文件被重写（服务端 cutout 覆盖端上 cutout）时，
              // 先保留旧画面直到新图解码完成，避免中途空帧。
              gaplessPlayback: true,
              filterQuality: FilterQuality.high,
              errorBuilder: (_, __, ___) => const SizedBox.shrink(),
            ),
    );
  }

  /// 静态层当前该显示的路径（2026-12-07 重排优先级）：
  ///
  /// - 服务没开（实时层不挂载、无同构图诉求）：优先**端上高清抠图**——
  ///   服务端 cutout 是 512×512 渲染帧抠的，电脑端大面板放大后很糊
  ///   （用户反馈）；端上版是 1024 全图，清晰度高一个档次。
  /// - 服务开了：优先服务端 cutout（与实时层同构图，衔接零跳变）；
  ///   服务端版还没拉到时端上高清版也比原图强。
  /// - 再退：历史抠图 → 原图（端上抠好自动切走）→ null。
  String? _staticPath(
    String? cutoutPath,
    String? historyCutoutPath,
    String? customPath,
  ) {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    final String? local = store.localCutoutPath.value;
    final bool liveConfigured = DigitalHumanRtcView.globallyEnabled;
    final bool hasLocal = local != null && File(local).existsSync();
    if (!liveConfigured && hasLocal) return local;
    if (cutoutPath != null && File(cutoutPath).existsSync()) return cutoutPath;
    if (hasLocal) return local;
    if (historyCutoutPath != null && File(historyCutoutPath).existsSync()) {
      return historyCutoutPath;
    }
    // 原图过渡：当前头像优先，其次最近一张历史原图。先让头像出来，
    // 抠图结果落盘后 store 推送新的 cutoutPath，这里自动切走。
    final String? rawPath = customPath ?? store.fallbackSourcePath.value;
    if (rawPath != null && File(rawPath).existsSync()) return rawPath;
    return null;
  }

  /// 越框模式的人物：实时流在底层（会动、透明背景），静态层在上层淡出。
  Widget overflowCharacter(
    bool liveActive,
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
    final Widget staticFallback = _staticLayer(
      liveActive: liveActive,
      child: _staticFallback(
        width: _imageWidth,
        height: _imageHeight,
        cutoutPath: cutoutPath,
        historyCutoutPath: historyCutoutPath,
        customPath: DigitalHumanAvatarStore.instance.currentPath,
      ),
    );
    return SizedBox(
      width: _imageWidth,
      height: _imageHeight,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          live,
          Center(child: staticFallback),
        ],
      ),
    );
  }
}
