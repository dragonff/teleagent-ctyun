// 通知渠道测试：群机器人 webhook 与「企业微信自建应用」（gettoken → message/send）
//
// 重点覆盖容易写错的地方：
//   - access_token 必须缓存（企业微信对 gettoken 有频率限制，每次发消息都取会触发限流）
//   - token 失效（40014/42001）要刷新后只重试一次，不能死循环
//   - 应用消息的 agentid / touser 不能丢，否则会发到默认应用/默认范围
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const Notifier = require('../lib/notify');
const { clampBytes } = Notifier;

const silentLog = { info() {}, warn() {}, error() {} };

// 记录每次请求，并按 url 决定返回体
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    return { json: async () => handler(String(url), init || {}, calls) };
  };
  fn.calls = calls;
  return fn;
}

function appNotifier(fetchImpl, over) {
  return new Notifier(
    {
      notify: Object.assign(
        {
          enabled: true,
          mode: 'app',
          corpId: 'ww0123456789abcdef',
          corpSecret: 'app-secret-0123456789',
          agentId: 1000002,
          toUser: '@all',
        },
        over || {}
      ),
    },
    silentLog,
    { fetchImpl }
  );
}

test('webhook 模式：POST 到机器人地址，正文带统一前缀', async () => {
  const f = fakeFetch(() => ({ errcode: 0, errmsg: 'ok' }));
  const n = new Notifier({ notify: { enabled: true, wecomWebhook: 'https://qyapi.weixin.qq.com/hook?key=abc' } }, silentLog, {
    fetchImpl: f,
  });
  const r = await n.send('实例掉线', '已离线 3 分钟');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(f.calls[0].url, 'https://qyapi.weixin.qq.com/hook?key=abc');
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.msgtype, 'text');
  assert.match(body.text.content, /^【TeleAgent面板】实例掉线\n/);
});

test('webhook 模式：errcode 非 0 判失败并带出原因', async () => {
  const f = fakeFetch(() => ({ errcode: 93000, errmsg: 'invalid webhook url' }));
  const n = new Notifier({ notify: { enabled: true, wecomWebhook: 'https://qyapi.weixin.qq.com/hook?key=bad' } }, silentLog, {
    fetchImpl: f,
  });
  const r = await n.send('x', 'y');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /invalid webhook url/);
});

test('应用模式：先 gettoken 再 message/send，agentid 与 touser 正确', async () => {
  const f = fakeFetch((url) =>
    url.includes('/cgi-bin/gettoken') ? { errcode: 0, access_token: 'TOKEN-1', expires_in: 7200 } : { errcode: 0, msgid: 'm1' }
  );
  const n = appNotifier(f, { toUser: 'zhangsan|lisi' });
  const r = await n.send('计划重启', '04:30 已执行');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls.length, 2);

  assert.match(f.calls[0].url, /\/cgi-bin\/gettoken\?corpid=ww0123456789abcdef/);
  assert.match(f.calls[0].url, /corpsecret=app-secret-0123456789/);

  assert.match(f.calls[1].url, /\/cgi-bin\/message\/send\?access_token=TOKEN-1/);
  const body = JSON.parse(f.calls[1].init.body);
  assert.strictEqual(body.msgtype, 'text');
  assert.strictEqual(body.agentid, 1000002);
  assert.strictEqual(body.touser, 'zhangsan|lisi');
  assert.match(body.text.content, /^【TeleAgent面板】计划重启\n/);
});

test('应用模式：access_token 会缓存复用（不能每条消息都 gettoken）', async () => {
  const f = fakeFetch((url) =>
    url.includes('/cgi-bin/gettoken') ? { errcode: 0, access_token: 'TOKEN-1', expires_in: 7200 } : { errcode: 0 }
  );
  const n = appNotifier(f);
  await n.send('a', '1');
  await n.send('b', '2');
  assert.strictEqual(f.calls.filter((c) => c.url.includes('/cgi-bin/gettoken')).length, 1);
  assert.strictEqual(f.calls.filter((c) => c.url.includes('/cgi-bin/message/send')).length, 2);
});

test('应用模式：token 过期（42001）刷新后重试一次即成功', async () => {
  let tokenSeq = 0;
  let sendCount = 0;
  const f = fakeFetch((url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      tokenSeq += 1;
      return { errcode: 0, access_token: `TOKEN-${tokenSeq}`, expires_in: 7200 };
    }
    sendCount += 1;
    return sendCount === 1 ? { errcode: 42001, errmsg: 'access_token expired' } : { errcode: 0, msgid: 'm2' };
  });
  const n = appNotifier(f);
  const r = await n.send('掉线', 'x');
  assert.strictEqual(r.ok, true);
  // gettoken → send(42001) → gettoken(强制) → send(成功)
  assert.strictEqual(f.calls.length, 4);
  assert.match(f.calls[3].url, /access_token=TOKEN-2/);
});

