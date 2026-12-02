// 第七轮全方位审计的回归用例：
//   1) 写接口拿到失效 ?acct= 时绝不能回落到别的账号（会重置错机器）
//   2) 同站 CSRF：Origin 与本站不一致的写请求直接拒绝
//   3) 超大请求体要回 413 JSON，而不是把连接掐掉
//   4) 统计间隔比轮询间隔小时，统计必须有自己的定时器
//   5) 退出登录/停用后保存配置不能把定时器「复活」
//   6) 定时重启只推一条通知；「已有重启进行中」不算成功
//   7) 关掉自动续期后，401 不再自动重登；退出登录能作废在途登录
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const Scheduler = require('../lib/scheduler');
const Power = require('../lib/power');
const Auth = require('../lib/auth');

const ROOT = path.join(__dirname, '..');
const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-audit7-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkScheduler(opts = {}) {
  const dir = tmp();
  const config = {
    _file: path.join(dir, 'config.json'),
    points: Object.assign({
      claim_time: '08:05', poll_minutes: 10, catchup_on_start: false,
      claim_jitter_mode: 'fixed', claim_random_min: 0,
      expire_warn_days: 7, expire_notify: true, stats_minutes: 10,
    }, opts.points || {}),
  };
  const api = {
    refreshPoints: async () => null,
    refreshStats: async () => ({}),
    pointsSnapshot: () => ({ stats: {} }),
  };
  const s = new Scheduler({
    config, log: silentLog, api, ka: { state: 'off' }, power: {},
    notifier: { event: async () => ({ ok: true }) }, gate: null, offsetMin: 0,
  });
  return { s, config, api };
}

// ---------- 4) 统计间隔独立生效 ----------

test('stats_minutes 比 poll_minutes 小时，统计有自己的定时器', () => {
  const { s, config } = mkScheduler({ points: { stats_minutes: 1 } });
  const orig = global.setInterval;
  const delays = [];
  global.setInterval = (fn, ms) => { delays.push(ms); return orig(() => {}, 24 * 3600 * 1000); };
  try {
    s.restartStats();
    config.points.stats_minutes = 5;
    s.restartStats();
  } finally {
    global.setInterval = orig;
  }
  // 只靠 poll（10 分钟）时「每 1 分钟刷新统计」这句承诺是假的
  assert.deepEqual(delays, [60000, 5 * 60000]);
  s.stop();
  assert.equal(s.statsTimer, null, 'stop() 必须清掉统计定时器');
});

// ---------- 5) 登出/停用后不允许复活定时器 ----------

test('stop() 之后 reschedule / restartPoll / restartStats 都不再建定时器', () => {
  const { s } = mkScheduler();
  s.start();
  s.stop();
  const before = { poll: s.pollTimer, stats: s.statsTimer, timer: s.timer };
  s.reschedule();
  s.restartPoll();
  s.restartStats();
  assert.equal(s.timer, before.timer, 'reschedule 不该重建领取定时器');
  assert.equal(s.pollTimer, before.poll, 'restartPoll 不该重建轮询');
  assert.equal(s.statsTimer, before.stats, 'restartStats 不该重建统计定时器');
});

// ---------- 6) 定时重启：单条通知 + 失败不占用当天 ----------

function mkPower(ka, notifierEvents) {
  const dir = tmp();
  // 构造签名是 (config, log, notifier, ka)，ka 在最后
  const p = new Power(
    { _file: path.join(dir, 'config.json'), power: { restart_plan: { enabled: true, mode: 'daily', time: '04:30' } } },
    silentLog,
    { event: (key, title, body) => { notifierEvents.push({ key, title, body }); } },
    ka
  );
  p.busyCheck = () => false;
  return p;
}

// 把计划时间设成「此刻（北京时间）」，让 planTick 命中
function planAtNow(p) {
  const bj = Power.bjParts(new Date());
  const hm = `${String(bj.h).padStart(2, '0')}:${String(bj.min).padStart(2, '0')}`;
  p.plan = Object.assign({}, p.plan, { enabled: true, mode: 'daily', time: hm, weekday: 0 });
  p.stop();
  return hm;
}

test('定时重启只推一条通知（平台层不再重复推「已下发」）', async () => {
  const calls = [];
  const events = [];
  const ka = {
    jwt: 'J',
    platformRestart: async (opts) => { calls.push(opts || {}); return { ok: true, via: 'instance/restart' }; },
  };
  const p = mkPower(ka, events);
  planAtNow(p);
  await p.planTick();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].silent, true, '计划重启必须让平台层静默，否则群里收两条一样的通知');
  assert.deepEqual(events.map((e) => e.key), ['restart-plan']);
});

test('「已有重启进行中」不算成功：不占用当天，也不误推失败通知', async () => {
  const events = [];
  const ka = { jwt: 'J', platformRestart: async () => ({ ok: false, error: '已有重启/重置操作进行中' }) };
  const p = mkPower(ka, events);
  const hm = planAtNow(p);
  await p.planTick();
  assert.strictEqual(p.lastPlanKey, '', 'busy 不是成功，不能占用当天');
  assert.deepEqual(events.map((e) => e.key), [], '撞手动操作不是平台故障，不该推失败告警');

  // 下一分钟（busy 消失）还应补上
  const ok = { jwt: 'J', platformRestart: async () => ({ ok: true }) };
  p.ka = ok;
  await p.planTick();
  assert.strictEqual(p.lastPlanKey, `${Power.bjParts(new Date()).dayKey}:${hm}`);
  assert.ok(events.some((e) => e.key === 'restart-plan'));
});

