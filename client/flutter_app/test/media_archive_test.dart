import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/features/chat/media_archive.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "helpers/temp_path_provider.dart";

/// 2026-12-01 媒体本地归档（第一事实源）验收：
///   - 搜图/生图字节一定落本地，服务端 7 天清理后仍可加载；
///   - 加载链路**第一优先本地归档**（命中时不发网络）；
///   - 资料库清单里服务端已删的图，靠归档补回卡片。
void main() {
  /// 1x1 透明 PNG（真实可解码，避免 Image.file 报错干扰 pumpAndSettle）。
  final Uint8List png = base64Decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  );

  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
    ApiConfig.runtimeUserId = null;
    ApiConfig.installIdentityProvider = () => "inst_archive_test";
    MediaArchive.instance.resetForTest();
  });

  tearDown(() {
    MediaArchive.debugFetch = null;
    ApiConfig.installIdentityProvider = null;
  });

  Map<String, dynamic> libraryBody(List<Map<String, dynamic>> images) =>
      <String, dynamic>{
        "ok": true,
        "groups": <dynamic>[
          <String, dynamic>{
            "sessionId": "s1",
            "title": "找几张海边照片",
            "items": <String, dynamic>{"images": images},
          },
        ],
      };

  group("归档范围与键归一", () {
    test("只有资料库媒体进归档，头像/文件/音频不进", () {
      expect(MediaArchive.shouldArchive("http://h/agent/images/u/a.png"), isTrue);
      expect(
        MediaArchive.shouldArchive("http://h/agent/images/u/a.png?w=400"),
        isTrue,
      );
      expect(
        MediaArchive.shouldArchive("http://h/agent/travel-media/c.jpg"),
        isTrue,
      );
      expect(MediaArchive.shouldArchive("http://h/agent/files/u/a.pdf"), isFalse);
      expect(MediaArchive.shouldArchive("http://h/agent/audio/a.mp3"), isFalse);
      expect(MediaArchive.shouldArchive("/agent/images/u/a.png"), isFalse);
    });

    test("语音条进归档（2026-12-21：语音也要本地永久保存）", () {
      expect(
        MediaArchive.shouldArchive(
          "https://api.nextbot.top/agent/voice/messages/u/9f1c.mp3",
        ),
        isTrue,
      );
      // 其他音视频不误收：归档只认语音条这条路径。
      expect(MediaArchive.shouldArchive("http://h/media/a.mp4"), isFalse);
      expect(MediaArchive.shouldArchive("http://h/agent/voice/a.mp3"), isFalse);
    });

    test("用户照片进归档（2026-12-21：独立域 90 天，本地永久）", () {
      // 服务端把用户照片从生成图中拆出来（/agent/user-images/），归档白名单
      // 必须同步，否则换设备拉回的照片只进可淘汰缓存，空间一紧就没了。
      expect(
        MediaArchive.shouldArchive(
          "https://api.nextbot.top/agent/user-images/u/a.webp",
        ),
        isTrue,
      );
      expect(
        MediaArchive.shouldArchive(
          "https://api.nextbot.top/agent/user-images/u/a.webp?w=400",
        ),
        isTrue,
      );
      // 缩略图地址也要走同一套（聊天卡片 / 资料库网格拼 w=400）。
      expect(
        MediaArchive.cardThumbUrl(
          "https://api.nextbot.top/agent/user-images/u/a.webp",
        ),
        "https://api.nextbot.top/agent/user-images/u/a.webp?w=400",
      );
    });

    test("token / userId 进不了归档键（换 token 不重下）", () {
      expect(
        MediaArchive.stableUrl(
          "http://h/agent/images/u/a.png?token=t1&userId=inst_1&w=400",
        ),
        "http://h/agent/images/u/a.png?w=400",
      );
      expect(
        MediaArchive.keyFor("http://h/agent/images/u/a.png?token=t1"),
        MediaArchive.keyFor("http://h/agent/images/u/a.png?token=t2"),
      );
    });
  });

  group("清单同步 = 永久落盘", () {
    test("syncFromLibrary 把原图与缩略图都落到本地归档并登记归属", () async {
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async =>
              http.Response.bytes(png, 200);

      final int n = await MediaArchive.instance.syncFromLibrary(
        libraryBody(<Map<String, dynamic>>[
          <String, dynamic>{
            "name": "1-aaaaaaaa.png",
            "url": "/agent/images/u/1-aaaaaaaa.png",
            "updatedAt": "2026-12-01T02:00:00.000Z",
            "size": png.length,
          },
        ]),
        httpBase: "http://h",
      );
      expect(n, 1);

      final List<ArchiveGroup> groups = await MediaArchive.instance.groups();
      expect(groups, hasLength(1));
      expect(groups.first.sessionId, "s1");
      expect(groups.first.title, "找几张海边照片");
      final ArchiveEntry entry = groups.first.images.single;
      expect(entry.name, "1-aaaaaaaa.png");
      expect(entry.thumb, isNotEmpty, reason: "缩略图也要落归档，离线网格才能出图");

      final File? f = await MediaArchive.instance.fileFor(
        "http://h/agent/images/u/1-aaaaaaaa.png",
      );
      expect(f, isNotNull);
      expect(f!.lengthSync(), png.length);
      // 归档必须落在 media_archive/ 目录，不是系统相册。
      // 真机 Android 由 _baseDir() 优先 getExternalStorageDirectory()（外部
      // 应用目录，文件管理器可见）；桌面 / 无外部存储的环境回退应用支持目录，
      // 所以这里只断言归档根目录名，不把平台路径写死。
      expect(f.path, contains("media_archive"));
    });

    test("只在本地归档里有、服务端已删的图，不因清单为空而消失", () async {
      int fetches = 0;
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async {
        fetches += 1;
        return http.Response.bytes(png, 200);
      };

      await MediaArchive.instance.syncFromLibrary(
        libraryBody(<Map<String, dynamic>>[
          <String, dynamic>{
            "name": "2-bbbbbbbb.png",
            "url": "/agent/images/u/2-bbbbbbbb.png",
            "updatedAt": "2026-12-01T02:00:00.000Z",
          },
        ]),
        httpBase: "http://h",
      );
      await MediaArchive.instance.flush();
      final int afterSync = fetches;
      expect(afterSync, greaterThan(0));

      // 模拟服务端 7 天保留期到期：清单里这张图彻底没了。
      await MediaArchive.instance.syncFromLibrary(
        <String, dynamic>{"ok": true, "groups": <dynamic>[]},
        httpBase: "http://h",
      );

      // 归档仍在，且重建出的分组不丢这张图。
      final List<ArchiveGroup> groups = await MediaArchive.instance.groups();
      expect(groups.single.images.single.name, "2-bbbbbbbb.png");

      // 关键验收：加载命中本地归档，**不发任何网络请求**。
      final File? local = await MediaArchive.instance.fileFor(
        "http://h/agent/images/u/2-bbbbbbbb.png",
      );
      expect(local, isNotNull);
      expect(fetches, afterSync, reason: "归档命中后不允许再走网络");
    });

    test("缓存层 fileFor 第一优先返回归档文件（全链路自动生效）", () async {
      int fetches = 0;
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async {
        fetches += 1;
        return http.Response.bytes(png, 200);
      };

      const String url = "http://h/agent/images/u/3-cccccccc.png";
      await MediaArchive.instance.syncFromLibrary(
        libraryBody(<Map<String, dynamic>>[
          <String, dynamic>{"name": "3-cccccccc.png", "url": "/agent/images/u/3-cccccccc.png"},
        ]),
        httpBase: "http://h",
      );
      final int afterSync = fetches;

      // 切换身份后服务端 URL 依然命中本地（归档按 actor 分区，同 actor 内零网络）。
      final File? viaCache = await MediaDiskCache.instance.fileFor(url);
      expect(viaCache, isNotNull);
      expect(fetches, afterSync);
      expect(
        MediaDiskCache.instance.peekFile(url)?.path,
        viaCache!.path,
        reason: "首帧同步查询也要命中归档，不能闪占位",
      );
    });
  });

  group("资料库合并（服务端清单 + 本地归档）", () {
    test("服务端清单为空时，用归档重建整张卡（字段与服务端同形）", () async {
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async =>
              http.Response.bytes(png, 200);
      await MediaArchive.instance.syncFromLibrary(
        libraryBody(<Map<String, dynamic>>[
          <String, dynamic>{
            "name": "5-eeeeeeee.png",
            "url": "/agent/images/u/5-eeeeeeee.png",
            "updatedAt": "2026-12-01T02:00:00.000Z",
            "size": png.length,
          },
        ]),
        httpBase: "http://h",
      );
      await MediaArchive.instance.flush();

      final Map<String, dynamic> merged =
          await MediaArchive.instance.mergedLibraryBody(<String, dynamic>{});
      final List<dynamic> groups = merged["groups"] as List<dynamic>;
      expect(groups, hasLength(1));
      expect(groups.first["sessionId"], "s1");
      expect(groups.first["title"], "找几张海边照片");
      final List<dynamic> images =
          (groups.first["items"] as Map)["images"] as List<dynamic>;
      expect(images, hasLength(1));
      expect(images.single["name"], "5-eeeeeeee.png");
      expect(images.single["url"], "/agent/images/u/5-eeeeeeee.png");
    });

    test("服务端只剩一张时，另一张从归档补回且不重复", () async {
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async =>
              http.Response.bytes(png, 200);
      await MediaArchive.instance.syncFromLibrary(
        libraryBody(<Map<String, dynamic>>[
          <String, dynamic>{"name": "6-ffffffff.png", "url": "/agent/images/u/6-ffffffff.png"},
          <String, dynamic>{"name": "7-gggggggg.png", "url": "/agent/images/u/7-gggggggg.png"},
        ]),
        httpBase: "http://h",
      );
      await MediaArchive.instance.flush();

      // 服务端 7 天清理后只剩 6 号图。
      final Map<String, dynamic> serverOnly = <String, dynamic>{
        "ok": true,
        "groups": <dynamic>[
          <String, dynamic>{
            "sessionId": "s1",
            "title": "找几张海边照片",
            "updatedAt": "2026-12-01T02:00:00.000Z",
            "items": <String, dynamic>{
              "images": <dynamic>[
                <String, dynamic>{
                  "name": "6-ffffffff.png",
                  "url": "/agent/images/u/6-ffffffff.png",
                  "updatedAt": "2026-12-01T02:00:00.000Z",
                },
              ],
            },
          },
        ],
      };

      final Map<String, dynamic> merged =
          await MediaArchive.instance.mergedLibraryBody(serverOnly);
      final List<dynamic> groups = merged["groups"] as List<dynamic>;
      expect(groups, hasLength(1));
      final List<dynamic> images =
          (groups.first["items"] as Map)["images"] as List<dynamic>;
      final List<String> names = <String>[
        for (final dynamic i in images) (i as Map)["name"].toString(),
      ];
      expect(names, hasLength(2));
      expect(names, containsAll(<String>["6-ffffffff.png", "7-gggggggg.png"]));
    });

    test("历史记录组永远排最后", () async {
      MediaArchive.debugFetch =
          (Uri uri, Map<String, String>? headers) async =>
              http.Response.bytes(png, 200);
      await MediaArchive.instance.syncFromLibrary(
        <String, dynamic>{
          "ok": true,
          "groups": <dynamic>[
            <String, dynamic>{
              "sessionId": "s1",
              "title": "有归属",
              "items": <String, dynamic>{
                "images": <dynamic>[
                  <String, dynamic>{"name": "8-hhhhhhhh.png", "url": "/agent/images/u/8-hhhhhhhh.png"},
                ],
              },
            },
            <String, dynamic>{
              "sessionId": "",
              "title": "",
              "items": <String, dynamic>{
                "images": <dynamic>[
                  <String, dynamic>{"name": "9-iiiiiiii.png", "url": "/agent/images/u/9-iiiiiiii.png"},
                ],
              },
            },
          ],
        },
        httpBase: "http://h",
      );
      await MediaArchive.instance.flush();

      final Map<String, dynamic> merged =
          await MediaArchive.instance.mergedLibraryBody(<String, dynamic>{});
      final List<dynamic> groups = merged["groups"] as List<dynamic>;
      expect(groups, hasLength(2));
      expect(groups.first["sessionId"], "s1");
      expect(groups.last["sessionId"], "");
    });
  });
}
