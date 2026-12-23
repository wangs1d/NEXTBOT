/// 手机端购物卡 V4 · 候选推荐模块（重做「浏览感 + 轻松选择」）——2026-12-22。
///
/// 反馈：V3 的物流卡 / 登录交接卡通过，但候选推荐卡只有 1 张半露在横滑轮播里，
/// 看不到其他商品、也没法一眼比价 —— 缺「浏览感」和「轻松选择」。
///
/// V4 的改法（延续 Grok Bot 视觉语言，把桌面多列卡片架搬成移动端 2 列货架）：
///   1. 2 列网格货架：一屏能同时看到 2~4 个商品的图、标题、价格与来源，往下滑即是
///      更多候选，像逛货架而不是翻轮播；卡面延续 V3：满出血方图、左上磨砂徽章、
///      「平台 · 时间」一行灰字。
///   2. 每张卡两个明确动作：整卡可点开详情；底部 `详情` + `去下单` 两个小胶囊并排，
///      主次分明，不用猜点哪里。
///   3. 可选中的选择态：`selectedIndex` 命中时卡片描边加粗 + 图上右上角对勾，
///      底部出现「已选 1 款 · 合计 ¥95.9 → 去下单」确认条，选完直接走下单。
///   4. 未完成平台占位卡：比价中 / 待登录的平台在货架上占一个格子（骨架图 + 状态
///      文案 + `去登录 ›`），到价后原地变成真实卡片，不空等、不跳走。
///   5. 头部只留一行小字：`4 款候选 · 价格从低到高` + 右侧 `换一批` 文字链；
///      脚注仍是 10.5px 灰字，无外框、无黄色告警块。
///
/// 本文件复用 `shop_cards_v3.dart` 的 token 与基础零件（Photo / Price / Badge / Pill），
/// 只重做候选模块；商品页 / 物流 / 登录继续用 V3。仍是设计稿，未接入线上分发。
library;

import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "shop_cards_v3.dart";

/// 未完成的平台槽位（比价中 / 待登录），在货架上占位。
class ShopV4PendingSlot {
  const ShopV4PendingSlot({
    required this.platform,
    required this.label,
    required this.state,
  });

  final String platform;
  final String label;

  /// loading=比价中 / needLogin=待登录 / empty=无同款
  final String state;
}

/// 2 列货架中的单张候选卡。
class ShopV4CandidateCard extends StatelessWidget {
  const ShopV4CandidateCard({
    super.key,
    required this.tokens,
    required this.item,
    required this.width,
    required this.height,
    this.selected = false,
    this.onTap,
    this.onDetail,
    this.onSelect,
  });

  final ShopV3Tokens tokens;
  final ShopV3CandidateItem item;
  final double width;
  final double height;
  final bool selected;
  final VoidCallback? onTap;
  final VoidCallback? onDetail;
  final VoidCallback? onSelect;

  static const double mediaRatio = 1;

