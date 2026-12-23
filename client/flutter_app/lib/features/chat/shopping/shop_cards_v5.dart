/// 手机端购物卡 V5 · 按「What's new in Grok Bot — Nov 10, 2026」视频帧 1:1 还原（不折中）。
///
/// 逐帧量过的视频做法（`scratch/grok-video/k_106.png` / `zoom_card.png` / `n10_107.png` / `n10_110.png`）：
///   1. 候选卡 = 一整排**全部完整露出**的卡（视频 3 张并排铺满一屏，没有半张卡、没有横滑露边）。
///      每张卡：满出血竖图（h ≈ 1.09 × 卡宽，顶部圆角 = 卡圆角）→ 标题（常规重）→
///      一行同字号价格 `$64.00 $79.00 · ★ 4.7`（现价深色、划线原价灰、中点 + 星 + 评分灰）→
///      店铺行（细线地球 + 店名，灰）。卡面零按钮、无评分人数、无时间。
///   2. 图上徽章：**深色半透明磨砂胶囊 + 白字**（视频 "Biggest discount" 压在图左上，内缩 ≈ 0.045 × 卡宽）。
///   3. 商品页 = **一张连续的卡**（不是上图 + 下卡两块）：满出血顶图（圆角随卡）→ 同卡内接
///      店铺行 → 标题 → 同字号价格行 + 评分人数 → 整行主胶囊 → 整行次胶囊 →
///      细线键值行（发货 / 抓取）→ 规格 → 数量 → 服务 → 细线 → 「哪里买」。
///   4. 「Where to buy」：一张圆角细边容器卡包住卖家行（细线分隔）：
///      左列（🌐 平台 → 店铺 → 有货·运费 → 用券灰字）+ 右侧横排：价格列（现价上 / 划线价下）
///      + `查看` 浅灰胶囊 + `去下单` 主胶囊，同一行居中。
///   5. 未到齐平台 = 同一排里的完整占位卡（比价中 / 登录后补价），与真卡同宽同高。
///
/// 复用 shop_cards_v3.dart 的 token 与基础零件；物流卡 / 登录交接卡继续用 V3。
/// 设计稿组件，尚未替换线上分发。
library;

import "dart:ui" show FontFeature, ImageFilter;

import "package:flutter/material.dart";

import "shop_cards_v3.dart";

/// V5 候选条目（在 V3 字段上补评分、店铺等可选真实字段）。
class ShopV5Item {
  ShopV5Item({
    required this.title,
    required this.price,
    required this.platform,
    required this.platformLabel,
    required this.shop,
    required this.image,
    required this.url,
    this.badge,
    this.orderable = true,
    this.originalPrice,
    this.fetchedAtLabel,
    this.rating,
    this.ratingCount,
    this.offers = const <Map<String, dynamic>>[],
  });

  /// 跨平台报价（「哪里买」真实卖家列表；来自服务端 candidates items[].offers）。
  final List<Map<String, dynamic>> offers;

  final String title;
  final num? price;
  final String platform;
  final String platformLabel;
  final String shop;
  final String image;
  final String url;
  final String? badge;
  final bool orderable;
  final num? originalPrice;
  final String? fetchedAtLabel;
  final double? rating;
  final int? ratingCount;

  factory ShopV5Item.fromMap(Map<String, dynamic> m) => ShopV5Item(
        title: (m["title"] ?? "").toString(),
        price: m["price"] is num ? m["price"] as num : null,
        platform: (m["platform"] ?? "").toString(),
        platformLabel: (m["platformLabel"] ?? "").toString(),
        shop: (m["shop"] ?? "").toString(),
        image: (m["image"] ?? "").toString(),
        url: (m["url"] ?? "").toString(),
        badge: m["badge"]?.toString(),
        orderable: m["orderable"] != false,
        originalPrice:
            m["originalPrice"] is num ? m["originalPrice"] as num : null,
        fetchedAtLabel: m["fetchedAtLabel"]?.toString(),
        rating: m["rating"] is num ? (m["rating"] as num).toDouble() : null,
        ratingCount: m["ratingCount"] is int ? m["ratingCount"] as int : null,
        offers: <Map<String, dynamic>>[
          for (final Object? o in (m["offers"] is List ? m["offers"] as List : const <Object?>[]))
            if (o is Map)
              <String, dynamic>{
                for (final MapEntry<Object?, Object?> e in o.entries)
                  e.key.toString(): e.value,
              },
        ],
      );
}

/// 未完成的平台槽位（作为同一排里的完整占位卡）。
class ShopV5PendingSlot {
  const ShopV5PendingSlot({
    required this.platform,
    required this.label,
    required this.state,
  });

  final String platform;
  final String label;

  /// loading=比价中 / needLogin=待登录 / empty=无同款
  final String state;
}

/// 视频同款徽章：**深色半透明磨砂胶囊 + 白字**（压在图左上）。
class ShopV5PhotoBadge extends StatelessWidget {
  const ShopV5PhotoBadge({
    super.key,
    required this.label,
    this.fontSize = 10.5,
    this.height = 21,
    this.horizontalPadding = 8,
  });

  final String label;
  final double fontSize;
  final double height;
  final double horizontalPadding;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(999),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
        child: Container(
          height: height,
          padding: EdgeInsets.symmetric(horizontal: horizontalPadding),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: const Color(0x731E1B18),
            borderRadius: BorderRadius.circular(999),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: fontSize,
              fontWeight: FontWeight.w500,
              color: Colors.white,
              height: 1.1,
              letterSpacing: 0.1,
            ),
          ),
        ),
      ),
    );
  }
}

