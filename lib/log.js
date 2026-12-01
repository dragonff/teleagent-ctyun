// 日志模块：内存环形 + 落盘 JSONL（按天滚动，自动清理 14 天前旧文件）
'use strict';

const fs = require('fs');
const path = require('path');
const RETAIN_DAYS = 14;

// 与通知/调度统一为北京时间（UTC+8）。旧写法跟进程 TZ 走，
// TZ=UTC 时日志比通知早 8 小时，日志文件还会按错误日期切分。
const { bjText } = require('./bjtime');
function stamp(d = new Date()) { return bjText(d).replace(/\//g, '-'); }

function todayStamp() { return stamp().slice(0, 10); }

class Log {
  constructor(dataDir) {
    this.dir = dataDir;
    this.logDir = path.join(dataDir, 'logs');
    fs.mkdirSync(this.logDir, { recursive: true });
    this.file = this.filePathFor(todayStamp());
    this.ring = [];
    // id 必须跨进程重启保持单调：前端增量游标是 "时间戳|id" 复合键，
    // 进程重启后若从 1 重新计数，同一秒内的新条目 id 会小于游标里的旧 id，
    // 比较恒为假 ⇒ 那一秒的日志在已打开的页面上永远不会出现。
    this.seq = this._resumeSeq();
    this.cleanupOldFiles();
    // 每小时检查：跨天滚动文件 + 清理旧文件（进程长期运行场景）
    this.timer = setInterval(() => {
      const today = todayStamp();
      if (this.file !== this.filePathFor(today)) {
        this.file = this.filePathFor(today);
      }
      this.cleanupOldFiles();
    }, 3600 * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  filePathFor(day) { return path.join(this.logDir, `dashboard-${day}.jsonl`); }

  // 从当日/昨日日志文件里取出现过的最大 id，作为本次进程的起始序号。
  // 两个注意点：
  //   1) 取「最大值」而不是「最后一条」——文件在多次重启后 id 并不单调
  //      （旧版本每次重启都从 1 开始，历史文件里存在 1800 → 3 这种回退）；
  //   2) 跨天重启时当日文件可能只有寥寥几条，所以要连同昨日一起看，
  //      否则 00:01 重启会拿到一个比前天还小的起始值。
  // 只解析行首 id（_push 写入的对象第一个键就是 id），不 JSON.parse 整份文件。
  _resumeSeq() {
    const MAX_SCAN = 32 * 1024 * 1024; // 单日日志异常膨胀时只扫尾部，避免启动时把内存吃满
    const days = [todayStamp(), stamp(new Date(Date.now() - 86400 * 1000)).slice(0, 10)];
    let max = 0;
    for (const day of days) {
      let txt = '';
      try {
        const p = this.filePathFor(day);
        const size = fs.statSync(p).size;
        if (size > MAX_SCAN) {
          const fd = fs.openSync(p, 'r');
          try {
            const buf = Buffer.alloc(MAX_SCAN);
            fs.readSync(fd, buf, 0, MAX_SCAN, size - MAX_SCAN);
            txt = buf.toString('utf8');
            // 尾部截断可能落在半行上：丢掉第一行残片，否则会读到一个被截断的 id
            const nl = txt.indexOf('\n');
            if (nl >= 0) txt = txt.slice(nl + 1);
          } finally { fs.closeSync(fd); }
        } else {
          txt = fs.readFileSync(p, 'utf8');
        }
      } catch { continue; }
      const re = /^\{"id":(\d+)/gm;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const n = Number(m[1]);
        if (n > max) max = n;
      }
    }
    return max;
  }

  // 删除 RETAIN_DAYS 天前的日志文件（按文件名日期判断，非 mtime —— 防系统时间漂移误删）
  cleanupOldFiles() {
    try {
      const cutoff = Date.now() - RETAIN_DAYS * 86400 * 1000;
      const files = fs.readdirSync(this.logDir).filter((f) => /^dashboard-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
      for (const f of files) {
        const m = f.match(/(\d{4})-(\d{2})-(\d{2})/);
        if (!m) continue;
        const fileDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
        if (fileDate < cutoff) {
          try { fs.unlinkSync(path.join(this.logDir, f)); } catch {}
        }
      }
    } catch {}
  }

  _push(source, message, level, account, accountName) {
    const e = {
      id: ++this.seq,
      timestamp: stamp(),
      source, message, level,
    };
    // 多账号后单条环形缓冲仍共用一份，但要能区分归属（面板按账号筛）。
    // account 存账号 id（稳定），account_name 只用于显示：账号改名后旧条目
    // 仍能按 id 归到同一个账号，不会因为「按名字过滤」把历史日志丢掉。
    if (account) e.account = account;
    if (accountName) e.account_name = accountName;
    this.ring.push(e);
    if (this.ring.length > 500) this.ring.splice(0, this.ring.length - 500);
    // 跨天即时兜底（小时定时器之外的保险）
    const today = todayStamp();
    const expected = this.filePathFor(today);
    if (this.file !== expected) {
      this.file = expected;
      this.cleanupOldFiles();
    }
    try {
      fs.appendFileSync(this.file, JSON.stringify(e) + '\n');
    } catch {}
    return e;
  }

  info(source, message, account) { return this._push(source, message, 'info', account); }
  warn(source, message, account) { return this._push(source, message, 'warning', account); }
  error(source, message, account) { return this._push(source, message, 'error', account); }
  debug(source, message, account) { return this._push(source, message, 'debug', account); }

  // 绑定账号标签的日志代理：各模块内部照旧 log.info('Auth', …)，
  // 落盘时自动带上 account（id）与 account_name（显示名），前端可按账号过滤，
  // 不需要每个模块改签名。
  scoped(account, accountName) {
    const self = this;
    const name = accountName || null;
    const mk = (level) => (source, message) => self._push(source, message, level, account, name);
    return {
      account,
      account_name: name,
      info: mk('info'),
      warn: mk('warning'),
      error: mk('error'),
      debug: mk('debug'),
      scoped: (acct, acctName) => self.scoped(acct, acctName),
    };
  }

  // account 为空时返回全部；否则只看该账号（含未标记的全局条目，便于看清上下文）。
  // filter 支持 { id, name }；传字符串按旧版「账号名」处理。
  tail(n = 200, filter) {
    let id = null;
    let name = null;
    if (typeof filter === 'string') name = filter;
    else if (filter && typeof filter === 'object') { id = filter.id || null; name = filter.name || null; }
    const src = (id || name)
      ? this.ring.filter((e) => !e.account
        || (id && e.account === id)
        // 兼容升级前按名字写入的旧条目（account 字段存的是名字，没有 account_name）。
        // 新条目一律带 account_name，因此不能再按名字匹配：否则两个同名账号、
        // 或「账号名恰好等于另一个账号 id」时会互相看到对方的日志。
        || (name && !e.account_name && e.account === name))
      : this.ring;
    return src.slice(-n).reverse();
  }
}

// 增量游标：只保留游标之后的新条目。
// 游标形如 "YYYY-MM-DD HH:mm:ss|<id>"。只用时间戳做严格大于判断会漏掉
// 「同一秒内的后续条目」（实测单秒最多 55 条），必须带 id 做二级比较。
// 兼容旧版只传时间戳的客户端。
function afterCursor(entries, since) {
  const raw = String(since == null ? '' : since).trim();
  if (!raw) return entries;
  const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d+)$/.exec(raw);
  if (!m) return entries.filter((e) => e.timestamp > raw);
  const ts = m[1], id = Number(m[2]);
  return entries.filter((e) => e.timestamp > ts || (e.timestamp === ts && e.id > id));
}

Log.afterCursor = afterCursor;
module.exports = Log;
