/// 手机端购物卡 V3（对标 Grok Bot 购物卡 · 视频实拍帧还原）——2026-12-22。
///
/// 对照「What's New in Grok Bot」(Matt Palmer, 2026-11-02) 视频帧重新提炼的做法：
///   1. 图是主角：商品图满出血顶到卡片上沿与两侧（顶部圆角 = 卡片圆角），不再做「卡中卡」内框；
///   2. 克制的字体：标题 13.5/w500，价格 15/w600，平台·抓取时间合成一行 11px 灰字，
///      不用超大粗数字、不用彩色平台方块、不用分隔线；层级靠明暗与留白，而不是靠加粗加框；
///   3. 按钮小而右对齐：`详情` 浅灰填充胶囊 + `去下单` 反色实心胶囊（高 30），不撑满整行；
///   4. 去掉多余的 UI 家具：无分区标题栏、无排序胶囊、无页码点、无平台状态条；
///      比价进度与登录引导降为卡片下方一行 11px 小字 / 文字链；
///   5. 卡片只有两行信息（标题 → 价格 → 来源）和一组按钮，一屏露约 1.6 张，留白像画册。
///
/// 本文件是设计稿组件（预览渲染用），尚未替换线上旧卡；
/// 入参对齐服务端 `extra.shopping` 字段，后续可原地接入 buildShoppingCard。
library;

import "dart:ui" show FontFeature, ImageFilter;

import "package:flutter/material.dart";

import "../../../core/config/media_url.dart";
import "../../../mobile_ui/mobile_theme.dart";
import "../media_disk_cache.dart";

// ───────────────────────────── 设计 token ─────────────────────────────

@immutable
class ShopV3Tokens {
  const ShopV3Tokens({
    required this.dark,
    required this.pageBg,
    required this.cardBg,
    required this.cardBorder,
    required this.cardShadow,
    required this.imageBg,
    required this.textPrimary,
    required this.textSecondary,
    required this.textMuted,
    required this.primaryBtnBg,
    required this.primaryBtnFg,
    required this.secondaryBtnBg,
    required this.secondaryBtnFg,
    required this.softChipBg,
    required this.hairline,
    required this.goodBg,
    required this.goodFg,
    required this.badgeBg,
  });

  final bool dark;
  final Color pageBg;
  final Color cardBg;
  final Color cardBorder;
  final List<BoxShadow> cardShadow;
  final Color imageBg;
  final Color textPrimary;
  final Color textSecondary;
  final Color textMuted;
  final Color primaryBtnBg;
  final Color primaryBtnFg;
  final Color secondaryBtnBg;
  final Color secondaryBtnFg;
  final Color softChipBg;
  final Color hairline;
  final Color goodBg;
  final Color goodFg;
  final Color badgeBg;

  /// 壳组件（输入栏圆形按钮等）沿用的细描边色。
  Color get secondaryBtnBorder => dark
      ? Colors.white.withValues(alpha: 0.16)
      : Colors.black.withValues(alpha: 0.12);

