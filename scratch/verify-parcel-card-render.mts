/**
 * 用今天实测的两个单号验证卡片渲染链路（2026-12-31）：
 *   ① 真实查一次（免 key 菜鸟通道）拿真实轨迹；
 *   ② 按 dynamics.ts 的同一逻辑算 badge（品牌色块）与 itemLabel（商品名）；
 *   ③ 打印最终卡片 JSON（手机端按它渲染）。
 */
import { createCainiaoPublicProvider } from "../server/src/services/parcel-tracking/cainiao-public-provider.js";
import { parcelCarrierStyle, PARCEL_STATUS_LABEL } from "../server/src/services/parcel-tracking/parcel-status.js";
import { extractItemLabelFromSources } from "../server/src/services/parcel-tracking/parcel-item-label.js";

const provider = createCainiaoPublicProvider();
const CASES = [
  { trackingNo: "JDVD11464010330", note: "京东物流真实运单号" },
  { trackingNo: "3724418005815828", note: "京东订单号（非运单号）" },
];

for (const c of CASES) {
  console.log(`\n━━━ ${c.trackingNo}（${c.note}）━━━`);
  const r = await provider.query({ num: c.trackingNo });
  if (!r.ok) {
    console.log("查询结果:", JSON.stringify(r));
    continue;
  }
  const style = parcelCarrierStyle(r.com, null);
  // 与 dynamics.ts 相同：文本池 = 该单号关联的文本（这里手头只有轨迹节点文本）
  const texts = r.nodes.map((n) => n.text);
  const itemLabel = extractItemLabelFromSources(texts, c.trackingNo);
  const card = {
    cardType: "parcel_tracking",
    cardId: `parcel_${c.trackingNo}`,
    title: `${style.name} ${PARCEL_STATUS_LABEL[r.status] ?? r.status}`,
    badge: { short: style.short, color: style.color }, // 承运商色块（修复后必带）
    itemLabel, // 商品/备注名（有才渲染小组件）
    status: r.status,
    latestText: r.nodes[0]?.text ?? null,
    nodes: r.nodes.length,
  };
  console.log(JSON.stringify(card, null, 2));
  console.log("轨迹前 3 条:", texts.slice(0, 3));
}
