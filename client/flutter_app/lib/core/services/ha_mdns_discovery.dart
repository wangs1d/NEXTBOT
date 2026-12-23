import "dart:async";
import "dart:convert" show ascii, utf8;
import "dart:io";
import "dart:typed_data";

/// 局域网 mDNS 发现的 Home Assistant 实例（`_home-assistant._tcp.local`，HA 的 zeroconf 集成广播）。
///
/// 字段来自 HA 的 mDNS 服务记录（TXT）：
///   location_name / uuid / version / internal_url / external_url。
class HaDiscoveredInstance {
  const HaDiscoveredInstance({
    required this.name,
    required this.host,
    required this.port,
    required this.txt,
    this.internalUrl,
    this.externalUrl,
    this.uuid,
  });

  /// 实例显示名（TXT 的 location_name，缺省取实例名）
  final String name;

  /// 实例 IP（A 记录）或 mDNS 主机名
  final String host;

  /// HA HTTP 端口（8123，或 Supervisor 下的 80）
  final int port;

  /// 原始 TXT 键值
  final Map<String, String> txt;

  final String? internalUrl;
  final String? externalUrl;
  final String? uuid;

  /// 手机端可打开的 HA 地址：优先 HA 自己声明过的 internal_url（局域网），其次按 IP:端口拼
  String get url {
    final String? inner = internalUrl;
    if (inner != null && inner.isNotEmpty) return inner;
    final String hostPart = host.contains(":") ? "[$host]" : host;
    return "http://$hostPart:$port";
  }

  @override
  String toString() => "HaDiscoveredInstance($name, $url)";
}

/// 解析后的单条 DNS 资源记录（mDNS 用到的子集）
class MdnsRecord {
  const MdnsRecord({
    required this.name,
    required this.type,
    this.target,
    this.port,
    this.txt,
    this.ipv4,
  });

  final String name;
  final int type;

  /// PTR 目标 / SRV target / CNAME
  final String? target;
  final int? port;
  final Map<String, String>? txt;
  final String? ipv4;
}

const int _kTypeA = 1;
const int _kTypePtr = 12;
const int _kTypeTxt = 16;
const int _kTypeSrv = 33;

const String _kHaService = "_home-assistant._tcp.local";

String _normName(String n) {
  String s = n.toLowerCase();
  while (s.endsWith(".")) {
    s = s.substring(0, s.length - 1);
  }
  return s;
}

class _NameReader {
  _NameReader(this.data);
  final Uint8List data;

  /// 读取 DNS 名称（支持压缩指针），返回 (完整名称, 下一个读取位置)
  (String, int) readName(int offset) {
    final List<String> labels = <String>[];
    int pos = offset;
    int? jumpBack;
    int guard = 0;
    while (pos < data.length && guard++ < 128) {
      final int len = data[pos];
      if (len == 0) {
        pos += 1;
        break;
      }
      if ((len & 0xc0) == 0xc0) {
        if (pos + 1 >= data.length) break;
        final int ptr = ((len & 0x3f) << 8) | data[pos + 1];
        jumpBack ??= pos + 2;
        if (ptr >= data.length) break;
        pos = ptr;
        continue;
      }
      if (pos + 1 + len > data.length) break;
      labels.add(utf8.decode(data.sublist(pos + 1, pos + 1 + len), allowMalformed: true));
      pos += 1 + len;
    }
    return (labels.join("."), jumpBack ?? pos);
  }
}

int _u16(Uint8List d, int o) => (d[o] << 8) | d[o + 1];

