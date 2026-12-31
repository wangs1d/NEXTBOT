// 酒店卡与详情页 UI 设计稿预览（多方案对比，使用真实禾木数据 + 真实飞猪主图）。
//   flutter test test/render_hotel_design_concepts_test.dart
// 输出到 test/goldens/concepts/：
//   list_a_swipe_deck.png / list_b_group_rows.png / list_c_hybrid.png
//   detail_1_immersive.png / detail_2_booking_light.png / detail_3_magazine.png
library;

import "dart:convert";
import "dart:io";
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";

const String _cardPath = "E:/ws-project/NextBot/scratch/hemu-debug/hemu-card.json";
const String _imageDir = "E:/ws-project/NextBot/scratch/hemu-debug/images_png";

const Color _kBg = Color(0xFF0B0C0E);
const Color _kCard = Color(0xFF17191E);
const Color _kCard2 = Color(0xFF1F2229);
const Color _kText = Color(0xFFF1F2F4);
const Color _kSub = Color(0xFF9AA1AD);
const Color _kGreen = Color(0xFF3DDC97);
const Color _kOrange = Color(0xFFF6B24A);
const Color _kLine = Color(0x1FFFFFFF);

class _Hotel {
  _Hotel({
    required this.name,
    required this.bytes,
    required this.rating,
    required this.star,
    required this.address,
    required this.brandName,
    required this.decorationTime,
    required this.interestsPoi,
    required this.categoryLabel,
    required this.nightly,
    required this.latitude,
    required this.longitude,
  });

  final String name;
  final Uint8List bytes;
  final double? rating;
  final String star;
  final String address;
  final String brandName;
  final String decorationTime;
  final String interestsPoi;
  final String categoryLabel;
  final int? nightly;
  final double? latitude;
  final double? longitude;

  String get ratingText => rating != null && rating! > 0 ? "${rating!.toStringAsFixed(1)} 分" : "";

  String get decorationText {
    final String raw = decorationTime.trim();
    if (raw.isEmpty) return "";
    final RegExpMatch? m = RegExp(r"^(\d{4})(?:-(\d{1,2}))?").firstMatch(raw);
    if (m == null) return raw;
    final String mo = m.group(2) ?? "";
    return mo.isEmpty ? "${m.group(1)}年" : "${m.group(1)}年${int.parse(mo)}月";
  }
}

List<_Hotel> _loadHotels() {
  final Map<String, dynamic> raw =
      jsonDecode(File(_cardPath).readAsStringSync()) as Map<String, dynamic>;
  final List<dynamic> list =
      ((raw["extra"] as Map<String, dynamic>)["hotelSelect"] as Map<String, dynamic>)["hotels"]
          as List<dynamic>;
  final List<_Hotel> out = <_Hotel>[];
  for (int i = 0; i < list.length; i++) {
    final Map<String, dynamic> h = list[i] as Map<String, dynamic>;
    final File f = File("$_imageDir/${(i + 1).toString().padLeft(2, "0")}.png");
    out.add(_Hotel(
      name: h["name"]?.toString() ?? "",
      bytes: f.existsSync() ? f.readAsBytesSync() : Uint8List(0),
      rating: (h["rating"] as num?)?.toDouble(),
      star: h["star"]?.toString() ?? "",
      address: h["address"]?.toString() ?? "",
      brandName: h["brandName"]?.toString() ?? "",
      decorationTime: h["decorationTime"]?.toString() ?? "",
      interestsPoi: h["interestsPoi"]?.toString() ?? "",
      categoryLabel: h["categoryLabel"]?.toString() ?? "",
      nightly: (h["nightly"] as num?)?.round(),
      latitude: (h["latitude"] as num?)?.toDouble(),
      longitude: (h["longitude"] as num?)?.toDouble(),
    ));
  }
  return out;
}

String _yuan(num v) {
  final String s = v.round().toString();
  final StringBuffer b = StringBuffer();
  for (int i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 == 0) b.write(",");
    b.write(s[i]);
  }
  return "¥${b.toString()}";
}

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

class _PreviewPathProvider {}

Widget _img(_Hotel h, {double? width, double? height}) {
  return Image(
    image: MemoryImage(h.bytes),
    width: width,
    height: height,
    fit: BoxFit.cover,
    gaplessPlayback: true,
  );
}

Widget _theme({required Widget home, Color bg = _kBg, bool light = false}) {
  return MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      fontFamily: "MiSans",
      brightness: light ? Brightness.light : Brightness.dark,
      scaffoldBackgroundColor: bg,
      colorScheme: ColorScheme.fromSeed(
        seedColor: _kGreen,
        brightness: light ? Brightness.light : Brightness.dark,
      ),
    ),
    home: Scaffold(backgroundColor: bg, body: home),
  );
}

class _Chip extends StatelessWidget {
  const _Chip(this.text, {this.selected = false, this.dark = true});
  final String text;
  final bool selected;
  final bool dark;

