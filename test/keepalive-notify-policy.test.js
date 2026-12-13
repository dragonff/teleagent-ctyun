// 保活通知策略回归：掉线拉起/自愈成功只记日志，只有「最终不成功」才推一条，
// 且持续失败不重复刷屏（用户要求：电脑掉线、保活过程不要发通知）。
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const KeepAlive = require('../lib/keepalive');

function mkLog() {
  const lines = [];
  return {
    lines,
    info: (scope, msg) => lines.push(`${scope}:${msg}`),
    warn: (scope, msg) => lines.push(`${scope}:${msg}`),
    error: () => {},
    debug: () => {},
  };
}

function mkKa(events, log) {
  const ka = new KeepAlive(
    {},
    { keepalive: { enabled: true, refreshSec: 1800 } },
    log || mkLog(),
    { event: async (key) => { events.push(key); return { ok: true }; } }
  );
  ka.instanceId = 'i-test';
  return ka;
}

test('掉线拉起与自愈成功只记日志，不推 down/up 通知', async () => {
  const events = [];
  const log = mkLog();
  const ka = mkKa(events, log);
  ka.startInstance = async () => ({ ok: true });
  ka.waitReady = async () => true;

  await ka.ensureRunning({ status: 3 });

  assert.deepEqual(events, [], '掉线与自愈过程不应触发任何通知');
  assert.ok(log.lines.some((l) => l.includes('调用 start 拉起')), '掉线要留日志');
  assert.ok(log.lines.some((l) => l.includes('自愈完成')), '自愈成功要留日志');
  assert.equal(ka.healCount, 1);
});

test('保活首次失败推一条通知，持续失败不再重复', () => {
  const events = [];
  const ka = mkKa(events);

  ka._onRoundError(new Error('换票失败'));
  ka._onRoundError(new Error('换票失败'));
  ka._onRoundError(new Error('换票失败'));

  assert.deepEqual(events, ['keepalive-fail'], '只有跌入 error 的那一次通知');
  assert.equal(ka.state, 'error');
  assert.match(ka.lastError, /换票失败/);
});

test('恢复后再次失败会重新通知（状态迁移驱动，不是一次性的）', () => {
  const events = [];
  const ka = mkKa(events);

  ka._onRoundError(new Error('第一次失败'));
  ka.state = 'online'; // 下一轮换票成功
  ka._onRoundError(new Error('第二次失败'));

  assert.deepEqual(events, ['keepalive-fail', 'keepalive-fail']);
});

test('通知通道抛异常不影响状态迁移（保活循环不能被通知拖死）', () => {
  const ka = new KeepAlive(
    {},
    { keepalive: { enabled: true, refreshSec: 1800 } },
    mkLog(),
    { event: () => { throw new Error('notify boom'); } }
  );

  assert.doesNotThrow(() => ka._onRoundError(new Error('网络错误')));
  assert.equal(ka.state, 'error');
  assert.match(ka.lastError, /网络错误/);
});

// —— A 方案：瞬时错误延后一条通知，下一轮仍失败才推 ——

test('瞬时 http-403 首轮只记日志，下一轮仍失败才推通知', () => {
  const events = [];
  const log = mkLog();
  const ka = mkKa(events, log);
  const err = () => new Error('api error, code http-403: {"requestId":"abc"}');

  ka._onRoundError(err());
  assert.deepEqual(events, [], '首轮 403 是瞬时抖动，不该推通知');
  assert.equal(ka.state, 'error', '状态仍要反映本轮失败，面板不能显示绿灯');
  assert.match(ka.lastError, /http-403/);
  assert.ok(log.lines.some((l) => l.includes('下一轮仍失败才推通知')), '延后决定必须留日志');
  assert.equal(ka._loopDelaySec(), 180, '快速重试仍生效，下一轮尽快确认');

  ka._onRoundError(err());
  assert.deepEqual(events, ['keepalive-fail'], '连续两轮 403 说明不是抖动，推一条');
  assert.equal(ka.state, 'error');
});

test('403 后快速自愈成功会撤掉待确认标记，再遇 403 仍不通知', async () => {
  const events = [];
  const ka = mkKa(events);
  ka.resolveInstance = async () => ({ status: 100 });
  ka.sendHeartbeat = async () => ({});
  ka.connectTicket = async () => 'https://example.test/connect';

  ka._onRoundError(new Error('api error, code http-403'));
  assert.deepEqual(events, []);
  assert.equal(ka._transientPending, true);

  await ka._ticketRoundOnce();
  assert.equal(ka.state, 'online');
  assert.equal(ka._transientPending, false, '成功轮换票必须撤掉待确认标记');

  ka._onRoundError(new Error('api error, code http-403'));
  assert.deepEqual(events, [], '「403 → 成功 → 403」不该被当成两次首次失败');
});

test('瞬时失败后下一轮变成确定性失败也推通知（不漏报真故障）', () => {
  const events = [];
  const ka = mkKa(events);

  ka._onRoundError(new Error('实例拉起超时'));
  assert.deepEqual(events, [], '拉起超时同样先延后');
  ka._onRoundError(new Error('换票失败'));
  assert.deepEqual(events, ['keepalive-fail'], '下一轮换成换票失败，说明是真故障');
});

test('10012 错误码按瞬时处理并纳入快速重试', () => {
  const events = [];
  const ka = mkKa(events);
  ka.refreshSec = 1800;
  const err = () => new Error('api error, code 10012: 资源不足');

  ka._onRoundError(err());
  assert.deepEqual(events, []);
  assert.equal(ka._loopDelaySec(), 180, '10012 也要走 3 分钟快速重试');
  ka._onRoundError(err());
  assert.deepEqual(events, ['keepalive-fail']);
});

test('手动停保活清掉待确认标记，恢复后不会拿旧失败误推', () => {
  const events = [];
  const ka = mkKa(events);

  ka._onRoundError(new Error('http-403'));
  assert.equal(ka._transientPending, true);
  ka.stop(true);
  assert.equal(ka._transientPending, false);
  assert.deepEqual(events, []);
});
