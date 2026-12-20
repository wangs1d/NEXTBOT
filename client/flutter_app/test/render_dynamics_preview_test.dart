// 动态页 v9 真实应用渲染图（golden 截图）：
//   flutter test test/render_dynamics_preview_test.dart --update-goldens
// 输出 test/goldens/dynamics_v9_*.png（1170x2532，390x844 @3x）。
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
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_dynamics_page.dart";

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

class _MockDynamicsHttp extends http.BaseClient {
  _MockDynamicsHttp(this.body);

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

Map<String, dynamic> _sampleBody() {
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

Future<void> _shoot(WidgetTester tester, {required bool dark}) async {
  AgentNameStore.instance.name.value = "king";
  tester.view.physicalSize = const Size(1170, 3300);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: const ValueKey<String>("dynamics_shot"),
      child: ColoredBox(
        color: dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8),
        child: Material(
          color: Colors.transparent,
          child: SafeArea(
            top: true,
            bottom: false,
            child: Padding(
              padding: const EdgeInsets.only(bottom: 76),
              child: MobileDynamicsPage(client: _MockDynamicsHttp(_sampleBody())),
            ),
          ),
        ),
      ),
    ),
  ));
  // 等缓存读盘兜底（1s）与 mock 回包都完成。
  await tester.pump(const Duration(seconds: 3));
  await tester.pumpAndSettle();

  const Key shotKey = ValueKey<String>("dynamics_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/dynamics_v9_${dark ? "dark" : "light"}.png")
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

  testWidgets("render dynamics dark default", (WidgetTester tester) async {
    await _shoot(tester, dark: true);
  });
  testWidgets("render dynamics light default", (WidgetTester tester) async {
    await _shoot(tester, dark: false);
  });
}