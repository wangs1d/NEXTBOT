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
      "patches": <String, dynamic>{
        "0.2.10": <String, dynamic>{
          "url": "https://cdn.example.com/0.2.10-to-0.2.11.patch",
          "size": 100,
          "sha256": "fat-patch-sha",
          "baseSize": 1000,
        },
      },
      "variants": <String, dynamic>{
        "arm64-v8a": <String, dynamic>{
          "url": "https://cdn.example.com/NEXTBOT-arm64-v8a.apk",
          "sha256": "arm64-sha",
          "patches": <String, dynamic>{
            "0.2.10": <String, dynamic>{
              "url": "https://cdn.example.com/arm64-0.2.10-to-0.2.11.patch",
              "size": 40,
              "sha256": "arm64-patch-sha",
              "baseSize": 500,
            },
          },
        },
        "armeabi-v7a": <String, dynamic>{
          "url": "https://cdn.example.com/NEXTBOT-armeabi-v7a.apk",
          "sha256": "arm32-sha",
        },
      },
    });

    test("命中变体：url/sha256/patches 换成 ABI 包，版本字段不变", () {
      final ClientManifest r =
          manifestWithVariants().resolvedForAbi("arm64-v8a");
      expect(r.url, "https://cdn.example.com/NEXTBOT-arm64-v8a.apk");
      expect(r.sha256, "arm64-sha");
      expect(r.latest, "0.2.11");
      expect(r.notes, "流畅度优化");
      expect(r.patches["0.2.10"]!.sha256, "arm64-patch-sha");
      expect(r.patches["0.2.10"]!.size, 40);
    });

    test("变体无 patches：保留主清单补丁表（补丁可跨变体复用兜底）", () {
      final ClientManifest r =
          manifestWithVariants().resolvedForAbi("armeabi-v7a");
      expect(r.url, endsWith("armeabi-v7a.apk"));
      expect(r.sha256, "arm32-sha");
      expect(r.patches["0.2.10"]!.sha256, "fat-patch-sha");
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