  factory ShopV3Tokens.of(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    if (dark) {
      return ShopV3Tokens(
        dark: true,
        pageBg: p.background,
        cardBg: const Color(0xFF1C1C20),
        cardBorder: Colors.white.withValues(alpha: 0.06),
        cardShadow: const <BoxShadow>[],
        imageBg: const Color(0xFFF5F6F8),
        textPrimary: p.textPrimary,
        textSecondary: p.textSecondary,
        textMuted: p.textMuted,
        primaryBtnBg: const Color(0xFFF5F5F7),
        primaryBtnFg: const Color(0xFF111112),
        secondaryBtnBg: Colors.white.withValues(alpha: 0.09),
        secondaryBtnFg: const Color(0xFFEDEDF0),
        softChipBg: Colors.white.withValues(alpha: 0.07),
        hairline: Colors.white.withValues(alpha: 0.08),
        goodBg: const Color(0xFF17331F),
        goodFg: const Color(0xFF66DB8E),
        badgeBg: const Color(0x99151518),
      );
    }
    return ShopV3Tokens(
      dark: false,
      pageBg: p.background,
      cardBg: Colors.white,
      cardBorder: Colors.black.withValues(alpha: 0.04),
      cardShadow: <BoxShadow>[
        BoxShadow(
          color: Colors.black.withValues(alpha: 0.045),
          blurRadius: 16,
          offset: const Offset(0, 4),
        ),
      ],
      imageBg: const Color(0xFFF5F6F8),
      textPrimary: p.textPrimary,
      textSecondary: p.textSecondary,
      textMuted: p.textMuted,
      primaryBtnBg: const Color(0xFF111112),
      primaryBtnFg: Colors.white,
      secondaryBtnBg: const Color(0xFFF1F1F4),
      secondaryBtnFg: const Color(0xFF1B1B1F),
      softChipBg: const Color(0xFFF3F3F5),
      hairline: Colors.black.withValues(alpha: 0.07),
      goodBg: const Color(0xFFE7F6EC),
      goodFg: const Color(0xFF1E8A46),
      badgeBg: const Color(0x8C18181B),
    );
  }
}

/// 价格格式：整数不带小数，非整数保留 1~2 位（¥69 / ¥95.9）。
String shopV3Money(num? price) {
  if (price == null) return "";
  final String s = price is int
      ? price.toString()
      : price.toStringAsFixed(price == price.roundToDouble() ? 0 : 2);
  if (s.contains(".")) {
    return s.replaceFirst(RegExp(r"0+$"), "").replaceFirst(RegExp(r"\.$"), "");
  }
  return s;
}

// ───────────────────────────── 基础零件 ─────────────────────────────

/// 胶囊按钮：primary 反色实心 / secondary 浅灰填充（无描边），按内容定宽。
class ShopV3PillButton extends StatelessWidget {
  const ShopV3PillButton({
    super.key,
    required this.tokens,
    required this.label,
    this.primary = true,
    this.height = 30,
    this.onTap,
  });

  final ShopV3Tokens tokens;
  final String label;
  final bool primary;
  final double height;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: primary ? tokens.primaryBtnBg : tokens.secondaryBtnBg,
      borderRadius: BorderRadius.circular(999),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(999),
        child: Container(
          height: height,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          child: Align(
            widthFactor: 1,
            heightFactor: 1,
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12,
                fontWeight: primary ? FontWeight.w600 : FontWeight.w500,
                height: 1.1,
                letterSpacing: 0.1,
                color: primary ? tokens.primaryBtnFg : tokens.secondaryBtnFg,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 商品图：走磁盘缓存，铺浅灰底 contain，默认无圆角（由外层卡片裁切）。
class ShopV3Photo extends StatelessWidget {
  const ShopV3Photo({
    super.key,
    required this.url,
    this.bg,
    this.radius = 0,
    this.fit = BoxFit.contain,
    this.cacheWidth,
  });

  final String url;
  final Color? bg;
  final double radius;
  final BoxFit fit;
  final int? cacheWidth;

  @override
  Widget build(BuildContext context) {
    final Widget fallback = const DecoratedBox(
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[Color(0xFFF4F5F7), Color(0xFFE8EBEF)],
        ),
      ),
      child: Center(
        child: Icon(Icons.inventory_2_outlined, size: 24, color: Color(0x2A000000)),
      ),
    );
    final Widget child = url.isEmpty
        ? fallback
        : ColoredBox(
            color: bg ?? Colors.white,
            child: CachedMediaImage(
              url: MediaUrl.resolve(url),
              fit: fit,
              cacheWidth: cacheWidth,
              loadingBuilder: (BuildContext c) => fallback,
              errorBuilder: (BuildContext c, Object e, StackTrace? s) => fallback,
            ),
          );
    if (radius <= 0) return child;
    return ClipRRect(borderRadius: BorderRadius.circular(radius), child: child);
  }
}

/// 压在图上的磨砂小胶囊（"最合适 / 最低价"）。
class ShopV3PhotoBadge extends StatelessWidget {
  const ShopV3PhotoBadge({super.key, required this.tokens, required this.label});

