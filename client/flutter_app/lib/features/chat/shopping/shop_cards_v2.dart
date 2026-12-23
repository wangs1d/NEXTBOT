/// 手机端购物卡 V2（对标 Grok Bot 购物卡）——2026-12-22 重设计稿。
///
/// 设计要点：
///   1. 图片优先：卡片上半是大圆角实拍图，徽章直接压在图上（深色磨砂小胶囊），
///      不再有厚重的分区标题栏/外框描边；
///   2. 信息分层只留四行：标题（2 行）→ 平台/店铺 → 价格 → 操作；
///      次要信息（缺失平台、抓取时间）降到 11~12px 弱化文字，不再用黄色告警块；
///   3. 按钮统一为胶囊：主按钮反色实心（选它 / 去下单）+ 次按钮白底细描边（详情），
///      行内次级动作全部降级为文字链，不再堆一排小按钮；
///   4. 一屏露 1.6 张卡（0.66 视口宽），横滑逐卡吸附；顶部只留一行标题 + 排序胶囊；
///   5. 支持「比价中 / 部分结果」态：先出已拿到的真实报价，其余平台以状态胶囊
///      （比价中 / 待登录）挂在顶部，不阻塞卡片展示。
///
/// 本文件是设计稿组件（预览渲染用），尚未替换线上旧卡；
/// 入参仍对齐服务端 `extra.shopping` 字段，后续可原地接入 buildShoppingCard。
library;

import "dart:ui" show FontFeature, ImageFilter;

import "package:flutter/material.dart";

import "../../../core/config/media_url.dart";
import "../../../mobile_ui/mobile_theme.dart";
import "../media_disk_cache.dart";

// ───────────────────────────── 设计 token ─────────────────────────────

/// V2 卡片配色：从手机端 [MobilePalette] 派生，保证深浅主题跟壳一致。
@immutable
class ShopV2Tokens {
  const ShopV2Tokens({
    required this.dark,
    required this.pageBg,
    required this.cardBg,
    required this.cardBorder,
    required this.textPrimary,
    required this.textSecondary,
    required this.textMuted,
    required this.primaryBtnBg,
    required this.primaryBtnFg,
    required this.secondaryBtnBorder,
    required this.chipBg,
    required this.chipBorder,
    required this.hairline,
    required this.softAccentBg,
    required this.softAccentFg,
    required this.cardShadow,
  });

  final bool dark;
  final Color pageBg;
  final Color cardBg;
  final Color cardBorder;
  final Color textPrimary;
  final Color textSecondary;
  final Color textMuted;
  final Color primaryBtnBg;
  final Color primaryBtnFg;
  final Color secondaryBtnBorder;
  final Color chipBg;
  final Color chipBorder;
  final Color hairline;
  final Color softAccentBg;
  final Color softAccentFg;
  final List<BoxShadow> cardShadow;

  factory ShopV2Tokens.of(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    if (dark) {
      return ShopV2Tokens(
        dark: true,
        pageBg: p.background,
        cardBg: const Color(0xFF1E1E22),
        cardBorder: Colors.white.withValues(alpha: 0.07),
        textPrimary: p.textPrimary,
        textSecondary: p.textSecondary,
        textMuted: p.textMuted,
        primaryBtnBg: p.accent,
        primaryBtnFg: p.onAccent,
        secondaryBtnBorder: Colors.white.withValues(alpha: 0.16),
        chipBg: const Color(0xFF26262B),
        chipBorder: Colors.white.withValues(alpha: 0.06),
        hairline: Colors.white.withValues(alpha: 0.08),
        softAccentBg: const Color(0xFF16321F),
        softAccentFg: const Color(0xFF5FD98A),
        cardShadow: const <BoxShadow>[],
      );
    }
    return ShopV2Tokens(
      dark: false,
      pageBg: p.background,
      cardBg: Colors.white,
      cardBorder: Colors.black.withValues(alpha: 0.06),
      textPrimary: p.textPrimary,
      textSecondary: p.textSecondary,
      textMuted: p.textMuted,
      primaryBtnBg: p.accent,
      primaryBtnFg: p.onAccent,
      secondaryBtnBorder: Colors.black.withValues(alpha: 0.12),
      chipBg: Colors.white,
      chipBorder: Colors.black.withValues(alpha: 0.08),
      hairline: Colors.black.withValues(alpha: 0.06),
      softAccentBg: const Color(0xFFE8F6EC),
      softAccentFg: const Color(0xFF1F8A46),
      cardShadow: <BoxShadow>[
        BoxShadow(
          color: Colors.black.withValues(alpha: 0.05),
          blurRadius: 18,
          offset: const Offset(0, 6),
        ),
      ],
    );
  }
}

