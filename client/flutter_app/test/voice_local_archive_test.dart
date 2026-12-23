// 语音条本地永久归档（2026-12-21 用户口径：媒体、语音一律保存本地）。
//
// 覆盖三件事：
//  1. 语音 URL 进归档范围，落盘保留真实扩展名（.mp3）；
//  2. 归档命中后**零网络**（加载链路第一优先本地）；
//  3. 历史语音预热：只收语音附件、只收服务端语音资产，上限内去重。
import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/features/chat/history_media_warmer.dart";
import "package:nextbot/features/chat/media_archive.dart";
import "package:nextbot/features/chat/voice_local_playback.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "helpers/temp_path_provider.dart";

void main() {
  /// 一段真实可解码的 mp3 头（内容不需可播，只验证字节落盘与命中）。
  final Uint8List audio = Uint8List.fromList(<int>[
    0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00,
    ...List<int>.filled(64, 0x00),
  ]);

  int fetchCount = 0;

  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
    ApiConfig.runtimeUserId = null;
    ApiConfig.installIdentityProvider = () => "inst_voice_archive";
    MediaArchive.instance.resetForTest();
    fetchCount = 0;
    MediaArchive.debugFetch = (Uri uri, Map<String, String>? headers) async {
      fetchCount += 1;
      return http.Response.bytes(audio, 200);
    };
  });

  tearDown(() {
    MediaArchive.debugFetch = null;
    ApiConfig.installIdentityProvider = null;
  });

  const String voiceUrl =
      "https://api.nextbot.top/agent/voice/messages/inst_voice_archive/aaa.mp3";

  group("语音落永久归档", () {
    test("首次取用即下载落盘，文件名保留 .mp3", () async {
      final File? f = await MediaArchive.instance.fileFor(voiceUrl);
      expect(f, isNotNull);
      expect(f!.path.endsWith(".mp3"), isTrue);
      expect(f.lengthSync(), audio.length);
      expect(fetchCount, 1);
    });

    test("第二次命中本地：零网络、字节一致", () async {
      final File? first = await MediaArchive.instance.fileFor(voiceUrl);
      final int afterFirst = fetchCount;
      final File? second = await MediaArchive.instance.fileFor(voiceUrl);
      expect(second?.path, first?.path);
      expect(fetchCount, afterFirst, reason: "归档命中后不得再发网络请求");
      expect(MediaArchive.instance.peek(voiceUrl)?.path, first?.path,
          reason: "同步 peek 必须命中（首帧直接出，不用等异步）");
    });

    test("播放格式按扩展名给，认不出来按 mp3", () {
      expect(voiceFormatOf(voiceUrl), "mp3");
      expect(voiceFormatOf("https://h/agent/voice/u/a.m4a?x=1"), "m4a");
      expect(voiceFormatOf("https://h/agent/voice/u/a"), "mp3");
    });
  });

  group("历史语音预热归档", () {
    ChatMessage withVoice(String id, String url) => ChatMessage(
          messageId: id,
          sessionId: "s",
          role: "assistant",
          text: "",
          timestamp: DateTime(2026, 12, 21),
          attachments: <MessageAttachment>[
            MessageAttachment(type: MessageAttachmentType.audio, url: url),
          ],
        );

    test("只收语音附件里的服务端语音资产", () async {
      warmHistoryVoiceMedia(<ChatMessage>[
        withVoice("m1", voiceUrl),
        withVoice("m2", "https://e.com/other.mp3"),
        // 非语音附件不预热
        ChatMessage(
          messageId: "m3",
          sessionId: "s",
          role: "user",
          text: "看图",
          timestamp: DateTime(2026, 12, 21),
          attachments: <MessageAttachment>[
            MessageAttachment(
              type: MessageAttachmentType.image,
              url: voiceUrl.replaceAll("voice/messages", "images"),
            ),
          ],
        ),
      ], cap: 8);

      // 预热走后台通道，等落盘完成（上限 2s，避免抖动）。
      File? landed;
      for (int i = 0; i < 40; i++) {
        landed = MediaArchive.instance.peek(voiceUrl);
        if (landed != null) break;
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      expect(landed, isNotNull, reason: "历史里的语音条应被预热落归档");
      expect(
        MediaArchive.instance.peek("https://e.com/other.mp3"),
        isNull,
        reason: "外链音频不归档",
      );
    });

    test("同一 URL 去重、超出上限不再收", () async {
      warmHistoryVoiceMedia(<ChatMessage>[
        withVoice("d1", voiceUrl),
        withVoice("d2", voiceUrl),
      ], cap: 1);
      await Future<void>.delayed(const Duration(milliseconds: 200));
      expect(fetchCount, lessThanOrEqualTo(1));
    });

    test("空语音列表不发任何请求", () async {
      warmHistoryVoiceMedia(<ChatMessage>[]);
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(fetchCount, 0);
    });
  });
}
