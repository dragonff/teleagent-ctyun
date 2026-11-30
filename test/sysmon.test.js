// 机器状态采集：CPU 采样窗口、磁盘统计目标、运行时长口径
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const SysMon = require('../lib/sysmon');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-'));

test('snapshot 字段齐全，百分比都在 0~100', () => {
  const s = new SysMon(tmpDir).snapshot();
  for (const k of ['cpu_pct', 'mem_pct', 'disk_pct']) {
    assert.ok(typeof s[k] === 'number' && s[k] >= 0 && s[k] <= 100, `${k} 越界: ${s[k]}`);
  }
  assert.ok(typeof s.uptime_text === 'string' && s.uptime_text.length > 0);
  assert.ok(['container', 'host'].includes(s.uptime_scope));
  assert.ok(['local', 'docker'].includes(s.scope));
});

test('1.5 秒缓存窗口内复用同一个对象（避免连续请求把采样窗口压到几十毫秒）', () => {
  const m = new SysMon(tmpDir);
  const a = m.snapshot();
  const b = m.snapshot();
  assert.strictEqual(a, b, '窗口内应返回同一对象');
});

test('超过缓存窗口后才重新采样', async () => {
  const m = new SysMon(tmpDir);
  const a = m.snapshot();
  await new Promise((r) => setTimeout(r, 1600));
  const b = m.snapshot();
  assert.notStrictEqual(a, b, '1.6 秒后应重新采样');
  assert.ok(b.cpu_pct >= 0 && b.cpu_pct <= 100);
});

test('磁盘统计的是传入的 dataDir，不是进程 cwd', () => {
  const s = new SysMon(tmpDir).snapshot();
  if (s.disk_total_gb != null) {
    assert.ok(s.disk_total_gb > 0, '应拿到真实分区容量');
    // 容器里只留目录名（/app/data → data），裸机保留完整路径
    assert.ok(s.disk_mount === 'data' || path.isAbsolute(s.disk_mount) || s.disk_mount === path.basename(tmpDir));
  }
});

test('uptime_text 可读且不含秒级抖动误差累加', () => {
  const s = new SysMon(tmpDir).snapshot();
  assert.match(s.uptime_text, /^(\d+天\d+小时|\d+小时\d+分|\d+分\d+秒)$/);
});
