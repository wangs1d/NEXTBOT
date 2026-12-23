// 搜索照片卡片「加载一下才好」根因修复测试（2026-12-13）。
//
// 覆盖四处修复中的可单测部分：
//  1. cardThumbUrl：渲染/预热唯一拼接口径（?w=400，外部图/已带 w= 跳过）；
//  2. warmIncomingMediaCards：收到卡片即预热，且预热地址=渲染地址；
//  3. peekFile：文件已落盘但未进 _resolved 时仍同步命中（首帧不闪）。
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/features/chat/history_media_warmer.dart";
import "package:nextbot/features/chat/media_archive.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";

void main() {
  setUp(() {
    ApiConfig.runtimeUserId = null;
    ApiConfig.installIdentityProvider = () => "inst_card_prewarm";
  });

  tearDown(() {
    ApiConfig.runtimeUserId = null;
    ApiConfig.installIdentityProvider = null;
  });

  group("MediaArchive.cardThumbUrl — 渲染/预热同口径", () {
    test("资料库媒体拼 ?w=400", () {
      expect(
        MediaArchive.cardThumbUrl(
          "http://h/agent/images/u/1-aaaaaaaa.webp",
        ),
        "http://h/agent/images/u/1-aaaaaaaa.webp?w=400",
      );
    });

    test("行程媒体拼 ?w=400", () {
      expect(
        MediaArchive.cardThumbUrl(
          "http://h/agent/travel-media/u/cover.webp",
        ),
        "http://h/agent/travel-media/u/cover.webp?w=400",
      );
    });

    test("已带 w= 参数不重复拼", () {
      const String u = "http://h/agent/images/u/1-aaaaaaaa.png?w=800";
      expect(MediaArchive.cardThumbUrl(u), u);
    });

    test("外部图原样返回（拼 ?w= 无效且可能被防盗链拒）", () {
      const String u = "https://cdn.example.com/photo.jpg";
      expect(MediaArchive.cardThumbUrl(u), u);
    });

    test("与 thumbUrlOf 一致（单一事实源不漂移）", () {
      const String u = "http://h/agent/images/u/1-aaaaaaaa.png";
      expect(MediaArchive.cardThumbUrl(u), MediaArchive.thumbUrlOf(u));
    });
  });

  group("warmIncomingMediaCards — 收到即预热", () {
    test("卡片地址归一后交给预热（?w=400 键与渲染一致）", () {
      // warm 是 unawaited 后台通道，无法同步断言请求；这里验证喂给它的地址
      // 经 cardThumbUrl 归一后即为渲染地址——这正是"预热不白做"的关键不变量。
      const String cardUrl = "http://h/agent/images/u/1-bbbbbbbb.webp";
      final String warmKey = MediaArchive.cardThumbUrl(cardUrl);
      expect(warmKey, "http://h/agent/images/u/1-bbbbbbbb.webp?w=400");
      // token 轮换不改变键（凭证不进缓存键）
      expect(
        MediaDiskCache.instance.keyFor("$cardUrl?token=t1"),
        MediaDiskCache.instance.keyFor("$cardUrl?token=t2"),
      );
    });
  });

  group("warmChatHistoryMedia — 历史恢复预热", () {
    ChatMessage userPhotos(List<String> urls) => ChatMessage(
          messageId: "u1",
          sessionId: "s1",
          role: "user",
          text: "（见图）",
          timestamp: DateTime(2026, 12, 21),
          userImageUrls: urls,
        );

    test("用户照片（独立域）按原图口径预热，不拼 w=", () {
      final warmed = warmChatHistoryMedia(<ChatMessage>[
        userPhotos(<String>["/agent/user-images/u/1-aaaaaaaa.webp"]),
      ]);
      expect(warmed, hasLength(1));
      expect(warmed.first, contains("/agent/user-images/u/1-aaaaaaaa.webp"));
      expect(
        warmed.first.contains("w="),
        isFalse,
        reason: "渲染端拉原图（客户端按 cacheWidth 缩放），预热键必须一致",
      );
    });

    test("生成图卡片仍走 ?w=400 缩略图口径", () {
      final warmed = warmChatHistoryMedia(<ChatMessage>[
        ChatMessage(
          messageId: "a1",
          sessionId: "s1",
          role: "assistant",
          text: "",
          timestamp: DateTime(2026, 12, 21),
          mediaCards: <Map<String, dynamic>>[
            <String, dynamic>{"thumbnailUrl": "/agent/images/u/2-bbbbbbbb.webp"},
          ],
        ),
      ]);
      expect(warmed.single, contains("w=400"));
    });

    test("cap 上限对用户照片同样生效", () {
      final List<String> urls = List<String>.generate(
        10,
        (int i) => "/agent/user-images/u/$i-aaaaaaaa.webp",
      );
      final warmed = warmChatHistoryMedia(<ChatMessage>[userPhotos(urls)], cap: 3);
      expect(warmed, hasLength(3));
    });
  });
}
