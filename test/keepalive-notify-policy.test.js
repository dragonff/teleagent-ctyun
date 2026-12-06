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