test('应用模式：gettoken 失败（Secret 错）直接报错，不重试', async () => {
  const f = fakeFetch(() => ({ errcode: 40001, errmsg: 'invalid credential' }));
  const n = appNotifier(f);
  const r = await n.send('x', 'y');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /40001/);
  assert.strictEqual(f.calls.length, 1);
});

test('应用模式：invaliduser 非空时仍算成功，但要带 warning', async () => {
  const f = fakeFetch((url) =>
    url.includes('/cgi-bin/gettoken') ? { errcode: 0, access_token: 'T', expires_in: 7200 } : { errcode: 0, invaliduser: 'wangwu' }
  );
  const n = appNotifier(f, { toUser: 'zhangsan|wangwu' });
  const r = await n.send('x', 'y');
  assert.strictEqual(r.ok, true);
  assert.match(r.warning, /wangwu/);
});

test('未配置或已关闭：直接 skipped，不发任何请求', async () => {
  const f = fakeFetch(() => ({ errcode: 0 }));
  for (const notify of [
    { enabled: false, mode: 'app', corpId: 'ww0123456789abcdef', corpSecret: 's', agentId: 1 },
    { enabled: true, mode: 'app', corpId: '', corpSecret: '', agentId: 0 },
    { enabled: true, mode: 'webhook', wecomWebhook: '' },
  ]) {
    const n = new Notifier({ notify }, silentLog, { fetchImpl: f });
    const r = await n.send('x', 'y');
    assert.strictEqual(r.skipped, true);
  }
  assert.strictEqual(f.calls.length, 0);
});

test('resetToken 后下一次发送会重新 gettoken（换应用/换企业时用）', async () => {
  const f = fakeFetch((url) =>
    url.includes('/cgi-bin/gettoken') ? { errcode: 0, access_token: 'T', expires_in: 7200 } : { errcode: 0 }
  );
  const n = appNotifier(f);
  await n.send('a', '1');
  n.resetToken();
  await n.send('b', '2');
  assert.strictEqual(f.calls.filter((c) => c.url.includes('/cgi-bin/gettoken')).length, 2);
});