  @override
  Widget build(BuildContext context) {
    final Color bg = selected
        ? _kGreen.withValues(alpha: .18)
        : (dark ? const Color(0xFF23262D) : const Color(0xFFECEEF2));
    final Color fg = selected ? _kGreen : (dark ? _kSub : const Color(0xFF5B6270));
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(999),
        border: selected ? Border.all(color: _kGreen.withValues(alpha: .45)) : null,
      ),
      child: Text(text, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: fg)),
    );
  }
}

Widget _contextBubble(String text, {bool light = false}) {
  return Container(
    width: double.infinity,
    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
    decoration: BoxDecoration(
      color: light ? const Color(0xFFE9ECF1) : const Color(0xFF1A1C20),
      borderRadius: BorderRadius.circular(14),
    ),
    child: Text(text,
        style: TextStyle(
            fontSize: 13, height: 1.45, color: light ? const Color(0xFF22252B) : const Color(0xFFEDEDED))),
  );
}

Widget _cardHeader({bool light = false, String title = "住哪 · 阿勒泰 禾木", String sub = "12月30日入住 · 12月31日退房 · 1 晚"}) {
  final Color fg = light ? const Color(0xFF16181C) : _kText;
  final Color subC = light ? const Color(0xFF6C7380) : _kSub;
  return Row(
    children: <Widget>[
      Container(
        width: 34,
        height: 34,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: _kGreen.withValues(alpha: .14),
          borderRadius: BorderRadius.circular(10),
        ),
        child: const Icon(Icons.hotel_rounded, size: 18, color: _kGreen),
      ),
      const SizedBox(width: 10),
      Expanded(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(title, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: fg)),
            const SizedBox(height: 2),
            Text(sub, style: TextStyle(fontSize: 11, color: subC)),
          ],
        ),
      ),
      Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        decoration: BoxDecoration(
          color: light ? const Color(0xFFEAF7F1) : _kGreen.withValues(alpha: .12),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const Icon(Icons.visibility_outlined, size: 11, color: _kGreen),
            const SizedBox(width: 3),
            const Text("仅查看", style: TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: _kGreen)),
          ],
        ),
      ),
    ],
  );
}

Widget _sectionTitle(String text, {String? trailing}) {
  return Row(
    children: <Widget>[
      Container(
        width: 3,
        height: 13,
        decoration: BoxDecoration(color: _kGreen, borderRadius: BorderRadius.circular(2)),
      ),
      const SizedBox(width: 6),
      Text(text, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800, color: _kText)),
      const Spacer(),
      if (trailing != null) Text(trailing, style: const TextStyle(fontSize: 11, color: _kSub)),
    ],
  );
}

/// 方案 A：一屏一张横滑大卡。
Widget _schemeAList(List<_Hotel> hs) {
  final _Hotel first = hs.first;
  final _Hotel second = hs[2];
  return SingleChildScrollView(
    padding: const EdgeInsets.fromLTRB(14, 16, 14, 20),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _contextBubble("阿勒泰禾木的住宿查到 ${hs.length} 家，分民宿/客栈和酒店，左右滑动看大图，点卡片进详情。"),
        const SizedBox(height: 10),
        Container(
          padding: const EdgeInsets.fromLTRB(14, 16, 0, 14),
          decoration: BoxDecoration(
            color: const Color(0xFF121418),
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: _kLine),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: _cardHeader(),
              ),
              const SizedBox(height: 12),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: <Widget>[
                    const _Chip("全部 10", selected: true),
                    const SizedBox(width: 7),
                    const _Chip("民宿/客栈 2"),
                    const SizedBox(width: 7),
                    const _Chip("酒店 8"),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              SizedBox(
                height: 292,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.only(right: 30),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _bigSwipeCard(first, width: 278),
                      const SizedBox(width: 12),
                      Opacity(opacity: .92, child: _bigSwipeCard(second, width: 278)),
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 10),
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: Row(
                  children: <Widget>[
                    for (int i = 0; i < hs.length; i++) ...<Widget>[
                      Container(
                        width: i == 0 ? 18 : 6,
                        height: 5,
                        decoration: BoxDecoration(
                          color: i == 0 ? _kGreen : const Color(0xFF353941),
                          borderRadius: BorderRadius.circular(999),
                        ),
                      ),
                      const SizedBox(width: 4),
                    ],
                    const Spacer(),
                    const Text("1 / 10 · 左右滑动", style: TextStyle(fontSize: 10.5, color: _kSub)),
                  ],
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        const Center(
          child: Text("整张卡片任意位置可点进详情", style: TextStyle(fontSize: 10.5, color: Color(0xFF6E7582))),
        ),
      ],
    ),
  );
}

