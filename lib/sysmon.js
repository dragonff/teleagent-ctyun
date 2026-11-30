// 机器状态：CPU / 内存 / 磁盘 / 运行时长（纯本地，不依赖登录态）
'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');

class SysMon {
  // dataDir 必须显式传入：容器里 cwd 是 /app（overlay 层），真正需要监控的是
  // 挂进来的数据卷 /app/data（宿主机分区）——拿 cwd 统计会显示 overlay 的容量，
  // 容器里那份「磁盘剩 8G」跟宿主机实际情况完全对不上。
  constructor(dataDir) {
    this.dataDir = dataDir || process.cwd();
    this._last = cpuSnapshot();
    this._cache = null;
    this._cacheAt = 0;
  }

  // 缓存窗口：CPU 百分比靠两次 /proc/stat 快照的差值算，窗口越短越不准。
  // 前端 3 秒一轮没问题，但手工连点刷新 / 多标签页会把窗口压到几十毫秒，
  // 差值四舍五入后恒为 0%，界面看着像「CPU 一直是 0」。1.5 秒内直接复用上次结果。
  snapshot() {
    const at = Date.now();
    if (this._cache && at - this._cacheAt < 1500) return this._cache;
    const now = cpuSnapshot();
    const idleDelta = now.idle - this._last.idle;
    const totalDelta = now.total - this._last.total;
    this._last = now;
    const cpuPct = totalDelta > 0
      ? Math.round((1 - idleDelta / totalDelta) * 100)
      // 窗口太短的极端情况（同时到达的两个请求）：沿用上次的值，别显示 0
      : (this._cache ? this._cache.cpu_pct : 0);
    const mem = readMem();
    const disk = diskFree(this.dataDir);
    const up = uptime();
    const out = {
      // local=裸机/本机运行，docker=容器内运行；前端据此把卡片标题写成「本机」或「容器」
      scope: inDocker() ? 'docker' : 'local',
      cpu_pct: Math.min(100, Math.max(0, cpuPct)),
      mem_total_gb: mem.total, mem_used_gb: mem.used, mem_pct: mem.pct,
      disk_free_gb: disk.free, disk_total_gb: disk.total, disk_pct: disk.pct, disk_mount: disk.mount,
      uptime_text: up.text,
      uptime_scope: up.scope,
      platform: `${os.type()} ${os.release()}`,
      hostname: os.hostname(),
    };
    this._cache = out;
    this._cacheAt = at;
    return out;
  }
}

function inDocker() {
  try { return fs.existsSync('/.dockerenv'); } catch { return false; }
}

// 运行时长：容器里 os.uptime() 返回的是**宿主机**开机时长（共享内核），
// 跟卡片标题「容器」对不上 —— 刚重启的容器会显示「3天23小时」，容易被当成容器很稳。
// 容器场景改用 PID 1 的启动时刻换算；读不到再退回宿主机 up 时间。
function uptime() {
  if (inDocker()) {
    try {
      const stat = fs.readFileSync('/proc/1/stat', 'utf8');
      // comm 可能含空格/括号，从最后一个 ')' 之后切；starttime 是第 22 个字段 → 这里索引 19
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const startTicks = Number(fields[19]);
      const upSec = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
      if (Number.isFinite(startTicks) && Number.isFinite(upSec)) {
        // USER_HZ 在 Linux 上恒为 100（内核不为容器改变）
        const sec = Math.max(0, upSec - startTicks / 100);
        return { text: humanDur(sec * 1000), scope: 'container' };
      }
    } catch { /* 回退到宿主机 up 时间 */ }
    return { text: humanDur(os.uptime() * 1000), scope: 'host' };
  }
  return { text: humanDur(os.uptime() * 1000), scope: 'host' };
}

function cpuSnapshot() {
  const c = os.cpus();
  let idle = 0, total = 0;
  for (const x of c) {
    idle += x.times.idle;
    total += x.times.idle + x.times.user + x.times.nice + x.times.sys + x.times.irq;
  }
  return { idle, total };
}

// Linux 必须优先读 /proc/meminfo 的 MemAvailable：
// os.freemem() 只统计 MemFree（不含可回收的 page cache），容器里会恒显示 90%+ 占用，
// 让人误以为内存吃紧。macOS / Windows 没有 MemAvailable，退回 os.freemem() 即可。
function readMem() {
  const total = os.totalmem() / 1024 ** 3;
  let free = os.freemem() / 1024 ** 3;
  if (process.platform === 'linux') {
    try {
      const txt = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = /MemAvailable:\s+(\d+)\s*kB/.exec(txt);
      if (m) free = Number(m[1]) / 1024 ** 2;
    } catch { /* 读不到就用 os.freemem() */ }
  }
  const used = Math.max(0, total - free);
  return {
    total: +total.toFixed(1),
    used: +used.toFixed(1),
    pct: total > 0 ? Math.round((used / total) * 100) : 0,
  };
}

// 磁盘：旧实现只 statSync(process.cwd()) 然后恒返回 null —— 面板上这一项永远是空。
// 改用 fs.statfsSync（Node 18.15+，Linux/Windows 都支持），统计数据目录所在分区。
function diskFree(mount) {
  try {
    const st = fs.statfsSync(mount);
    const gb = 1024 ** 3;
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    if (!total || !Number.isFinite(total) || !Number.isFinite(free)) {
      return { free: null, total: null, pct: null, mount };
    }
    // 容器里真实路径是 /app/data（对使用者没意义），只留目录名；裸机保留完整路径便于排查
    return {
      free: +(free / gb).toFixed(1),
      total: +(total / gb).toFixed(1),
      pct: Math.min(100, Math.max(0, Math.round((1 - free / total) * 100))),
      mount: inDocker() ? path.basename(mount) : mount,
    };
  } catch {
    return { free: null, total: null, pct: null, mount: null };
  }
}

function humanDur(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分${s % 60}秒`;
}

module.exports = SysMon;
