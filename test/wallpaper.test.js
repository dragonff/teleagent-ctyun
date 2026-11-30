// 面板壁纸：与 MoviePilot 同款 TMDB 源，缓存 / 降级 / 尺寸 / 24 张分页
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Wallpaper = require('../lib/wallpaper');

const pageOf = (u) => Number(new URL(String(u)).searchParams.get('page') || 1);

// pages: 每个元素是该页的 results（不足则后面几页返回空）
function mkFetch(pages, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const results = pages[pageOf(url) - 1];
    return { ok, status, json: async () => ({ results: results || [] }) };
  };
  return { fn, calls };
}

const imgs = (n, tag = 'img') => Array.from({ length: n }, (_, i) => ({ backdrop_path: `/${tag}${i}.jpg` }));

test('翻两页凑 24 张，拼成默认 w1280 的 URL', async () => {
  const { fn, calls } = mkFetch([imgs(20), imgs(20, 'p2-')]);
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn });
  const urls = await wp.urls();
  assert.equal(urls.length, 24, '一天一小时一张 = 24 张一圈');
  assert.equal(urls[0], 'https://image.tmdb.org/t/p/w1280/img0.jpg');
  assert.equal(urls[23], 'https://image.tmdb.org/t/p/w1280/p2-3.jpg', '第 21 张来自第二页');
  assert.ok(calls[0].includes('api_key=k'), 'key 带在请求里');
  assert.ok(calls[0].includes('/trending/movie/week'));
  assert.deepEqual(calls.map(pageOf), [1, 2], '两页各拉一次');
});

test('首页就够 24 张时不再拉第二页', async () => {
  const { fn, calls } = mkFetch([imgs(30)]);
  const urls = await new Wallpaper({ apiKey: 'k', fetchImpl: fn }).urls();
  assert.equal(urls.length, 24);
  assert.deepEqual(calls.map(pageOf), [1]);
});

test('第二页失败只用第一页的结果，不算整体失败', async () => {
  const warn = [];
  const fn = async (url) => {
    if (pageOf(url) === 2) return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, json: async () => ({ results: imgs(20) }) };
  };
  const urls = await new Wallpaper({
    apiKey: 'k', fetchImpl: fn, log: { warn: (m, s) => warn.push(s) },
  }).urls();
  assert.equal(urls.length, 20, '有多少用多少');
  assert.ok(warn.join('').includes('第 2 页'), '有降级日志：' + warn.join(''));
});

test('跨页重复的 backdrop 只保留一次', async () => {
  const { fn } = mkFetch([imgs(20), imgs(20)]);
  const urls = await new Wallpaper({ apiKey: 'k', fetchImpl: fn }).urls();
  assert.equal(urls.length, 20, '第二页全是重复项，去重后仍 20 张');
  assert.equal(new Set(urls).size, urls.length);
});

test('过滤无 backdrop / 非法 path 的条目', async () => {
  const { fn } = mkFetch([[
    { backdrop_path: '/ok.jpg' },
    { backdrop_path: null },
    { title: 'no backdrop' },
    { backdrop_path: 'relative.jpg' },
    { backdrop_path: '/ok2.jpg' },
  ]]);
  const urls = await new Wallpaper({ apiKey: 'k', fetchImpl: fn }).urls();
  assert.deepEqual(urls, [
    'https://image.tmdb.org/t/p/w1280/ok.jpg',
    'https://image.tmdb.org/t/p/w1280/ok2.jpg',
  ]);
});

test('30 分钟内命中缓存，不再打 TMDB', async () => {
  const { fn, calls } = mkFetch([imgs(3)]);
  let t = 1000;
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn, now: () => t });
  await wp.urls();
  const afterFirst = calls.length;
  await wp.urls();
  await wp.urls();
  assert.equal(calls.length, afterFirst, '缓存期内不再请求');
  assert.equal(afterFirst, 2, '首次拉两页');
  t += 31 * 60 * 1000;
  await wp.urls();
  assert.equal(calls.length, afterFirst + 2, '过期后重拉两页');
});

test('并发调用只发一次请求（in-flight 合并）', async () => {
  const { fn, calls } = mkFetch([imgs(3)]);
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn });
  await Promise.all([wp.urls(), wp.urls(), wp.urls()]);
  assert.equal(calls.length, 2, '两页，各一次，没有重复');
});

test('TMDB 失败：无缓存时返回空数组，不抛出', async () => {
  const warn = [];
  const { fn } = mkFetch([], { ok: false, status: 503 });
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn, log: { warn: (m, s) => warn.push(s) } });
  const urls = await wp.urls();
  assert.deepEqual(urls, []);
  assert.ok(warn.join('').includes('回退'), '有降级日志');
});

test('TMDB 抖动时保留旧缓存，不把背景清空', async () => {
  let broken = false;
  const fn = async () => (broken
    ? { ok: false, status: 500, json: async () => ({}) }
    : { ok: true, json: async () => ({ results: [{ backdrop_path: '/old.jpg' }] }) });
  let t = 1000;
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn, now: () => t });
  assert.equal((await wp.urls())[0], 'https://image.tmdb.org/t/p/w1280/old.jpg');
  broken = true;
  t += 31 * 60 * 1000;
  const urls = await wp.urls();
  assert.deepEqual(urls, ['https://image.tmdb.org/t/p/w1280/old.jpg'], '失败仍用旧图');
});

test('异常 JSON 结构降级为空数组', async () => {
  const fn = async () => ({ ok: true, json: async () => ({ results: 'not-an-array' }) });
  const urls = await new Wallpaper({ apiKey: 'k', fetchImpl: fn }).urls();
  assert.deepEqual(urls, []);
});

// 壁纸尺寸：面板背景压着暗色遮罩 + 磨砂，用 original 纯属浪费带宽
// （实测 10 张 12.4MB，w1280 只要 1.9MB）。尺寸白名单外的值一律回落默认。
test('尺寸可切换，非法尺寸回落 w1280 且不重复打 TMDB', async () => {
  const { fn, calls } = mkFetch([[{ backdrop_path: '/a.jpg' }]]);
  const wp = new Wallpaper({ apiKey: 'k', fetchImpl: fn });
  assert.deepEqual(await wp.urls('w780'), ['https://image.tmdb.org/t/p/w780/a.jpg']);
  assert.deepEqual(await wp.urls('original'), ['https://image.tmdb.org/t/p/original/a.jpg']);
  assert.deepEqual(await wp.urls('w9999'), ['https://image.tmdb.org/t/p/w1280/a.jpg'], '非法值回落默认');
  assert.deepEqual(await wp.urls(), ['https://image.tmdb.org/t/p/w1280/a.jpg'], '不传参数也走默认');
  assert.deepEqual(await wp.urls(null), ['https://image.tmdb.org/t/p/w1280/a.jpg'], 'null 不能拼成 /t/p/null');
  assert.equal(calls.length, 2, '换尺寸不该重新拉名单');
});
