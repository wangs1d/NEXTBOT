import "dart:typed_data";

import "package:flutter/material.dart";

import "camera_guidance_painter.dart";
import "camera_guidance_state.dart";

class CameraGuidanceOverlay extends StatelessWidget {
  const CameraGuidanceOverlay({
    super.key,
    required this.state,
    this.referenceImageBytes,
    this.referenceOpacity = 0.22,
  });

  final CameraGuidanceState state;
  final Uint8List? referenceImageBytes;
  final double referenceOpacity;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (referenceImageBytes != null)
            Opacity(
              opacity: referenceOpacity,
              child: Image.memory(
                referenceImageBytes!,
                fit: BoxFit.contain,
                gaplessPlayback: true,
              ),
            ),
          CustomPaint(painter: CameraGuidancePainter(state: state)),
        ],
      ),
    );
  }
}