Widget _bigSwipeCard(_Hotel h, {required double width}) {
  return Container(
    width: width,
    decoration: BoxDecoration(
      color: _kCard,
      borderRadius: BorderRadius.circular(18),
      border: Border.all(color: _kLine),
    ),
    clipBehavior: Clip.antiAlias,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 164,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _img(h),
              const DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[Color(0x22000000), Color(0x00000000), Color(0xCC000000)],
                    stops: <double>[0, .45, 1],
                  ),
                ),
              ),
              Positioned(
                left: 10,
                top: 10,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  decoration: BoxDecoration(
                    color: const Color(0xB3000000),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(h.categoryLabel,
                      style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: Colors.white)),
                ),
              ),
              if (h.ratingText.isNotEmpty)
                Positioned(
                  right: 10,
                  top: 10,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    decoration: BoxDecoration(
                      color: _kGreen.withValues(alpha: .92),
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(h.ratingText,
                        style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w800, color: Color(0xFF06150E))),
                  ),
                ),
              Positioned(
                left: 12,
                right: 12,
                bottom: 10,
                child: Text(
                  h.name,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 15.5,
                    height: 1.28,
                    fontWeight: FontWeight.w800,
                    color: Colors.white,
                  ),
                ),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  Text(_yuan(h.nightly ?? 0),
                      style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w800, color: _kOrange)),
                  const Padding(
                    padding: EdgeInsets.only(left: 2, bottom: 2),
                    child: Text("/晚", style: TextStyle(fontSize: 11, color: _kSub)),
                  ),
                  const Spacer(),
                  const Text("详情 ›", style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: _kSub)),
                ],
              ),
              const SizedBox(height: 5),
              Text(
                [h.star, h.address].where((String s) => s.isNotEmpty).join(" · "),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 11.5, height: 1.45, color: _kSub),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

/// 方案 B：分组双横滑（民宿/客栈一行、酒店一行）。
Widget _schemeBList(List<_Hotel> hs) {
  final List<_Hotel> homestay = hs.where((_Hotel h) => h.categoryLabel == "民宿/客栈").toList();
  final List<_Hotel> hotel = hs.where((_Hotel h) => h.categoryLabel != "民宿/客栈").toList();
  return SingleChildScrollView(
    padding: const EdgeInsets.fromLTRB(14, 16, 14, 20),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _contextBubble("阿勒泰禾木的住宿查到 ${hs.length} 家：民宿/客栈 ${homestay.length} 家、酒店 ${hotel.length} 家。"),
        const SizedBox(height: 10),
        Container(
          padding: const EdgeInsets.fromLTRB(14, 16, 0, 14),
          decoration: BoxDecoration(
            color: const Color(0xFF121418),
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: _kLine),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(padding: const EdgeInsets.only(right: 14), child: _cardHeader()),
              const SizedBox(height: 14),
              _sectionTitle("民宿/客栈 · ${homestay.length} 家"),
              const SizedBox(height: 9),
              SizedBox(
                height: 222,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.only(right: 30),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      for (final _Hotel h in homestay) ...<Widget>[
                        _miniWideCard(h),
                        const SizedBox(width: 10),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: _sectionTitle("酒店 · ${hotel.length} 家", trailing: "左右滑动 · 查看全部 ›"),
              ),
              const SizedBox(height: 9),
              SizedBox(
                height: 222,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.only(right: 30),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      for (final _Hotel h in hotel.take(4)) ...<Widget>[
                        _miniWideCard(h),
                        const SizedBox(width: 10),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 10),
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: Row(
                  children: <Widget>[
                    const Icon(Icons.touch_app_outlined, size: 13, color: _kSub),
                    const SizedBox(width: 4),
                    const Text("整卡点击进详情", style: TextStyle(fontSize: 10.5, color: _kSub)),
                    const Spacer(),
                    Text("共 ${hs.length} 家", style: const TextStyle(fontSize: 10.5, color: _kSub)),
                  ],
                ),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

Widget _miniWideCard(_Hotel h) {
  return Container(
    width: 208,
    decoration: BoxDecoration(
      color: _kCard,
      borderRadius: BorderRadius.circular(16),
      border: Border.all(color: _kLine),
    ),
    clipBehavior: Clip.antiAlias,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 112,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _img(h),
              const DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[Color(0x00000000), Color(0x99000000)],
                    stops: <double>[.55, 1],
                  ),
                ),
              ),
              Positioned(
                left: 9,
                top: 9,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                  decoration: BoxDecoration(
                    color: const Color(0xB3000000),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(h.categoryLabel,
                      style: const TextStyle(fontSize: 9.5, fontWeight: FontWeight.w700, color: Colors.white)),
                ),
              ),
              if (h.ratingText.isNotEmpty)
                Positioned(
                  right: 8,
                  bottom: 8,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                    decoration: BoxDecoration(
                      color: _kGreen.withValues(alpha: .92),
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(h.ratingText,
                        style: const TextStyle(fontSize: 9.5, fontWeight: FontWeight.w800, color: Color(0xFF06150E))),
                  ),
                ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                h.name,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13, height: 1.3, fontWeight: FontWeight.w800, color: _kText),
              ),
              const SizedBox(height: 4),
              Text(
                [h.star, h.address].where((String s) => s.isNotEmpty).join(" · "),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 10.5, color: _kSub),
              ),
              const SizedBox(height: 6),
              Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  Text(_yuan(h.nightly ?? 0),
                      style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: _kOrange)),
                  const Padding(
                    padding: EdgeInsets.only(left: 1, bottom: 1.5),
                    child: Text("/晚", style: TextStyle(fontSize: 9.5, color: _kSub)),
                  ),
                  const Spacer(),
                  const Text("详情 ›", style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: _kSub)),
                ],
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

