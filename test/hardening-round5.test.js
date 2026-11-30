// 第五轮详查的回归用例：写盘失败回滚、通知失败重试、实例操作竞态、渲染降级
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Accounts = require('../lib/accounts');
const AccountRuntime = require('../lib/runtime');
const Auth = require('../lib/auth');
const KeepAlive = require('../lib/keepalive');
const Log = require('../lib/log');
const Notifier = require('../lib/notify');

const silentLog = { info() {}, warn() {}, error() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-harden-'));

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    return { json: async () => handler(String(url), calls) };
  };
  fn.calls = calls;
  return fn;
}
function webhookNotifier(fetchImpl, extra = {}) {
  return new Notifier(
    { notify: Object.assign({ enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1', cooldownMin: 600 }, extra) },
    silentLog,
    Object.assign({ fetchImpl }, extra.opts || {})
  );
}
function newKa(over = {}) {
  const ka = new KeepAlive({ jwt: 'J' }, { keepalive: { enabled: true, mode: 'ticket', refreshSec: 1800 } }, silentLog,
    { event: async () => {} });
  ka.jwt = 'J';
  ka.stopped = false;
  Object.assign(ka, over);
  return ka;
}

// ---------- 账号注册表 ----------

test('mutate 写盘失败：原地回滚，外部持有的 global 引用不能停在脏状态', () => {
  const dir = tmp();
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  acc.create('A');
  const ref = acc.global;
  const before = JSON.stringify(ref);
  acc.save = () => { throw new Error('disk full'); };

  assert.throws(() => acc.mutate(() => { ref.accounts.push({ id: 'deadbeef', name: 'X', enabled: true }); }), /disk full/);
  assert.strictEqual(acc.global, ref, '回滚不能替换对象引用');
  assert.strictEqual(JSON.stringify(ref), before, '引用指向的内容也要完全回滚');
});

test('config.json 损坏：先备份原文件，再按空配置启动（不能悄悄覆盖唯一一份）', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), '{"version":2,"accounts":[');
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  const baks = fs.readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt-'));
  assert.strictEqual(baks.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, baks[0]), 'utf8'), '{"version":2,"accounts":[');
  assert.deepStrictEqual(acc.global.accounts, []);
});

test('删除账号但目录清理失败：返回值带 warning，不再假装已彻底删除', () => {
  const dir = tmp();
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  const a = acc.create('A');
  const orig = fs.renameSync;
  // 只让账号目录的改名失败；writeAtomic 的临时文件在 data 根目录，必须照常落盘
  fs.renameSync = (src, dst) => {
    if (String(src).includes('accounts')) throw new Error('permission denied');
    return orig(src, dst);
  };
  try {
    const r = acc.remove(a.id);
    assert.strictEqual(r.id, a.id);
    assert.match(r.warning, /permission denied/);
    assert.match(r.warning, /登录凭据/);
  } finally {
    fs.renameSync = orig;
  }
});

// ---------- 通知 ----------

test('发送失败不写去重：短冷却后可重试，成功才落盘', async () => {
  const dir = tmp();
  const statePath = path.join(dir, 'notify-state.json');
  let now = Date.now();
  let fail = true;
  const f = fakeFetch(() => (fail ? { errcode: 45009, errmsg: 'api busy' } : { errcode: 0 }));
  const n = webhookNotifier(f, { opts: { now: () => now, statePath } });

  const r1 = await n.event('acc:restart', '重启失败', 'x');
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(n.lastSent['acc:restart'], undefined, '失败不能占用长冷却');
  assert.strictEqual(fs.existsSync(statePath), false, '失败不该落盘');
  assert.strictEqual((await n.event('acc:restart', '重启失败', 'x')).throttled, true, '5 分钟内不重复发');
  now += 5 * 60 * 1000 + 1;
  fail = false;
  assert.strictEqual((await n.event('acc:restart', '重启失败', 'x')).ok, true);
  assert.ok(n.lastSent['acc:restart'] > 0);
  assert.strictEqual(f.calls.length, 2);
});

test('同一事件并发只发一次；成功后重启实例按落盘记录去重', async () => {
  const dir = tmp();
  const statePath = path.join(dir, 'notify-state.json');
  const f = fakeFetch(async () => { await new Promise((r) => setTimeout(r, 10)); return { errcode: 0 }; });
  const n = webhookNotifier(f, { opts: { statePath } });
  const [a, b] = await Promise.all([n.event('k', 'T', 'x'), n.event('k', 'T', 'x')]);
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(a.ok, true);
  assert.strictEqual(b.throttled, true);

  const n2 = webhookNotifier(f, { opts: { statePath } });
  assert.strictEqual((await n2.event('k', 'T', 'x')).throttled, true);
  assert.strictEqual(f.calls.length, 1);
});

