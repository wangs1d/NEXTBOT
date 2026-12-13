part of "travel_plan_archive.dart";

// 内联视图与桌面规划页同库，直接复用私有阶段卡模型/组件。
// ignore_for_file: library_private_types_in_public_api

// ═══════════════════════════════════════════════════════════════════
// 手机端「聊天内联规划流」（2026-11-14；2026-12-12 拆独立气泡）
//
// 与桌面规划页共用 TravelPlanFlowController（同一份 plan-session 状态机），
// 渲染改为：每张卡 / 每段文字都是聊天流里的一个独立气泡，不再挤在同一
// 个外框里。阶段卡直接复用聊天路径的专用组件：
//   - 景点挑选 → TravelGuideSelectCard（一段介绍 + 三张实拍 + 勾选）；
//   - 交通选择 → _TransportSelectCard（飞猪实价 radio 单选）；
//   - 住宿挑选 → TravelHotelSelectCard（行内「详情」进飞猪整页）。
// 2026-12-12 定稿：choice/wishlist 询问卡删除，追问一律文字气泡。
// ═══════════════════════════════════════════════════════════════════

/// 卡片类流条目。
bool _isPlanCardKind(_FlowKind kind) =>
    kind == _FlowKind.plan ||
    kind == _FlowKind.guide ||
    kind == _FlowKind.transport ||
    kind == _FlowKind.hotel ||
    kind == _FlowKind.budget ||
    kind == _FlowKind.draft;

/// 规划流里的 Agent 话语：带 Markdown（ai-search 成稿）时按行内 markdown 渲染
/// （加粗/链接可点），纯文本仍旧走 Text，保持原有排版与性能。
Widget _planSayText(BuildContext context, String text, TextStyle style) {
  final bool rich = text.contains("**") || text.contains("](");
  if (!rich) return Text(text, style: style);
  return buildInlineMarkdownText(
    text,
    style,
    cs: Theme.of(context).colorScheme,
  );
}

/// 分段筛选卡的说明文案：单段卡按段写，兼容多段合卡的旧口径。
String _planGuideStageDesc(_GuideCardData card) {
  if (card.cats.any((_GuideCatData c) => c.key == "view")) {
    return "点卡片右上角就是选它；想去的没在列表里，下一步可以自己补。";
  }
  final String key = card.cats.length == 1 ? card.cats.first.key : "";
  return switch (key) {
    "stay" => "点一行就是选它；没合适的后面可以自己补。",
    _ => "点一行就是选它；想去的没在列表里，下一步可以自己补。",
  };
}