/// 方案 C：顶部横滑速览 + 下方分组紧凑列表。
Widget _schemeCList(List<_Hotel> hs) {
  final List<_Hotel> homestay = hs.where((_Hotel h) => h.categoryLabel == "民宿/客栈").toList();
  final List<_Hotel> hotel = hs.where((_Hotel h) => h.categoryLabel != "民宿/客栈").toList();
  return SingleChildScrollView(
    padding: const EdgeInsets.fromLTRB(14, 16, 14, 20),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _contextBubble("阿勒泰禾木的住宿查到 ${hs.length} 家，先看看大图，下面可以直接比价。"),
        const SizedBox(height: 10),
        Container(
          padding: const EdgeInsets.fromLTRB(14, 16, 0, 12),
          decoration: BoxDecoration(
            color: const Color(0xFF121418),
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: _kLine),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(padding: const EdgeInsets.only(right: 14), child: _cardHeader()),
              const SizedBox(height: 12),
              const Padding(
                padding: EdgeInsets.only(right: 14),
                child: Text("速览 · 左右滑动", style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: _kSub)),
              ),
              const SizedBox(height: 8),
              SizedBox(
                height: 178,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.only(right: 30),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _hybridHeroCard(hs.first),
                      const SizedBox(width: 10),
                      _hybridHeroCard(hs[2]),
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: Row(
                  children: <Widget>[
                    Expanded(child: _sectionTitle("全部 ${hs.length} 家")),
                    const SizedBox(width: 8),
                    const Text("点击整行进详情", style: TextStyle(fontSize: 10.5, color: _kSub)),
                  ],
                ),
              ),
              const SizedBox(height: 10),
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: Column(
                  children: <Widget>[
                    _sectionTitle("民宿/客栈 · ${homestay.length} 家"),
                    const SizedBox(height: 4),
                    for (final _Hotel h in homestay) _compactHotelRow(h),
                    const SizedBox(height: 8),
                    _sectionTitle("酒店 · ${hotel.length} 家"),
                    const SizedBox(height: 4),
                    for (final _Hotel h in hotel.take(2)) _compactHotelRow(h),
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 10),
                      child: Center(
                        child: Text("展开其余 6 家酒店 ▾", style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: _kSub)),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

Widget _hybridHeroCard(_Hotel h) {
  return Container(
    width: 264,
    height: 178,
    decoration: BoxDecoration(
      borderRadius: BorderRadius.circular(16),
      border: Border.all(color: _kLine),
    ),
    clipBehavior: Clip.antiAlias,
    child: Stack(
      fit: StackFit.expand,
      children: <Widget>[
        _img(h),
        const DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: <Color>[Color(0x11000000), Color(0x00000000), Color(0xE6000000)],
              stops: <double>[0, .4, 1],
            ),
          ),
        ),
        Positioned(
          left: 10,
          top: 10,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
            decoration: BoxDecoration(
              color: const Color(0xB3000000),
              borderRadius: BorderRadius.circular(999),
            ),
            child: Text(h.categoryLabel,
                style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: Colors.white)),
          ),
        ),
        Positioned(
          left: 12,
          right: 12,
          bottom: 10,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Expanded(
                child: Text(
                  h.name,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 14.5,
                    height: 1.25,
                    fontWeight: FontWeight.w800,
                    color: Colors.white,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Text(_yuan(h.nightly ?? 0),
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: _kOrange)),
            ],
          ),
        ),
      ],
    ),
  );
}

Widget _compactHotelRow(_Hotel h) {
  return Container(
    padding: const EdgeInsets.symmetric(vertical: 9),
    decoration: const BoxDecoration(
      border: Border(bottom: BorderSide(color: _kLine)),
    ),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        ClipRRect(
          borderRadius: BorderRadius.circular(10),
          child: SizedBox(width: 68, height: 68, child: _img(h)),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                h.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800, color: _kText),
              ),
              const SizedBox(height: 3),
              Text(
                [h.star, h.address].where((String s) => s.isNotEmpty).join(" · "),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 10.5, height: 1.35, color: _kSub),
              ),
            ],
          ),
        ),
        const SizedBox(width: 8),
        Column(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: <Widget>[
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: <Widget>[
                Text(_yuan(h.nightly ?? 0),
                    style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w800, color: _kOrange)),
                const Padding(
                  padding: EdgeInsets.only(left: 1, bottom: 1),
                  child: Text("/晚", style: TextStyle(fontSize: 9.5, color: _kSub)),
                ),
              ],
            ),
            const SizedBox(height: 5),
            const Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text("详情", style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: _kSub)),
                Icon(Icons.chevron_right_rounded, size: 15, color: _kSub),
              ],
            ),
          ],
        ),
      ],
    ),
  );
}

