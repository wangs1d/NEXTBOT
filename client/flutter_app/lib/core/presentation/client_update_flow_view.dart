import "dart:math" as math;
import "dart:ui" show PathMetric;

import "package:flutter/material.dart";

import "../services/client_update_installer.dart";

/// 「立即升级 → 进度 → 安装完成」的共享操作区。
///
/// 启动检查弹窗（client_update_dialog.dart）、「检查更新」浮卡
/// （update_result_card.dart）共用：进行中只保留一条简洁进度条——
/// 状态文案 + 百分比 + 平滑推进/流光进度条；无字节进度时走不定格流动条。
/// 不展示步骤条、下载明细、版本对比等额外信息。
///
/// 安卓首次安装需系统「安装未知应用」授权：进入等待态后**不提供任何按钮**，
/// 用户去设置页勾选返回（或轮询发现已授权）即自动校验并拉起安装器。
/// 系统安装器返回后发现已是目标版本 → 打勾动画「安装完成」。
class ClientUpdateFlowView extends StatefulWidget {
  const ClientUpdateFlowView({
    super.key,
    required this.controller,
    this.showCancel = true,
    this.onDismiss,
  });

  final ClientUpdateFlowController controller;

  /// false = 强锁弹窗等不可退场景：不渲染「暂不更新/取消」出口
  final bool showCancel;

  /// idle/failed/completed 态的「暂不更新/完成」出口
  final VoidCallback? onDismiss;

  @override
  State<ClientUpdateFlowView> createState() => _ClientUpdateFlowViewState();
}

class _ClientUpdateFlowViewState extends State<ClientUpdateFlowView>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  /// 持续动效时钟：流光扫过、不定格进度条
  late final AnimationController _motion;

  ClientUpdateFlowController get c => widget.controller;

  @override
  void initState() {
    super.initState();
    _motion = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1500),
    )..repeat();
    WidgetsBinding.instance.addObserver(this);
    c.addListener(_onFlowChanged);
  }

  @override
  void didUpdateWidget(covariant ClientUpdateFlowView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onFlowChanged);
      widget.controller.addListener(_onFlowChanged);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    c.removeListener(_onFlowChanged);
    _motion.dispose();
    super.dispose();
  }

  /// 系统授权页 / 系统安装器返回：自动校验、续装、判定安装结果
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      // 生命周期的回调里不直接 setState，状态变化由 controller 通知驱动
      c.handleAppResumed();
    }
  }

  void _onFlowChanged() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Color ink = cs.onSurface;
    final Color inkSoft = cs.onSurfaceVariant;
    final Color line = ink.withValues(alpha: 0.28);

    return switch (c.phase) {
      ClientUpdatePhase.idle => _wrapPills(<Widget>[
          _pill("立即升级", emphasized: true, onTap: c.begin),
          if (widget.showCancel)
            _pill("暂不更新", ink: ink, line: line, onTap: widget.onDismiss),
        ]),
      ClientUpdatePhase.downloading ||
      ClientUpdatePhase.applying ||
      ClientUpdatePhase.awaitingPermission ||
      ClientUpdatePhase.launching =>
        _buildProgress(ink, inkSoft),
      ClientUpdatePhase.downloaded => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (c.hint != null) ...<Widget>[
              Text(c.hint!, style: TextStyle(fontSize: 12.5, color: inkSoft)),
              const SizedBox(height: 8),
            ],
            _wrapPills(<Widget>[
              _pill(
                c.usesAndroidUi ? "安装新版本" : "重启完成更新",
                emphasized: true,
                onTap: c.restartToUpdate,
              ),
              if (widget.showCancel)
                _pill("取消", ink: ink, line: line, onTap: c.cancel),
            ]),
          ],
        ),
      ClientUpdatePhase.completed => _buildCompleted(cs, ink, inkSoft),
      ClientUpdatePhase.failed => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(
              c.error ?? "下载失败",
              style: TextStyle(fontSize: 12.5, color: inkSoft),
            ),
            const SizedBox(height: 8),
            _wrapPills(<Widget>[
              _pill("重试", emphasized: true, onTap: c.begin),
              if (widget.showCancel)
                _pill("暂不更新", ink: ink, line: line, onTap: widget.onDismiss),
            ]),
          ],
        ),
    };
  }

  /// 进行中：极简进度组件 —— 大号百分比 + 动画进度条
  Widget _buildProgress(Color ink, Color inkSoft) {
    final double? progress = c.progress;
    final String label = switch (c.phase) {
      ClientUpdatePhase.awaitingPermission =>
        "请在系统设置中开启「允许安装未知应用」",
      _ => "正在更新…",
    };
    final String? percent = progress == null
        ? null
        : "${(progress * 100).round().clamp(0, 100)}%";
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: <Widget>[
            Expanded(
              child: Padding(
                padding: const EdgeInsets.only(bottom: 3),
                child: AnimatedSwitcher(
                  duration: const Duration(milliseconds: 200),
                  layoutBuilder: (Widget? current, List<Widget> previous) =>
                      Stack(
                    alignment: Alignment.centerLeft,
                    children: <Widget>[
                      ...previous,
                      if (current != null) current,
                    ],
                  ),
                  child: Text(
                    label,
                    key: ValueKey<String>(label),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.35,
                      color: inkSoft,
                    ),
                  ),
                ),
              ),
            ),
            if (percent != null) ...<Widget>[
              const SizedBox(width: 10),
              Text(
                percent,
                style: TextStyle(
                  fontSize: 32,
                  height: 1.0,
                  letterSpacing: -0.8,
                  fontWeight: FontWeight.w700,
                  color: ink,
                  fontFeatures: const <FontFeature>[
                    FontFeature.tabularFigures(),
                  ],
                ),
              ),
            ],
          ],
        ),
        const SizedBox(height: 14),
        _FlowProgressBar(
          value: progress,
          ink: ink,
          motion: _motion,
          height: 8,
        ),
      ],
    );
  }

  // ───────────────────────── 安装完成：打勾动画 ─────────────────────────

  Widget _buildCompleted(ColorScheme cs, Color ink, Color inkSoft) {
    return SizedBox(
      width: double.infinity,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.center,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          UpdateSuccessCheck(size: 50, ink: ink, checkColor: cs.surface),
          const SizedBox(height: 10),
          Text(
            "安装完成",
            style: TextStyle(
              fontSize: 15.5,
              height: 1.3,
              fontWeight: FontWeight.w700,
              color: ink,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            "已更新到 v${c.version}",
            style: TextStyle(fontSize: 12, height: 1.4, color: inkSoft),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: _pill("完成", emphasized: true, onTap: widget.onDismiss ?? () {}),
          ),
        ],
      ),
    );
  }

  Widget _wrapPills(List<Widget> children) {
    return Wrap(spacing: 8, runSpacing: 8, children: children);
  }

  /// 主/次操作直接用主题按钮；shrinkWrap 保持胶囊几何。
  /// 行高不写 1.0（旧运行时会无视纵向内边距、按字面行盒算高），32px 兜底。
  Widget _pill(
    String label, {
    bool emphasized = false,
    Color? ink,
    Color? line,
    VoidCallback? onTap,
  }) {
    const TextStyle pillTextStyle = TextStyle(
      fontSize: 13,
      height: 1.2,
      fontWeight: FontWeight.w600,
    );
    if (emphasized) {
      return FilledButton(
        onPressed: onTap,
        style: FilledButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          minimumSize: const Size(0, 32),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          shape: const StadiumBorder(),
        ),
        child: Text(label, style: pillTextStyle),
      );
    }
    return OutlinedButton(
      onPressed: onTap,
      style: OutlinedButton.styleFrom(
        foregroundColor: ink,
        side: BorderSide(color: line ?? Colors.transparent),
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
        minimumSize: const Size(0, 32),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        shape: const StadiumBorder(),
      ),
      child: Text(label, style: pillTextStyle),
    );
  }
}

