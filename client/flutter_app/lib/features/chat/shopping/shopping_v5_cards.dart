/// 手机端购物卡 V5 · 生产接入层（按 Grok Bot 11-10 更新视频 1:1 设计的正式组件）。
///
/// 每个小组件把服务端 `extra.shopping` 载荷（stage=candidates/spec/confirm/
/// buying/order/shipment）映射到 [shop_cards_v5.dart] / [shop_cards_v3.dart]
/// 的视觉组件，并把用户点击转成 `AgentResultAction`（有 cardAction 走
/// card.action 原地换卡，无 cardAction 走 chat.user_action → 一轮问答）。
library;

import "package:flutter/material.dart";

import "../../../core/utils/agent_result_parser.dart";
import "shop_cards_v3.dart";
import "shop_cards_v5.dart";
import "shopping_shared.dart";
import "shopping_shipment_card.dart" show ShoppingShipmentCard;

typedef ShopUserAction = void Function(
  AgentResultAction action, {
  required AgentResultData cardData,
});

Map<String, dynamic> _asMap(Object? raw) => <String, dynamic>{
      if (raw is Map)
        for (final MapEntry<Object?, Object?> e in raw.entries)
          e.key.toString(): e.value,
    };

/// 卡内动作：把服务端预埋的 `actions` 原样回传 + 本轮点选的附加字段。
void _emit(
  ShopUserAction? cb,
  AgentResultData cardData, {
  required String label,
  required String cardAction,
  String variant = "primary",
  Map<String, dynamic> actions = const <String, dynamic>{},
  Map<String, dynamic> extra = const <String, dynamic>{},
}) {
  if (cb == null) return;
  cb(
    AgentResultAction(
      id: cardAction.isEmpty ? "shop_${label.hashCode.abs()}" : cardAction,
      label: label,
      variant: variant,
      payload: cardAction.isEmpty
          ? const <String, dynamic>{}
          : <String, dynamic>{
              ...actions,
              ...extra,
              "cardAction": cardAction,
            },
    ),
    cardData: cardData,
  );
}

// ───────────────────────────── 候选货架 ─────────────────────────────

String _pendingState(String reason) {
  final String r = reason.toLowerCase();
  if (r.contains("login") || r.contains("auth") || r.contains("cookie")) {
    return "needLogin";
  }
  if (r.contains("pending") ||
      r.contains("running") ||
      r.contains("progress") ||
      r.contains("timeout")) {
    return "loading";
  }
  return "empty";
}

class ShoppingCandidatesV5 extends StatelessWidget {
  const ShoppingCandidatesV5({
    super.key,
    required this.tokens,
    required this.payload,
    required this.cardData,
    this.onUserAction,
  });

  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;
  final AgentResultData cardData;
  final ShopUserAction? onUserAction;

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> actions = _asMap(payload["actions"]);
    final List<Map<String, dynamic>> rawItems = shopMaps(payload["items"]);
    final int? bestIndex =
        payload["bestIndex"] is int ? payload["bestIndex"] as int : null;
    final String bestLabel = shopStr(payload["bestLabel"]);
    final List<ShopV5Item> items = <ShopV5Item>[];
    for (int i = 0; i < rawItems.length; i++) {
      final Map<String, dynamic> m = Map<String, dynamic>.of(rawItems[i]);
      if ((m["badge"] == null || shopStr(m["badge"]).isEmpty) &&
          bestIndex != null &&
          i == bestIndex &&
          bestLabel.isNotEmpty) {
        m["badge"] = bestLabel;
      }
      if ((m["fetchedAtLabel"] == null || shopStr(m["fetchedAtLabel"]).isEmpty) &&
          m["fetchedAt"] != null) {
        m["fetchedAtLabel"] = shopClock(m["fetchedAt"]);
      }
      items.add(ShopV5Item.fromMap(m));
    }
    final List<ShopV5PendingSlot> pending = <ShopV5PendingSlot>[
      for (final Map<String, dynamic> m in shopMaps(payload["missingPlatforms"]))
        ShopV5PendingSlot(
          platform: shopStr(m["platform"]),
          label: shopStr(m["platformLabel"]).isNotEmpty
              ? shopStr(m["platformLabel"])
              : shopStr(m["platform"]),
          state: _pendingState(shopStr(m["reason"])),
        ),
    ];
    final List<ShopV5PendingSlot> loginSlots = pending
        .where((ShopV5PendingSlot s) => s.state == "needLogin")
        .toList();

