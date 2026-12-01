import "dart:convert";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:nextbot/core/services/profile_manage_api.dart";

void main() {
  test("legacy profile records remain visibly unverified", () {
    final ProfileFactItem fact = ProfileFactItem.fromJson(<String, dynamic>{"field": "爱好", "value": "游泳"});
    expect(fact.claim.label, "待核实");
    expect(fact.claim.quotes, isEmpty);
  });
  test("profile payload preserves evidence, scope and pending IDs", () {
    final ProfileManageData data = ProfileManageData.fromJson(<String, dynamic>{
      "pendingClaims": <dynamic>[<String, dynamic>{"id": "p1", "topic": "语气", "note": "邮件语气", "kind": "preference",
        "metadata": <String, dynamic>{"epistemicStatus": "inferred", "verification": "needs_review", "scope": "邮件",
          "evidence": <dynamic>[<String, dynamic>{"quote": "我写邮件时要正式一点"}]}}],
    });
    expect(data.pendingClaims.single.id, "p1");
    expect(data.pendingClaims.single.claim.scope, "邮件");
    expect(data.pendingClaims.single.claim.quotes.single, "我写邮件时要正式一点");
    expect(data.pendingClaims.single.claim.label, "待核实");
  });
  test("review and correction use explicit mutation contracts", () async {
    final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];
    final ProfileManageApi api = ProfileManageApi(baseUrl: "http://profile.test", client: MockClient((http.Request request) async {
      sent.add(jsonDecode(request.body) as Map<String, dynamic>);
      return http.Response('{"ok":true}', 200);
    }));
    expect(await api.reviewClaim("p1", confirm: false), isTrue);
    expect(sent[0]["action"], "reject");
    expect(sent[0]["id"], "p1");
    expect(await api.correctFact("居住地", "成都"), isTrue);
    expect(sent[1]["changeKind"], "correction");
    expect(sent[1]["value"], "成都");
  });
}