String _thousands(int n) {
  final String s = n.toString();
  final StringBuffer b = StringBuffer();
  for (int i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 == 0) b.write(",");
    b.write(s[i]);
  }
  return b.toString();
}

/// 视频同款价格行：`$64.00 $79.00 · ★ 4.7` —— **整行同一字号**（货币符与数字同字号、
/// 划线原价同字号灰字、中点 + 星 + 评分灰字）。
class _V5PriceLine extends StatelessWidget {
  const _V5PriceLine({
    required this.price,
    required this.tokens,
    required this.size,
    this.originalPrice,
    this.ratingText,
    this.ratingSize,
  });

  final num? price;
  final num? originalPrice;
  final String? ratingText;
  final ShopV3Tokens tokens;
  final double size;
  final double? ratingSize;

  @override
  Widget build(BuildContext context) {
    final TextStyle base = TextStyle(
      fontSize: size,
      fontWeight: FontWeight.w500,
      color: tokens.textPrimary,
      height: 1.15,
      letterSpacing: -0.1,
      fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
    );
    return FittedBox(
      fit: BoxFit.scaleDown,
      alignment: Alignment.centerLeft,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          Text(
            price == null ? "¥--" : "¥${shopV3Money(price)}",
            maxLines: 1,
            style: base,
          ),
        if (originalPrice != null) ...<Widget>[
          const SizedBox(width: 4),
          Text(
            "¥${shopV3Money(originalPrice)}",
            maxLines: 1,
            style: base.copyWith(
              color: tokens.textMuted,
              decoration: TextDecoration.lineThrough,
              decorationColor: tokens.textMuted,
            ),
          ),
        ],
        if (ratingText != null) ...<Widget>[
          const SizedBox(width: 4),
          Text(
            "·",
            style: base.copyWith(color: tokens.textMuted),
          ),
          const SizedBox(width: 3),
          Icon(Icons.star_rounded,
              size: (ratingSize ?? size) + 0.5, color: tokens.textMuted),
          const SizedBox(width: 1.5),
          Text(
            ratingText!,
            maxLines: 1,
            style: base.copyWith(
              fontSize: ratingSize ?? size,
              color: tokens.textMuted,
            ),
          ),
        ],
        ],
      ),
    );
  }
}

/// 候选卡（1:1 对齐视频帧，宽度自适应）：满出血竖图 + 深色磨砂徽章 → 标题 →
/// 同字号价格行 → 店铺行。卡面零按钮、整卡点进商品页。
class ShopV5CandidateCard extends StatelessWidget {
  const ShopV5CandidateCard({
    super.key,
    required this.tokens,
    required this.item,
    required this.width,
    this.onTap,
  });

  final ShopV3Tokens tokens;
  final ShopV5Item item;
  final double width;
  final VoidCallback? onTap;

  static double _pad(double w) => (w * 0.048).clamp(6.0, 12.0);
  static double _titleSize(double w) => (w * 0.068).clamp(10.5, 14.0);
  static double _priceSize(double w) => (w * 0.060).clamp(9.8, 14.0);
  static double _storeSize(double w) => (w * 0.052).clamp(8.6, 11.0);
  static double mediaHeight(double w) => w * 1.09;

  /// 卡高 = 竖图 + 文案区（两行标题封顶）。
  static double heightFor(double width) {
    final double pad = _pad(width);
    final double titleH = _titleSize(width) * 1.22 * 2;
    final double priceH = _priceSize(width) * 1.2;
    final double storeH = _storeSize(width) * 1.25;
    return mediaHeight(width) +
        pad +
        titleH +
        3 +
        priceH +
        5 +
        storeH +
        pad +
        1;
  }

