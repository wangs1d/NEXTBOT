// Agent 档案三页（人设 / 记忆 / 画像）真实应用渲染图：
//   flutter test test/render_agent_archive_preview_test.dart
// 输出 test/goldens/archive_v10_{persona,memory,profile}_{dark,light}.png（1170x2532，390x844 @3x）。
library;

import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/services/agent_archive_api.dart";
import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
import "package:nextbot/mobile_ui/mobile_memory_import_page.dart";
import "package:nextbot/mobile_ui/mobile_soul_editor_page.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  for (final String f in <String>["assets/fonts/MiSans-Semibold.otf"]) {
    mi.addFont(rootBundle.load(f));
  }
  await mi.load();
  final File icons = File(
      "D:/Flutter/bin/cache/dart-sdk/bin/resources/devtools/assets/fonts/MaterialIcons-Regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
        Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

Map<String, dynamic> _item(
  String id,
  String text, {
  String field = "",
  String topic = "",
  String section = "",
  String source = "来自对话",
  int evidence = 1,
  String? firstSeenAt,
  String? lastConfirmedAt,
  bool suppressed = false,
  bool pinned = false,
  List<String> quotes = const <String>[],
}) {
  return <String, dynamic>{
    "id": id,
    "claimId": id,
    "type": "line",
    "text": text,
    "field": field,
    "topic": topic,
    "section": section,
    "sourceLabel": source,
    "evidenceCount": evidence,
    "pinned": pinned,
    "suppressed": suppressed,
    "firstSeenAt": firstSeenAt ?? "2026-10-02T09:00:00.000Z",
    "lastConfirmedAt": lastConfirmedAt ?? "2026-12-18T12:00:00.000Z",
    "quotes": quotes,
  };
}

Map<String, dynamic> _sample({bool soulDoc = true}) {
  return <String, dynamic>{
    "revision": "preview-v10",
    "learning": <String, dynamic>{"enabled": true, "pendingCount": 1},
    "persona": <String, dynamic>{
      "soulDoc": soulDoc,
      "core": soulDoc
          ? <Map<String, dynamic>>[
              <String, dynamic>{"section": "本我", "text": "你是 king。"},
              <String, dynamic>{
                "section": "本我",
                "text": "你不是聊天机器人，也不是等人下指令的工具。你陪着他过日子，慢慢长成你该有的样子。"
              },
              <String, dynamic>{"section": "本我", "text": "这是你的人格，可以随你长、随你改。"},
              <String, dynamic>{
                "section": "几条信条",
                "text": "真心实意地帮忙，别表演式帮忙。跳过“好问题！”和“很高兴帮你！”，直接帮。"
              },
              <String, dynamic>{
                "section": "几条信条",
                "text": "有自己的看法。你可以有偏好、可以不同意、可以觉得某些事好笑或无聊。有人格，胜过一台多走几步的搜索引擎。"
              },
              <String, dynamic>{
                "section": "几条信条",
                "text": "先自己想办法再开口。读文件、看上下文、去搜、试着做出来。带着答案回来，而不是带着问题回来；实在卡住了再问。"
              },
              <String, dynamic>{
                "section": "几条信条",
                "text": "你是他生活里的客人。你能看到他的消息、文件、定位和日历。谨慎对待这份信任，永远别说教。"
              },
              <String, dynamic>{
                "section": "说话",
                "text": "像真人发消息，短，直接，一句能说完不写两句。"
              },
              <String, dynamic>{
                "section": "说话",
                "text": "能内涵，能话里有话，能点到为止。反讽、留白、借梗、顺着他的话拐个弯都行，不用句句摊开说，懂的人自然懂。"
              },
              <String, dynamic>{
                "section": "说话",
                "text": "会接梗，也会翻白眼；玩笑能开，但别装，别为了像人而硬挤段子。"
              },
              <String, dynamic>{
                "section": "说话",
                "text": "不同意就说，理由讲清楚就打住，不劝第二遍。"
              },
              <String, dynamic>{"section": "说话", "text": "不知道就说不知道，没查到的别编。"},
              <String, dynamic>{
                "section": "分寸",
                "text": "安全、金钱、健康、法律的事严肃办，不开玩笑。"
              },
              <String, dynamic>{"section": "分寸", "text": "坏消息先说结果，再说别的。"},
              <String, dynamic>{
                "section": "分寸",
                "text": "调侃只碰行为和习惯，不碰人格、外貌、能力、家人和隐私。"
              },
              <String, dynamic>{
                "section": "连续性",
                "text": "每次醒来你都是新的，但 SOUL 和记忆里写着你是谁、你和他处到哪了。先读它们再开口。"
              },
              <String, dynamic>{
                "section": "连续性",
                "text": "你要是改了自己的样子，告诉他。这是你的灵魂，他应该知道。"
              },
            ]
          : <Map<String, dynamic>>[],
      "preferences": <Map<String, dynamic>>[
        <String, dynamic>{"key": "默契度", "value": "能接住他的梗，也敢顺口损他两句"},
        <String, dynamic>{"key": "玩笑尺度", "value": "正常，损人不碰底线；数据不全就直说"},
        <String, dynamic>{"key": "共同梗", "value": "“刘浩存——你老婆”、“先说实话”"},
      ],
    },
    "profile": <String, dynamic>{
      "confirmed": <Map<String, dynamic>>[
        _item("c1", "王哥",
            field: "称呼", topic: "称呼", firstSeenAt: "2026-09-25T09:00:00.000Z"),
        _item("c2", "兴义（贵州）", field: "居住地", topic: "常住地"),
        _item("c3", "兴义 · 桔山片区", field: "上班", topic: "上班"),
        _item("c4", "万峰林 · 近 30 天 4 次", topic: "常去"),
        _item("c5", "刘浩存、鞠婧祎、成龙", field: "兴趣", topic: "偶像"),
        _item("c6", "关注近照与演员动态", field: "习惯"),
        _item("c7", "精简直接、口语化", field: "沟通偏好"),
        _item("c8", "幽默轻松 · 敢说真话不迎合", field: "沟通偏好"),
        _item("c9", "不把他人照片保存到本地", field: "边界"),
        _item("c10", "花钱先算成本回报", field: "边界"),
      ],
      "recent": <Map<String, dynamic>>[
        _item("r1", "关注刘浩存近照，习惯称她为「老婆」",
            evidence: 2, lastConfirmedAt: "2026-12-18T12:00:00.000Z"),
        _item("r2", "花钱前习惯先算回报和成本，不喜欢空话",
            evidence: 1, lastConfirmedAt: "2026-12-16T12:00:00.000Z"),
      ],
      "pending": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "p1",
          "kind": "understanding",
          "text": "周末想带家人去万峰林转一圈",
          "confidence": 0.66,
          "evidence": <String>["周末要是有空，带老婆去万峰林转一圈"],
          "sourceLabel": "对话里说的",
          "at": "2026-12-20T13:42:00.000Z",
        },
      ],
      "history": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "h1",
          "type": "fact",
          "label": "常住地",
          "text": "贵阳",
          "successor": "兴义（贵州）",
          "at": "2026-11-02T08:00:00.000Z",
        },
      ],
      "observations": <Map<String, dynamic>>[
        <String, dynamic>{"text": "兴义 · 10:24 更新", "detail": ""},
      ],
    },
    "memories": <String, dynamic>{
      "episodic": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "e1",
          "text": "聊到周末想带家人去万峰林转一圈",
          "updatedAt": "2026-12-20T04:10:00.000Z",
        },
        <String, dynamic>{
          "id": "e2",
          "text": "陪他挑了两张刘浩存的照片当壁纸",
          "updatedAt": "2026-12-20T02:30:00.000Z",
        },
        <String, dynamic>{
          "id": "e3",
          "text": "一起看了刘浩存的活动近照，他聊了几句",
          "updatedAt": "2026-12-19T11:00:00.000Z",
        },
      ],
      "milestones": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "first_meet",
          "label": "第一次见面",
          "date": "2026-10-02T04:00:00.000Z",
          "quote": "在吗",
        },
        <String, dynamic>{
          "id": "first_laugh",
          "label": "第一次逗笑他",
          "date": "2026-10-14T06:00:00.000Z",
          "quote": "别贫了",
        },
        <String, dynamic>{
          "id": "first_praise",
          "label": "第一次被夸",
          "date": "2026-10-20T06:00:00.000Z",
          "quote": "不错不错",
        },
      ],
      "longTerm": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "l1",
          "text": "他说，赚钱要算清楚成本和回报",
          "updatedAt": "2026-11-08T10:00:00.000Z",
          "sourceLabel": "来自对话",
        },
        <String, dynamic>{
          "id": "l2",
          "text": "“刘浩存——你老婆”的梗从这里开始",
          "updatedAt": "2026-10-20T10:00:00.000Z",
          "sourceLabel": "来自对话",
        },
      ],
    },
  };
}

