// 每日领取时间的错峰策略：daily（每天重抽）/ fixed（账号固定偏移）
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Scheduler = require('../lib/scheduler');

function mk(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-sched-'));
  const config = {
    _file: path.join(dir, 'config.json'),
    points: Object.assign({
      claim_time: '08:05',
      poll_minutes: 10,
      catchup_on_start: false,
      claim_jitter_mode: 'daily',
      claim_random_min: 30,
    }, opts.points || {}),
  };
  const logs = [];
  const log = {
    info: (s, m) => logs.push(['info', s, m]),
    warn: (s, m) => logs.push(['warn', s, m]),
    error: (s, m) => logs.push(['error', s, m]),
    debug: () => {},
  };
  const api = { refreshPoints: async () => null, pointsSnapshot: () => ({}) };
  const ka = { state: 'off' };
  const power = { setBusyCheck: () => {} };
  const s = new Scheduler({
    config, log, api, ka, power,
    notifier: null, gate: null, offsetMin: opts.offsetMin || 0,
  });
  return { s, config, dir, logs };
}

test('daily：同一天重复取偏移稳定不变（且已落盘）', () => {
  const { s, dir } = mk();
  const day = new Date(2026, 10, 20);
  const a = s._offsetForDay(day).offset;
  const b = s._offsetForDay(day).offset;
  const c = s._offsetForDay(day).offset;
  assert.equal(a, b);
  assert.equal(b, c);
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(st.rand_date, '2026-11-20');
  assert.equal(st.rand_offset_min, a);
});

test('daily：偏移始终落在 0~span 内', () => {
  const { s } = mk({ points: { claim_random_min: 30 } });
  for (let d = 1; d <= 60; d++) {
    const off = s._offsetForDay(new Date(2026, 0, d)).offset;
    assert.ok(Number.isInteger(off), '偏移必须是整数：' + off);
    assert.ok(off >= 0 && off <= 30, `越界：${off}`);
  }
});

test('daily：不同日期会抽到不同值（不是每天同一个数）', () => {
  const { s } = mk({ points: { claim_random_min: 30 } });
  const seen = new Set();
  for (let d = 1; d <= 40; d++) seen.add(s._offsetForDay(new Date(2026, 0, d)).offset);
  assert.ok(seen.size > 3, `40 天只出现 ${seen.size} 种偏移，随机性不足`);
});

test('daily：范围改成更小后，旧的越界偏移会被重抽', () => {
  const { s, config } = mk({ points: { claim_random_min: 180 } });
  const day = new Date(2026, 2, 3);
  const wide = s._offsetForDay(day).offset; // 可能很大
  config.points.claim_random_min = 5;       // 用户把范围调小
  const narrow = s._offsetForDay(day).offset;
  assert.ok(narrow >= 0 && narrow <= 5, `调小范围后仍返回 ${narrow}`);
  assert.ok(wide >= 0);
});

test('span=0：不随机，精确按基准时间', () => {
  const { s } = mk({ points: { claim_random_min: 0 } });
  for (let d = 1; d <= 10; d++) assert.equal(s._offsetForDay(new Date(2026, 0, d)).offset, 0);
  assert.equal(s.status().claim_jitter_mode, 'daily');
  assert.equal(s.status().claim_random_min, 0);
});

test('fixed 模式：用账号固定偏移，不随日期变', () => {
  const { s } = mk({ points: { claim_jitter_mode: 'fixed', claim_random_min: 30 }, offsetMin: 7 });
  for (let d = 1; d <= 10; d++) assert.equal(s._offsetForDay(new Date(2026, 0, d)).offset, 7);
});

test('scheduleNext：实际触发在 基准 + 0~span 之间，且一定在未来', () => {
  const { s } = mk({ points: { claim_time: '08:05', claim_random_min: 30 } });
  s.scheduleNext();
  assert.ok(s.nextAt > Date.now(), '下次触发必须在未来');
  const hhmm = Scheduler.bjHHMM(s.nextAt);
  const [hh, mm] = hhmm.split(':').map(Number);
  const mins = hh * 60 + mm;
  const base = 8 * 60 + 5;
  assert.ok(mins >= base && mins <= base + 30, `实际 ${hhmm} 不在 08:05~08:35`);
  // 北京 08:05 对应 UTC 00:05 —— 这条断言在 TZ=UTC 与 TZ=Asia/Shanghai 下都必须成立
  const utcH = new Date(s.nextAt).getUTCHours();
  assert.ok(utcH === 0 || utcH === 1, `排程跟了本地时区：UTC 小时 ${utcH}`);
  const st = s.status();
  assert.equal(st.effective_time, hhmm);
  assert.equal(st.offset_min, mins - base);
  s.stop();
});

