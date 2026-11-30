// 账号停用 / 删除时，定时重启的 30 秒定时器必须一起停掉
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Power = require('../lib/power');

test('Power.stop 清掉计划定时器', () => {
  const log = { info() {}, warn() {}, error() {} };
  const p = new Power({ power: { restart_plan: { enabled: false } } }, log, null, null);
  const timer = p.planTimer;
  assert.ok(timer, '构造后应有计划定时器');
  p.stop();
  assert.equal(p.planTimer, null);
  assert.equal(timer._destroyed, true, '底层 interval 应已被 clearInterval');
});

test('定时重启按北京时间判定，不依赖容器 TZ', () => {
  // 2026-11-24T16:05:00Z = 北京时间 11-25 00:05（本地若为 UTC 则显示 16:05）
  const p = Power.bjParts(new Date('2026-11-24T16:05:00Z'));
  assert.strictEqual(p.h, 0);
  assert.strictEqual(p.dayKey, '2026-11-25');
  assert.strictEqual(p.weekday, 3); // 周三
});

test('Power.start 幂等，stop 后可重新拉起计划（重新登录恢复）', () => {
  const log = { info() {}, warn() {}, error() {} };
  const p = new Power({ power: { restart_plan: { enabled: false } } }, log, null, null);
  const first = p.planTimer;
  p.start();
  assert.equal(p.planTimer, first, '已运行时不重复注册定时器');
  p.stop();
  p.start();
  assert.ok(p.planTimer && p.planTimer !== first, 'stop 后必须能再次启动');
  p.stop();
});