  @override
  Widget build(BuildContext context) {
    final String meta = <String>[
      if (item.platformLabel.isNotEmpty) item.platformLabel,
      if (item.fetchedAtLabel != null && item.fetchedAtLabel!.isNotEmpty)
        "${item.fetchedAtLabel} 抓取",
    ].join(" · ");
    final Color ring = tokens.primaryBtnBg;
    final double media = width - (selected ? 3 : 1) * 2;

    return GestureDetector(
      onTap: onTap ?? onDetail,
      behavior: HitTestBehavior.opaque,
      child: Container(
        width: width,
        height: height,
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          color: tokens.cardBg,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(
            color: selected ? ring : tokens.cardBorder,
            width: selected ? 2 : 1,
          ),
          boxShadow: tokens.cardShadow,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            SizedBox(
              width: media,
              height: media,
              child: Stack(
                fit: StackFit.expand,
                children: <Widget>[
                  ShopV3Photo(url: item.image, bg: tokens.imageBg),
                  if (item.badge != null && item.badge!.isNotEmpty)
                    Positioned(
                      left: 8,
                      top: 8,
                      child: ShopV3PhotoBadge(
                        tokens: tokens,
                        label: item.badge!,
                      ),
                    ),
                  if (selected)
                    Positioned(
                      right: 8,
                      top: 8,
                      child: Container(
                        width: 22,
                        height: 22,
                        decoration: BoxDecoration(
                          color: tokens.primaryBtnBg,
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: tokens.dark
                                ? const Color(0xFF1C1C20)
                                : Colors.white,
                            width: 2,
                          ),
                        ),
                        child: Icon(
                          Icons.check_rounded,
                          size: 13,
                          color: tokens.primaryBtnFg,
                        ),
                      ),
                    ),
                ],
              ),
            ),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(10, 9, 10, 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    SizedBox(
                      height: 34,
                      child: Text(
                        item.title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w500,
                          color: tokens.textPrimary,
                          height: 1.32,
                          letterSpacing: 0.05,
                        ),
                      ),
                    ),
                    const SizedBox(height: 5),
                    ShopV3Price(
                      tokens: tokens,
                      price: item.price,
                      numberSize: 15,
                      originalPrice: item.originalPrice,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      meta,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w400,
                        color: tokens.textMuted,
                        height: 1.2,
                      ),
                    ),
                    const Spacer(),
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: ShopV3PillButton(
                            tokens: tokens,
                            label: "详情",
                            primary: false,
                            height: 28,
                            onTap: onDetail,
                          ),
                        ),
                        const SizedBox(width: 5),
                        Expanded(
                          child: ShopV3PillButton(
                            tokens: tokens,
                            label: selected
                                ? "已选"
                                : (item.orderable ? "去下单" : "去原页"),
                            primary: true,
                            height: 28,
                            onTap: onSelect,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 货架上的占位卡：比价中 / 待登录 / 无同款。
class ShopV4PendingCard extends StatelessWidget {
  const ShopV4PendingCard({
    super.key,
    required this.tokens,
    required this.slot,
    required this.width,
    required this.height,
    this.onTap,
  });

  final ShopV3Tokens tokens;
  final ShopV4PendingSlot slot;
  final double width;
  final double height;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final bool needLogin = slot.state == "needLogin";
    final bool empty = slot.state == "empty";
    final String stateText = needLogin
        ? "登录后补价"
        : (empty ? "暂无同款报价" : "比价中…");
    return GestureDetector(
      onTap: needLogin ? onTap : null,
      behavior: HitTestBehavior.opaque,
      child: Container(
        width: width,
        height: height,
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          color: tokens.cardBg,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: tokens.cardBorder, width: 1),
          boxShadow: tokens.cardShadow,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Container(
              width: width - 2,
              height: width - 2,
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                  colors: tokens.dark
                      ? const <Color>[Color(0xFF232328), Color(0xFF1E1E23)]
                      : const <Color>[Color(0xFFF3F4F6), Color(0xFFE9EBEF)],
                ),
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  if (needLogin)
                    Icon(Icons.lock_outline_rounded,
                        size: 20,
                        color: tokens.textSecondary.withValues(alpha: 0.75))
                  else if (empty)
                    Icon(Icons.remove_circle_outline_rounded,
                        size: 20,
                        color: tokens.textMuted.withValues(alpha: 0.7))
                  else
                    Icon(Icons.schedule_rounded,
                        size: 20,
                        color: tokens.textSecondary.withValues(alpha: 0.75)),
                  const SizedBox(height: 8),
                  Text(
                    "${slot.label} · $stateText",
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w500,
                      color: needLogin ? tokens.textPrimary : tokens.textSecondary,
                      height: 1.2,
                    ),
                  ),
                  if (needLogin) ...<Widget>[
                    const SizedBox(height: 6),
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          "去登录",
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                            color: tokens.textPrimary,
                            height: 1.2,
                          ),
                        ),
                        Icon(Icons.chevron_right_rounded,
                            size: 14, color: tokens.textPrimary),
                      ],
                    ),
                  ],
                ],
              ),
            ),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(10, 9, 10, 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    // 标题骨架
                    _bone(tokens, width: width * 0.42, height: 9),
                    const SizedBox(height: 6),
                    _bone(tokens, width: width * 0.30, height: 9),
                    const SizedBox(height: 10),
                    // 价格骨架
                    _bone(tokens, width: width * 0.26, height: 12),
                    const SizedBox(height: 8),
                    _bone(tokens, width: width * 0.38, height: 8),
                    const Spacer(),
                    Container(
                      height: 28,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: tokens.softChipBg,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        needLogin ? "登录后与其它家对比" : (empty ? "看看其它款" : "等这家报个价"),
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w500,
                          color: tokens.textMuted,
                          height: 1.1,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _bone(ShopV3Tokens tokens, {required double width, required double height}) {
    return Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: tokens.dark
            ? Colors.white.withValues(alpha: 0.07)
            : Colors.black.withValues(alpha: 0.06),
        borderRadius: BorderRadius.circular(5),
      ),
    );
  }
}

