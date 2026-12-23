// 手机端购物卡 V4 · 候选推荐货架（2 列网格 · 浏览感 + 轻松选择）预览渲染：
//   flutter test test/render_shopping_v4_preview_test.dart
// 输出 test/goldens/shop_v4_*.png（1170x2532，390x844 @3x）。
//
// 说明：
//   · 候选模块在 lib/features/chat/shopping/shop_cards_v4.dart，复用 shop_cards_v3.dart 的 token；
//   · 商品图/二维码用上次实测抓到的真实苏宁素材；
//   · 页面壳（状态栏 / 头像 / 气泡 / 输入栏）按 MobileChatPage 的配色与字号简化复刻。
library;

import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:nextbot/features/chat/shopping/shop_cards_v3.dart";
import "package:nextbot/features/chat/shopping/shop_cards_v4.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";

class _ScenePathProvider extends TempPathProviderPlatform {
  @override
  Future<String?> getApplicationCachePath() async => directory.path;
}

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons =
      File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
        Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

Future<void> _save(WidgetTester tester, String name) async {
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(const ValueKey<String>("shot")),
    );
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$name").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

// ── 真实抓取素材 ──
const String _dataImages =
    r"C:\Users\Administrator\AppData\Roaming\Nextbot\data\images";
const String _run2 = "probe-mobile-shopping-mxys4fa7";
const String _run1 = "probe-mobile-shopping-mxys3h7l";
const Map<String, String> _imgFiles = <String, String>{
  "https://img.suning.com/v2/p1.webp": "$_run2/1797948646289-b13108d8.webp",
  "https://img.suning.com/v2/p2.webp": "$_run2/1797948646285-d9b4805c.webp",
  "https://img.suning.com/v2/p3.webp": "$_run2/1797948646478-c15e5cb3.webp",
  "https://img.suning.com/v2/p4.webp": "$_run2/1797948646403-50cd395a.webp",
  "https://img.suning.com/v2/p5.webp": "$_run2/1797948646516-db477283.webp",
  "https://img.suning.com/v2/qr_pdd.png": "$_run1/1797948482204-96cf8ade.png",
  "https://img.suning.com/v2/qr_jd.png": "$_run1/1797948482127-3e94be9d.png",
};

Uint8List? _readIfExists(String path) {
  final File f = File(path);
  return f.existsSync() ? f.readAsBytesSync() : null;
}

Future<Uint8List> _placeholderPng() async {
  final ui.PictureRecorder r = ui.PictureRecorder();
  final Canvas c = Canvas(r);
  c.drawRect(
      const Rect.fromLTWH(0, 0, 64, 64), Paint()..color = const Color(0xFFE3E7EC));
  final ui.Image img = await r.endRecording().toImage(64, 64);
  final ByteData? d = await img.toByteData(format: ui.ImageByteFormat.png);
  img.dispose();
  return d!.buffer.asUint8List();
}

// ── 预览数据（真实苏宁抓取素材组装） ──
List<ShopV3CandidateItem> _items({int count = 4}) {
  final List<ShopV3CandidateItem> all = <ShopV3CandidateItem>[
    ShopV3CandidateItem(
      title: "小米充电宝10000大容量22.5W黑色自带线轻薄小巧便携快充移动电源",
      price: 69,
      platform: "suning",
      platformLabel: "苏宁易购",
      shop: "小米苏宁自营旗舰店",
      image: "https://img.suning.com/v2/p1.webp",
      url: "https://product.suning.com/0070977076/12453905288.html",
      badge: "最低价",
      fetchedAtLabel: "22:10",
    ),
    ShopV3CandidateItem(
      title: "小米自带线充电宝 20000mAh 22.5W 浅灰色 双向快充移动电源",
      price: 95.9,
      platform: "suning",
      platformLabel: "苏宁易购",
      shop: "小米苏宁自营旗舰店",
      image: "https://img.suning.com/v2/p2.webp",
      url: "https://product.suning.com/0070977076/12453911720.html",
      badge: "最合适",
      fetchedAtLabel: "22:10",
    ),
    ShopV3CandidateItem(
      title: "小米自带线充电宝10000 33W浅咖色双向快充超薄便携小巧迷你超移动电源",
      price: 109,
      originalPrice: 129,
      platform: "suning",
      platformLabel: "苏宁易购",
      shop: "小米苏宁自营旗舰店",
      image: "https://img.suning.com/v2/p3.webp",
      url: "https://product.suning.com/0070977076/12453905295.html",
      fetchedAtLabel: "22:10",
    ),
    ShopV3CandidateItem(
      title: "小米磁吸自带线充电宝 10000毫安 33W 白色 无线磁吸移动电源",
      price: 159,
      platform: "suning",
      platformLabel: "苏宁易购",
      shop: "小米苏宁自营旗舰店",
      image: "https://img.suning.com/v2/p4.webp",
      url: "https://product.suning.com/0070977076/12453905310.html",
      fetchedAtLabel: "22:10",
    ),
  ];
  return all.take(count).toList();
}