  @override
  Widget build(BuildContext context) {
    final double w = width;
    final double pad = _pad(w);
    final double titleSize = _titleSize(w);
    final double priceSize = _priceSize(w);
    final double storeSize = _storeSize(w);
    final double radius = (w * 0.075).clamp(10.0, 22.0);
    final String store = item.shop.isNotEmpty ? item.shop : item.platformLabel;
    final String? rating = item.rating?.toStringAsFixed(1);

    return Container(
      width: w,
      height: heightFor(w),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        boxShadow: tokens.cardShadow,
      ),
      child: Material(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(radius),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: DecoratedBox(
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(radius),
              border: Border.all(color: tokens.cardBorder, width: 1),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                SizedBox(
                  width: w,
                  height: mediaHeight(w),
                  child: Stack(
                    fit: StackFit.expand,
                    children: <Widget>[
                      ShopV3Photo(
                        url: item.image,
                        bg: tokens.imageBg,
                        fit: BoxFit.cover,
                      ),
                      if (item.badge != null && item.badge!.isNotEmpty)
                        Positioned(
                          left: pad,
                          top: pad,
                          child: ShopV5PhotoBadge(
                            label: item.badge!,
                            fontSize: (w * 0.044).clamp(8.5, 11.0),
                            height: (w * 0.09).clamp(16.0, 21.0),
                            horizontalPadding: (w * 0.032).clamp(5.5, 8.0),
                          ),
                        ),
                    ],
                  ),
                ),
                Expanded(
                  child: Padding(
                    padding: EdgeInsets.fromLTRB(pad, pad, pad, pad),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        SizedBox(
                          height: titleSize * 1.22 * 2,
                          child: Text(
                            item.title,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: titleSize,
                              fontWeight: FontWeight.w500,
                              color: tokens.textPrimary,
                              height: 1.22,
                              letterSpacing: 0.05,
                            ),
                          ),
                        ),
                        const SizedBox(height: 3),
                        _V5PriceLine(
                          price: item.price,
                          originalPrice: item.originalPrice,
                          ratingText: rating,
                          tokens: tokens,
                          size: priceSize,
                        ),
                        const Spacer(),
                        Row(
                          children: <Widget>[
                            Icon(Icons.public_rounded,
                                size: storeSize + 1.5, color: tokens.textMuted),
                            const SizedBox(width: 3.5),
                            Expanded(
                              child: FittedBox(
                                fit: BoxFit.scaleDown,
                                alignment: Alignment.centerLeft,
                                child: Text(
                                  store,
                                  maxLines: 1,
                                  style: TextStyle(
                                    fontSize: storeSize,
                                    fontWeight: FontWeight.w400,
                                    color: tokens.textMuted,
                                    height: 1.25,
                                  ),
                                ),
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
        ),
      ),
    );
  }
}

/// 占位卡：与真卡同宽同高，补位为完整一张卡（不是半截）。
class ShopV5PendingCard extends StatelessWidget {
  const ShopV5PendingCard({
    super.key,
    required this.tokens,
    required this.slot,
    required this.width,
    this.onTap,
  });

  final ShopV3Tokens tokens;
  final ShopV5PendingSlot slot;
  final double width;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final double w = width;
    final double pad = ShopV5CandidateCard._pad(w);
    final double storeSize = ShopV5CandidateCard._storeSize(w);
    final double radius = (w * 0.075).clamp(10.0, 22.0);
    final bool needLogin = slot.state == "needLogin";
    final bool empty = slot.state == "empty";
    final String stateText =
        needLogin ? "登录后补价" : (empty ? "暂无同款" : "比价中…");
    return SizedBox(
      width: w,
      height: ShopV5CandidateCard.heightFor(w),
      child: GestureDetector(
        onTap: needLogin ? onTap : null,
        behavior: HitTestBehavior.opaque,
        child: Container(
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(
            color: tokens.cardBg,
            borderRadius: BorderRadius.circular(radius),
            border: Border.all(color: tokens.cardBorder, width: 1),
            boxShadow: tokens.cardShadow,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              SizedBox(
                width: w,
                height: ShopV5CandidateCard.mediaHeight(w),
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                      colors: tokens.dark
                          ? const <Color>[Color(0xFF24242A), Color(0xFF1D1D22)]
                          : const <Color>[Color(0xFFF3F4F6), Color(0xFFE8EAEE)],
                    ),
                  ),
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: <Widget>[
                      Icon(
                        needLogin
                            ? Icons.lock_outline_rounded
                            : (empty
                                ? Icons.remove_circle_outline_rounded
                                : Icons.schedule_rounded),
                        size: (w * 0.17).clamp(16.0, 22.0),
                        color: tokens.textSecondary.withValues(alpha: 0.7),
                      ),
                      SizedBox(height: (w * 0.05).clamp(4.0, 8.0)),
                      Padding(
                        padding: EdgeInsets.symmetric(horizontal: pad),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Text(
                              slot.label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: storeSize + 1.5,
                                fontWeight: FontWeight.w600,
                                color: needLogin
                                    ? tokens.textPrimary
                                    : tokens.textSecondary,
                                height: 1.2,
                              ),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              stateText,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: storeSize,
                                fontWeight: FontWeight.w500,
                                color: tokens.textMuted,
                                height: 1.2,
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (needLogin) ...<Widget>[
                        const SizedBox(height: 4),
                        Row(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Text(
                              "去登录",
                              style: TextStyle(
                                fontSize: storeSize,
                                fontWeight: FontWeight.w600,
                                color: tokens.textPrimary,
                                height: 1.2,
                              ),
                            ),
                            Icon(Icons.chevron_right_rounded,
                                size: storeSize + 2, color: tokens.textPrimary),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              Expanded(
                child: Padding(
                  padding: EdgeInsets.all(pad),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _bone(tokens, width: w * 0.52, height: 7),
                      const SizedBox(height: 6),
                      _bone(tokens, width: w * 0.34, height: 7),
                      const SizedBox(height: 8),
                      _bone(tokens, width: w * 0.42, height: 9),
                      const Spacer(),
                      Row(
                        children: <Widget>[
                          _bone(tokens, width: 8, height: 8, radius: 5),
                          const SizedBox(width: 4),
                          _bone(tokens, width: w * 0.42, height: 7),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _bone(ShopV3Tokens tokens,
      {required double width, required double height, double radius = 4}) {
    return Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: tokens.dark
            ? Colors.white.withValues(alpha: 0.07)
            : Colors.black.withValues(alpha: 0.06),
        borderRadius: BorderRadius.circular(radius),
      ),
    );
  }
}

/// 候选货架（1:1 视频排布 · 横向滑动）：一屏完整看到 3 张卡（不露半张），
/// 多于 3 张时左右滑动看下一屏（不换行、不拉高）；未到齐的平台用同尺寸占位卡占位。
class ShopV5CandidatesShelf extends StatelessWidget {
  const ShopV5CandidatesShelf({
    super.key,
    required this.tokens,
    required this.items,
    this.pending = const <ShopV5PendingSlot>[],
    this.statusLine,
    this.busy = false,
    this.footerNote,
    this.loginHint,
    this.refreshLabel,
    this.columns = 3,
    this.onTap,
    this.onPendingTap,
    this.onRefresh,
    this.onLoginHint,
    this.contentPadding = 16,
    this.gap = 8,
  });

  final ShopV3Tokens tokens;
  final List<ShopV5Item> items;
  final List<ShopV5PendingSlot> pending;
  final String? statusLine;
  final bool busy;
  final String? footerNote;
  final String? loginHint;
  final String? refreshLabel;
  final int columns;
  final void Function(ShopV5Item item)? onTap;
  final void Function(ShopV5PendingSlot slot)? onPendingTap;
  final VoidCallback? onRefresh;
  final VoidCallback? onLoginHint;
  final double contentPadding;
  final double gap;

  @override
  Widget build(BuildContext context) {
    final ShopV3Tokens t = tokens;
    final int total = items.length + pending.length;
    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double avail = constraints.maxWidth - contentPadding * 2;
        final double cardW =
            ((avail - gap * (columns - 1)) / columns).clamp(72.0, 220.0);
        // 横向展示：一屏完整看到 columns 张，多于 columns 张时左右滑动看下一屏（不换行、不拉高）。
        final double cardH = ShopV5CandidateCard.heightFor(cardW);
        final bool scrollable = total > columns;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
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
                          color: t.goodFg.withValues(alpha: 0.85),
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
                          color: t.textSecondary,
                          height: 1.3,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 8),
            ],
            SizedBox(
              height: cardH,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                clipBehavior: Clip.none,
                physics: scrollable
                    ? const BouncingScrollPhysics()
                    : const NeverScrollableScrollPhysics(),
                padding: EdgeInsets.symmetric(horizontal: contentPadding),
                itemCount: total,
                separatorBuilder: (BuildContext _, int __) =>
                    SizedBox(width: gap),
                itemBuilder: (BuildContext context, int i) =>
                    _slot(i, t, cardW),
              ),
            ),
            if ((footerNote != null && footerNote!.isNotEmpty) ||
                loginHint != null ||
                refreshLabel != null) ...<Widget>[
              const SizedBox(height: 9),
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
                          color: t.textMuted,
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
                                    color: t.textPrimary,
                                    height: 1.2,
                                  ),
                                ),
                                Icon(Icons.chevron_right_rounded,
                                    size: 14, color: t.textPrimary),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ] else if (refreshLabel != null) ...<Widget>[
                      const SizedBox(width: 10),
                      Material(
                        color: Colors.transparent,
                        child: InkWell(
                          onTap: onRefresh,
                          borderRadius: BorderRadius.circular(8),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                                vertical: 2, horizontal: 2),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: <Widget>[
                                Icon(Icons.refresh_rounded,
                                    size: 13, color: t.textSecondary),
                                const SizedBox(width: 3),
                                Text(
                                  refreshLabel!,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w500,
                                    color: t.textSecondary,
                                    height: 1.2,
                                  ),
                                ),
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

  Widget _slot(int i, ShopV3Tokens t, double cardW) {
    if (i < items.length) {
      final ShopV5Item it = items[i];
      return ShopV5CandidateCard(
        tokens: t,
        item: it,
        width: cardW,
        onTap: onTap == null ? null : () => onTap!(it),
      );
    }
    final ShopV5PendingSlot s = pending[i - items.length];
    return ShopV5PendingCard(
      tokens: t,
      slot: s,
      width: cardW,
      onTap: onPendingTap == null ? null : () => onPendingTap!(s),
    );
  }
}

// ───────────────────────────── 商品页（一张连续的卡，内含「哪里买」） ─────────────────────────────

/// 「哪里买」里的一家卖家（一个平台的一条到手价）。
class ShopV5Seller {
  const ShopV5Seller({
    required this.platformLabel,
    required this.shop,
    required this.price,
    this.platform = "",
    this.url = "",
    this.originalPrice,
    this.stockNote,
    this.promoNote,
    this.orderable = true,
  });

  final String platformLabel;
  final String shop;
  final num price;
  /// 报价来源平台 id / 商品直达链接（卡内点「查看 / 去下单」用）。
  final String platform;
  final String url;
  final num? originalPrice;

  /// 如 "有货 · 运费 ¥0"（仅传真实字段）。
  final String? stockNote;

  /// 如 "用券后 ¥99"（仅传真实字段）。
  final String? promoNote;
  final bool orderable;
}

class ShopV5ProductPage extends StatelessWidget {
  const ShopV5ProductPage({
    super.key,
    required this.tokens,
    required this.title,
    required this.price,
    required this.image,
    required this.platformLabel,
    required this.shop,
    required this.sellers,
    required this.specGroups,
    this.originalPrice,
    this.badges = const <String>[],
    this.rating,
    this.ratingCount,
    this.quantity = 1,
    this.serviceLine = "正品保障 · 7 天无理由 · 极速退款",
    this.fetchedAtLabel,
    this.actionLabel = "去下单",
    this.secondaryLabel,
    this.inline = false,
    this.onPrimary,
    this.onSecondary,
    this.onSpecTap,
    this.onSellerView,
    this.onSellerOrder,
    this.scrollController,
  });

  final ShopV3Tokens tokens;
  final String title;
  final num? price;
  final num? originalPrice;
  final String image;
  final String platformLabel;
  final String shop;
  final List<ShopV5Seller> sellers;
  final List<ShopV3SpecGroup> specGroups;
  final List<String> badges;
  final double? rating;
  final int? ratingCount;
  final int quantity;
  final String serviceLine;
  final String? fetchedAtLabel;
  final String actionLabel;

  /// 次按钮文案（缺省「去${platformLabel}查看」）。
  final String? secondaryLabel;

  /// 内嵌聊天流用（true）：不套整页壳、不占 Expanded、整卡随聊天滚。
  final bool inline;

  final VoidCallback? onPrimary;
  final VoidCallback? onSecondary;

  /// 规格点选回调（groupName, optionLabel）。
  final void Function(String groupName, String optionLabel)? onSpecTap;

  /// 「哪里买」卖家行回调。
  final void Function(ShopV5Seller seller)? onSellerView;
  final void Function(ShopV5Seller seller)? onSellerOrder;

  /// 仅预览渲染/测试用：注入初始滚动位置。
  final ScrollController? scrollController;

  Widget _card(BuildContext context, ShopV3Tokens t, String? ratingText) {
    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: t.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: t.cardBorder, width: 1),
        boxShadow: t.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          SizedBox(
            height: 316,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                ShopV3Photo(
                  url: image,
                  bg: const Color(0xFFF1F1F0),
                  fit: BoxFit.cover,
                ),
                if (badges.isNotEmpty)
                  Positioned(
                    left: 14,
                    top: 14,
                    child: ShopV5PhotoBadge(label: badges.first),
                  ),
                Positioned(
                  right: 14,
                  top: 14,
                  child: ClipOval(
                    child: BackdropFilter(
                      filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
                      child: Container(
                        width: 32,
                        height: 32,
                        color: const Color(0x731E1B18),
                        child: const Icon(Icons.favorite_border_rounded,
                            size: 17, color: Colors.white),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 14, 18, 22),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                // 视频同序：店铺行 → 标题 → 同字号价格行 + 评分人数 →
                // 整行主胶囊 → 整行次胶囊 → 键值行
                Row(
                  children: <Widget>[
                    Icon(Icons.public_rounded,
                        size: 13, color: t.textSecondary),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        shop.isNotEmpty ? shop : platformLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w500,
                          color: t.textSecondary,
                          height: 1.25,
                        ),
                      ),
                    ),
                    Icon(Icons.chevron_right_rounded,
                        size: 16, color: t.textMuted),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.w600,
                    color: t.textPrimary,
                    height: 1.32,
                    letterSpacing: 0.05,
                  ),
                ),
                const SizedBox(height: 8),
                _V5PriceLine(
                  price: price,
                  originalPrice: originalPrice,
                  ratingText: ratingText,
                  tokens: t,
                  size: 15.5,
                  ratingSize: 12.5,
                ),
                const SizedBox(height: 14),
                SizedBox(
                  width: double.infinity,
                  child: ShopV3PillButton(
                    tokens: t,
                    label: actionLabel,
                    height: 44,
                    onTap: onPrimary ?? () {},
                  ),
                ),
                const SizedBox(height: 8),
                SizedBox(
                  width: double.infinity,
                  child: ShopV3PillButton(
                    tokens: t,
                    label: secondaryLabel ??
                        "去${platformLabel.isEmpty ? "原页" : platformLabel}查看",
                    primary: false,
                    height: 40,
                    onTap: onSecondary ?? () {},
                  ),
                ),
                const SizedBox(height: 14),
                Container(height: 1, color: t.hairline),
                _V5InfoRow(
                  tokens: t,
                  label: "发货",
                  value: shop.isEmpty ? platformLabel : shop,
                ),
                Container(height: 1, color: t.hairline),
                _V5InfoRow(
                  tokens: t,
                  label: "抓取",
                  value: fetchedAtLabel == null
                      ? "刚刚实时抓取"
                      : "$fetchedAtLabel 实时抓取",
                ),
                const SizedBox(height: 14),
                Container(height: 1, color: t.hairline),
                const SizedBox(height: 16),
                for (final ShopV3SpecGroup g in specGroups) ...<Widget>[
                  Text(
                    g.name,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: t.textSecondary,
                      height: 1.2,
                    ),
                  ),
                  const SizedBox(height: 9),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: <Widget>[
                      for (final ShopV3SpecOption o in g.options)
                        _V5SpecChip(
                          tokens: t,
                          option: o,
                          onTap: (o.disabled || onSpecTap == null)
                              ? null
                              : () => onSpecTap!(g.name, o.label),
                        ),
                    ],
                  ),
                  const SizedBox(height: 16),
                ],
                Row(
                  children: <Widget>[
                    Text(
                      "数量",
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                        color: t.textSecondary,
                        height: 1.2,
                      ),
                    ),
                    const Spacer(),
                    _V5Stepper(tokens: t, quantity: quantity),
                  ],
                ),
                const SizedBox(height: 14),
                Row(
                  children: <Widget>[
                    Icon(Icons.check_circle_outline_rounded,
                        size: 13, color: t.textMuted),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        serviceLine,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: t.textMuted,
                          height: 1.3,
                        ),
                      ),
                    ),
                  ],
                ),
                if (sellers.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 18),
                  Container(height: 1, color: t.hairline),
                  const SizedBox(height: 16),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.baseline,
                    textBaseline: TextBaseline.alphabetic,
                    children: <Widget>[
                      Text(
                        "哪里买",
                        style: TextStyle(
                          fontSize: 18,
                          fontWeight: FontWeight.w600,
                          color: t.textPrimary,
                          height: 1.2,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        "${sellers.length} 家比价 · 实时抓取${fetchedAtLabel == null ? "" : " $fetchedAtLabel"}",
                        style: TextStyle(
                          fontSize: 11,
                          color: t.textMuted,
                          height: 1.2,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Container(
                    clipBehavior: Clip.antiAlias,
                    decoration: BoxDecoration(
                      color: t.cardBg,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: t.hairline, width: 1),
                    ),
                    child: Column(
                      children: <Widget>[
                        for (int i = 0; i < sellers.length; i++) ...<Widget>[
                          if (i > 0) Container(height: 1, color: t.hairline),
                          _V5SellerRow(
                            tokens: t,
                            seller: sellers[i],
                            onView: onSellerView == null
                                ? null
                                : () => onSellerView!(sellers[i]),
                            onOrder: onSellerOrder == null
                                ? null
                                : () => onSellerOrder!(sellers[i]),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final ShopV3Tokens t = tokens;
    final String? ratingText = rating == null
        ? null
        : "${rating!.toStringAsFixed(1)}${ratingCount != null ? " (${_thousands(ratingCount!)})" : ""}";
    if (inline) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(0, 4, 0, 4),
        child: _card(context, t, ratingText),
      );
    }
    return ColoredBox(
      color: t.pageBg,
      child: Column(
        children: <Widget>[
          Expanded(
            child: SingleChildScrollView(
              controller: scrollController,
              physics: scrollController == null
                  ? null
                  : const NeverScrollableScrollPhysics(),
              padding: EdgeInsets.zero,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 4, 12, 16),
                // 整页 = 一张连续的卡：顶图 + 信息全部在同一张卡面内
                child: _card(context, t, ratingText),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 视频商品页的 Delivery / Sold by 键值行：左灰标签，右深色值。
class _V5InfoRow extends StatelessWidget {
  const _V5InfoRow({
    required this.tokens,
    required this.label,
    required this.value,
  });

  final ShopV3Tokens tokens;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Row(
        children: <Widget>[
          Text(
            label,
            style: TextStyle(
              fontSize: 13,
              color: tokens.textMuted,
              height: 1.2,
            ),
          ),
          const SizedBox(width: 16),
          Expanded(
            child: Text(
              value,
              textAlign: TextAlign.right,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w500,
                color: tokens.textPrimary,
                height: 1.2,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Where to buy 行（1:1 对齐视频）：左文案列 + 价格列 + `查看` + `去下单` 横排。
class _V5SellerRow extends StatelessWidget {
  const _V5SellerRow({
    required this.tokens,
    required this.seller,
    this.onView,
    this.onOrder,
  });

  final ShopV3Tokens tokens;
  final ShopV5Seller seller;
  final VoidCallback? onView;
  final VoidCallback? onOrder;

  @override
  Widget build(BuildContext context) {
    final ShopV3Tokens t = tokens;
    final bool hasSub = seller.shop.isNotEmpty ||
        (seller.stockNote != null && seller.stockNote!.isNotEmpty) ||
        (seller.promoNote != null && seller.promoNote!.isNotEmpty);
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.public_rounded, size: 12, color: t.textSecondary),
                    const SizedBox(width: 5),
                    Flexible(
                      child: Text(
                        seller.platformLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14.5,
                          fontWeight: FontWeight.w600,
                          color: t.textPrimary,
                          height: 1.25,
                        ),
                      ),
                    ),
                  ],
                ),
                if (hasSub) ...<Widget>[
                  if (seller.shop.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 3),
                    Text(
                      seller.shop,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: t.textMuted,
                        height: 1.3,
                      ),
                    ),
                  ],
                  if (seller.stockNote != null &&
                      seller.stockNote!.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 2),
                    Text(
                      seller.stockNote!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: t.textMuted,
                        height: 1.3,
                      ),
                    ),
                  ],
                  if (seller.promoNote != null &&
                      seller.promoNote!.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 2),
                    Text(
                      seller.promoNote!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w500,
                        color: t.textSecondary,
                        height: 1.3,
                      ),
                    ),
                  ],
                ],
              ],
            ),
          ),
          const SizedBox(width: 8),
          Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                "¥${shopV3Money(seller.price)}",
                maxLines: 1,
                style: TextStyle(
                  fontSize: 15.5,
                  fontWeight: FontWeight.w600,
                  color: t.textPrimary,
                  height: 1.15,
                  fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                ),
              ),
              if (seller.originalPrice != null) ...<Widget>[
                const SizedBox(height: 2),
                Text(
                  "¥${shopV3Money(seller.originalPrice)}",
                  maxLines: 1,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w400,
                    color: t.textMuted,
                    decoration: TextDecoration.lineThrough,
                    decorationColor: t.textMuted,
                    height: 1.15,
                    fontFeatures: const <FontFeature>[
                      FontFeature.tabularFigures(),
                    ],
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(width: 10),
          ShopV3PillButton(
            tokens: t,
            label: "查看",
            primary: false,
            height: 32,
            onTap: onView ?? () {},
          ),
          const SizedBox(width: 6),
          ShopV3PillButton(
            tokens: t,
            label: seller.orderable ? "去下单" : "去原页",
            primary: true,
            height: 32,
            onTap: onOrder ?? () {},
          ),
        ],
      ),
    );
  }
}

class _V5SpecChip extends StatelessWidget {
  const _V5SpecChip({required this.tokens, required this.option, this.onTap});

  final ShopV3Tokens tokens;
  final ShopV3SpecOption option;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final bool sel = option.selected && !option.disabled;
    final Color fg = option.disabled
        ? tokens.textMuted.withValues(alpha: 0.75)
        : (sel ? tokens.primaryBtnFg : tokens.textPrimary);
    final Widget body = Container(
      constraints: const BoxConstraints(minHeight: 34),
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: sel
            ? tokens.primaryBtnBg
            : (option.disabled ? Colors.transparent : tokens.softChipBg),
        borderRadius: BorderRadius.circular(999),
        border:
            option.disabled ? Border.all(color: tokens.hairline, width: 1) : null,
      ),
      child: Align(
        widthFactor: 1,
        heightFactor: 1,
        child: Text(
          option.disabled ? "${option.label} · 无货" : option.label,
          style: TextStyle(
            fontSize: 12.5,
            fontWeight: sel ? FontWeight.w600 : FontWeight.w500,
            color: fg,
            height: 1.1,
          ),
        ),
      ),
    );
    if (onTap == null) return body;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(999),
        child: body,
      ),
    );
  }
}

class _V5Stepper extends StatelessWidget {
  const _V5Stepper({required this.tokens, required this.quantity});

  final ShopV3Tokens tokens;
  final int quantity;

  @override
  Widget build(BuildContext context) {
    Widget btn(IconData icon, {bool muted = false}) => Container(
          width: 28,
          height: 28,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: tokens.softChipBg,
          ),
          child: Icon(icon,
              size: 15,
              color: muted
                  ? tokens.textMuted.withValues(alpha: 0.6)
                  : tokens.textPrimary),
        );
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        btn(Icons.remove_rounded, muted: quantity <= 1),
        SizedBox(
          width: 32,
          child: Center(
            child: Text(
              "$quantity",
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w600,
                color: tokens.textPrimary,
                fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
              ),
            ),
          ),
        ),
        btn(Icons.add_rounded),
      ],
    );
  }
}