    void openItem(ShopV5Item it) {
      if (it.url.isEmpty && it.platform.isEmpty) return;
      if (!it.orderable) {
        _emit(
          onUserAction,
          cardData,
          label: "看看${it.platformLabel.isEmpty ? it.platform : it.platformLabel}的这个商品：${it.title}",
          cardAction: "",
          variant: "secondary",
        );
        return;
      }
      _emit(
        onUserAction,
        cardData,
        label: "去${it.platformLabel.isEmpty ? it.platform : it.platformLabel}下单 ${it.title}",
        cardAction: "shopping.spec.load",
        actions: <String, dynamic>{
          ...actions,
          "platform": it.platform,
          "item": it.url,
          "url": it.url,
          "quantity": 1,
          "title": it.title,
          "image": it.image,
          "price": it.price,
          "shop": it.shop,
          "platformLabel": it.platformLabel,
          "fetchedAtLabel": it.fetchedAtLabel ?? "",
          "offers": it.offers,
        },
      );
    }

    void tapPending(ShopV5PendingSlot s) {
      if (s.state == "needLogin") {
        _emit(
          onUserAction,
          cardData,
          label: "登录${s.label}，补齐比价",
          cardAction: "",
          variant: "secondary",
        );
      } else {
        _emit(
          onUserAction,
          cardData,
          label: "再查一下${s.label}的价格",
          cardAction: "",
          variant: "secondary",
        );
      }
    }

    final String? statusLine = pending.isEmpty
        ? null
        : "已出 ${items.length} 家报价，还有 ${pending.length} 家正在补…";
    final String footer = shopStr(payload["footer"]);

    return ShopV5CandidatesShelf(
      tokens: tokens,
      items: items,
      pending: pending,
      statusLine: statusLine,
      busy: pending.isNotEmpty,
      footerNote: footer.isEmpty ? null : footer,
      loginHint: loginSlots.isEmpty
          ? null
          : "登录${loginSlots.map((ShopV5PendingSlot s) => s.label).join(" / ")}，补齐价格",
      onTap: openItem,
      onPendingTap: tapPending,
      onLoginHint: loginSlots.isEmpty
          ? null
          : () => _emit(
                onUserAction,
                cardData,
                label:
                    "登录${loginSlots.map((ShopV5PendingSlot s) => s.label).join("、")}，帮我补齐比价",
                cardAction: "",
                variant: "secondary",
              ),
    );
  }
}

// ───────────────────────────── 商品页（规格 + 哪里买） ─────────────────────────────

class ShoppingSpecV5 extends StatefulWidget {
  const ShoppingSpecV5({
    super.key,
    required this.tokens,
    required this.payload,
    required this.cardData,
    this.onUserAction,
  });

  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;
  final AgentResultData cardData;
  final ShopUserAction? onUserAction;

  @override
  State<ShoppingSpecV5> createState() => _ShoppingSpecV5State();
}

class _ShoppingSpecV5State extends State<ShoppingSpecV5> {
  /// 维度名 → 已选选项文案。
  final Map<String, String> _picked = <String, String>{};
  late final List<Map<String, dynamic>> _groups;

  @override
  void initState() {
    super.initState();
    _groups = shopMaps(widget.payload["specs"]);
    for (final Map<String, dynamic> g in _groups) {
      final String name = shopStr(g["name"]);
      final List<Map<String, dynamic>> opts = shopMaps(g["options"]);
      String? initial;
      for (final Map<String, dynamic> o in opts) {
        if (shopBool(o["disabled"])) continue;
        if (shopBool(o["selected"])) {
          initial = shopStr(o["label"]);
          break;
        }
      }
      // 没标默认：只有无货之外仅一个可选项时直接选上（没得挑）；多选项让用户点。
      if (initial == null) {
        final List<Map<String, dynamic>> avail =
            opts.where((Map<String, dynamic> o) => !shopBool(o["disabled"])).toList();
        if (avail.length == 1) initial = shopStr(avail.first["label"]);
      }
      if (initial != null && name.isNotEmpty) _picked[name] = initial;
    }
  }

  Map<String, dynamic> _actions() => _asMap(widget.payload["actions"]);

