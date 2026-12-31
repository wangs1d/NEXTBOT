import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/artifact_card.dart";

void main() {
  testWidgets("作品卡与明日速览卡同宽口径，矮横幅只展示内容局部", (tester) async {
    tester.view.physicalSize = const Size(1200, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);

    final AgentResultData data = AgentResultData(
      cardType: "artifact",
      title: "圣诞树",
      items: const <AgentResultItem>[],
      footer: "",
      extra: const <String, dynamic>{
        "artifact": <String, dynamic>{
          "artifactId": "art-test",
          "title": "圣诞树",
          "kind": "html",
          "previewUrl": "/api/code-artifacts/art-test/preview",
          "downloadUrl": "/api/code-artifacts/art-test/download",
          "screenshotUrl": "/agent/images/test.png",
          "width": 960,
          "height": 600,
        },
      },
    );

    final ColorScheme cs = ColorScheme.fromSeed(seedColor: Colors.grey);
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData(colorScheme: cs),
        home: Scaffold(
          body: Center(child: ArtifactCard(data: data, cs: cs)),
        ),
      ),
    );
    await tester.pump();

    final Size cardSize = tester.getSize(find.byType(ArtifactPreviewCard));
    expect(cardSize.width, 440, reason: "桌面端与明日速览卡同为 440 宽");
    expect(cardSize.height, lessThan(280), reason: "矮横幅，不占过高聊天空间");
  });
}
