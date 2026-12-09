import "dart:async";
import "dart:convert" show jsonDecode, jsonEncode;
import "dart:io";
import "dart:math" as math;

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";
import "package:image/image.dart" as img;
import "package:path_provider/path_provider.dart";

import "../camera_guidance/photo_auto_enhance.dart";

/// The seven sliders a photo editor actually needs. Exposure/contrast/
/// saturation map onto the existing colour pipeline; highlights, shadows and
/// tint are luma-aware and applied afterwards.
enum GradeAxis { exposure, contrast, highlights, shadows, temperature, tint, saturation }

extension GradeAxisLabel on GradeAxis {
  String get label => switch (this) {
        GradeAxis.exposure => "曝光",
        GradeAxis.contrast => "对比",
        GradeAxis.highlights => "高光",
        GradeAxis.shadows => "阴影",
        GradeAxis.temperature => "色温",
        GradeAxis.tint => "色调",
        GradeAxis.saturation => "饱和",
      };
}

/// Parameter-only grade. The original pixels are never rewritten; the values
/// live in a sidecar next to the app's own metadata.
class SevenAxisGrade {
  SevenAxisGrade({Map<GradeAxis, double> values = const <GradeAxis, double>{}})
      : _values = Map<GradeAxis, double>.unmodifiable(<GradeAxis, double>{
          for (final GradeAxis axis in GradeAxis.values)
            axis: (values[axis] ?? 0).clamp(-1.0, 1.0),
        });

  final Map<GradeAxis, double> _values;

  Map<GradeAxis, double> get values => _values;

  double valueFor(GradeAxis axis) => _values[axis] ?? 0;

  bool get isIdentity =>
      GradeAxis.values.every((GradeAxis axis) => valueFor(axis).abs() < 0.01);

  SevenAxisGrade withValue(GradeAxis axis, double value) {
    return SevenAxisGrade(values: <GradeAxis, double>{
      ..._values,
      axis: value.clamp(-1.0, 1.0),
    });
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        for (final GradeAxis axis in GradeAxis.values)
          axis.name: double.parse(valueFor(axis).toStringAsFixed(4)),
      };

  factory SevenAxisGrade.fromJson(Map<String, dynamic> json) {
    return SevenAxisGrade(values: <GradeAxis, double>{
      for (final GradeAxis axis in GradeAxis.values)
        axis: (json[axis.name] as num?)?.toDouble() ?? 0,
    });
  }

  PhotoAdjustments toAdjustments() {
    return PhotoAdjustments(
      exposure: math.pow(2, valueFor(GradeAxis.exposure) * 0.7).toDouble(),
      contrast: 1 + valueFor(GradeAxis.contrast) * 0.35,
      saturation: (1 + valueFor(GradeAxis.saturation) * 0.6).clamp(0.0, 2.0),
      warmth: valueFor(GradeAxis.temperature) * 0.08,
    );
  }

  /// Applies the grade in place. [pivot] is the frame's mean luma so contrast
  /// does not drag a dark photo further down.
  img.Image apply(img.Image source, {double pivot = 0.5}) {
    if (isIdentity) return source;
    PhotoAutoEnhance.apply(source, toAdjustments(), pivot: pivot);
    final double highlights = valueFor(GradeAxis.highlights);
    final double shadows = valueFor(GradeAxis.shadows);
    final double tint = valueFor(GradeAxis.tint);
    if (highlights.abs() < 0.001 &&
        shadows.abs() < 0.001 &&
        tint.abs() < 0.001) {
      return source;
    }
    for (final img.Pixel pixel in source) {
      final double luma =
          (0.299 * pixel.r + 0.587 * pixel.g + 0.114 * pixel.b) / 255.0;
      final double highMask = ((luma - 0.55) / 0.45).clamp(0.0, 1.0);
      final double shadowMask = ((0.45 - luma) / 0.45).clamp(0.0, 1.0);
      // Positive highlights = recover (darken), positive shadows = lift.
      final double delta = -highlights * highMask * 45 + shadows * shadowMask * 40;
      double r = pixel.r + delta;
      double g = pixel.g + delta;
      double b = pixel.b + delta;
      if (tint.abs() >= 0.001) {
        r += tint * 12;
        g -= tint * 8;
        b += tint * 12;
      }
      pixel
        ..r = r.round().clamp(0, 255)
        ..g = g.round().clamp(0, 255)
        ..b = b.round().clamp(0, 255);
    }
    return source;
  }
}