  void _start( {String? platform, String? item, Map<String, dynamic>? overrideActions} ) {
    final Map<String, dynamic> actions = overrideActions ?? _actions();
    final String title = shopStr(widget.payload["title"]);
    _emit(
      widget.onUserAction,
      widget.cardData,
      label: "去${shopStr(widget.payload["platformLabel"])}下单 $title",
      cardAction: "shopping.place.start",
      actions: <String, dynamic>{
        ...actions,
        if (platform != null) "platform": platform,
        if (item != null) "item": item,
        "title": title,
        "image": shopStr(widget.payload["image"]),
        "price": widget.payload["price"],
        "shop": shopStr(widget.payload["shop"]),
        "specs": _picked,
      },
    );
  }

  void _view(ShopV5Seller s) {
    _emit(
      widget.onUserAction,
      widget.cardData,
      label: "看看${s.platformLabel}的${shopStr(widget.payload["title"])}",
      cardAction: "",
      variant: "secondary",
    );
  }

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> p = widget.payload;
    final List<ShopV5Seller> sellers = <ShopV5Seller>[
      for (final Map<String, dynamic> m in shopMaps(p["sellers"]))
        if (shopNum(m["price"]) != null)
          ShopV5Seller(
            platform: shopStr(m["platform"]),
            platformLabel: shopStr(m["platformLabel"]).isNotEmpty
                ? shopStr(m["platformLabel"])
                : shopStr(m["platform"]),
            shop: shopStr(m["shop"]),
            price: shopNum(m["price"])!,
            originalPrice: shopNum(m["originalPrice"]),
            stockNote: shopStr(m["stockNote"]).isEmpty ? null : shopStr(m["stockNote"]),
            promoNote: shopStr(m["promoNote"]).isEmpty ? null : shopStr(m["promoNote"]),
            url: shopStr(m["url"]),
            orderable: m["orderable"] != false,
          ),
    ];
    final List<ShopV3SpecGroup> groups = <ShopV3SpecGroup>[
      for (final Map<String, dynamic> g in _groups)
        ShopV3SpecGroup(
          name: shopStr(g["name"]),
          options: <ShopV3SpecOption>[
            for (final Map<String, dynamic> o in shopMaps(g["options"]))
              ShopV3SpecOption(
                label: shopStr(o["label"]),
                disabled: shopBool(o["disabled"]),
                selected: _picked[shopStr(g["name"])] == shopStr(o["label"]),
              ),
          ],
        ),
    ];
    final String title = shopStr(p["title"]).isEmpty ? "商品详情" : shopStr(p["title"]);
    final String platformLabel = shopStr(p["platformLabel"]);
    final String actionLabel = shopStr(p["primaryLabel"]).isEmpty
        ? "去下单"
        : shopStr(p["primaryLabel"]);
    final String fetched = shopStr(p["fetchedAtLabel"]);
    final String note = shopStr(p["note"]);
    return ShopV5ProductPage(
      tokens: widget.tokens,
      inline: true,
      title: title,
      price: shopNum(p["price"]),
      image: shopStr(p["image"]),
      platformLabel: platformLabel,
      shop: shopStr(p["shop"]),
      sellers: sellers,
      specGroups: groups,
      quantity: (shopNum(p["quantity"]) ?? 1).toInt(),
      actionLabel: actionLabel,
      secondaryLabel: "去${platformLabel.isEmpty ? "原页" : platformLabel}查看",
      serviceLine: note.isEmpty ? "无货的组合已标灰 · 最终金额以结算页为准" : note,
      fetchedAtLabel: fetched.isEmpty ? null : fetched,
      onSpecTap: (String group, String option) {
        setState(() => _picked[group] = option);
      },
      onPrimary: _start,
      onSecondary: () => _emit(
        widget.onUserAction,
        widget.cardData,
        label: "去${platformLabel.isEmpty ? "原页" : platformLabel}查看 $title",
        cardAction: "",
        variant: "secondary",
      ),
      onSellerView: _view,
      onSellerOrder: (ShopV5Seller s) {
        if (s.orderable && s.url.isNotEmpty && s.platform.isNotEmpty) {
          _start(platform: s.platform, item: s.url);
        } else {
          _view(s);
        }
      },
    );
  }
}

// ───────────────────────────── 支付前下单确认卡 ─────────────────────────────

