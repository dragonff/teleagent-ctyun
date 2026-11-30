'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createThrottle } = require('../lib/throttle');

// 假时钟：不 sleep 真实时间，测试毫秒级完成
function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

const WIN = 10 * 60 * 1000;

test('未达上限不锁定', () => {
  const clk = fakeClock();
  const g = createThrottle(WIN, 3, clk);
  g.fail(); g.fail();
  assert.strictEqual(g.blockedMin(), 0);
  assert.strictEqual(g.count(), 2);
});

test('达到上限即锁定，并给出剩余分钟数', () => {
  const clk = fakeClock();
  const g = createThrottle(WIN, 3, clk);
  g.fail(); g.fail(); g.fail();
  assert.strictEqual(g.blockedMin(), 10);
  clk.advance(4 * 60 * 1000); // 过了 4 分钟
  assert.strictEqual(g.blockedMin(), 6);
});

test('窗口滑过后自动解锁', () => {
  const clk = fakeClock();
  const g = createThrottle(WIN, 2, clk);
  g.fail(); g.fail();
  assert.ok(g.blockedMin() > 0);
  clk.advance(WIN + 1);
  assert.strictEqual(g.blockedMin(), 0);
  assert.strictEqual(g.count(), 0);
});

test('成功一次即刻清零（避免正常用户被自己上一次输错拖累）', () => {
  const clk = fakeClock();
  const g = createThrottle(WIN, 2, clk);
  g.fail(); g.fail();
  g.ok();
  assert.strictEqual(g.blockedMin(), 0);
  assert.strictEqual(g.count(), 0);
});

test('锁定时间不会算成 0 分钟（不足 1 分钟按 1 分钟提示）', () => {
  const clk = fakeClock();
  const g = createThrottle(WIN, 1, clk);
  g.fail();
  clk.advance(WIN - 1000); // 只剩 1 秒
  assert.strictEqual(g.blockedMin(), 1);
});
