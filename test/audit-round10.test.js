// 第 10 轮审计修复的回归：
//   1) 日志 id 在进程重启后续增（旧实现每次从 1 开始，前端 "时间戳|id" 游标
//      在同一秒内会恒为假，导致那条日志在已打开的页面上永不出现）；
//   2) HTTP keepAliveTimeout / headersTimeout 显式设置（默认 5 秒，短于反代
//      空闲超时，会出现偶发 502）。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Log = require('../lib/log');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ta-log-'));
}

// 用固定日期写日志文件，避免依赖当天日期导致跨天时测试飘
function writeLog(dir, day, entries) {
  const p = path.join(dir, 'logs', `dashboard-${day}.jsonl`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8');
  return p;
}

function bjToday() {
  // 与 lib/log 的 stamp 一致：北京时间日期
  const { bjText } = require('../lib/bjtime');
  return bjText().replace(/\//g, '-').slice(0, 10);
}

test('日志 id 在重启后续增，不从 1 重新计数', () => {
  const dir = tmpDir();
  try {
    const day = bjToday();
    writeLog(dir, day, [
      { id: 1769, timestamp: `${day} 12:00:00`, source: 'System', message: 'old-a', level: 'info' },
      { id: 1770, timestamp: `${day} 12:00:01`, source: 'System', message: 'old-b', level: 'info' },
    ]);
    const log = new Log(dir);
    const e = log.info('System', '重启后第一条');
    assert.equal(e.id, 1771, '重启后应接在文件最大 id 之后，而不是从 1 开始');
    log.timer.unref && log.timer.unref();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('历史文件里 id 非单调（多次重启留下的回退）时取最大值', () => {
  const dir = tmpDir();
  try {
    const day = bjToday();
    // 模拟旧版本留下的真实形态：递增到 1800，重启后回到 3，再递增到 12
    writeLog(dir, day, [
      { id: 1799, timestamp: `${day} 08:00:00`, source: 'System', message: 'a', level: 'info' },
      { id: 1800, timestamp: `${day} 08:00:01`, source: 'System', message: 'b', level: 'info' },
      { id: 3, timestamp: `${day} 12:18:00`, source: 'System', message: 'c', level: 'info' },
      { id: 12, timestamp: `${day} 12:18:09`, source: 'System', message: 'd', level: 'info' },
    ]);
    const log = new Log(dir);
    assert.equal(log.info('System', 'after').id, 1801);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跨天重启时看在昨日文件里的 id，不会倒退', () => {
  const dir = tmpDir();
  try {
    const day = bjToday();
    const y = new Date(new Date(day + 'T00:00:00+08:00').getTime() - 86400 * 1000);
    const yday = new Date(y.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    writeLog(dir, yday, [
      { id: 4200, timestamp: `${yday} 23:59:59`, source: 'System', message: 'y', level: 'info' },
    ]);
    // 当日文件只有 2 条（00:00 之后重启过）
    writeLog(dir, day, [
      { id: 1, timestamp: `${day} 00:00:30`, source: 'System', message: 't1', level: 'info' },
      { id: 2, timestamp: `${day} 00:00:40`, source: 'System', message: 't2', level: 'info' },
    ]);
    const log = new Log(dir);
    assert.equal(log.info('System', 'x').id, 4201);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('全新目录从 1 开始', () => {
  const dir = tmpDir();
  try {
    const log = new Log(dir);
    assert.equal(log.info('System', 'first').id, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('续增的 id 让同一秒内的增量游标不再漏条目', () => {
  // 旧行为：游标 = "12:00:00|1769"，重启后新条目 id=1 → 12:00:00 === 12:00:00 && 1 > 1769 为假
  //         该条永远拿不到
  const sameSec = '2026-12-01 12:00:00';
  const ring = [
    { id: 1771, timestamp: sameSec, source: 'Points', message: '新条目', level: 'info' },
    { id: 1769, timestamp: sameSec, source: 'Points', message: '旧条目', level: 'info' },
  ];
  const got = Log.afterCursor(ring, `${sameSec}|1769`);
  assert.equal(got.length, 1);
  assert.equal(got[0].message, '新条目');

  // 反面样本：id 若真的回退到 1，这条会被判定为「不新」而丢掉
  const regressed = [{ id: 1, timestamp: sameSec, source: 'Points', message: '回退后', level: 'info' }];
  assert.equal(Log.afterCursor(regressed, `${sameSec}|1769`).length, 0);
});

test('server.js 设置了 keepAliveTimeout 且 headersTimeout 大于它', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const ka = /server\.keepAliveTimeout\s*=\s*(\d+)\s*\*\s*1000/.exec(src);
  const hd = /server\.headersTimeout\s*=\s*(\d+)\s*\*\s*1000/.exec(src);
  assert.ok(ka, 'server.js 必须显式设置 keepAliveTimeout');
  assert.ok(hd, 'server.js 必须显式设置 headersTimeout');
  assert.ok(Number(ka[1]) >= 60, `keepAliveTimeout 应 >= 60 秒，实际 ${ka[1]}`);
  assert.ok(Number(hd[1]) > Number(ka[1]), 'headersTimeout 必须大于 keepAliveTimeout');
  // 必须写在 listen 之前，否则对已启动的 server 不生效
  assert.ok(src.indexOf('server.keepAliveTimeout') < src.indexOf('server.listen('), '超时设置必须在 listen 之前');
});