// ───────────────────────── 详情页方案 ─────────────────────────

Widget _statusBarSpacer() => const SizedBox(height: 44);

Widget _backButton({bool light = false}) {
  return Container(
    width: 36,
    height: 36,
    decoration: BoxDecoration(
      color: light ? const Color(0xCCFFFFFF) : const Color(0x99000000),
      shape: BoxShape.circle,
    ),
    child: Icon(Icons.arrow_back_rounded, size: 19, color: light ? const Color(0xFF1B1E24) : Colors.white),
  );
}

class _MapPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final Rect r = Offset.zero & size;
    canvas.drawRect(r, Paint()..color = const Color(0xFF18231F));
    // 地块
    final Paint block = Paint()..color = const Color(0xFF1F2D27);
    canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(12, 14, 96, 52), const Radius.circular(8)), block);
    canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(size.width - 118, 8, 100, 54), const Radius.circular(8)), block);
    canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(18, size.height - 52, 120, 42), const Radius.circular(8)), block);
    // 河道/主路
    final Paint river = Paint()
      ..color = const Color(0xFF24433D)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 12
      ..strokeCap = StrokeCap.round;
    final Path rp = Path()
      ..moveTo(-10, size.height * .72)
      ..cubicTo(size.width * .28, size.height * .52, size.width * .55, size.height * .9, size.width + 10, size.height * .58);
    canvas.drawPath(rp, river);
    final Paint road = Paint()
      ..color = const Color(0xFF414C4A)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;
    final Path p = Path()
      ..moveTo(-10, size.height * .42)
      ..cubicTo(size.width * .3, size.height * .36, size.width * .55, size.height * .52, size.width + 10, size.height * .34);
    canvas.drawPath(p, road);
    final Paint road2 = Paint()
      ..color = const Color(0xFF36413F)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.5;
    final Path p2 = Path()
      ..moveTo(size.width * .62, -8)
      ..lineTo(size.width * .56, size.height + 8);
    canvas.drawPath(p2, road2);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

Widget _mapPreviewCard(_Hotel h, {bool light = false}) {
  final Color cardBg = light ? Colors.white : _kCard;
  final Color fg = light ? const Color(0xFF181B21) : _kText;
  final Color sub = light ? const Color(0xFF6C7380) : _kSub;
  return ClipRRect(
    borderRadius: BorderRadius.circular(16),
    child: Container(
      decoration: BoxDecoration(
        color: cardBg,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: light ? const Color(0x14000000) : _kLine),
      ),
      child: Column(
        children: <Widget>[
          SizedBox(
            height: 116,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                CustomPaint(painter: _MapPainter()),
                const DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: <Color>[Color(0x00000000), Color(0x55000000)],
                    ),
                  ),
                ),
                Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                        decoration: BoxDecoration(
                          color: const Color(0xE61A1D22),
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(color: const Color(0x33FFFFFF)),
                        ),
                        child: Text(
                          h.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: Colors.white),
                        ),
                      ),
                      const SizedBox(height: 2),
                      const Icon(Icons.location_on_rounded, size: 34, color: _kOrange),
                    ],
                  ),
                ),
                Positioned(
                  left: 10,
                  top: 10,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    decoration: BoxDecoration(
                      color: const Color(0xB3000000),
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: const Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Icon(Icons.map_outlined, size: 11, color: Colors.white),
                        SizedBox(width: 3),
                        Text("高德 3D 地图", style: TextStyle(fontSize: 9.5, fontWeight: FontWeight.w700, color: Colors.white)),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 10, 10),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Icon(Icons.place_outlined, size: 15, color: sub),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    h.address,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11.5, height: 1.45, color: fg),
                  ),
                ),
                const SizedBox(width: 8),
                Padding(
                  padding: const EdgeInsets.only(top: 1),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text("查看地图", style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: light ? const Color(0xFFE07A00) : _kOrange)),
                      Icon(Icons.chevron_right_rounded, size: 16, color: light ? const Color(0xFFE07A00) : _kOrange),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    ),
  );
}

Widget _infoTile(String label, String value, {bool light = false, double width = 158}) {
  final Color bg = light ? const Color(0xFFF4F5F8) : _kCard;
  final Color fg = light ? const Color(0xFF181B21) : _kText;
  final Color sub = light ? const Color(0xFF6C7380) : _kSub;
  return Container(
    width: width,
    padding: const EdgeInsets.fromLTRB(12, 9, 12, 10),
    decoration: BoxDecoration(
      color: bg,
      borderRadius: BorderRadius.circular(13),
      border: Border.all(color: light ? const Color(0x10000000) : _kLine),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(label, style: TextStyle(fontSize: 10, color: sub)),
        const SizedBox(height: 3),
        Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: fg)),
      ],
    ),
  );
}