/// 解析一个 mDNS 响应包（或 query 附带的 answer）里的全部资源记录。导出供单测喂手写报文。
List<MdnsRecord> parseMdnsResponse(Uint8List data) {
  if (data.length < 12) return const <MdnsRecord>[];
  final int qd = _u16(data, 4);
  final int an = _u16(data, 6);
  final int ns = _u16(data, 8);
  final int ar = _u16(data, 10);
  final _NameReader reader = _NameReader(data);
  int pos = 12;
  // 跳过问题段
  for (int i = 0; i < qd && pos < data.length; i++) {
    final (_, int next) = reader.readName(pos);
    pos = next + 4;
  }
  final List<MdnsRecord> out = <MdnsRecord>[];
  final int total = an + ns + ar;
  for (int i = 0; i < total && pos + 10 <= data.length; i++) {
    final (String name, int afterName) = reader.readName(pos);
    pos = afterName;
    if (pos + 10 > data.length) break;
    final int type = _u16(data, pos);
    final int rdLen = _u16(data, pos + 8);
    final int rdStart = pos + 10;
    final int rdEnd = rdStart + rdLen;
    if (rdEnd > data.length) break;
    pos = rdEnd;
    switch (type) {
      case _kTypePtr:
        {
          final (String target, _) = reader.readName(rdStart);
          out.add(MdnsRecord(name: name, type: type, target: target));
          break;
        }
      case _kTypeSrv:
        {
          if (rdLen < 6) break;
          final int port = _u16(data, rdStart + 4);
          final (String target, _) = reader.readName(rdStart + 6);
          out.add(MdnsRecord(name: name, type: type, target: target, port: port));
          break;
        }
      case _kTypeTxt:
        {
          final Map<String, String> map = <String, String>{};
          int p = rdStart;
          while (p < rdEnd) {
            final int l = data[p];
            final int s = p + 1;
            final int e = s + l;
            if (e > rdEnd) break;
            final String entry = utf8.decode(data.sublist(s, e), allowMalformed: true);
            final int eq = entry.indexOf("=");
            if (eq > 0) {
              map[entry.substring(0, eq)] = entry.substring(eq + 1);
            } else if (entry.isNotEmpty) {
              map[entry] = "";
            }
            p = e;
          }
          out.add(MdnsRecord(name: name, type: type, txt: map));
          break;
        }
      case _kTypeA:
        {
          if (rdLen == 4) {
            final String ip = "${data[rdStart]}.${data[rdStart + 1]}.${data[rdStart + 2]}.${data[rdStart + 3]}";
            out.add(MdnsRecord(name: name, type: type, ipv4: ip));
          }
          break;
        }
      default:
        break;
    }
  }
  return out;
}

/// 从若干条资源记录里拼出 HA 实例列表。导出供单测。
List<HaDiscoveredInstance> buildHaInstances(List<MdnsRecord> records) {
  final Map<String, String> srvTarget = <String, String>{};
  final Map<String, int> srvPort = <String, int>{};
  final Map<String, Map<String, String>> txtByInstance = <String, Map<String, String>>{};
  final Map<String, String> ipByHost = <String, String>{};
  final List<String> instances = <String>[];
  final Map<String, String> instanceRaw = <String, String>{};
  for (final MdnsRecord r in records) {
    final String name = _normName(r.name);
    if (r.type == _kTypePtr && name == _kHaService && r.target != null) {
      final String inst = _normName(r.target!);
      instanceRaw[inst] ??= r.target!;
      if (!instances.contains(inst)) instances.add(inst);
    } else if (r.type == _kTypeSrv && r.target != null && r.port != null) {
      srvTarget[name] = _normName(r.target!);
      srvPort[name] = r.port!;
    } else if (r.type == _kTypeTxt && r.txt != null) {
      txtByInstance[name] = <String, String>{...?txtByInstance[name], ...r.txt!};
    } else if (r.type == _kTypeA && r.ipv4 != null) {
      ipByHost[name] = r.ipv4!;
    }
  }
  final List<HaDiscoveredInstance> out = <HaDiscoveredInstance>[];
  for (final String inst in instances) {
    final String? hostName = srvTarget[inst];
    final int port = srvPort[inst] ?? 8123;
    final Map<String, String> txt = txtByInstance[inst] ?? const <String, String>{};
    final String? ip = hostName == null ? null : ipByHost[hostName];
    final String host = ip ?? hostName ?? "";
    if (host.isEmpty) continue;
    out.add(
      HaDiscoveredInstance(
        name: (txt["location_name"] ?? "").trim().isNotEmpty
            ? txt["location_name"]!.trim()
            : (instanceRaw[inst] ?? inst).split(".").first,
        host: host,
        port: port,
        txt: txt,
        internalUrl: txt["internal_url"],
        externalUrl: txt["external_url"],
        uuid: txt["uuid"],
      ),
    );
  }
  return out;
}

