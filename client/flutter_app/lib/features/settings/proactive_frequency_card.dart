import "dart:async";

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";

import "../../core/config/api_config.dart";
import "../../core/services/local_notification_service.dart";
import "../../core/services/user_preferences_api.dart";

/// 主动消息频率档卡片（§3.10）。
///
/// 桌面设置页与手机「我的」页共用同一份读写面：真值在服务端 prefs，
/// 评审模型与系统通知强度都读它，这里只是 UI。五档只决定「推送程度」
/// （开口意愿 + 通知渠道强度：安静→通知栏 … 黏人→最高），没有间隔/硬闸。
class ProactiveFrequencyCard extends StatefulWidget {
  const ProactiveFrequencyCard({super.key});

  @override
  State<ProactiveFrequencyCard> createState() => _ProactiveFrequencyCardState();
}

class _ProactiveFrequencyCardState extends State<ProactiveFrequencyCard> {
  String _frequencyTier = "normal";
  bool _frequencySaving = false;

  static const List<(String, String, String)> _tierOptions =
      <(String, String, String)>[
    (
      "quiet",
      "安静",
      "偏向只在真有正事时开口。不是硬上限——真值得说的仍会说。"
    ),
    (
      "reserved",
      "克制",
      "比标准更少主动搭话，适合平时不太想被打扰的节奏。"
    ),
    (
      "normal",
      "标准",
      "默认节奏：有事说事，偶尔自然接一句。"
    ),
    (
      "chatty",
      "主动",
      "更愿意主动开口，发现什么都愿意跟你聊聊。"
    ),
    (
      "clingy",
      "黏人",
      "最主动：只要觉得值得说就会开口，不设上限。"
    ),
  ];

  @override
  void initState() {
    super.initState();
    unawaited(_loadFrequencyTier());
  }

  Future<void> _loadFrequencyTier() async {
    if (kIsWeb) return;
    try {
      final Map<String, dynamic> prefs = await UserPreferencesApi(
        baseUrl: ApiConfig.httpBase,
      ).getPreferences(ApiConfig.effectiveActorId);
      final Object? proactivity = prefs["proactivity"];
      final String tier = proactivity is Map
          ? proactivity["frequencyTier"]?.toString() ?? "normal"
          : "normal";
      LocalNotificationService.setFrequencyTier(tier);
      if (mounted) setState(() => _frequencyTier = tier);
    } catch (_) {
      // 拉不到就按「标准」显示；用户改动仍会写回服务端
    }
  }

  Future<void> _setFrequencyTier(String tier) async {
    setState(() {
      _frequencyTier = tier;
      _frequencySaving = true;
    });
    LocalNotificationService.setFrequencyTier(tier);
    try {
      await UserPreferencesApi(baseUrl: ApiConfig.httpBase).updatePreferences(
        ApiConfig.effectiveActorId,
        frequencyTier: tier,
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text("频率档位保存失败：$e")),
        );
      }
    } finally {
      if (mounted) setState(() => _frequencySaving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final TextStyle sub = TextStyle(
      fontSize: 12,
      color: Theme.of(context).colorScheme.onSurfaceVariant,
    );
    final (String, String, String) selected = _tierOptions.firstWhere(
      (o) => o.$1 == _frequencyTier,
      orElse: () => _tierOptions[2],
    );
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.campaign_outlined, size: 18),
                const SizedBox(width: 8),
                Text("它主动找你的频率",
                    style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                if (_frequencySaving)
                  const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            // Muse 同款「带档位名的轨道控件」：拖动即选档，档位名在轨道下方。
            Slider(
              value: _tierOptions
                  .indexWhere((o) => o.$1 == selected.$1)
                  .clamp(0, _tierOptions.length - 1)
                  .toDouble(),
              min: 0,
              max: (_tierOptions.length - 1).toDouble(),
              divisions: _tierOptions.length - 1,
              label: selected.$2,
              onChanged: _frequencySaving
                  ? null
                  : (double v) {
                      final (String, String, String) next =
                          _tierOptions[v.round()];
                      if (next.$1 == _frequencyTier) return;
                      unawaited(_setFrequencyTier(next.$1));
                    },
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: _tierOptions
                    .map((o) => Text(
                          o.$2,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: o.$1 == selected.$1
                                ? FontWeight.w600
                                : FontWeight.w400,
                            color: o.$1 == selected.$1
                                ? Theme.of(context).colorScheme.onSurface
                                : Theme.of(context)
                                    .colorScheme
                                    .onSurfaceVariant,
                          ),
                        ))
                    .toList(),
              ),
            ),
            const SizedBox(height: 10),
            Text(selected.$3, style: sub),
            const SizedBox(height: 12),
            Text("这一档只是你希望它多主动的偏好。", style: sub),
          ],
        ),
      ),
    );
  }
}
