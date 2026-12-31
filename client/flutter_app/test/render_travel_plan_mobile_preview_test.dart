// 手机端「行程计划」界面（TravelPlanMobilePage）真实应用渲染图：
//   flutter test test/render_travel_plan_mobile_preview_test.dart
// 输出 test/goldens/travel_plan_mobile_*.png（1170x2532，390x844 @3x）。
// 只读真实页面组件；示例行程用真实图（server/data/travel-media 本地实拍），
// 图片下载经 MediaDiskCache.debugFetch 注入本地字节，其余不 mock 任何 UI。
library;

import "dart:async";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:nextbot/features/chat/travel_plan_models.dart";
import "package:nextbot/features/chat/travel_plan_mobile_page.dart";

/// 页面内常驻挂载了离线地图面板（flutter_map），其瓦片缓存初始化会读
/// getApplicationCachePath —— 测试用临时目录补齐这个平台通道。
class _PreviewPathProvider extends PathProviderPlatform {
  _PreviewPathProvider() : directory = Directory.systemTemp.createTempSync("nextbot-travel-preview-");
  final Directory directory;

  @override
  Future<String?> getTemporaryPath() async => directory.path;
  @override
  Future<String?> getApplicationSupportPath() async => directory.path;
  @override
  Future<String?> getApplicationDocumentsPath() async => directory.path;
  @override
  Future<String?> getApplicationCachePath() async => directory.path;
  @override
  Future<String?> getDownloadsPath() async => directory.path;
}

