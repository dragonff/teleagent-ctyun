'use strict';
// 「重启后一直显示自愈中」的回归测试。
// 现场：面板点了「重启云电脑」→ platformRestart 把 state 置 healing，
// 但 state 只在 ticketRound() 里被改写，而保活间隔默认 1800s，
// 于是实例早已恢复、面板却要僵 30 分钟才变回「保活中」。
const test = require('node:test');
const assert = require('node:assert');
const KeepAlive = require('../lib/keepalive');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silentLog = { info() {}, warn() {}, error() {} };
const auth = { jwt: 'test-jwt' };

// 构造一个「不真的打平台接口」的实例，但保留真实的 _ticketRoundOnce / ticketRound 路径，
// 这样 state / healReason 的变化都走生产代码，而不是测试自己赋值。
function makeKa() {
  const ka = new KeepAlive(auth, { keepalive: { enabled: true, mode: 'ticket', refreshSec: 1800 } }, silentLog, null);
  ka.jwt = 'test-jwt';
  ka.instanceId = 'ins-1';
  ka.stopped = false; // platformRestart 只会在运行中调用
  ka.resolveInstance = async () => ({ status: 100, id: 'ins-1' });
  ka.sendHeartbeat = async () => {};
  ka.connectTicket = async () => 'https://ticket';
  ka._req = async () => ({ data: {} });
  return ka;
}

test('平台重启后：状态带原因与复查时刻，不再只有「自愈中」', async () => {
  const ka = makeKa();
  const t0 = Date.now();
  const r = await ka.platformRestart();
  assert.strictEqual(r.ok, true);

  const st = ka.status();
  assert.strictEqual(st.state, 'healing');
  assert.strictEqual(st.healing_reason, 'restart', '必须能区分「重启中」与「真自愈」');
  // 复查必须落在保护窗口「之内」：原先排在窗口结束后 20s，
  // 冷启动慢于 3 分钟的实例会被当成掉线，再补一次 instance/start 并推一条假告警。
  assert.ok(st.recheck_at > t0 + 120 * 1000, '复查不该太早，避免重启还没开始就被判掉线');
  assert.ok(st.recheck_at < t0 + 180 * 1000, '复查必须仍在 180s 保护窗口内：' + (st.recheck_at - t0) + 'ms');
  ka.stop(true);
});

test('复查到点自动跑一轮，通过后立刻恢复在线（不必等下一个 1800s 周期）', async () => {
  const ka = makeKa();
  await ka.platformRestart();
  ka._scheduleRecheck(20, 3); // 把首次等待压到 20ms
  await sleep(80);

  assert.strictEqual(ka.state, 'online', '复查通过后应立刻是 online');
  assert.strictEqual(ka.healReason, null);
  assert.strictEqual(ka.recheckAt, 0);
  assert.strictEqual(ka.cycles, 1, '这轮换票要计入 cycles');
  ka.stop(true);
});

// 下面两项只测「复查调度」本身，故直接打桩 ticketRound：
// 真实失败路径里 connectTicket 带 3 次 × 4s 退避，会在测试里白等十几秒。
test('复查未通过会退避重试，而不是一次失败就放手', async () => {
  const ka = makeKa();
  let n = 0;
  ka.recheckStep = 10; // 压缩重试间隔，别让测试真等 60s
  ka.ticketRound = async () => {
    n++;
    if (n === 1) throw new Error('换票失败');
    return 'https://ticket';
  };
  await ka.platformRestart();
  ka._scheduleRecheck(20, 3);
  await sleep(120);

  assert.ok(n >= 2, '第一次失败后应再试，实际调用 ' + n + ' 次');
  ka.stop(true);
});

test('重试次数封顶后交回常规轮次（不无限重试）', async () => {
  const ka = makeKa();
  let n = 0;
  ka.recheckStep = 10;
  ka.ticketRound = async () => { n++; throw new Error('换票失败'); };
  await ka.platformRestart();
  ka._scheduleRecheck(10, 2);
  await sleep(250);
  assert.strictEqual(n, 2, '上限 2 次，实际 ' + n + ' 次');
  assert.strictEqual(ka.recheckAt, 0, '封顶后应清掉复查时刻，避免面板一直显示「待复查」');
  ka.stop(true);
});

test('stop 会取消待执行的复查（否则停止后还会偷偷打一轮接口）', async () => {
  const ka = makeKa();
  await ka.platformRestart();
  ka._scheduleRecheck(50, 3);
  ka.stop(true);
  assert.strictEqual(ka.recheckAt, 0);
  const before = ka.cycles;
  await sleep(120);
  assert.strictEqual(ka.cycles, before, '停止后不应再产生换票周期');
  assert.notStrictEqual(ka.state, 'online');
});

test('正常换票成功后清空自愈原因，避免状态残留', async () => {
  const ka = makeKa();
  ka.state = 'healing';
  ka.healReason = 'down';
  await ka.ticketRound();
  assert.strictEqual(ka.state, 'online');
  assert.strictEqual(ka.status().healing_reason, null);
  ka.stop(true);
});