/// 详情方案 1：沉浸式大图 + 悬浮卡片（深色）。
Widget _detailScheme1(_Hotel h) {
  final List<Widget> tiles = <Widget>[
    _infoTile("类型", h.categoryLabel),
    if (h.brandName.isNotEmpty) _infoTile("品牌", h.brandName),
    if (h.decorationText.isNotEmpty) _infoTile("装修时间", h.decorationText),
    if (h.ratingText.isNotEmpty) _infoTile("评分", h.ratingText),
    if (h.interestsPoi.isNotEmpty) _infoTile("周边", h.interestsPoi),
  ];
  return SingleChildScrollView(
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 306,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _img(h),
              const DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[Color(0x55000000), Color(0x00000000), Color(0xF20B0C0E)],
                    stops: <double>[0, .38, 1],
                  ),
                ),
              ),
              Positioned(left: 14, top: 0, child: SafeArea(child: _backButton())),
              Positioned(
                left: 16,
                right: 16,
                bottom: 12,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                          decoration: BoxDecoration(
                            color: _kGreen.withValues(alpha: .9),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(h.categoryLabel,
                              style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w800, color: Color(0xFF06150E))),
                        ),
                        if (h.star.isNotEmpty) ...<Widget>[
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            decoration: BoxDecoration(
                              color: const Color(0x99000000),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(h.star,
                                style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: Colors.white)),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      h.name,
                      style: const TextStyle(fontSize: 22, height: 1.25, fontWeight: FontWeight.w800, color: Colors.white),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        Transform.translate(
          offset: const Offset(0, -6),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: _kCard,
                    borderRadius: BorderRadius.circular(18),
                    border: Border.all(color: _kLine),
                  ),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            const Text("12月30日入住 · 12月31日退房",
                                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: _kText)),
                            const SizedBox(height: 4),
                            Row(
                              children: <Widget>[
                                const Text("共 1 晚", style: TextStyle(fontSize: 11, color: _kSub)),
                                if (h.ratingText.isNotEmpty) ...<Widget>[
                                  const SizedBox(width: 8),
                                  const Icon(Icons.star_rounded, size: 13, color: _kGreen),
                                  const SizedBox(width: 2),
                                  Text(h.ratingText,
                                      style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: _kGreen)),
                                ],
                              ],
                            ),
                          ],
                        ),
                      ),
                      Column(
                        crossAxisAlignment: CrossAxisAlignment.end,
                        children: <Widget>[
                          Text(_yuan(h.nightly ?? 0),
                              style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w800, color: _kOrange)),
                          const SizedBox(height: 1),
                          Text("${_yuan(h.nightly ?? 0)}/晚", style: const TextStyle(fontSize: 10.5, color: _kSub)),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
                _mapPreviewCard(h),
                const SizedBox(height: 16),
                Row(
                  children: const <Widget>[
                    Icon(Icons.info_outline_rounded, size: 15, color: _kSub),
                    SizedBox(width: 5),
                    Text("酒店信息", style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800, color: _kText)),
                  ],
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: tiles,
                ),
                const SizedBox(height: 18),
                Container(
                  width: double.infinity,
                  height: 48,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(colors: <Color>[Color(0xFFF9C166), Color(0xFFF1A12F)]),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text("去飞猪看房型与实价",
                          style: TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: Color(0xFF1B1408))),
                      SizedBox(width: 4),
                      Icon(Icons.open_in_new_rounded, size: 15, color: Color(0xFF1B1408)),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
                const Center(
                  child: Text("房型与含税价以飞猪下单页实价为准", style: TextStyle(fontSize: 10.5, color: Color(0xFF6E7582))),
                ),
                const SizedBox(height: 22),
              ],
            ),
          ),
        ),
      ],
    ),
  );
}

