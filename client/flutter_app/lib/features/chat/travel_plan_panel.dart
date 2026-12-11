import "dart:async";

import "package:flutter/material.dart";
import "package:webview_windows/webview_windows.dart";

import "../../core/theme/app_theme.dart";
import "../../core/utils/agent_result_parser.dart";
import "travel_plan_models.dart";
import "travel_web_panel_controller.dart";
import "travel_web_panel_host.dart";

// ═══════════════════════════════════════════════════════════════════
// 行程规划界面（整页 WebView 面板）。
//
// 整页 WebView 承载面板（地图 + 天数栏 + 详情卡同一网页，
// 经 TravelWebPanelController 桥接）。行程规划的完整界面已迁移至
// server 的 /travel-map 浏览器页面；此处仅为应用内兜底壳。
//
// 桥接只剩真实事件：ready / close / 窗口动作（desktop.html 只发这三种）。
// 旧的路线规划桥（planRoute/drawRoute/showRouteCard）已随网页端自算
// 路网（/travel-route）退役删除。
// ═══════════════════════════════════════════════════════════════════


/// 行程规划面板入口。
///
/// [plan] 为渲染数据（`TravelPlanData`）；聊天卡片等持有 AgentResultData
/// 的调用方经 [TravelPlanFullscreenPage]（内部转换）进入，
/// 行程归档等已有 TravelPlanData 的调用方直接传 [plan]。
class TravelPlanPanel extends StatefulWidget {
  const TravelPlanPanel({
    super.key,
    required this.plan,
    this.fullscreen = false,
    this.onClose,
    this.onWindowAction,
  });

  final TravelPlanData plan;

  /// 是否为全屏模式（全屏页时隐藏内部全屏入口）。
  final bool fullscreen;

  /// 关闭回调（宿主容器需要内部关闭按钮时传入；全屏页自身有返回键）。
  final VoidCallback? onClose;

  /// 页面自绘标题栏的窗口动作回调（'windowDrag' | 'minimize' | 'maximize'）。
  ///
  /// 只有行程独立窗口（无边框窗口）会传：页面标题栏就是窗口标题栏，
  /// 拖动/最小化/最大化都经桥回宿主执行。应用内兜底面板不传 → 静默忽略。
  final void Function(String action)? onWindowAction;

  @override
  State<TravelPlanPanel> createState() => _TravelPlanPanelState();
}

