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

test('AiView：会话已建但首帧未到按「无变化」处理；缺账号一律拿不到帧', () => {
  const { av, dir } = mk();
  try {
    av.session = { acctId: 'aaa', frame: null, seq: 0, vw: 1280, vh: 860 };
    // 启动中：不能报 running:false（前端会当成会话已断开），应让前端稍后重试
    assert.deepEqual(av.frame('aaa', 0), { same: true, seq: 0 });
    assert.deepEqual(av.frame('', 0), { running: false });
    assert.deepEqual(av.frame(null, 0), { running: false });
    const buf = Buffer.from('fake-jpeg');
    av.session.frame = buf; av.session.seq = 1;
    // 有帧之后，缺账号同样不能读到当前会话的画面
    assert.deepEqual(av.frame('', 1), { running: false });
    assert.deepEqual(av.frame(null, 1), { running: false });
    assert.equal(av.frame('aaa', 1).same, true);
    assert.equal(av.frame('aaa', 0).buf, buf);
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：闲置回收两级判据（静止 30 秒 / 无操作 2 倍超时即使仍在动）', () => {
  const { av, dir } = mk();
  try {
    const now = Date.now();
    let stopped = 0;
    av.stop = () => { stopped++; return Promise.resolve(); };
    // 刚操作过：不回收
    av.session = { acctId: 'aaa', lastInputAt: now, lastFrameAt: now };
    av._reap();
    assert.equal(stopped, 0);
    // 无操作超 5 分钟但画面还在动（流式输出）且未到 10 分钟：不回收
    av.session = { acctId: 'aaa', lastInputAt: now - 6 * 60 * 1000, lastFrameAt: now - 1000 };
    av._reap();
    assert.equal(stopped, 0);
    // 无操作超 5 分钟且画面已静止 30 秒以上：回收
    av.session = { acctId: 'aaa', lastInputAt: now - 6 * 60 * 1000, lastFrameAt: now - 31000 };
    av._reap();
    assert.equal(stopped, 1);
    // 动画页持续刷帧：无操作满 10 分钟强制回收
    av.session = { acctId: 'aaa', lastInputAt: now - 11 * 60 * 1000, lastFrameAt: now };
    av._reap();
    assert.equal(stopped, 2);
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：导航/刷新加载中(frame.loading)不吐帧，避免 about:blank 白屏与半成品中间帧闪烁', () => {
  const { av, dir } = mk();
  try {
    const buf = Buffer.from('fake-jpeg');
    // 已有旧帧但正在刷新（loading=true）：按「无变化」处理，前端保持旧画面
    av.session = { acctId: 'aaa', frame: buf, seq: 7, vw: 1280, vh: 860, loading: true };
    assert.deepEqual(av.frame('aaa', 6), { same: true, seq: 7 });
    // 首次打开：loading 期间即便已有白屏帧也不返回，前端继续显示遮罩
    av.session = { acctId: 'aaa', frame: buf, seq: 1, vw: 1280, vh: 860, loading: true };
    assert.deepEqual(av.frame('aaa', 0), { same: true, seq: 1 });
    // load 完成放行门闸后返回最新帧
    av.session.loading = false;
    const f = av.frame('aaa', 0);
    assert.equal(f.buf, buf);
    assert.equal(f.seq, 1);
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：加载门闸兜底超时自动放行，避免 load 事件不来时永远黑屏', async () => {
  const { av, dir } = mk();
  try {
    const buf = Buffer.from('fake-jpeg');
    const sess = { acctId: 'aaa', frame: buf, seq: 3, vw: 1280, vh: 860, loading: false, loadTimer: null, alive: true };
    AiView.armLoadGate(sess, 30);
    assert.equal(sess.loading, true);
    av.session = sess;
    assert.deepEqual(av.frame('aaa', 0), { same: true, seq: 3 });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(sess.loading, false, '超时后应放行');
    assert.equal(av.frame('aaa', 0).buf, buf);
    // load 到达后先静置一小段，再确认页面已有正文才放行（避免放行到白屏/空壳帧）
    let textReady = false;
    const fakeCdp = { send: async (m) => ({ result: { value: m === 'Runtime.evaluate' ? textReady : null } }) };
    AiView.armLoadGate(sess, 5000);
    // 静置 150ms、兜底 2s：既不放骨架屏，也不至于页面有动画时永远黑屏
    AiView.settleLoadGate(sess, fakeCdp, 20, 150, 2000);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sess.loading, true, '静置期间仍不放行');
    assert.deepEqual(av.frame('aaa', 0), { same: true, seq: 3 });
    textReady = true;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sess.loading, true, '正文刚进 DOM、画面还在水合，继续拦');
    sess.seq++; sess.lastFrameAt = Date.now(); // 模拟水合中的新帧（卡片/弹窗还在往外跳）
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sess.loading, true, '画面还在出帧（骨架屏→内容）时继续拦，别把中间态放给用户');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(sess.loading, false, '画面连续静置后放行');
    assert.equal(av.frame('aaa', 0).buf, buf);
    // 直接清闸（stop/dispose）：取消全部定时器
    AiView.armLoadGate(sess, 5000);
    AiView.clearLoadGate(sess);
    assert.equal(sess.loading, false);
    assert.equal(sess.loadTimer, null);
    assert.equal(sess.settleTimer, null);
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView：页面持续出帧（动画/轮询）时门闸按兜底时长放行，不会永远黑屏', async () => {
  const { av, dir } = mk();
  try {
    const buf = Buffer.from('fake-jpeg');
    const sess = {
      acctId: 'aaa', frame: buf, seq: 1, vw: 1280, vh: 860,
      loading: true, alive: true, loadTimer: null, settleTimer: null, lastFrameAt: Date.now(),
    };
    av.session = sess;
    const cdp = { send: async () => ({ result: { value: true } }) };
    AiView.settleLoadGate(sess, cdp, 10, 5000, 150); // 静置要求 5s，兜底 150ms
    const timer = setInterval(() => { sess.seq++; sess.lastFrameAt = Date.now(); }, 30);
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(sess.loading, true, '兜底时长没到前仍在拦');
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(sess.loading, false, '超过兜底时长后放行');
    } finally { clearInterval(timer); }
    av.session = null;
    av.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AiView.frameSize：按显示区请求宽度下采样输出帧，夹在 [960, vw*scale]，缺省为满宽', () => {
  const f = AiView.frameSize;
  assert.deepEqual(f(1280, 860, 2), { w: 2560, h: 1720 });          // 没传宽度：满宽 2 倍
  assert.deepEqual(f(1280, 860, 2, 1600), { w: 1600, h: 1075 });    // 客户端按显示区要 1600 宽
  assert.deepEqual(f(1280, 860, 2, 9999), { w: 2560, h: 1720 });    // 超过上限：夹回 2560
  assert.deepEqual(f(1280, 860, 2, 100), { w: 960, h: 645 });       // 过小：兜底 960
  assert.deepEqual(f(1280, 860, 1, 1600), { w: 1280, h: 860 });     // scale=1 上限就是 1280
  assert.deepEqual(f(1280, 860, 1), { w: 1280, h: 860 });
  assert.deepEqual(f(1280, 860, 2, 'abc'), { w: 2560, h: 1720 });
});
