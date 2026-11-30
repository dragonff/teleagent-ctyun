'use strict';
// 配置归一化回归测试
// 背景：这些字段来自 data/config.json 与 POST /api/config（外部输入），
// 旧实现原样使用，一个 refreshSec:"abc" 就让保活循环 sleep(NaN)=每秒一次、
// claim_time:"99:99" 让每日领取永远不触发。
const test = require('node:test');
const assert = require('node:assert');
const S = require('../lib/settings');

test('refreshSec：非数字回落到 1800，合法值保留，越界被夹住', () => {
  assert.strictEqual(S.normalizeKeepalive({ refreshSec: 'abc' }).refreshSec, 1800);
  assert.strictEqual(S.normalizeKeepalive({}).refreshSec, 1800);
  assert.strictEqual(S.normalizeKeepalive({ refreshSec: 120 }).refreshSec, 120);
  assert.strictEqual(S.normalizeKeepalive({ refreshSec: '120' }).refreshSec, 120);
  assert.strictEqual(S.normalizeKeepalive({ refreshSec: 1 }).refreshSec, 60);
  assert.strictEqual(S.normalizeKeepalive({ refreshSec: 99999 }).refreshSec, 3600);
  // 关键：任何输入都不能得到 NaN/Infinity（否则 setTimeout(NaN) 会变忙循环）
  for (const v of ['', null, undefined, NaN, Infinity, -1, '1e999', {}, []]) {
    const r = S.normalizeKeepalive({ refreshSec: v }).refreshSec;
    assert.ok(Number.isFinite(r) && r >= 60 && r <= 3600, `refreshSec=${String(v)} → ${r}`);
  }
});

test('poll_minutes：非数字回落 10，夹在 2..120', () => {
  assert.strictEqual(S.normalizePoints({ poll_minutes: 'abc' }).poll_minutes, 10);
  assert.strictEqual(S.normalizePoints({ poll_minutes: 1 }).poll_minutes, 2);
  assert.strictEqual(S.normalizePoints({ poll_minutes: 999 }).poll_minutes, 120);
  for (const v of ['', null, NaN, Infinity]) {
    const r = S.normalizePoints({ poll_minutes: v }).poll_minutes;
    assert.ok(Number.isFinite(r) && r >= 2 && r <= 120, `poll_minutes=${String(v)} → ${r}`);
  }
});

test('claim_time：只接受 00:00-23:59，其余回落 08:05', () => {
  assert.strictEqual(S.normalizePoints({ claim_time: '09:30' }).claim_time, '09:30');
  assert.strictEqual(S.normalizePoints({ claim_time: '00:00' }).claim_time, '00:00');
  assert.strictEqual(S.normalizePoints({ claim_time: '23:59' }).claim_time, '23:59');
  for (const v of ['99:99', '24:00', '9:5', 'abc', '', null, '08:60']) {
    assert.strictEqual(S.normalizePoints({ claim_time: v }).claim_time, '08:05', `claim_time=${String(v)}`);
  }
});

test('restart_plan：时间与星期都夹在合法范围', () => {
  assert.deepStrictEqual(S.normalizePlan({ enabled: true, mode: 'weekly', time: '04:30', weekday: 3 }),
    { enabled: true, mode: 'weekly', time: '04:30', weekday: 3 });
  assert.strictEqual(S.normalizePlan({ time: '99:99' }).time, '04:30');
  assert.strictEqual(S.normalizePlan({ mode: 'hourly' }).mode, 'daily');
  assert.strictEqual(S.normalizePlan({ weekday: 99 }).weekday, 0, '越界不猜，回落周日');
  assert.strictEqual(S.normalizePlan({ weekday: -1 }).weekday, 0);
  assert.strictEqual(S.normalizePlan({ weekday: 'abc' }).weekday, 0);
  assert.strictEqual(S.normalizePlan(null).enabled, false);
});

test('notify：webhook 只留 http(s)，冷却时间非数字回落 30', () => {
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'https://qyapi.weixin.qq.com/x' }).wecomWebhook, 'https://qyapi.weixin.qq.com/x');
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'javascript:alert(1)' }).wecomWebhook, '');
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'ftp://x' }).wecomWebhook, '');
  assert.strictEqual(S.normalizeNotify({ cooldownMin: 'abc' }).cooldownMin, 30);
  assert.strictEqual(S.normalizeNotify({ cooldownMin: 0 }).cooldownMin, 1);
  assert.strictEqual(S.normalizeNotify({ cooldownMin: 99999 }).cooldownMin, 1440);
  // 只填了 webhook、没写 enabled 的老配置不能因为升级被静默关掉
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'https://a.b/c' }).enabled, true);
  assert.strictEqual(S.normalizeNotify({ enabled: false }).enabled, false);
});

test('归一化不丢未知字段（便于以后加配置项）', () => {
  const r = S.normalizeKeepalive({ refreshSec: 120, futureField: 'x' });
  assert.strictEqual(r.futureField, 'x');
});

test('restart_plan 部分更新要先深合并，避免静默关掉已启用的计划', () => {
  const { normalizePlan } = require('../lib/settings');
  const { deepMerge } = require('../lib/deepmerge');
  const prev = { enabled: true, mode: 'weekly', time: '04:30', weekday: 3 };
  const next = normalizePlan(deepMerge(prev, { time: '05:00' }));
  assert.deepStrictEqual(next, { enabled: true, mode: 'weekly', time: '05:00', weekday: 3 });
});

test('normalizeNotify.events：显式 false 才关闭，缺省/非法一律按开启', () => {
  assert.deepStrictEqual(S.normalizeNotify({}).events, { expire: true, claim: true, claimFail: true });
  assert.deepStrictEqual(S.normalizeNotify({ events: { expire: false, claim: 'no' } }).events,
    { expire: false, claim: true, claimFail: true });
  // 非对象（比如前端误提交字符串）不能把整份开关打乱
  assert.deepStrictEqual(S.normalizeNotify({ events: 'oops' }).events, { expire: true, claim: true, claimFail: true });
});

test('webhook 白名单与发送端一致：http 与外域一律不接受', () => {
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'http://qyapi.weixin.qq.com/x' }).wecomWebhook, '');
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'https://evil.com/x' }).wecomWebhook, '');
  assert.strictEqual(S.normalizeNotify({ wecomWebhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?k=1' }).wecomWebhook,
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?k=1');
});
