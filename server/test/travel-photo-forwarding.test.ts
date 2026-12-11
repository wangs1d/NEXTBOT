/**
 * 补图前移（照片链路提速）单测：
 * ① 行程读取时媒体库带图（travel-plan.decoratePlanWithMedia）
 *
 * 2026-12-10 必应直抓全链路退役（图源统一：飞猪官图 → 搜索端口 → Wikimedia），
 * bing-photos.ts 及其 murl 解析单测随之删除；本文件保留②的读取路径测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decoratePlanWithMedia } from '../src/routes/http/travel-plan.js';

// ─── 读取路径媒体库带图 ───

function planFixture() {
  return {
    planId: 'p1',
    days: [
      {
        index: 1,
        items: [
          { type: 'hotel', name: '同兴山庄' }, // 无图 → 库里有 → 带出
          { type: 'attraction', name: '万峰林', images: ['/travel/media/assets/baked.jpg'] }, // 已有图 → 不动
          { type: 'restaurant', name: '无名小馆' }, // 无图 → 库里也没有 → 保持
        ],
      },
      {
        index: 2,
        items: [{ type: 'attraction', name: '马岭河峡谷' }], // 第二天也要带出
      },
    ],
  };
}

test('decoratePlanWithMedia: 缺图条目从媒体库带图，已有图/库空的条目不动', () => {
  const lib = new Map<string, string[]>([
    ['hotel|同兴山庄', ['/travel/media/assets/poi-x/abc.jpg']],
    ['attraction|马岭河峡谷', ['/travel/media/assets/poi-y/def.jpg']],
  ]);
  const plan = planFixture();
  const out = decoratePlanWithMedia(plan, (type, name) => lib.get(`${type}|${name}`) ?? []);

  assert.deepEqual(out.days[0]!.items[0]!.images, ['/travel/media/assets/poi-x/abc.jpg']);
  assert.deepEqual(out.days[0]!.items[1]!.images, ['/travel/media/assets/baked.jpg']);
  assert.equal(out.days[0]!.items[2]!.images, undefined);
  assert.deepEqual(out.days[1]!.items[0]!.images, ['/travel/media/assets/poi-y/def.jpg']);
});

test('decoratePlanWithMedia: 库全空时原对象原样返回（零拷贝）', () => {
  const plan = planFixture();
  const out = decoratePlanWithMedia(plan, () => []);
  assert.equal(out, plan);
});

test('decoratePlanWithMedia: 不改写传入的 plan（响应级装饰，非落盘）', () => {
  const lib = new Map([['hotel|同兴山庄', ['/travel/media/assets/poi-x/abc.jpg']]]);
  const plan = planFixture();
  decoratePlanWithMedia(plan, (type, name) => lib.get(`${type}|${name}`) ?? []);
  assert.equal(plan.days[0]!.items[0]!.images, undefined);
});