/// 构造一条 `_home-assistant._tcp.local` 的 PTR 查询（QU 位=1：要求单播回复到本 socket，
/// 这样 Android 不依赖 MulticastLock 收组播也能拿到应答）。
Uint8List buildHaPtrQuery(int txId) {
  final List<int> labels = <int>[];
  for (final String part in _kHaService.split(".")) {
    final List<int> bytes = ascii.encode(part);
    labels.add(bytes.length);
    labels.addAll(bytes);
  }
  labels.add(0);
  final int size = 12 + labels.length + 4;
  final Uint8List b = Uint8List(size);
  final ByteData bd = ByteData.sublistView(b);
  bd.setUint16(0, txId & 0xffff); // ID
  bd.setUint16(2, 0x0000); // 标准查询
  bd.setUint16(4, 1); // QDCOUNT=1
  int pos = 12;
  for (final int x in labels) {
    b[pos++] = x;
  }
  bd.setUint16(pos, _kTypePtr); // QTYPE=PTR
  bd.setUint16(pos + 2, 0x8001); // QCLASS=IN | QU（单播应答位）
  return b;
}

/// 在局域网里发现 Home Assistant 实例（mDNS `_home-assistant._tcp.local`）。
///
/// 超时返回已发现列表（找不到返回空列表，不抛异常）。
Future<List<HaDiscoveredInstance>> discoverHomeAssistant({
  Duration timeout = const Duration(seconds: 3),
}) async {
  RawDatagramSocket socket;
  try {
    socket = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
  } catch (_) {
    return <HaDiscoveredInstance>[];
  }
  final List<MdnsRecord> collected = <MdnsRecord>[];
  final Completer<void> done = Completer<void>();
  Timer? finishTimer;

  socket.broadcastEnabled = true;
  try {
    socket.multicastLoopback = true;
  } catch (_) {}

  final StreamSubscription<RawSocketEvent> sub = socket.listen((RawSocketEvent event) {
    if (event != RawSocketEvent.read) return;
    Datagram? dg = socket.receive();
    while (dg != null) {
      try {
        collected.addAll(parseMdnsResponse(dg.data));
      } catch (_) {}
      dg = socket.receive();
    }
    // 已经拼出完整实例（SRV+A 都有）就再等 300ms 收其它实例后提前结束
    if (buildHaInstances(collected).isNotEmpty && finishTimer == null) {
      finishTimer = Timer(const Duration(milliseconds: 300), () {
        if (!done.isCompleted) done.complete();
      });
    }
  });

  Future<void> sendQuery() async {
    try {
      final Uint8List q = buildHaPtrQuery(DateTime.now().microsecondsSinceEpoch & 0xffff);
      socket.send(q, InternetAddress("224.0.0.251"), 5353);
    } catch (_) {}
  }

  unawaited(sendQuery());
  final Timer retry = Timer(const Duration(milliseconds: 700), () => unawaited(sendQuery()));
  final Timer hardTimeout = Timer(timeout, () {
    if (!done.isCompleted) done.complete();
  });
  await done.future;
  retry.cancel();
  hardTimeout.cancel();
  finishTimer?.cancel();
  await sub.cancel();
  socket.close();
  return buildHaInstances(collected);
}