// ───────────────────────────── 下单流程（对照 Grok Bot 11-10 视频 Buy now 之后） ─────────────────────────────
//
// 视频里的下单链路（`chk_b.jpg` 后两行 / `n10_113.png` / `n10_119.png`）：
//   1. 用户气泡 = 下单动作：「Buy the Copper kettle from Pine Street Goods for https://…」（链接为强调色）；
//   2. 助理侧一行进度：圆形头像 + 「Buying the copper kettle」；
//   3. 助理一句结果说明：「Saved $6.40 with SAVE10. X Money may charge a little over the total for a tax or shipping change.」；
//   4. 下单汇总卡（一张连续卡）：店铺方块字标 + 店名 + 域名 → 商品缩略图 + 标题 →
//      左侧「Summary」标签列 + 右侧逐行（1 item / Promo SAVE10 / Shipping / Tax）→ 细线 → Total。

/// 视频同款：下单动作气泡（用户侧）。链接用强调色，与正文同一气泡。
class ShopV5BuyPrompt extends StatelessWidget {
  const ShopV5BuyPrompt({
    super.key,
    required this.tokens,
    required this.text,
    this.url,
    this.maxWidth = 300,
  });

  final ShopV3Tokens tokens;
  final String text;
  final String? url;
  final double maxWidth;