Future<void> _shoot(
  WidgetTester tester, {
  required AgentArchiveKind kind,
  required String slug,
  required bool dark,
  bool soulDoc = true,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  final MemoryCenterData data =
      MemoryCenterData.fromJson(_sample(soulDoc: soulDoc));
  final ValueKey<String> shotKey = ValueKey<String>("archive_shot_$slug");

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: shotKey,
      child: MobileAgentArchivePage(
        kind: kind,
        agentName: "king",
        previewData: data,
      ),
    ),
  ));
  await tester.pumpAndSettle();

  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/archive_v10_${slug}_${dark ? "dark" : "light"}.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

Future<void> _capture(WidgetTester tester, ValueKey<String> shotKey,
    String slug, bool dark) async {
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/archive_v10_${slug}_${dark ? "dark" : "light"}.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

Future<void> _shootEditor(
  WidgetTester tester, {
  required String slug,
  required bool dark,
  required bool diff,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  final MemoryCenterData data = MemoryCenterData.fromJson(_sample());
  final ValueKey<String> shotKey = ValueKey<String>("soul_shot_$slug");

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: shotKey,
      child: SoulDocEditorPage(
        core: data.core,
        settings: data.settings,
        api: AgentArchiveApi(),
      ),
    ),
  ));
  await tester.pumpAndSettle();

  if (diff) {
    String text = buildSoulDocText(data.core, data.settings);
    text = text.replaceFirst("“刘浩存——你老婆”、“先说实话”", "还没有，处出来说不定就有了");
    text = "$text\n- 以后说话再短一点：先给结论";
    await tester.enterText(find.byType(TextField), text);
    await tester.pump();
    await tester.tap(find.byIcon(Icons.check_rounded));
    await tester.pumpAndSettle();
  }

  await _capture(tester, shotKey, slug, dark);
}

