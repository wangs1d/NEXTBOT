part of "travel_plan_archive.dart";

// ═══════════════════════════════════════════════════════════════════
// 旅游卡片（2026-12-13 新链路，服务端 type=plan）
//
// 中间内容由一次 ai-search 的 Markdown 直接给出，卡片只承载真数据：
//   景点段：ai-search 的名字 + 理由 + 飞猪链接，主图/门票价来自同城热榜；
//   交通段：用户明确要了才查，飞猪实价班次（ai-search 点名的排前）；
//   住宿段：用户明确要了才查，飞猪在售价（ai-search 点名的排前）。
// 三段共用一张卡、整卡替换：交通/住宿补到时换的是同一张卡，不叠加。
// ═══════════════════════════════════════════════════════════════════

/// 景点条目。
class _PlanViewItemData {
  const _PlanViewItemData({
    required this.name,
    required this.intro,
    required this.photos,
    this.price,
    this.priceNote = "",
    this.url = "",
  });

  factory _PlanViewItemData.fromJson(Map<String, dynamic> json) {
    return _PlanViewItemData(
      name: json["name"]?.toString() ?? "",
      intro: json["intro"]?.toString() ?? "",
      photos: <String>[
        for (final dynamic u in (json["photos"] as List<dynamic>? ?? const <dynamic>[]))
          if (u != null && u.toString().isNotEmpty) u.toString(),
      ],
      price: json["price"] is num ? (json["price"] as num).toDouble() : null,
      priceNote: json["priceNote"]?.toString() ?? "",
      url: json["url"]?.toString() ?? "",
    );
  }

  final String name;
  final String intro;
  final List<String> photos;
  final double? price;
  final String priceNote;
  final String url;
}

/// 住宿条目。
class _PlanStayItemData {
  const _PlanStayItemData({
    required this.name,
    required this.photos,
    this.rating,
    this.amount,
    this.note = "",
    this.url = "",
  });

  factory _PlanStayItemData.fromJson(Map<String, dynamic> json) {
    return _PlanStayItemData(
      name: json["name"]?.toString() ?? "",
      photos: <String>[
        for (final dynamic u in (json["photos"] as List<dynamic>? ?? const <dynamic>[]))
          if (u != null && u.toString().isNotEmpty) u.toString(),
      ],
      rating: json["rating"] is num ? (json["rating"] as num).toDouble() : null,
      amount: json["amount"] is num ? (json["amount"] as num).toDouble() : null,
      note: json["note"]?.toString() ?? "",
      url: json["url"]?.toString() ?? "",
    );
  }

  final String name;
  final List<String> photos;
  final double? rating;
  final double? amount;
  final String note;
  final String url;
}

/// 交通段。
class _PlanTransportSectionData {
  const _PlanTransportSectionData({
    required this.label,
    required this.dateLabel,
    required this.options,
  });

  factory _PlanTransportSectionData.fromJson(Map<String, dynamic> json) {
    return _PlanTransportSectionData(
      label: json["label"]?.toString() ?? "",
      dateLabel: json["dateLabel"]?.toString() ?? "",
      options: <_TransportOptionData>[
        for (final dynamic o
            in (json["options"] as List<dynamic>? ?? const <dynamic>[]))
          if (o is Map<String, dynamic>) _TransportOptionData.fromJson(o),
      ],
    );
  }

  final String label;
  final String dateLabel;
  final List<_TransportOptionData> options;
}

/// 旅游卡片整卡载荷。
class _PlanCardData {
  const _PlanCardData({
    required this.stage,
    required this.title,
    required this.destination,
    required this.summary,
    required this.views,
    this.transport,
    this.stay,
  });