/// 有界等待动画/路由转场落地（不用 pumpAndSettle：地图面板的瓦片重试
/// 会持续产生微任务，pumpAndSettle 不会收敛）。
Future<void> _settle(WidgetTester tester, {int rounds = 10}) async {
  for (int i = 0; i < rounds; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

const String _mediaRoot =
    "E:/ws-project/NextBot/server/data/travel-media/assets";

/// 示例行程用图：URL → 本地真实实拍文件（均为 travel-media 资产）。
const Map<String, String> _imageFiles = <String, String>{
  "http://preview.local/media/wfl_cover.jpg":
      "$_mediaRoot/destcover贵州兴义-d2154f90/1792540801840-d78d3921.jpg",
  "http://preview.local/media/wfl_2.jpg":
      "$_mediaRoot/poi-062dd677d9e4/05a075315d7cf35c.jpg",
  "http://preview.local/media/wfl_lotus.jpg":
      "$_mediaRoot/poi-0e9563ba5717/cfa3242e15774ecb.jpg",
  "http://preview.local/media/nahui.jpg":
      "$_mediaRoot/poi-06634954c9a6/9a96fbb7abd1528b.jpg",
  "http://preview.local/media/wfh.jpg":
      "$_mediaRoot/poi-00443cb0e5a6/8465df7f85183049.jpg",
  "http://preview.local/media/tea.jpg":
      "$_mediaRoot/poi-017a87532d74/f6979862ef31ab51.jpg",
  "http://preview.local/media/ancient.jpg":
      "$_mediaRoot/poi-01465896c382/fa33c9b73ff809e6.jpg",
  "http://preview.local/media/pool.jpg":
      "$_mediaRoot/poi-00d78585169e/84d399256b0b5990.jpg",
  "http://preview.local/media/food.jpg":
      "$_mediaRoot/poi-0604e5f2700f/92b03a4f93dc994a.jpg",
};

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
      r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

Map<String, dynamic> _item(
  String id,
  String name, {
  String type = "attraction",
  required String startTime,
  required String endTime,
  int? visitDuration,
  double? lat,
  double? lng,
  String address = "",
  String priceInfo = "",
  String description = "",
  List<String> tips = const <String>[],
  List<String> images = const <String>[],
  Map<String, dynamic>? transportFromPrev,
  bool anchor = false,
  double? rating,
  String openingHours = "",
}) {
  return <String, dynamic>{
    "itemId": id,
    "type": type,
    "name": name,
    "startTime": startTime,
    "endTime": endTime,
    if (visitDuration != null) "visitDuration": visitDuration,
    "latitude": lat,
    "longitude": lng,
    "address": address,
    "priceInfo": priceInfo,
    "description": description,
    "tips": tips,
    "images": images,
    if (transportFromPrev != null) "transportFromPrev": transportFromPrev,
    "anchor": anchor,
    if (rating != null) "rating": rating,
    if (openingHours.isNotEmpty) "openingHours": openingHours,
  };
}

Map<String, dynamic> _samplePlanRaw() {
  return <String, dynamic>{
    "title": "兴义 · 4 天 3 晚 峰林与峡谷",
    "destination": "兴义",
    "startDate": "2027-01-01",
    "endDate": "2027-01-04",
    "intro": "把万峰林、马岭河峡谷和万峰湖串成一条不赶路的黔西南小环线。",
    "coverImage": "http://preview.local/media/wfl_cover.jpg",
    "weather": "多云 8~16°",
    "center": <String, dynamic>{"latitude": 25.09, "longitude": 104.9},
    "dataQuality": "real",
    "version": 3,
    "days": <Map<String, dynamic>>[
      <String, dynamic>{
        "date": "2027-01-01",
        "items": <Map<String, dynamic>>[
          _item(
            "d1-s1",
            "万峰林景区",
            startTime: "09:00",
            endTime: "11:30",
            visitDuration: 150,

            address: "黔西南州兴义市万峰林街道",
            priceInfo: "¥80/人",
            description:
                "两万多座峰丛铺在坝子四周，稻田和布依村寨夹在峰林之间，是兴义最不能错过的一站。",
            tips: <String>[
              "东峰林观景台看八卦田最清楚，上午顺光",
              "景区观光车 40 元/人，体力好也可以走绿道",
            ],
            images: <String>[
              "http://preview.local/media/wfl_cover.jpg",
              "http://preview.local/media/wfl_2.jpg",
              "http://preview.local/media/wfl_lotus.jpg",
            ],
            rating: 4.6,
            openingHours: "08:00-18:00",
          ),
          _item(
            "d1-s2",
            "纳灰村 · 八卦田",
            startTime: "11:45",
            endTime: "13:00",
            visitDuration: 75,

            address: "万峰林街道纳灰村",
            priceInfo: "免费",
            description:
                "站在观景台往下看，田埂天然围出一圈八卦形，村里还留着一水儿的灰瓦木楼。",
            tips: <String>["村口有布依八大碗，午饭可以在这里解决"],
            images: <String>["http://preview.local/media/nahui.jpg"],
            transportFromPrev: <String, dynamic>{
              "mode": "步行",
              "durationMin": 15,
              "distanceKm": 0.9,
            },
            rating: 4.4,
          ),
          _item(
            "d1-s3",
            "万峰湖",
            startTime: "14:30",
            endTime: "17:00",
            visitDuration: 150,

            address: "兴义市万峰湖镇",
            priceInfo: "¥60/人",
            description:
                "高原上的大湖，坐船穿过湖湾时两岸还是喀斯特峰丛，傍晚湖面反光最好看。",
            tips: <String>["游船约 60 分钟，风大注意加件外套"],
            images: <String>["http://preview.local/media/wfh.jpg"],
            transportFromPrev: <String, dynamic>{
              "mode": "打车",
              "durationMin": 35,
              "distanceKm": 24.6,
            },
            rating: 4.3,
          ),
        ],
      },
      <String, dynamic>{
        "date": "2027-01-02",
        "items": <Map<String, dynamic>>[
          _item(
            "d2-s1",
            "马岭河峡谷",
            startTime: "08:30",
            endTime: "11:30",
            visitDuration: 180,

            address: "兴义市马岭镇马岭河峡谷景区",
            priceInfo: "¥80/人",
            description:
                "十几公里长的地缝峡谷，两侧瀑布顺着岩壁往下挂，谷底走一圈清凉又出片。",
            tips: <String>[
              "谷底湿滑，穿防滑鞋",
              "丰水期瀑布更壮观，冬季水小但人少",
            ],
            images: <String>[
              "http://preview.local/media/wfh.jpg",
              "http://preview.local/media/wfl_2.jpg",
            ],
            rating: 4.5,
            openingHours: "08:00-17:30",
          ),
          _item(
            "d2-s2",
            "贵州醇景区",
            startTime: "14:00",
            endTime: "16:30",
            visitDuration: 150,

            address: "兴义市贵州醇酒业园区",
            priceInfo: "¥50/人",
            description:
                "老酒厂改的园区，茶山、花田和喀斯特峰林连成一片，适合慢慢走。",
            tips: <String>["园区里可以品酒、参观酿酒车间"],
            images: <String>["http://preview.local/media/tea.jpg"],
            transportFromPrev: <String, dynamic>{
              "mode": "打车",
              "durationMin": 22,
              "distanceKm": 11.8,
            },
            rating: 4.2,
          ),
          _item(
            "d2-s3",
            "兴义街心花园",
            type: "other",
            startTime: "17:30",
            endTime: "19:30",
            visitDuration: 120,

            address: "兴义市黄草街道街心花园",
            priceInfo: "¥45/人",
            description:
                "兴义老城的夜市中心，鸡肉汤圆、刷把头、杠子面在这条街都能吃到。",
            tips: <String>["晚上七点后小吃摊最齐"],
            images: <String>["http://preview.local/media/food.jpg"],
            transportFromPrev: <String, dynamic>{
              "mode": "打车",
              "durationMin": 18,
              "distanceKm": 6.4,
            },
            rating: 4.1,
          ),
        ],
      },
      <String, dynamic>{
        "date": "2027-01-03",
        "items": <Map<String, dynamic>>[
          _item(
            "d3-s1",
            "南龙布依古寨",
            startTime: "09:30",
            endTime: "12:00",
            visitDuration: 150,

            address: "兴义市万屯镇南龙古寨",
            priceInfo: "¥30/人",
            description: "整座寨子都是木结构吊脚楼，几乎没有商业街，安安静静走一圈很舒服。",
            tips: <String>["寨子里的土布和蜡染可以现场看做法"],
            images: <String>["http://preview.local/media/ancient.jpg"],
            rating: 4.3,
          ),
          _item(
            "d3-s2",
            "吉隆堡度假村",
            startTime: "14:00",
            endTime: "16:30",
            visitDuration: 150,

            address: "兴义市万峰林街道吉隆堡",
            priceInfo: "¥60/人",
            description: "建在湖边的欧式城堡，湖面和城堡倒影是这里的招牌画面。",
            tips: <String>["城堡前的湖湾适合拍倒影"],
            images: <String>[
              "http://preview.local/media/pool.jpg",
              "http://preview.local/media/ancient.jpg",
            ],
            transportFromPrev: <String, dynamic>{
              "mode": "打车",
              "durationMin": 40,
              "distanceKm": 26.3,
            },
            rating: 4.0,
          ),
        ],
      },
    ],
    "pois": <Map<String, dynamic>>[
      <String, dynamic>{
        "name": "泥凼石林",
        "type": "attraction",
        "latitude": 24.8551,
        "longitude": 104.8632,
        "address": "兴义市泥凼镇",
      },
      <String, dynamic>{
        "name": "雨补鲁天坑",
        "type": "attraction",
        "latitude": 25.2033,
        "longitude": 104.9122,
        "address": "兴义市清水河镇雨补鲁村",
      },
      <String, dynamic>{
        "name": "万峰林骑行绿道",
        "type": "attraction",
        "latitude": 25.0115,
        "longitude": 104.919,
        "address": "万峰林街道",
      },
    ],
    "packing": <String>["防滑鞋", "外套", "充电宝"],
    "preferences": <String>["不赶早", "多拍照", "少爬坡"],
  };
}

Future<void> _capture(
  WidgetTester tester, {
  required String name,
  Key key = const ValueKey<String>("travel_plan_shot"),
}) async {
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(key));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/travel_plan_mobile_$name.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

/// 先把全部实拍图经真实媒体缓存链路落盘。
///
/// 必须在 pumpWidget 之前、runAsync 内做：CachedMediaImage 在 fake-async
/// 测试区里发起的下载 future 不会真正跑完，之后再去等它就会挂死。
Future<void> _warmImagesToDisk(WidgetTester tester) async {
  await tester.runAsync(() async {
    for (final String url in _imageFiles.keys) {
      await MediaDiskCache.instance.fileFor(url);
    }
  });
}

/// 等页面里的 CachedMediaImage（Image.file + cacheWidth=1170）把实拍解码完。
///
/// 这些图片的加载 future 是在 fake-async 测试区里发起的：真实 IO/解码回调
/// 落地后要靠 pump 冲掉微任务，所以在 runAsync 里交替「真实等待 + pump」。
Future<void> _pumpUntilImagesDecoded(WidgetTester tester) async {
  await tester.runAsync(() async {
    for (int i = 0; i < 40; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 40));
      await tester.pump();
    }
  });
  await tester.pump();
}
ThemeData _previewTheme() {
  final ThemeData base = ThemeData(
    brightness: Brightness.dark,
    fontFamily: "MiSans",
    scaffoldBackgroundColor: const Color(0xFF0B0C0E),
  );
  // FilledButton 等按钮文字走 textTheme.labelLarge：必须显式套上 MiSans，
  // 否则中文落到无 CJK 字形的默认字体上显示成方框。
  return base.copyWith(
    textTheme: base.textTheme.apply(fontFamily: "MiSans"),
    primaryTextTheme: base.primaryTextTheme.apply(fontFamily: "MiSans"),
  );
}

