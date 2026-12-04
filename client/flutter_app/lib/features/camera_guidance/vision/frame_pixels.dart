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
  const FramePixels(this.rgba, this.width, this.height, this.brightness);
  final Uint8List rgba;
  final int width;
  final int height;
  final double brightness;
}

FramePixels? convertCameraFrame(FrameInput input) {
  if (input.width <= 0 ||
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
      lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }
  return FramePixels(
      rgba, outWidth, outHeight, lumaSum / (width * height * 255));
}