class ShoppingConfirmV5 extends StatefulWidget {
  const ShoppingConfirmV5({
    super.key,
    required this.tokens,
    required this.payload,
    required this.cardData,
    this.onUserAction,
  });

  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;
  final AgentResultData cardData;
  final ShopUserAction? onUserAction;

  @override
  State<ShoppingConfirmV5> createState() => _ShoppingConfirmV5State();
}

class _ShoppingConfirmV5State extends State<ShoppingConfirmV5> {
  /// 点过「先不下」：本卡收尾（纯本地，不提交、不发请求）。
  bool _dismissed = false;

  @override
  Widget build(BuildContext context) {
    if (_dismissed) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 2),
        child: ShopV5BuyingRow(tokens: widget.tokens, text: "已取消，未下单"),
      );
    }
    final Map<String, dynamic> p = widget.payload;
    final Map<String, dynamic> actions = _asMap(p["actions"]);
    final List<Map<String, dynamic>> rows = shopMaps(p["rows"]);
    String title = shopStr(p["title"]);
    final List<String> lines = <String>[];
    String? qtyText;
    String channel = "";
    String priceText = "";
    String address = "";
    for (final Map<String, dynamic> row in rows) {
      final String k = shopStr(row["k"]);
      final String v = shopStr(row["v"]);
      if (k == "商品" && v.isNotEmpty) {
        title = v;
      } else if (k == "数量") {
        qtyText = v;
      } else if (k == "单价") {
        priceText = v;
      } else if (k == "收货") {
        address = v;
      } else if (k == "渠道") {
        channel = v;
      }
    }
    final String head = <String>[
      if (qtyText != null && qtyText.isNotEmpty) qtyText,
      if (channel.isNotEmpty) channel,
    ].join(" · ");
    if (head.isNotEmpty) lines.add(head);
    if (priceText.isNotEmpty) lines.add("$priceText · 以结算页为准");
    if (address.isNotEmpty) lines.add("收货：$address");

    final List<Map<String, dynamic>> buttons = shopMaps(p["buttons"]);
    Map<String, dynamic> primaryBtn = <String, dynamic>{};
    Map<String, dynamic> secondaryBtn = <String, dynamic>{};
    for (final Map<String, dynamic> b in buttons) {
      if (shopStr(b["variant"]) == "primary" && primaryBtn.isEmpty) {
        primaryBtn = b;
      } else if (secondaryBtn.isEmpty) {
        secondaryBtn = b;
      }
    }
    final String payPrefix = shopStr(primaryBtn["label"]).isEmpty
        ? "确认下单"
        : shopStr(primaryBtn["label"]);
    final String cancelLabel = shopStr(secondaryBtn["label"]).isEmpty
        ? "取消"
        : shopStr(secondaryBtn["label"]);
    final String total = shopStr(p["total"]);
    final String platformLabel = channel.isEmpty ? "平台收银台" : "$channel收银台";

    void tapPay() {
      final String action = shopStr(primaryBtn["cardAction"]).isEmpty
          ? "shopping.place.confirm"
          : shopStr(primaryBtn["cardAction"]);
      final String label =
          shopStr(primaryBtn["label"]).isEmpty ? "确认" : shopStr(primaryBtn["label"]);
      _emit(
        widget.onUserAction,
        widget.cardData,
        label: label,
        cardAction: action,
        actions: actions,
        extra: <String, dynamic>{
          "title": title,
          "image": shopStr(actions["image"]),
        },
      );
    }

    void tapCancel() {
      final String action = shopStr(secondaryBtn["cardAction"]);
      if (action.startsWith("local.") || action.isEmpty) {
        setState(() => _dismissed = true);
        return;
      }
      _emit(
        widget.onUserAction,
        widget.cardData,
        label: shopStr(secondaryBtn["label"]).isEmpty ? "取消" : shopStr(secondaryBtn["label"]),
        cardAction: action,
        actions: actions,
        variant: "secondary",
      );
    }

    return ShopV5CheckoutCard(
      tokens: widget.tokens,
      label: "订单",
      title: title.isEmpty ? "订单确认" : title,
      lines: lines,
      highlight: null,
      payLabel: "支付方式",
      payMethod: platformLabel,
      payAmount: total.isEmpty ? "—" : total,
      cancelLabel: cancelLabel,
      payPrefix: payPrefix,
      onCancel: tapCancel,
      onPay: tapPay,
    );
  }
}

// ───────────────────────────── 异步下单：进行中行 / 汇总卡 ─────────────────────────────