/// 价格格式：整数不带小数，非整数保留 1~2 位（¥69 / ¥95.9）。
String shopV2Money(num? price) {
  if (price == null) return "";
  final String s = price is int
      ? price.toString()
      : price.toStringAsFixed(price == price.roundToDouble() ? 0 : 2);
  if (s.contains(".")) {
    return s.replaceFirst(RegExp(r"0+$"), "").replaceFirst(RegExp(r"\.$"), "");
  }
  return s;
}

const Map<String, Color> _platformColors = <String, Color>{
  "jd": Color(0xFFE1251B),
  "taobao": Color(0xFFFF5000),
  "tmall": Color(0xFFFF0036),
  "pdd": Color(0xFFE02E24),
  "douyin": Color(0xFF161823),
  "suning": Color(0xFFF5A200),
  "smzdm": Color(0xFF1F87E8),
  "meituan": Color(0xFFF5C600),
  "damai": Color(0xFFE60012),
  "maoyan": Color(0xFFE60012),
};

const Map<String, String> _platformGlyphs = <String, String>{
  "jd": "京",
  "taobao": "淘",
  "tmall": "猫",
  "pdd": "拼",
  "douyin": "抖",
  "suning": "苏",
  "smzdm": "买",
  "meituan": "团",
  "damai": "麦",
  "maoyan": "眼",
};

/// 平台小标：14~18px 圆角方块 + 单字。
class ShopV2PlatformMark extends StatelessWidget {
  const ShopV2PlatformMark({
    super.key,
    required this.platform,
    required this.label,
    this.size = 17,
  });

  final String platform;
  final String label;
  final double size;

  @override
  Widget build(BuildContext context) {
    final Color bg = _platformColors[platform] ?? const Color(0xFF7A7A85);
    final String glyph =
        _platformGlyphs[platform] ?? (label.isNotEmpty ? label.substring(0, 1) : "商");
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(size * 0.32),
      ),
      child: Text(
        glyph,
        style: TextStyle(
          fontSize: size * 0.58,
          fontWeight: FontWeight.w700,
          color: Colors.white,
          height: 1,
        ),
      ),
    );
  }
}

/// 压在图上的磨砂小胶囊（"最合适 / 最低价 / 自营"）。
class ShopV2PhotoBadge extends StatelessWidget {
  const ShopV2PhotoBadge({super.key, required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(999),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 10, sigmaY: 10),
        child: Container(
          height: 24,
          padding: const EdgeInsets.symmetric(horizontal: 9),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: const Color(0xB01A1A1E),
            borderRadius: BorderRadius.circular(999),
          ),
          child: Text(
            label,
            style: const TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w600,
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

/// V2 胶囊按钮：primary 反色实心 / secondary 细描边透明底。
class ShopV2PillButton extends StatelessWidget {
  const ShopV2PillButton({
    super.key,
    required this.tokens,
    required this.label,
    this.primary = true,
    this.height = 38,
    this.onTap,
    this.expand = true,
  });

  final ShopV2Tokens tokens;
  final String label;
  final bool primary;
  final double height;
  final VoidCallback? onTap;
  final bool expand;

  @override
  Widget build(BuildContext context) {
    final Widget body = Container(
      height: height,
      alignment: Alignment.center,
      padding: const EdgeInsets.symmetric(horizontal: 16),
      decoration: BoxDecoration(
        color: primary ? tokens.primaryBtnBg : Colors.transparent,
        borderRadius: BorderRadius.circular(999),
        border: primary
            ? null
            : Border.all(color: tokens.secondaryBtnBorder, width: 1),
      ),
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 13,
          fontWeight: FontWeight.w600,
          height: 1.1,
          letterSpacing: 0.1,
          color: primary ? tokens.primaryBtnFg : tokens.textPrimary,
        ),
      ),
    );
    final Widget tappable = Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(999),
        child: body,
      ),
    );
    return expand
        ? SizedBox(width: double.infinity, child: tappable)
        : IntrinsicWidth(child: tappable);
  }
}

/// 商品图（统一走磁盘缓存 + 圆角裁切，失败回退柔和底板）。
class ShopV2Photo extends StatelessWidget {
  const ShopV2Photo({
    super.key,
    required this.url,
    this.radius = 18,
    this.fit = BoxFit.contain,
    this.cacheWidth,
  });

  final String url;
  final double radius;
  final BoxFit fit;
  final int? cacheWidth;

  @override
  Widget build(BuildContext context) {
    final Widget fallback = DecoratedBox(
      decoration: const BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[Color(0xFFF5F6F8), Color(0xFFE6E9EE)],
        ),
      ),
      child: Center(
        child: Icon(
          Icons.inventory_2_outlined,
          size: 26,
          color: Colors.black.withValues(alpha: 0.16),
        ),
      ),
    );
    // 商详/搜索图多为白底方图：统一铺白底再 contain，图上的卖点文字不会被 cover 裁掉。
    final Widget child = url.isEmpty
        ? fallback
        : ColoredBox(
            color: Colors.white,
            child: CachedMediaImage(
              url: MediaUrl.resolve(url),
              fit: fit,
              cacheWidth: cacheWidth,
              loadingBuilder: (BuildContext c) => fallback,
              errorBuilder: (BuildContext c, Object e, StackTrace? s) =>
                  fallback,
            ),
          );
    return ClipRRect(
      borderRadius: BorderRadius.circular(radius),
      child: child,
    );
  }
}

