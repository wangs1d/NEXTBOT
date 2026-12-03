import "dart:ui" as ui;

import "package:flutter/material.dart";

/// 明日速览卡（contentType="evening_digest"，2026-10-22 定调；原名「睡前备忘」，
/// 2026-10-24 因内容实为明日信息而改名，载荷与事件名未变）。
///
/// 晚间 digest（evening.digest 事件）不再渲染纯文本气泡：narrationText
/// （agent 口吻睡前文案）为卡顶部的「agent 说的话」段落，下面按块还原
/// 明天的真实信息。
///
/// 2026-12-02 完整恢复口径（推翻 2026-11-23 §3.4 的「卡上只讲天气」分工）：
/// 明日日程、明天到期/已过期的 DDL、7 天窗口内的重要日子重新上卡——
/// 服务端 EveningDigest 与问答面（TomorrowPreviewFacts）是同一份取数，
/// 卡面与「明天有什么安排」的问答从此说同一套事实。
///
/// 载荷与服务端 [EveningDigest] 同构（ws EveningDigest payload.digest）：
///   - narrationText: agent 口吻睡前文案（为空时控制器整卡不落，见
///     MobileChatController._handleEveningDigestEvent 的空文案闸）
///   - date: 今日本地日期键（YYYY-MM-DD），明日标签由此推导
///   - tomorrowSchedule: { id, title, time? }[]（明日行程；advanceNotes
///     只进文案，不上卡）
///   - tomorrowWeather: { text, minC, maxC, rainWindowLabel?, alerts[] } | null
///   - deadlineReminders?: DdlItem[]（{ title, dueAt, overdue, ... }；
///     明天到期 + 今天已过未交，整块省略 = 没有要交的）
///   - importantDays?: ImportantDay[]（{ name, type, daysUntil, ... }）
///   - chatLines?: string[]（一两句闲聊素材，服务端已截断）
///   - rhythmReport?: string[]（作息周报，仅周日那一格有）
///
/// 兼容：上述结构化键缺省（旧载荷/纯文案帧）时对应块不渲染，卡退化为
/// 「文案 + 天气」形态。
class EveningDigestCard extends StatelessWidget {
  const EveningDigestCard({super.key, required this.digest});

  /// 暖黄点缀色（夜里那张卡的唯一暖色）：明暗主题下都不依赖主题色
  /// （否则夜里会变成冷紫）
  static const Color _moonColor = Color(0xFFF6C445);

  final Map<String, dynamic> digest;

  /// 字符串数组读数：缺键 / 非数组 / 非字符串元素一律忽略（载荷收窄后
  /// 这两块本来就是可选的，没给就当没有）
  List<String> _readStringList(String key) {
    final Object? raw = digest[key];
    if (raw is! List) return const <String>[];
    return <String>[
      for (final Object? x in raw)
        if (x != null && x.toString().trim().isNotEmpty) x.toString().trim(),
    ];
  }

  /// Map 数组读数（行程/DDL/重要日子三块同构载荷）：缺键 / 非数组 /
  /// 非 Map 元素一律忽略。
  List<Map<String, dynamic>> _readMapList(String key) {
    final Object? raw = digest[key];
    if (raw is! List) return const <Map<String, dynamic>>[];
    return <Map<String, dynamic>>[
      for (final Object? x in raw)
        if (x is Map) Map<String, dynamic>.from(x),
    ];
  }

  /// 明日日期标签（从 digest.date = 今日本地键 +1 天推导）：「10月23日 周五」
  String? _tomorrowLabel() {
    final String dateKey = digest["date"]?.toString() ?? "";
    final List<String> parts = dateKey.split("-");
    if (parts.length != 3) return null;
    final int? y = int.tryParse(parts[0]);
    final int? mo = int.tryParse(parts[1]);
    final int? da = int.tryParse(parts[2]);
    if (y == null || mo == null || da == null) return null;
    final DateTime tomorrow = DateTime(y, mo, da + 1);
    const List<String> week = <String>["一", "二", "三", "四", "五", "六", "日"];
    return "${tomorrow.month}月${tomorrow.day}日 周${week[tomorrow.weekday - 1]}";
  }

