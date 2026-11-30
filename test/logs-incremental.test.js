// 日志区增量渲染：首屏全量、之后只追加新条目并去重。
// 旧实现每 5 秒把 200 条重绘一遍：手机上费流量，用户翻历史时滚动条还会被弹回顶部。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

const FIRST = [
  { id: 2, timestamp: '2026-11-24 13:00:02', source: 'KeepAlive', level: 'info', message: '第二条' },
  { id: 1, timestamp: '2026-11-24 13:00:01', source: 'KeepAlive', level: 'info', message: '第一条' },
];
const NEW = [
  { id: 3, timestamp: '2026-11-24 13:00:05', source: 'Claim', level: 'info', message: '第三条' },
];

// 增量只投递一次：之后（模拟同一批被重复返回）返回空数组
const feed = { delivered: false };

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  url: 'http://127.0.0.1:8590/',
  pretendToBeVisual: true,
  beforeParse(win) {
    win.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/logs')) {
        const since = /since=([^&]+)/.exec(u);
        let body;
        if (!since) body = FIRST;
        else if (!feed.delivered) { body = NEW; feed.delivered = true; } else body = NEW;
        return { ok: true, status: 200, json: async () => body, headers: new Map() };
      }
      return { ok: true, status: 200, json: async () => ({}), headers: new Map() };
    };
    win.HTMLCanvasElement.prototype.getContext = () => null;
  },
});

const win = dom.window;
const lines = () => [...win.document.querySelectorAll('#logs .logline')];

async function settle() {
  await new Promise((r) => setTimeout(r, 20));
}

test('首屏全量渲染，最新一条在最上面', async () => {
  await settle();
  const els = lines();
  assert.strictEqual(els.length, 2);
  assert.match(els[0].textContent, /第二条/);
  assert.match(els[1].textContent, /第一条/);
  assert.strictEqual(win.eval('LOG_LAST'), '2026-11-24 13:00:02|2');
});

test('增量只追加新条目，不重绘已有内容', async () => {
  await win.loadLogs();
  await settle();
  const els = lines();
  assert.strictEqual(els.length, 3, '新增一条');
  assert.match(els[0].textContent, /第三条/, '新条目在最上面');
  assert.match(els[1].textContent, /第二条/);
  assert.strictEqual(win.eval('LOG_LAST'), '2026-11-24 13:00:05|3');
});

test('同一条日志重复返回时不会重复插入', async () => {
  await win.loadLogs();
  await settle();
  assert.strictEqual(lines().length, 3);
});

test('切换账号会重置游标并清空列表', async () => {
  feed.delivered = false;
  win.eval("ACCT = 'other'; resetLogs(); document.getElementById('logs').innerHTML = '';");
  await win.loadLogs();
  await settle();
  const els = lines();
  assert.strictEqual(els.length, 2, '切账号后应重新整屏渲染新账号的日志');
  assert.strictEqual(win.eval('LOG_LAST'), '2026-11-24 13:00:02|2');
});

test('服务端游标使用「时间戳|id」，同秒后续条目不会被漏掉', () => {
  const { afterCursor } = require('../lib/log');
  const entries = [
    { id: 7, timestamp: '2026-11-24 14:00:00', message: '甲' },
    { id: 8, timestamp: '2026-11-24 14:00:00', message: '乙' },
    { id: 9, timestamp: '2026-11-24 14:00:00', message: '丙' },
    { id: 10, timestamp: '2026-11-24 14:00:01', message: '丁' },
  ];
  assert.deepEqual(afterCursor(entries, '2026-11-24 14:00:00|7').map((e) => e.id), [8, 9, 10]);
  assert.deepEqual(afterCursor(entries, '2026-11-24 14:00:00|9').map((e) => e.id), [10]);
  assert.deepEqual(afterCursor(entries, '2026-11-24 14:00:00').map((e) => e.id), [10], '旧客户端仍按时间戳比较');
});