/// 价格排版：¥ 小号 + 数字大号 + 可选划线原价。
class ShopV2Price extends StatelessWidget {
  const ShopV2Price({
    super.key,
    required this.tokens,
    required this.price,
    this.numberSize = 23,
    this.originalPrice,
    this.suffix,
  });

  final ShopV2Tokens tokens;
  final num? price;
  final double numberSize;
  final num? originalPrice;
  final String? suffix;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.baseline,
      textBaseline: TextBaseline.alphabetic,
      children: <Widget>[
        Text(
          "¥",
          style: TextStyle(
            fontSize: numberSize * 0.58,
            fontWeight: FontWeight.w700,
            color: tokens.textPrimary,
            height: 1,
          ),
        ),
        const SizedBox(width: 1),
        Text(
          price == null ? "--" : shopV2Money(price),
          style: TextStyle(
            fontSize: numberSize,
            fontWeight: FontWeight.w700,
            color: tokens.textPrimary,
            height: 1,
            letterSpacing: -0.4,
            fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
          ),
        ),
        if (suffix != null) ...<Widget>[
          const SizedBox(width: 5),
          Text(
            suffix!,
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              color: tokens.textSecondary,
              height: 1,
            ),
          ),
        ],
        if (originalPrice != null) ...<Widget>[
          const SizedBox(width: 6),
          Text(
            "¥${shopV2Money(originalPrice)}",
            style: TextStyle(
              fontSize: 12,
              color: tokens.textMuted,
              decoration: TextDecoration.lineThrough,
              decorationColor: tokens.textMuted,
              height: 1,
            ),
          ),
        ],
      ],
    );
  }
}

// ───────────────────────────── 候选卡（轮播） ─────────────────────────────

/// 平台比价进度（"比价中 / 部分结果"态用）。
class ShopV2PlatformState {
  const ShopV2PlatformState({
    required this.platform,
    required this.label,
    required this.state,
    this.count = 0,
  });

  final String platform;
  final String label;

  /// done=已拿到真实报价 / loading=比价中 / needLogin=待登录 / empty=无同款
  final String state;
  final int count;
}

class ShopV2CandidateItem {
  ShopV2CandidateItem({
    required this.title,
    required this.price,
    required this.platform,
    required this.platformLabel,
    required this.shop,
    required this.image,
    required this.url,
    this.best = false,
    this.bestLabel = "最合适",
    this.orderable = true,
    this.badge,
    this.originalPrice,
    this.fetchedAtLabel,
  });

  final String title;
  final num? price;
  final String platform;
  final String platformLabel;
  final String shop;
  final String image;
  final String url;
  final bool best;
  final String bestLabel;
  final bool orderable;
  final String? badge;
  final num? originalPrice;
  final String? fetchedAtLabel;

  factory ShopV2CandidateItem.fromMap(Map<String, dynamic> m, {required bool best, required String bestLabel}) {
    return ShopV2CandidateItem(
      title: (m["title"] ?? "").toString(),
      price: m["price"] is num ? m["price"] as num : null,
      platform: (m["platform"] ?? "").toString(),
      platformLabel: (m["platformLabel"] ?? "").toString(),
      shop: (m["shop"] ?? "").toString(),
      image: (m["image"] ?? "").toString(),
      url: (m["url"] ?? "").toString(),
      best: best,
      bestLabel: bestLabel,
      orderable: m["orderable"] != false,
      badge: m["badge"]?.toString(),
      originalPrice: m["originalPrice"] is num ? m["originalPrice"] as num : null,
      fetchedAtLabel: m["fetchedAtLabel"]?.toString(),
    );
  }
}

/// 单张候选卡（Grok Bot 同构：大图 → 标题 → 平台/店铺 → 价格 → 双胶囊按钮）。
class ShopV2CandidateCard extends StatelessWidget {
  const ShopV2CandidateCard({
    super.key,
    required this.tokens,
    required this.item,
    this.width = 236,
    this.mediaHeight = 176,
    this.onDetail,
    this.onSelect,
  });

  final ShopV2Tokens tokens;
  final ShopV2CandidateItem item;
  final double width;
  final double mediaHeight;
  final VoidCallback? onDetail;
  final VoidCallback? onSelect;

