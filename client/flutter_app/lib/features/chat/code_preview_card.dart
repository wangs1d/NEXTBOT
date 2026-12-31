import "package:flutter/material.dart";

import "../../core/utils/agent_result_parser.dart";
import "artifact_card.dart";

/// 代码作品预览卡片（cardType: code_preview，2026-12-29，历史数据兼容）。
///
/// 载荷（服务端 `buildCodePreviewCard`）：
///   extra.codePreview = {
///     artifactId, title, kind, previewUrl, screenshotUrl, width, height
///   }
///
/// 2026-12-30 起视觉与统一作品卡一致：卡片正中直接展示作品的真实渲染画面，
/// 点击进入全屏真实运行环境（[ArtifactPreviewCard]）。
class CodePreviewCard extends StatelessWidget {
  const CodePreviewCard({super.key, required this.data, required this.cs});

  final AgentResultData data;
  final ColorScheme cs;

  Map<String, dynamic> _payload() {
    final Object? raw = data.extra?["codePreview"];
    if (raw is Map) {
      return <String, dynamic>{
        for (final MapEntry<Object?, Object?> e in raw.entries)
          e.key.toString(): e.value,
      };
    }
    return const <String, dynamic>{};
  }

  static int? _intOf(Object? raw) {
    if (raw is num) return raw.toInt();
    return int.tryParse(raw?.toString() ?? "");
  }

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> p = _payload();
    final String rawTitle = ((p["title"] ?? data.title) as Object?).toString().trim();
    final String title = rawTitle.isEmpty ? "代码作品" : rawTitle;
    final String artifactId = (p["artifactId"] ?? "").toString().trim();
    final String shot = (p["screenshotUrl"] ?? "").toString().trim();
    String previewPath = (p["previewUrl"] ?? "").toString().trim();
    if (previewPath.isEmpty && artifactId.isNotEmpty) {
      previewPath = "/api/code-artifacts/$artifactId/preview";
    }
    final String downloadPath =
        artifactId.isEmpty ? "" : "/api/code-artifacts/$artifactId/download";

    return ArtifactPreviewCard(
      cs: cs,
      title: title,
      screenshotUrl: shot,
      previewPath: previewPath,
      downloadPath: downloadPath,
      width: _intOf(p["width"]),
      height: _intOf(p["height"]),
    );
  }
}
