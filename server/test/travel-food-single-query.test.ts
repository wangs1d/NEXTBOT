import test from "node:test";
import assert from "node:assert/strict";

/**
 * 美食推荐调用预算（2026-12-13 定稿）：一次 keyword-search 拿全城美食商品，
 * 结果不截断；只有不足 3 家才用 美食街 POI 兜底一次。此前「城市美食 → 餐厅
 * → 特色小吃」串行三次、再叠 4 条 POI，且逐店补图还会为每家店再打一次 CLI。
 */

const { lookupFlyaiFoodPicks } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);
type FlyAiRunResult = import("../src/services/booking/quote/flyai-quote-source.js").FlyAiRunResult;

const envelope = (items: unknown[]): FlyAiRunResult => ({
  ok: true,
  stdout: JSON.stringify({
    status: items.length ? 0 : 1,
    message: items.length ? "success" : "暂无结果",
    data: { itemList: items },
  }),
  stderr: "",
});

const product = (title: string, pic: string) => ({
  info: { title, picUrl: pic, price: "88.00", rate: "4.8" },
});

test("商品足够：全城美食只打一次 keyword-search，且不按条数截断", async () => {
  const calls: string[] = [];
  const store = (name: string, n: number) =>
    product(`${name}小吃套餐${n}`, `https://example.invalid/${name}-${n}.jpg`);
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    if (args[0] === "keyword-search") {
      return envelope([
        store("中山路沙茶面", 1),
        store("曾厝垵海鲜", 2),
        store("八市花生汤", 3),
        store("局口街肉粽", 4),
        store("沙坡尾土笋冻", 5),
        store("鼓浪屿鱼丸", 6),
        store("大元路卤味", 7),
      ]);
    }
    return envelope([]);
  };

  const picks = await lookupFlyaiFoodPicks("测试城甲", runner);

  assert.equal(
    calls.filter((c) => c.startsWith("keyword-search")).length,
    1,
    `只该有一次商品检索，实际：${calls.join(" | ")}`,
  );
  assert.equal(
    calls.filter((c) => c.startsWith("search-poi")).length,
    0,
    "商品够了就不该再打 POI 兜底",
  );
  assert.equal(picks.length, 7, "飞猪回了多少家就保留多少家，不在取数层截断");
});

test("商品为空：只补一次 美食街 POI（不再跑 夜市/小吃/海鲜 三条）", async () => {
  const calls: string[] = [];
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    return envelope([]);
  };

  await lookupFlyaiFoodPicks("测试城乙", runner);

  assert.equal(calls.length, 2, `只该有「商品 + 一次 POI 兜底」，实际：${calls.join(" | ")}`);
  assert.ok(calls[0]!.startsWith("keyword-search"), calls[0]);
  assert.ok(calls[1]!.startsWith("search-poi"), calls[1]);
  assert.ok(calls[1]!.includes("美食街"), `兜底关键词应固定为 美食街，实际：${calls[1]}`);
});
