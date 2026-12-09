import "dart:async";
import "dart:math" as math;

import "package:flutter/material.dart";
import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;

import "../camera_guidance/photo_saver.dart";

/// One aesthetic re-crop of a finished photo.
///
/// [rect] is normalized inside the source image (0..1, origin top-left) so it
/// survives any preview size without recomputing.
class CropCandidate {
  const CropCandidate({
    required this.id,
    required this.label,
    required this.aspect,
    required this.rect,
    required this.score,
    required this.reason,
  });

  final String id;
  final String label;

  /// width / height of the output crop.
  final double aspect;
  final Rect rect;

  /// 0..1; higher means the subject is complete and sits on a pleasant line.
  final double score;
  final String reason;
}

/// Turns a subject box into three honest crops. No generative expansion and no
/// invented pixels: every crop is a window of the original frame.
abstract final class RecropPlanner {
  static List<CropCandidate> plan({
    required int width,
    required int height,
    Rect? subject,
  }) {
    final Rect box = _subjectPixels(subject, width, height);
    final List<CropCandidate> candidates = <CropCandidate>[
      _candidate(
        id: "close",
        label: "居中特写",
        aspect: 4 / 5,
        cropHeight: box.height / 0.72,
        centerX: box.center.dx,
        centerY: box.center.dy,
        width: width,
        height: height,
        subject: box,
      ),
      _candidate(
        id: "thirds",
        label: "三分留白",
        aspect: 3 / 4,
        cropHeight: box.height / 0.60,
        centerX: box.center.dx + 0.12 * (box.height / 0.60) * (3 / 4),
        centerY: box.center.dy + 0.04 * (box.height / 0.60),
        width: width,
        height: height,
        subject: box,
      ),
      _candidate(
        id: "environment",
        label: "环境人像",
        aspect: 16 / 9,
        cropHeight: box.height / 0.46,
        centerX: box.center.dx,
        centerY: box.center.dy,
        width: width,
        height: height,
        subject: box,
      ),
    ];
    return candidates;
  }

  static Rect _subjectPixels(Rect? subject, int width, int height) {
    final Rect normalized = subject ??
        const Rect.fromLTWH(0.32, 0.25, 0.36, 0.50);
    return Rect.fromLTRB(
      normalized.left.clamp(0.0, 1.0) * width,
      normalized.top.clamp(0.0, 1.0) * height,
      normalized.right.clamp(0.0, 1.0) * width,
      normalized.bottom.clamp(0.0, 1.0) * height,
    );
  }

  static CropCandidate _candidate({
    required String id,
    required String label,
    required double aspect,
    required double cropHeight,
    required double centerX,
    required double centerY,
    required int width,
    required int height,
    required Rect subject,
  }) {
    double cropW = cropHeight * aspect;
    double cropH = cropHeight;
    if (cropW > width) {
      cropW = width.toDouble();
      cropH = cropW / aspect;
    }
    if (cropH > height) {
      cropH = height.toDouble();
      cropW = cropH * aspect;
    }
    final double left = (centerX - cropW / 2)
        .clamp(0.0, math.max(0.0, width - cropW))
        .toDouble();
    final double top = (centerY - cropH / 2)
        .clamp(0.0, math.max(0.0, height - cropH))
        .toDouble();
    final Rect pixelRect = Rect.fromLTWH(left, top, cropW, cropH);
    final Rect normalized = Rect.fromLTWH(
      pixelRect.left / width,
      pixelRect.top / height,
      pixelRect.width / width,
      pixelRect.height / height,
    );
    final double completeness = _completeness(pixelRect, subject);
    final double thirds = _thirds(pixelRect, subject);
    final double edge = 1 - completeness;
    final double score =
        (0.5 * completeness + 0.3 * thirds - 0.2 * edge).clamp(0.0, 1.0);
    return CropCandidate(
      id: id,
      label: label,
      aspect: aspect,
      rect: normalized,
      score: score,
      reason: _reason(id, score),
    );
  }

