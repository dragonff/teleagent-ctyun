#!/usr/bin/env node
// AI 页面：真机 / 容器内冒烟测试（需要环境里有 chromium；`npm test` 不跑它）
//
//   node scripts/aiview-smoke.js                # 用假 JWT：验证 Chromium 启动、首帧、各输入通道
//   TA_SMOKE_JWT='<真实 operationToken>' node scripts/aiview-smoke.js   # 顺便验证真实页面能出画面
//
// 校验：start → 30 秒内拿到 JPEG 帧 → click / wheel / text / key / reload 均被服务端接受 →
//       其它账号拿不到帧（隔离）→ stop。退出码 0 = 通过。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const AiView = require('../lib/aiview');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-aiview-smoke-'));
  const logs = [];
  const log = {
    info: (s, m) => logs.push(`[info ${s}] ${m}`),
    warn: (s, m) => logs.push(`[warn ${s}] ${m}`),
    error: (s, m) => logs.push(`[error ${s}] ${m}`),
  };
  const av = new AiView({ dataDir: dir, log, idleMs: 60000 });
  let code = 1;
  try {
    const jwt = process.env.TA_SMOKE_JWT || 'SMOKE.FAKE.TOKEN';
    const st = await av.start('smoke', jwt);
    if (!st || !st.running) throw new Error('start 未返回 running:true');

    let frame = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const f = av.frame('smoke', 0);
      if (f && f.buf) { frame = f; break; }
      await sleep(300);
    }
    if (!frame || !frame.buf.length) throw new Error('30 秒内没有拿到任何一帧画面');

    const acts = [
      { t: 'click', x: 120, y: 120 },
      { t: 'click', x: 240, y: 200, button: 'left' },
      { t: 'wheel', x: 400, y: 300, dx: 0, dy: 120 },
      { t: 'text', text: 'smoke 中文输入' },
      { t: 'key', key: 'Backspace' },
      { t: 'key', key: 'Enter' },
      { t: 'reload' },
    ];
    for (const act of acts) {
      const r = await av.input('smoke', act);
      if (!r || !r.ok) throw new Error('输入被拒绝：' + JSON.stringify(act));
    }

    // 账号隔离：别的账号不能读这个会话的帧，也不能往里输入
    if (av.frame('other', 0).running) throw new Error('其它账号不应拿到帧');
    let denied = false;
    try { await av.input('other', { t: 'reload' }); } catch (e) { denied = true; }
    if (!denied) throw new Error('其它账号不应能输入');

    // reload 之后应还能继续出帧
    await sleep(800);
    const f2 = av.frame('smoke', 0);
    if (!f2 || !f2.buf) throw new Error('reload 之后没有新帧');

    console.log(JSON.stringify({
      ok: true, acct: st.acct, frameBytes: frame.buf.length, frameSeq: frame.seq,
      vw: frame.vw, vh: frame.vh, afterReloadSeq: f2.seq, afterReloadBytes: f2.buf.length,
    }));
    code = 0;
  } catch (e) {
    console.error('SMOKE FAIL: ' + (e && e.message));
    if (logs.length) console.error(logs.slice(-10).join('\n'));
  } finally {
    try { await av.stop('smoke 结束'); } catch (e) { /* ignore */ }
    try { av.dispose(); } catch (e) { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    process.exit(code);
  }
})();
