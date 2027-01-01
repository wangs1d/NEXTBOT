import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../../core/ui/card_metrics.dart";
import "../../core/utils/agent_result_parser.dart";
import "../../mobile_ui/mobile_theme.dart";

/// 审批确认卡（`cardType = approval_card`）——2027-01-01 用户定调（Muse/豆包式）：
/// 需要拍板的事（花钱/不可逆动作、专家子 Agent 副作用确认、任务审批）直接在
/// 对话流里出卡，手机端与桌面端同一个组件，不再依赖收件箱面板。
///
/// 卡面（自上而下）：
///   徽标行：盾形图标 + 来源名（执行确认/专家确认/任务审批）+ 有效期
///   标题 + 摘要正文
///   「涉及资金」徽标（spend 时）
///   待拍板：并排「批准执行」（实心）+「拒绝」（描边）
///   已拍板：单行结果 footer（✓ 已批准… / ✗ 已拒绝…）
///
/// 拍板走 card.action 确定性通道（payload.cardAction = approval.resolve）：
/// 服务端解析到各来源既有续跑器并把**同一张卡**原地换成已拍板态，不产生
/// 用户消息、不跑模型。换卡失败时宿主在错误提示条告知，按钮 8 秒后恢复可点。
class ApprovalCard extends StatefulWidget {
  const ApprovalCard({
    super.key,
    required this.data,
    this.onUserAction,
  });

  final AgentResultData data;
  final void Function(AgentResultAction action,
      {required AgentResultData cardData})? onUserAction;

  @override
  State<ApprovalCard> createState() => _ApprovalCardState();
}

class _ApprovalCardState extends State<ApprovalCard> {
  /// 已点其中一个按钮、等服务端换卡：置灰防连点（连点会重复 resolve）。
  String? _pendingDecision;
  Timer? _pendingResetTimer;

  @override
  void didUpdateWidget(covariant ApprovalCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    // card.update 换新卡（已拍板态）→ 新 data 到达，待点态结束。
    if (!identical(oldWidget.data, widget.data)) {
      _cancelPending();
      if (_pendingDecision != null) {
        setState(() => _pendingDecision = null);
      }
    }
  }

  @override
  void dispose() {
    _pendingResetTimer?.cancel();
    super.dispose();
  }

  void _cancelPending() {
    _pendingResetTimer?.cancel();
    _pendingResetTimer = null;
  }

