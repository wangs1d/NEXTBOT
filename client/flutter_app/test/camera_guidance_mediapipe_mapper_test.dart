import "package:flutter_test/flutter_test.dart";
import "package:mediapipe_vision/mediapipe_vision.dart" show NormalizedLandmark;
import "package:nextbot/features/camera_guidance/pose_snapshot.dart";
import "package:nextbot/features/camera_guidance/vision/mediapipe_landmark_mapper.dart";

NormalizedLandmark _lm(double x, double y, {double visibility = 1}) {
  return NormalizedLandmark(x: x, y: y, z: 0, visibility: visibility);
}

List<NormalizedLandmark> _body({double noseX = 0.5}) {
  final List<NormalizedLandmark> points = List<NormalizedLandmark>.generate(
    33,
    (_) => _lm(0.5, 0.5, visibility: 0),
  );
  points[0] = _lm(noseX, 0.20);
  points[7] = _lm(0.42, 0.20);
  points[8] = _lm(0.58, 0.20);
  points[11] = _lm(0.40, 0.34);
  points[12] = _lm(0.60, 0.34);
  points[15] = _lm(0.37, 0.52);
  points[16] = _lm(0.63, 0.52);
  points[23] = _lm(0.42, 0.58);
  points[24] = _lm(0.58, 0.58);
  points[25] = _lm(0.44, 0.76);
  points[26] = _lm(0.56, 0.76);
  points[27] = _lm(0.44, 0.93);
  points[28] = _lm(0.56, 0.93);
  return points;
}

void main() {
  test("maps pose landmarks into a normalized subject box", () {
    final detection = MediaPipeLandmarkMapper.toDetection(
      _body(),
      brightness: 0.46,
    );

    expect(detection.hasSubject, isTrue);
    expect(detection.subjectRect, isNotNull);
    expect(detection.subjectRect!.left, lessThan(0.40));
    expect(detection.subjectRect!.right, greaterThan(0.60));
    expect(detection.subjectRect!.top, lessThan(0.20));
    expect(detection.subjectRect!.bottom, greaterThan(0.93));
    expect(detection.sceneSignals!.brightness, 0.46);
    expect(
      detection.pose!.landmarks.keys,
      containsAll(<String>[
        "leftShoulder",
        "rightShoulder",
        "leftHip",
        "rightHip",
        "leftAnkle",
        "rightAnkle",
      ]),
    );
  });

  test("reports a frontal face when the nose sits between the ears", () {
    final detection = MediaPipeLandmarkMapper.toDetection(
      _body(),
      brightness: 0.5,
    );
    expect(detection.pose!.faceDirection, FaceDirection.front);
  });

  test("reports a turned face when the nose leaves the ear midpoint", () {
    final detection = MediaPipeLandmarkMapper.toDetection(
      _body(noseX: 0.58),
      brightness: 0.5,
    );
    expect(detection.pose!.faceDirection, isNot(FaceDirection.front));
  });

  test("returns a lost detection for an empty landmark list", () {
    final detection = MediaPipeLandmarkMapper.toDetection(
      const <NormalizedLandmark>[],
      brightness: 0.5,
    );
    expect(detection.hasSubject, isFalse);
    expect(detection.subjectRect, isNull);
    expect(detection.pose, isNull);
  });
}
