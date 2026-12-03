/**
 * 图库图源解析测试（stock-photos.ts）：纯函数，不发网络请求。
 * 2026-12-02 FSQ photos 退役、长尾 POI 接 Unsplash/Pexels 的配套用例。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parsePexelsResponse, parseUnsplashResponse } from '../src/skills/travel-planning/stock-photos.js';

test('parsePexelsResponse：取 large2x 直链，过滤低于高清门槛的候选', () => {
  const data = {
    photos: [
      {
        width: 6000, height: 4000, photographer: 'Alice',
        src: { large2x: 'https://images.pexels.com/photos/1/pexels-photo-1.jpeg?auto=compress&w=1880', large: 'https://images.pexels.com/photos/1/pexels-photo-1.jpeg?w=940' },
      },
      { width: 800, height: 600, src: { large2x: 'https://images.pexels.com/photos/2/x.jpeg', large: 'x' } }, // 低于 1200 门槛 → 弃
      { width: 3000, height: 2000, src: {} }, // 无直链 → 弃
      {
        width: 4000, height: 2667, photographer: 'Bob',
        src: { large2x: 'https://images.pexels.com/photos/3/pexels-photo-3.jpeg', large: '' },
      },
    ],
  };
  const hits = parsePexelsResponse(data, 3);
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.url, 'https://images.pexels.com/photos/1/pexels-photo-1.jpeg?auto=compress&w=1880');
  assert.equal(hits[0]!.by, 'Alice');
  assert.equal(hits[1]!.url, 'https://images.pexels.com/photos/3/pexels-photo-3.jpeg');
});

test('parsePexelsResponse：空/畸形响应安全为空', () => {
  assert.deepEqual(parsePexelsResponse(null), []);
  assert.deepEqual(parsePexelsResponse({}), []);
  assert.deepEqual(parsePexelsResponse({ photos: 'oops' }), []);
});

test('parseUnsplashResponse：results 取 regular 并上调 w 至 1600，兜底数组形态（napi）', () => {
  const official = {
    results: [
      {
        width: 6000, height: 4000,
        urls: { regular: 'https://images.unsplash.com/photo-1?ixid=x&w=1080&auto=format', full: 'https://images.unsplash.com/photo-1?full' },
        user: { name: 'Carol' },
      },
    ],
  };
  const hits = parseUnsplashResponse(official, 3);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.url, 'https://images.unsplash.com/photo-1?ixid=x&w=1600&auto=format');
  assert.equal(hits[0]!.by, 'Carol');

  // napi 某些形态直接返回数组
  const napi = [
    {
      width: 900, height: 600, // 低于门槛 → 弃
      urls: { regular: 'https://images.unsplash.com/photo-2?w=1080' },
    },
    {
      width: 5000, height: 3000,
      urls: { regular: 'https://images.unsplash.com/photo-3?w=1080' },
    },
  ];
  const hits2 = parseUnsplashResponse(napi, 3);
  assert.equal(hits2.length, 1);
  assert.equal(hits2[0]!.url, 'https://images.unsplash.com/photo-3?w=1600');
});