/// Stores the parameters outside the photo file. Deleting the sidecar is the
/// documented "restore original" action.
class GradeSidecarStore {
  GradeSidecarStore({Future<Directory> Function()? directory})
      : _directory = directory ?? _defaultDirectory;

  final Future<Directory> Function() _directory;

  static Future<Directory> _defaultDirectory() async {
    final Directory root = await getApplicationSupportDirectory();
    return Directory("${root.path}${Platform.pathSeparator}photo_grades");
  }

  static String safeKey(String key) =>
      key.replaceAll(RegExp(r"[^A-Za-z0-9_-]"), "_");

  Future<File> fileFor(String key) async {
    final Directory dir = await _directory();
    if (!await dir.exists()) await dir.create(recursive: true);
    return File(
      "${dir.path}${Platform.pathSeparator}${safeKey(key)}.grade.json",
    );
  }

  Future<void> save(String key, SevenAxisGrade grade) async {
    final File file = await fileFor(key);
    await file.writeAsString(jsonEncode(grade.toJson()), flush: true);
  }

  Future<SevenAxisGrade?> load(String key) async {
    try {
      final File file = await fileFor(key);
      if (!await file.exists()) return null;
      final dynamic decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map<String, dynamic>) return null;
      return SevenAxisGrade.fromJson(decoded);
    } catch (_) {
      return null;
    }
  }

  Future<void> delete(String key) async {
    try {
      final File file = await fileFor(key);
      if (await file.exists()) await file.delete();
    } catch (_) {
      // A missing sidecar already means "original".
    }
  }
}

class _GradeRenderRequest {
  const _GradeRenderRequest(this.bytes, this.grade);

  final Uint8List bytes;
  final SevenAxisGrade grade;
}

Uint8List? _gradeRenderTask(_GradeRenderRequest request) {
  final img.Image? decoded = img.decodeImage(request.bytes);
  if (decoded == null) return null;
  final img.Image scaled = img.copyResize(
    decoded,
    width: decoded.width >= decoded.height ? 1024 : 0,
    height: decoded.height > decoded.width ? 1024 : 0,
    interpolation: img.Interpolation.average,
  );
  final PhotoAnalysis analysis = PhotoAutoEnhance.analyze(scaled);
  request.grade.apply(scaled, pivot: analysis.brightness);
  return Uint8List.fromList(img.encodeJpg(scaled, quality: 90));
}

/// Seven-axis grading with a live, downsampled preview. The original file is
/// only read, never written.
class GradingSheet extends StatefulWidget {
  const GradingSheet({
    super.key,
    required this.bytes,
    required this.photoKey,
    this.store,
  });

  final Uint8List bytes;
  final String photoKey;
  final GradeSidecarStore? store;

  static Future<bool> show(
    BuildContext context, {
    required Uint8List bytes,
    required String photoKey,
    GradeSidecarStore? store,
  }) async {
    return await showModalBottomSheet<bool>(
          context: context,
          isScrollControlled: true,
          backgroundColor: Colors.transparent,
          barrierColor: Colors.black.withValues(alpha: 0.55),
          builder: (_) => GradingSheet(
            bytes: bytes,
            photoKey: photoKey,
            store: store,
          ),
        ) ??
        false;
  }

  @override
  State<GradingSheet> createState() => _GradingSheetState();
}