/// 候选推荐货架：一行小标题 + 可选进度行 + 2 列网格（真实卡 + 占位卡）+ 脚注。
class ShopV4CandidatesGrid extends StatelessWidget {
  const ShopV4CandidatesGrid({
    super.key,
    required this.tokens,
    required this.items,
    this.pending = const <ShopV4PendingSlot>[],
    this.headline,
    this.statusLine,
    this.busy = false,
    this.footerNote,
    this.refreshLabel,
    this.loginHint,
    this.selectedIndex,
    this.onDetail,
    this.onSelect,
    this.onPendingTap,
    this.onRefresh,
    this.onLoginHint,
    this.contentPadding = 16,
    this.gap = 12,
  });

  final ShopV3Tokens tokens;
  final List<ShopV3CandidateItem> items;
  final List<ShopV4PendingSlot> pending;

  /// 货架标题行，如 "4 款候选 · 价格从低到高"。
  final String? headline;

  /// 比价中的单行进度小字。
  final String? statusLine;
  final bool busy;
  final String? footerNote;
  final String? refreshLabel;
  final String? loginHint;
  final int? selectedIndex;
  final void Function(ShopV3CandidateItem item)? onDetail;
  final void Function(ShopV3CandidateItem item)? onSelect;
  final void Function(ShopV4PendingSlot slot)? onPendingTap;
  final VoidCallback? onRefresh;
  final VoidCallback? onLoginHint;
  final double contentPadding;
  final double gap;

