import "package:flutter/material.dart";

import "filter_recommendation.dart";
import "photo_auto_enhance.dart";

/// Three suggested looks, rendered from the live frame.
///
/// It never takes over: if the user ignores it, it sinks away on its own.
class FilterRecommendationBar extends StatelessWidget {
  const FilterRecommendationBar({
    super.key,
    required this.recommendations,
    required this.onSelected,
    this.current,
  });

  final List<FilterRecommendation> recommendations;
  final PhotoPreset? current;
  final ValueChanged<PhotoPreset> onSelected;

  @override
  Widget build(BuildContext context) {
    if (recommendations.isEmpty) return const SizedBox.shrink();
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (final FilterRecommendation recommendation in recommendations)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6),
            child: _FilterDot(
              recommendation: recommendation,
              selected: recommendation.preset == current,
              onTap: () => onSelected(recommendation.preset),
            ),
          ),
      ],
    );
  }
}

class _FilterDot extends StatelessWidget {
  const _FilterDot({
    required this.recommendation,
    required this.selected,
    required this.onTap,
  });

  final FilterRecommendation recommendation;
  final bool selected;
  final VoidCallback onTap;

  static const Map<PhotoPreset, Color> _swatch = <PhotoPreset, Color>{
    PhotoPreset.natural: Color(0xFF8FA3B5),
    PhotoPreset.bright: Color(0xFFDCE6EE),
    PhotoPreset.warm: Color(0xFFE0A46A),
    PhotoPreset.mono: Color(0xFF7C7C82),
    PhotoPreset.auto: Color(0xFF9AA0A8),
  };

  @override
  Widget build(BuildContext context) {
    final Color color = _swatch[recommendation.preset] ?? const Color(0xFF9AA0A8);
    return Semantics(
      button: true,
      selected: selected,
      label: "${recommendation.preset.label}：${recommendation.reason}",
      child: GestureDetector(
        onTap: onTap,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            AnimatedContainer(
              duration: const Duration(milliseconds: 180),
              width: 46,
              height: 46,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: color,
                border: Border.all(
                  color: selected
                      ? const Color(0xFFFFD166)
                      : Colors.white.withValues(alpha: 0.35),
                  width: selected ? 2.5 : 1,
                ),
              ),
            ),
            const SizedBox(height: 4),
            Text(
              recommendation.preset.label,
              style: TextStyle(
                color: selected ? const Color(0xFFFFD166) : Colors.white70,
                fontSize: 11,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