class _GradingSheetState extends State<GradingSheet> {
  late final GradeSidecarStore _store = widget.store ?? GradeSidecarStore();
  SevenAxisGrade _grade = SevenAxisGrade();
  Uint8List? _preview;
  bool _loading = true;
  bool _saving = false;
  Timer? _debounce;
  int _renderToken = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final SevenAxisGrade? stored = await _store.load(widget.photoKey);
    if (!mounted) return;
    setState(() {
      _grade = stored ?? SevenAxisGrade();
    });
    await _render();
  }

  Future<void> _render() async {
    final int token = ++_renderToken;
    final Uint8List? bytes =
        await compute(_gradeRenderTask, _GradeRenderRequest(widget.bytes, _grade));
    if (!mounted || token != _renderToken) return;
    setState(() {
      _preview = bytes ?? widget.bytes;
      _loading = false;
    });
  }

  void _onAxisChanged(GradeAxis axis, double value) {
    setState(() => _grade = _grade.withValue(axis, value));
    _debounce?.cancel();
    // 120ms is the documented preview budget; the debounce keeps a drag from
    // queueing one full render per pointer event.
    _debounce = Timer(const Duration(milliseconds: 120), () {
      unawaited(_render());
    });
  }

  Future<void> _finish() async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      if (_grade.isIdentity) {
        await _store.delete(widget.photoKey);
      } else {
        await _store.save(widget.photoKey, _grade);
      }
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (_) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text("调色参数保存失败")),
      );
    }
  }

  Future<void> _restore() async {
    _debounce?.cancel();
    setState(() {
      _grade = SevenAxisGrade();
      _loading = true;
    });
    await _store.delete(widget.photoKey);
    await _render();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return DraggableScrollableSheet(
      initialChildSize: 0.86,
      minChildSize: 0.5,
      maxChildSize: 0.96,
      builder: (BuildContext context, ScrollController controller) {
        return Container(
          decoration: const BoxDecoration(
            color: Color(0xFF0C0C0E),
            borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
          ),
          child: SafeArea(
            top: false,
            child: ListView(
              controller: controller,
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
              children: <Widget>[
                Row(
                  children: <Widget>[
                    const Expanded(
                      child: Text(
                        "七轴调色",
                        style: TextStyle(
                          color: Colors.white,
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    TextButton(
                      onPressed: _restore,
                      child: const Text("还原"),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                SizedBox(
                  height: 260,
                  child: Container(
                    decoration: BoxDecoration(
                      color: Colors.black,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: _loading || _preview == null
                        ? const Center(child: CircularProgressIndicator())
                        : Image.memory(
                            _preview!,
                            fit: BoxFit.contain,
                            gaplessPlayback: true,
                          ),
                  ),
                ),
                const SizedBox(height: 8),
                const Text(
                  "参数保存在应用内，原图不会被修改",
                  style: TextStyle(color: Colors.white54, fontSize: 11),
                ),
                const SizedBox(height: 4),
                for (final GradeAxis axis in GradeAxis.values)
                  _AxisSlider(
                    axis: axis,
                    value: _grade.valueFor(axis),
                    onChanged: (double value) => _onAxisChanged(axis, value),
                  ),
                const SizedBox(height: 8),
                FilledButton(
                  onPressed: _saving ? null : () => unawaited(_finish()),
                  child: Text(_saving ? "保存中…" : "完成"),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

class _AxisSlider extends StatelessWidget {
  const _AxisSlider({
    required this.axis,
    required this.value,
    required this.onChanged,
  });

  final GradeAxis axis;
  final double value;
  final ValueChanged<double> onChanged;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: <Widget>[
        SizedBox(
          width: 36,
          child: Text(
            axis.label,
            style: const TextStyle(color: Colors.white70, fontSize: 12),
          ),
        ),
        Expanded(
          child: Slider(
            value: value.clamp(-1.0, 1.0),
            min: -1,
            max: 1,
            divisions: 40,
            activeColor: const Color(0xFF56E39F),
            onChanged: onChanged,
          ),
        ),
        SizedBox(
          width: 34,
          child: Text(
            value.toStringAsFixed(2),
            textAlign: TextAlign.right,
            style: const TextStyle(color: Colors.white54, fontSize: 11),
          ),
        ),
      ],
    );
  }
}