// ───────────────────────────── 动画进度条 ─────────────────────────────

class _FlowProgressBar extends StatelessWidget {
  const _FlowProgressBar({
    required this.value,
    required this.ink,
    required this.motion,
    this.height = 6,
  });

  /// null = 不定格流动条
  final double? value;
  final Color ink;
  final Animation<double> motion;
  final double height;

  @override
  Widget build(BuildContext context) {
    if (value == null) {
      return SizedBox(
        height: height,
        child: CustomPaint(
          painter: _FlowProgressPainter(
            value: null,
            ink: ink,
            motion: motion,
          ),
          child: const SizedBox.expand(),
        ),
      );
    }
    return SizedBox(
      height: height,
      child: TweenAnimationBuilder<double>(
        tween: Tween<double>(begin: 0, end: value),
        duration: const Duration(milliseconds: 340),
        curve: Curves.easeOutCubic,
        builder: (BuildContext context, double v, _) {
          return CustomPaint(
            painter: _FlowProgressPainter(
              value: v,
              ink: ink,
              motion: motion,
            ),
            child: const SizedBox.expand(),
          );
        },
      ),
    );
  }
}

class _FlowProgressPainter extends CustomPainter {
  _FlowProgressPainter({
    required this.value,
    required this.ink,
    required this.motion,
  }) : super(repaint: motion);

  final double? value;
  final Color ink;
  final Animation<double> motion;

