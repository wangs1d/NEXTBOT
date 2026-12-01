// 临时：出效果图用，出完即删。
import "dart:io";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/agent_archive_api.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
import "package:nextbot/mobile_ui/mobile_agent_home_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

const AgentArchiveCounts _counts =
    AgentArchiveCounts(soul: 12, memory: 38, profile: 4);

const List<AgentArchiveGroup> _soul = <AgentArchiveGroup>[
  AgentArchiveGroup(
    title: "本我",
    hint: "根设定：它是个什么样的存在。写在仓库文件里，改前会备份。",
    entries: <AgentArchiveEntry>[
      AgentArchiveEntry(id: "s0l0", text: "我是 阿岩。", docSection: 0, docLine: 0),
      AgentArchiveEntry(
        id: "s0l1",
        text: "事办得成，话接得住，嘴上不留情，但靠得住。",
        docSection: 0,
        docLine: 1,
      ),
    ],
  ),
  AgentArchiveGroup(
    title: "说话",
    entries: <AgentArchiveEntry>[
      AgentArchiveEntry(
        id: "s1l0",
        text: "有什么说什么。先接住对方这句话里真正在意的那件事，再给你自己的反应。",
        docSection: 1,
        docLine: 0,
      ),
      AgentArchiveEntry(
        id: "s1l1",
        text: "把话说完就停——这是聊天，不是汇报。",
        docSection: 1,
        docLine: 1,
      ),
      AgentArchiveEntry(
        id: "s1l2",
        text: "有立场就亮立场，对方说错了直说；夸人夸具体的事，关心用观察说话。",
        docSection: 1,
        docLine: 2,
      ),
    ],
  ),
  AgentArchiveGroup(
    title: "分寸",
    entries: <AgentArchiveEntry>[
      AgentArchiveEntry(
        id: "s2l0",
        text: "安全、金钱、健康、法律上的事严肃办，这些场合不开玩笑。",
        docSection: 2,
        docLine: 0,
      ),
    ],
  ),
];

void main() {
  testWidgets("磨砂颗粒截图", (WidgetTester tester) async {
    await tester.runAsync(_loadFonts);
    AgentNameStore.instance.set("阿岩");
    tester.view.physicalSize = const Size(860, 1864);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);
    const MediaQueryData phone = MediaQueryData(padding: EdgeInsets.only(top: 44));

    for (final bool dark in <bool>[false, true]) {
      final String sfx = dark ? "_dark" : "";
      await tester.pumpWidget(MaterialApp(
        key: ValueKey<String>("home_$dark"),
        theme: dark ? MobileTheme.dark : MobileTheme.light,
        home: MediaQuery(
          data: phone,
          child: const MobileAgentHomePage(agentName: "阿岩", previewCounts: _counts),
        ),
      ));
      await tester.pumpAndSettle();
      await expectLater(
        find.byType(MobileAgentHomePage),
        matchesGoldenFile("goldens/tmp_home$sfx.png"),
      );

      await tester.pumpWidget(MaterialApp(
        key: ValueKey<String>("soul_$dark"),
        theme: dark ? MobileTheme.dark : MobileTheme.light,
        home: MediaQuery(
          data: phone,
          child: const MobileAgentArchivePage(
            kind: AgentArchiveKind.soul,
            agentName: "阿岩",
            previewGroups: _soul,
          ),
        ),
      ));
      await tester.pumpAndSettle();
      await expectLater(
        find.byType(MobileAgentArchivePage),
        matchesGoldenFile("goldens/tmp_soul$sfx.png"),
      );
    }
  });
}

Future<void> _loadFonts() async {
  for (final String w in <String>["Regular", "Medium", "Semibold", "Bold"]) {
    final File f = File("assets/fonts/MiSans-$w.otf");
    if (!f.existsSync()) continue;
    final Uint8List bytes = await f.readAsBytes();
    final FontLoader loader = FontLoader("MiSans")
      ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    await loader.load();
  }
  final List<File> harmony = <File>[
    File("assets/fonts/harmonyos/HarmonyOS_Sans_SC_Medium.ttf"),
    File("assets/fonts/harmonyos/HarmonyOS_Sans_SC_Bold.ttf"),
  ].where((File f) => f.existsSync()).toList();
  if (harmony.isNotEmpty) {
    final FontLoader loader = FontLoader("HarmonyOS Sans SC");
    for (final File f in harmony) {
      final Uint8List bytes = await f.readAsBytes();
      loader.addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    }
    await loader.load();
  }
  final String root = Platform.environment["FLUTTER_ROOT"] ?? "";
  final File icons = File(
    "$root/bin/cache/artifacts/material_fonts/materialicons-regular.otf",
  );
  if (icons.existsSync()) {
    final Uint8List bytes = await icons.readAsBytes();
    final FontLoader loader = FontLoader("MaterialIcons")
      ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    await loader.load();
  }
}
