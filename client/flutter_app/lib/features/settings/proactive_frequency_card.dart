import "dart:async";

import "package:flutter/material.dart";

import "../../core/config/api_config.dart";
import "../../core/services/user_preferences_api.dart";
import "proactivity_tier_store.dart";

/// 主动消息频率档卡片（§3.10）。
///
/// 桌面设置页与手机「我的」页共用同一份读写面：真值在服务端 prefs，
/// 频控与触点计划都读它，这里只是 UI。五档标定值与服务端 frequency-policy.ts
/// 保持一致：安静 2 / 克制 5 / 标准 10 / 主动 18 / 黏人不设上限。
class ProactiveFrequencyCard extends StatefulWidget {
  const ProactiveFrequencyCard({super.key});

  @override
  State<ProactiveFrequencyCard> createState() => _ProactiveFrequencyCardState();
}

class _ProactiveFrequencyCardState extends State<ProactiveFrequencyCard> {
  /// null = 本次进程还没读到过档位：此时不画滑块，避免先按默认档渲染再回填。
  String? _frequencyTier = ProactivityTierStore.instance.tier.value;
  bool _frequencySaving = false;
  bool _tierLoadFailed = false;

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
    try {
      final Map<String, dynamic> prefs = await UserPreferencesApi(
        baseUrl: ApiConfig.httpBase,
      ).getPreferences(ApiConfig.effectiveActorId);
      ProactivityTierStore.instance.applyPreferences(prefs);
      final Object? proactivity = prefs["proactivity"];
      final String tier = proactivity is Map
          ? proactivity["frequencyTier"]?.toString() ?? "normal"
          : "normal";
      if (!mounted) return;
      setState(() {
        _frequencyTier = tier;
        _tierLoadFailed = false;
      });
    } catch (_) {
      // 已有缓存值时静默（继续用缓存档位）；从未读到过则显式报错并给重试。
      if (mounted && _frequencyTier == null) {
        setState(() => _tierLoadFailed = true);
      }
    }
  }

  Future<void> _setFrequencyTier(String tier) async {
    setState(() {
      _frequencyTier = tier;
      _frequencySaving = true;
    });
    try {
      await UserPreferencesApi(baseUrl: ApiConfig.httpBase).updatePreferences(
        ApiConfig.effectiveActorId,
        frequencyTier: tier,
      );
      ProactivityTierStore.instance.set(tier);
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
    final String? tier = _frequencyTier;
    final (String, String, String)? selected = tier == null
        ? null
        : _tierOptions.firstWhere(
            (o) => o.$1 == tier,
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
            if (selected == null)
              _buildTierPlaceholder()
            else ...<Widget>[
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
          ],
        ),
      ),
    );
  }

  /// 档位未读到时的占位：不画滑块。滑块首次构建就直接落在正确档位，
  /// 不会出现「先从标准滑向已保存档位」的位移动画。
  Widget _buildTierPlaceholder() {
    if (_tierLoadFailed) {
      return SizedBox(
        height: 104,
        child: Center(
          child: TextButton.icon(
            onPressed: () {
              setState(() => _tierLoadFailed = false);
              unawaited(_loadFrequencyTier());
            },
            icon: const Icon(Icons.refresh, size: 18),
            label: const Text("档位读取失败，点击重试"),
          ),
        ),
      );
    }
    return const SizedBox(
      height: 104,
      child: Center(
        child: SizedBox(
          width: 18,
          height: 18,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
      ),
    );
  }
}
