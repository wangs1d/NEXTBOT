import "package:flutter/material.dart";

import "look_presets.dart";

/// The film drawer: the only place a list of looks exists.
///
/// It never covers the viewfinder — the page shrinks the preview when this is
/// open, exactly like the reference app. Cards are film-frame shaped and show
/// the stock code, not an adjective.
class FilmDrawer extends StatelessWidget {
  const FilmDrawer({
    super.key,
    required this.looks,
    required this.current,
    required this.strength,
    required this.onSelected,
    required this.onStrength,
    required this.onClear,
    required this.onCollapse,
  });

  final List<FilmLook> looks;
  final FilmLook current;
  final double strength;
  final ValueChanged<FilmLook> onSelected;
  final ValueChanged<double> onStrength;
  final VoidCallback onClear;
  final VoidCallback onCollapse;

  static const double height = 112;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: height,
      child: Container(
        color: const Color(0xF20A0A0C),
        padding: const EdgeInsets.fromLTRB(10, 6, 12, 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                  decoration: BoxDecoration(
                    color: Colors.white12,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: const Text(
                    "胶卷",
                    style: TextStyle(color: Colors.white, fontSize: 11),
                  ),
                ),
                const Spacer(),
                GestureDetector(
                  onTap: onCollapse,
                  behavior: HitTestBehavior.opaque,
                  child: const Padding(
                    padding: EdgeInsets.all(4),
                    child: Icon(Icons.keyboard_arrow_down_rounded,
                        color: Colors.white70, size: 20),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Expanded(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  GestureDetector(
                    onTap: onClear,
                    behavior: HitTestBehavior.opaque,
                    child: const SizedBox(
                      width: 40,
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: <Widget>[
                          Icon(Icons.close_rounded,
                              color: Colors.white70, size: 16),
                          SizedBox(height: 2),
                          Text("清除",
                              style: TextStyle(
                                  color: Colors.white60, fontSize: 9)),
                          Text("滤镜",
                              style: TextStyle(
                                  color: Colors.white60, fontSize: 9)),
                        ],
                      ),
                    ),
                  ),
                  Expanded(
                    child: ListView.separated(
                      scrollDirection: Axis.horizontal,
                      itemCount: looks.length,
                      separatorBuilder: (_, __) => const SizedBox(width: 8),
                      itemBuilder: (BuildContext context, int index) {
                        final FilmLook look = looks[index];
                        return _FilmCard(
                          look: look,
                          selected: look.id == current.id,
                          onTap: () => onSelected(look),
                        );
                      },
                    ),
                  ),
                  SizedBox(
                    width: 54,
                    height: 64,
                    child: RotatedBox(
                      quarterTurns: 3,
                      child: SliderTheme(
                        data: SliderTheme.of(context).copyWith(
                          trackHeight: 2,
                          thumbShape: const RoundSliderThumbShape(
                              enabledThumbRadius: 5),
                          overlayShape: SliderComponentShape.noOverlay,
                        ),
                        child: Slider(
                          value: strength.clamp(0.0, 1.0),
                          onChanged: onStrength,
                        ),
                      ),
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

class _FilmCard extends StatelessWidget {
  const _FilmCard({
    required this.look,
    required this.selected,
    required this.onTap,
  });

  final FilmLook look;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: SizedBox(
        width: 58,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 54,
              height: 56,
              decoration: BoxDecoration(
                color: const Color(0xFF1B1B1F),
                borderRadius: BorderRadius.circular(4),
                border: Border.all(
                  color: selected ? Colors.white : Colors.white24,
                  width: selected ? 2 : 1,
                ),
              ),
              child: Stack(
                children: <Widget>[
                  Center(
                    child: Text(
                      look.code,
                      style: TextStyle(
                        color: Colors.white.withValues(alpha: 0.9),
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0.5,
                      ),
                    ),
                  ),
                  Positioned(
                    left: 3,
                    top: 3,
                    bottom: 3,
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: List<Widget>.generate(
                        3,
                        (_) => Container(
                          width: 2,
                          height: 3,
                          color: Colors.white24,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 3),
            Text(
              look.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: selected ? Colors.white : Colors.white60,
                fontSize: 9.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