Future<void> _pumpPage(WidgetTester tester, TravelPlanData plan) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);
  await _warmImagesToDisk(tester);
  await tester.pumpWidget(
    RepaintBoundary(
      key: const ValueKey<String>("travel_plan_shot"),
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: _previewTheme(),
        home: TravelPlanMobilePage(plan: plan),
      ),
    ),
  );
  await tester.pump();
  await _pumpUntilImagesDecoded(tester);
  await _settle(tester);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = _PreviewPathProvider();
    await _loadFonts();
  });

  setUp(() async {
    await MediaDiskCache.instance.clearForTest();
    MediaDiskCache.debugFetch = (Uri uri, Map<String, String>? headers) async {
      final String? path = _imageFiles[uri.toString()];
      if (path == null) {
        return http.Response("not found", 404, request: null);
      }
      final File f = File(path);
      if (!f.existsSync()) {
        return http.Response("missing", 404);
      }
      return http.Response.bytes(
        f.readAsBytesSync(),
        200,
        headers: <String, String>{"content-type": "image/jpeg"},
      );
    };
  });

  testWidgets("render travel plan mobile home", (WidgetTester tester) async {
    final TravelPlanData plan =
        TravelPlanData.fromPlanJson(_samplePlanRaw());
    await _pumpPage(tester, plan);
    // 让 FileImage 的真实解码在 runAsync 里落地
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump();
    await _capture(tester, name: "home");
  });

  testWidgets("render travel plan mobile sheet", (WidgetTester tester) async {
    final TravelPlanData plan =
        TravelPlanData.fromPlanJson(_samplePlanRaw());
    await _pumpPage(tester, plan);
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump();
    await tester.tap(find.text("看全程").hitTestable().first);
    await _settle(tester);
    await _capture(tester, name: "sheet");
  });

  testWidgets("render travel plan mobile detail", (WidgetTester tester) async {
    final TravelPlanData plan =
        TravelPlanData.fromPlanJson(_samplePlanRaw());
    await _pumpPage(tester, plan);
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump();
    await tester.tap(find.text("万峰林景区").first);
    await _settle(tester);
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump();
    await _capture(tester, name: "detail");
  });

  testWidgets("render travel plan mobile day2", (WidgetTester tester) async {
    final TravelPlanData plan =
        TravelPlanData.fromPlanJson(_samplePlanRaw());
    await _pumpPage(tester, plan);
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump();
    await tester.tap(find.text("看全程").hitTestable().first);
    await _settle(tester);
    // 选 Day 2：_AllDaySheet.onPick 会先关抽屉再切天
    await tester.tap(find.text("Day 2"));
    await _settle(tester);
    await _pumpUntilImagesDecoded(tester);
    await _settle(tester);
    await _capture(tester, name: "day2");
  });
}