  @override
  Widget build(BuildContext context) {
    final List<String> badges = <String>[
      if (item.best) item.bestLabel,
      if (item.badge != null && item.badge!.isNotEmpty) item.badge!,
    ];
    final String storeLine = item.shop.isEmpty ? item.platformLabel : item.shop;
    return Container(
      width: width,
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(6, 6, 6, 0),
            child: SizedBox(
              height: mediaHeight,
              child: Stack(
                fit: StackFit.expand,
                children: <Widget>[
                  ShopV2Photo(url: item.image, radius: 19),
                  if (badges.isNotEmpty)
                    Positioned(
                      left: 10,
                      top: 10,
                      child: Row(
                        children: <Widget>[
                          for (int i = 0; i < badges.length; i++) ...<Widget>[
                            if (i > 0) const SizedBox(width: 6),
                            ShopV2PhotoBadge(label: badges[i]),
                          ],
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 9, 14, 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  item.title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14.5,
                    fontWeight: FontWeight.w600,
                    color: tokens.textPrimary,
                    height: 1.32,
                    letterSpacing: 0.05,
                  ),
                ),
                const SizedBox(height: 6),
                Row(
                  children: <Widget>[
                    ShopV2PlatformMark(
                      platform: item.platform,
                      label: item.platformLabel,
                      size: 16,
                    ),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        item.platformLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w500,
                          color: tokens.textSecondary,
                          height: 1.2,
                        ),
                      ),
                    ),
                    Text(
                      item.fetchedAtLabel ?? "",
                      style: TextStyle(
                        fontSize: 11,
                        color: tokens.textMuted,
                        height: 1.2,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                ShopV2Price(
                  tokens: tokens,
                  price: item.price,
                  originalPrice: item.originalPrice,
                ),
                const SizedBox(height: 6),
                Row(
                  children: <Widget>[
                    Icon(
                      Icons.storefront_outlined,
                      size: 13,
                      color: tokens.textMuted,
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        storeLine,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: tokens.textMuted,
                          height: 1.2,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Container(height: 1, color: tokens.hairline),
                const SizedBox(height: 10),
                Row(
                  children: <Widget>[
                    Expanded(
                      flex: 4,
                      child: ShopV2PillButton(
                        tokens: tokens,
                        label: "详情",
                        primary: false,
                        onTap: onDetail,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      flex: 6,
                      child: ShopV2PillButton(
                        tokens: tokens,
                        label: item.orderable ? "去下单" : "选它",
                        primary: true,
                        onTap: onSelect,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 候选比价模块（标题行 + 平台状态胶囊 + 横滑轮播 + 页脚弱提示）。
class ShopV2CandidatesSection extends StatelessWidget {
  const ShopV2CandidatesSection({
    super.key,
    required this.tokens,
    required this.title,
    required this.subtitle,
    required this.items,
    this.platformStates,
    this.sortLabel = "到手价",
    this.missingNote,
    this.sourceNote,
    this.refreshLabel = "换一批",
    this.busy = false,
    this.comparingMore = 0,
    this.loginHint,
    this.onDetail,
    this.onSelect,
    this.onRefresh,
    this.onLoginHint,
    this.initialPage = 0,
    this.contentPadding = 16,
  });

  final ShopV2Tokens tokens;
  final String title;
  final String subtitle;
  final List<ShopV2CandidateItem> items;
  final List<ShopV2PlatformState>? platformStates;
  final String sortLabel;
  final String? missingNote;
  final String? sourceNote;
  final String refreshLabel;
  final bool busy;

  /// 仍在比价的平台数（>0 时页脚显示"还在比 X 家…"）。
  final int comparingMore;
  final String? loginHint;
  final void Function(ShopV2CandidateItem item)? onDetail;
  final void Function(ShopV2CandidateItem item)? onSelect;
  final VoidCallback? onRefresh;
  final VoidCallback? onLoginHint;
  final int initialPage;
  final double contentPadding;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Padding(
          padding: EdgeInsets.symmetric(horizontal: contentPadding),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: tokens.textPrimary,
                        height: 1.25,
                        letterSpacing: 0.1,
                      ),
                    ),
                    if (subtitle.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12,
                          color: tokens.textSecondary,
                          height: 1.3,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 10),
              _SortPill(tokens: tokens, label: sortLabel),
            ],
          ),
        ),
        if (platformStates != null && platformStates!.isNotEmpty) ...<Widget>[
          const SizedBox(height: 9),
          _PlatformStateStrip(
            tokens: tokens,
            states: platformStates!,
            contentPadding: contentPadding,
          ),
        ],
        const SizedBox(height: 10),
        SizedBox(
          height: _cardHeight(items, tokens),
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            padding: EdgeInsets.symmetric(horizontal: contentPadding),
            itemCount: items.length,
            separatorBuilder: (BuildContext _, int __) => const SizedBox(width: 12),
            itemBuilder: (BuildContext context, int i) {
              final ShopV2CandidateItem it = items[i];
              return ShopV2CandidateCard(
                tokens: tokens,
                item: it,
                onDetail: onDetail == null ? null : () => onDetail!(it),
                onSelect: onSelect == null ? null : () => onSelect!(it),
              );
            },
          ),
        ),
        const SizedBox(height: 10),
        Padding(
          padding: EdgeInsets.symmetric(horizontal: contentPadding),
          child: Row(
            children: <Widget>[
              _PageDots(count: items.length, initialPage: initialPage, tokens: tokens),
              const Spacer(),
              if (busy)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    SizedBox(
                      width: 11,
                      height: 11,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: tokens.textSecondary,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      comparingMore > 0 ? "还有 $comparingMore 家正在比价…" : "正在比价…",
                      style: TextStyle(
                        fontSize: 12,
                        color: tokens.textSecondary,
                      ),
                    ),
                  ],
                )
              else if (onRefresh != null)
                _TextAction(tokens: tokens, label: refreshLabel, onTap: onRefresh!),
            ],
          ),
        ),
        if (missingNote != null || loginHint != null) ...<Widget>[
          const SizedBox(height: 6),
          Padding(
            padding: EdgeInsets.symmetric(horizontal: contentPadding),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (missingNote != null)
                  Row(
                    children: <Widget>[
                      Icon(Icons.info_outline_rounded,
                          size: 12.5, color: tokens.textMuted),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          missingNote!,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: tokens.textMuted,
                            height: 1.3,
                          ),
                        ),
                      ),
                    ],
                  ),
                if (loginHint != null) ...<Widget>[
                  if (missingNote != null) const SizedBox(height: 6),
                  _TextAction(
                    tokens: tokens,
                    label: loginHint!,
                    onTap: onLoginHint,
                    trailingChevron: true,
                    emphasize: true,
                  ),
                ],
              ],
            ),
          ),
        ],
        if (sourceNote != null) ...<Widget>[
          const SizedBox(height: 5),
          Padding(
            padding: EdgeInsets.symmetric(horizontal: contentPadding),
            child: Text(
              sourceNote!,
              style: TextStyle(fontSize: 10.5, color: tokens.textMuted, height: 1.3),
            ),
          ),
        ],
      ],
    );
  }

  double _cardHeight(List<ShopV2CandidateItem> items, ShopV2Tokens tokens) {
    // 6(上) + 176(图) + 9 + 38(标题2行) + 6 + 17(平台行) + 6 + 24(价格) + 6
    // + 16(店铺行) + 10 + 1 + 10 + 38(按钮) + 10(下) ≈ 373 → 留 6 余量
    return 380;
  }
}

class _SortPill extends StatelessWidget {
  const _SortPill({required this.tokens, required this.label});