  @override
  void paint(Canvas canvas, Size size) {
    final RRect track = RRect.fromRectAndRadius(
      Offset.zero & size,
      Radius.circular(size.height / 2),
    );
    canvas.drawRRect(track, Paint()..color = ink.withValues(alpha: 0.14));
    canvas.save();
    canvas.clipRRect(track);

    final double t = motion.value;
    final double? v = value;
    if (v == null) {
      // 不定格：一段柔光从左向右匀速滑过（带渐隐尾迹）
      final double segW = size.width * 0.38;
      final double x = -segW + (size.width + segW) * t;
      final Rect seg = Rect.fromLTWH(x, 0, segW, size.height);
      canvas.drawRect(
        seg,
        Paint()
          ..shader = LinearGradient(
            colors: <Color>[
              ink.withValues(alpha: 0.0),
              ink.withValues(alpha: 0.55),
              ink,
              ink.withValues(alpha: 0.0),
            ],
            stops: const <double>[0.0, 0.35, 0.72, 1.0],
          ).createShader(seg),
      );
      canvas.restore();
      return;
    }

    final double w = size.width * v.clamp(0.0, 1.0);
    if (w > 0) {
      final Rect fill = Rect.fromLTWH(0, 0, w, size.height);
      canvas.drawRect(fill, Paint()..color = ink);
      // 填充区域内的流光：一道窄高光循环扫过
      canvas.save();
      canvas.clipRect(fill);
      final double bandW = math.max(26.0, size.width * 0.16);
      final double x = -bandW + (size.width + bandW) * t;
      final Rect band = Rect.fromLTWH(x, 0, bandW, size.height);
      canvas.drawRect(
        band,
        Paint()
          ..shader = LinearGradient(
            colors: <Color>[
              ink.withValues(alpha: 0.0),
              Colors.white.withValues(alpha: 0.55),
              ink.withValues(alpha: 0.0),
            ],
          ).createShader(band),
      );
      canvas.restore();
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _FlowProgressPainter old) =>
      old.value != value || old.ink != ink;
}

// ───────────────────────────── 完成打勾动画 ─────────────────────────────

/// 安装完成打勾：圆底弹性放大 + 勾线描出 + 外圈扩散光环（一次播完）。
/// 供流程面板与「重启后更新完成」启动提示共用。
class UpdateSuccessCheck extends StatefulWidget {
  const UpdateSuccessCheck({
    super.key,
    this.size = 54,
    required this.ink,
    required this.checkColor,
  });

  final double size;
  final Color ink;
  final Color checkColor;

  @override
  State<UpdateSuccessCheck> createState() => _UpdateSuccessCheckState();
}

class _UpdateSuccessCheckState extends State<UpdateSuccessCheck>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 760),
  )..forward();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: widget.size + 16,
      height: widget.size + 16,
      child: AnimatedBuilder(
        animation: _controller,
        builder: (BuildContext context, _) {
          return CustomPaint(
            painter: _SuccessCheckPainter(
              t: _controller.value,
              ink: widget.ink,
              checkColor: widget.checkColor,
            ),
            child: const SizedBox.expand(),
          );
        },
      ),
    );
  }
}

class _SuccessCheckPainter extends CustomPainter {
  const _SuccessCheckPainter({
    required this.t,
    required this.ink,
    required this.checkColor,
  });

  final double t;
  final Color ink;
  final Color checkColor;

  @override
  void paint(Canvas canvas, Size size) {
    final Offset center = Offset(size.width / 2, size.height / 2);
    final double maxR = math.min(size.width, size.height) / 2;
    final double r = maxR - 9;

    // 外圈扩散光环（0.12 → 1.0 阶段扩散并淡出）
    final double ringT = const Interval(0.12, 1.0, curve: Curves.easeOutCubic)
        .transform(t.clamp(0.0, 1.0));
    if (ringT > 0 && ringT < 1) {
      canvas.drawCircle(
        center,
        r + 8 * ringT,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.4
          ..color = ink.withValues(alpha: 0.35 * (1 - ringT)),
      );
    }

    // 圆底：弹性放大（0 → 0.55）
    final double scaleT = const Interval(0.0, 0.55, curve: Curves.easeOutBack)
        .transform(t.clamp(0.0, 1.0));
    final double scale = 0.55 + 0.45 * scaleT;
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.scale(scale);
    canvas.drawCircle(Offset.zero, r, Paint()..color = ink);

    // 勾：0.32 → 1.0 描出
    final double checkT = const Interval(0.32, 1.0, curve: Curves.easeOutCubic)
        .transform(t.clamp(0.0, 1.0));
    if (checkT > 0) {
      final Path path = Path()
        ..moveTo(-r * 0.42, r * 0.02)
        ..lineTo(-r * 0.10, r * 0.32)
        ..lineTo(r * 0.46, -r * 0.28);
      final Path partial = _extractPath(path, checkT);
      canvas.drawPath(
        partial,
        Paint()
          ..color = checkColor
          ..style = PaintingStyle.stroke
          ..strokeWidth = math.max(2.4, r * 0.17)
          ..strokeCap = StrokeCap.round
          ..strokeJoin = StrokeJoin.round,
      );
    }
    canvas.restore();
  }

  static Path _extractPath(Path source, double fraction) {
    final Path out = Path();
    for (final PathMetric metric in source.computeMetrics()) {
      out.addPath(
        metric.extractPath(0, metric.length * fraction),
        Offset.zero,
      );
    }
    return out;
  }

  @override
  bool shouldRepaint(covariant _SuccessCheckPainter old) =>
      old.t != t || old.ink != ink || old.checkColor != checkColor;
}

/// 字节 → MB 可读串（一位小数；安装包量级下 KB 不够看）
String formatMb(int bytes) {
  final double mb = bytes / (1024 * 1024);
  return mb >= 100 ? "${mb.round()} MB" : "${mb.toStringAsFixed(1)} MB";
}