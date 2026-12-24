// 底部 Tab 顶部区域「与主界面对齐」理解预览图（真实组件渲染 golden）：
//   flutter test test/render_tab_top_alignment_preview_test.dart
// 输出 test/goldens/tab_top_align_{schedule,dynamics,library}_dark.png（1170x2532）。
//
// 展示的理解：
// - 三个非对话 tab（日程 / 动态 / 资料库）整页从物理屏幕顶端铺满，
//   不再用顶部 SafeArea 把内容压在状态栏下方，也没有实色/玻璃 AppBar 横条；
// - 顶栏与主界面（对话页）完全一致：左侧悬浮菜单圆框 + 居中数字人头像/名字胶囊，
//   透明悬浮在内容之上；
// - 滚动内容顶到物理最顶部、在顶栏下方按主界面同款渐变溶解淡出（ShaderMask dstIn），
//   不再有任何遮挡/一条横框把顶部框住；
// - 底部玻璃 tab 栏保持原样，高亮当前所在 tab。
//
// 实现方式：直接复用真实页面组件（不修改业务代码），只在外层预览壳里把页面
// 已有的顶部占位（日程 128、动态/资料库 状态栏+56 AppBar）移出屏幕顶端之外，
// 使其可滚动内容从物理顶点开始绘制，再叠加与对话页同款的悬浮顶栏与渐隐遮罩。
library;

import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/core/services/schedule_api_client.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_dynamics_page.dart";
import "package:nextbot/mobile_ui/mobile_library_page.dart";
import "package:nextbot/mobile_ui/mobile_line_icons.dart";
import "package:nextbot/mobile_ui/mobile_schedule_page.dart";
import "package:nextbot/mobile_ui/mobile_tab_top.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons =
      File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

class _MockJsonHttp extends http.BaseClient {
  _MockJsonHttp(this.body);

  final Map<String, dynamic> body;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(body))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
      request: request,
    );
  }
}

String _iso(DateTime local) => local.toUtc().toIso8601String();

/// 日程页看板样例（2026-12-24 起首页读 `/schedule/board`）。
Map<String, dynamic> _sampleBoard() {
  DateTime at(int day, int hour, int minute) =>
      DateTime(2026, 12, day, hour, minute);
  Map<String, dynamic> row(String id, String title, DateTime t,
          {bool done = false, String? loc, String? note}) =>
      <String, dynamic>{
        "taskId": id,
        "title": title,
        "at": _iso(t),
        "completed": done,
        if (loc != null) "location": loc,
        if (note != null) "note": note,
      };
  Map<String, dynamic> item(String id, String title, DateTime t,
          {String? note, String? pill}) =>
      <String, dynamic>{
        "taskId": id,
        "title": title,
        "at": _iso(t),
        if (note != null) "note": note,
        if (pill != null) "pillLabel": pill,
      };
  return <String, dynamic>{
    "generatedAt": _iso(at(19, 16, 42)),
    "timezone": "Asia/Shanghai",
    "today": <Map<String, dynamic>>[
      row("t1", "晨会同步", at(19, 9, 30), done: true),
      row("t2", "客户电话会", at(19, 14, 0),
          done: true, note: "会议纪要和待办都整理好了"),
      row("t3", "和小林吃晚饭", at(19, 18, 30),
          loc: "一坐一忘 · 云岩区", note: "管家已订好 2 人位，18:05 出发刚好"),
      row("t4", "英语打卡 30 分钟", at(19, 20, 30)),
    ],
    "next7": <String, dynamic>{
      "total": 2,
      "items": <Map<String, dynamic>>[
        item("t9", "平安夜 · 家庭聚餐", at(24, 18, 0),
            note: "订餐厅还没定", pill: "让它订"),
        item("t6", "车险到期续保", at(21, 10, 0), note: "去年 4,200 元"),
      ],
    },
    "prep": <String, dynamic>{
      "taskId": "t3",
      "title": "和小林吃晚饭",
      "at": _iso(at(19, 18, 30)),
      "location": "一坐一忘 · 云岩区",
      "note": "管家已订好 2 人位，18:05 出发刚好",
      "departAt": _iso(at(19, 18, 5)),
      "departMinutes": 25,
      "urgent": false,
    },
    "importantDays": <Map<String, dynamic>>[
      <String, dynamic>{
        "id": "d1",
        "name": "妈妈",
        "type": "birthday",
        "date": "12-24",
        "daysUntil": 5,
        "relationship": "母亲",
        "notes": "礼物还没准备，要不要一起想想？",
        "label": "妈妈生日",
      },
    ],
    "pending": <String, dynamic>{
      "total": 2,
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "taskId": "t5",
          "title": "周末请爸妈吃饭",
          "note": "来自 12/16 的对话 · 还没定时间",
          "createdAt": _iso(at(16, 10, 0)),
        },
        <String, dynamic>{
          "taskId": "t7",
          "title": "和小林约看展",
          "note": "来自 12/18 的对话 · 还没定日子",
          "createdAt": _iso(at(18, 10, 0)),
        },
      ],
    },
    "slotOrder": <String>["next7", "prep", "mem", "todo"],
  };
}

