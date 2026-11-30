// 第六轮全方位审计的回归用例：配置改间隔生效、过期预警新批次、手动保活 401、
// 启停竞态、定时重启补发、通知换票并发。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Scheduler = require('../lib/scheduler');
const KeepAlive = require('../lib/keepalive');
const Power = require('../lib/power');
const Notifier = require('../lib/notify');
const Accounts = require('../lib/accounts');
const AccountRuntime = require('../lib/runtime');
const Log = require('../lib/log');
const { bjParts } = require('../lib/power');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-audit6-'));

function mkScheduler(opts = {}) {
  const dir = tmp();
  const config = {
    _file: path.join(dir, 'config.json'),
    points: Object.assign({
      claim_time: '08:05', poll_minutes: 10, catchup_on_start: false,
      claim_jitter_mode: 'fixed', claim_random_min: 0,
      expire_warn_days: 7, expire_notify: true,
    }, opts.points || {}),
  };
  const events = [];
  const api = {
    refreshPoints: async () => null,
    pointsSnapshot: () => (opts.snapshot || { stats: {} }),
  };
  const s = new Scheduler({
    config, log: silentLog, api, ka: { state: 'off' }, power: {},
    notifier: { event: async (key) => { events.push(key); return { ok: true }; } },
    gate: null, offsetMin: 0,
  });
  return { s, config, events };
}

test('改 poll_minutes 后 interval 真的重建（面板显示与行为一致）', () => {
  const { s, config } = mkScheduler();
  // 不读 Timeout._idleTimeout 这种内部字段（Node 24 可能变）：直接捕获 setInterval 参数
  const orig = global.setInterval;
  const delays = [];
  global.setInterval = (fn, ms) => { delays.push(ms); return orig(() => {}, 24 * 3600 * 1000); };
  try {
    s.restartPoll();
    config.points.poll_minutes = 2;
    s.restartPoll();
  } finally {
    global.setInterval = orig;
  }
  assert.deepEqual(delays, [10 * 60 * 1000, 2 * 60 * 1000]);
  s.stop();
  assert.equal(s.pollTimer, null);
});

test('到期预警冷却键覆盖整批日期：新增更晚批次不会被旧冷却压住', async () => {
  const { s, events } = mkScheduler();
  s.api.pointsSnapshot = () => ({ stats: {
    total: 1000, expiring_total: 600,
    expiring: [{ date: '2026-12-05', amount: 400, days: 5 }, { date: '2026-12-30', amount: 200, days: 30 }],
  } });
  await s.checkExpiring();
  s.api.pointsSnapshot = () => ({ stats: {
    total: 1000, expiring_total: 200,
    expiring: [{ date: '2026-12-30', amount: 200, days: 30 }],
  } });
  await s.checkExpiring();
  assert.equal(events.length, 2);
  assert.notEqual(events[0], events[1]);
  assert.match(events[1], /2026-12-30/);
});

test('手动保活遇 401 应立即触发自动重登，且不被旧 lastError 误报失败', async () => {
  let unauth = 0;
  const ka = new KeepAlive(
    { jwt: 'J', handleUnauthorized: async () => { unauth++; return { ok: true }; } },
    { keepalive: { enabled: true, mode: 'ticket', refreshSec: 1800 } },
    silentLog, null
  );
  ka.jwt = 'J';
  ka.stopped = false;
  ka.lastError = '上一轮的旧错误';
  ka.ticketRound = async () => { throw new Error('401 会话失效'); };
  const r = await ka.reconnect();
  assert.equal(r.ok, false);
  assert.match(r.error, /401/);
  assert.equal(unauth, 1, '手动保活的 401 必须走统一重登路径');
});

test('boot 期间停用账号不会残留 Auth 定时器', async () => {
  const dataDir = tmp();
  const log = new Log(dataDir);
  const acc = new Accounts({ dataDir, log });
  const meta = acc.create('A');
  const rt = new AccountRuntime({
    meta, dir: acc.dirOf(meta.id), log, notifier: null,
    claimGate: null, loginGate: null, secretDir: dataDir, jitterMin: 0, offline: true,
  });
  let release;
  rt.auth.init = () => new Promise((r) => { release = r; });
  const booting = rt.boot();
  rt.stop();
  release();
  await booting;
  assert.equal(rt.auth.timer, null, '停用后 boot 才完成的定时器必须被清掉');
  assert.equal(rt.booted, false);
  rt.stop();
});

test('定时重启在计划时间过后 10 分钟内仍可补发（整分钟被阻塞不再漏掉）', async () => {
  const bj = bjParts(new Date());
  const cur = bj.h * 60 + bj.min;
  const plan = (cur - 2 + 1440) % 1440;
  const hhmm = `${String(Math.floor(plan / 60)).padStart(2, '0')}:${String(plan % 60).padStart(2, '0')}`;
  let calls = 0;
  const ka = { jwt: 'J', platformRestart: async () => { calls++; return { ok: true }; } };
  const p = new Power({ power: { restart_plan: {
    enabled: true, mode: 'daily', time: hhmm, weekday: 0,
  } } }, silentLog, { event: async () => {} }, ka);
  await p.planTick();
  assert.equal(calls, 1, '错过精确分钟但仍在补发窗口内应执行');
  await p.planTick();
  assert.equal(calls, 1, '同一天不能重复下发');
  p.stop();
});

test('企业微信换票并发只打一次 gettoken', async () => {
  let gets = 0;
  const fetchImpl = async () => {
    gets++;
    await new Promise((r) => setTimeout(r, 20));
    return { status: 200, json: async () => ({ errcode: 0, access_token: 'T', expires_in: 7200 }) };
  };
  const n = new Notifier(
    { notify: { enabled: true, mode: 'app', corpId: 'corp', corpSecret: 'sec', agentId: 1, toUser: '@all' } },
    silentLog, { fetchImpl }
  );
  const c = n.cfg();
  const [a, b, d] = await Promise.all([n._accessToken(c), n._accessToken(c), n._accessToken(c)]);
  assert.equal(gets, 1);
  assert.equal(a, 'T');
  assert.equal(b, 'T');
  assert.equal(d, 'T');
});
