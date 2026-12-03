import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;
import "package:image_picker/image_picker.dart";
import "package:nextbot/features/camera_guidance/photo_evaluation.dart";

void main() {
  test("returns a usable local evaluation for a decoded image", () async {
    final img.Image image = img.Image(width: 32, height: 32);
    for (int y = 0; y < image.height; y++) {
      for (int x = 0; x < image.width; x++) {
        final int value = (80 + x * 4 + y * 2).clamp(0, 255);
        image.setPixelRgb(x, y, value, value, value);
      }
    }
    final Uint8List bytes = Uint8List.fromList(img.encodeJpg(image));
    final CameraPhotoEvaluation evaluation =
        await const CameraPhotoEvaluator().evaluate(
      XFile.fromData(bytes, name: "guided.jpg", mimeType: "image/jpeg"),
    );

    expect(evaluation.score, inInclusiveRange(0, 100));
    expect(evaluation.headline, isNotEmpty);
    expect(evaluation.suggestions, isNotEmpty);
    expect(evaluation.nextSuggestion, isNotEmpty);
  });

  test("keeps the review flow usable when image decoding fails", () async {
    final CameraPhotoEvaluation evaluation =
        await const CameraPhotoEvaluator().evaluate(
      XFile.fromData(Uint8List.fromList(<int>[1, 2, 3]), name: "broken.jpg"),
    );

    expect(evaluation.score, 50);
    expect(evaluation.suggestions, isNotEmpty);
  });
}