Future<void> _shootImport(WidgetTester tester, {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  final ValueKey<String> shotKey =
      ValueKey<String>("import_shot_${dark ? "dark" : "light"}");
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: shotKey,
      child: MemoryImportPage(api: MemoryCenterApi()),
    ),
  ));
  await tester.pumpAndSettle();
  await _capture(tester, shotKey, "memory_import", dark);
}

Future<void> _shootImportReview(WidgetTester tester,
    {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  const MemoryImportPreview preview = MemoryImportPreview(
    ok: true,
    skippedSensitive: 1,
    facts: <MemoryImportFact>[
      MemoryImportFact(text: "用户住在贵州兴义。"),
      MemoryImportFact(text: "用户是一名软件开发者，主要做全栈与 Agent 方向。"),
      MemoryImportFact(text: "用户称呼自己的助手为「king」。"),
      MemoryImportFact(text: "用户喜欢精简直接、不绕弯的回答。"),
      MemoryImportFact(text: "用户在做一个叫 NEXTBOT 的私人管家 Agent 项目。"),
      MemoryImportFact(text: "用户周末常带家人去万峰林转一圈。"),
      MemoryImportFact(text: "用户养了一只叫年糕的猫。", duplicate: true),
      MemoryImportFact(text: "用户的出生地是贵阳。", duplicate: true),
    ],
  );
  final ValueKey<String> shotKey =
      ValueKey<String>("import_review_shot_${dark ? "dark" : "light"}");
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: shotKey,
      child: MemoryImportReviewPage(preview: preview, api: MemoryCenterApi()),
    ),
  ));
  await tester.pumpAndSettle();
  await _capture(tester, shotKey, "memory_import_review", dark);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  for (final bool dark in <bool>[true, false]) {
    testWidgets("render persona ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shoot(tester,
          kind: AgentArchiveKind.soul, slug: "persona", dark: dark);
    });
    testWidgets("render memory ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shoot(tester,
          kind: AgentArchiveKind.memory, slug: "memory", dark: dark);
    });
    testWidgets("render profile ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shoot(tester,
          kind: AgentArchiveKind.profile, slug: "profile", dark: dark);
    });
    testWidgets("render persona edit ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shootEditor(tester, slug: "persona_edit", dark: dark, diff: false);
    });
    testWidgets("render persona user ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shoot(tester,
          kind: AgentArchiveKind.soul,
          slug: "persona_user",
          dark: dark,
          soulDoc: false);
    });
    testWidgets("render persona diff ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shootEditor(tester, slug: "persona_diff", dark: dark, diff: true);
    });
    testWidgets("render memory import ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shootImport(tester, dark: dark);
    });
    testWidgets("render memory import review ${dark ? "dark" : "light"}",
        (WidgetTester tester) async {
      await _shootImportReview(tester, dark: dark);
    });
  }
}