class _TravelPlanPanelState extends State<TravelPlanPanel> {
  @override
  Widget build(BuildContext context) {
    return _WebTravelPanel(
      plan: widget.plan,
      fullscreen: widget.fullscreen,
      onClose: widget.onClose,
      onWindowAction: widget.onWindowAction,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════
// WebView 整页面板（Windows）
// ═══════════════════════════════════════════════════════════════════

class _WebTravelPanel extends StatefulWidget {
  const _WebTravelPanel({
    required this.plan,
    this.fullscreen = false,
    this.onClose,
    this.onWindowAction,
  });

  final TravelPlanData plan;
  final bool fullscreen;
  final VoidCallback? onClose;
  final void Function(String action)? onWindowAction;

  @override
  State<_WebTravelPanel> createState() => _WebTravelPanelState();
}

class _WebTravelPanelState extends State<_WebTravelPanel> {
  late final TravelPlanData _plan = widget.plan;

  /// 面板与全屏页共用进程级 WebView 宿主（单例，App 启动即预加载）：
  /// 打开面板 / 进出全屏复用同一纹理，地图不再重新加载。
  TravelWebPanelController get _controller => TravelWebPanelHost.instance.controller;

  @override
  void initState() {
    super.initState();
    // 主题对齐：同步当前变体并监听热切换（网页令牌组 + 地图底图明暗）
    AppThemeController.instance.addListener(_onThemeChanged);
    unawaited(TravelWebPanelHost.instance.ensureStarted().then((_) {
      if (!mounted) return;
      _bindController();
      _syncTheme();
      _pushPlan();
    }));
  }

  @override
  void dispose() {
    AppThemeController.instance.removeListener(_onThemeChanged);
    _unbindController(); // 共享宿主不 detach（生命周期 = App）
    super.dispose();
  }

  void _onThemeChanged() {
    if (!mounted) return;
    _syncTheme();
  }

  void _syncTheme() {
    _controller.setTheme(AppThemeController.instance.value.name);
  }

  /// 绑定网页 → Dart 事件回调（WebView 挂载点切换后需重新绑定）。
  void _bindController() {
    final TravelWebPanelController c = _controller;
    c.onReady = _onWebReady;
    c.onClose = () => widget.onClose?.call();
    c.onWindowAction = widget.onWindowAction;
  }

  /// 仅解绑属于自己的回调（不同 State 实例的方法 tearoff 不相等，互不误伤）。
  /// onClose 闭包无法比较，交由下一个挂载点绑定时覆盖。
  void _unbindController() {
    final TravelWebPanelController c = _controller;
    if (c.onReady == _onWebReady) c.onReady = null;
    // onWindowAction 来自宿主（tearoff 由下一个挂载点覆盖），此处不动
  }

  /// 下发当前行程载荷（共享 WebView 未就绪时由控制器排队，就绪后自动送达）。
  void _pushPlan() {
    _controller.loadPlan(TravelWebPanelPayload.build(
      _plan,
      fullscreen: widget.fullscreen,
      closable: widget.onClose != null,
    ));
  }

  void _onWebReady() {
    _pushPlan();
  }

  @override
  Widget build(BuildContext context) {
    return const _WebPanelView();
  }
}

/// 共享 WebView 宿主的挂载点：等待初始化完成后渲染同一纹理。
class _WebPanelView extends StatelessWidget {
  const _WebPanelView();

  @override
  Widget build(BuildContext context) {
    final TravelWebPanelHost host = TravelWebPanelHost.instance;
    return FutureBuilder<void>(
      future: host.ensureStarted(),
      builder: (BuildContext context, AsyncSnapshot<void> snapshot) {
        if (host.error != null) {
          return Container(
            color: const Color(0xFF0B1220),
            alignment: Alignment.center,
            padding: const EdgeInsets.all(16),
            child: Text(
              host.error!,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 12, color: Color(0xFF8FA3BF)),
            ),
          );
        }
        if (snapshot.connectionState != ConnectionState.done ||
            !host.isInitialized) {
          return Container(
            color: const Color(0xFF0B1220),
            alignment: Alignment.center,
            child: const Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
                SizedBox(height: 10),
                Text(
                  "行程面板加载中…",
                  style: TextStyle(fontSize: 12, color: Color(0xFF8FA3BF)),
                ),
              ],
            ),
          );
        }
        return Webview(host.webviewController!);
      },
    );
  }
}

/// 行程规划独立界面：全屏路由，沉浸式浏览行程地图。
/// 不套 AppBar——网页版自带的玻璃拟态顶栏（目的地标题 + 关闭按钮）即页面顶栏，
/// 关闭按钮经 [TravelPlanPanel.onClose] 弹出路由；原生兜底版同样渲染关闭按钮。
class TravelPlanFullscreenPage extends StatelessWidget {
  const TravelPlanFullscreenPage({super.key, required this.data})
      : plan = null;

  /// 行程归档等已有渲染数据的入口：直接吃 TravelPlanData（零解析开销）。
  const TravelPlanFullscreenPage.fromPlan({super.key, required this.plan})
      : data = null;

  final AgentResultData? data;
  final TravelPlanData? plan;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Scaffold(
      backgroundColor: cs.surface,
      body: TravelPlanPanel(
        plan: plan ?? TravelPlanData.from(data!),
        fullscreen: true,
        onClose: () => Navigator.of(context).pop(),
      ),
    );
  }
}