/// 单个规划流条目 → widget（桌面规划页用）。
/// 手机聊天内联走 [_buildInlineFlowItem]（独立气泡 + chat 卡组件）。
Widget _buildPlanFlowItem({
  required BuildContext context,
  required _FlowItem item,
  required _StageColors c,
  required TravelPlanFlowController ctrl,
  required String agentLabel,
  required Future<void> Function(_DraftData draft) onOpenDraft,
  required void Function(_GuideItemData entry, String catLabel, int index)
      onGuidePreview,
  required void Function(String example) onAdjust,
}) {
  switch (item.kind) {
    case _FlowKind.user:
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          margin: const EdgeInsets.only(bottom: 16),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
          constraints: const BoxConstraints(maxWidth: 420),
          decoration: BoxDecoration(
            color: c.accentSoft,
            border: Border.all(color: c.borderSoft),
            borderRadius: BorderRadius.circular(15),
          ),
          child: Text(item.text,
              style: TextStyle(fontSize: 13.5, height: 1.6, color: c.text)),
        ),
      );
    case _FlowKind.say:
    case _FlowKind.error:
      final bool isError = item.kind == _FlowKind.error;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(
            color: c.card,
            border: Border.all(
                color: isError ? c.orange.withValues(alpha: 0.45) : c.borderSoft),
            borderRadius: BorderRadius.circular(15),
          ),
          child: _planSayText(
            context,
            item.text,
            TextStyle(
              fontSize: 13.5,
              height: 1.65,
              color: isError ? c.orange : c.text,
            ),
          ),
        ),
      );
    case _FlowKind.typing:
      return _AgentBlock(name: agentLabel, colors: c, child: _TypingDots(colors: c));
    case _FlowKind.choice:
    case _FlowKind.wishlist:
      // 2026-12-12 定稿：询问类卡片删除（追问一律文字），桌面页同样不再出。
      return Padding(
        padding: const EdgeInsets.only(bottom: 8, left: 4),
        child: Text("（这轮信息直接打字告诉我就好）",
            style: TextStyle(fontSize: 11.5, color: c.muted)),
      );
    case _FlowKind.guide:
      final _GuideCardData card = item.guide!;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _StageCardShell(
          colors: c,
          icon: Icons.explore_outlined,
          stage: card.stage.isEmpty ? "挑一挑" : card.stage,
          lead: card.title.isEmpty ? "这三天想给${card.destination}留哪些地方？" : card.title,
          desc: _planGuideStageDesc(card),
          child: _GuideSelectCard(
            card: card,
            colors: c,
            enabled: !ctrl.busy,
            onConfirm: () => ctrl.submitGuide(item, card),
            onDelegate: () => ctrl.submitGuide(item, card, delegate: true),
            onPreview: onGuidePreview,
          ),
        ),
      );
    case _FlowKind.transport:
      final _TransportCardData card = item.transport!;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _StageCardShell(
          colors: c,
          icon: Icons.train_outlined,
          stage: card.stage.isEmpty ? "大交通" : card.stage,
          lead: card.title,
          child: _TransportSelectCard(
            card: card,
            colors: c,
            enabled: !ctrl.busy,
            onPick: (int index) => ctrl.submitTransportPick(item, index),
          ),
        ),
      );
    case _FlowKind.hotel:
      final _HotelCardData card = item.hotel!;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _StageCardShell(
          colors: c,
          icon: Icons.hotel_outlined,
          stage: "住宿挑选",
          lead: card.title,
          child: TravelHotelSelectCard(            data: card.toAgentResult(),
            cs: Theme.of(context).colorScheme,
            onUserAction: (AgentResultAction action,
                {required AgentResultData cardData}) {
              if (action.id == "hotel_select_confirm") {
                final String name =
                    action.payload?["hotelName"]?.toString() ?? "";
                unawaited(ctrl.submitHotelPick(item, name));
              } else if (action.id == "hotel_select_skip") {
                unawaited(ctrl.submitHotelSkip(item));
              }
            },
          ),
        ),
      );
    case _FlowKind.plan:
      final _PlanCardData card = item.plan!;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _PlanSummaryCard(card: card, colors: c),
      );
    case _FlowKind.budget:
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _StageCardShell(
          colors: c,
          icon: Icons.receipt_long_outlined,
          stage: "预算确认",
          lead: "确认这版预算，我就按它出方案",
          child: _BudgetCard(
            budget: item.budget!,
            colors: c,
            enabled: !ctrl.busy,
            onApprove: ctrl.approve,
            onAdjust: () => onAdjust("住宿换民宿、预算再省一点"),
          ),
        ),
      );
    case _FlowKind.draft:
      final _DraftData draft = item.draft!;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: _DraftShareBlock(
          draft: draft,
          colors: c,
          cards: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Align(
                alignment: Alignment.centerLeft,
                child: _DraftCard(
                  draft: draft,
                  colors: c,
                  enabled: !ctrl.busy,
                  onGenerate: () => onOpenDraft(draft),
                  onAdjust: () => onAdjust("第二天想去都江堰"),
                ),
              ),
              if (draft.days.isNotEmpty) ...<Widget>[
                const SizedBox(height: 10),
                Align(
                  alignment: Alignment.centerLeft,
                  child: _DraftDetailCard(draft: draft, colors: c),
                ),
              ],
            ],
          ),
        ),
      );
  }
}

/// 金额展示（与行程档案口径一致）：1234 → ¥1,234。
String _inlineYuan(num value) =>
    "¥${value.round().toString().replaceAllMapped(RegExp(r"\B(?=(\d{3})+(?!\d))"), (Match _) => ",")}";

/// 耗时展示：286 分钟 → 4h46m。
String _inlineDuration(int min) {
  final int h = min ~/ 60;
  final int m = min % 60;
  if (h <= 0) return "${m}m";
  if (m == 0) return "${h}h";
  return "${h}h${m}m";
}

