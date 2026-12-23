// AI 页面（服务端 Chromium 会话）的纯逻辑回归测试：
// 不启动真浏览器，只锁定状态判定 / 帧序号去重 / 输入校验 / 按键表。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AiView = require('../lib/aiview');

function mk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-aiview-'));
  const av = new AiView({ dataDir: dir });
  return { av, dir };
}

test('AiView：初始未运行，空会话下各方法不报错', () => {
  const { av, dir } = mk();
  try {
    const st = av.status();
    assert.equal(st.running, false);
    assert.equal(st.acct, '');
    assert.equal(st.vw, 1280);
    assert.equal(st.vh, 860);
    assert.deepEqual(av.frame('aaa', 0), { running: false });
    av.touch();
    av._reap();
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：会话未运行时 input 拒绝并给出明确原因；无 JWT 时 start 拒绝', async () => {
  const { av, dir } = mk();
  try {
    await assert.rejects(() => av.input('aaa', { t: 'click', x: 1, y: 1 }), /会话未运行/);
    await assert.rejects(() => av.start('aaa', ''), /未登录/);
    await assert.rejects(() => av.start('', 'jwt'), /缺少账号/);
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：frame 按账号与帧序号去重', () => {
  const { av, dir } = mk();
  try {
    const buf = Buffer.from('fake-jpeg');
    av.session = { acctId: 'aaa', frame: buf, seq: 7, vw: 1280, vh: 860 };
    assert.deepEqual(av.frame('aaa', 7), { same: true, seq: 7 });
    const f = av.frame('aaa', 6);
    assert.equal(f.buf, buf);
    assert.equal(f.seq, 7);
    assert.equal(f.vw, 1280);
    // 别的账号拿不到这个账号的帧（防串号）
    assert.deepEqual(av.frame('bbb', 0), { running: false });
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：按键表与坐标夹取', () => {
  for (const k of ['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']) {
    assert.ok(AiView.KEYS[k], `缺少按键 ${k}`);
    assert.equal(typeof AiView.KEYS[k].vk, 'number');
  }
  assert.equal(AiView.KEYS.Enter.text, '\r');
  assert.equal(AiView.clampNum(5, 0, 10), 5);
  assert.equal(AiView.clampNum(-3, 0, 10), 0);
  assert.equal(AiView.clampNum(99, 0, 10), 10);
  assert.equal(AiView.clampNum('abc', 0, 10, 2), 2);
});