test('定时重启去重键含时间：当天改计划时间还能再跑一次', async () => {
  const events = [];
  let n = 0;
  const ka = { jwt: 'J', platformRestart: async () => { n++; return { ok: true }; } };
  const p = mkPower(ka, events);
  const hm = planAtNow(p);
  await p.planTick();
  assert.strictEqual(n, 1);
  // 同一时刻再 tick：不该重复下发
  await p.planTick();
  assert.strictEqual(n, 1, '同一计划时刻只能下发一次');
  // 换成另一个时刻（模拟用户白天改了时间）→ 允许再跑
  p.plan.time = hm === '04:30' ? '04:31' : '04:30';
  p.lastPlanKey = `${Power.bjParts(new Date()).dayKey}:${hm}`;
  await p.planTick();
  assert.strictEqual(n, 1, '不同时刻且未到点，不应触发');
  p.plan.time = hm;
  p.lastPlanKey = `${Power.bjParts(new Date()).dayKey}:00:00`;
  await p.planTick();
  assert.strictEqual(n, 2, '改了时间后当天应能再跑一次');
});

// ---------- 7) 自动续期开关与登录代次 ----------

function mkAuth(over = {}) {
  const dir = tmp();
  const config = {
    _file: path.join(dir, 'config.json'),
    auth: Object.assign({ account: '13800000000', passwordEnc: 'x', autoRelogin: true, reloginDays: 7 }, over.auth || {}),
  };
  const logins = [];
  const login = {
    jwtPath: () => path.join(dir, 'jwt.txt'),
    encryptPassword: (p) => 'enc:' + p,
    decryptPassword: () => 'pw',
    loginByPassword: async (acct, pw) => { logins.push({ acct, pw }); return { operationToken: 'jwt-' + logins.length }; },
  };
  const a = new Auth(config, silentLog, login);
  a.saveConfig = () => true;
  a.acceptJwt = () => {};
  return { a, config, logins, login };
}

test('关掉自动续期后，401 不再自动重登', async () => {
  const { a, logins } = mkAuth({ auth: { autoRelogin: false } });
  const r = await a.handleUnauthorized('测试');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(logins.length, 0, '已关闭自动续期却仍然去登录了');
});

test('退出登录会作废在途登录，凭据不会被写回来', async () => {
  const { a, logins, login } = mkAuth();
  let release;
  const gate = new Promise((r) => { release = r; });
  login.loginByPassword = async (acct, pw) => { logins.push(acct); await gate; return { operationToken: 'late' }; };
  const p = a.loginAndStore('13800000000', 'pw', { remember: true }).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: e.message })
  );
  await sleep(10);
  // 用户在这期间点了「退出登录」
  await a.clearLogin().catch(() => {});
  release();
  const r = await p;
  assert.strictEqual(r.ok, false, '退出后返回的登录结果必须被丢弃');
  assert.match(r.error, /登录已取消/);
  assert.strictEqual(a.jwt, null);
});

// ---------- 1~3) 真起一个服务，打真 HTTP ----------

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
    await fn(base);
  } finally {
    // 子进程退出前还在写 data 目录，立刻删会撞 ENOTEMPTY；等它退出再删并重试
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('写接口拿到失效的 ?acct= 时回 404，绝不回落到别的账号', async () => {
  await withServer(async (base) => {
    const login = await fetch(base + '/api/panel/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password: 'Test-pass-123' }),
    });
    assert.strictEqual(login.status, 200, '面板登录应成功');
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie, '应签发会话 Cookie');

    // 显式指定一个不存在的账号：这是「重置云电脑」这类高危写接口的前置
    const r = await fetch(base + '/api/power/platform-rebuild?confirm=RESET&acct=deadbeef99', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    });
    assert.strictEqual(r.status, 404, '未知账号的写请求必须报错');
    const j = await r.json();
    assert.strictEqual(j.ok, false);
    assert.strictEqual(j.stale_account, true, '要让前端知道该清掉本地账号 id');
    assert.match(j.error, /账号不存在/);
  });
});

test('跨站写请求被拒（同站 Cookie + 恶意 Origin）', async () => {
  await withServer(async (base) => {
    const r = await fetch(base + '/api/panel/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ user: 'admin', password: 'Test-pass-123' }),
    });
    assert.strictEqual(r.status, 403);
    const j = await r.json();
    assert.strictEqual(j.ok, false);
  });
});

test('超大请求体回 413 JSON，而不是把连接掐掉', async () => {
  await withServer(async (base) => {
    const big = 'x'.repeat(200 * 1024);
    let r;
    try {
      r = await fetch(base + '/api/panel/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'admin', password: big }),
      });
    } catch (e) {
      assert.fail('连接被重置了，客户端拿不到 413：' + e.message);
    }
    assert.strictEqual(r.status, 413);
    const j = await r.json();
    assert.strictEqual(j.ok, false);
    assert.match(j.error, /请求体过大/);
  });
});
