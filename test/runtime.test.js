// 账号运行时：配置归一化、账号间隔离、领取错峰
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Accounts = require('../lib/accounts');
const AccountRuntime = require('../lib/runtime');
const Log = require('../lib/log');

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-rt-'));
  const log = new Log(dataDir);
  const acc = new Accounts({ dataDir, log });
  return { dataDir, log, acc };
}
function rtFor(ctx, meta) {
  return new AccountRuntime({
    meta,
    dir: ctx.acc.dirOf(meta.id),
    log: ctx.log,
    notifier: null,
    claimGate: null,
    loginGate: null,
    secretDir: ctx.dataDir,
    jitterMin: 10,
    offline: true,
  });
}

test('账号配置：默认值齐全，且落在该账号自己的目录', () => {
  const ctx = setup();
  const meta = ctx.acc.create('A');
  const rt = rtFor(ctx, meta);

  assert.equal(rt.config._file, path.join(ctx.dataDir, 'accounts', meta.id, 'config.json'));
  assert.ok(fs.existsSync(rt.config._file));
  assert.equal(rt.config.keepalive.refreshSec, 1800);
  assert.equal(rt.config.points.claim_time, '08:05');
  assert.match(rt.config.api_base, /teleai\.com\.cn/);
  rt.stop();
});

test('账号配置：非法值读盘即纠正（NaN 定时器 / 99:99 不会再出现）', () => {
  const ctx = setup();
  const meta = ctx.acc.create('A');
  const fp = path.join(ctx.dataDir, 'accounts', meta.id, 'config.json');
  fs.writeFileSync(fp, JSON.stringify({
    keepalive: { refreshSec: 'abc' },
    points: { claim_time: '99:99', poll_minutes: 'x' },
    power: { restart_plan: { time: '25:00', weekday: 99 } },
  }));
  const rt = rtFor(ctx, meta);
  assert.equal(rt.config.keepalive.refreshSec, 1800);
  assert.equal(rt.config.points.claim_time, '08:05');
  assert.equal(rt.config.points.poll_minutes, 10);
  assert.equal(rt.config.power.restart_plan.time, '04:30');
  assert.equal(rt.config.power.restart_plan.weekday, 0);
  rt.stop();
});

test('两个账号的落盘路径完全隔离（config / jwt / state）', () => {
  const ctx = setup();
  const a = rtFor(ctx, ctx.acc.create('A'));
  const b = rtFor(ctx, ctx.acc.create('B'));

  assert.notEqual(a.config._file, b.config._file);
  assert.notEqual(a.auth.jwtPath(), b.auth.jwtPath());
  const aDir = path.dirname(a.config._file);
  const bDir = path.dirname(b.config._file);
  assert.notEqual(aDir, bDir);

  // 一个账号改配置不影响另一个
  a.config.keepalive.refreshSec = 120;
  a.saveConfig();
  assert.equal(b.config.keepalive.refreshSec, 1800);
  assert.equal(JSON.parse(fs.readFileSync(a.config._file, 'utf8')).keepalive.refreshSec, 120);
  a.stop();
  b.stop();
});

test('密码加密密钥共用全局一份（漏备份单个账号目录也不至于解不开密码）', () => {
  const ctx = setup();
  const a = rtFor(ctx, ctx.acc.create('A'));
  const b = rtFor(ctx, ctx.acc.create('B'));
  const blob = a.login.encryptPassword('p@ssw0rd-123');
  // 用另一个账号的实例（不同数据目录、同一密钥）能解开
  assert.equal(b.login.decryptPassword(blob), 'p@ssw0rd-123');
  assert.ok(fs.existsSync(path.join(ctx.dataDir, '.secret')));
  a.stop();
  b.stop();
});

test('领取时间错峰：偏移由账号 id 派生，稳定且落在 [0, jitterMin]', () => {
  const ctx = setup();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(ctx.acc.create(`a${i}`).id);
  const offs = ids.map((id) => AccountRuntime.jitterFor(id, 10));
  for (const o of offs) {
    assert.ok(o >= 0 && o <= 10, `偏移越界: ${o}`);
  }
  // 同一个 id 两次计算结果必须一致（重启后不能漂移）
  assert.equal(AccountRuntime.jitterFor(ids[0], 10), offs[0]);
  // jitterMin = 0 表示关闭错峰
  assert.equal(AccountRuntime.jitterFor(ids[0], 0), 0);
});

test('status 形状：包含账号标识与五个子模块，前端才有东西可渲染', () => {
  const ctx = setup();
  const meta = ctx.acc.create('A');
  const rt = rtFor(ctx, meta);
  const s = rt.status();
  assert.deepEqual(s.account, { id: meta.id, name: 'A', enabled: true });
  for (const k of ['auth', 'keepalive', 'points', 'power', 'scheduler']) {
    assert.ok(s[k] && typeof s[k] === 'object', `缺少 ${k}`);
  }
  // 未登录时状态明确，不能假装正常
  assert.equal(s.auth.ok, false);
  assert.equal(s.scheduler.claim_time, '08:05');
  rt.stop();
});

test('summary 形状：列表页需要的摘要字段齐全', () => {
  const ctx = setup();
  const rt = rtFor(ctx, ctx.acc.create('A'));
  const m = rt.summary();
  for (const k of ['id', 'name', 'enabled', 'auth_ok', 'balance', 'claimed_today', 'keepalive_state', 'effective_time']) {
    assert.ok(k in m, `缺少 ${k}`);
  }
  assert.equal(m.auth_ok, false);
  rt.stop();
});

test('stop 幂等：重复调用不抛错（停用/删除/退出都会走到）', () => {
  const ctx = setup();
  const rt = rtFor(ctx, ctx.acc.create('A'));
  rt.stop();
  rt.stop();
  rt.pause();
});

test('runtime today() 按北京时间切日，与 Scheduler 一致', () => {
  const Runtime = require('../lib/runtime');
  assert.strictEqual(Runtime.__today(Date.parse('2026-11-24T16:05:00Z')), '2026-11-25');
  assert.strictEqual(Runtime.__today(Date.parse('2026-11-24T15:55:00Z')), '2026-11-24');
});
