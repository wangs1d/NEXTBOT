// 真机/本机 mDNS 发现探针：dart run tool/ha_mdns_probe.dart
// 在局域网里浏览 _home-assistant._tcp.local，打印发现的 HA 实例与打开地址。
import "dart:io";

import "package:nextbot/core/services/ha_mdns_discovery.dart";

Future<void> main() async {
  stdout.writeln("mDNS 搜索 _home-assistant._tcp.local …");
  final List<HaDiscoveredInstance> found =
      await discoverHomeAssistant(timeout: const Duration(seconds: 4));
  if (found.isEmpty) {
    stdout.writeln("没发现 HA 实例（可能 HA 未广播 zeroconf，或当前网络屏蔽组播/单播回包）");
    exitCode = 2;
    return;
  }
  for (final HaDiscoveredInstance i in found) {
    stdout.writeln("- ${i.name} · ${i.url} (host=${i.host} port=${i.port}) uuid=${i.uuid ?? ""}");
  }
}