'use strict';
// 站点图标：标签页 / 书签 / iOS 主屏都用它。
// 关键约束：三个页面都要声明、声明到的文件必须真的存在且非空——
// 否则浏览器会静默回落到默认图标，而 tab 上的图标没人会去 F12 查。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const PAGES = ['index.html', 'login.html', 'setup.html'];
const ICONS = ['favicon.svg', 'favicon.ico', 'favicon-32.png', 'favicon-16.png', 'apple-touch-icon.png'];

test('图标文件齐全且不是空壳', () => {
  for (const f of ICONS) {
    const p = path.join(PUB, f);
    assert.ok(fs.existsSync(p), f + ' 缺失');
    assert.ok(fs.statSync(p).size > 200, f + ' 太小，可能是占位文件');
  }
  // PNG 必须是真 PNG（8 字节签名），别把 SVG 改名成 .png
  for (const f of ['favicon-32.png', 'favicon-16.png', 'apple-touch-icon.png']) {
    const b = fs.readFileSync(path.join(PUB, f));
    assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', f + ' 不是合法 PNG');
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
    const want = f === 'apple-touch-icon.png' ? 180 : Number(f.match(/(\d+)\.png/)[1]);
    assert.equal(w, want, f + ' 宽度应为 ' + want + '，实际 ' + w);
    assert.equal(h, want, f + ' 应为正方形');
  }
  // ICO：头 6 字节 + 1 条目，内嵌的就是那张 32px PNG
  const ico = fs.readFileSync(path.join(PUB, 'favicon.ico'));
  assert.equal(ico.readUInt16LE(2), 1, 'ico type = 1');
  assert.equal(ico.readUInt16LE(4), 1, 'ico 内 1 张图');
  assert.equal(ico.readUInt8(6), 32, 'ico 里那张是 32px');
  const png = fs.readFileSync(path.join(PUB, 'favicon-32.png'));
  assert.equal(ico.readUInt32LE(14), png.length, 'ico 记录的图片长度应与 32px PNG 一致');
  assert.ok(ico.subarray(22).equals(png), 'ico 内嵌的 PNG 应与 favicon-32.png 相同');
});

test('SVG 是自绘矢量（渐变 + 三个图元），不是位图套壳', () => {
  const s = fs.readFileSync(path.join(PUB, 'favicon.svg'), 'utf8');
  assert.match(s, /viewBox="0 0 64 64"/);
  assert.match(s, /linearGradient/);
  assert.equal((s.match(/<path /g) || []).length, 3, '山体 + 深色豆 + 星芒 = 三条 path');
  assert.ok(!/base64/.test(s), '不该内嵌位图');
});

test('三个页面都声明了图标，且指向已存在的文件', () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(PUB, page), 'utf8');
    assert.ok(/rel="icon" type="image\/svg\+xml" href="\/favicon.svg"/.test(html), page + ' 缺 SVG 图标');
    assert.ok(html.includes('href="/favicon-32.png"'), page + ' 缺 32px');
    assert.ok(html.includes('href="/favicon-16.png"'), page + ' 缺 16px');
    assert.ok(html.includes('rel="apple-touch-icon"'), page + ' 缺 iOS 主屏图标');
    // 图标声明必须在 <head> 里、在 <style> 之前：放错位置浏览器不一定认
    assert.ok(html.indexOf('/favicon.svg') < html.indexOf('<style>'), page + ' 图标声明要放在 head 里');
  }
});

test('服务端把图标路由放在鉴权之前（登录页也要显示图标）', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const iconAt = s.indexOf("'/favicon.svg'");
  const authAt = s.indexOf('panelAuth.requireSession');
  assert.ok(iconAt > 0, '没找到图标路由');
  assert.ok(authAt < 0 || iconAt < authAt, '图标路由必须在需要登录的接口之前');
  for (const f of ICONS) assert.ok(s.includes(f), 'server.js 未提供 ' + f);
});
