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

// 从 JPEG 的 SOF 段读出图像宽高（校验 1 倍/2 倍渲染输出尺寸）
function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xC0 && m <= 0xC3) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    if (m === 0xD9 || m === 0xDA) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    i += 2 + len;
  }
  return null;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-aiview-smoke-'));
  // mkdtemp 默认 0700 root：Chromium 降权到 nobody 后需要能进入这个目录
  try { fs.chmodSync(dir, 0o755); } catch (e) { /* ignore */ }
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
    const scale = Number(process.env.TA_SMOKE_SCALE) === 2 ? 2 : 1;
    const st = await av.start('smoke', jwt, { scale });
    if (!st || !st.running) throw new Error('start 未返回 running:true');

    let frame = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const f = av.frame('smoke', 0);
      if (f && f.buf) { frame = f; break; }
      await sleep(300);
    }
    if (!frame || !frame.buf.length) throw new Error('30 秒内没有拿到任何一帧画面');
    const dim = jpegSize(frame.buf);
    if (!dim) throw new Error('首帧不是合法 JPEG');
    if (dim.w !== 1280 * scale || dim.h !== 860 * scale) {
      throw new Error(`帧尺寸 ${dim.w}x${dim.h} 与期望 ${1280 * scale}x${860 * scale} 不符（scale=${scale}）`);
    }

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

    // reload 之后应还能继续出帧（刷新期间导航门闸按「无变化」返回，等新文档 load 后放行）
    let f2 = null;
    for (const t1 = Date.now(); Date.now() - t1 < 15000;) {
      const g = av.frame('smoke', 0);
      if (g && g.buf) { f2 = g; break; }
      await sleep(200);
    }
    if (!f2 || !f2.buf) throw new Error('reload 之后没有新帧');

    console.log(JSON.stringify({
      ok: true, acct: st.acct, scale, jpeg: dim, frameBytes: frame.buf.length, frameSeq: frame.seq,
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