  void _onTapDecide(AgentResultAction action, String decision) {
    if (_pendingDecision != null) return;
    HapticFeedback.lightImpact();
    setState(() => _pendingDecision = decision);
    widget.onUserAction?.call(action, cardData: widget.data);
    // 服务端报错时不会换卡（只在宿主显示错误提示条）：兜底恢复可点，不当死按钮。
    _cancelPending();
    _pendingResetTimer = Timer(const Duration(seconds: 8), () {
      if (!mounted) return;
      if (_pendingDecision != null) setState(() => _pendingDecision = null);
    });
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Map<String, dynamic> approval = _approvalPayload(widget.data);
    final AgentResultAction? approveAction = _decisionAction("approve");
    final AgentResultAction? declineAction = _decisionAction("decline");
    final bool pending = approveAction != null && declineAction != null;
    final String sourceLabel = (approval["sourceLabel"] ?? "").toString();
    final bool spend = approval["spend"] == true ||
        widget.data.items.any((AgentResultItem it) => it.text.contains("涉及资金"));
    final String footer = widget.data.footer.trim();
    final bool declined = approval["state"] == "declined";

    return SizedBox(
      width: double.infinity,
      child: Container(
        constraints: BoxConstraints(maxWidth: CardMetrics.maxWidth(context)),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(
            color: (p.textPrimary.withValues(alpha: 0.28)),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            // 徽标行：来源 + 有效期
            Row(
              children: <Widget>[
                Container(
                  width: 24,
                  height: 24,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: p.innerFieldBackground,
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    Icons.verified_user_outlined,
                    size: 14,
                    color: p.textSecondary,
                  ),
                ),
                if (sourceLabel.isNotEmpty) ...<Widget>[
                  const SizedBox(width: 8),
                  Text(
                    sourceLabel,
                    style: TextStyle(color: p.textSecondary, fontSize: 12.5),
                  ),
                ],
                const Spacer(),
                if (_expiryText(approval) != null)
                  Text(
                    _expiryText(approval)!,
                    style: TextStyle(color: p.textMuted, fontSize: 11.5),
                  ),
              ],
            ),
            const SizedBox(height: 10),
            // 标题
            if (widget.data.title.isNotEmpty)
              Text(
                widget.data.title,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15.5,
                  height: 1.45,
                  fontWeight: FontWeight.w600,
                ),
                softWrap: true,
              ),
            // 摘要（extra.approval.summary；老数据回退 title）
            if (_summaryText(approval).isNotEmpty &&
                _summaryText(approval) != widget.data.title) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                _summaryText(approval),
                style: TextStyle(
                  color: p.textSecondary,
                  fontSize: 13.5,
                  height: 1.5,
                ),
                softWrap: true,
              ),
            ],
            if (spend) ...<Widget>[
              const SizedBox(height: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                decoration: BoxDecoration(
                  color: p.innerFieldBackground,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  "涉及资金",
                  style: TextStyle(color: p.textSecondary, fontSize: 11.5),
                ),
              ),
            ],
            const SizedBox(height: 12),
            if (!pending && footer.isNotEmpty)
              // 已拍板：结果行
              Row(
                children: <Widget>[
                  Icon(
                    declined
                        ? Icons.cancel_outlined
                        : Icons.check_circle_outline_rounded,
                    size: 14,
                    color: p.textMuted,
                  ),
                  const SizedBox(width: 5),
                  Expanded(
                    child: Text(
                      footer,
                      style: TextStyle(color: p.textMuted, fontSize: 12),
                    ),
                  ),
                ],
              )
            else if (pending)
              // 待拍板：批准 / 拒绝 并排
              Row(
                children: <Widget>[
                  Expanded(
                    child: _DecisionButton(
                      p: p,
                      label: approveAction.label,
                      primary: true,
                      pending: _pendingDecision == "approve",
                      onTap: () => _onTapDecide(approveAction, "approve"),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: _DecisionButton(
                      p: p,
                      label: declineAction.label,
                      primary: false,
                      pending: _pendingDecision == "decline",
                      onTap: () => _onTapDecide(declineAction, "decline"),
                    ),
                  ),
                ],
              ),
          ],
        ),
      ),
    );
  }

  AgentResultAction? _decisionAction(String decision) {
    for (final AgentResultAction a in widget.data.actions) {
      final String ca = (a.payload["cardAction"] ?? "").toString().trim();
      if (ca == "approval.resolve" &&
          (a.payload["decision"] ?? "").toString() == decision) {
        return a;
      }
    }
    return null;
  }

  /// 读 `extra.approval`；旧数据/缺字段回退 title。
  static Map<String, dynamic> _approvalPayload(AgentResultData data) {
    final Object? raw = data.extra?["approval"];
    if (raw is Map) return Map<String, dynamic>.from(raw);
    return <String, dynamic>{};
  }

  static String _summaryText(Map<String, dynamic> approval) {
    final String s = (approval["summary"] ?? "").toString().trim();
    return s;
  }

  static String? _expiryText(Map<String, dynamic> approval) {
    final Object? raw = approval["expiresAt"];
    final int? ms = raw is num ? raw.toInt() : int.tryParse("$raw");
    if (ms == null || ms <= 0) return null;
    final Duration left = DateTime.fromMillisecondsSinceEpoch(ms)
        .difference(DateTime.now());
    if (left.isNegative) return "已过期";
    if (left.inHours >= 1) return "${left.inHours} 小时内有效";
    return "${left.inMinutes.clamp(1, 59)} 分钟内有效";
  }
}

/// 拍板按钮：批准（实心主操作）/ 拒绝（描边次操作）。等服务端换卡时转圈置灰。
class _DecisionButton extends StatelessWidget {
  const _DecisionButton({
    required this.p,
    required this.label,
    required this.primary,
    required this.pending,
    required this.onTap,
  });

  final MobilePalette p;
  final String label;
  final bool primary;
  final bool pending;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    if (pending) {
      return Container(
        height: 34,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: p.divider),
        ),
        child: SizedBox(
          width: 13,
          height: 13,
          child: CircularProgressIndicator(strokeWidth: 1.6, color: p.textMuted),
        ),
      );
    }
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        height: 34,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: primary ? p.textPrimary.withValues(alpha: 0.92) : null,
          borderRadius: BorderRadius.circular(10),
          border: primary ? null : Border.all(color: p.divider),
        ),
        child: Text(
          label,
          style: TextStyle(
            color: primary ? p.surface : p.textSecondary,
            fontSize: 13,
            fontWeight: primary ? FontWeight.w600 : FontWeight.w400,
          ),
        ),
      ),
    );
  }
}