  @override
  Widget build(BuildContext context) {
    final Color link = tokens.dark
        ? const Color(0xFFFF7A80)
        : const Color(0xFFD92D4B);
    return Align(
      alignment: Alignment.centerRight,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 10),
          decoration: BoxDecoration(
            color: tokens.primaryBtnBg,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                text,
                style: TextStyle(
                  fontSize: 15,
                  height: 1.42,
                  fontWeight: FontWeight.w500,
                  color: tokens.primaryBtnFg,
                ),
              ),
              if (url != null && url!.isNotEmpty) ...<Widget>[
                const SizedBox(height: 3),
                Text(
                  url!,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    height: 1.35,
                    fontWeight: FontWeight.w500,
                    color: link,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// 视频同款：下单进行中行（助理侧）：圆形头像 + 一行灰字「正在下单 · xxx」。
class ShopV5BuyingRow extends StatelessWidget {
  const ShopV5BuyingRow({
    super.key,
    required this.tokens,
    required this.text,
  });

  final ShopV3Tokens tokens;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.centerLeft,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Container(
            width: 26,
            height: 26,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: tokens.softChipBg,
              border: Border.all(color: tokens.cardBorder, width: 1),
            ),
            child: Icon(Icons.auto_awesome_rounded,
                size: 13, color: tokens.textSecondary),
          ),
          const SizedBox(width: 9),
          Flexible(
            child: Text(
              text,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w400,
                color: tokens.textSecondary,
                height: 1.3,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 下单汇总卡里的一行（1 件 / 优惠 / 运费 …）。
class ShopV5OrderLine {
  const ShopV5OrderLine({
    required this.label,
    required this.value,
    this.muted = false,
  });

  final String label;
  final String value;
  final bool muted;
}

/// 视频同款：下单确认（支付前）卡 —— 点 Buy now / 去下单 之后、真正扣款之前出现的确认卡。
/// 对照视频帧 `payf_01.png`（"Gift / For Eric Zakariasson / … / Pay with X Money / Cancel / Pay $68.56"）：
///   顶部 左标签列（Gift）+ 右内容列（粗体标题 → 灰说明行 → 绿色履约行）→ 细线 →
///   「Pay with」支付方式行（小徽标 + 名称 + 上下箭头）→ 细线 → Cancel 浅灰胶囊 + Pay 黑胶囊。
class ShopV5CheckoutCard extends StatelessWidget {
  const ShopV5CheckoutCard({
    super.key,
    required this.tokens,
    required this.title,
    required this.payAmount,
    required this.payMethod,
    this.label = "订单",
    this.lines = const <String>[],
    this.highlight,
    this.payLabel = "支付方式",
    this.cancelLabel = "取消",
    this.payPrefix = "支付",
    this.onCancel,
    this.onPay,
  });

  final ShopV3Tokens tokens;

  /// 左列标签（视频里是 "Gift"，订单场景传 "订单"）。
  final String label;

  /// 右列粗体标题。
  final String title;

  /// 右列灰色说明行（数量 / 店铺 / 优惠 …）。
  final List<String> lines;

  /// 右列绿色履约行（视频："Arrives by Dec 19, in time for Dec 23"）。
  final String? highlight;

  final String payLabel;
  final String payMethod;
  final String payAmount;
  final String cancelLabel;
  final String payPrefix;
  final VoidCallback? onCancel;
  final VoidCallback? onPay;

  @override
  Widget build(BuildContext context) {
    final ShopV3Tokens t = tokens;
    return Container(
      decoration: BoxDecoration(
        color: t.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: t.cardBorder, width: 1),
        boxShadow: t.cardShadow,
      ),
      padding: const EdgeInsets.fromLTRB(18, 18, 18, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              SizedBox(
                width: 64,
                child: Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Text(
                    label,
                    style: TextStyle(
                      fontSize: 14.5,
                      fontWeight: FontWeight.w400,
                      color: t.textMuted,
                      height: 1.3,
                    ),
                  ),
                ),
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                        color: t.textPrimary,
                        height: 1.35,
                      ),
                    ),
                    for (final String l in lines) ...<Widget>[
                      const SizedBox(height: 4),
                      Text(
                        l,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w400,
                          color: t.textSecondary,
                          height: 1.4,
                        ),
                      ),
                    ],
                    if (highlight != null && highlight!.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 4),
                      Text(
                        highlight!,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                          color: t.goodFg,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          Container(height: 1, color: t.hairline),
          const SizedBox(height: 14),
          Row(
            children: <Widget>[
              SizedBox(
                width: 64,
                child: Text(
                  payLabel,
                  style: TextStyle(
                    fontSize: 14.5,
                    fontWeight: FontWeight.w400,
                    color: t.textMuted,
                    height: 1.3,
                  ),
                ),
              ),
              Container(
                width: 26,
                height: 19,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: t.primaryBtnBg,
                  borderRadius: BorderRadius.circular(5),
                ),
                child: Icon(Icons.account_balance_wallet_rounded,
                    size: 12, color: t.primaryBtnFg),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  payMethod,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w500,
                    color: t.textPrimary,
                    height: 1.3,
                  ),
                ),
              ),
              Icon(Icons.unfold_more_rounded, size: 18, color: t.textMuted),
            ],
          ),
          const SizedBox(height: 14),
          Container(height: 1, color: t.hairline),
          const SizedBox(height: 16),
          Row(
            children: <Widget>[
              Expanded(
                flex: 10,
                child: SizedBox(
                  width: double.infinity,
                  child: ShopV3PillButton(
                    tokens: t,
                    label: cancelLabel,
                    primary: false,
                    height: 50,
                    onTap: onCancel,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                flex: 11,
                child: SizedBox(
                  width: double.infinity,
                  child: ShopV3PillButton(
                    tokens: t,
                    label: "$payPrefix $payAmount",
                    primary: true,
                    height: 50,
                    onTap: onPay,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// 视频同款：下单汇总卡（一张连续卡）。
/// 结构 = 店标方块 + 店名/域名 → 缩略图 + 标题 → 左「汇总」标签列 + 右侧逐行金额 → 细线 → 合计。
class ShopV5OrderSummaryCard extends StatelessWidget {
  const ShopV5OrderSummaryCard({
    super.key,
    required this.tokens,
    required this.storeName,
    required this.storeInitial,
    required this.image,
    required this.title,
    required this.lines,
    required this.total,
    this.storeDomain,
    this.summaryLabel = "汇总",
    this.totalLabel = "合计",
    this.footnote,
  });

  final ShopV3Tokens tokens;
  final String storeName;
  final String storeInitial;
  final String? storeDomain;
  final String image;
  final String title;
  final List<ShopV5OrderLine> lines;
  final String total;
  final String summaryLabel;
  final String totalLabel;
  final String? footnote;

  @override
  Widget build(BuildContext context) {
    final ShopV3Tokens t = tokens;
    final TextStyle numStyle = TextStyle(
      fontSize: 13.5,
      fontWeight: FontWeight.w500,
      color: t.textPrimary,
      height: 1.3,
      fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
    );
    return Container(
      decoration: BoxDecoration(
        color: t.cardBg,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: t.cardBorder, width: 1),
        boxShadow: t.cardShadow,
      ),
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 26,
                height: 26,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: t.softChipBg,
                  borderRadius: BorderRadius.circular(7),
                ),
                child: Text(
                  storeInitial,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: t.textSecondary,
                    height: 1.1,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      storeName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: t.textPrimary,
                        height: 1.25,
                      ),
                    ),
                    if (storeDomain != null && storeDomain!.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 1),
                      Text(
                        storeDomain!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w400,
                          color: t.textMuted,
                          height: 1.25,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Row(
            children: <Widget>[
              ClipRRect(
                borderRadius: BorderRadius.circular(12),
                child: SizedBox(
                  width: 44,
                  height: 44,
                  child: ShopV3Photo(
                    url: image,
                    bg: t.imageBg,
                    fit: BoxFit.cover,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14.5,
                    fontWeight: FontWeight.w600,
                    color: t.textPrimary,
                    height: 1.3,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              SizedBox(
                width: 64,
                child: Text(
                  summaryLabel,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w400,
                    color: t.textMuted,
                    height: 1.3,
                  ),
                ),
              ),
              Expanded(
                child: Column(
                  children: <Widget>[
                    for (final ShopV5OrderLine l in lines)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Row(
                          children: <Widget>[
                            Expanded(
                              child: Text(
                                l.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 13.5,
                                  fontWeight: FontWeight.w400,
                                  color: l.muted ? t.textMuted : t.textPrimary,
                                  height: 1.3,
                                ),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Text(
                              l.value,
                              maxLines: 1,
                              style: numStyle.copyWith(
                                color: l.muted ? t.textMuted : t.textPrimary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    Container(height: 1, color: t.hairline),
                    const SizedBox(height: 10),
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            totalLabel,
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w600,
                              color: t.textPrimary,
                              height: 1.3,
                            ),
                          ),
                        ),
                        Text(
                          total,
                          style: numStyle.copyWith(
                            fontSize: 15.5,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                    if (footnote != null && footnote!.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 8),
                      Align(
                        alignment: Alignment.centerLeft,
                        child: Text(
                          footnote!,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w400,
                            color: t.textMuted,
                            height: 1.35,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}