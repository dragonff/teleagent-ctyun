'use strict';
// 版本与构建信息：面板页头的「v2.2.x · 更新日期 · 提交号」全靠这里。
// 关键约束：没有 build-info.json（源码直跑）时必须如实返回空日期，
// 不能 fallback 到文件 mtime 之类的“近似值”——那会显示一个假日期，
// 以后排查“线上到底是哪一版”就被误导了。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const V = require('../lib/version');

const tmp = (name) => path.join(os.tmpdir(), `ta-ver-${process.pid}-${name}.json`);

test('无 build-info.json：version 仍有值，日期与提交号为空', () => {
  const p = tmp('missing');
  try { fs.unlinkSync(p); } catch { /* 本来就没有 */ }
  const i = V.info({ infoPath: p });
  assert.match(i.version, /^\d+\.\d+\.\d+$/, 'version 必须来自 package.json，实际 ' + i.version);
  assert.strictEqual(i.built_at, null, '源码运行不应编造构建日期');
  assert.strictEqual(i.revision, null);
});

test('有 build-info.json：原样给出构建时刻，提交号截到 7 位', () => {
  const p = tmp('ok');
  fs.writeFileSync(p, JSON.stringify({
    version: '2.2.7',
    built_at: '2026-11-16 13:20',
    revision: 'fda96c6bbd3b6645a94dfc1581bb8abbafc9bc6e',
  }));
  try {
    const i = V.info({ infoPath: p });
    assert.strictEqual(i.version, require('../package.json').version, 'version 以 package.json 为准，不信文件里的副本');
    assert.strictEqual(i.built_at, '2026-11-16 13:20');
    assert.strictEqual(i.revision, 'fda96c6');
  } finally {
    fs.unlinkSync(p);
  }
});

test('build-info.json 损坏时按缺失处理，不抛异常', () => {
  const p = tmp('broken');
  fs.writeFileSync(p, '{not json');
  try {
    const i = V.info({ infoPath: p });
    assert.strictEqual(i.built_at, null);
    assert.strictEqual(i.revision, null);
    assert.ok(i.version);
  } finally {
    fs.unlinkSync(p);
  }
});

test('空字符串字段不当作有效值（build-arg 没传时 CI 会写 ""）', () => {
  const p = tmp('empty');
  fs.writeFileSync(p, JSON.stringify({ built_at: '', revision: '' }));
  try {
    const i = V.info({ infoPath: p });
    assert.strictEqual(i.built_at, null);
    assert.strictEqual(i.revision, null);
  } finally {
    fs.unlinkSync(p);
  }
});

test('text() 单行摘要只包含有值的字段', () => {
  const t = V.text();
  assert.match(t, /^v\d+\.\d+\.\d+/);
  assert.ok(!/undefined|null/.test(t), '摘要里不该出现 undefined/null：' + t);
});
