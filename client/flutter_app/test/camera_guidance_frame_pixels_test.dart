import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/vision/frame_pixels.dart";

void main() {
  test("BGRA respects padded rows and rotates upright without losing channels",
      () {
    final FramePixels pixels = convertCameraFrame(FrameInput(
        width: 2,
        height: 2,
        planes: <Uint8List>[
          Uint8List.fromList(<int>[
            0,
            0,
            255,
            255,
            0,
            255,
            0,
            255,
            99,
            99,
            99,
            99,
            255,
            0,
            0,
            255,
            255,
            255,
            255,
            255,
            99,
            99,
            99,
            99,
          ])
        ],
        rowStrides: <int>[12],
        pixelStrides: <int>[4],
        rotation: 90))!;
    expect(pixels.width, 2);
    expect(pixels.rgba, <int>[
      0,
      0,
      255,
      255,
      255,
      0,
      0,
      255,
      255,
      255,
      255,
      255,
      0,
      255,
      0,
      255,
    ]);
    expect(pixels.brightness, closeTo(.5, .0001));
  });

  test("YUV uses independent chroma strides and pixel strides", () {
    final FramePixels pixels =
        convertCameraFrame(FrameInput(width: 4, height: 2, planes: <Uint8List>[
      Uint8List.fromList(<int>[80, 80, 80, 80, 9, 80, 80, 80, 80, 9]),
      Uint8List.fromList(<int>[128, 9, 200, 9, 9, 9]),
      Uint8List.fromList(<int>[128, 128, 9]),
    ], rowStrides: <int>[
      5,
      6,
      3
    ], pixelStrides: <int>[
      1,
      2,
      1
    ]))!;
    expect(pixels.rgba.sublist(0, 4), <int>[80, 80, 80, 255]);
    expect(pixels.rgba[2 * 4 + 2], greaterThan(200));
    expect(pixels.rgba.sublist(0, 16), pixels.rgba.sublist(16, 32));
  });

  test("all rotations preserve pixels and swap dimensions correctly", () {
    for (final int angle in <int>[0, 90, 180, 270]) {
      final FramePixels pixels = convertCameraFrame(FrameInput(
          width: 2,
          height: 1,
          planes: <Uint8List>[
            Uint8List.fromList(<int>[0, 0, 12, 255, 0, 0, 34, 255])
          ],
          rowStrides: <int>[8],
          pixelStrides: <int>[4],
          rotation: angle))!;
      expect(pixels.width, angle == 90 || angle == 270 ? 1 : 2);
      expect(pixels.height, angle == 90 || angle == 270 ? 2 : 1);
      expect(<int>[pixels.rgba[0], pixels.rgba[4]],
          angle >= 180 ? <int>[34, 12] : <int>[12, 34]);
    }
  });

  test("high resolution frames have bounded inference cost", () {
    final FramePixels pixels = convertCameraFrame(FrameInput(
        width: 1920,
        height: 1080,
        planes: <Uint8List>[Uint8List(1920 * 1080 * 4)],
        rowStrides: <int>[1920 * 4],
        pixelStrides: <int>[4],
        rotation: 90))!;
    expect(pixels.width, 216);
    expect(pixels.height, 384);
    expect(pixels.rgba.length, 216 * 384 * 4);
  });

  test(
      "unsupported and malformed planes fail without interpreting random bytes",
      () {
    expect(
        convertCameraFrame(FrameInput(
            width: 2,
            height: 2,
            planes: <Uint8List>[Uint8List(4)],
            rowStrides: <int>[],
            pixelStrides: <int>[])),
        isNull);
  });

  test("常驻 worker 与同步转换给出完全一致的结果", () async {
    final FrameInput input = FrameInput(
        width: 2,
        height: 2,
        planes: <Uint8List>[
          Uint8List.fromList(<int>[
            0, 0, 255, 255, 0, 255, 0, 255, 99, 99, 99, 99,
            255, 0, 0, 255, 255, 255, 255, 255, 99, 99, 99, 99,
          ])
        ],
        rowStrides: <int>[12],
        pixelStrides: <int>[4],
        rotation: 90);
    final FramePixels expected = convertCameraFrame(input)!;
    final FramePixels? first = await FramePixelsWorker.instance.convert(input);
    final FramePixels? second = await FramePixelsWorker.instance.convert(input);
    expect(first, isNotNull);
    expect(first!.rgba, expected.rgba);
    expect(second, isNotNull);
    expect(second!.rgba, expected.rgba);
    expect(second.brightness, closeTo(expected.brightness, 1e-9));
    expect(second.warmth, closeTo(expected.warmth, 1e-9));
  });
}
