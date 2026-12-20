// 行程成稿「景点实拍图」预热测试（2026-12-19）。
//
// 根因：成稿里的图是正文内嵌的 markdown 图（`![名](…)`），既不进 mediaCards
// 也不进 renderBlocks —— 旧的 warmChatHistoryMedia 只采结构化卡片，正文图
// 永远不进预热队列，表现为「消息发出来了，图还要现下 / 干脆看不到」。
//
// 覆盖：
//  1. 正文图提取（markdown / 裸地址 / 服务端相对资产路径，去重）；
//  2. 预热键 = 渲染键（cardThumbUrl 同口径，不白预热）；
//  3. 行程资产进入永久归档白名单（服务端清理后重开仍在）。
import "dart:io";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/config/media_url.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/features/chat/history_media_warmer.dart";
import "package:nextbot/features/chat/media_archive.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "helpers/temp_path_provider.dart";

void main() {
  /// 1x1 透明 PNG（真实可解码字节）。
  final Uint8List png = Uint8List.fromList(<int>[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, //
  ]);

  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
    ApiConfig.runtimeUserId = null;
    ApiConfig.installIdentityProvider = () => "inst_text_prewarm";
    MediaArchive.instance.resetForTest();
  });

  tearDown(() {
    MediaArchive.debugFetch = null;
    ApiConfig.installIdentityProvider = null;
  });
  group("collectTextImageUrls — 正文内嵌图提取", () {
    test("行程成稿：每个景点一行的 markdown 图全部采到", () {
      const String text = '''
### 行程安排

#### Day 1

- **上午**：逛[中央大街](https://router.feizhu.com/abc)，随后去圣索菲亚大教堂。
![中央大街](https://api.nextbot.top/travel/media/assets/poi-1/a-card.webp)
![圣索菲亚大教堂](/travel/media/assets/poi-2/b.jpg)

- **下午**：太阳岛雪博会。
![太阳岛雪博会](https://api.nextbot.top/travel/media/assets/poi-3/c-card.webp)
''';
      final List<String> urls = <String>[];
      collectTextImageUrls(text, urls.add, 40);
      expect(urls, <String>[
        "https://api.nextbot.top/travel/media/assets/poi-1/a-card.webp",
        "/travel/media/assets/poi-2/b.jpg",
        "https://api.nextbot.top/travel/media/assets/poi-3/c-card.webp",
      ]);
      // 正文里的普通链接（非图片）不该被当成图预热
      expect(urls.any((String u) => u.contains("router.feizhu.com")), isFalse);
    });

    test("绝对地址不会被相对资产正则重复采一次（内部去重）", () {
      const String text =
          "![图](https://api.nextbot.top/travel/media/assets/poi-9/x.webp)";
      final List<String> urls = <String>[];
      collectTextImageUrls(text, urls.add, 40);
      expect(urls.length, 1);
      expect(urls.single, "https://api.nextbot.top/travel/media/assets/poi-9/x.webp");
    });

    test("裸图片地址也采（未包 markdown 的历史正文）", () {
      const String text = "封面 https://api.nextbot.top/travel/media/assets/poi-4/d.jpg 收尾";
      final List<String> urls = <String>[];
      collectTextImageUrls(text, urls.add, 40);
      expect(urls, contains("https://api.nextbot.top/travel/media/assets/poi-4/d.jpg"));
    });

    test("cap 生效（流式正文节流上限）", () {
      final StringBuffer sb = StringBuffer();
      for (int i = 0; i < 10; i++) {
        sb.writeln("![p$i](/travel/media/assets/poi-$i/p.jpg)");
      }
      final List<String> urls = <String>[];
      collectTextImageUrls(sb.toString(), urls.add, 3);
      expect(urls.length, 3);
    });
  });

  group("预热键 = 渲染键", () {
    test("行程资产原样使用（服务端该路由没有 ?w=压缩）", () {
      const String u =
          "https://api.nextbot.top/travel/media/assets/poi-1/a-card.webp";
      expect(MediaArchive.cardThumbUrl(u), u);
    });

    test("资料库图仍拼 ?w=400（与 MediaThumbnail 同口径）", () {
      expect(
        MediaArchive.cardThumbUrl("http://h/agent/images/u/1-aaaaaaaa.webp"),
        "http://h/agent/images/u/1-aaaaaaaa.webp?w=400",
      );
    });
  });

  group("MediaArchive.shouldArchive — 行程资产永久归档", () {
    test("规划成稿的景点实拍进归档（服务端清理后重开仍可见）", () {
      expect(
        MediaArchive.shouldArchive(
          "https://api.nextbot.top/travel/media/assets/poi-1/a-card.webp",
        ),
        isTrue,
      );
    });

    test("非媒体地址不归档", () {
      expect(
        MediaArchive.shouldArchive("https://api.nextbot.top/api/library/items"),
        isFalse,
      );
    });
  });

  group("相对路径归一 — 缓存层入口", () {
    test("行程资产相对路径补全为绝对地址后才进缓存", () {
      expect(
        MediaUrl.resolve("/travel/media/assets/poi-1/a-card.webp"),
        "${ApiConfig.httpBase}/travel/media/assets/poi-1/a-card.webp",
      );
    });

    test("补全后的地址被归档识别（相对路径不会整批漏进裸加载）", () {
      final String absolute =
          MediaUrl.resolve("/travel/media/assets/poi-1/a-card.webp");
      expect(MediaArchive.shouldArchive(absolute), isTrue);
    });
  });

  group("端到端：历史恢复预热 → 图真正落到本地", () {
    test("成稿正文里的景点图在渲染前就落归档（离线/重开直接命中）", () async {
      int fetches = 0;
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async {
        fetches += 1;
        return http.Response.bytes(png, 200);
      };

      const String rel = "/travel/media/assets/poi-1/a-card.webp";
      final String abs = "${ApiConfig.httpBase}$rel";
      warmChatHistoryMedia(<ChatMessage>[
        ChatMessage(
          messageId: "m-plan",
          sessionId: "s1",
          role: "assistant",
          text: "#### Day 1\n- **上午**：逛中央大街。\n"
              "![中央大街]($rel)",
          timestamp: DateTime.fromMillisecondsSinceEpoch(1),
        ),
      ]);

      // 预热是后台通道：轮询同步 peek（不触发下载），证明"字节已落盘"。
      File? hit;
      for (int i = 0; i < 100 && hit == null; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
        hit = MediaArchive.instance.peek(abs);
      }
      expect(hit, isNotNull, reason: "预热必须把正文图落到本地归档");
      expect(hit!.lengthSync(), png.length);
      // 落盘只发生一次：此后渲染走归档命中，不再发网络请求。
      expect(fetches, 1);
    });
  });
}
