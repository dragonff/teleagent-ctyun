// 第八轮收尾：把第七轮留下的 6 项低优先问题逐条钉成回归用例。
//   1) 日志按账号 id 归属（改名不丢历史、同名不串号）
//   2) keepalive.mode 死配置删除
//   3) 通知冷却配置对所有事件生效（作为下限），显式 0 = 不冷却
//   4) 非法时间在保存时直接 400，不再静默回落
//   5) 保活长等待分片校时，stop() 不必等满一个周期
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const Log = require('../lib/log');
const Notifier = require('../lib/notify');
const KeepAlive = require('../lib/keepalive');
const Settings = require('../lib/settings');

const ROOT = path.join(__dirname, '..');
const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-audit8-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1) 日志按 id 归属 ----------

test('日志按账号 id 过滤：改名后旧条目仍属于同一账号', () => {
  const dir = tmp();
  const log = new Log(dir);
  log.scoped('aaa', '旧名字').info('Auth', '登录成功');
  log.scoped('bbb', '另一个号').info('Auth', '别的账号');
  log.info('System', '全局日志');

  const mine = log.tail(50, { id: 'aaa', name: '旧名字' });
  assert.ok(mine.some((e) => e.message === '登录成功'), '应包含自己的条目');
  assert.ok(!mine.some((e) => e.message === '别的账号'), '不能混进别的账号');
  assert.ok(mine.some((e) => e.message === '全局日志'), '全局条目要保留，便于看清上下文');

  // 账号改名：按 id 仍能看到改名前的日志（旧实现按名字过滤，改名后全消失）
  const afterRename = log.tail(50, { id: 'aaa', name: '新名字' });
  assert.ok(afterRename.some((e) => e.message === '登录成功' && e.account === 'aaa'));
  assert.strictEqual(afterRename.find((e) => e.message === '登录成功').account_name, '旧名字');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('两个账号同名时按 id 过滤不会串号', () => {
  const dir = tmp();
  const log = new Log(dir);
  log.scoped('aaa', '同名').info('Auth', 'A 的日志');
  log.scoped('bbb', '同名').info('Auth', 'B 的日志');
  const a = log.tail(50, { id: 'aaa', name: '同名' });
  assert.ok(a.some((e) => e.message === 'A 的日志'));
  assert.ok(!a.some((e) => e.message === 'B 的日志'), '同名账号不能互相看到对方日志');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('升级前按名字写入的旧条目仍能被该账号看到', () => {
  const dir = tmp();
  const log = new Log(dir);
  // 模拟旧版本：scoped(name) 只写了名字
  log.scoped('老名字').info('Auth', '旧格式条目');
  const mine = log.tail(50, { id: 'aaa', name: '老名字' });
  assert.ok(mine.some((e) => e.message === '旧格式条目'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('账号名恰好等于另一个账号 id 时也不会串号', () => {
  const dir = tmp();
  const log = new Log(dir);
  log.scoped('aaa', 'A').info('Auth', 'A 的日志');
  log.scoped('bbb', 'aaa').info('Auth', 'B 取了个和 A 的 id 一样的名字');
  const a = log.tail(50, { id: 'aaa', name: 'A' });
  assert.ok(a.some((e) => e.message === 'A 的日志'));
  assert.ok(!a.some((e) => e.message.includes('B 取了个')), '新条目必须按 id 判定，不能按名字兜底串进来');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 2) keepalive.mode ----------

test('keepalive.mode 已从配置归一化中删除，读到旧配置也不会写回', () => {
  const r = Settings.normalizeKeepalive({ mode: 'claim', refreshSec: 120 });
  assert.strictEqual(r.refreshSec, 120);
  assert.ok(!('mode' in r), 'mode 是死配置，必须删掉而不是悄悄保留');
});

// ---------- 3) 通知冷却语义 ----------

function mkNotifier(cooldownMin) {
  let t = 1_700_000_000_000;
  const n = new Notifier({
    notify: {
      enabled: true, mode: 'webhook',
      wecomWebhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x',
      cooldownMin,
    },
  }, silentLog, {
    now: () => t,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ errcode: 0 }) }),
  });
  return { n, adv: (min) => { t += min * 60000; } };
}

test('通知冷却配置是下限：调大后事件自带的 60 分钟也跟着变长', async () => {
  const { n, adv } = mkNotifier(120);
  assert.strictEqual((await n.event('restart', 't', 'c', 60)).ok, true);
  adv(61);
  assert.strictEqual((await n.event('restart', 't', 'c', 60)).throttled, true, '配置下限 120 分钟应压过事件自身的 60');
  adv(60); // 累计 121 分钟
  assert.strictEqual((await n.event('restart', 't', 'c', 60)).ok, true);
});

test('冷却调小不会压短事件自身的必要间隔（过期提醒 20 小时）', async () => {
  const { n, adv } = mkNotifier(5);
  assert.strictEqual((await n.event('expire:x', 't', 'c', 20 * 60)).ok, true);
  adv(30);
  assert.strictEqual((await n.event('expire:x', 't', 'c', 20 * 60)).throttled, true, '过期提醒不能被压成每 5 分钟一条');
  adv(20 * 60);
  assert.strictEqual((await n.event('expire:x', 't', 'c', 20 * 60)).ok, true);
});

test('显式 0 表示不冷却：已拉起通知必须立刻到达', async () => {
  const { n, adv } = mkNotifier(30);
  assert.strictEqual((await n.event('up', 't', 'c', 0)).ok, true);
  adv(1);
  assert.strictEqual((await n.event('up', 't', 'c', 0)).ok, true, '恢复通知不能等满全局冷却');
});

test('不传冷却时使用配置值（掉线通知）', async () => {
  const { n, adv } = mkNotifier(30);
  assert.strictEqual((await n.event('down', 't', 'c')).ok, true);
  adv(10);
  assert.strictEqual((await n.event('down', 't', 'c')).throttled, true);
  adv(21); // 累计 31
  assert.strictEqual((await n.event('down', 't', 'c')).ok, true);
});

// ---------- 5) 分片睡眠 ----------

test('长等待按片校时：到点即醒，stop() 不必等满一个周期', async () => {
  const ka = new KeepAlive({ jwt: 'J' }, { keepalive: { enabled: true, refreshSec: 1800 } }, silentLog, null);
  ka.stopped = false;
  ka.sleepChunkMs = 10;
  const gen = ka._gen;

  const t0 = Date.now();
  assert.strictEqual(await ka._sleep(80, gen), true);
  assert.ok(Date.now() - t0 >= 70, '不能提前醒');

  // stop 后旧循环应在片长量级内退出，而不是等完 5000ms
  const t1 = Date.now();
  const p = ka._sleep(5000, gen);
  setTimeout(() => ka.stop(true), 30);
  assert.strictEqual(await p, false);
  assert.ok(Date.now() - t1 < 1000, `stop 后应立即返回，实际 ${Date.now() - t1}ms`);
});

test('代次变化（关→开）也会让旧等待退出', async () => {
  const ka = new KeepAlive({ jwt: 'J' }, { keepalive: { enabled: true, refreshSec: 1800 } }, silentLog, null);
  ka.stopped = false;
  ka.sleepChunkMs = 10;
  const p = ka._sleep(5000, ka._gen);
  setTimeout(() => { ka._gen++; }, 30);
  assert.strictEqual(await p, false);
});

// ---------- 4) 非法时间 400 ----------

// 端口不能用随机段硬猜：round7/8/9 三段随机区间互相重叠，并行跑时会撞上同一个端口，
// 表现成「子进程起不来 → fetch 一直失败」的偶发红。改为向系统要一个空闲端口。
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function stopChild(child) {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res();
    const t = setTimeout(res, 3000);
    child.once('exit', () => { clearTimeout(t); res(); });
    child.kill();
  });
}

async function withServer(fn) {
  const dir = tmp();
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      TA_DATA_DIR: dir, TA_OFFLINE: '1', PORT: String(port),
      TA_HOST: '127.0.0.1', TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'Test-pass-123',
    }),
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/api/panel/setup');
        if (r.status < 500) break;
      } catch {}
      await sleep(100);
    }
    const login = await fetch(base + '/api/panel/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password: 'Test-pass-123' }),
    });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const ar = await fetch(base + '/api/accounts', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '时间校验' }),
    });
    const aj = await ar.json();
    await fn(base, { cookie, id: aj.account.id });
  } finally {
    // 子进程退出前还在写 data 目录（配置落盘 / 日志 flush），立刻 rm 会撞上
    // ENOTEMPTY: Directory not empty —— 先等它真的退出再删，并带重试兜底。
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function stopChild(child) {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res();
    const t = setTimeout(res, 3000);
    child.once('exit', () => { clearTimeout(t); res(); });
    child.kill();
  });
}

const postCfg = async (base, ctx, body) => fetch(`${base}/api/config?acct=${ctx.id}`, {
  method: 'POST', headers: { cookie: ctx.cookie, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('非法领取时间回 400 并说明格式，不静默改成默认值', async () => {
  await withServer(async (base, ctx) => {
    const r = await postCfg(base, ctx, { points: { claim_time: '99:99' } });
    assert.strictEqual(r.status, 400);
    const j = await r.json();
    assert.strictEqual(j.ok, false);
    assert.match(j.error, /领取时间.*HH:MM/);
  });
});

test('非法重启计划时间回 400', async () => {
  await withServer(async (base, ctx) => {
    const r = await postCfg(base, ctx, { power: { restart_plan: { time: '25:00' } } });
    assert.strictEqual(r.status, 400);
    const j = await r.json();
    assert.match(j.error, /重启计划时间/);
  });
});

test('合法时间照常保存，未提交的时间字段不受影响', async () => {
  await withServer(async (base, ctx) => {
    const r = await postCfg(base, ctx, { points: { claim_time: '07:45' } });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.points.claim_time, '07:45');
    assert.ok(!('mode' in j.keepalive), '返回的 keepalive 不应再带死配置 mode');
  });
});
