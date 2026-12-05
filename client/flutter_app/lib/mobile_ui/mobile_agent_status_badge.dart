import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 输入框上方的 Agent 思考/干活状态条（独立悬浮组件）。
///
/// 形态：一行短文案胶囊（2026-12-05 用户明确：去掉原先的白色表情球，只留文案）。
/// 定位：由调用方放在消息区与输入栏之间的独立状态带——**不进输入框、
/// 不与输入框连体**。
///
/// 进度语义：有 [percent]（长工具心跳）→ 胶囊里显示百分比；无 →
/// 胶囊后缀跳动点。
class MobileAgentStatusBadge extends StatefulWidget {
  const MobileAgentStatusBadge({
    super.key,
    required this.label,
    this.percent,
    this.busy = true,
  });

  /// 已裁决好的进行时文案（调用方保证非空）。
  final String label;

  /// 长工具心跳推进的百分比（0-100）；null 时胶囊显示跳动点。
  final int? percent;

  /// 是否仍在干活（false 时点不跳）。
  final bool busy;

  @override
  State<MobileAgentStatusBadge> createState() =>
      _MobileAgentStatusBadgeState();
}

class _MobileAgentStatusBadgeState extends State<MobileAgentStatusBadge>
    with SingleTickerProviderStateMixin {
  late final AnimationController _spin = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1400),
  );

  @override
  void initState() {
    super.initState();
    _setAnimating(widget.busy);
  }

  @override
  void didUpdateWidget(MobileAgentStatusBadge oldWidget) {
    super.didUpdateWidget(oldWidget);
    _setAnimating(widget.busy);
  }

  void _setAnimating(bool busy) {
    if (busy && !_spin.isAnimating) {
      _spin.repeat();
    } else if (!busy && _spin.isAnimating) {
      _spin.stop();
    }
  }

  @override
  void dispose() {
    _spin.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return _buildChip(MobileTheme.of(context));
  }

  /// 文案胶囊：短、单行、可省略；配色跟输入栏同底，读起来像挂在角上的浮标。
  Widget _buildChip(MobilePalette p) {
    final int? percent = widget.percent;
    return Container(
      constraints: const BoxConstraints(maxWidth: 240),
      padding: const EdgeInsets.fromLTRB(9, 5, 9, 5),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: p.divider),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Flexible(
            child: Text(
              widget.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: p.textSecondary,
                fontSize: 12,
                height: 1.2,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
          if (percent != null) ...<Widget>[
            const SizedBox(width: 6),
            Text(
              "$percent%",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 11.5,
                height: 1.2,
                fontWeight: FontWeight.w700,
              ),
            ),
          ] else if (widget.busy) ...<Widget>[
            const SizedBox(width: 3),
            _buildDots(p),
          ],
        ],
      ),
    );
  }

  Widget _buildDots(MobilePalette p) {
    return AnimatedBuilder(
      animation: _spin,
      builder: (BuildContext context, Widget? child) {
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (int i = 0; i < 3; i++)
              Padding(
                padding: const EdgeInsets.only(left: 2),
                child: Opacity(
                  opacity: 0.25 + 0.75 * _phase(_spin.value, i),
                  child: Container(
                    width: 3.5,
                    height: 3.5,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: p.textSecondary,
                    ),
                  ),
                ),
              ),
          ],
        );
      },
    );
  }

  double _phase(double t, int i) {
    final double phase = (t - i * 0.16) % 1;
    return phase < 0 ? 0 : 1 - (phase * 2 - 1).abs();
  }
}