  factory _PlanCardData.fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic>? transport = json["transport"] is Map<String, dynamic>
        ? json["transport"] as Map<String, dynamic>
        : null;
    final Map<String, dynamic>? stay =
        json["stay"] is Map<String, dynamic> ? json["stay"] as Map<String, dynamic> : null;
    return _PlanCardData(
      stage: json["stage"]?.toString() ?? "",
      title: json["title"]?.toString() ?? "",
      destination: json["destination"]?.toString() ?? "",
      summary: json["summary"]?.toString() ?? "",
      views: <_PlanViewItemData>[
        for (final dynamic v in (json["views"] as List<dynamic>? ?? const <dynamic>[]))
          if (v is Map<String, dynamic>) _PlanViewItemData.fromJson(v),
      ],
      transport:
          transport == null ? null : _PlanTransportSectionData.fromJson(transport),
      stay: stay == null
          ? null
          : _PlanStaySectionData.fromJson(stay),
    );
  }

  final String stage;
  final String title;
  final String destination;
  final String summary;
  final List<_PlanViewItemData> views;
  final _PlanTransportSectionData? transport;
  final _PlanStaySectionData? stay;
}

/// 住宿段。
class _PlanStaySectionData {
  const _PlanStaySectionData({required this.label, required this.items});

  factory _PlanStaySectionData.fromJson(Map<String, dynamic> json) {
    return _PlanStaySectionData(
      label: json["label"]?.toString() ?? "",
      items: <_PlanStayItemData>[
        for (final dynamic it in (json["items"] as List<dynamic>? ?? const <dynamic>[]))
          if (it is Map<String, dynamic>) _PlanStayItemData.fromJson(it),
      ],
    );
  }

  final String label;
  final List<_PlanStayItemData> items;
}

/// 旅游卡片本体：一段景点（图 + 理由 + 票价），可选交通/住宿两段。
class _PlanSummaryCard extends StatelessWidget {
  const _PlanSummaryCard({required this.card, required this.colors});

  final _PlanCardData card;
  final _StageColors colors;