Map<String, dynamic> _sampleDynamicsBody() {
  final int now = DateTime.now().millisecondsSinceEpoch;
  String iso(int ms) =>
      DateTime.fromMillisecondsSinceEpoch(ms).toIso8601String();
  return <String, dynamic>{
    "ok": true,
    "monthly": <String, dynamic>{
      "month": "2026-12",
      "monthLabel": "12月",
      "complete": false,
      "totals": <String, dynamic>{
        "totalAmount": 3280,
        "count": 12,
        "amountCount": 12,
        "missingAmount": 0,
      },
      "previous": <String, dynamic>{"month": "2026-11"},
      "mom": <String, dynamic>{
        "direction": "up",
        "deltaAmount": 420,
        "ratio": 0.15,
      },
      "topCategories": <Map<String, dynamic>>[
        <String, dynamic>{"type": "餐饮", "amount": 1280, "ratio": 0.39},
        <String, dynamic>{"type": "房租", "amount": 900, "ratio": 0.27},
      ],
      "largest": <String, dynamic>{"title": "房租", "amount": 2800},
      "subscriptions": <String, dynamic>{},
      "coverageHint": "",
    },
    "bills": <String, dynamic>{
      "count": 12,
      "totalAmount": 3280,
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "b-1",
          "title": "房租",
          "billType": "房租",
          "amount": 2800,
          "source": "email",
          "occurredAt": now - 3600 * 1000,
        },
      ],
    },
    "parcels": <String, dynamic>{
      "awaitingPickup": 1,
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "p-1",
          "title": "菜鸟驿站 · 已到驿站",
          "carrier": "菜鸟驿站",
          "pickupCode": "8-3-2016",
          "trackingNo": "YT8888",
          "occurredAt": now - 45 * 60 * 1000,
        },
      ],
      "tracked": <Map<String, dynamic>>[
        <String, dynamic>{
          "trackingNo": "SF1234567890",
          "carrierName": "顺丰速运",
          "status": "in_transit",
          "statusLabel": "运输中",
          "pickedUp": false,
          "statusChangedAt": iso(now - 2 * 3600 * 1000),
        },
      ],
    },
    "subscriptions": <String, dynamic>{
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "s-1",
          "merchant": "爱奇艺",
          "amount": 25,
          "period": "月",
          "nextRenewalAt": now + 12 * 86400000,
          "monthlyCost": 25,
        },
        <String, dynamic>{
          "id": "s-2",
          "merchant": "网易云音乐",
          "amount": 18,
          "period": "月",
          "nextRenewalAt": now + 20 * 86400000,
          "monthlyCost": 18,
        },
      ],
    },
    "priceWatches": <String, dynamic>{
      "count": 1,
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "w-1",
          "query": "耳机",
          "platform": "京东",
          "targetPrice": 800,
          "lastPriceCny": 899,
        },
      ],
    },
    "mail": <String, dynamic>{
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "航司行程单已出票",
          "text": "MU5468 贵阳—上海 12 月 21 日 08:10",
          "at": now - 2 * 3600 * 1000,
          "salience": "normal",
        },
        <String, dynamic>{
          "title": "信用卡电子账单",
          "text": "本期应还 ¥1,860，12 月 31 日到期",
          "at": now - 26 * 3600 * 1000,
          "salience": "normal",
        },
        <String, dynamic>{
          "title": "水电燃气账单",
          "text": "本月合计 ¥186",
          "at": now - 30 * 3600 * 1000,
          "salience": "normal",
        },
      ],
    },
    "sms": <String, dynamic>{
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "航班值机提醒",
          "text": "MU5468 明早 08:10 起飞 · 今晚可值机",
          "at": now - 20 * 60 * 1000,
        },
        <String, dynamic>{
          "title": "菜鸟驿站",
          "text": "您的包裹已到驿站，取件码 8-3-2016",
          "at": now - 50 * 60 * 1000,
        },
        <String, dynamic>{
          "title": "银行动账提醒",
          "text": "尾号 8821 支出 ¥68",
          "at": now - 3 * 3600 * 1000,
        },
      ],
    },
  };
}

