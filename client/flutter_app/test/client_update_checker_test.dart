import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/client_update_checker.dart";

void main() {
  group("compareVersions", () {
    test("点分数字逐段比较，不受字符串字典序误导", () {
      // 字符串直接比较会得到 "0.1.15" < "0.1.9" 的相反结果
      expect(compareVersions("0.1.15", "0.1.9"), greaterThan(0));
      expect(compareVersions("0.1.9", "0.1.15"), lessThan(0));
      expect(compareVersions("0.2.0", "0.1.99"), greaterThan(0));
      expect(compareVersions("0.10.0", "0.9.9"), greaterThan(0));
      expect(compareVersions("1.0.0", "0.99.99"), greaterThan(0));
    });

    test("相等与 build 尾缀忽略", () {
      // 本地版本来自 exe 资源（pubspec version 含 +build），manifest 是三段式
      expect(compareVersions("0.1.0+1", "0.1.0"), 0);
      expect(compareVersions("0.1.0", "0.1.0"), 0);
      expect(compareVersions("1.2.3+42", "1.2.3+7"), 0);
    });

    test("段数不齐时短侧补零", () {
      expect(compareVersions("0.1", "0.1.0"), 0);
      expect(compareVersions("0.1.1", "0.1"), greaterThan(0));
    });

    test("非法段按 0 处理不抛异常", () {
      expect(compareVersions("0.1.x", "0.1.0"), 0);
      expect(compareVersions("", "0.0.0"), 0);
    });
  });

  group("ClientManifest.fromJson", () {
    test("完整字段解析", () {
      final ClientManifest m = ClientManifest.fromJson(<String, dynamic>{
        "ok": true,
        "latest": "0.2.0",
        "minVersion": "0.1.5",
        "url": "https://obs.example.com/NextBot-Setup-0.2.0.exe",
        "notes": "修复若干问题",
        "channel": "byok",
      });
      expect(m.latest, "0.2.0");
      expect(m.minVersion, "0.1.5");
      expect(m.url, startsWith("https://"));
      expect(m.notes, "修复若干问题");
      expect(m.channel, "byok");
    });

    test("字段缺失时回退默认（channel=byok，其余空串）", () {
      final ClientManifest m = ClientManifest.fromJson(<String, dynamic>{
        "latest": "0.2.0",
        "minVersion": "0.1.5",
      });
      expect(m.url, "");
      expect(m.notes, "");
      expect(m.channel, "byok");
      expect(m.blockmap, isNull);
    });

    test("blockmap 解析：字段完整保留，残缺字段丢弃", () {
      final ClientManifest full = ClientManifest.fromJson(<String, dynamic>{
        "latest": "0.2.12",
        "minVersion": "0.2.0",
        "url": "https://cdn.example.com/NEXTBOT.apk",
        "sha256": "full-sha",
        "blockmap": <String, dynamic>{
          "url": "https://cdn.example.com/0.2.12-abcd.blockmap",
          "size": 322612,
          "sha256": "bm-sha",
        },
      });
      expect(full.blockmap, isNotNull);
      expect(full.blockmap!.url, "https://cdn.example.com/0.2.12-abcd.blockmap");
      expect(full.blockmap!.size, 322612);
      expect(full.blockmap!.sha256, "bm-sha");

      final ClientManifest broken = ClientManifest.fromJson(<String, dynamic>{
        "latest": "0.2.12",
        "minVersion": "0.2.0",
        "url": "https://cdn.example.com/NEXTBOT.apk",
        "blockmap": <String, dynamic>{
          "url": "https://cdn.example.com/x.blockmap",
          "size": 100,
          // 缺 sha256：客户端无法校验，必须丢弃
        },
      });
      expect(broken.blockmap, isNull);
    });
  });

  group("ABI 分包变体 resolvedForAbi", () {
    ClientManifest manifestWithVariants() => ClientManifest.fromJson(<String, dynamic>{
      "latest": "0.2.11",
      "minVersion": "0.2.0",
      "url": "https://cdn.example.com/NEXTBOT.apk",
      "notes": "流畅度优化",
      "channel": "byok",
      "sha256": "fat-sha",
      "blockmap": <String, dynamic>{
        "url": "https://cdn.example.com/fat.blockmap",
        "size": 300,
        "sha256": "fat-bm-sha",
      },
      "variants": <String, dynamic>{
        "arm64-v8a": <String, dynamic>{
          "url": "https://cdn.example.com/NEXTBOT-arm64-v8a.apk",
          "sha256": "arm64-sha",
          "blockmap": <String, dynamic>{
            "url": "https://cdn.example.com/arm64.blockmap",
            "size": 280,
            "sha256": "arm64-bm-sha",
          },
        },
        "armeabi-v7a": <String, dynamic>{
          "url": "https://cdn.example.com/NEXTBOT-armeabi-v7a.apk",
          "sha256": "arm32-sha",
        },
      },
    });

    test("命中变体：url/sha256/blockmap 换成 ABI 包，版本字段不变", () {
      final ClientManifest r =
          manifestWithVariants().resolvedForAbi("arm64-v8a");
      expect(r.url, "https://cdn.example.com/NEXTBOT-arm64-v8a.apk");
      expect(r.sha256, "arm64-sha");
      expect(r.latest, "0.2.11");
      expect(r.notes, "流畅度优化");
      expect(r.blockmap!.sha256, "arm64-bm-sha");
      expect(r.blockmap!.size, 280);
    });

    test("变体无 blockmap：保留主清单 blockmap（跨变体兜底）", () {
      final ClientManifest r =
          manifestWithVariants().resolvedForAbi("armeabi-v7a");
      expect(r.url, endsWith("armeabi-v7a.apk"));
      expect(r.sha256, "arm32-sha");
      expect(r.blockmap!.sha256, "fat-bm-sha");
    });

    test("ABI 不匹配 / 空 ABI / 老清单无 variants：原样返回", () {
      final ClientManifest m = manifestWithVariants();
      expect(m.resolvedForAbi("x86_64").url, endsWith("NEXTBOT.apk"));
      expect(m.resolvedForAbi("").url, endsWith("NEXTBOT.apk"));
      final ClientManifest old = ClientManifest.fromJson(<String, dynamic>{
        "latest": "0.2.0",
        "minVersion": "0.1.0",
        "url": "https://cdn.example.com/NEXTBOT.apk",
      });
      expect(old.resolvedForAbi("arm64-v8a").url, endsWith("NEXTBOT.apk"));
    });
  });
}
