// 第九轮全方位审计的回归用例：
//   1) 停用账号的写接口必须拒绝（旧实现仍能下发重建/重启）
//   2) 退出面板登录后旧 Cookie 立即失效（旧实现只让浏览器自删）
//   3) 反代不传转发头时也要靠 Host 识别并强制 TA_SETUP_TOKEN
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const PanelAuth = require('../lib/panelauth');
const ROOT = path.join(__dirname, '..');
const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-audit9-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(base + '/api/panel/setup'); if (r.status < 500) break; } catch {}
      await sleep(100);
    }
    await fn(base);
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

async function panelLogin(base) {
  const r = await fetch(base + '/api/panel/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'admin', password: 'Test-pass-123' }),
  });
  assert.equal(r.status, 200, '面板登录应成功');
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

test('停用账号：写接口 409，读状态仍可用', async () => {
  await withServer(async (base) => {
    const cookie = await panelLogin(base);
    const H = { cookie, 'content-type': 'application/json' };
    const cr = await fetch(base + '/api/accounts', { method: 'POST', headers: H, body: '{"name":"停用测试"}' });
    const cj = await cr.json();
    const id = cj.account && cj.account.id;
    assert.ok(id, `创建账号失败: ${JSON.stringify(cj)}`);

    const off = await fetch(base + `/api/accounts/${id}/enabled`, {
      method: 'POST', headers: H, body: '{"enabled":false}',
    });
    assert.equal(off.status, 200);

    for (const p of ['/api/config', '/api/points/refresh', '/api/keepalive/reconnect']) {
      const r = await fetch(base + p + '?acct=' + id, { method: 'POST', headers: H, body: '{}' });
      assert.equal(r.status, 409, `${p} 对停用账号必须拒绝`);
      const j = await r.json();
      assert.equal(j.disabled, true);
    }
    const st = await fetch(base + '/api/status?acct=' + id, { headers: { cookie } });
    assert.equal(st.status, 200, '停用账号仍应能查看状态');
  });
});

test('退出面板登录后旧 Cookie 立即失效', async () => {
  await withServer(async (base) => {
    const cookie = await panelLogin(base);
    const st = await fetch(base + '/api/status', { headers: { cookie } });
    assert.equal(st.status, 200, '退出前应可访问');
    const out = await fetch(base + '/api/panel/logout', { method: 'POST', headers: { cookie } });
    assert.equal(out.status, 200);
    const after = await fetch(base + '/api/status', { headers: { cookie } });
    assert.equal(after.status, 401, '退出后旧 Cookie 必须被服务端拒绝');
  });
});

test('反代不带转发头但 Host 为域名时，初始化必须要求 TA_SETUP_TOKEN', () => {
  const pick = (r) => {
    const s = PanelAuth.setupTokenState(r);
    return { required: s.required, blocked: s.blocked };
  };
  const saved = process.env.TA_SETUP_TOKEN;
  delete process.env.TA_SETUP_TOKEN;
  try {
    assert.deepStrictEqual(pick({ headers: { host: 'teleagent.example.com' } }), { required: true, blocked: true });
    assert.deepStrictEqual(pick({ headers: { host: '10.0.0.1:8590' } }), { required: true, blocked: true });
    // 本机直连、以及旧测试里的无 Host 请求保持原有行为
    assert.deepStrictEqual(pick({ headers: { host: '127.0.0.1:8599' } }), { required: false, blocked: false });
    assert.deepStrictEqual(pick({ headers: {} }), { required: false, blocked: false });
    process.env.TA_SETUP_TOKEN = 'abc';
    assert.deepStrictEqual(pick({ headers: { host: 'teleagent.example.com' } }), { required: true, blocked: false });
  } finally {
    if (saved === undefined) delete process.env.TA_SETUP_TOKEN;
    else process.env.TA_SETUP_TOKEN = saved;
  }
});

test('cookie 密钥代次随 revokeSession 改变，snapshot/restore 可回滚', () => {
  const pa = new PanelAuth({}, silentLog);
  const snap = pa.snapshot();
  const key0 = pa._cookieKey.toString('hex');
  pa.revokeSession();
  assert.notEqual(pa._cookieKey.toString('hex'), key0, '退出后密钥必须变化');
  pa.restore(snap);
  assert.equal(pa._cookieKey.toString('hex'), key0, '回滚后密钥应恢复');
});

// ---------- 业务时序 ----------

const Api = require('../lib/api');
const Scheduler = require('../lib/scheduler');
const Power = require('../lib/power');

test('跨天统计失败后按间隔退避，不会被每 3 秒轮询打成请求风暴', async () => {
  const api = new Api(null, { points: { stats_minutes: 10 } }, silentLog);
  api.snap.stats = { total: 1 };
  api._statsDay = '2026-11-27';
  let calls = 0;
  api._req = async () => { calls++; throw new Error('上游故障'); };
  api.pointsSnapshot();
  await sleep(20);
  assert.equal(calls, 1, '跨天应触发一次重算');
  for (let i = 0; i < 5; i++) api.pointsSnapshot();
  await sleep(20);
  assert.equal(calls, 1, '失败后退避期内不能再打接口');
  assert.ok(api._statsRetryAt > Date.now(), '退避时间戳应存在');
});

test('领取排队期间删号/停用后，finally 不再新建定时器', async () => {
  const dir = tmp();
  const config = {
    _file: path.join(dir, 'config.json'),
    points: {
      claim_time: '08:05', poll_minutes: 10, catchup_on_start: false,
      claim_jitter_mode: 'fixed', claim_random_min: 0, expire_warn_days: 7,
      stats_minutes: 10,
    },
  };
  let release;
  const gatePromise = new Promise((r) => { release = r; });
  const gate = { queued: 1, run: async (fn) => { await gatePromise; return fn(); } };
  const s = new Scheduler({
    config, log: silentLog,
    api: { refreshPoints: async () => null, refreshStats: async () => null, pointsSnapshot: () => ({}), dayTaskRaw: async () => ({}) },
    ka: { state: 'off' }, power: {},
    notifier: { event: async () => ({ ok: true }) }, gate, offsetMin: 0,
  });
  const p = s.triggerClaim('scheduled');
  await sleep(10);
  s.stop();
  s.deleted = true;
  release();
  await p;
  assert.equal(s.timer, null, 'stop/deleted 后不能留下孤儿定时器');
  assert.equal(s.nextAt, null);
  s.scheduleNext();
  assert.equal(s.timer, null, '守卫必须同时覆盖直接调用');
});

test('定时重启撞上手动操作时只跳过，不推失败告警也不占用当天', async () => {
  const dir = tmp();
  const events = [];
  const ka = {
    jwt: 'J',
    platformRestart: async () => ({ ok: false, error: '已有重启/重置操作进行中' }),
  };
  const p = new Power(
    { _file: path.join(dir, 'config.json'), power: { restart_plan: { enabled: true, mode: 'daily', time: '04:30' } } },
    silentLog,
    { event: (key) => { events.push(key); } },
    ka
  );
  p.busyCheck = () => false;
  const bj = Power.bjParts(new Date());
  p.plan = Object.assign({}, p.plan, {
    enabled: true, mode: 'daily',
    time: `${String(bj.h).padStart(2, '0')}:${String(bj.min).padStart(2, '0')}`,
  });
  await p.planTick();
  assert.deepEqual(events, [], '撞车不该推「定时重启失败」');
  assert.ok(!p.lastPlanKey, '撞车不该占用当天，30 秒后要能补发');
});