Map<String, dynamic> _sampleLibraryBody() {
  return <String, dynamic>{
    "ok": true,
    "groups": <Map<String, dynamic>>[
      <String, dynamic>{
        "sessionId": "s-1",
        "title": "周末去贵阳吃什么",
        "updatedAt": "2026-12-18T20:15:00.000",
        "items": <String, dynamic>{
          "files": <Map<String, dynamic>>[
            <String, dynamic>{
              "name": "贵阳周末行程.xlsx",
              "size": 24576,
              "updatedAt": "2026-12-18T20:10:00.000",
            },
          ],
          "notes": <Map<String, dynamic>>[
            <String, dynamic>{
              "id": "n-1",
              "title": "餐厅候选清单",
              "category": "笔记",
              "updatedAt": "2026-12-18T20:15:00.000",
            },
          ],
        },
      },
      <String, dynamic>{
        "sessionId": "s-2",
        "title": "家庭月度预算",
        "updatedAt": "2026-12-17T09:40:00.000",
        "items": <String, dynamic>{
          "files": <Map<String, dynamic>>[
            <String, dynamic>{
              "name": "12月账单明细.csv",
              "size": 8120,
              "updatedAt": "2026-12-17T09:35:00.000",
            },
            <String, dynamic>{
              "name": "预算调整说明.docx",
              "size": 31200,
              "updatedAt": "2026-12-17T09:40:00.000",
            },
          ],
        },
      },
      <String, dynamic>{
        "sessionId": "s-3",
        "title": "客厅改造灵感",
        "updatedAt": "2026-12-15T22:05:00.000",
        "items": <String, dynamic>{
          "files": <Map<String, dynamic>>[
            <String, dynamic>{
              "name": "客厅改造方案.pdf",
              "size": 1048576,
              "updatedAt": "2026-12-15T22:00:00.000",
            },
          ],
          "notes": <Map<String, dynamic>>[
            <String, dynamic>{
              "id": "n-2",
              "title": "灯光与软装要点",
              "category": "笔记",
              "updatedAt": "2026-12-15T22:05:00.000",
            },
          ],
        },
      },
      <String, dynamic>{
        "sessionId": "",
        "title": "",
        "updatedAt": "2026-12-10T11:00:00.000",
        "items": <String, dynamic>{
          "files": <Map<String, dynamic>>[
            <String, dynamic>{
              "name": "体检报告.pdf",
              "size": 502400,
              "updatedAt": "2026-12-10T11:00:00.000",
            },
          ],
        },
      },
    ],
  };
}

/// 模拟系统状态栏（时间 + 信号/WiFi/电池），压在整页内容之上：
/// 用来直观说明「内容顶到物理屏幕最顶端、状态栏下方不是空条」。
class _StatusBarMock extends StatelessWidget {
  const _StatusBarMock({required this.dark});

  final bool dark;

  @override
  Widget build(BuildContext context) {
    final Color fg = dark ? const Color(0xFFF2F2F4) : const Color(0xFF111112);
    return SizedBox(
      height: MediaQuery.paddingOf(context).top,
      child: Padding(
        padding: const EdgeInsets.only(left: 32, right: 24, top: 6),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: <Widget>[
            Text(
              "9:41",
              style: TextStyle(
                color: fg,
                fontSize: 16,
                fontWeight: FontWeight.w700,
                letterSpacing: -0.2,
              ),
            ),
            const Spacer(),
            Icon(Icons.signal_cellular_alt_rounded, size: 17, color: fg),
            const SizedBox(width: 5),
            Icon(Icons.wifi_rounded, size: 17, color: fg),
            const SizedBox(width: 5),
            Icon(Icons.battery_full_rounded, size: 22, color: fg),
          ],
        ),
      ),
    );
  }
}

/// 与主壳 [_buildBottomBar] 同款的玻璃胶囊底栏（4 tab，高亮当前 tab）。
class _GlassBottomBarPreview extends StatelessWidget {
  const _GlassBottomBarPreview({required this.selectedIndex});

  final int selectedIndex;

