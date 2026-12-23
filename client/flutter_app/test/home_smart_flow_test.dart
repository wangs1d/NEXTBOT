import "dart:convert";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/ha_mdns_discovery.dart";
import "package:nextbot/features/home/home_oauth_webview_page.dart";

/// 手工拼一个 mDNS 响应包：PTR(service → instance) + SRV(压缩指针到 instance) + TXT + A
Uint8List buildFakeMdnsResponse() {
  final BytesBuilder b = BytesBuilder();

  void u16(int v) => b.add(<int>[(v >> 8) & 0xff, v & 0xff]);
  void u32(int v) => b.add(<int>[(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  List<int> name(String full) {
    final List<int> out = <int>[];
    for (final String label in full.split(".")) {
      final List<int> bytes = utf8.encode(label);
      out.add(bytes.length);
      out.addAll(bytes);
    }
    out.add(0);
    return out;
  }

  // header: ID=0x1234, flags=0x8400(response+AA), QD=0, AN=1, NS=0, AR=3
  u16(0x1234);
  u16(0x8400);
  u16(0);
  u16(1);
  u16(0);
  u16(3);

  const String instance = "NextBot Home._home-assistant._tcp.local";
  const String host = "ha-test.local";
  final List<int> serviceName = name("_home-assistant._tcp.local");

  // PTR record
  b.add(serviceName);
  u16(12); // PTR
  u16(0x0001);
  u32(120);
  final List<int> ptrRdata = name(instance);
  u16(ptrRdata.length);
  final int instanceOffset = b.length;
  b.add(ptrRdata);

  // SRV record: name = 压缩指针 → instance（offset | 0xC000）
  b.add(<int>[0xc0 | ((instanceOffset >> 8) & 0x3f), instanceOffset & 0xff]);
  u16(33); // SRV
  u16(0x8001); // cache-flush
  u32(120);
  final List<int> srvRdata = <int>[0, 0, 0, 0, (8123 >> 8) & 0xff, 8123 & 0xff, ...name(host)];
  u16(srvRdata.length);
  b.add(srvRdata);

  // TXT record
  b.add(<int>[0xc0 | ((instanceOffset >> 8) & 0x3f), instanceOffset & 0xff]);
  u16(16); // TXT
  u16(0x8001);
  u32(120);
  final List<int> txt = <int>[];
  for (final String kv in const <String>[
    "location_name=测试家",
    "internal_url=http://192.168.1.10:8123",
    "external_url=",
    "uuid=0123456789abcdef",
    "version=2026.12.3",
  ]) {
    final List<int> kb = utf8.encode(kv);
    txt.add(kb.length);
    txt.addAll(kb);
  }
  u16(txt.length);
  b.add(txt);

  // A record for host
  b.add(name(host));
  u16(1); // A
  u16(0x8001);
  u32(120);
  u16(4);
  b.add(<int>[192, 168, 1, 10]);

  return Uint8List.fromList(b.toBytes());
}

void main() {
  group("HA OAuth 回调 URL 解析", () {
    test("nextbot://home-auth?code&state 解析出 code/state", () {
      final HomeAuthCallback? cb = parseHomeAuthCallbackUrl(
        "nextbot://home-auth?code=abc123&state=st%3D1",
      );
      expect(cb, isNotNull);
      expect(cb!.code, "abc123");
      expect(cb.state, "st=1");
      expect(cb.error, isNull);
    });

    test("下一跳的 nextbot://push 或其他 URL 不误判成回调", () {
      expect(parseHomeAuthCallbackUrl("nextbot://push?id=1"), isNull);
      expect(parseHomeAuthCallbackUrl("https://example.com/?code=1"), isNull);
      expect(parseHomeAuthCallbackUrl("http://192.168.1.10:8123/auth/authorize"), isNull);
    });

    test("error 回调带错误说明", () {
      final HomeAuthCallback? cb = parseHomeAuthCallbackUrl(
        "nextbot://home-auth?error=access_denied&error_description=user%20denied",
      );
      expect(cb, isNotNull);
      expect(cb!.code, isNull);
      expect(cb.error, "user denied");
    });
  });

  group("HA mDNS 发现解析", () {
    test("解析 PTR/SRV/TXT/A 并拼出可打开地址", () {
      final List<MdnsRecord> records = parseMdnsResponse(buildFakeMdnsResponse());
      final List<HaDiscoveredInstance> found = buildHaInstances(records);
      expect(found.length, 1);
      final HaDiscoveredInstance inst = found.single;
      expect(inst.name, "测试家");
      expect(inst.host, "192.168.1.10");
      expect(inst.port, 8123);
      expect(inst.url, "http://192.168.1.10:8123");
      expect(inst.externalUrl, "");
      expect(inst.uuid, "0123456789abcdef");
      expect(inst.txt["version"], "2026.12.3");
    });

    test("没有 internal_url 时按 IP:端口拼地址", () {
      final List<MdnsRecord> records = parseMdnsResponse(buildFakeMdnsResponse())
          .where((MdnsRecord r) => r.type != 16)
          .toList();
      final List<HaDiscoveredInstance> found = buildHaInstances(records);
      expect(found.length, 1);
      expect(found.single.name, "NextBot Home");
      expect(found.single.url, "http://192.168.1.10:8123");
    });

    test("PTR 查询报文：QU 位=1，qtype=PTR，服务名 _home-assistant._tcp.local", () {
      final Uint8List q = buildHaPtrQuery(0x4321);
      final ByteData bd = ByteData.sublistView(q);
      expect(bd.getUint16(0), 0x4321);
      expect(bd.getUint16(4), 1);
      final String tail = ascii.decode(q.sublist(12, q.length - 4));
      expect(tail, contains("_home-assistant"));
      expect(tail, contains("_tcp"));
      expect(tail, contains("local"));
      expect(bd.getUint16(q.length - 4), 12);
      expect(bd.getUint16(q.length - 2), 0x8001);
    });
  });
}