/// 单个规划流条目 → 独立气泡 widget（手机聊天内联专用）。
Widget _buildInlineFlowItem({
  required BuildContext context,
  required _FlowItem item,
  required _StageColors c,
  required TravelPlanFlowController ctrl,
  required String agentLabel,
  required Future<void> Function(_DraftData draft) onOpenDraft,
  required void Function(String example) onAdjust,
}) {
  switch (item.kind) {
    case _FlowKind.user:
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          margin: const EdgeInsets.only(bottom: 12),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
          constraints: const BoxConstraints(maxWidth: 420),
          decoration: BoxDecoration(
            color: c.accentSoft,
            border: Border.all(color: c.borderSoft),
            borderRadius: BorderRadius.circular(15),
          ),
          child: Text(item.text,
              style: TextStyle(fontSize: 13.5, height: 1.6, color: c.text)),
        ),
      );
    case _FlowKind.say:
    case _FlowKind.error:
      final bool isError = item.kind == _FlowKind.error;
      return _AgentBlock(
        name: agentLabel,
        colors: c,
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(
            color: c.card,
            border: Border.all(
                color: isError ? c.orange.withValues(alpha: 0.45) : c.borderSoft),
            borderRadius: BorderRadius.circular(15),
          ),
          child: _planSayText(
            context,
            item.text,
            TextStyle(
              fontSize: 13.5,
              height: 1.65,
              color: isError ? c.orange : c.text,
            ),
          ),
        ),
      );
    case _FlowKind.typing:
      return _AgentBlock(name: agentLabel, colors: c, child: _TypingDots(colors: c));
    case _FlowKind.choice:
    case _FlowKind.wishlist:
      // 2026-12-12 定稿：询问类卡片删除（追问一律文字）。旧会话恢复流里
      // 若还挂着这两类卡，只渲染一行占位说明，不再出可交互卡片。
      return Padding(
        padding: const EdgeInsets.only(bottom: 8, left: 4),
        child: Text("（这轮信息直接打字告诉我就好）",
            style: TextStyle(fontSize: 11.5, color: c.muted)),
      );
    case _FlowKind.guide:
      final _GuideCardData card = item.guide!;
      return _InlineCardBubble(
        colors: c,
        child: TravelGuideSelectCard(
          data: _guideAgentResult(card),
          cs: Theme.of(context).colorScheme,
          onUserAction: (AgentResultAction action,
              {required AgentResultData cardData}) {
            if (action.id == "select_confirm") {
              final List<String> selectedView = <String>[
                for (final dynamic v
                    in (action.payload?["selectedView"] as List<dynamic>? ??
                        const <dynamic>[]))
                  if (v != null) v.toString(),
              ];
              unawaited(ctrl.submitGuideSelect(item,
                  selectedView: selectedView, delegate: false));
            } else if (action.id == "select_delegate") {
              unawaited(ctrl.submitGuideSelect(item,
                  selectedView: const <String>[], delegate: true));
            }
          },
        ),
      );
    case _FlowKind.transport:
      final _TransportCardData card = item.transport!;
      return _InlineCardBubble(
        colors: c,
        child: _TransportSelectCard(
          card: card,
          colors: c,
          enabled: !ctrl.busy,
          onPick: (int index) => ctrl.submitTransportPick(item, index),
        ),
      );
    case _FlowKind.hotel:
      final _HotelCardData card = item.hotel!;
      return _InlineCardBubble(
        colors: c,
        child: TravelHotelSelectCard(
          data: card.toAgentResult(),
          cs: Theme.of(context).colorScheme,
          onUserAction: (AgentResultAction action,
              {required AgentResultData cardData}) {
            if (action.id == "hotel_select_confirm") {
              final String name =
                  action.payload?["hotelName"]?.toString() ?? "";
              unawaited(ctrl.submitHotelPick(item, name));
            } else if (action.id == "hotel_select_skip") {
              unawaited(ctrl.submitHotelSkip(item));
            }
          },
        ),
      );
    case _FlowKind.plan:
      final _PlanCardData card = item.plan!;
      return _InlineCardBubble(
        colors: c,
        child: _PlanSummaryCard(card: card, colors: c),
      );
    case _FlowKind.budget:
      return _InlineCardBubble(
        colors: c,
        child: _BudgetCard(
          budget: item.budget!,
          colors: c,
          enabled: !ctrl.busy,
          onApprove: ctrl.approve,
          onAdjust: () => onAdjust("住宿换民宿、预算再省一点"),
        ),
      );
    case _FlowKind.draft:
      final _DraftData draft = item.draft!;
      return _InlineCardBubble(
        colors: c,
        child: _DraftShareBlock(
          draft: draft,
          colors: c,
          cards: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _DraftCard(
                draft: draft,
                colors: c,
                enabled: !ctrl.busy,
                onGenerate: () => onOpenDraft(draft),
                onAdjust: () => onAdjust("第二天想去都江堰"),
              ),
              if (draft.days.isNotEmpty) ...<Widget>[
                const SizedBox(height: 10),
                _DraftDetailCard(draft: draft, colors: c),
              ],
            ],
          ),
        ),
      );
  }
}

