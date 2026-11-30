// 串行闸门：同一时刻只放行一个任务，且相邻两次之间至少间隔 minGapMs。
//
// 为什么需要：多账号后，登录（每次都要过平台 RSA + 滑块）与积分领取
// 会在同一时刻被多个账号并发触发。平台按 IP 做风控，实测集中请求会回
// code=10980040 锁号，所以这两类操作必须全局串行并拉开间隔。
//
// 用法：
//   const gate = createGate(60 * 1000);
//   const r = await gate.run(() => doSomething());
'use strict';

function createGate(minGapMs = 0) {
  let chain = Promise.resolve();
  let lastAt = 0;
  let queued = 0;

  return {
    // 排队中的任务数（面板展示用）
    get queued() { return queued; },
    get minGapMs() { return minGapMs; },

    run(fn) {
      queued++;
      const p = chain.then(async () => {
        const wait = lastAt + minGapMs - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        try {
          return await fn();
        } finally {
          lastAt = Date.now();
          queued--;
        }
      });
      // 链条自身不吞错，但要让后续任务继续排队（否则一个失败会卡死整条链）
      chain = p.then(() => {}, () => {});
      return p;
    },
  };
}

module.exports = { createGate };