test('webhook 域名白名单：拒绝向任意地址发包', async () => {
  const f = fakeFetch(() => ({ errcode: 0 }));
  const n = webhookNotifier(f, { wecomWebhook: 'https://evil.example/collect' });
  const r = await n.send('T', 'x');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /qyapi\.weixin\.qq\.com/);
  assert.strictEqual(f.calls.length, 0);
});

test('网关返回非 2xx 且非 JSON：错误码必须标出 HTTP 状态', async () => {
  const f = async () => ({ status: 503, json: async () => ({}) });
  const n = webhookNotifier(f);
  const r = await n.send('T', 'x');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /HTTP 503/);
});

// ---------- 保活与实例 ----------

test('复查通过后清掉重启窗口：窗口内再次真实掉线立即自愈', async () => {
  const ka = newKa();
  ka.instanceId = 'ins-1';
  ka.restartingUntil = Date.now() + 60000;
  ka._req = async (m, p) => (p === '/instance/list' ? { data: [{ id: 'ins-1', status: 100 }] } : { data: {} });
  ka.connectTicket = async () => 'https://ticket';
  await ka.ticketRound();
  assert.strictEqual(ka.restartingUntil, 0);
  assert.strictEqual(ka.state, 'online');
});

test('心跳两个端点都失败时不再报 ok，也不刷新心跳计数', async () => {
  const ka = newKa({ instanceId: 'ins-1' });
  ka._req = async () => { throw new Error('boom'); };
  const r = await ka.sendHeartbeat();
  assert.strictEqual(r.ok, false);
  assert.ok(!ka.heartbeatCount, '全失败不能增加心跳计数');
  assert.ok(!ka.lastHeartbeatAt, '全失败不能刷新心跳时间');
});

test('实例列表非数组不再抛 TypeError；严格模式拒绝把操作打到另一台实例', async () => {
  const ka = newKa({ instanceId: 'old-id' });
  ka._req = async () => ({ data: { unexpected: true } });
  assert.deepStrictEqual(await ka.listInstances(), []);
  ka._req = async () => ({ data: [{ id: 'new-id', status: 100 }] });
  await assert.rejects(() => ka.resolveInstance(true), /已不在账号实例列表/);
  assert.strictEqual((await ka.resolveInstance()).id, 'new-id', '普通保活仍可接受当前实例');
});

test('同一账号并发创建实例只向平台发一次 create', async () => {
  let release;
  let createCalls = 0;
  const ka = newKa();
  ka._req = async (m, p) => {
    if (p === '/instance/list') return { data: [] };
    if (p === '/instance/create') {
      createCalls++;
      return await new Promise((r) => { release = () => r({ data: { id: 'one', status: 100 } }); });
    }
    return { data: {} };
  };
  const p1 = ka.createInstance();
  const p2 = ka.createInstance();
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.strictEqual(createCalls, 1);
  assert.strictEqual(a.id, b.id);
});

// ---------- 凭据与运行时 ----------

test('凭据配置写盘失败：内存回滚并返回 false（不再假装密码已保存）', () => {
  const dir = tmp();
  const fp = path.join(dir, 'config.json');
  fs.writeFileSync(fp, JSON.stringify({ auth: { account: 'old', passwordEnc: 'old' }, _file: fp }));
  const auth = new Auth(JSON.parse(fs.readFileSync(fp, 'utf8')), silentLog, null);
  // 把目标路径指到一个目录上：rename 临时文件到目录必然 EISDIR，模拟磁盘写失败
  fs.mkdirSync(path.join(dir, 'as-dir'));
  auth.config._file = path.join(dir, 'as-dir');
  const snap = JSON.parse(JSON.stringify(auth.config));
  const before = JSON.stringify(auth.config);
  assert.strictEqual(auth.saveConfig(snap), false);
  assert.strictEqual(JSON.stringify(auth.config), before);
});

test('账号停止后到达的 token 回调不再拉起保活定时器', async () => {
  const dir = tmp();
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  const meta = acc.create('A');
  const rt = new AccountRuntime({
    meta, dir: acc.dirOf(meta.id), log: new Log(dir), notifier: null,
    secretDir: dir, jitterMin: 10, offline: true,
  });
  rt.stop();
  await rt._onToken('fake.jwt.token');
  assert.strictEqual(rt.svcTimer, null);
  assert.strictEqual(rt.api.jwt, null, '停止后不能再绑定新凭据');
});