  final ShopV3Tokens tokens;
  final String label;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(999),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
        child: Container(
          height: 22,
          padding: const EdgeInsets.symmetric(horizontal: 8),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: tokens.badgeBg,
            borderRadius: BorderRadius.circular(999),
          ),
          child: Text(
            label,
            style: const TextStyle(
              fontSize: 10.5,
              fontWeight: FontWeight.w500,
              color: Colors.white,
              height: 1.1,
              letterSpacing: 0.15,
            ),
          ),
        ),
      ),
    );
  }
}

/// 价格：¥ 小号 + 数字 w600 + 可选划线原价（克制，不做巨号促销数字）。
class ShopV3Price extends StatelessWidget {
  const ShopV3Price({
    super.key,
    required this.tokens,
    required this.price,
    this.numberSize = 15,
    this.originalPrice,
  });

  final ShopV3Tokens tokens;
  final num? price;
  final double numberSize;
  final num? originalPrice;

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
            fontSize: numberSize * 0.72,
            fontWeight: FontWeight.w600,
            color: tokens.textPrimary,
            height: 1,
          ),
        ),
        const SizedBox(width: 1),
        Text(
          price == null ? "--" : shopV3Money(price),
          style: TextStyle(
            fontSize: numberSize,
            fontWeight: FontWeight.w600,
            color: tokens.textPrimary,
            height: 1,
            letterSpacing: -0.2,
            fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
          ),
        ),
        if (originalPrice != null) ...<Widget>[
          const SizedBox(width: 5),
          Text(
            "¥${shopV3Money(originalPrice)}",
            style: TextStyle(
              fontSize: numberSize * 0.74,
              fontWeight: FontWeight.w400,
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

class ShopV3PlatformState {
  const ShopV3PlatformState({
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

class ShopV3CandidateItem {
  ShopV3CandidateItem({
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
  });

  final String title;
  final num? price;
  final String platform;
  final String platformLabel;
  final String shop;
  final String image;
  final String url;

  /// 图上徽章（最多 1 个，Grok 同款做法：图上只挂一个结论徽章）。
  final String? badge;
  final bool orderable;
  final num? originalPrice;
  final String? fetchedAtLabel;

  factory ShopV3CandidateItem.fromMap(Map<String, dynamic> m) {
    return ShopV3CandidateItem(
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
    );
  }
}

/// 单张候选卡（Grok 视频帧同构）：
/// 满出血方图 + 图上左上磨砂徽章 → 标题 → 价格 → 来源·时间 → 右下双胶囊。
class ShopV3CandidateCard extends StatelessWidget {
  const ShopV3CandidateCard({
    super.key,
    required this.tokens,
    required this.item,
    this.width = 212,
    this.onDetail,
    this.onSelect,
  });

  final ShopV3Tokens tokens;
  final ShopV3CandidateItem item;
  final double width;
  final VoidCallback? onDetail;
  final VoidCallback? onSelect;

  @override
  Widget build(BuildContext context) {
    final String meta = <String>[
      if (item.platformLabel.isNotEmpty) item.platformLabel,
      if (item.fetchedAtLabel != null && item.fetchedAtLabel!.isNotEmpty)
        "${item.fetchedAtLabel} 抓取",
    ].join(" · ");

    return Container(
      width: width,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          AspectRatio(
            aspectRatio: 1,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                ShopV3Photo(url: item.image, bg: tokens.imageBg),
                if (item.badge != null && item.badge!.isNotEmpty)
                  Positioned(
                    left: 10,
                    top: 10,
                    child: ShopV3PhotoBadge(tokens: tokens, label: item.badge!),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                SizedBox(
                  height: 35,
                  child: Text(
                    item.title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w500,
                      color: tokens.textPrimary,
                      height: 1.3,
                      letterSpacing: 0.05,
                    ),
                  ),
                ),
                const SizedBox(height: 6),
                ShopV3Price(
                  tokens: tokens,
                  price: item.price,
                  originalPrice: item.originalPrice,
                ),
                const SizedBox(height: 4),
                Text(
                  meta,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w400,
                    color: tokens.textMuted,
                    height: 1.2,
                  ),
                ),
                const SizedBox(height: 10),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: <Widget>[
                    ShopV3PillButton(
                      tokens: tokens,
                      label: "详情",
                      primary: false,
                      onTap: onDetail,
                    ),
                    const SizedBox(width: 6),
                    ShopV3PillButton(
                      tokens: tokens,
                      label: item.orderable ? "去下单" : "去平台看",
                      primary: true,
                      onTap: onSelect,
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

/// 候选比价模块（Grok 做法：没有头部家具，就是横滑卡片 + 一行小字脚注）。
class ShopV3CandidatesSection extends StatelessWidget {
  const ShopV3CandidatesSection({
    super.key,
    required this.tokens,
    required this.items,
    this.statusLine,
    this.busy = false,
    this.footerNote,
    this.loginHint,
    this.refreshLabel,
    this.onDetail,
    this.onSelect,
    this.onRefresh,
    this.onLoginHint,
    this.contentPadding = 16,
    this.gap = 10,
  });

  final ShopV3Tokens tokens;
  final List<ShopV3CandidateItem> items;

  /// 比价中时的单行小字（如 "已出 2 家，还有 1 家比价中…"）。
  final String? statusLine;
  final bool busy;

  /// 脚注：抓取时间 / 免责声明（10.5px 灰字，非告警块）。
  final String? footerNote;

  /// 登录引导，降级为脚注行右侧的文字链。
  final String? loginHint;
  final String? refreshLabel;
  final void Function(ShopV3CandidateItem item)? onDetail;
  final void Function(ShopV3CandidateItem item)? onSelect;
  final VoidCallback? onRefresh;
  final VoidCallback? onLoginHint;
  final double contentPadding;
  final double gap;

  @override
  Widget build(BuildContext context) {
    // 212(卡宽) + (10+35)(标题2行) + 6 + 15(价格) + 4 + 13(来源) + 10 + 30(按钮) + 12(底)
    // = 212 + 12(图) + 125 ≈ 347 → 取 352 留余量。
    const double cardHeight = 352;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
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
        SizedBox(
          height: cardHeight,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            clipBehavior: Clip.none,
            padding: EdgeInsets.symmetric(horizontal: contentPadding),
            itemCount: items.length,
            separatorBuilder: (BuildContext _, int __) => SizedBox(width: gap),
            itemBuilder: (BuildContext context, int i) {
              final ShopV3CandidateItem it = items[i];
              return ShopV3CandidateCard(
                tokens: tokens,
                item: it,
                onDetail: onDetail == null ? null : () => onDetail!(it),
                onSelect: onSelect == null ? null : () => onSelect!(it),
              );
            },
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
                      color: tokens.textMuted,
                      height: 1.35,
                    ),
                  ),
                ),
                if (loginHint != null) ...<Widget>[
                  const SizedBox(width: 10),
                  _TextLink(
                    tokens: tokens,
                    label: loginHint!,
                    onTap: onLoginHint,
                    strong: true,
                  ),
                ] else if (refreshLabel != null) ...<Widget>[
                  const SizedBox(width: 10),
                  _TextLink(
                    tokens: tokens,
                    label: refreshLabel!,
                    onTap: onRefresh,
                  ),
                ],
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _TextLink extends StatelessWidget {
  const _TextLink({
    required this.tokens,
    required this.label,
    this.onTap,
    this.strong = false,
    this.chevron = true,
  });

  final ShopV3Tokens tokens;
  final String label;
  final VoidCallback? onTap;
  final bool strong;
  final bool chevron;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2, horizontal: 2),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                label,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: strong ? FontWeight.w600 : FontWeight.w500,
                  color: strong ? tokens.textPrimary : tokens.textSecondary,
                  height: 1.2,
                ),
              ),
              if (chevron)
                Icon(
                  Icons.chevron_right_rounded,
                  size: 14,
                  color: strong ? tokens.textPrimary : tokens.textSecondary,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

// ───────────────────────────── 商品详情页 ─────────────────────────────

class ShopV3SpecGroup {
  const ShopV3SpecGroup({required this.name, required this.options});

  final String name;
  final List<ShopV3SpecOption> options;
}

class ShopV3SpecOption {
  const ShopV3SpecOption({
    required this.label,
    this.selected = false,
    this.disabled = false,
  });

  final String label;
  final bool selected;
  final bool disabled;
}

/// 商品详情页（Grok Product page 同构）：满出血大图 → 标题 → 来源 → 价格 →
/// 规格（无货置灰）→ 数量 → 底部合计 + 去下单。
class ShopV3ProductPage extends StatelessWidget {
  const ShopV3ProductPage({
    super.key,
    required this.tokens,
    required this.title,
    required this.price,
    required this.image,
    required this.platformLabel,
    required this.shop,
    required this.specGroups,
    this.originalPrice,
    this.badges = const <String>[],
    this.quantity = 1,
    this.serviceLine = "正品保障 · 7 天无理由 · 极速退款",
    this.fetchedAtLabel,
    this.actionLabel = "去下单",
  });

  final ShopV3Tokens tokens;
  final String title;
  final num price;
  final num? originalPrice;
  final String image;
  final String platformLabel;
  final String shop;
  final List<ShopV3SpecGroup> specGroups;
  final List<String> badges;
  final int quantity;
  final String serviceLine;
  final String? fetchedAtLabel;
  final String actionLabel;

  @override
  Widget build(BuildContext context) {
    return ColoredBox(
      color: tokens.pageBg,
      child: Column(
        children: <Widget>[
          Expanded(
            child: SingleChildScrollView(
              padding: EdgeInsets.zero,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  SizedBox(
                    height: 292,
                    child: Stack(
                      fit: StackFit.expand,
                      children: <Widget>[
                        ShopV3Photo(url: image, bg: Colors.white),
                        if (badges.isNotEmpty)
                          Positioned(
                            left: 16,
                            top: 12,
                            child: Row(
                              children: <Widget>[
                                for (int i = 0; i < badges.length; i++) ...<Widget>[
                                  if (i > 0) const SizedBox(width: 6),
                                  ShopV3PhotoBadge(
                                      tokens: tokens, label: badges[i]),
                                ],
                              ],
                            ),
                          ),
                        Positioned(
                          right: 16,
                          top: 12,
                          child: ClipOval(
                            child: BackdropFilter(
                              filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
                              child: Container(
                                width: 32,
                                height: 32,
                                color: tokens.badgeBg,
                                child: const Icon(Icons.favorite_border_rounded,
                                    size: 17, color: Colors.white),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                  Container(
                    decoration: BoxDecoration(
                      color: tokens.cardBg,
                      borderRadius:
                          const BorderRadius.vertical(top: Radius.circular(26)),
                      border: Border.all(color: tokens.cardBorder, width: 1),
                    ),
                    padding: const EdgeInsets.fromLTRB(20, 18, 20, 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 17.5,
                            fontWeight: FontWeight.w600,
                            color: tokens.textPrimary,
                            height: 1.32,
                            letterSpacing: 0.05,
                          ),
                        ),
                        const SizedBox(height: 8),
                        Row(
                          children: <Widget>[
                            Expanded(
                              child: Text(
                                <String>[
                                  platformLabel,
                                  if (shop.isNotEmpty) shop,
                                  if (fetchedAtLabel != null) "$fetchedAtLabel 抓取",
                                ].join(" · "),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: tokens.textSecondary,
                                  height: 1.25,
                                ),
                              ),
                            ),
                            Icon(Icons.chevron_right_rounded,
                                size: 16, color: tokens.textMuted),
                          ],
                        ),
                        const SizedBox(height: 12),
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.center,
                          children: <Widget>[
                            ShopV3Price(
                              tokens: tokens,
                              price: price,
                              numberSize: 24,
                              originalPrice: originalPrice,
                            ),
                            const SizedBox(width: 8),
                            Container(
                              height: 21,
                              padding: const EdgeInsets.symmetric(horizontal: 8),
                              alignment: Alignment.center,
                              decoration: BoxDecoration(
                                color: tokens.goodBg,
                                borderRadius: BorderRadius.circular(999),
                              ),
                              child: Text(
                                "到手价",
                                style: TextStyle(
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w600,
                                  color: tokens.goodFg,
                                  height: 1.1,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 16),
                        Container(height: 1, color: tokens.hairline),
                        const SizedBox(height: 16),
                        for (final ShopV3SpecGroup g in specGroups) ...<Widget>[
                          Text(
                            g.name,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                              color: tokens.textSecondary,
                              height: 1.2,
                            ),
                          ),
                          const SizedBox(height: 9),
                          Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            children: <Widget>[
                              for (final ShopV3SpecOption o in g.options)
                                _V3SpecChip(tokens: tokens, option: o),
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
                                color: tokens.textSecondary,
                                height: 1.2,
                              ),
                            ),
                            const Spacer(),
                            _V3Stepper(tokens: tokens, quantity: quantity),
                          ],
                        ),
                        const SizedBox(height: 16),
                        Row(
                          children: <Widget>[
                            Icon(Icons.check_circle_outline_rounded,
                                size: 13, color: tokens.textMuted),
                            const SizedBox(width: 5),
                            Expanded(
                              child: Text(
                                serviceLine,
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: tokens.textMuted,
                                  height: 1.3,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
          Container(
            padding: const EdgeInsets.fromLTRB(20, 12, 16, 12),
            decoration: BoxDecoration(
              color: tokens.cardBg,
              border: Border(top: BorderSide(color: tokens.hairline, width: 1)),
            ),
            child: Row(
              children: <Widget>[
                Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      "合计",
                      style: TextStyle(
                        fontSize: 10.5,
                        color: tokens.textMuted,
                        height: 1.2,
                      ),
                    ),
                    const SizedBox(height: 2),
                    ShopV3Price(tokens: tokens, price: price, numberSize: 19),
                  ],
                ),
                const Spacer(),
                SizedBox(
                  width: 164,
                  child: ShopV3PillButton(
                    tokens: tokens,
                    label: actionLabel,
                    height: 44,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _V3SpecChip extends StatelessWidget {
  const _V3SpecChip({required this.tokens, required this.option});

  final ShopV3Tokens tokens;
  final ShopV3SpecOption option;

  @override
  Widget build(BuildContext context) {
    final bool sel = option.selected && !option.disabled;
    final Color fg = option.disabled
        ? tokens.textMuted.withValues(alpha: 0.75)
        : (sel ? tokens.primaryBtnFg : tokens.textPrimary);
    return Container(
      constraints: const BoxConstraints(minHeight: 34),
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: sel
            ? tokens.primaryBtnBg
            : (option.disabled
                ? Colors.transparent
                : tokens.softChipBg),
        borderRadius: BorderRadius.circular(999),
        border: option.disabled
            ? Border.all(color: tokens.hairline, width: 1)
            : null,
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

class _V3Stepper extends StatelessWidget {
  const _V3Stepper({required this.tokens, required this.quantity});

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

// ───────────────────────────── 物流卡 ─────────────────────────────

class ShopV3ShipmentCard extends StatelessWidget {
  const ShopV3ShipmentCard({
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

  final ShopV3Tokens tokens;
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
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 14),
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  color: tokens.goodFg,
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                statusLabel,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                  color: tokens.goodFg,
                  height: 1.2,
                ),
              ),
              const Spacer(),
              Text(
                etaLabel,
                style: TextStyle(
                  fontSize: 11.5,
                  color: tokens.textSecondary,
                  height: 1.2,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          _V3StageTrack(tokens: tokens, stages: stages, currentIndex: currentIndex),
          const SizedBox(height: 16),
          Row(
            children: <Widget>[
              SizedBox(
                width: 48,
                height: 48,
                child: ShopV3Photo(url: image, bg: tokens.imageBg, radius: 12),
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
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: tokens.textPrimary,
                        height: 1.3,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      spec,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: tokens.textMuted,
                        height: 1.25,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              ShopV3Price(tokens: tokens, price: price, numberSize: 14),
            ],
          ),
          const SizedBox(height: 12),
          Container(height: 1, color: tokens.hairline),
          const SizedBox(height: 10),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  "$carrier · $trackingNo",
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: tokens.textSecondary,
                    height: 1.2,
                    fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                  ),
                ),
              ),
              const SizedBox(width: 8),
              _TextLink(tokens: tokens, label: "查看物流", onTap: onTrack, strong: true),
            ],
          ),
        ],
      ),
    );
  }
}

class _V3StageTrack extends StatelessWidget {
  const _V3StageTrack({
    required this.tokens,
    required this.stages,
    required this.currentIndex,
  });

  final ShopV3Tokens tokens;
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
                      width: i == currentIndex ? 10 : 7,
                      height: i == currentIndex ? 10 : 7,
                      decoration: BoxDecoration(
                        color: i <= currentIndex
                            ? tokens.textPrimary
                            : tokens.cardBg,
                        shape: BoxShape.circle,
                        border: i <= currentIndex
                            ? null
                            : Border.all(color: tokens.textMuted, width: 1.2),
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
                    fontSize: 10,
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

class ShopV3LoginCard extends StatelessWidget {
  const ShopV3LoginCard({
    super.key,
    required this.tokens,
    required this.title,
    required this.description,
    required this.qrImage,
    this.qrHint = "二维码 2 分钟内有效",
    this.primaryLabel = "我扫好了",
    this.skipLabel = "先不比了",
    this.manualLabel = "手动导入 Cookie",
  });

  final ShopV3Tokens tokens;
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
      padding: const EdgeInsets.fromLTRB(18, 18, 18, 14),
      decoration: BoxDecoration(
        color: tokens.cardBg,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: tokens.cardBorder, width: 1),
        boxShadow: tokens.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Text(
            title,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 15,
              fontWeight: FontWeight.w600,
              color: tokens.textPrimary,
              height: 1.3,
            ),
          ),
          const SizedBox(height: 5),
          Text(
            description,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12,
              color: tokens.textSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: 16),
          Center(
            child: Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(18),
                border: Border.all(color: tokens.hairline, width: 1),
              ),
              child: SizedBox(
                width: 144,
                height: 144,
                child: ShopV3Photo(
                  url: qrImage,
                  bg: Colors.white,
                  radius: 10,
                  fit: BoxFit.contain,
                ),
              ),
            ),
          ),
          const SizedBox(height: 9),
          Center(
            child: Text(
              qrHint,
              style: TextStyle(
                fontSize: 11,
                color: tokens.textMuted,
                height: 1.2,
              ),
            ),
          ),
          const SizedBox(height: 14),
          Center(
            child: ShopV3PillButton(
              tokens: tokens,
              label: primaryLabel,
              height: 36,
              onTap: () {},
            ),
          ),
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              _TextLink(tokens: tokens, label: skipLabel, chevron: false),
              const SizedBox(width: 14),
              _TextLink(tokens: tokens, label: manualLabel, chevron: false),
            ],
          ),
        ],
      ),
    );
  }
}