  @override
  Widget build(BuildContext context) {
    final _StageColors c = colors;
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: c.card,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: c.borderSoft),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.route_outlined, size: 15, color: c.accent),
              const SizedBox(width: 6),
              Text(
                card.stage.isEmpty ? "行程方案" : card.stage,
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  letterSpacing: .4,
                  color: c.accent,
                ),
              ),
              const Spacer(),
              if (card.destination.isNotEmpty)
                Text(card.destination,
                    style: TextStyle(fontSize: 11, color: c.muted)),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            card.title.isEmpty ? card.destination : card.title,
            style: TextStyle(
              fontSize: 15.5,
              height: 1.35,
              fontWeight: FontWeight.w700,
              color: c.text,
            ),
          ),
          if (card.summary.isNotEmpty) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              card.summary,
              maxLines: 4,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12, height: 1.6, color: c.text2),
            ),
          ],
          if (card.views.isNotEmpty) ...<Widget>[
            _PlanSectionHead(colors: c, index: 1, label: "玩哪儿"),
            for (final _PlanViewItemData v in card.views) _buildView(cs, c, v),
          ],
          if (card.transport != null) ...<Widget>[
            _PlanSectionHead(
              colors: c,
              index: 2,
              label: "怎么去",
              note: [
                if (card.transport!.label.isNotEmpty) card.transport!.label,
                if (card.transport!.dateLabel.isNotEmpty) card.transport!.dateLabel,
              ].join(" · "),
            ),
            for (final _TransportOptionData o in card.transport!.options)
              _buildTransportRow(cs, c, o),
          ],
          if (card.stay != null) ...<Widget>[
            _PlanSectionHead(
              colors: c,
              index: card.transport == null ? 2 : 3,
              label: "住哪儿",
              note: card.stay!.label,
            ),
            for (final _PlanStayItemData h in card.stay!.items) _buildStayRow(cs, c, h),
          ],
          const SizedBox(height: 6),
          Text(
            "价格来自飞猪实时查询，以下单页为准；点条目可进飞猪详情。",
            style: TextStyle(fontSize: 10.5, color: c.muted),
          ),
        ],
      ),
    );
  }

  Widget _buildView(ColorScheme cs, _StageColors c, _PlanViewItemData v) {
    final String head = [
      v.name,
      if (v.price != null) v.price == 0 ? "免费" : _inlineYuan(v.price!),
    ].join("  ");
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GestureDetector(
        onTap: v.url.isEmpty ? null : () => unawaited(LinkUtils.launchExternal(v.url)),
        behavior: HitTestBehavior.opaque,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (v.photos.isNotEmpty) ...<Widget>[
              ClipRRect(
                borderRadius: BorderRadius.circular(10),
                child: MediaThumbnail(
                  url: LinkUtils.resolveMediaUrlForHeaders(v.photos.first),
                  cs: cs,
                  width: 64,
                  height: 64,
                  borderRadius: 10,
                ),
              ),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          head,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w700,
                            color: c.text,
                          ),
                        ),
                      ),
                      if (v.url.isNotEmpty)
                        Icon(Icons.open_in_new, size: 13, color: c.accent),
                    ],
                  ),
                  if (v.intro.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Text(
                        v.intro,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 11.5, height: 1.55, color: c.text2),
                      ),
                    ),
                  if (v.price != null && v.priceNote.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Text(v.priceNote,
                          style: TextStyle(fontSize: 10, color: c.muted)),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTransportRow(ColorScheme cs, _StageColors c, _TransportOptionData o) {
    final String head = [
      o.no,
      o.carrier,
      o.seat,
    ].where((String s) => s.isNotEmpty).join(" · ");
    final String time = o.depart.isEmpty && o.arrive.isEmpty
        ? ""
        : "${o.depart}${o.arrive.isNotEmpty ? " → ${o.arrive}" : ""}";
    final String sub = [
      if (time.isNotEmpty) time,
      if (o.durationMin != null && o.durationMin! > 0) _inlineDuration(o.durationMin!),
      if (o.note.isNotEmpty) o.note,
    ].join(" · ");
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        children: <Widget>[
          Icon(o.mode == "flight" ? Icons.flight_takeoff : Icons.train_outlined,
              size: 15, color: c.accent),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  head.isEmpty ? o.modeLabel : head,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: c.text,
                  ),
                ),
                if (sub.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text(
                      sub,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 10.5, color: c.muted),
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          Text(
            o.amount != null ? "${_inlineYuan(o.amount!)}/人" : "待核价",
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w600,
              color: o.amount != null ? c.orange : c.muted,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildStayRow(ColorScheme cs, _StageColors c, _PlanStayItemData h) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GestureDetector(
        onTap: h.url.isEmpty ? null : () => unawaited(LinkUtils.launchExternal(h.url)),
        behavior: HitTestBehavior.opaque,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (h.photos.isNotEmpty) ...<Widget>[
              ClipRRect(
                borderRadius: BorderRadius.circular(10),
                child: MediaThumbnail(
                  url: LinkUtils.resolveMediaUrlForHeaders(h.photos.first),
                  cs: cs,
                  width: 64,
                  height: 64,
                  borderRadius: 10,
                ),
              ),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          h.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w700,
                            color: c.text,
                          ),
                        ),
                      ),
                      if (h.amount != null)
                        Text(
                          "${_inlineYuan(h.amount!)}/晚",
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: c.orange,
                          ),
                        )
                      else
                        Text("待核价",
                            style: TextStyle(fontSize: 11, color: c.muted)),
                    ],
                  ),
                  if (h.rating != null || h.note.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Text(
                        [
                          if (h.rating != null) "评分 ${h.rating}",
                          if (h.note.isNotEmpty) h.note,
                        ].join(" · "),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 10.5, color: c.text2),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 段标题：序号 + 名称 + 右侧口径说明。
class _PlanSectionHead extends StatelessWidget {
  const _PlanSectionHead({
    required this.colors,
    required this.index,
    required this.label,
    this.note = "",
  });

  final _StageColors colors;
  final int index;
  final String label;
  final String note;

  @override
  Widget build(BuildContext context) {
    final _StageColors c = colors;
    return Padding(
      padding: const EdgeInsets.only(top: 14, bottom: 8),
      child: Row(
        children: <Widget>[
          Container(
            width: 18,
            height: 18,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: c.accentSoft,
              borderRadius: BorderRadius.circular(6),
            ),
            child: Text(
              "$index",
              style: TextStyle(
                fontSize: 10,
                fontWeight: FontWeight.w700,
                color: c.accent,
              ),
            ),
          ),
          const SizedBox(width: 7),
          Text(
            label,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w700,
              color: c.text,
            ),
          ),
          const SizedBox(width: 8),
          if (note.isNotEmpty)
            Expanded(
              child: Text(
                note,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.right,
                style: TextStyle(fontSize: 10, color: c.muted),
              ),
            ),
        ],
      ),
    );
  }
}