  static double _completeness(Rect crop, Rect subject) {
    final double area = subject.width * subject.height;
    if (area <= 0) return 0;
    final Rect overlap = crop.intersect(subject);
    if (overlap.isEmpty) return 0;
    return ((overlap.width * overlap.height) / area).clamp(0.0, 1.0);
  }

  static double _thirds(Rect crop, Rect subject) {
    if (crop.width <= 0 || crop.height <= 0) return 0;
    final double x = (subject.center.dx - crop.left) / crop.width;
    final double y = (subject.center.dy - crop.top) / crop.height;
    final double dx = math.min((x - 1 / 3).abs(), (x - 2 / 3).abs());
    final double dy = math.min((y - 1 / 3).abs(), (y - 2 / 3).abs());
    return (1 - math.sqrt(dx * dx + dy * dy) / 0.5).clamp(0.0, 1.0);
  }

  static String _reason(String id, double score) {
    final String base = switch (id) {
      "close" => "主体占七成高，细节最抓人",
      "thirds" => "主体落在三分线，朝向一侧留白",
      _ => "保留更多环境，讲清楚人在哪里",
    };
    return score >= 0.75 ? "$base，推荐" : base;
  }

  /// Renders one candidate. Returns null when the bytes cannot be decoded.
  static Uint8List? render(
    Uint8List bytes,
    CropCandidate candidate, {
    int maxSide = 0,
  }) {
    final img.Image? source = img.decodeImage(bytes);
    if (source == null) return null;
    return renderImage(source, candidate, maxSide: maxSide);
  }

  static Uint8List? renderImage(
    img.Image source,
    CropCandidate candidate, {
    int maxSide = 0,
  }) {
    final int width = source.width;
    final int height = source.height;
    int x = (candidate.rect.left * width).round();
    int y = (candidate.rect.top * height).round();
    int w = (candidate.rect.width * width).round();
    int h = (candidate.rect.height * height).round();
    x = x.clamp(0, math.max(0, width - 1));
    y = y.clamp(0, math.max(0, height - 1));
    w = w.clamp(1, width - x);
    h = h.clamp(1, height - y);
    final img.Image cropped =
        img.copyCrop(source, x: x, y: y, width: w, height: h);
    final img.Image output = maxSide > 0 && math.max(w, h) > maxSide
        ? img.copyResize(
            cropped,
            width: w >= h ? maxSide : 0,
            height: h > w ? maxSide : 0,
            interpolation: img.Interpolation.average,
          )
        : cropped;
    return Uint8List.fromList(img.encodeJpg(output, quality: 92));
  }
}

class _CropPreview {
  const _CropPreview({required this.candidate, required this.thumb});

  final CropCandidate candidate;
  final Uint8List thumb;
}

class _CropPlan {
  const _CropPlan(this.previews);

  final List<_CropPreview> previews;
}

class _CropRequest {
  const _CropRequest(this.bytes, this.subject);

  final Uint8List bytes;
  final Rect? subject;
}

_CropPlan? _planTask(_CropRequest request) {
  final img.Image? source = img.decodeImage(request.bytes);
  if (source == null) return null;
  final List<CropCandidate> candidates = RecropPlanner.plan(
    width: source.width,
    height: source.height,
    subject: request.subject,
  );
  return _CropPlan(<_CropPreview>[
    for (final CropCandidate candidate in candidates)
      _CropPreview(
        candidate: candidate,
        thumb: RecropPlanner.renderImage(source, candidate, maxSide: 480) ??
            Uint8List(0),
      ),
  ]);
}

/// Three thumbnails, one tap to compare, one button to save a copy.
///
/// The original file is never opened for writing: the result is a new photo.
class RecropSheet extends StatefulWidget {
  const RecropSheet({super.key, required this.bytes, this.subject});

  final Uint8List bytes;
  final Rect? subject;

  static Future<bool> show(
    BuildContext context, {
    required Uint8List bytes,
    Rect? subject,
  }) async {
    return await showModalBottomSheet<bool>(
          context: context,
          isScrollControlled: true,
          backgroundColor: Colors.transparent,
          barrierColor: Colors.black.withValues(alpha: 0.55),
          builder: (_) => RecropSheet(bytes: bytes, subject: subject),
        ) ??
        false;
  }

