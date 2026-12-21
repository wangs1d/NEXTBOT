// 账号隔离回归：MobilePageCache 的 key 收窄必须是单射的——两个不同的账号
// 即使只差特殊字符（a+b@x.com vs a_b@x.com），也不能落到同一个缓存槽位，
// 否则换号后 stale-while-revalidate 会把上一账号的动态/订阅数据先上屏。
library;

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/mobile_ui/mobile_page_cache.dart";

void main() {
  test("MobilePageCache：不同账号的 key 不会撞到同一个缓存槽位", () async {
    final String stamp = DateTime.now().microsecondsSinceEpoch.toString();
    final String keyPlus = "dynamics_isolate+$stamp@x.com";
    final String keyUnderscore = "dynamics_isolate_$stamp@x.com";

    MobilePageCache.instance.write(keyPlus, <String, dynamic>{"owner": "plus"});
    MobilePageCache.instance.write(
      keyUnderscore,
      <String, dynamic>{"owner": "underscore"},
    );

    final Map<String, dynamic>? a = await MobilePageCache.instance.read(keyPlus);
    final Map<String, dynamic>? b =
        await MobilePageCache.instance.read(keyUnderscore);
    expect(a?["owner"], "plus");
    expect(b?["owner"], "underscore");
  });

  test("MobilePageCache：订阅缓存按账号分桶，换号不串数据", () async {
    final String stamp = DateTime.now().microsecondsSinceEpoch.toString();
    final String actorA = "2378709729+$stamp@qq.com";
    final String actorB = "2378709729_$stamp@qq.com";

    MobilePageCache.instance.write(
      "dynamics-subscriptions_$actorA",
      <String, dynamic>{
        "ok": true,
        "subscriptions": <String, dynamic>{"count": 1, "items": [{"id": "a"}]},
      },
    );

    final Map<String, dynamic>? forB = await MobilePageCache.instance
        .read("dynamics-subscriptions_$actorB");
    expect(forB, isNull, reason: "B 账号不应读到 A 账号的订阅缓存");

    final Map<String, dynamic>? forA = await MobilePageCache.instance
        .read("dynamics-subscriptions_$actorA");
    expect(forA?["ok"], true);
  });
}
