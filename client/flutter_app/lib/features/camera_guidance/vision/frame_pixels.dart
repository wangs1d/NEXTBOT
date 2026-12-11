import "dart:async";
import "dart:isolate";
import "dart:math" as math;
import "dart:typed_data";

/// Send only camera bytes and strides to the conversion worker, never a widget
/// or a model handle. Both Android and iOS are bounded to a 384px long side.
class FrameInput {
  const FrameInput(
      {required this.width,
      required this.height,
      required this.planes,
      required this.rowStrides,
      required this.pixelStrides,
      this.rotation = 0});
  final int width;
  final int height;
  final List<Uint8List> planes;
  final List<int> rowStrides;
  final List<int> pixelStrides;
  final int rotation;
}

class FramePixels {
  const FramePixels(
    this.rgba,
    this.width,
    this.height,
    this.brightness, {
    this.contrast = 0.2,
    this.saturation = 0.3,
    this.warmth = 0,
  });
  final Uint8List rgba;
  final int width;
  final int height;
  final double brightness;

  /// Luma standard deviation in 0..1, used by the live film preview.
  final double contrast;

  /// Mean chroma in 0..1.
  final double saturation;

  /// Red minus blue cast, positive means warm.
  final double warmth;
}

FramePixels? convertCameraFrame(FrameInput input) {  if (input.width <= 0 ||
      input.height <= 0 ||
      (input.planes.length != 1 && input.planes.length != 3) ||
      input.rowStrides.length != input.planes.length ||
      input.pixelStrides.length != input.planes.length ||
      input.rowStrides.any((int s) => s <= 0) ||
      input.pixelStrides.any((int s) => s <= 0) ||
      input.planes.any((Uint8List p) => p.isEmpty)) {
    return null;
  }
  for (int plane = 0; plane < input.planes.length; plane++) {
    final int columns = plane == 0 ? input.width : (input.width / 2).ceil();
    final int rows = plane == 0 ? input.height : (input.height / 2).ceil();
    final int channels = input.planes.length == 1 ? 4 : 1;
    final int requiredBytes = (rows - 1) * input.rowStrides[plane] +
        (columns - 1) * input.pixelStrides[plane] +
        channels;
    if (input.planes[plane].length < requiredBytes ||
        (input.planes.length == 1 && input.pixelStrides[plane] < 4)) {
      return null;
    }
  }
  final int step =
      math.max(1, (math.max(input.width, input.height) / 384).ceil());
  final int width = (input.width / step).ceil();
  final int height = (input.height / step).ceil();
  final int rotation = ((input.rotation % 360) + 360) % 360;
  final bool quarter = rotation == 90 || rotation == 270;
  final int outWidth = quarter ? height : width;
  final int outHeight = quarter ? width : height;
  final Uint8List rgba = Uint8List(outWidth * outHeight * 4);
  double lumaSum = 0;
  double lumaSqSum = 0;
  double satSum = 0;
  double warmthSum = 0;
  int read(int plane, int row, int column, [int channel = 0]) {
    final int index = row * input.rowStrides[plane] +
        column * input.pixelStrides[plane] +
        channel;
    return input.planes[plane][index];
  }

  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++) {
      final int sx = math.min(x * step, input.width - 1);
      final int sy = math.min(y * step, input.height - 1);
      final int r, g, b;
      if (input.planes.length >= 3) {
        final int luma = read(0, sy, sx);
        final int u = read(1, sy ~/ 2, sx ~/ 2) - 128;
        final int v = read(2, sy ~/ 2, sx ~/ 2) - 128;
        r = (luma + 1.402 * v).round().clamp(0, 255);
        g = (luma - 0.344136 * u - 0.714136 * v).round().clamp(0, 255);
        b = (luma + 1.772 * u).round().clamp(0, 255);
      } else {
        b = read(0, sy, sx);
        g = read(0, sy, sx, 1);
        r = read(0, sy, sx, 2);
      }
      final (int dx, int dy) = switch (rotation) {
        90 => (height - 1 - y, x),
        180 => (width - 1 - x, height - 1 - y),
        270 => (y, width - 1 - x),
        _ => (x, y),
      };
      final int offset = (dy * outWidth + dx) * 4;
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = 255;
      final double luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaSum += luma;
      lumaSqSum += luma * luma;
      final int maxChannel = math.max(r, math.max(g, b));
      final int minChannel = math.min(r, math.min(g, b));
      if (maxChannel > 0) satSum += (maxChannel - minChannel) / maxChannel;
      warmthSum += (r - b) / 255;
    }
  }
  final int count = math.max(1, width * height);
  final double mean = lumaSum / count;
  final double variance =
      math.max(0, lumaSqSum / count - mean * mean);
  return FramePixels(
    rgba,
    outWidth,
    outHeight,
    (mean / 255).clamp(0.0, 1.0),
    contrast: (math.sqrt(variance) / 255).clamp(0.0, 1.0),
    saturation: (satSum / count).clamp(0.0, 1.0),
    warmth: (warmthSum / count).clamp(-1.0, 1.0),
  );
}

