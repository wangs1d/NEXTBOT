import "package:flutter/material.dart";

import "../../core/theme/app_typography.dart";

/// 接续建议（NEXT_UP）：模型给出的下一步任务句。
///
/// 两种形态：
/// - [composerChips] 为 false（默认，桌面端）：助手侧小泡，逐条渲染成独立气泡，
///   圆角左上收口，点击即发送。
/// - [composerChips] 为 true（手机端，2026-12-29 定稿）：输入辅助层。无外层
///   容器、无分隔线，顶部一行「猜你想做」小字；下方按内容宽度的透明底细描边
///   胶囊竖直排列，与 Agent 回复气泡刻意区分（不复用助手底色与气泡收口）。
///   主体点击直接发送，右端常驻「填入输入框」按钮只填不发——手机没有 hover，
///   不能照搬桌面端悬停淡入的双路径。
class FollowUpBubbles extends StatelessWidget {
  const FollowUpBubbles({
    super.key,
    required this.prompts,
    required this.onTap,
    required this.bubbleColor,
    required this.textColor,
    this.bubbleRadius = 16,
    this.maxWidthFactor = 0.72,
    this.topSpacing = AppTypography.space2,
    this.composerChips = false,
    this.onInsert,
    this.title = "猜你想做",
    this.borderColor,
    this.mutedColor,
  });

  final List<String> prompts;
  final void Function(String prompt) onTap;

  /// 气泡底色 / 文字色：传入当前端助手气泡的配色（助手气泡形态用）。
  final Color bubbleColor;
  final Color textColor;

  final double bubbleRadius;

  /// 单条气泡最大宽度占可用宽度的比例（助手气泡形态用）。
  final double maxWidthFactor;

  /// 与上方 agent 消息之间的间距。
  final double topSpacing;

  /// true = 手机端输入辅助层（轻胶囊 + 双热区）；false = 桌面端助手气泡。
  final bool composerChips;

  /// 右端「填入输入框，不发送」按钮回调；为 null 时不渲染该热区。
  final void Function(String prompt)? onInsert;

  /// 输入辅助层顶部的小字标题（默认「猜你想做」）。
  final String title;

  /// 输入辅助层的描边与竖分隔线颜色；默认取主题 outlineVariant。
  final Color? borderColor;

  /// 输入辅助层的标题与右端箭头颜色；默认取主题 onSurfaceVariant。
  final Color? mutedColor;

  @override
  Widget build(BuildContext context) {
    final List<String> items = <String>[
      for (final String prompt in prompts)
        if (prompt.trim().isNotEmpty) prompt,
    ];
    if (items.isEmpty) return const SizedBox.shrink();

    if (composerChips) return _buildComposerChips(context, items);

    final TextStyle style =
        (Theme.of(context).textTheme.bodyMedium ?? const TextStyle()).copyWith(
      fontSize: AppTypography.body,
      height: AppTypography.uiLineHeight,
      color: textColor,
    );
    final BorderRadius radius = BorderRadius.only(
      topLeft: const Radius.circular(6),
      topRight: Radius.circular(bubbleRadius),
      bottomLeft: Radius.circular(bubbleRadius),
      bottomRight: Radius.circular(bubbleRadius),
    );

    return Padding(
      padding: EdgeInsets.only(top: topSpacing),
      child: LayoutBuilder(
        builder: (BuildContext context, BoxConstraints constraints) {
          final double maxWidth = constraints.maxWidth * maxWidthFactor;
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (int i = 0; i < items.length; i++)
                Padding(
                  padding: EdgeInsets.only(
                      top: i == 0 ? 0 : AppTypography.space2),
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: maxWidth),
                    child: Material(
                      color: bubbleColor,
                      shape: RoundedRectangleBorder(borderRadius: radius),
                      clipBehavior: Clip.antiAlias,
                      child: InkWell(
                        onTap: () => onTap(items[i]),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 14, vertical: 9),
                          child: Text(items[i], style: style),
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }

  /// 手机端输入辅助层：顶部小字 + 竖直轻胶囊，按内容宽度，最高不超过可用宽度。
  Widget _buildComposerChips(BuildContext context, List<String> items) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Color border = borderColor ?? cs.outlineVariant;
    final Color muted = mutedColor ?? cs.onSurfaceVariant;
    final TextStyle titleStyle =
        (Theme.of(context).textTheme.labelSmall ?? const TextStyle()).copyWith(
      fontSize: AppTypography.micro,
      height: 14 / AppTypography.micro,
      letterSpacing: 1.2,
      color: muted,
    );
    final TextStyle promptStyle =
        (Theme.of(context).textTheme.bodyMedium ?? const TextStyle()).copyWith(
      fontSize: 12,
      height: AppTypography.uiLineHeight,
      color: textColor,
    );
    final TextStyle arrowStyle = promptStyle.copyWith(
      fontSize: AppTypography.micro,
      color: muted,
    );

    return Padding(
      padding: EdgeInsets.only(top: topSpacing, bottom: AppTypography.space2),
      child: LayoutBuilder(
        builder: (BuildContext context, BoxConstraints constraints) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(title, style: titleStyle),
              for (int i = 0; i < items.length; i++) ...<Widget>[
                const SizedBox(height: 5),
                ConstrainedBox(
                  constraints: BoxConstraints(maxWidth: constraints.maxWidth),
                  child: _buildChip(
                    items[i],
                    promptStyle: promptStyle,
                    arrowStyle: arrowStyle,
                    border: border,
                    muted: muted,
                  ),
                ),
              ],
            ],
          );
        },
      ),
    );
  }

  Widget _buildChip(
    String prompt, {
    required TextStyle promptStyle,
    required TextStyle arrowStyle,
    required Color border,
    required Color muted,
  }) {
    final void Function()? onInsert = this.onInsert == null
        ? null
        : () => this.onInsert!(prompt);
    return Material(
      color: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(9),
        side: BorderSide(color: border),
      ),
      clipBehavior: Clip.antiAlias,
      child: SizedBox(
        height: 34,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Flexible(
              child: InkWell(
                onTap: () => onTap(prompt),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text("→", style: arrowStyle),
                      const SizedBox(width: 5),
                      Flexible(
                        child: Text(
                          prompt,
                          style: promptStyle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            if (onInsert != null) ...<Widget>[
              Container(width: 1, height: 15, color: border),
              SizedBox(
                width: 34,
                height: 34,
                child: InkWell(
                  onTap: onInsert,
                  child: Center(
                    child: Icon(
                      Icons.arrow_downward,
                      size: 13,
                      color: muted,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