  /// 卡高 = 图(卡宽) + 125（2 行标题 34 + 价格 15 + 来源 13 + 按钮 28 + 间距/padding）。
  static double cardHeight(double width) => width + 126;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double inner = constraints.maxWidth - contentPadding * 2;
        final double cardW = (inner - gap) / 2;
        final double cardH = cardHeight(cardW);
        final int total = items.length + pending.length;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if ((headline != null && headline!.isNotEmpty) ||
                refreshLabel != null) ...<Widget>[
              Padding(
                padding: EdgeInsets.symmetric(horizontal: contentPadding),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        headline ?? "",
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: FontWeight.w500,
                          color: tokens.textSecondary,
                          height: 1.25,
                        ),
                      ),
                    ),
                    if (refreshLabel != null) ...<Widget>[
                      const SizedBox(width: 10),
                      Material(
                        color: Colors.transparent,
                        child: InkWell(
                          onTap: onRefresh,
                          borderRadius: BorderRadius.circular(8),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                                vertical: 2, horizontal: 2),
                            child: Text(
                              refreshLabel!,
                              style: TextStyle(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w500,
                                color: tokens.textPrimary,
                                height: 1.2,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 8),
            ],
            if (statusLine != null && statusLine!.isNotEmpty) ...<Widget>[
              Padding(
                padding: EdgeInsets.symmetric(horizontal: contentPadding),
                child: Row(
                  children: <Widget>[
                    if (busy) ...<Widget>[
                      Container(
                        width: 5,
                        height: 5,
                        decoration: BoxDecoration(
                          color: tokens.goodFg.withValues(alpha: 0.85),
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: 7),
                    ],
                    Expanded(
                      child: Text(
                        statusLine!,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: tokens.textSecondary,
                          height: 1.3,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 8),
            ],
            Padding(
              padding: EdgeInsets.symmetric(horizontal: contentPadding),
              child: Wrap(
                spacing: gap,
                runSpacing: gap,
                children: <Widget>[
                  for (int i = 0; i < items.length; i++)
                    ShopV4CandidateCard(
                      tokens: tokens,
                      item: items[i],
                      width: cardW,
                      height: cardH,
                      selected: selectedIndex == i,
                      onTap: onDetail == null ? null : () => onDetail!(items[i]),
                      onDetail: onDetail == null ? null : () => onDetail!(items[i]),
                      onSelect: onSelect == null ? null : () => onSelect!(items[i]),
                    ),
                  for (final ShopV4PendingSlot s in pending)
                    ShopV4PendingCard(
                      tokens: tokens,
                      slot: s,
                      width: cardW,
                      height: cardH,
                      onTap: onPendingTap == null ? null : () => onPendingTap!(s),
                    ),
                ],
              ),
            ),
            if (total == 0)
              Padding(
                padding: EdgeInsets.symmetric(horizontal: contentPadding),
                child: Text(
                  "还没拿到报价，我继续找找。",
                  style: TextStyle(
                    fontSize: 12,
                    color: tokens.textSecondary,
                    height: 1.3,
                  ),
                ),
              ),
            if ((footerNote != null && footerNote!.isNotEmpty) ||
                loginHint != null) ...<Widget>[
              const SizedBox(height: 10),
              Padding(
                padding: EdgeInsets.symmetric(horizontal: contentPadding),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        footerNote ?? "",
                        style: TextStyle(
                          fontSize: 10.5,
                          color: tokens.textMuted,
                          height: 1.35,
                        ),
                      ),
                    ),
                    if (loginHint != null) ...<Widget>[
                      const SizedBox(width: 10),
                      Material(
                        color: Colors.transparent,
                        child: InkWell(
                          onTap: onLoginHint,
                          borderRadius: BorderRadius.circular(8),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                                vertical: 2, horizontal: 2),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: <Widget>[
                                Text(
                                  loginHint!,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w600,
                                    color: tokens.textPrimary,
                                    height: 1.2,
                                  ),
                                ),
                                Icon(Icons.chevron_right_rounded,
                                    size: 14, color: tokens.textPrimary),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ],
        );
      },
    );
  }
}

/// 选中款确认条：出现在货架下方，显示已选款和合计，一键去下单。
class ShopV4SelectionBar extends StatelessWidget {
  const ShopV4SelectionBar({
    super.key,
    required this.tokens,
    required this.item,
    this.onClear,
    this.onCheckout,
  });

  final ShopV3Tokens tokens;
  final ShopV3CandidateItem item;
  final VoidCallback? onClear;
  final VoidCallback? onCheckout;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Row(
        children: <Widget>[
          ClipOval(
            child: BackdropFilter(
              filter: ImageFilter.blur(sigmaX: 8, sigmaY: 8),
              child: Container(
                width: 36,
                height: 36,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: tokens.softChipBg,
                  shape: BoxShape.circle,
                ),
                child: Icon(Icons.check_rounded,
                    size: 18, color: tokens.textPrimary),
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Text(
                      "已选 1 款",
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w500,
                        color: tokens.textSecondary,
                        height: 1.2,
                      ),
                    ),
                    if (onClear != null)
                      GestureDetector(
                        onTap: onClear,
                        behavior: HitTestBehavior.opaque,
                        child: Padding(
                          padding: const EdgeInsets.only(left: 8),
                          child: Text(
                            "取消",
                            style: TextStyle(
                              fontSize: 11,
                              color: tokens.textMuted,
                              height: 1.2,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 2),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.baseline,
                  textBaseline: TextBaseline.alphabetic,
                  children: <Widget>[
                    ShopV3Price(tokens: tokens, price: item.price, numberSize: 17),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        item.platformLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11,
                          color: tokens.textMuted,
                          height: 1.2,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          ShopV3PillButton(
            tokens: tokens,
            label: "去下单",
            height: 36,
            onTap: onCheckout,
          ),
        ],
      ),
    );
  }
}