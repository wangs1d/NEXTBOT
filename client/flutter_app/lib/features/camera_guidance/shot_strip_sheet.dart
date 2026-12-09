import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";

import "film_lut.dart";
import "look_presets.dart";
import "photo_auto_enhance.dart";
import "photo_saver.dart";

/// The film strip: what this session shot, opened from the corner thumbnail.
///
/// A half sheet, not a page. The viewfinder stays visible behind it and the
/// user can go straight back to shooting — a full-screen viewer after every
/// review is what made the old flow feel like leaving the camera.
class ShotStripSheet extends StatelessWidget {
  const ShotStripSheet({
    super.key,
    required this.shots,
    required this.onOpen,
    required this.onOpenAlbum,
    required this.onCollapse,
  });

  final List<CameraShot> shots;
  final ValueChanged<int> onOpen;
  final VoidCallback onOpenAlbum;
  final VoidCallback onCollapse;

  static const double height = 208;

  @override
  Widget build(BuildContext context) {
    return Container(
      height: height,
      decoration: const BoxDecoration(
        color: Color(0xF20A0A0C),
        borderRadius: BorderRadius.vertical(top: Radius.circular(16)),
      ),
      child: SafeArea(
        top: false,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 8, 8, 6),
              child: Row(
                children: <Widget>[
                  Text(
                    "本次 ${shots.length} 张",
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    "点开可换风格",
                    style: TextStyle(
                      color: Colors.white.withValues(alpha: 0.45),
                      fontSize: 10.5,
                    ),
                  ),
                  const Spacer(),
                  GestureDetector(
                    onTap: onOpenAlbum,
                    behavior: HitTestBehavior.opaque,
                    child: const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      child: Text(
                        "打开相册",
                        style: TextStyle(color: Colors.white70, fontSize: 11.5),
                      ),
                    ),
                  ),
                  GestureDetector(
                    onTap: onCollapse,
                    behavior: HitTestBehavior.opaque,
                    child: const Padding(
                      padding: EdgeInsets.all(4),
                      child: Icon(Icons.keyboard_arrow_down_rounded,
                          color: Colors.white70, size: 22),
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
                itemCount: shots.length,
                separatorBuilder: (_, __) => const SizedBox(width: 8),
                itemBuilder: (BuildContext context, int index) {
                  final CameraShot shot = shots[index];
                  return GestureDetector(
                    onTap: () => onOpen(index),
                    behavior: HitTestBehavior.opaque,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Container(
                          width: 96,
                          height: 120,
                          clipBehavior: Clip.antiAlias,
                          decoration: BoxDecoration(
                            color: const Color(0xFF1B1B1F),
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(
                                color: Colors.white.withValues(alpha: 0.18)),
                          ),
                          child: Image.memory(
                            shot.thumbnail ?? shot.bytes,
                            fit: BoxFit.cover,
                            cacheWidth: 220,
                            gaplessPlayback: true,
                          ),
                        ),
                        const SizedBox(height: 5),
                        SizedBox(
                          width: 96,
                          child: Text(
                            shot.presetCode,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: Colors.white.withValues(alpha: 0.55),
                              fontSize: 10,
                            ),
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// One shot, full size, with the stocks underneath.
///
/// Changing the stock here **replaces** the photo in the library instead of
/// saving a near-duplicate next to it: the user asked for one photo, not two.
class ShotLookSheet extends StatefulWidget {
  const ShotLookSheet({
    super.key,
    required this.shot,
    required this.saver,
  });

  final CameraShot shot;
  final PhotoSaver saver;

  @override
  State<ShotLookSheet> createState() => _ShotLookSheetState();
}

class _ShotLookSheetState extends State<ShotLookSheet> {
  late Uint8List _bytes = widget.shot.bytes;
  late FilmLook _look = FilmLooks.byId(widget.shot.presetId);
  String? _notice;
  bool _busy = false;
  bool _replaced = false;

  Future<void> _applyLook(FilmLook look) async {
    if (_busy || look.id == _look.id) return;
    final Uint8List? source = widget.shot.original;
    if (source == null) {
      setState(() => _notice = "这张没有保留原图，无法换风格");
      return;
    }
    setState(() {
      _busy = true;
      _notice = null;
    });
    final PhotoAnalysis neutral = const PhotoAnalysis(
      brightness: 0.5,
      contrast: 0.2,
      saturation: 0.3,
      warmth: 0,
      clippedHighlights: 0,
    );
    final GradedPhoto? graded = await gradePhotoWithLook(
      source,
      adjustments: look.adjustmentsFor(neutral),
      pivot: 0.5,
      film: FilmRenderSettings.fromLook(look),
    );
    if (graded == null) {
      if (mounted) {
        setState(() {
          _busy = false;
          _notice = "这张图无法重新处理";
        });
      }
      return;
    }
    // Both writes are on the critical path of "the library should show one
    // photo", so they are awaited before the preview flips.
    await widget.saver.replace(
      graded.bytes,
      assetId: widget.shot.assetId,
      path: widget.shot.path,
    );
    if (!mounted) return;
    setState(() {
      _bytes = graded.bytes;
      _look = look;
      _busy = false;
      _replaced = true;
      _notice = "已替换为 ${look.name}";
    });
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: const BoxDecoration(
        color: Color(0xFF0C0C0E),
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 8, 4),
              child: Row(
                children: <Widget>[
                  Text(
                    _look.name,
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (_notice != null)
                    Expanded(
                      child: Text(
                        _notice!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: Colors.white.withValues(alpha: 0.5),
                          fontSize: 11,
                        ),
                      ),
                    ),
                  const Spacer(),
                  IconButton(
                    onPressed: () => Navigator.of(context).pop(_replaced),
                    icon: const Icon(Icons.keyboard_arrow_down_rounded,
                        color: Colors.white70),
                  ),
                ],
              ),
            ),
            ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.sizeOf(context).height * 0.52,
              ),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(12),
                child: Image.memory(_bytes, fit: BoxFit.contain,
                    gaplessPlayback: true),
              ),
            ),
            if (_busy)
              const Padding(
                padding: EdgeInsets.only(top: 6),
                child: SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(
                      strokeWidth: 1.6, color: Colors.white54),
                ),
              ),
            const SizedBox(height: 8),
            SizedBox(
              height: 62,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.symmetric(horizontal: 14),
                itemCount: FilmLooks.all.length,
                separatorBuilder: (_, __) => const SizedBox(width: 8),
                itemBuilder: (BuildContext context, int index) {
                  final FilmLook look = FilmLooks.all[index];
                  final bool selected = look.id == _look.id;
                  return GestureDetector(
                    onTap: () => unawaited(_applyLook(look)),
                    behavior: HitTestBehavior.opaque,
                    child: AnimatedContainer(
                      duration: const Duration(milliseconds: 140),
                      padding: const EdgeInsets.symmetric(
                          horizontal: 14, vertical: 8),
                      decoration: BoxDecoration(
                        color: selected
                            ? Colors.white
                            : Colors.white.withValues(alpha: 0.07),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(
                            color: selected
                                ? Colors.white
                                : Colors.white.withValues(alpha: 0.14)),
                      ),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: <Widget>[
                          Text(
                            look.code,
                            style: TextStyle(
                              color: selected ? Colors.black : Colors.white,
                              fontSize: 13,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            look.name,
                            style: TextStyle(
                              color: selected ? Colors.black54 : Colors.white54,
                              fontSize: 9,
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
            const SizedBox(height: 10),
          ],
        ),
      ),
    );
  }
}