/// 会话筛选卡 → chat 版 TravelGuideSelectCard 载荷（一段介绍 + 三张实拍）。
AgentResultData _guideAgentResult(_GuideCardData card) {
  return AgentResultData(
    title: card.title.isEmpty ? "景点挑选" : card.title,
    cardType: "travel_guide_select",
    extra: <String, dynamic>{
      "guide": <String, dynamic>{
        "destination": card.destination,
        "cats": <Map<String, dynamic>>[
          for (final _GuideCatData cat in card.cats)
            <String, dynamic>{
              "key": cat.key,
              "label": cat.label,
              "sortNote": cat.sortNote,
              "items": <Map<String, dynamic>>[
                for (final _GuideItemData it in cat.items)
                  <String, dynamic>{
                    "name": it.name,
                    "intro": it.intro,
                    "photos": it.photos,
                    if (it.address.isNotEmpty) "address": it.address,
                    "metrics": <Map<String, dynamic>>[
                      for (final _GuideMetricData m in it.metrics)
                        <String, dynamic>{
                          "kind": m.kind,
                          "label": m.label,
                          "source": m.source,
                        },
                    ],
                  },
              ],
            },
        ],
      },
    },
  );
}

/// 独立卡片气泡外壳：无外框容器，每张卡自带边距，单独成泡。
class _InlineCardBubble extends StatelessWidget {
  const _InlineCardBubble({required this.colors, required this.child});

  final _StageColors colors;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      width: double.infinity,
      child: child,
    );
  }
}

/// 交通选择卡（飞猪实价 radio 单选 + 确认按钮）。
class _TransportSelectCard extends StatefulWidget {
  const _TransportSelectCard({
    required this.card,
    required this.colors,
    required this.enabled,
    required this.onPick,
  });

  final _TransportCardData card;
  final _StageColors colors;
  final bool enabled;
  final void Function(int index) onPick;

  @override
  State<_TransportSelectCard> createState() => _TransportSelectCardState();
}

class _TransportSelectCardState extends State<_TransportSelectCard> {
  int _selected = 0;
  bool _done = false;

