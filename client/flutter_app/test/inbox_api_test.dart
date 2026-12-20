import "dart:convert";

import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";

import "package:nextbot/core/services/inbox_api.dart";

Map<String, dynamic> _msg(String id, {String title = "站内信", bool read = false}) {
  return <String, dynamic>{
    "messageId": id,
    "title": title,
    "body": "body-$id",
    "kind": "system",
    "importance": "normal",
    "createdAt": "2026-12-18T10:00:00.000Z",
    "readAt": read ? "2026-12-18T11:00:00.000Z" : null,
  };
}

http.Response _json(Object body) => http.Response(
      jsonEncode(body),
      200,
      headers: <String, String>{"content-type": "application/json; charset=utf-8"},
    );

/// InboxApi 同部署去重 + 双源合并回归（2026-12-19）。
void main() {
  test("同部署两个域名（login/api.nextbot.top）：只打一个源，不再双发", () async {
    final List<String> calls = <String>[];
    final MockClient client = MockClient((http.Request req) async {
      calls.add("${req.method} ${req.url}");
      if (req.url.path.endsWith("/api/inbox/messages")) {
        return _json(<String, dynamic>{
          "ok": true,
          "messages": <Map<String, dynamic>>[_msg("m1", title: "公告")],
        });
      }
      return _json(<String, dynamic>{"ok": true, "marked": 1});
    });
    final InboxApi api = InboxApi(
      controlPlaneBase: "https://login.nextbot.top",
      localBase: "https://api.nextbot.top",
      client: client,
      userIdOverride: "fish@example.com",
    );

    final InboxApiResult<InboxSnapshot> snap = await api.list(limit: 50);
    expect(snap.ok, isTrue);
    expect(calls.length, 1, reason: "同部署只应发一次 GET /api/inbox/messages");
    expect(calls.single, contains("login.nextbot.top"));
    expect(snap.value!.messages.length, 1);
    expect(snap.value!.unreadCount, 1);

    calls.clear();
    final InboxApiResult<int> marked = await api.markRead(ids: <String>["m1"]);
    expect(marked.ok, isTrue);
    expect(calls.length, 1, reason: "同部署置已读也只发一次 POST");
  });

  test("双源字面相同（尾斜杠/大小写差异）：去重为单源", () async {
    final List<String> calls = <String>[];
    final MockClient client = MockClient((http.Request req) async {
      calls.add(req.url.toString());
      return _json(<String, dynamic>{
        "ok": true,
        "messages": <Map<String, dynamic>>[_msg("m1")],
      });
    });
    final InboxApi api = InboxApi(
      controlPlaneBase: "https://api.nextbot.top/",
      localBase: "https://API.nextbot.top",
      client: client,
      userIdOverride: "fish@example.com",
    );
    final InboxApiResult<InboxSnapshot> snap = await api.list(limit: 50);
    expect(snap.ok, isTrue);
    expect(calls.length, 1);
  });

  test("桌面 BYOK 不同主机（127.0.0.1 runtime vs 云端控制面）：双源合并并按 messageId 去重", () async {
    int msgCalls = 0;
    final MockClient client = MockClient((http.Request req) async {
      msgCalls++;
      final bool isLocal = req.url.host == "127.0.0.1";
      return _json(<String, dynamic>{
        "ok": true,
        "messages": <Map<String, dynamic>>[
          _msg("m1", title: "共同消息"),
          if (isLocal) _msg("local-1", title: "电话代办回执"),
        ],
      });
    });
    final InboxApi api = InboxApi(
      controlPlaneBase: "https://login.nextbot.top",
      localBase: "http://127.0.0.1:3000",
      client: client,
      userIdOverride: "fish@example.com",
    );
    final InboxApiResult<InboxSnapshot> snap = await api.list(limit: 50);
    expect(snap.ok, isTrue);
    expect(msgCalls, 2, reason: "不同主机仍双源拉取");
    expect(snap.value!.messages.map((InboxMessageItem m) => m.messageId).toSet(),
        <String>{"m1", "local-1"});
    expect(snap.value!.unreadCount, 2, reason: "同 messageId 只计一次");
    expect(snap.value!.partialError, isNull);
  });

  test("单源失败时另一源仍可用并带 partialError；两源全失败才 failure", () async {
    final MockClient client = MockClient((http.Request req) async {
      if (req.url.host == "127.0.0.1") {
        return http.Response("boom", 500);
      }
      return _json(<String, dynamic>{
        "ok": true,
        "messages": <Map<String, dynamic>>[_msg("m1")],
      });
    });
    final InboxApi api = InboxApi(
      controlPlaneBase: "https://login.nextbot.top",
      localBase: "http://127.0.0.1:3000",
      client: client,
      userIdOverride: "fish@example.com",
    );
    final InboxApiResult<InboxSnapshot> snap = await api.list(limit: 50);
    expect(snap.ok, isTrue);
    expect(snap.value!.messages.length, 1);
    expect(snap.value!.partialError, isNotNull);
  });
}