class ShoppingBuyingV5 extends StatelessWidget {
  const ShoppingBuyingV5({super.key, required this.tokens, required this.payload});

  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;

  @override
  Widget build(BuildContext context) {
    final String text = shopStr(payload["text"]);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 2),
      child: ShopV5BuyingRow(
        tokens: tokens,
        text: text.isEmpty ? "正在下单…" : text,
      ),
    );
  }
}

class ShoppingOrderSummaryV5 extends StatelessWidget {
  const ShoppingOrderSummaryV5({
    super.key,
    required this.tokens,
    required this.payload,
  });

  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> p = payload;
    final String storeName = shopStr(p["storeName"]).isEmpty
        ? shopStr(p["platformLabel"]).isEmpty
            ? "订单"
            : shopStr(p["platformLabel"])
        : shopStr(p["storeName"]);
    final String storeInitial = shopStr(p["storeInitial"]).isNotEmpty
        ? shopStr(p["storeInitial"])
        : (storeName.isEmpty ? "单" : storeName.substring(0, 1));
    final List<ShopV5OrderLine> lines = <ShopV5OrderLine>[
      for (final Map<String, dynamic> m in shopMaps(p["lines"]))
        ShopV5OrderLine(
          label: shopStr(m["label"]),
          value: shopStr(m["value"]),
          muted: shopBool(m["muted"]),
        ),
    ];
    final String note = shopStr(p["note"]);
    return ShopV5OrderSummaryCard(
      tokens: tokens,
      storeName: storeName,
      storeInitial: storeInitial,
      storeDomain: shopStr(p["storeDomain"]).isEmpty ? null : shopStr(p["storeDomain"]),
      image: shopStr(p["image"]),
      title: shopStr(p["title"]),
      lines: lines,
      total: shopStr(p["total"]).isEmpty ? "—" : shopStr(p["total"]),
      footnote: note.isEmpty
          ? null
          : (shopStr(p["orderNo"]).isEmpty ? note : "订单号 ${shopStr(p["orderNo"])} · $note"),
    );
  }
}

// ───────────────────────────── 物流卡（V3 已认可版，载荷不足回退旧卡） ─────────────────────────────

class ShoppingShipmentV5 extends StatelessWidget {
  const ShoppingShipmentV5({
    super.key,
    required this.cs,
    required this.tokens,
    required this.payload,
    required this.cardData,
    this.onUserAction,
  });

  final ColorScheme cs;
  final ShopV3Tokens tokens;
  final Map<String, dynamic> payload;
  final AgentResultData cardData;
  final ShopUserAction? onUserAction;

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> p = payload;
    final List<Map<String, dynamic>> nodes = shopMaps(p["nodes"]);
    final num? price = shopNum(p["price"]);
    if (nodes.isEmpty || price == null) {
      // 载荷不够摆 V3 卡（缺金额/节点）→ 回退旧物流卡，不显示编造的字段。
      return ShoppingShipmentCard(
        cs: cs,
        payload: payload,
        onUserAction: onUserAction,
        cardData: cardData,
      );
    }
    final List<String> stages = <String>[
      for (final Map<String, dynamic> n in nodes) shopStr(n["label"]),
    ];
    int currentIndex = 0;
    String eta = "";
    for (int i = 0; i < nodes.length; i++) {
      if (shopStr(nodes[i]["state"]) == "now") {
        currentIndex = i;
        eta = shopStr(nodes[i]["detail"]);
        break;
      }
    }
    final String title = shopStr(p["title"]).isEmpty ? "订单物流" : shopStr(p["title"]);
    final String trackingNo = shopStr(p["orderNo"]);
    final String carrier = shopStr(p["platformLabel"]);
    return ShopV3ShipmentCard(
      tokens: tokens,
      statusLabel: shopStr(p["statusLabel"]).isEmpty ? "处理中" : shopStr(p["statusLabel"]),
      etaLabel: eta,
      stages: stages,
      currentIndex: currentIndex,
      title: title,
      spec: shopStr(p["spec"]),
      price: price,
      image: shopStr(p["image"]),
      carrier: carrier,
      trackingNo: trackingNo,
      onTrack: onUserAction == null
          ? null
          : () => _emit(
                onUserAction,
                cardData,
                label: "查看物流 $title",
                cardAction: "",
                variant: "secondary",
              ),
    );
  }
}