  @override
  Widget build(BuildContext context) {
    final _StageColors c = widget.colors;
    final ColorScheme cs = Theme.of(context).colorScheme;
    final List<_TransportOptionData> options = widget.card.options;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(22),
        color: cs.surfaceContainerLow,
        border: Border.all(color: cs.outlineVariant.withValues(alpha: .35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  widget.card.title.isEmpty ? "大交通选择" : widget.card.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: cs.onSurface,
                  ),
                ),
              ),
              if (widget.card.dateLabel.isNotEmpty)
                Text(widget.card.dateLabel,
                    style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant)),
            ],
          ),
          const SizedBox(height: 10),
          for (int i = 0; i < options.length; i++) _buildRow(cs, c, i),
          const SizedBox(height: 10),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _done || !widget.enabled
                  ? null
                  : () {
                      setState(() => _done = true);
                      widget.onPick(_selected);
                    },
              style: FilledButton.styleFrom(
                backgroundColor: cs.primary,
                foregroundColor: cs.onPrimary,
                disabledBackgroundColor: cs.outline.withValues(alpha: .25),
                minimumSize: const Size(0, 40),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(999)),
              ),
              child: Text(
                _done ? "已提交，正在排住宿…" : "选这班出发",
                style:
                    const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildRow(ColorScheme cs, _StageColors c, int index) {
    final _TransportOptionData opt = widget.card.options[index];
    final bool selected = _selected == index;
    final String head = [
      if (opt.no.isNotEmpty) opt.no,
      if (opt.carrier.isNotEmpty) opt.carrier,
      if (opt.seat.isNotEmpty) opt.seat,
    ].join(" · ");
    final String time = (opt.depart.isNotEmpty || opt.arrive.isNotEmpty)
        ? "${opt.depart}${opt.arrive.isNotEmpty ? " → ${opt.arrive}" : ""}"
        : "";
    final String sub = [
      if (time.isNotEmpty) time,
      if (opt.durationMin != null && opt.durationMin! > 0)
        _inlineDuration(opt.durationMin!),
      if (opt.note.isNotEmpty) opt.note,
    ].join(" · ");
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: GestureDetector(
        onTap: _done || !widget.enabled
            ? null
            : () => setState(() => _selected = index),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color:
                selected ? cs.primary.withValues(alpha: .08) : Colors.transparent,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected
                  ? cs.primary.withValues(alpha: .55)
                  : cs.outlineVariant.withValues(alpha: .5),
            ),
          ),
          child: Row(
            children: <Widget>[
              Icon(
                selected ? Icons.radio_button_checked : Icons.radio_button_off,
                size: 17,
                color: selected ? cs.primary : cs.outline,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      head.isEmpty ? opt.modeLabel : head,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: cs.onSurface,
                      ),
                    ),
                    if (sub.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 3),
                        child: Text(
                          sub,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Text(
                opt.amount != null ? "${_inlineYuan(opt.amount!)}/人" : "待核价",
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: opt.amount != null ? c.orange : cs.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 手机聊天流末尾的内联规划视图（不推路由；每条流目都是独立气泡）。
class TravelPlanInlineFlowView extends StatelessWidget {
  const TravelPlanInlineFlowView({
    super.key,
    required this.controller,
    required this.agentName,
    required this.onOpenPlan,
    required this.onClose,
    required this.onFocusComposer,
  });

  final TravelPlanFlowController controller;
  final String agentName;
  final Future<void> Function(String planId) onOpenPlan;
  final VoidCallback onClose;

  /// 预算/草案卡「再调整」：聚焦聊天输入框，让用户直接说话改。
  final VoidCallback onFocusComposer;

  String get _agentLabel => agentName.trim();

  @override
  Widget build(BuildContext context) {
    final _StageColors c = _StageColors.of(context);
    final List<_FlowItem> flow = controller.flow;
    final double maxWidth =
        (MediaQuery.sizeOf(context).width - 28).clamp(240.0, 600.0);

    Widget buildItem(_FlowItem item) => _buildInlineFlowItem(
          context: context,
          item: item,
          c: c,
          ctrl: controller,
          agentLabel: _agentLabel,
          onOpenDraft: (_DraftData draft) async {
            if (draft.planId.isEmpty) return;
            await onOpenPlan(draft.planId);
          },
          onAdjust: (String example) {
            onFocusComposer();
            ScaffoldMessenger.of(context).showSnackBar(SnackBar(
              content: Text(
                _agentLabel.isEmpty
                    ? "在输入框说想改哪里，比如：$example"
                    : "告诉 $_agentLabel 想改哪里，比如：$example",
                style: const TextStyle(fontSize: 12),
              ),
              behavior: SnackBarBehavior.floating,
              duration: const Duration(seconds: 2),
            ));
          },
        );

    return SelectionContainer.disabled(
      child: Align(
        alignment: Alignment.centerLeft,
        child: Container(
          width: maxWidth,
          margin: const EdgeInsets.only(top: 4, bottom: 10),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              // 顶部状态 chip：独立小气泡，一眼看出还在规划 / 已出方案。
              Align(
                alignment: Alignment.centerLeft,
                child: GestureDetector(
                  onTap: onClose,
                  child: Container(
                    margin: const EdgeInsets.only(bottom: 8),
                    padding:
                        const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                    decoration: BoxDecoration(
                      color: c.card.withValues(alpha: 0.96),
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(color: c.borderSoft),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Icon(Icons.route_outlined, size: 13, color: c.accent),
                        const SizedBox(width: 5),
                        Text(
                          controller.completed
                              ? "行程规划 · 已完成 · 点此结束"
                              : "行程规划 · 进行中 · 点此结束",
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                            color: c.text2,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              for (final _FlowItem item in flow) buildItem(item),
            ],
          ),
        ),
      ),
    );
  }
}
