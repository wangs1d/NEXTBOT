import "package:flutter/material.dart";

import "coaching_cues.dart";
import "composition_candidates.dart";

/// A line the photographer can say out loud, plus the category tabs.
///
/// It answers the question every helper asks: "what do I tell her to do?"
class CoachingCueCard extends StatefulWidget {
  const CoachingCueCard({
    super.key,
    required this.cues,
    this.selfie = false,
  });

  final List<CoachingCue> cues;
  final bool selfie;

  @override
  State<CoachingCueCard> createState() => _CoachingCueCardState();
}

class _CoachingCueCardState extends State<CoachingCueCard> {
  late CueCategory _category =
      widget.cues.isEmpty ? CueCategory.eyes : widget.cues.first.category;

  @override
  Widget build(BuildContext context) {
    if (widget.cues.isEmpty) return const SizedBox.shrink();
    final List<CueCategory> categories = <CueCategory>[
      for (final CueCategory category in CueCategory.values)
        if (widget.cues.any((CoachingCue cue) => cue.category == category))
          category,
    ];
    if (!categories.contains(_category)) _category = categories.first;
    final List<CoachingCue> inCategory = widget.cues
        .where((CoachingCue cue) => cue.category == _category)
        .toList(growable: false);
    final CoachingCue cue = inCategory.first;

    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      decoration: BoxDecoration(
        color: const Color(0xE6101418),
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            widget.selfie ? "提醒自己" : "对她说",
            style: const TextStyle(color: Colors.white54, fontSize: 11),
          ),
          const SizedBox(height: 6),
          Text(
            cue.forSelfie(widget.selfie),
            style: const TextStyle(
              color: Colors.white,
              fontSize: 15,
              fontWeight: FontWeight.w600,
              height: 1.2,
            ),
          ),
          const SizedBox(height: 10),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final CueCategory category in categories)
                GestureDetector(
                  onTap: () => setState(() => _category = category),
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                        horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: category == _category
                          ? const Color(0xFFFFD166).withValues(alpha: 0.16)
                          : Colors.white.withValues(alpha: 0.06),
                      borderRadius: BorderRadius.circular(99),
                    ),
                    child: Text(
                      category.label,
                      style: TextStyle(
                        color: category == _category
                            ? const Color(0xFFFFD166)
                            : Colors.white70,
                        fontSize: 11,
                      ),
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

/// The after-shot card: what framing was used and why it works.
///
/// It turns every photo into a small lesson, which is the whole point of
/// coaching instead of just correcting.
class CompositionLessonCard extends StatelessWidget {
  const CompositionLessonCard({
    super.key,
    required this.candidate,
    this.score,
    this.onDismiss,
  });

  final CompositionCandidate candidate;
  final int? score;
  final VoidCallback? onDismiss;

  @override
  Widget build(BuildContext context) {
    return Dismissible(
      key: ValueKey<String>("lesson-${candidate.kind.name}"),
      direction: DismissDirection.up,
      onDismissed: (_) => onDismiss?.call(),
      child: Container(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 14),
        decoration: BoxDecoration(
          color: const Color(0xF0101418),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: Colors.white.withValues(alpha: 0.14)),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Text(
                  "这张用了",
                  style: TextStyle(color: Colors.white54, fontSize: 11),
                ),
                const Spacer(),
                if (score != null)
                  Text(
                    "$score 分",
                    style: const TextStyle(
                      color: Color(0xFF56E39F),
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 3),
            Text(
              candidate.title,
              style: const TextStyle(
                color: Colors.white,
                fontSize: 16,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              candidate.why,
              style: const TextStyle(
                color: Color(0xFFC8CCD4),
                fontSize: 12.5,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
