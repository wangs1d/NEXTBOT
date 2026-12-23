import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

import "package:nextbot/features/gallery/album_page.dart"
    show formatVideoDuration;
import "package:nextbot/features/gallery/album_sources.dart";
import "package:nextbot/features/gallery/recrop_sheet.dart";

void main() {
  group("构图几何（手动裁剪）", () {
    test("旋转 90° 后裁剪框落在新画面内，转四次回原位", () {
      const Rect r = Rect.fromLTRB(0.0, 0.1, 0.5, 0.6);
      final Rect once = CropGeometry.rotateClockwise(r);
      expect(once.left, closeTo(0.4, 1e-9));
      expect(once.top, closeTo(0.0, 1e-9));
      expect(once.right, closeTo(0.9, 1e-9));
      expect(once.bottom, closeTo(0.5, 1e-9));
      Rect four = r;
      for (int i = 0; i < 4; i++) {
        four = CropGeometry.rotateClockwise(four);
      }
      expect(four.left, closeTo(r.left, 1e-9));
      expect(four.top, closeTo(r.top, 1e-9));
      expect(four.right, closeTo(r.right, 1e-9));
      expect(four.bottom, closeTo(r.bottom, 1e-9));
    });

    test("镜像后裁剪框左右翻转", () {
      final Rect flipped =
          CropGeometry.flipHorizontal(const Rect.fromLTRB(0.1, 0.2, 0.4, 0.7));
      expect(flipped.left, closeTo(0.6, 1e-9));
      expect(flipped.right, closeTo(0.9, 1e-9));
      expect(flipped.top, closeTo(0.2, 1e-9));
      expect(flipped.bottom, closeTo(0.7, 1e-9));
    });

    test("按比例调整：输出宽高比符合所选比例且不越界", () {
      // 横图 4:3，选 1:1。
      final Rect square = CropGeometry.applyAspect(
        const Rect.fromLTRB(0.05, 0.05, 0.95, 0.95),
        4 / 3,
        1,
      );
      final double pixelAspect =
          (square.width * 4) / (square.height * 3);
      expect(pixelAspect, closeTo(1.0, 1e-6));
      expect(square.left, greaterThanOrEqualTo(-1e-9));
      expect(square.top, greaterThanOrEqualTo(-1e-9));
      expect(square.right, lessThanOrEqualTo(1 + 1e-9));
      expect(square.bottom, lessThanOrEqualTo(1 + 1e-9));
    });

    test("自由拖动角落：不越界、不小于最小边长", () {
      const Rect start = Rect.fromLTRB(0.2, 0.2, 0.8, 0.8);
      final Rect moved = CropGeometry.dragCorner(
        start,
        CropCorner.bottomRight,
        const Offset(0.5, 0.5),
        imageAspect: 1,
      );
      expect(moved.right, lessThanOrEqualTo(1 + 1e-9));
      expect(moved.bottom, lessThanOrEqualTo(1 + 1e-9));
      final Rect collapsed = CropGeometry.dragCorner(
        start,
        CropCorner.topLeft,
        const Offset(2.0, 2.0),
        imageAspect: 1,
      );
      expect(collapsed.width, greaterThanOrEqualTo(CropGeometry.minSide - 1e-9));
      expect(collapsed.height, greaterThanOrEqualTo(CropGeometry.minSide - 1e-9));
      expect(collapsed.right, closeTo(start.right, 1e-9));
      expect(collapsed.bottom, closeTo(start.bottom, 1e-9));
    });

    test("锁定比例拖角：始终保持比例并贴住对角锚点", () {
      const Rect start = Rect.fromLTRB(0.1, 0.1, 0.7, 0.7);
      final Rect resized = CropGeometry.dragCorner(
        start,
        CropCorner.bottomRight,
        const Offset(0.2, 0.05),
        imageAspect: 1,
        targetAspect: 16 / 9,
      );
      expect(resized.left, closeTo(start.left, 1e-9));
      expect(resized.top, closeTo(start.top, 1e-9));
      expect(resized.width / resized.height, closeTo(16 / 9, 1e-6));
      expect(resized.right, lessThanOrEqualTo(1 + 1e-9));
      expect(resized.bottom, lessThanOrEqualTo(1 + 1e-9));
    });

    test("整体拖动只平移不改大小并贴边", () {
      const Rect start = Rect.fromLTRB(0.2, 0.2, 0.6, 0.6);
      final Rect moved = CropGeometry.move(start, const Offset(0.9, -0.9));
      expect(moved.width, closeTo(start.width, 1e-9));
      expect(moved.height, closeTo(start.height, 1e-9));
      expect(moved.left, closeTo(0.6, 1e-9));
      expect(moved.top, closeTo(0.0, 1e-9));
    });
  });

  group("构图渲染（另存副本）", () {
    Uint8List samplePng() {
      // 左半红、右半蓝的 400×500 图，方便验证裁剪与旋转方向。
      final img.Image source = img.Image(width: 400, height: 500);
      for (int y = 0; y < 500; y++) {
        for (int x = 0; x < 400; x++) {
          source.setPixelRgb(x, y, x < 200 ? 220 : 20, 40, x < 200 ? 20 : 220);
        }
      }
      return Uint8List.fromList(img.encodePng(source));
    }

    test("裁剪一半得到正确比例，且不改原字节", () {
      final Uint8List original = samplePng();
      final String before = md5.convert(original).toString();
      final Uint8List? rendered = renderCropBytes(
        original,
        rect: const Rect.fromLTRB(0, 0, 0.5, 1),
      );
      expect(rendered, isNotNull);
      final img.Image out = img.decodeImage(rendered!)!;
      expect(out.width, closeTo(200, 1));
      expect(out.height, closeTo(500, 1));
      // 裁的是左半（红色）。
      final img.Pixel p = out.getPixel(100, 250);
      expect(p.r, greaterThan(p.b));
      expect(md5.convert(original).toString(), before);
    });

    test("旋转 90° 后宽高互换，裁剪框作用于旋转后的画面", () {
      final Uint8List original = samplePng();
      final Uint8List? rendered = renderCropBytes(
        original,
        rect: const Rect.fromLTRB(0, 0, 1, 0.5),
        quarterTurns: 1,
      );
      final img.Image out = img.decodeImage(rendered!)!;
      // 旋转后 500×400；取上半 500×200。
      expect(out.width, closeTo(500, 1));
      expect(out.height, closeTo(200, 1));
    });

    test("非法图片返回 null", () {
      expect(
        renderCropBytes(Uint8List.fromList(<int>[1, 2, 3]),
            rect: const Rect.fromLTRB(0, 0, 1, 1)),
        isNull,
      );
    });
  });

  group("图库大类分类", () {
    test("截图按文件名 / 路径识别", () {
      expect(
        looksLikeScreenshotName(title: "Screenshot_20261221-142001.png"),
        isTrue,
      );
      expect(looksLikeScreenshotName(title: "截屏2026-12-21.png"), isTrue);
      expect(
        looksLikeScreenshotName(relativePath: "/Pictures/Screenshots/"),
        isTrue,
      );
      expect(looksLikeScreenshotName(title: "IMG_20261221_142001.jpg"), isFalse);
      expect(looksLikeScreenshotName(title: "VID_001.mp4"), isFalse);
    });

    test("图片 / 视频 / 截图互斥，四类相加等于全部", () {
      const AlbumItem image = AlbumItem(id: "1", title: "IMG_1.jpg");
      const AlbumItem shot = AlbumItem(
        id: "2",
        title: "Screenshot_1.png",
        isScreenshot: true,
      );
      const AlbumItem video = AlbumItem(
        id: "3",
        title: "VID_1.mp4",
        isVideo: true,
        duration: Duration(seconds: 65),
      );
      final List<AlbumItem> all = <AlbumItem>[image, shot, video];
      int total = 0;
      for (final GalleryMediaCategory c in GalleryMediaCategory.values) {
        if (c == GalleryMediaCategory.all) continue;
        total += all.where(c.matches).length;
      }
      expect(total, all.length);
      expect(
          all.where(GalleryMediaCategory.all.matches).length, all.length);
      expect(
          all.where(GalleryMediaCategory.image.matches).toList(), <AlbumItem>[image]);
      expect(
          all.where(GalleryMediaCategory.video.matches).toList(), <AlbumItem>[video]);
      expect(all.where(GalleryMediaCategory.screenshot.matches).toList(),
          <AlbumItem>[shot]);
    });

    test("视频时长文案", () {
      expect(formatVideoDuration(const Duration(seconds: 32)), "0:32");
      expect(formatVideoDuration(const Duration(minutes: 1, seconds: 5)), "1:05");
      expect(
        formatVideoDuration(const Duration(hours: 1, minutes: 5, seconds: 9)),
        "1:05:09",
      );
    });
  });
}