  @override
  State<RecropSheet> createState() => _RecropSheetState();
}

class _RecropSheetState extends State<RecropSheet> {
  late final Future<_CropPlan?> _plan =
      compute(_planTask, _CropRequest(widget.bytes, widget.subject));
  int _selected = 0;
  bool _saving = false;

  Future<void> _save(_CropPreview preview) async {
    if (_saving) return;
    setState(() => _saving = true);
    final Uint8List? bytes =
        await compute(_renderTask, _RenderRequest(widget.bytes, preview.candidate));
    if (bytes == null) {
      if (mounted) {
        setState(() => _saving = false);
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text("这张图无法重新裁剪")),
        );
      }
      return;
    }
    final PhotoSaveResult result = await PhotoSaver().save(bytes);
    if (!mounted) return;
    setState(() => _saving = false);
    if (!result.isSaved) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(result.message ?? "保存失败，请稍后重试")),
      );
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text("已另存副本，原图未修改")),
    );
    Navigator.of(context).pop(true);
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
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
          child: FutureBuilder<_CropPlan?>(
            future: _plan,
            builder: (BuildContext context,
                AsyncSnapshot<_CropPlan?> snapshot) {
              if (snapshot.connectionState != ConnectionState.done) {
                return const SizedBox(
                  height: 220,
                  child: Center(child: CircularProgressIndicator()),
                );
              }
              final _CropPlan? plan = snapshot.data;
              if (plan == null || plan.previews.isEmpty) {
                return const SizedBox(
                  height: 120,
                  child: Center(
                    child: Text(
                      "这张图无法裁剪",
                      style: TextStyle(color: Colors.white70),
                    ),
                  ),
                );
              }
              final _CropPreview current =
                  plan.previews[_selected.clamp(0, plan.previews.length - 1)];
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  const Text(
                    "重新构图",
                    style: TextStyle(
                      color: Colors.white,
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 10),
                  SizedBox(
                    height: 150,
                    child: Row(
                      children: <Widget>[
                        for (int i = 0; i < plan.previews.length; i += 1)
                          Expanded(
                            child: GestureDetector(
                              onTap: () => setState(() => _selected = i),
                              child: Container(
                                margin: const EdgeInsets.only(right: 8),
                                decoration: BoxDecoration(
                                  borderRadius: BorderRadius.circular(8),
                                  border: Border.all(
                                    color: i == _selected
                                        ? const Color(0xFF56E39F)
                                        : Colors.white24,
                                    width: i == _selected ? 2 : 1,
                                  ),
                                ),
                                clipBehavior: Clip.antiAlias,
                                child: Column(
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: <Widget>[
                                    Expanded(
                                      child: Image.memory(
                                        plan.previews[i].thumb,
                                        fit: BoxFit.cover,
                                        gaplessPlayback: true,
                                      ),
                                    ),
                                    Padding(
                                      padding: const EdgeInsets.all(4),
                                      child: Text(
                                        "${plan.previews[i].candidate.label} "
                                        "${(plan.previews[i].candidate.score * 100).round()}",
                                        style: const TextStyle(
                                          color: Colors.white70,
                                          fontSize: 10,
                                        ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 10),
                  Text(
                    current.candidate.reason,
                    style: const TextStyle(color: Colors.white60, fontSize: 12),
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () => Navigator.of(context).pop(false),
                          child: const Text("取消"),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: FilledButton(
                          onPressed:
                              _saving ? null : () => unawaited(_save(current)),
                          child: Text(_saving ? "保存中…" : "另存副本"),
                        ),
                      ),
                    ],
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class _RenderRequest {
  const _RenderRequest(this.bytes, this.candidate);

  final Uint8List bytes;
  final CropCandidate candidate;
}

Uint8List? _renderTask(_RenderRequest request) =>
    RecropPlanner.render(request.bytes, request.candidate);
