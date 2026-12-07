import "package:flutter/material.dart";

import "composition_candidates.dart";
import "composition_templates.dart";

/// The framings that fit the frame right now, as three live chips, plus the
/// composition template drawn under the subject. It appears on a double tap —
/// nothing ever sits on the viewfinder permanently — and leaves as soon as a
/// choice is made.
class CompositionSheet extends StatelessWidget {
  const CompositionSheet({
    super.key,
    required this.candidates,
    required this.onSelected,
    this.selected,
    this.currentTitle,
    this.templates = const <CompositionTemplate>[],
    this.activeTemplate,
    this.onTemplateSelected,
  });

  final List<CompositionCandidate> candidates;
  final CompositionKind? selected;
  final ValueChanged<CompositionKind> onSelected;

  /// What the camera picked on its own, shown while nobody has chosen.
  /// Seeing it is what makes "the composition" concrete.
  final String? currentTitle;

  /// The template alternatives for the current scene, with the one now drawn.
  final List<CompositionTemplate> templates;
  final CompositionTemplate? activeTemplate;
  final ValueChanged<CompositionTemplate>? onTemplateSelected;

  @override
  Widget build(BuildContext context) {
    if (candidates.isEmpty) return const SizedBox.shrink();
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
          Row(
            children: <Widget>[
              const Text(
                "这一刻用得上的构图",
                style: TextStyle(color: Colors.white54, fontSize: 11),
              ),
              if (currentTitle != null) ...<Widget>[
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    "当前 · $currentTitle",
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.right,
                    style: const TextStyle(
                      color: Color(0xFFFFD166),
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: <Widget>[
              for (final CompositionCandidate candidate in candidates)
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 3),
                    child: _CandidateChip(
                      candidate: candidate,
                      selected: candidate.kind == selected,
                      onTap: () => onSelected(candidate.kind),
                    ),
                  ),
                ),
            ],
          ),
          if (templates.isNotEmpty && onTemplateSelected != null) ...<Widget>[
            const SizedBox(height: 10),
            Row(
              children: <Widget>[
                const Text(
                  "构图模板",
                  style: TextStyle(color: Colors.white54, fontSize: 11),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Row(
                    children: <Widget>[
                      for (final CompositionTemplate template in templates)
                        Expanded(
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 2),
                            child: _TemplateChip(
                              label: template.shortLabel,
                              selected: template == activeTemplate,
                              onTap: () => onTemplateSelected!(template),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _CandidateChip extends StatelessWidget {
  const _CandidateChip({
    required this.candidate,
    required this.selected,
    required this.onTap,
  });

  final CompositionCandidate candidate;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final Color accent =
        selected ? const Color(0xFFFFD166) : Colors.white.withValues(alpha: 0.7);
    return Semantics(
      button: true,
      selected: selected,
      label: candidate.title,
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: selected ? 0.10 : 0.05),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected
                  ? const Color(0xFFFFD166)
                  : Colors.white.withValues(alpha: 0.08),
              width: selected ? 1.5 : 1,
            ),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              SizedBox(
                width: 40,
                height: 40,
                child: CustomPaint(
                  painter: _CandidateThumbPainter(
                    rect: candidate.rect,
                    accent: accent,
                  ),
                ),
              ),
              const SizedBox(height: 5),
              Text(
                candidate.title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: selected ? const Color(0xFFFFD166) : Colors.white70,
                  fontSize: 11,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// One-word template toggle. Selected means that overlay is on the
/// viewfinder right now.
class _TemplateChip extends StatelessWidget {
  const _TemplateChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      selected: selected,
      label: label,
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: Container(
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: selected ? 0.10 : 0.05),
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected
                  ? const Color(0xFFFFD166)
                  : Colors.white.withValues(alpha: 0.08),
              width: selected ? 1.4 : 1,
            ),
          ),
          child: Text(
            label,
            maxLines: 1,
            style: TextStyle(
              color: selected ? const Color(0xFFFFD166) : Colors.white70,
              fontSize: 11,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            ),
          ),
        ),
      ),
    );
  }
}

/// A miniature of the frame with the target box drawn where this framing
/// wants the subject. It reads at a glance, with no words.
class _CandidateThumbPainter extends CustomPainter {
  const _CandidateThumbPainter({required this.rect, required this.accent});

  final Rect rect;
  final Color accent;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint frame = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1
      ..color = Colors.white.withValues(alpha: 0.25);
    canvas.drawRRect(
      RRect.fromRectAndRadius(Offset.zero & size, const Radius.circular(5)),
      frame,
    );
    final Rect target = Rect.fromLTWH(
      rect.left * size.width,
      rect.top * size.height,
      rect.width * size.width,
      rect.height * size.height,
    );
    canvas.drawRRect(
      RRect.fromRectAndRadius(target, const Radius.circular(3)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.4
        ..color = accent,
    );
    canvas.drawCircle(
      target.center,
      2.2,
      Paint()..color = accent,
    );
  }

  @override
  bool shouldRepaint(covariant _CandidateThumbPainter oldDelegate) =>
      oldDelegate.rect != rect || oldDelegate.accent != accent;
}
