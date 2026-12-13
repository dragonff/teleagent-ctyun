'use strict';
// 保活循环的并发回归测试：旧实现 stop 后立刻 start / 点「立即保活」会叠出第二个循环，
// 表现为换票与心跳频率翻倍（白耗票据、易触发平台风控）。
const test = require('node:test');
const assert = require('node:assert');
const KeepAlive = require('../lib/keepalive');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silentLog = { info() {}, warn() {}, error() {} };
const auth = { jwt: 'test-jwt' };

function makeKa() {
  const ka = new KeepAlive(auth, { keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 } }, silentLog, null);
  ka.refreshSec = 0.02; // 每 20ms 一轮，缩短测试时间
  ka.stats = { concurrent: 0, max: 0, rounds: 0 };
  // 只替换「真正干活的一轮」，保留 ticketRound 里的串行化保护，测的是生产路径
  ka._ticketRoundOnce = async function () {
    this.stats.concurrent++;
    this.stats.rounds++;
    if (this.stats.concurrent > this.stats.max) this.stats.max = this.stats.concurrent;
    try {
      await sleep(10);
    } finally {
      this.stats.concurrent--;
    }
  };
  return ka;
}

test('stop 后立即 start 不会并行出两个保活循环', async () => {
  const ka = makeKa();
  ka.start('test-jwt');
  await sleep(60);
  ka.stop(true);
  ka.start('test-jwt'); // 旧实现在这里会起第二个循环
  await sleep(150);
  ka.stop(true);
  assert.strictEqual(ka.stats.max, 1, `同时进行的轮次应恒为 1，实际峰值 ${ka.stats.max}`);
});

test('重复 start 只保留一个循环', async () => {
  const ka = makeKa();
  ka.start('test-jwt');
  ka.start('test-jwt');
  ka.start('test-jwt');
  await sleep(120);
  ka.stop(true);
  assert.strictEqual(ka.stats.max, 1, `同时进行的轮次应恒为 1，实际峰值 ${ka.stats.max}`);
});

test('循环运行时点「立即保活」不会与循环重叠', async () => {
  const ka = makeKa();
  ka.start('test-jwt');
  await sleep(15);
  await ka.reconnect();
  await sleep(80);
  ka.stop(true);
  assert.strictEqual(ka.stats.max, 1, `立即保活不应与循环并发，实际峰值 ${ka.stats.max}`);
});

test('stop 后旧循环退出，不再继续换票', async () => {
  const ka = makeKa();
  ka.start('test-jwt');
  await sleep(60);
  ka.stop(true);
  const roundsAtStop = ka.stats.rounds;
  await sleep(80); // 若旧循环没退出，这里会继续累加
  assert.strictEqual(ka.stats.rounds, roundsAtStop, '停止后不应再有新的换票轮次');
  assert.strictEqual(ka.state, 'off');
});

test('没有登录凭据时 toggle / reconnect 都不假装启用', async () => {
  const ka = new KeepAlive({ jwt: null }, { keepalive: { enabled: false, refreshSec: 300 } }, silentLog, null);
  const t = ka.toggle();
  assert.strictEqual(t.ok, false, '没凭据时不该返回成功');
  assert.match(t.error, /登录/);
  assert.strictEqual(ka.enabled, false, '开关不能被拨上去');

  const r = await ka.reconnect();
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /登录/);
  assert.strictEqual(ka.enabled, false, 'reconnect 也不能把开关拨上去（旧实现会）');
});

test('refreshSec 配成非数字时不产生 NaN（否则 sleep(NaN) 变忙循环）', () => {
  const ka = new KeepAlive({ jwt: 'x' }, { keepalive: { enabled: true, refreshSec: 'abc' } }, silentLog, null);
  assert.strictEqual(ka.refreshSec, 1800);
  assert.ok(Number.isFinite(ka.refreshSec));
});

test('实例拉起超时后下一轮缩短到 3 分钟，成功后恢复常规间隔', () => {
  const ka = makeKa();
  ka.refreshSec = 1800;
  ka.lastError = '实例拉起超时';
  assert.strictEqual(ka._loopDelaySec(), 180, '失败后不应再等满 30 分钟');
  ka.lastError = '';
  assert.strictEqual(ka._loopDelaySec(), 1800, '成功一轮后恢复常规间隔');
  ka.lastError = '会话已失效(401)';
  assert.strictEqual(ka._loopDelaySec(), 1800, '401 不该被加密请求');
});

test('平台 http-403 后下一轮缩短到 3 分钟，成功后恢复常规间隔', () => {
  const ka = makeKa();
  ka.refreshSec = 1800;
  ka.lastError = 'api-server error 1: simple describe desktop: ctyunsdk: api error, code http-403: {"requestId":"abc"}';
  assert.strictEqual(ka._loopDelaySec(), 180, '403 不该等满 30 分钟');
  ka.lastError = '';
  assert.strictEqual(ka._loopDelaySec(), 1800, '成功一轮后恢复常规间隔');
  ka.lastError = 'api error, code http-500: 服务不可用';
  assert.strictEqual(ka._loopDelaySec(), 1800, '其他 HTTP 错误不该被加密请求');
});

test('快速重试不会把小于 3 分钟的常规间隔放大', () => {
  const ka = makeKa();
  ka.refreshSec = 60;
  ka.lastError = 'api error, code http-403: 瞬时错误';
  assert.strictEqual(ka._loopDelaySec(), 60, 'refreshSec=60 时不应放大到 180');
  ka.lastError = '实例拉起超时';
  assert.strictEqual(ka._loopDelaySec(), 60, '拉起超时同样不应放大短间隔');
});

test('循环里 403 与成功交替不通知，连续两轮 403 才推一条', async () => {
  const events = [];
  const ka = new KeepAlive(auth, { keepalive: { enabled: true, mode: 'ticket', refreshSec: 0.02 } }, silentLog, {
    event: async (key) => { events.push(key); return { ok: true }; },
  });
  ka.refreshSec = 0.01;
  ka.sleepChunkMs = 5;
  let n = 0;
  // 轮次序列：403 → 成功 → 成功 → 403 → 403 → 成功…
  ka._ticketRoundOnce = async function () {
    n++;
    if ([1, 4, 5].includes(n)) throw new Error('api error, code http-403');
    this.cycles++;
    this.state = 'online';
    this.lastError = '';
    this._transientPending = false;
  };

  ka.start('test-jwt');
  await sleep(260);
  ka.stop(true);

  assert.ok(n >= 6, `应跑够 6 轮验证连续 403，实际 ${n} 轮`);
  assert.deepEqual(events, ['keepalive-fail'], '交替抖动不打扰用户，连续两轮才告警');
});