/// 常驻的帧转换 worker。
///
/// `compute()` 每调用一次就新建一个 isolate（相机分析约每 120ms 一次），
/// spawn 本身发生在 UI isolate 上，帧数据也要整块搬两趟。在取景这种持续
/// 场景里，这些固定开销比转换本身更像"卡顿"。这里只 spawn 一次，之后复用
/// 同一条双向通道；worker 挂了或超时就重建，绝不阻塞调用方。
class FramePixelsWorker {
  FramePixelsWorker._();

  static final FramePixelsWorker instance = FramePixelsWorker._();

  Isolate? _isolate;
  ReceivePort? _replies;
  SendPort? _toWorker;
  Completer<FramePixels?>? _pending;
  Future<void>? _starting;
  Future<void> _serial = Future<void>.value();
  bool _disposed = false;

  /// 一次只跑一帧：相机分析本身就是单帧在途，排队只会让结果过期。
  Future<FramePixels?> convert(FrameInput input) {
    final Future<FramePixels?> job = _serial.then((_) => _send(input));
    _serial = job.then((_) {}, onError: (Object _) {});
    return job;
  }

  Future<FramePixels?> _send(FrameInput input) async {
    if (_disposed) return convertCameraFrame(input);
    try {
      await (_starting ??= _start());
    } catch (_) {
      // 某些平台/测试环境不允许 spawn：本线程同步转换，功能仍然可用。
      return convertCameraFrame(input);
    }
    final SendPort? port = _toWorker;
    final ReceivePort? replies = _replies;
    if (port == null || replies == null) return convertCameraFrame(input);
    final Completer<FramePixels?> done = Completer<FramePixels?>();
    _pending = done;
    port.send(<Object>[replies.sendPort, input]);
    return done.future.timeout(
      const Duration(seconds: 3),
      onTimeout: () {
        _reset();
        return null;
      },
    );
  }

  Future<void> _start() async {
    final ReceivePort replies = ReceivePort();
    final Completer<void> ready = Completer<void>();
    replies.listen((Object? message) {
      if (message is SendPort) {
        _toWorker = message;
        if (!ready.isCompleted) ready.complete();
        return;
      }
      if (message == null) {
        // worker 退出：丢掉在途请求，下次调用重新 spawn。
        _reset();
        return;
      }
      final Completer<FramePixels?>? pending = _pending;
      _pending = null;
      if (pending != null && !pending.isCompleted) {
        pending.complete(message is FramePixels ? message : null);
      }
    });
    _replies = replies;
    _isolate = await Isolate.spawn(
      _frameWorkerMain,
      replies.sendPort,
      debugName: "camera-frame-worker",
      onExit: replies.sendPort,
      errorsAreFatal: true,
    );
    await ready.future.timeout(
      const Duration(seconds: 3),
      onTimeout: () {
        _reset();
        throw StateError("frame worker did not start");
      },
    );
  }

  void _reset() {
    final Completer<FramePixels?>? pending = _pending;
    _pending = null;
    if (pending != null && !pending.isCompleted) pending.complete(null);
    _replies?.close();
    _replies = null;
    _isolate?.kill(priority: Isolate.immediate);
    _isolate = null;
    _toWorker = null;
    _starting = null;
  }

  /// 释放常驻 isolate。取景页可以反复打开，所以默认保留复用。
  void dispose() {
    _disposed = true;
    _reset();
  }
}

void _frameWorkerMain(SendPort main) {
  final ReceivePort inbox = ReceivePort();
  main.send(inbox.sendPort);
  inbox.listen((Object? message) {
    if (message is! List || message.length != 2) return;
    final SendPort reply = message[0] as SendPort;
    final FrameInput input = message[1] as FrameInput;
    reply.send(convertCameraFrame(input));
  });
}