  final ShopV2Tokens tokens;
  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      height: 28,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        color: tokens.chipBg,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: tokens.chipBorder, width: 1),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w500,
              color: tokens.textPrimary,
              height: 1.1,
            ),
          ),
          const SizedBox(width: 2),
          Icon(Icons.keyboard_arrow_down_rounded,
              size: 15, color: tokens.textSecondary),
        ],
      ),
    );
  }
}

class _PlatformStateStrip extends StatelessWidget {
  const _PlatformStateStrip({
    required this.tokens,
    required this.states,
    required this.contentPadding,
  });

  final ShopV2Tokens tokens;
  final List<ShopV2PlatformState> states;
  final double contentPadding;

  @override
  Widget build(BuildContext context) {
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: EdgeInsets.symmetric(horizontal: contentPadding),
      child: Row(
        children: <Widget>[
          for (int i = 0; i < states.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(width: 6),
            _PlatformStateChip(tokens: tokens, state: states[i]),
          ],
        ],
      ),
    );
  }
}

class _PlatformStateChip extends StatelessWidget {
  const _PlatformStateChip({required this.tokens, required this.state});

  final ShopV2Tokens tokens;
  final ShopV2PlatformState state;

  @override
  Widget build(BuildContext context) {
    final bool done = state.state == "done";
    final bool loading = state.state == "loading";
    final bool needLogin = state.state == "needLogin";
    final bool empty = state.state == "empty";
    final Color fg = needLogin
        ? tokens.textPrimary
        : (done ? tokens.textSecondary : tokens.textMuted);
    final Widget lead;
    if (done) {
      lead = Icon(Icons.check_rounded, size: 12, color: tokens.softAccentFg);
    } else if (loading) {
      lead = SizedBox(
        width: 10,
        height: 10,
        child: CircularProgressIndicator(
          strokeWidth: 1.5,
          color: tokens.textSecondary,
        ),
      );
    } else if (needLogin) {
      lead = Icon(Icons.lock_outline_rounded, size: 11.5, color: tokens.textPrimary);
    } else {
      lead = Icon(Icons.remove_rounded, size: 12, color: tokens.textMuted);
    }
    final String suffix = switch (state.state) {
      "done" => state.count > 0 ? " ${state.count}" : "",
      "loading" => " 比价中",
      "needLogin" => " 待登录",
      "empty" => " 无同款",
      _ => "",
    };
    return Container(
      height: 27,
      padding: const EdgeInsets.symmetric(horizontal: 9),
      decoration: BoxDecoration(
        color: loading || needLogin ? tokens.chipBg : Colors.transparent,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(
          color: loading || needLogin ? tokens.chipBorder : tokens.cardBorder,
          width: 1,
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          lead,
          const SizedBox(width: 4),
          Opacity(
            opacity: empty ? 0.62 : 1,
            child: Text(
              "${state.label}$suffix",
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: needLogin || loading ? FontWeight.w600 : FontWeight.w500,
                color: fg,
                height: 1.1,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _PageDots extends StatelessWidget {
  const _PageDots({required this.count, required this.initialPage, required this.tokens});

  final int count;
  final int initialPage;
  final ShopV2Tokens tokens;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (int i = 0; i < count; i++) ...<Widget>[
          if (i > 0) const SizedBox(width: 5),
          AnimatedContainer(
            duration: const Duration(milliseconds: 180),
            width: i == initialPage ? 16 : 6,
            height: 6,
            decoration: BoxDecoration(
              color: i == initialPage
                  ? tokens.textPrimary
                  : tokens.textMuted.withValues(alpha: 0.45),
              borderRadius: BorderRadius.circular(3),
            ),
          ),
        ],
      ],
    );
  }
}

class _TextAction extends StatelessWidget {
  const _TextAction({
    required this.tokens,
    required this.label,
    this.onTap,
    this.trailingChevron = false,
    this.emphasize = false,
  });

  final ShopV2Tokens tokens;
  final String label;
  final VoidCallback? onTap;
  final bool trailingChevron;
  final bool emphasize;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                label,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: emphasize ? FontWeight.w600 : FontWeight.w500,
                  color: emphasize ? tokens.textPrimary : tokens.textSecondary,
                  height: 1.25,
                ),
              ),
              if (trailingChevron)
                Icon(Icons.chevron_right_rounded,
                    size: 15,
                    color: emphasize ? tokens.textPrimary : tokens.textSecondary),
            ],
          ),
        ),
      ),
    );
  }
}