/// 详情方案 2：预订平台浅色卡片风。
Widget _detailScheme2(_Hotel h) {
  const Color bg = Color(0xFFF4F5F8);
  const Color ink = Color(0xFF16191F);
  const Color sub = Color(0xFF6C7380);
  return Container(
    color: bg,
    alignment: Alignment.topCenter,
    child: SingleChildScrollView(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          SizedBox(
            height: 232,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                _img(h),
                const DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: <Color>[Color(0x44000000), Color(0x00000000), Color(0x22000000)],
                    ),
                  ),
                ),
                Positioned(left: 14, top: 0, child: SafeArea(child: _backButton(light: true))),
              ],
            ),
          ),
          Transform.translate(
            offset: const Offset(0, -20),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
                    decoration: BoxDecoration(
                      color: Colors.white,
                      borderRadius: BorderRadius.circular(18),
                      boxShadow: const <BoxShadow>[
                        BoxShadow(color: Color(0x14000000), blurRadius: 18, offset: Offset(0, 4)),
                      ],
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(h.name, style: const TextStyle(fontSize: 19, height: 1.3, fontWeight: FontWeight.w800, color: ink)),
                        const SizedBox(height: 7),
                        Row(
                          children: <Widget>[
                            if (h.ratingText.isNotEmpty) ...<Widget>[
                              Container(
                                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                                decoration: BoxDecoration(
                                  color: const Color(0xFFE9F8F1),
                                  borderRadius: BorderRadius.circular(8),
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: <Widget>[
                                    const Icon(Icons.star_rounded, size: 13, color: Color(0xFF0F9D68)),
                                    const SizedBox(width: 2),
                                    Text(h.ratingText,
                                        style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w800, color: Color(0xFF0F9D68))),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 8),
                            ],
                            Text([h.categoryLabel, h.star].where((String s) => s.isNotEmpty).join(" · "),
                                style: const TextStyle(fontSize: 11.5, color: sub)),
                          ],
                        ),
                        const SizedBox(height: 12),
                        Container(
                          padding: const EdgeInsets.all(12),
                          decoration: BoxDecoration(
                            color: const Color(0xFFFFF7EC),
                            borderRadius: BorderRadius.circular(12),
                          ),
                          child: Row(
                            children: <Widget>[
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: const <Widget>[
                                    Text("12月30日入住 · 12月31日退房",
                                        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: ink)),
                                    SizedBox(height: 3),
                                    Text("共 1 晚 · 以下单页实价为准", style: TextStyle(fontSize: 10.5, color: sub)),
                                  ],
                                ),
                              ),
                              Text(_yuan(h.nightly ?? 0),
                                  style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w800, color: Color(0xFFE87A00))),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 12),
                  _mapPreviewCard(h, light: true),
                  const SizedBox(height: 12),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                    decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(16)),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        const Text("酒店信息", style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800, color: ink)),
                        const SizedBox(height: 9),
                        Row(
                          children: <Widget>[
                            Expanded(child: _lightInfo("类型", h.categoryLabel)),
                            const SizedBox(width: 10),
                            Expanded(child: _lightInfo("装修时间", h.decorationText.isEmpty ? "平台未提供" : h.decorationText)),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: <Widget>[
                            Expanded(child: _lightInfo("品牌", h.brandName.isEmpty ? "平台未提供" : h.brandName)),
                            const SizedBox(width: 10),
                            Expanded(child: _lightInfo("周边", h.interestsPoi.isEmpty ? "平台未提供" : h.interestsPoi)),
                          ],
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 16),
                  SizedBox(
                    width: double.infinity,
                    height: 48,
                    child: FilledButton.icon(
                      onPressed: () {},
                      style: FilledButton.styleFrom(
                        backgroundColor: const Color(0xFFF08B1D),
                        foregroundColor: Colors.white,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(13)),
                      ),
                      icon: const Icon(Icons.open_in_new_rounded, size: 16),
                      label: const Text("去飞猪看房型与实价",
                          style: TextStyle(fontSize: 14, fontWeight: FontWeight.w800)),
                    ),
                  ),
                  const SizedBox(height: 20),
                ],
              ),
            ),
          ),
        ],
      ),
    ),
  );
}

Widget _lightInfo(String label, String value) {
  return Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: <Widget>[
      Text(label, style: const TextStyle(fontSize: 10, color: Color(0xFF8A909C))),
      const SizedBox(height: 2),
      Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: Color(0xFF1B1E24))),
    ],
  );
}

