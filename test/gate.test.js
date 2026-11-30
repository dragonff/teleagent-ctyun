// 串行闸门：保证多账号的登录 / 领取不会并发打平台接口
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createGate } = require('../lib/gate');

test('串行执行：后一个任务等前一个跑完才开始', async () => {
  const gate = createGate(0);
  const order = [];
  const slow = gate.run(async () => {
    order.push('a-start');
    await new Promise((r) => setTimeout(r, 40));
    order.push('a-end');
    return 'A';
  });
  const fast = gate.run(async () => {
    order.push('b-start');
    return 'B';
  });
  assert.equal(await slow, 'A');
  assert.equal(await fast, 'B');
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);
});

test('最小间隔：两次任务之间至少隔 minGapMs', async () => {
  const gate = createGate(60);
  const at = [];
  await gate.run(async () => { at.push(Date.now()); });
  await gate.run(async () => { at.push(Date.now()); });
  assert.ok(at[1] - at[0] >= 55, `间隔过小: ${at[1] - at[0]}ms`);
});

test('一个任务失败不会卡死队列', async () => {
  const gate = createGate(0);
  await assert.rejects(() => gate.run(async () => { throw new Error('boom'); }), /boom/);
  const r = await gate.run(async () => 'next-ok');
  assert.equal(r, 'next-ok');
});

test('queued 随排队增减，便于日志提示', async () => {
  const gate = createGate(0);
  const p1 = gate.run(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const p2 = gate.run(async () => 'x');
  assert.ok(gate.queued >= 1);
  await Promise.all([p1, p2]);
  assert.equal(gate.queued, 0);
});
