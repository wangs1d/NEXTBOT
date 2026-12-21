import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../../core/ui/card_metrics.dart";
import "../../core/utils/agent_result_parser.dart";
import "../../mobile_ui/mobile_theme.dart";

/// 想法建议卡（`cardType = idea_suggestion`）——2026-12-20 用户定调：
/// 想法从动态页撤出，直接在主界面以「主动消息 + 卡片」为载体发放。
///
/// 卡面（自上而下）：
///   灯泡徽标 +「想法」+ 相对时间
///   想法正文（最多 5 行）
///   右下角描边小按钮「让它去办」（不抢注意力，和动态页旧想法卡同一语气）
///
/// 「让它去办」走 card.action 确定性通道（payload.cardAction = idea.delegate）：
/// 服务端直接派后台任务并把**同一张卡**原地换成「已接下，办好会告诉你」，
/// 不产生用户消息、不跑模型。换卡失败时宿主会在错误提示条告知，按钮 8 秒后恢复可点。
class IdeaSuggestionCard extends StatefulWidget {
  const IdeaSuggestionCard({
    super.key,
    required this.data,
    this.onUserAction,
  });

  final AgentResultData data;
  final void Function(AgentResultAction action,
      {required AgentResultData cardData})? onUserAction;

  static bool isIdeaCard(AgentResultData data) =>
      data.cardType == "idea_suggestion";

  @override
  State<IdeaSuggestionCard> createState() => _IdeaSuggestionCardState();
}

class _IdeaSuggestionCardState extends State<IdeaSuggestionCard> {
  /// 已点「让它去办」、等服务端换卡：置灰防连点（连点会派出两个任务）。
  bool _pending = false;
  Timer? _pendingResetTimer;

  @override
  void didUpdateWidget(covariant IdeaSuggestionCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    // card.update 换新卡（已接下）→ 新 data 到达，待点态结束。
    if (!identical(oldWidget.data, widget.data)) {
      _cancelPending();
      if (_pending) setState(() => _pending = false);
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

  void _onTapDelegate(AgentResultAction action) {
    if (_pending) return;
    HapticFeedback.lightImpact();
    setState(() => _pending = true);
    widget.onUserAction?.call(action, cardData: widget.data);
    // 服务端报错时不会换卡（只在宿主显示错误提示条）：兜底恢复可点，不当死按钮。
    _cancelPending();
    _pendingResetTimer = Timer(const Duration(seconds: 8), () {
      if (!mounted) return;
      if (_pending) setState(() => _pending = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Map<String, dynamic> idea = _ideaPayload(widget.data);
    final String text = (idea["text"] ?? "").toString().trim().isNotEmpty
        ? (idea["text"] ?? "").toString().trim()
        : widget.data.title;
    final int createdAt = (idea["createdAt"] as num?)?.toInt() ?? 0;
    final bool acted = idea["acted"] == true || _delegateAction() == null;
    final String footer = widget.data.footer.trim().isNotEmpty
        ? widget.data.footer.trim()
        : "已接下，办好会告诉你";

    return SizedBox(
      width: double.infinity,
      child: Container(
        constraints: BoxConstraints(maxWidth: CardMetrics.maxWidth(context)),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: p.divider.withValues(alpha: 0.55)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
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
                    Icons.lightbulb_outline_rounded,
                    size: 14,
                    color: p.textSecondary,
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  "想法",
                  style: TextStyle(
                    color: p.textSecondary,
                    fontSize: 12.5,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                const Spacer(),
                if (createdAt > 0)
                  Text(
                    _relativeTime(createdAt),
                    style: TextStyle(color: p.textMuted, fontSize: 11.5),
                  ),
              ],
            ),
            const SizedBox(height: 10),
            Text(
              text,
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 15.5,
                height: 1.5,
                fontWeight: FontWeight.w500,
              ),
              softWrap: true,
            ),
            const SizedBox(height: 12),
            if (acted)
              Row(
                children: <Widget>[
                  Icon(
                    Icons.check_circle_outline_rounded,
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
            else
              Align(
                alignment: Alignment.centerRight,
                child: _DelegateButton(
                  p: p,
                  pending: _pending,
                  onTap: () {
                    final AgentResultAction? action = _delegateAction();
                    if (action != null) _onTapDelegate(action);
                  },
                ),
              ),
          ],
        ),
      ),
    );
  }

  AgentResultAction? _delegateAction() {
    for (final AgentResultAction a in widget.data.actions) {
      final String ca = (a.payload["cardAction"] ?? "").toString().trim();
      if (ca == "idea.delegate" || a.id == "idea_delegate") return a;
    }
    return null;
  }

  /// 读 `extra.idea`；旧数据/缺字段回退 title（至少把建议正文读出来）。
  static Map<String, dynamic> _ideaPayload(AgentResultData data) {
    final Object? raw = data.extra?["idea"];
    if (raw is Map) return Map<String, dynamic>.from(raw);
    return <String, dynamic>{
      "text": data.title,
      "createdAt": 0,
      "acted": data.actions.isEmpty && data.footer.trim().isNotEmpty,
    };
  }

  static String _relativeTime(int ms) {
    final DateTime t = DateTime.fromMillisecondsSinceEpoch(ms);
    final Duration d = DateTime.now().difference(t);
    if (d.isNegative || d.inMinutes < 1) return "刚刚";
    if (d.inMinutes < 60) return "${d.inMinutes}分钟前";
    if (d.inHours < 24) return "${d.inHours}小时前";
    if (d.inDays < 7) return "${d.inDays}天前";
    return "${t.month}月${t.day}日";
  }
}

/// 描边小按钮（想法卡用；不是主操作，避免抢注意力——与旧想法卡同一语言）。
class _DelegateButton extends StatelessWidget {
  const _DelegateButton({
    required this.p,
    required this.pending,
    required this.onTap,
  });

  final MobilePalette p;
  final bool pending;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    if (pending) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            SizedBox(
              width: 12,
              height: 12,
              child: CircularProgressIndicator(strokeWidth: 1.6, color: p.textMuted),
            ),
            const SizedBox(width: 6),
            Text(
              "派发中",
              style: TextStyle(color: p.textMuted, fontSize: 12),
            ),
          ],
        ),
      );
    }
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(999),
          border: Border.all(color: p.divider),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(
              "让它去办",
              style: TextStyle(color: p.textSecondary, fontSize: 12),
            ),
            const SizedBox(width: 2),
            Icon(Icons.arrow_forward_rounded, size: 13, color: p.textSecondary),
          ],
        ),
      ),
    );
  }
}