  static const double height = 60;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(30),
      child: BackdropFilter(
        filter: ui.ImageFilter.blur(sigmaX: 28, sigmaY: 28),
        child: Container(
          height: height,
          padding: const EdgeInsets.symmetric(horizontal: 2),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(30),
            gradient: const LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: <Color>[
                Color(0xDB161616),
                Color(0xEB101010),
              ],
            ),
          ),
          child: Row(
            children: <Widget>[
              for (int i = 0; i < 4; i++)
                Expanded(
                  child: Center(
                    child: MobileLineIcon(
                      kind: MobileLineIconKind.values[i],
                      size: 22,
                      color: i == selectedIndex
                          ? const Color(0xFFE8E9EE)
                          : const Color(0xFF737782),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 统一预览壳（与主壳 `_wrapNonChatTab` 同构）：整页从物理顶端铺满 +
/// 主壳同款悬浮顶栏 [MobileTabTopBar] + 模拟状态栏 + 玻璃底栏。
/// 顶部渐隐与默认内容起点已由真实页面内部承担（MobileTabFade + 列表 padding）。
class _TabShotShell extends StatelessWidget {
  const _TabShotShell({
    required this.dark,
    required this.selectedIndex,
    required this.avatarKey,
    required this.content,
  });

  final bool dark;
  final int selectedIndex;
  final Key avatarKey;
  final Widget content;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = dark ? MobilePalette.dark : MobilePalette.light;
    final double bottomInset = MediaQuery.paddingOf(context).bottom;

    return ColoredBox(
      color: p.background,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          // 1) 整页内容（底部给玻璃底栏留 76，与主壳一致）。
          Padding(
            padding: const EdgeInsets.only(bottom: 76),
            child: content,
          ),
          // 2) 主壳统一悬浮顶栏（菜单圆框 + 数字人头像/名字胶囊），无底色横条。
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            child: MobileTabTopBar(
              agentName: "king",
              avatarKey: avatarKey,
              onOpenSidebar: () {},
              onOpenAgent: () {},
            ),
          ),
          // 3) 模拟系统状态栏（实际由系统绘制在应用内容之上）。
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            child: IgnorePointer(child: _StatusBarMock(dark: dark)),
          ),
          // 4) 玻璃胶囊底栏：左右 10、距底 = 安全区 + 9，高 60、圆角 30。
          Positioned(
            left: 10,
            right: 10,
            bottom: bottomInset + 9,
            height: _GlassBottomBarPreview.height,
            child: _GlassBottomBarPreview(selectedIndex: selectedIndex),
          ),
        ],
      ),
    );
  }
}

Future<void> _shoot(
  WidgetTester tester, {
  required String tab, // schedule | dynamics | library
  bool dark = true,
}) async {
  AgentNameStore.instance.name.value = "king";
  const Size physical = Size(1170, 2532);
  const double dpr = 3.0;
  tester.view.physicalSize = physical;
  tester.view.devicePixelRatio = dpr;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  final double screenW = physical.width / dpr;
  final double screenH = physical.height / dpr;

  late final Widget content;
  late final int selectedIndex;
  late final Key avatarKey;

  switch (tab) {
    case "schedule":
      selectedIndex = 1;
      avatarKey = const ValueKey<String>("mobile-dh-schedule-top");
      content = MobileSchedulePage(
        scheduleApi: ScheduleApiClient(
          baseUrl: "http://localhost:3000",
          client: _MockJsonHttp(<String, dynamic>{
            "ok": true,
            "board": _sampleBoard(),
          }),
        ),
        sessionId: "preview-actor",
        agentName: "king",
        now: () => DateTime(2026, 12, 19, 16, 42),
        enableAutoRotate: false,
        onGoToChat: () {},
      );
      break;
    case "dynamics":
      selectedIndex = 2;
      avatarKey = const ValueKey<String>("mobile-dh-dynamics-top");
      content = MobileDynamicsPage(
        client: _MockJsonHttp(_sampleDynamicsBody()),
        isActive: () => true,
        onGoToChat: () {},
      );
      break;
    case "library":
    default:
      selectedIndex = 3;
      avatarKey = const ValueKey<String>("mobile-dh-library-top");
      content = MobileLibraryPage(
        client: _MockJsonHttp(_sampleLibraryBody()),
      );
      break;
  }

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor:
          dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8),
    ),
    home: RepaintBoundary(
      key: const ValueKey<String>("tab_top_align_shot"),
      // Material 祖先：日程页与模拟状态栏的 Text 需要默认文字样式（否则落
      // 到测试环境的黄下划线/Ahem 兜底字形）。
      child: Material(
        color: Colors.transparent,
        child: SizedBox(
          width: screenW,
          height: screenH,
          child: _TabShotShell(
            dark: dark,
            selectedIndex: selectedIndex,
            avatarKey: avatarKey,
            content: content,
          ),
        ),
      ),
    ),
  ));
  // 等缓存读盘兜底（1s）与 mock 回包都完成。
  await tester.pump(const Duration(seconds: 3));
  await tester.pumpAndSettle();

  const Key shotKey = ValueKey<String>("tab_top_align_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: dpr);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/tab_top_align_${tab}_${dark ? "dark" : "light"}.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    DigitalHumanRtcView.globallyEnabled = false;
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  testWidgets("render tab top align schedule dark", (WidgetTester tester) async {
    await _shoot(tester, tab: "schedule");
  });
  testWidgets("render tab top align dynamics dark", (WidgetTester tester) async {
    await _shoot(tester, tab: "dynamics");
  });
  testWidgets("render tab top align library dark", (WidgetTester tester) async {
    await _shoot(tester, tab: "library");
  });
}