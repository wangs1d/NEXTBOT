import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";

import "photo_auto_enhance.dart";
import "photo_preset_store.dart";
import "photo_saver.dart";

/// A quiet viewer for the shots taken in this session.
///
/// The photos are already in the phone's library by the time this opens, so
/// this page only confirms where they went. It also lets the user try another
/// look: the choice is remembered and applied to the next shots, which beats
/// guessing a style from the scene.
class CameraGuidanceShotsPage extends StatefulWidget {
  const CameraGuidanceShotsPage({super.key, required this.shots});

  final List<CameraShot> shots;

  static Future<void> show(
    BuildContext context, {
    required List<CameraShot> shots,
  }) {
    return Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => CameraGuidanceShotsPage(shots: shots),
      ),
    );
  }

  @override
  State<CameraGuidanceShotsPage> createState() =>
      _CameraGuidanceShotsPageState();
}

class _CameraGuidanceShotsPageState extends State<CameraGuidanceShotsPage> {
  final PageController _controller = PageController();
  late final List<PhotoPreset> _presets;
  final Map<int, Uint8List> _rendered = <int, Uint8List>{};
  final Map<int, String> _summaries = <int, String>{};
  final Map<int, Uint8List> _thumbnails = <int, Uint8List>{};
  int _index = 0;
  bool _busy = false;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _presets = widget.shots.map((CameraShot shot) => shot.preset).toList();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  CameraShot get _shot => widget.shots[_index];
  Uint8List get _bytes => _rendered[_index] ?? _shot.bytes;
  String get _summary => _summaries[_index] ?? _shot.summary;

  Future<void> _applyPreset(PhotoPreset preset) async {
    if (_busy || preset == _presets[_index]) return;
    final Uint8List source = _shot.original ?? _shot.bytes;
    setState(() => _busy = true);
    final GradedPhoto? graded = await gradePhotoBytes(source, preset: preset);
    final Uint8List? thumb =
        graded == null ? null : await buildThumbnail(graded.bytes);
    if (!mounted) return;
    setState(() {
      _presets[_index] = preset;
      if (graded != null) {
        _rendered[_index] = graded.bytes;
        _summaries[_index] = graded.summary;
        if (thumb != null) _thumbnails[_index] = thumb;
      }
      _busy = false;
    });
    unawaited(PhotoPresetStore.save(preset));
  }

  Future<void> _saveCopy() async {
    if (_busy) return;
    setState(() => _busy = true);
    final PhotoSaveResult result = await savePhoto(_bytes);
    if (!mounted) return;
    setState(() {
      _busy = false;
      _notice = result.isSaved ? "已另存一张" : (result.message ?? "保存失败");
    });
  }

  @override
  Widget build(BuildContext context) {
    final bool anyInGallery = widget.shots.any(
      (CameraShot shot) => shot.inGallery,
    );
    return Scaffold(
      backgroundColor: const Color(0xFF0C0C0E),
      body: SafeArea(
        child: Column(
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 8, 6),
              child: Row(
                children: <Widget>[
                  Text(
                    "${widget.shots.length} 张 · "
                    "${anyInGallery ? "已存入相册" : "已存入本地"}",
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close, color: Colors.white),
                  ),
                ],
              ),
            ),
            Expanded(
              child: PageView.builder(
                controller: _controller,
                itemCount: widget.shots.length,
                onPageChanged: (int index) => setState(() => _index = index),
                itemBuilder: (BuildContext context, int index) {
                  final Uint8List bytes =
                      _rendered[index] ?? widget.shots[index].bytes;
                  return Padding(
                    padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(16),
                      child: Image.memory(
                        bytes,
                        fit: BoxFit.contain,
                        gaplessPlayback: true,
                      ),
                    ),
                  );
                },
              ),
            ),
            if (_busy)
              const Padding(
                padding: EdgeInsets.only(top: 4),
                child: SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.6,
                    color: Colors.white54,
                  ),
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  for (final PhotoPreset preset in PhotoPreset.values)
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 3),
                      child: GestureDetector(
                        onTap: () => unawaited(_applyPreset(preset)),
                        behavior: HitTestBehavior.opaque,
                        child: AnimatedContainer(
                          duration: const Duration(milliseconds: 140),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 6,
                          ),
                          decoration: BoxDecoration(
                            color: _presets[_index] == preset
                                ? Colors.white
                                : Colors.white10,
                            borderRadius: BorderRadius.circular(16),
                          ),
                          child: Text(
                            preset.label,
                            style: TextStyle(
                              color: _presets[_index] == preset
                                  ? Colors.black
                                  : Colors.white70,
                              fontSize: 12,
                              fontWeight: _presets[_index] == preset
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 2, 20, 0),
              child: Text(
                _notice ?? _summary,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white54, fontSize: 12),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 10),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  for (int i = 0; i < widget.shots.length; i++)
                    Container(
                      width: i == _index ? 16 : 6,
                      height: 6,
                      margin: const EdgeInsets.symmetric(horizontal: 3),
                      decoration: BoxDecoration(
                        color: i == _index ? Colors.white : Colors.white24,
                        borderRadius: BorderRadius.circular(3),
                      ),
                    ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
              child: SizedBox(
                width: double.infinity,
                height: 44,
                child: OutlinedButton(
                  onPressed: _busy ? null : () => unawaited(_saveCopy()),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: Colors.white,
                    side: const BorderSide(color: Colors.white24),
                  ),
                  child: const Text("另存一张到这个风格"),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
