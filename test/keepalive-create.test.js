'use strict';
// 「新账号没有云电脑实例」的回归测试。
// 现场：7935-2 刚开通订阅，/instance/list 返回空数组，旧实现直接抛
// 「账号名下没有实例」→ 整轮失败、state=error、面板无实例、积分不动。
// 平台网页版的真实行为是：列表为空时 POST /instance/create 建一台。
const test = require('node:test');
const assert = require('node:assert');
const KeepAlive = require('../lib/keepalive');

const silentLog = { info() {}, warn() {}, error() {} };
const auth = { jwt: 'test-jwt' };
const CFG = { keepalive: { enabled: true, mode: 'ticket', refreshSec: 1800 } };

// 用假的 _req 模拟平台：按路径返回预设响应，并记录调用序列。
function makeKa(opts) {
  const o = opts || {};
  const ka = new KeepAlive(auth, CFG, silentLog, { event: async () => {} });
  ka.jwt = 'test-jwt';
  ka.createPollMs = 1; // 别让轮询真等 5s
  const calls = [];
  let listCalls = 0;
  ka._req = async (method, path) => {
    calls.push(method + ' ' + path);
    if (path === '/instance/list') {
      listCalls++;
      const seq = o.list || [];
      return { data: seq[Math.min(listCalls - 1, seq.length - 1)] || [] };
    }
    if (path === '/instance/create') return o.create || { data: {} };
    if (path === '/instance/connect') return { data: { connectURL: 'https://ticket' } };
    return { data: {} };
  };
  ka.calls = calls;
  return ka;
}

test('列表为空时主动 create，并接着完成换票（不再抛「没有实例」）', async () => {
  const ka = makeKa({
    // 第一次 list 空，create 之后第二次 list 就有实例了
    list: [[], [{ id: 'ins-new', status: 100 }], [{ id: 'ins-new', status: 100 }]],
    create: { data: { id: 'ins-new', status: 100 } },
  });
  const url = await ka.ticketRound();

  assert.strictEqual(url, 'https://ticket');
  assert.strictEqual(ka.instanceId, 'ins-new', '实例 id 必须记下来，后续轮次直接用');
  assert.strictEqual(ka.state, 'online');
  assert.ok(ka.calls.includes('POST /instance/create'), '应调用创建接口：' + ka.calls.join(', '));
  assert.strictEqual(ka.calls.filter((c) => c === 'POST /instance/create').length, 1, '一轮只建一次');
});

test('create 只回受理、实例稍后才出现时，轮询列表拿到 id', async () => {
  const ka = makeKa({
    list: [[], [], [{ id: 'ins-late', status: 100 }], [{ id: 'ins-late', status: 100 }]],
    create: { data: {} }, // 没有 id，只有受理
  });
  const ins = await ka.resolveInstance();
  assert.strictEqual(ins.id, 'ins-late');
  assert.strictEqual(ka.instanceId, 'ins-late');
});

test('create 一直拿不到实例标识则明确报错，不静默成功', async () => {
  const ka = makeKa({ list: [[]], create: { data: {} } });
  await assert.rejects(() => ka.resolveInstance(), /instance\/create 未返回实例标识/);
});

test('已有实例时不调用 create（避免每次轮询误建机器）', async () => {
  const ka = makeKa({ list: [[{ id: 'ins-1', status: 100 }]] });
  ka.instanceId = 'ins-1';
  await ka.resolveInstance();
  assert.strictEqual(ka.calls.filter((c) => c === 'POST /instance/create').length, 0);
});

test('实例 id 变了（平台上重建过）时改用列表里的新实例', async () => {
  const ka = makeKa({ list: [[{ id: 'ins-2', status: 100 }]] });
  ka.instanceId = 'ins-gone';
  const ins = await ka.resolveInstance();
  assert.strictEqual(ins.id, 'ins-2');
  assert.strictEqual(ka.instanceId, 'ins-2');
});
