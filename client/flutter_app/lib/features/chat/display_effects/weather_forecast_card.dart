import "package:flutter/material.dart";

import "../../../core/utils/agent_result_parser.dart";
import "effect_card_shell.dart";
import "weather_effect_card.dart";

/// 多日逐日预报卡（cardType = "weather_forecast"）。
///
/// 服务端 tool-card-registry 的 weather.get_local 构建器在回执带 dailyForecast
/// 时产出本卡：一天一行（日期标签 · 现象 · 气温区间 · 有雨提示），数值只来自
/// 平台回执，客户端不做任何换算。用户定稿（2026-12-12）：天气一律用卡片展示，
/// 不再用 markdown 表格罗列逐日数值。
///
/// 数据来源两路，优先结构化：
///   1. `data.extra["forecast"]`：服务端逐日行（dayLabel/weatherText/minC/maxC/rainPct）；
///   2. 回落到 `items` 文本行（旧载荷/纯文本通道）。
class WeatherForecastCard extends StatelessWidget {
  const WeatherForecastCard({super.key, required this.data, required this.cs});

  final AgentResultData data;
  final ColorScheme cs;

  /// 结构化逐日行；载荷不带时返回 null 走文本行回退。
  List<Map<String, dynamic>>? get _forecastRows {
    final Object? raw = data.extra?["forecast"];
    if (raw is! List) return null;
    final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[
      for (final Object? item in raw)
        if (item is Map<String, dynamic>) item,
    ];
    return rows.isEmpty ? null : rows;
  }

  static String _rangeText(Map<String, dynamic> row) {
    final Object? min = row["minC"];
    final Object? max = row["maxC"];
    if (min is num && max is num) return "${min.round()}°–${max.round()}°";
    return "";
  }

  Widget _buildRow(Map<String, dynamic> row, {required bool isLast}) {
    final String dayLabel = (row["dayLabel"] ?? "").toString().trim();
    final String weatherText = (row["weatherText"] ?? "").toString().trim();
    final String range = _rangeText(row);
    final Object? rainRaw = row["rainPct"];
    final bool rainy = rainRaw is num && rainRaw >= 40;

    return Padding(
      padding: EdgeInsets.only(bottom: isLast ? 0 : 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          SizedBox(
            width: 44,
            child: Text(
              dayLabel,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12.5, height: 1.4, color: cs.onSurfaceVariant),
            ),
          ),
          Icon(
            WeatherInlineText.conditionIcon(weatherText),
            size: 16,
            color: cs.onSurfaceVariant,
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              weatherText,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13.5,
                height: 1.4,
                color: cs.onSurface,
                fontFamily: "MiSans",
              ),
            ),
          ),
          if (rainy)
            Container(
              margin: const EdgeInsets.only(right: 8),
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
              decoration: BoxDecoration(
                color: cs.primary.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(6),
              ),
              child: Text(
                "有雨",
                style: TextStyle(fontSize: 11, height: 1.4, color: cs.primary),
              ),
            ),
          Text(
            range,
            style: TextStyle(
              fontSize: 13.5,
              height: 1.4,
              fontWeight: FontWeight.w600,
              color: cs.onSurface,
              fontFamily: "MiSans",
              fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final List<Map<String, dynamic>>? rows = _forecastRows;
    final Widget body = rows != null
        ? Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (int i = 0; i < rows.length; i++)
                _buildRow(rows[i], isLast: i == rows.length - 1),
            ],
          )
        : Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (final AgentResultItem item in data.items)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Text(
                    item.text,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.5,
                      color: cs.onSurface.withValues(alpha: 0.85),
                      fontFamily: "MiSans",
                    ),
                  ),
                ),
            ],
          );

    return EffectCardShell(
      cs: cs,
      icon: Icons.calendar_month_outlined,
      title: data.title,
      footer: data.footer,
      body: body,
    );
  }
}