test('事件冷却：冷却期内重复事件被丢弃', async () => {
  const f = fakeFetch(() => ({ errcode: 0 }));
  let now = 1000;
  const n = new Notifier(
    { notify: { enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1', cooldownMin: 10 } },
    silentLog,
    { fetchImpl: f, now: () => now }
  );
  // event() 用的是真实 Date.now，这里只验证首次真发、紧接着第二次被冷却
  const r1 = await n.event('offline', '掉线', 'x');
  const r2 = await n.event('offline', '掉线', 'x');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r2.throttled, true);
  now += 0;
  assert.strictEqual(f.calls.length, 1);
});

test('clampBytes 按 UTF-8 字节截断中文，不超过上限', () => {
  const s = clampBytes('中'.repeat(1000), 2000);
  assert.ok(Buffer.byteLength(s, 'utf8') <= 2000);
  assert.match(s, /…$/);
  // 短内容原样返回，不加省略号
  assert.strictEqual(clampBytes('短', 2000), '短');
});

test('去重状态落盘：容器重启后同一事件不得重推', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-state-'));
  const statePath = path.join(dir, 'notify-state.json');
  const cfg = { notify: { enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1', cooldownMin: 600 } };
  const now = Date.now();

  const f1 = fakeFetch(() => ({ errcode: 0 }));
  const n1 = new Notifier(cfg, silentLog, { fetchImpl: f1, now: () => now, statePath });
  const r1 = await n1.event('expire:acc:2026-11-30', '积分即将过期', 'x');
  assert.strictEqual(r1.ok, true, '首次应真发');
  assert.ok(fs.existsSync(statePath), '去重状态必须落盘');

  // 模拟容器重启：新实例读同一个文件，一分钟内同一 key 必须被拦住
  // （2026-11-24 现场：内存版 go 重启一次推了 11 条「积分即将过期」）
  const f2 = fakeFetch(() => ({ errcode: 0 }));
  const n2 = new Notifier(cfg, silentLog, { fetchImpl: f2, now: () => now + 60 * 1000, statePath });
  const r2 = await n2.event('expire:acc:2026-11-30', '积分即将过期', 'x');
  assert.strictEqual(r2.throttled, true, '重启后不得重推');
  assert.strictEqual(f2.calls.length, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('resetByPrefix 只清过期提醒，保留领取/重启等去重', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-prefix-'));
  const statePath = path.join(dir, 'notify-state.json');
  const cfg = { notify: { enabled: false } };
  const now = Date.now();
  const n = new Notifier(cfg, silentLog, { fetchImpl: fakeFetch(() => ({ errcode: 0 })), statePath });
  n.lastSent = {
    'acc1:expire:2026-11-30': now - 1000,
    'acc2:expire:2026-12-13': now - 2000,
    'acc1:claim': now - 3000,
    'acc2:restart': now - 4000,
    'acc3:offline': now - 5000,
  };
  const removed = n.resetByPrefix(':expire:');
  assert.strictEqual(removed, 2);
  assert.deepStrictEqual(Object.keys(n.lastSent).sort(), ['acc1:claim', 'acc2:restart', 'acc3:offline']);
  // 清完立刻落盘：重启后仍保持这份去重表
  const n2 = new Notifier(cfg, silentLog, { fetchImpl: fakeFetch(() => ({ errcode: 0 })), statePath });
  assert.deepStrictEqual(Object.keys(n2.lastSent).sort(), ['acc1:claim', 'acc2:restart', 'acc3:offline']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pointEventKind 只认积分三类 key，不误伤重启/掉线等事件', () => {
  const { pointEventKind } = Notifier;
  assert.strictEqual(pointEventKind('acc1:expire:2026-12-01'), 'expire');
  assert.strictEqual(pointEventKind('expire:2026-12-01'), 'expire');
  assert.strictEqual(pointEventKind('acc1:claim'), 'claim');
  assert.strictEqual(pointEventKind('claim'), 'claim');
  assert.strictEqual(pointEventKind('acc1:claim-fail'), 'claimFail');
  for (const k of ['acc1:create', 'acc1:down', 'acc1:up', 'acc1:restart', 'acc1:rebuild', 'acc1:restart-plan', 'acc1:restart-plan-fail', 'acc1:claim:other']) {
    assert.strictEqual(pointEventKind(k), '', `不应识别为积分事件：${k}`);
  }
});

test('积分事件开关：关掉的一类跳过且不写去重，其他类照常推送', async () => {
  const f = fakeFetch(() => ({ errcode: 0 }));
  const cfg = {
    notify: {
      enabled: true,
      mode: 'webhook',
      wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1',
      events: { expire: false, claim: true, claimFail: false },
    },
  };
  const n = new Notifier(cfg, silentLog, { fetchImpl: f });

  const off = await n.event('acc1:expire:2026-12-01', '积分即将过期', 'x');
  assert.strictEqual(off.skipped, true);
  assert.strictEqual(off.disabled, true);
  assert.strictEqual(f.calls.length, 0, '关掉的事件不发任何请求');
  assert.deepStrictEqual(n.lastSent, {}, '关掉的事件不写去重，重新打开后立即能发');

  const on = await n.event('acc1:claim', '积分已领取', 'x');
  assert.strictEqual(on.ok, true, '开启的事件照常推送');
  assert.strictEqual(f.calls.length, 1);

  // 手动测试消息走 send()，不受事件开关影响
  const t = await n.send('测试通知', 'x');
  assert.strictEqual(t.ok, true);
  assert.strictEqual(f.calls.length, 2);
});

test('积分事件开关：老配置无 events 节时三类都照常推送', async () => {
  const f = fakeFetch(() => ({ errcode: 0 }));
  const n = new Notifier(
    { notify: { enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1' } },
    silentLog,
    { fetchImpl: f }
  );
  assert.strictEqual((await n.event('acc1:claim', 'a', 'x')).ok, true);
  assert.strictEqual((await n.event('acc1:claim-fail', 'b', 'x')).ok, true);
  assert.strictEqual((await n.event('acc1:expire:2026-12-01', 'c', 'x')).ok, true);
  assert.strictEqual(f.calls.length, 3);
});

test('曾成功过的事件连续失败时仍按 5 分钟短冷却防抖', async () => {
  let now = Date.parse('2026-11-27T00:00:00Z');
  let fail = false;
  let calls = 0;
  const f = async () => {
    calls++;
    return { json: async () => ({ errcode: fail ? 1 : 0, errmsg: fail ? 'boom' : '' }) };
  };
  const n = new Notifier(
    { notify: { enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1', cooldownMin: 30 } },
    silentLog,
    { fetchImpl: f, now: () => now }
  );
  assert.equal((await n.event('acc1:claim', '第一次成功', 'x')).ok, true);
  now += 31 * 60000; // 长冷却已过
  fail = true;
  assert.equal((await n.event('acc1:claim', '第一次失败', 'x')).ok, false);
  const after = calls;
  now += 60000; // 5 分钟短冷却内
  const throttled = await n.event('acc1:claim', '第二次失败', 'x');
  assert.equal(throttled.throttled, true, '曾成功过的事件也必须防抖');
  assert.equal(calls, after, '短冷却内不再打接口');
});
