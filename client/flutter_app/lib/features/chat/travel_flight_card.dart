import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";

import "../../core/utils/agent_result_parser.dart";

/// 机票「航班卡」（travel_booking.search 的机票结果 → travel_flight 卡）。
///
/// 数据在 [AgentResultData.extra]['flights']：
/// [{optionId, code, from, to, departTime, arriveTime, seat, amountCny,
///   bookingUrl, priceSource, note}]
/// 每条 = 航班号/航司、起降时刻、舱位、真实票价与来源；有预订链接时整行可点，
/// 直接打开飞猪下单页。旧载荷缺 extra.flights 时回退 data.items 文本行。
class TravelFlightCard extends StatelessWidget {
  const TravelFlightCard({
    super.key,
    required this.data,
    required this.cs,
    this.onUserAction,
  });

  final AgentResultData data;
  final ColorScheme cs;

  /// 与其它结果卡同一回传链（本卡暂无卡内动作，保留签名保持一致）。
  final void Function(AgentResultAction action, {required AgentResultData cardData})?
      onUserAction;

  @override
  Widget build(BuildContext context) {
    final List<_FlightRow> rows = <_FlightRow>[];
    final Object? raw = data.extra?["flights"];
    if (raw is List) {
      for (final Object? it in raw) {
        if (it is Map) {
          rows.add(_FlightRow.fromJson(Map<String, dynamic>.from(it)));
        }
      }
    }
    final Color border = cs.outlineVariant.withValues(alpha: 0.6);
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: cs.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
            child: Row(
              children: <Widget>[
                Icon(Icons.flight_takeoff_rounded, size: 16, color: cs.primary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    (data.title.isNotEmpty ? data.title : "实时航班").replaceFirst("✈️ ", ""),
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w700,
                      color: cs.onSurface,
                    ),
                  ),
                ),
              ],
            ),
          ),
          if (rows.isEmpty)
            ...data.items.map(
              (AgentResultItem it) => _FallbackLine(text: it.text, cs: cs),
            )
          else
            for (int i = 0; i < rows.length; i++)
              _FlightTile(
                row: rows[i],
                cs: cs,
                showDivider: i != rows.length - 1,
              ),
          if (data.footer.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 4, 14, 12),
              child: Text(
                data.footer,
                style: TextStyle(fontSize: 10.5, height: 1.5, color: cs.onSurfaceVariant),
              ),
            ),
        ],
      ),
    );
  }
}

class _FlightTile extends StatelessWidget {
  const _FlightTile({required this.row, required this.cs, required this.showDivider});

  final _FlightRow row;
  final ColorScheme cs;
  final bool showDivider;

  Future<void> _open() async {
    if (row.bookingUrl.isEmpty) return;
    final Uri? uri = Uri.tryParse(row.bookingUrl);
    if (uri == null) return;
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      // 打不开就静默：价格与时刻已经在卡上，不额外弹错。
    }
  }

  @override
  Widget build(BuildContext context) {
    final bool canBook = row.bookingUrl.isNotEmpty;
    final String priceText =
        row.amountCny != null && row.amountCny! > 0 ? "¥${row.amountCny}" : "以平台为准";
    return Column(
      children: <Widget>[
        InkWell(
          onTap: canBook ? _open : null,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 9, 14, 9),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Text(
                            row.code,
                            style: TextStyle(
                              fontSize: 13.5,
                              fontWeight: FontWeight.w800,
                              color: cs.onSurface,
                            ),
                          ),
                          const SizedBox(width: 8),
                          Flexible(
                            child: Text(
                              row.route,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                            ),
                          ),
                          if (row.seat.isNotEmpty) ...<Widget>[
                            const SizedBox(width: 6),
                            Text(
                              row.seat,
                              style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 3),
                      Text(
                        row.timeText,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: cs.primary,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Text(
                      priceText,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w800,
                        color: cs.tertiary,
                      ),
                    ),
                    if (canBook)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(
                          "预订 ›",
                          style: TextStyle(fontSize: 10.5, color: cs.primary),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
        if (showDivider)
          Divider(height: 1, thickness: 1, color: cs.outlineVariant.withValues(alpha: 0.4)),
      ],
    );
  }
}

class _FallbackLine extends StatelessWidget {
  const _FallbackLine({required this.text, required this.cs});

  final String text;
  final ColorScheme cs;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 4, 14, 8),
      child: Text(
        text,
        style: TextStyle(fontSize: 12.5, height: 1.5, color: cs.onSurface),
      ),
    );
  }
}

class _FlightRow {
  _FlightRow({
    required this.code,
    required this.from,
    required this.to,
    required this.departTime,
    required this.arriveTime,
    required this.seat,
    required this.amountCny,
    required this.bookingUrl,
  });

  factory _FlightRow.fromJson(Map<String, dynamic> json) {
    String s(String key) => (json[key]?.toString() ?? "").trim();
    final num? amount =
        json["amountCny"] is num ? json["amountCny"] as num : num.tryParse(s("amountCny"));
    return _FlightRow(
      code: s("code"),
      from: s("from"),
      to: s("to"),
      departTime: s("departTime"),
      arriveTime: s("arriveTime"),
      seat: s("seat"),
      amountCny: amount,
      bookingUrl: s("bookingUrl"),
    );
  }

  final String code;
  final String from;
  final String to;
  final String departTime;
  final String arriveTime;
  final String seat;
  final num? amountCny;
  final String bookingUrl;

  String get route => from.isNotEmpty && to.isNotEmpty ? "$from → $to" : "";

  String get timeText {
    final String dep = _clock(departTime);
    final String arr = _clock(arriveTime);
    if (dep.isEmpty && arr.isEmpty) return "";
    if (dep.isEmpty) return "到达 $arr";
    if (arr.isEmpty) return "出发 $dep";
    return "$dep – $arr";
  }

  /// 「2026-12-20 23:10:00」→「12-20 23:10」；解析失败原样返回。
  static String _clock(String v) {
    final RegExp re = RegExp(r"^\d{4}-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})");
    final RegExpMatch? m = re.firstMatch(v.trim());
    if (m == null) return v.trim();
    return "${m.group(1)}-${m.group(2)} ${m.group(3)}:${m.group(4)}";
  }
}
