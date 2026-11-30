// 失败节流：windowMs 内最多 limit 次失败，超出后锁定到窗口末尾。
// 内存态、不落盘（进程重启即清零）——这类计数只需要「挡住短时间内的连续爆破」。
// now 可注入，便于用假时钟测试（不要为测试去 sleep 真实时间）。
'use strict';

function createThrottle(windowMs, limit, now = Date.now) {
  let fails = [];
  const prune = (t) => { fails = fails.filter((x) => t - x < windowMs); };
  return {
    // 返回还需等待的分钟数（0 = 未锁定）
    blockedMin() {
      const t = now();
      prune(t);
      if (fails.length < limit) return 0;
      return Math.max(1, Math.ceil((windowMs - (t - fails[0])) / 60000));
    },
    fail() { fails.push(now()); },
    ok() { fails = []; },
    count() { prune(now()); return fails.length; },
  };
}

module.exports = { createThrottle };