// ───────────────────────────── 商品详情页 ─────────────────────────────

class ShopV2SpecGroup {
  const ShopV2SpecGroup({required this.name, required this.options});

  final String name;
  final List<ShopV2SpecOption> options;
}

class ShopV2SpecOption {
  const ShopV2SpecOption({
    required this.label,
    this.selected = false,
    this.disabled = false,
  });

  final String label;
  final bool selected;
  final bool disabled;
}

/// 商品详情页（Grok Product page 同构）：大图 → 标题/店铺 → 价格 →
/// 规格（缺货置灰排后）→ 数量 → 底部吸附条（合计 + 去下单）。
class ShopV2ProductPage extends StatelessWidget {
  const ShopV2ProductPage({
    super.key,
    required this.tokens,
    required this.title,
    required this.price,
    required this.image,
    required this.platform,
    required this.platformLabel,
    required this.shop,
    required this.specGroups,
    this.originalPrice,
    this.badges = const <String>[],
    this.quantity = 1,
    this.serviceLine = "正品保障 · 7 天无理由 · 极速退款",
  });

  final ShopV2Tokens tokens;
  final String title;
  final num price;
  final num? originalPrice;
  final String image;
  final String platform;
  final String platformLabel;
  final String shop;
  final List<ShopV2SpecGroup> specGroups;
  final List<String> badges;
  final int quantity;
  final String serviceLine;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: <Widget>[
        Expanded(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                SizedBox(
                  height: 236,
                  child: Stack(
                    fit: StackFit.expand,
                    children: <Widget>[
                      ShopV2Photo(url: image, radius: 24),
                      if (badges.isNotEmpty)
                        Positioned(
                          left: 12,
                          top: 12,
                          child: Row(
                            children: <Widget>[
                              for (int i = 0; i < badges.length; i++) ...<Widget>[
                                if (i > 0) const SizedBox(width: 6),
                                ShopV2PhotoBadge(label: badges[i]),
                              ],
                            ],
                          ),
                        ),
                      Positioned(
                        right: 12,
                        top: 12,
                        child: Container(
                          width: 34,
                          height: 34,
                          decoration: BoxDecoration(
                            color: const Color(0xB01A1A1E),
                            shape: BoxShape.circle,
                          ),
                          child: const Icon(Icons.favorite_border_rounded,
                              size: 18, color: Colors.white),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 13),
                Text(
                  title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w600,
                    color: tokens.textPrimary,
                    height: 1.34,
                    letterSpacing: 0.05,
                  ),
                ),
                const SizedBox(height: 8),
                Row(
                  children: <Widget>[
                    ShopV2PlatformMark(
                      platform: platform,
                      label: platformLabel,
                      size: 17,
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        "$platformLabel · $shop",
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          color: tokens.textSecondary,
                          height: 1.2,
                        ),
                      ),
                    ),
                    Icon(Icons.chevron_right_rounded,
                        size: 17, color: tokens.textMuted),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: <Widget>[
                    ShopV2Price(
                      tokens: tokens,
                      price: price,
                      numberSize: 30,
                      originalPrice: originalPrice,
                    ),
                    const SizedBox(width: 8),
                    Container(
                      height: 22,
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: tokens.softAccentBg,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        "到手价",
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: tokens.softAccentFg,
                          height: 1.1,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Container(height: 1, color: tokens.hairline),
                const SizedBox(height: 12),
                for (final ShopV2SpecGroup g in specGroups) ...<Widget>[
                  Text(
                    g.name,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: tokens.textPrimary,
                      height: 1.2,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: <Widget>[
                      for (final ShopV2SpecOption o in g.options)
                        _SpecChip(tokens: tokens, option: o),
                    ],
                  ),
                  const SizedBox(height: 12),
                ],
                Row(
                  children: <Widget>[
                    Text(
                      "数量",
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: tokens.textPrimary,
                        height: 1.2,
                      ),
                    ),
                    const Spacer(),
                    _Stepper(tokens: tokens, quantity: quantity),
                  ],
                ),
                const SizedBox(height: 14),
                Row(
                  children: <Widget>[
                    Icon(Icons.verified_outlined,
                        size: 13.5, color: tokens.softAccentFg),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        serviceLine,
                        style: TextStyle(
                          fontSize: 12,
                          color: tokens.textSecondary,
                          height: 1.3,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
        Container(
          decoration: BoxDecoration(
            color: tokens.cardBg,
            border: Border(top: BorderSide(color: tokens.hairline, width: 1)),
          ),
          padding: const EdgeInsets.fromLTRB(20, 10, 16, 10),
          child: Row(
            children: <Widget>[
              Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    "合计",
                    style: TextStyle(
                      fontSize: 11,
                      color: tokens.textMuted,
                      height: 1.2,
                    ),
                  ),
                  const SizedBox(height: 2),
                  ShopV2Price(tokens: tokens, price: price, numberSize: 22),
                ],
              ),
              const Spacer(),
              SizedBox(
                width: 156,
                child: ShopV2PillButton(
                  tokens: tokens,
                  label: "去下单",
                  height: 46,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _SpecChip extends StatelessWidget {
  const _SpecChip({required this.tokens, required this.option});

  final ShopV2Tokens tokens;
  final ShopV2SpecOption option;

  @override
  Widget build(BuildContext context) {
    final bool sel = option.selected && !option.disabled;
    final Color fg = option.disabled
        ? tokens.textMuted
        : (sel ? tokens.primaryBtnFg : tokens.textPrimary);
    // Wrap 给的是松约束：用 Align(widthFactor: 1) 让胶囊收缩到文字宽度，
    // 不能直接给 Container 设 alignment（会撑满整行）。
    return Container(
      constraints: const BoxConstraints(minHeight: 34),
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: sel ? tokens.primaryBtnBg : Colors.transparent,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(
          color: sel
              ? tokens.primaryBtnBg
              : (option.disabled
                  ? tokens.hairline
                  : tokens.secondaryBtnBorder),
          width: 1,
        ),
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
  }
}

class _Stepper extends StatelessWidget {
  const _Stepper({required this.tokens, required this.quantity});

  final ShopV2Tokens tokens;
  final int quantity;

  @override
  Widget build(BuildContext context) {
    Widget btn(IconData icon, {bool muted = false}) => Container(
          width: 30,
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            border: Border.all(color: tokens.secondaryBtnBorder, width: 1),
          ),
          child: Icon(icon,
              size: 16, color: muted ? tokens.textMuted : tokens.textPrimary),
        );
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        btn(Icons.remove_rounded, muted: quantity <= 1),
        SizedBox(
          width: 34,
          child: Center(
            child: Text(
              "$quantity",
              style: TextStyle(
                fontSize: 14,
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

// ───────────────────────────── 物流卡 ─────────────────────────────

class ShopV2ShipmentCard extends StatelessWidget {
  const ShopV2ShipmentCard({
    super.key,
    required this.tokens,
    required this.statusLabel,
    required this.etaLabel,
    required this.stages,
    required this.currentIndex,
    required this.title,
    required this.spec,
    required this.price,
    required this.image,
    required this.carrier,
    required this.trackingNo,
    this.onTrack,
  });

  final ShopV2Tokens tokens;
  final String statusLabel;
  final String etaLabel;
  final List<String> stages;
  final int currentIndex;
  final String title;
  final String spec;
  final num price;
  final String image;
  final String carrier;
  final String trackingNo;
  final VoidCallback? onTrack;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                height: 24,
                padding: const EdgeInsets.symmetric(horizontal: 9),
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: tokens.softAccentBg,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  statusLabel,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                    color: tokens.softAccentFg,
                    height: 1.1,
                  ),
                ),
              ),
              const Spacer(),
              Text(
                etaLabel,
                style: TextStyle(
                  fontSize: 12,
                  color: tokens.textSecondary,
                  height: 1.2,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          _StageTrack(tokens: tokens, stages: stages, currentIndex: currentIndex),
          const SizedBox(height: 16),
          Container(height: 1, color: tokens.hairline),
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              SizedBox(
                width: 54,
                height: 54,
                child: ShopV2Photo(url: image, radius: 14),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: tokens.textPrimary,
                        height: 1.3,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      spec,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        color: tokens.textSecondary,
                        height: 1.25,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              ShopV2Price(tokens: tokens, price: price, numberSize: 15),
            ],
          ),
          const SizedBox(height: 12),
          Container(height: 1, color: tokens.hairline),
          const SizedBox(height: 10),
          Row(
            children: <Widget>[
              const Icon(Icons.local_shipping_outlined,
                  size: 15, color: Color(0xFF8E9099)),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  "$carrier · $trackingNo",
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12.5,
                    color: tokens.textSecondary,
                    height: 1.2,
                    fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Material(
                color: Colors.transparent,
                child: InkWell(
                  onTap: onTrack,
                  borderRadius: BorderRadius.circular(8),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text(
                        "查看物流",
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: tokens.textPrimary,
                          height: 1.2,
                        ),
                      ),
                      Icon(Icons.chevron_right_rounded,
                          size: 16, color: tokens.textPrimary),
                    ],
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

class _StageTrack extends StatelessWidget {
  const _StageTrack({
    required this.tokens,
    required this.stages,
    required this.currentIndex,
  });

  final ShopV2Tokens tokens;
  final List<String> stages;
  final int currentIndex;

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < stages.length; i++)
          Expanded(
            child: Column(
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Container(
                        height: 2,
                        color: i == 0
                            ? Colors.transparent
                            : (i <= currentIndex
                                ? tokens.textPrimary
                                : tokens.hairline),
                      ),
                    ),
                    Container(
                      width: i == currentIndex ? 12 : 8,
                      height: i == currentIndex ? 12 : 8,
                      decoration: BoxDecoration(
                        color: i <= currentIndex
                            ? tokens.textPrimary
                            : Colors.transparent,
                        shape: BoxShape.circle,
                        border: i <= currentIndex
                            ? null
                            : Border.all(color: tokens.textMuted, width: 1.4),
                      ),
                    ),
                    Expanded(
                      child: Container(
                        height: 2,
                        color: i == stages.length - 1
                            ? Colors.transparent
                            : (i < currentIndex ? tokens.textPrimary : tokens.hairline),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 7),
                Text(
                  stages[i],
                  style: TextStyle(
                    fontSize: 10.5,
                    fontWeight:
                        i == currentIndex ? FontWeight.w600 : FontWeight.w400,
                    color: i == currentIndex
                        ? tokens.textPrimary
                        : (i < currentIndex
                            ? tokens.textSecondary
                            : tokens.textMuted),
                    height: 1.1,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

// ───────────────────────────── 登录交接卡 ─────────────────────────────

class ShopV2LoginCard extends StatelessWidget {
  const ShopV2LoginCard({
    super.key,
    required this.tokens,
    required this.platform,
    required this.platformLabel,
    required this.title,
    required this.description,
    required this.qrImage,
    this.qrHint = "二维码 2 分钟内有效",
    this.primaryLabel = "我扫好了",
    this.skipLabel = "先不比了",
    this.manualLabel = "手动导入 Cookie",
  });

  final ShopV2Tokens tokens;
  final String platform;
  final String platformLabel;
  final String title;
  final String description;
  final String qrImage;
  final String qrHint;
  final String primaryLabel;
  final String skipLabel;
  final String manualLabel;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Row(
            children: <Widget>[
              ShopV2PlatformMark(
                platform: platform,
                label: platformLabel,
                size: 20,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: tokens.textPrimary,
                    height: 1.25,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            description,
            style: TextStyle(
              fontSize: 12.5,
              color: tokens.textSecondary,
              height: 1.4,
            ),
          ),
          const SizedBox(height: 14),
          Center(
            child: Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(20),
              ),
              child: SizedBox(
                width: 156,
                height: 156,
                child: ShopV2Photo(url: qrImage, radius: 8, fit: BoxFit.contain),
              ),
            ),
          ),
          const SizedBox(height: 8),
          Center(
            child: Text(
              qrHint,
              style: TextStyle(
                fontSize: 11.5,
                color: tokens.textMuted,
                height: 1.2,
              ),
            ),
          ),
          const SizedBox(height: 14),
          ShopV2PillButton(
            tokens: tokens,
            label: primaryLabel,
            height: 44,
          ),
          const SizedBox(height: 6),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              _TextAction(tokens: tokens, label: skipLabel),
              const SizedBox(width: 18),
              _TextAction(tokens: tokens, label: manualLabel),
            ],
          ),
        ],
      ),
    );
  }
}