/// 详情方案 3：杂志极简风（深色）。
Widget _detailScheme3(_Hotel h) {
  return SingleChildScrollView(
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 330,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _img(h),
              const DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[Color(0x44000000), Color(0x00000000), Color(0xFF0B0C0E)],
                    stops: <double>[0, .5, 1],
                  ),
                ),
              ),
              Positioned(left: 14, top: 0, child: SafeArea(child: _backButton())),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 28),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Text(h.categoryLabel, style: const TextStyle(fontSize: 11, letterSpacing: 2, fontWeight: FontWeight.w700, color: _kGreen)),
                  const SizedBox(width: 10),
                  Container(width: 1, height: 10, color: const Color(0xFF444A55)),
                  const SizedBox(width: 10),
                  Text(h.star, style: const TextStyle(fontSize: 11, letterSpacing: 1.5, fontWeight: FontWeight.w600, color: _kSub)),
                ],
              ),
              const SizedBox(height: 10),
              Text(h.name, style: const TextStyle(fontSize: 25, height: 1.25, fontWeight: FontWeight.w800, color: _kText)),
              const SizedBox(height: 16),
              const Divider(color: _kLine, height: 1),
              const SizedBox(height: 16),
              Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text("12月30日入住 · 12月31日退房 · 共 1 晚",
                          style: TextStyle(fontSize: 11.5, color: _kSub)),
                      const SizedBox(height: 5),
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.end,
                        children: <Widget>[
                          Text(_yuan(h.nightly ?? 0),
                              style: const TextStyle(fontSize: 30, height: 1, fontWeight: FontWeight.w800, color: _kText)),
                          const Padding(
                            padding: EdgeInsets.only(left: 4, bottom: 2),
                            child: Text("/晚", style: TextStyle(fontSize: 12, color: _kSub)),
                          ),
                        ],
                      ),
                    ],
                  ),
                  const Spacer(),
                  if (h.ratingText.isNotEmpty)
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: <Widget>[
                        const Icon(Icons.star_rounded, size: 18, color: _kGreen),
                        const SizedBox(height: 2),
                        Text(h.ratingText, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: _kGreen)),
                      ],
                    ),
                ],
              ),
              const SizedBox(height: 16),
              const Divider(color: _kLine, height: 1),
              const SizedBox(height: 16),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  const Padding(
                    padding: EdgeInsets.only(top: 1),
                    child: Icon(Icons.place_outlined, size: 15, color: _kSub),
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(h.address,
                        style: const TextStyle(fontSize: 12, height: 1.55, color: _kText)),
                  ),
                  const SizedBox(width: 10),
                  const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text("查看地图", style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: _kOrange)),
                      Icon(Icons.arrow_outward_rounded, size: 13, color: _kOrange),
                    ],
                  ),
                ],
              ),
              const SizedBox(height: 18),
              const Text("酒店信息", style: TextStyle(fontSize: 12, fontWeight: FontWeight.w800, color: _kText)),
              const SizedBox(height: 12),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(child: _magazineFact("类型", h.categoryLabel)),
                  Expanded(child: _magazineFact("品牌", h.brandName.isEmpty ? "—" : h.brandName)),
                ],
              ),
              const SizedBox(height: 14),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(child: _magazineFact("装修时间", h.decorationText.isEmpty ? "—" : h.decorationText)),
                  Expanded(child: _magazineFact("周边", h.interestsPoi.isEmpty ? "—" : h.interestsPoi)),
                ],
              ),
              const SizedBox(height: 22),
              const Divider(color: _kLine, height: 1),
              const SizedBox(height: 18),
              Row(
                children: <Widget>[
                  const Text("去飞猪看房型与实价",
                      style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w800, color: _kOrange)),
                  const SizedBox(width: 5),
                  const Icon(Icons.arrow_forward_rounded, size: 17, color: _kOrange),
                  const Spacer(),
                  const Text("下单页实价为准", style: TextStyle(fontSize: 10.5, color: _kSub)),
                ],
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

Widget _magazineFact(String label, String value) {
  return Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: <Widget>[
      Text(label, style: const TextStyle(fontSize: 10, letterSpacing: 1, color: _kSub)),
      const SizedBox(height: 3),
      Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: _kText)),
    ],
  );
}

// ───────────────────────── 测试入口 ─────────────────────────

Future<void> _warmImages(WidgetTester tester, List<_Hotel> hotels) async {
  BuildContext? ctx;
  await tester.pumpWidget(MaterialApp(
    home: Builder(builder: (BuildContext c) {
      ctx = c;
      return const SizedBox.shrink();
    }),
  ));
  await tester.runAsync(() async {
    for (final _Hotel h in hotels) {
      if (h.bytes.isEmpty) continue;
      await precacheImage(MemoryImage(h.bytes), ctx!);
    }
  });
  await tester.pumpWidget(const SizedBox.shrink());
}

Future<void> _shoot(
  WidgetTester tester,
  String name,
  Widget screen, {
  double logicalHeight = 844,
}) async {
  const Key key = ValueKey<String>("shot");
  tester.view.physicalSize = Size(390 * 3, logicalHeight * 3);
  tester.view.devicePixelRatio = 3;
  tester.view.padding = FakeViewPadding.zero;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(RepaintBoundary(key: key, child: _theme(home: screen)));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 80));
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(find.byKey(key));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens/concepts");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$name.png").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  late List<_Hotel> hotels;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
    hotels = _loadHotels();
  });

  testWidgets("render list design concepts", (WidgetTester tester) async {
    await _warmImages(tester, hotels);
    await _shoot(tester, "list_a_swipe_deck", _schemeAList(hotels));
    await _shoot(tester, "list_b_group_rows", _schemeBList(hotels));
    await _shoot(tester, "list_c_hybrid", _schemeCList(hotels), logicalHeight: 940);
  });

  testWidgets("render detail design concepts", (WidgetTester tester) async {
    await _warmImages(tester, hotels);
    // 用带评分/品牌/装修时间的希尔顿展示详情信息层级
    final _Hotel hilton = hotels.firstWhere((_Hotel h) => h.name.contains("希尔顿"));
    await _shoot(tester, "detail_1_immersive", _detailScheme1(hilton), logicalHeight: 840);
    await _shoot(tester, "detail_2_booking_light", _detailScheme2(hilton), logicalHeight: 840);
    await _shoot(tester, "detail_3_magazine", _detailScheme3(hilton), logicalHeight: 840);
  });
}