// ── 手机壳复刻（配色/字号对齐 MobileChatPage） ──
class _Phone extends StatelessWidget {
  const _Phone({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Material(
      color: p.background,
      child: Stack(
        children: <Widget>[
          Positioned.fill(child: child),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: IgnorePointer(
              child: Center(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Container(
                    width: 134,
                    height: 5,
                    decoration: BoxDecoration(
                      color: p.textPrimary.withValues(alpha: 0.85),
                      borderRadius: BorderRadius.circular(3),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar({required this.time});

  final String time;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Color fg = p.textPrimary;
    return SizedBox(
      height: 44,
      child: Padding(
        padding: const EdgeInsets.only(left: 28, right: 24, top: 8),
        child: Row(
          children: <Widget>[
            Text(
              time,
              style: TextStyle(
                color: fg,
                fontSize: 15.5,
                fontWeight: FontWeight.w700,
                letterSpacing: -0.2,
              ),
            ),
            const Spacer(),
            Icon(Icons.signal_cellular_alt_rounded, size: 15, color: fg),
            const SizedBox(width: 5),
            Icon(Icons.wifi_rounded, size: 15, color: fg),
            const SizedBox(width: 5),
            Icon(Icons.battery_full_rounded, size: 20, color: fg),
          ],
        ),
      ),
    );
  }
}

class _ChatHeader extends StatelessWidget {
  const _ChatHeader();

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final ShopV3Tokens t = ShopV3Tokens.of(context);
    return SizedBox(
      height: 66,
      child: Stack(
        clipBehavior: Clip.none,
        children: <Widget>[
          Align(
            alignment: Alignment.topCenter,
            child: Container(
              width: 52,
              height: 52,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: p.assistantBubble,
                border: Border.all(color: t.cardBorder),
              ),
              child: Icon(Icons.auto_awesome_rounded,
                  size: 20, color: p.textSecondary),
            ),
          ),
          Align(
            alignment: Alignment.topCenter,
            child: Padding(
              padding: const EdgeInsets.only(top: 41),
              child: Container(
                height: 24,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                decoration: BoxDecoration(
                  color: p.assistantBubble,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(color: t.cardBorder),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      "小北",
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: p.textPrimary,
                        height: 1.1,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          Positioned(
            left: 16,
            top: 2,
            child: Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: p.surface,
                border: Border.all(color: t.cardBorder),
              ),
              child: Icon(Icons.menu_rounded, size: 18, color: p.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}

class _Composer extends StatelessWidget {
  const _Composer();

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final ShopV3Tokens t = ShopV3Tokens.of(context);
    Widget circle(IconData icon) => Container(
          width: 34,
          height: 34,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            border: Border.all(color: t.secondaryBtnBorder),
          ),
          child: Icon(icon, size: 18, color: p.textPrimary),
        );
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 0),
      child: Container(
        height: 54,
        padding: const EdgeInsets.symmetric(horizontal: 14),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(28),
          border: Border.all(color: t.cardBorder),
        ),
        child: Row(
          children: <Widget>[
            Icon(Icons.photo_camera_outlined, size: 22, color: p.textPrimary),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                "发消息…",
                style: TextStyle(fontSize: 15, color: p.textMuted),
              ),
            ),
            circle(Icons.graphic_eq_rounded),
            const SizedBox(width: 8),
            circle(Icons.add_rounded),
          ],
        ),
      ),
    );
  }
}

class _UserBubble extends StatelessWidget {
  const _UserBubble(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Align(
      alignment: Alignment.centerRight,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 282),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 10),
          decoration: BoxDecoration(
            color: p.userBubble,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Text(
            text,
            style: TextStyle(
              fontSize: 15,
              height: 1.42,
              fontWeight: FontWeight.w500,
              color: p.userBubbleText,
            ),
          ),
        ),
      ),
    );
  }
}

class _AssistantBubble extends StatelessWidget {
  const _AssistantBubble(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Align(
      alignment: Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 290),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 10),
          decoration: BoxDecoration(
            color: p.assistantBubble,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Text(
            text,
            style: TextStyle(
              fontSize: 15,
              height: 1.42,
              fontWeight: FontWeight.w500,
              color: p.assistantBubbleText,
            ),
          ),
        ),
      ),
    );
  }
}

/// 聊天场景：状态栏 + 头 + 消息流 + 输入栏 + Home 条。
class _ChatScene extends StatelessWidget {
  const _ChatScene({required this.children, this.scrollOffset = 0});

  final List<Widget> children;
  final double scrollOffset;

  @override
  Widget build(BuildContext context) {
    return _Phone(
      child: Column(
        children: <Widget>[
          const _StatusBar(time: "22:35"),
          const _ChatHeader(),
          Expanded(
            child: SingleChildScrollView(
              controller: ScrollController(initialScrollOffset: scrollOffset),
              physics: const NeverScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: children,
              ),
            ),
          ),
          const _Composer(),
          const SizedBox(height: 22),
        ],
      ),
    );
  }
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = _ScenePathProvider();
    await _loadFonts();
    final Uint8List placeholder = await _placeholderPng();
    MediaDiskCache.debugFetch = (Uri uri, Map<String, String>? headers) async {
      final String? rel = _imgFiles[uri.toString()];
      final Uint8List? bytes = rel == null
          ? null
          : _readIfExists("$_dataImages\\${rel.replaceAll("/", "\\")}");
      return http.Response.bytes(bytes ?? placeholder, 200,
          headers: <String, String>{"content-type": "image/webp"});
    };
  });

  tearDownAll(() async {
    MediaDiskCache.debugFetch = null;
  });

  Future<void> pumpShot(WidgetTester tester, Widget app, String name) async {
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3.0;
    tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
    addTearDown(tester.view.reset);

    await tester.runAsync(() async {
      for (final String url in _imgFiles.keys) {
        await MediaDiskCache.instance.fileFor(url);
      }
    });

    await tester.pumpWidget(
      RepaintBoundary(
        key: const ValueKey<String>("shot"),
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: app.key == const ValueKey<String>("dark")
              ? MobileTheme.dark
              : MobileTheme.light,
          home: app,
        ),
      ),
    );
    for (int i = 0; i < 10; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 160)));
      await tester.pump(const Duration(milliseconds: 140));
    }
    await _save(tester, name);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(const Duration(seconds: 2));
  }

  Widget themed({required bool dark, required Widget child}) =>
      KeyedSubtree(key: ValueKey<String>(dark ? "dark" : "light"), child: child);

  Widget shelfChildren({required bool partial, int? selected}) {
    return Builder(builder: (BuildContext c) {
      final ShopV3Tokens t = ShopV3Tokens.of(c);
      final List<ShopV3CandidateItem> items =
          _items(count: partial ? 2 : (selected != null ? 4 : 4));
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          const _UserBubble("帮我搜一下 小米充电宝 10000mAh，列几个候选给我挑。"),
          const SizedBox(height: 8),
          _AssistantBubble(
            partial
                ? "先拿苏宁的报价挑着，京东还在比价，拼多多登录后我顺手补上。"
                : (selected != null
                    ? "苏宁这 4 款都不错，我帮你把 20000mAh 那款标成已选，不合适再点别的。"
                    : "苏宁上挑到 4 款，按价格从低到高排好了，点开就能看详情。"),
          ),
          const SizedBox(height: 12),
          ShopV4CandidatesGrid(
            tokens: t,
            items: items,
            pending: partial
                ? const <ShopV4PendingSlot>[
                    ShopV4PendingSlot(platform: "jd", label: "京东", state: "loading"),
                    ShopV4PendingSlot(platform: "pdd", label: "拼多多", state: "needLogin"),
                  ]
                : const <ShopV4PendingSlot>[],
            headline: partial ? "已出 1 家 · 2 款候选" : "4 款候选 · 价格从低到高",
            statusLine: partial ? "京东正在比价，拼多多还没登录…" : null,
            busy: partial,
            refreshLabel: partial ? null : "换一批",
            footerNote: partial
                ? "实时抓取 22:10 · 到齐后自动更新"
                : "实时抓取 22:10 · 以下单结算页为准",
            loginHint: partial ? "先看别家" : null,
            selectedIndex: selected,
            onRefresh: () {},
            onDetail: (_) {},
            onSelect: (_) {},
            onPendingTap: (_) {},
          ),
          if (selected != null) ...<Widget>[
            const SizedBox(height: 12),
            ShopV4SelectionBar(
              tokens: t,
              item: items[selected],
              onClear: () {},
              onCheckout: () {},
            ),
          ],
        ],
      );
    });
  }

  testWidgets("V4 候选货架 · 浅色", (WidgetTester tester) async {
    await pumpShot(
      tester,
      themed(dark: false, child: _ChatScene(children: <Widget>[shelfChildren(partial: false)])),
      "shop_v4_candidates_light.png",
    );
  });

  testWidgets("V4 候选货架 · 深色", (WidgetTester tester) async {
    await pumpShot(
      tester,
      themed(dark: true, child: _ChatScene(children: <Widget>[shelfChildren(partial: false)])),
      "shop_v4_candidates_dark.png",
    );
  });

  testWidgets("V4 候选货架 · 比价中（部分结果）· 深色", (WidgetTester tester) async {
    await pumpShot(
      tester,
      themed(dark: true, child: _ChatScene(children: <Widget>[shelfChildren(partial: true)])),
      "shop_v4_candidates_partial_dark.png",
    );
  });

  testWidgets("V4 候选货架 · 已选一款 · 深色", (WidgetTester tester) async {
    await pumpShot(
      tester,
      themed(
        dark: true,
        child: _ChatScene(
          scrollOffset: 292,
          children: <Widget>[shelfChildren(partial: false, selected: 1)],
        ),
      ),
      "shop_v4_candidates_selected_dark.png",
    );
  });
}