  /// ISO 截止时刻的 HH:mm（解析失败返回空串，行内只留「截止」）
  String _dueTimeLabel(Map<String, dynamic> d) {
    final String dueAt = d["dueAt"]?.toString() ?? "";
    final DateTime? due = DateTime.tryParse(dueAt);
    if (due == null) return "";
    final int h = due.hour;
    final int m = due.minute;
    return "${h.toString().padLeft(2, "0")}:${m.toString().padLeft(2, "0")}";
  }

  /// 重要日子的「谁的日子」：名字已含类型尾缀（如「结婚纪念日」）不再叠
  /// 「的纪念日」（与服务端口播 same 判据）
  String _importantDayWho(Map<String, dynamic> d) {
    final String name = d["name"]?.toString().trim() ?? "";
    final String type = switch (d["type"]?.toString()) {
      "birthday" => "生日",
      "anniversary" => "纪念日",
      _ => "特殊日子",
    };
    if (name.isEmpty) return type;
    return name.endsWith(type) ? name : "$name的$type";
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    final bool isDark = theme.brightness == Brightness.dark;

    final String narration = (digest["narrationText"]?.toString() ?? "").trim();
    final List<Map<String, dynamic>> schedule =
        _readMapList("tomorrowSchedule");
    final List<Map<String, dynamic>> deadlines =
        _readMapList("deadlineReminders");
    final List<Map<String, dynamic>> importantDays =
        _readMapList("importantDays");
    final Object? rawWeather = digest["tomorrowWeather"];
    final Map<String, dynamic> weather = rawWeather is Map
        ? rawWeather.cast<String, dynamic>()
        : const <String, dynamic>{};
    final List<String> chatLines = _readStringList("chatLines");
    final List<String> rhythmReport = _readStringList("rhythmReport");
    final String? tomorrowLabel = _tomorrowLabel();
    // 现象文本已被预警徽章覆盖时（如「雷暴」既是 text 又是 alert）不再单写一行，
    // 与服务端口播的去重口径一致
    final String conditionText = weather["text"]?.toString() ?? "";
    final List<Object?> alerts =
        (weather["alerts"] as List?) ?? const <Object?>[];
    final bool alertCoversText = alerts
        .any((Object? a) => a?.toString().contains(conditionText) == true);
    final String rainWindow = weather["rainWindowLabel"]?.toString() ?? "";

    final Color cardBorder = isDark
        ? const Color(0x8899A0AE)
        : cs.outlineVariant.withValues(alpha: 0.72);
    final Gradient cardGradient = isDark
        ? const LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[
              Color(0xF52C2F37),
              Color(0xF3202329),
            ],
          )
        : LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[
              Colors.white,
              cs.surfaceContainerLow,
            ],
          );

    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(16),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Colors.black.withValues(alpha: isDark ? 0.32 : 0.08),
            blurRadius: 18,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(16),
        child: BackdropFilter(
          filter: ui.ImageFilter.blur(sigmaX: 16, sigmaY: 16),
          child: DecoratedBox(
            decoration: BoxDecoration(
              gradient: cardGradient,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: cardBorder),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  // ── 头部：「明日速览」+ 明日日期 ──
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          "明日速览",
                          style: theme.textTheme.titleMedium,
                        ),
                      ),
                      if (tomorrowLabel != null)
                        Text(
                          "明天 $tomorrowLabel",
                          style: theme.textTheme.labelMedium?.copyWith(
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                  // ── agent 睡前文案（人话段，最抢眼的位置留给它）──
                  if (narration.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 12),
                    Text(
                      narration,
                      style: theme.textTheme.bodyMedium?.copyWith(height: 1.55),
                    ),
                  ],
                  // ── 明日日程（2026-12-02 恢复上卡）：时刻 + 简短标题两列 ──
                  if (schedule.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 14),
                    _SectionHeader(
                      icon: Icons.event_outlined,
                      text: "明天安排",
                      theme: theme,
                    ),
                    const SizedBox(height: 6),
                    for (final Map<String, dynamic> item in schedule)
                      Padding(
                        padding: const EdgeInsets.only(top: 5),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              item["time"]?.toString() ?? "",
                              style: theme.textTheme.bodyMedium?.copyWith(
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            if ((item["time"]?.toString() ?? "").isNotEmpty)
                              const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                item["title"]?.toString() ?? "",
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  height: 1.4,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                  ],
                  // ── 要交的（DDL L2 档）：明天到期 + 今天已过未交；已过的高亮 ──
                  if (deadlines.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 14),
                    _SectionHeader(
                      icon: Icons.assignment_outlined,
                      text: "要交的",
                      theme: theme,
                    ),
                    const SizedBox(height: 6),
                    for (final Map<String, dynamic> d in deadlines)
                      Padding(
                        padding: const EdgeInsets.only(top: 5),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              _dueTimeLabel(d).isEmpty
                                  ? (d["overdue"] == true ? "已过" : "截止")
                                  : "${d["overdue"] == true ? "已过" : "截止"} ${_dueTimeLabel(d)}",
                              style: theme.textTheme.bodyMedium?.copyWith(
                                fontWeight: FontWeight.w600,
                                color: d["overdue"] == true ? cs.error : null,
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                d["title"]?.toString() ?? "",
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  height: 1.4,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                  ],
                  // ── 特别日子（7 天窗口，按剩余天数升序；服务端已截 5 条）──
                  if (importantDays.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 14),
                    _SectionHeader(
                      icon: Icons.celebration_outlined,
                      text: "特别日子",
                      theme: theme,
                      iconColor: _moonColor,
                    ),
                    const SizedBox(height: 6),
                    for (final Map<String, dynamic> d in importantDays)
                      Padding(
                        padding: const EdgeInsets.only(top: 5),
                        child: Builder(
                          builder: (BuildContext context) {
                            final int daysUntil = d["daysUntil"] is num
                                ? (d["daysUntil"] as num).toInt()
                                : -1;
                            final String when = daysUntil == 0
                                ? "今天"
                                : daysUntil == 1
                                    ? "明天"
                                    : daysUntil > 1
                                        ? "$daysUntil 天后"
                                        : "";
                            return Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                if (when.isNotEmpty) ...<Widget>[
                                  Text(
                                    when,
                                    style: theme.textTheme.bodyMedium?.copyWith(
                                      fontWeight: FontWeight.w600,
                                      color: daysUntil <= 1 ? _moonColor : null,
                                    ),
                                  ),
                                  const SizedBox(width: 10),
                                ],
                                Expanded(
                                  child: Text(
                                    _importantDayWho(d),
                                    style: theme.textTheme.bodyMedium?.copyWith(
                                      height: 1.4,
                                    ),
                                  ),
                                ),
                              ],
                            );
                          },
                        ),
                      ),
                  ],
                  // ── 明天天气主视觉：天气现象靠左，温度区间靠右 ──
                  if (weather.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 14),
                    _WeatherHero(
                      weather: weather,
                      conditionText: conditionText,
                      alertCoversText: alertCoversText,
                      rainWindow: rainWindow,
                      alerts: alerts,
                      colors: cs,
                    ),
                  ],
                  // ── 天气后的辅助信息：只在真实载荷存在时出现 ──
                  if (chatLines.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 12),
                    for (final String line in chatLines)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text(
                          line,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            height: 1.5,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                  ],
                  // ── 这周作息（周日那一格才有，PRD §10 需求八搭在明日预览里）──
                  if (rhythmReport.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 14),
                    _SectionHeader(
                      icon: Icons.bedtime_outlined,
                      text: "这周作息",
                      theme: theme,
                      iconColor: _moonColor,
                    ),
                    const SizedBox(height: 6),
                    for (final String line in rhythmReport)
                      Padding(
                        padding: const EdgeInsets.only(top: 5),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            const SizedBox(width: 2),
                            Container(
                              width: 4,
                              height: 4,
                              margin: const EdgeInsets.only(top: 8, right: 8),
                              decoration: BoxDecoration(
                                color: _moonColor.withValues(alpha: 0.8),
                                shape: BoxShape.circle,
                              ),
                            ),
                            Expanded(
                              child: Text(
                                line,
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  height: 1.45,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// 温度区间标签：「12~22°」（缺数降级 "--"）
  // ignore: unused_element
  String _tempLabel(Map<String, dynamic> w) {
    final Object? min = w["minC"];
    final Object? max = w["maxC"];
    final String minStr = min is num ? min.toStringAsFixed(0) : "--";
    final String maxStr = max is num ? max.toStringAsFixed(0) : "--";
    return "$minStr~$maxStr°";
  }
}

/// 截图里的天气主视觉：左侧是线性天气图标和现象，右侧是大号温度区间。
/// 这里把降雨时段和预警放在主行下方，避免把普通天气的视觉重心打散。
class _WeatherHero extends StatelessWidget {
  const _WeatherHero({
    required this.weather,
    required this.conditionText,
    required this.alertCoversText,
    required this.rainWindow,
    required this.alerts,
    required this.colors,
  });

  final Map<String, dynamic> weather;
  final String conditionText;
  final bool alertCoversText;
  final String rainWindow;
  final List<Object?> alerts;
  final ColorScheme colors;

  IconData _conditionIcon() {
    final String text = conditionText;
    if (text.contains("雷")) return Icons.thunderstorm_outlined;
    if (text.contains("雪")) return Icons.ac_unit_outlined;
    if (text.contains("雨")) return Icons.umbrella_outlined;
    if (text.contains("云") || text.contains("阴")) {
      return Icons.cloud_outlined;
    }
    if (text.contains("晴")) return Icons.wb_sunny_outlined;
    return Icons.cloud_outlined;
  }

  String _tempLabel() {
    final Object? min = weather["minC"];
    final Object? max = weather["maxC"];
    final String minStr = min is num ? min.toStringAsFixed(0) : "--";
    final String maxStr = max is num ? max.toStringAsFixed(0) : "--";
    return "$minStr~$maxStr°";
  }

  @override
  Widget build(BuildContext context) {
    final bool showCondition = conditionText.isNotEmpty && !alertCoversText;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: <Widget>[
            Expanded(
              child: Row(
                children: <Widget>[
                  Icon(
                    _conditionIcon(),
                    size: 18,
                    color: colors.onSurface,
                  ),
                  if (showCondition) ...<Widget>[
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        conditionText,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: colors.onSurface,
                          fontSize: 14,
                          fontWeight: FontWeight.w400,
                          height: 1.35,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(width: 12),
            Text(
              _tempLabel(),
              style: TextStyle(
                color: colors.onSurface,
                fontFamily: "HarmonyOS Sans SC",
                fontFamilyFallback: const <String>["MiSans"],
                fontSize: 22,
                fontWeight: FontWeight.w600,
                height: 1.15,
                letterSpacing: -0.2,
                fontFeatures: const <FontFeature>[
                  FontFeature.tabularFigures(),
                ],
              ),
            ),
          ],
        ),
        if (rainWindow.isNotEmpty) ...<Widget>[
          const SizedBox(height: 6),
          Text(
            "$rainWindow 前后有雨，出门记得带伞",
            style: TextStyle(
              color: colors.onSurfaceVariant,
              fontSize: 12,
              height: 1.4,
            ),
          ),
        ],
        if (alerts.isNotEmpty) ...<Widget>[
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final Object? alert in alerts)
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                  decoration: BoxDecoration(
                    color: colors.errorContainer,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    "${alert ?? ""}预警",
                    style: TextStyle(
                      color: colors.onErrorContainer,
                      fontSize: 11,
                      height: 1.2,
                    ),
                  ),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

/// 分节标题（小图标 + 小标题）
class _SectionHeader extends StatelessWidget {
  const _SectionHeader({
    required this.icon,
    required this.text,
    required this.theme,
    this.iconColor,
  });

  final IconData icon;
  final String text;
  final ThemeData theme;

  /// 图标着色：不传就用次级文字色（暖黄只用在特别日子/作息两格）
  final Color? iconColor;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: <Widget>[
        Icon(
          icon,
          size: 16,
          color: iconColor ?? theme.colorScheme.onSurfaceVariant,
        ),
        const SizedBox(width: 6),
        Text(text, style: theme.textTheme.titleSmall),
      ],
    );
  }
}
