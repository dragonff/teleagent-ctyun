// 面板主题：默认暗紫（紫夜），顶栏按钮可切绿白；选择写入 localStorage 并在刷新时尽早应用
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(preTheme) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://127.0.0.1:8590/',
    beforeParse(win) {
      win.setInterval = () => 0;
      if (preTheme) { try { win.localStorage.setItem('ta-theme', preTheme); } catch (e) {} }
      win.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/api/status')) return { ok: true, status: 200, json: async () => ({ ok: true, no_account: true, accounts: [] }), headers: new Map() };
        if (u.includes('/api/wallpaper')) return { ok: true, status: 200, json: async () => ({ ok: true, urls: [] }), headers: new Map() };
        if (u.includes('/api/notify')) return { ok: true, status: 200, json: async () => ({ ok: true, notify: { mode: 'app', enabled: false } }), headers: new Map() };
        return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
      };
    },
  });
  await wait(150);
  return dom;
}

test('默认暗紫主题，顶栏按钮显示「绿白」', async () => {
  const dom = await boot();
  const doc = dom.window.document;
  assert.equal(doc.documentElement.classList.contains('theme-green'), false);
  assert.equal(doc.getElementById('theme-txt').textContent, '绿白');
  assert.equal(doc.getElementById('theme-ico').getAttribute('href'), '#i-leaf');
  dom.window.close();
});

test('点击顶栏按钮切到绿白：加 theme-green、写 localStorage、按钮变为「紫夜」', async () => {
  const dom = await boot();
  const doc = dom.window.document;
  doc.getElementById('theme-toggle').click();
  assert.equal(doc.documentElement.classList.contains('theme-green'), true);
  assert.equal(dom.window.localStorage.getItem('ta-theme'), 'green');
  assert.equal(doc.getElementById('theme-txt').textContent, '紫夜');
  assert.equal(doc.getElementById('theme-ico').getAttribute('href'), '#i-moon');
  // 再点一次切回暗紫
  doc.getElementById('theme-toggle').click();
  assert.equal(doc.documentElement.classList.contains('theme-green'), false);
  assert.equal(dom.window.localStorage.getItem('ta-theme'), 'violet');
  assert.equal(doc.getElementById('theme-txt').textContent, '绿白');
  dom.window.close();
});

test('已保存 green 时首屏即应用绿白（无需点击）', async () => {
  const dom = await boot('green');
  const doc = dom.window.document;
  assert.equal(doc.documentElement.classList.contains('theme-green'), true);
  assert.equal(doc.getElementById('theme-txt').textContent, '紫夜');
  dom.window.close();
});

test('绿白主题样式存在且只作用于 html.theme-green', () => {
  assert.match(html, /html\.theme-green\s*\{[^}]*--primary:#10b981/);
  assert.match(html, /html\.theme-green\s+body\s*\{/);
});