test('基准 23:50 + 随机 30 分可跨天，但不排到两天以后', () => {
  const { s } = mk({ points: { claim_time: '23:50', claim_random_min: 30 } });
  for (let i = 0; i < 20; i++) {
    s.state.rand_date = null; // 强制每次重抽，多试几种跨天情况
    s.scheduleNext();
    assert.ok(s.nextAt > Date.now(), '下次触发必须在未来');
    const aheadMin = (s.nextAt - Date.now()) / 60000;
    assert.ok(aheadMin < 24 * 60 + 40, `不该排到两天后：${Math.round(aheadMin)} 分钟`);
  }
  s.stop();
});

test('minGap：距今不足阈值时返回 null（调用方跳到下一天，避免 1 秒内连领两次）', () => {
  const { s } = mk({ points: { claim_time: '08:05', claim_random_min: 0 } });
  const soon = new Date(Date.now() + 10000);
  assert.equal(s._withOffset(soon, 30000), null, '10 秒后应被判为太近');
  const later = new Date(Date.now() + 120000);
  const ok = s._withOffset(later, 30000);
  assert.ok(ok && ok.getTime() > Date.now(), '2 分钟后应正常排程');
});

test('scheduleNext 带 minGap 时也绝不排到过去', () => {
  const { s } = mk({ points: { claim_time: '08:05', claim_random_min: 0 } });
  s.scheduleNext(30 * 1000);
  assert.ok(s.nextAt > Date.now(), '下次触发必须在未来');
  s.stop();
});

test('领取完成后 last_claim_date 落盘，重启仍是同一天', () => {
  const { s, dir } = mk();
  s.state.last_claim_date = '2026-11-15';
  s.state.last_result = { status: 'claimed', balance: '1.00' };
  const fp = path.join(dir, 'state.json');
  fs.writeFileSync(fp, JSON.stringify(s.state));
  const again = new Scheduler({
    config: s.config, log: s.log, api: {}, ka: {}, power: {},
    notifier: null, gate: null, offsetMin: 0,
  });
  assert.equal(again.state.last_claim_date, '2026-11-15');
  assert.equal(again.status().last_claim_date, '2026-11-15');
});

test('claim_time 的 00 点 / 00 分不能被当成假值（旧版 00:30 → 08:30）', () => {
  assert.deepEqual(mk({ points: { claim_time: '00:30' } }).s._claimHM(), { h: 0, m: 30 });
  assert.deepEqual(mk({ points: { claim_time: '08:00' } }).s._claimHM(), { h: 8, m: 0 });
  assert.deepEqual(mk({ points: { claim_time: '00:00' } }).s._claimHM(), { h: 0, m: 0 });
  assert.deepEqual(mk({ points: { claim_time: 'bad' } }).s._claimHM(), { h: 8, m: 5 });
});

test('dayKey 按北京时间切日，与积分统计模块一致', () => {
  assert.equal(Scheduler.dayKey(new Date('2026-11-24T16:30:00Z')), '2026-11-25');
  assert.equal(Scheduler.dayKey(new Date('2026-11-24T15:30:00Z')), '2026-11-24');
});

// 界面「下次领取」以前是对 toLocaleString 文本 slice(-5)，
// "2026/11/25 08:10:00" 会被截成 "10:00"（分:秒），用户误读成上午十点。
test('next_claim_hhmm 给出北京时间的时:分，不依赖容器时区', () => {
  assert.equal(Scheduler.bjHHMM(Date.parse('2026-11-25T00:10:00Z')), '08:10');
  assert.equal(Scheduler.bjHHMM(Date.parse('2026-11-24T16:00:00Z')), '00:00');
  assert.equal(Scheduler.bjHHMM(Date.parse('2026-11-24T15:59:00Z')), '23:59');
  assert.equal(Scheduler.bjHHMM('not-a-date'), null);
});

test('summary 里的 next_claim_hhmm 与北京时间文本一致（CI 的 UTC 时区也成立）', () => {
  const { s } = mk();
  s.nextAt = Date.parse('2026-11-25T00:10:00Z');
  const out = s.status();
  assert.equal(out.next_claim_hhmm, '08:10');
  // 旧字段仍然保留（其他调用方按文本用），但界面不再对它 slice(-5)
  // 文本必须显式按 UTC+8 格式化，不能跟进程 TZ 走（旧写法在 CI 上拿到 00:10）
  assert.equal(out.next_claim_text, '2026/11/25 08:10:00');
});

test('bjText 固定输出北京时间，不受进程 TZ 影响', () => {
  const { bjText } = require('../lib/bjtime');
  assert.equal(bjText(Date.parse('2026-11-25T00:10:00Z')), '2026/11/25 08:10:00');
  assert.equal(bjText(Date.parse('2026-11-24T16:00:00Z')), '2026/11/25 00:00:00');
  assert.equal(bjText('not-a-date'), '');
});
