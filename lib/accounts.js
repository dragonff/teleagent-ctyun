// 账号注册表：全局配置（面板凭据 / 通知 / 账号清单）与账号数据目录管理。
//
// 目录布局（v2，多账号）：
//   data/config.json                  ← 本文件管理：{ version, panel, notify, accounts[] }
//   data/.secret                      ← 密码加密密钥（全局一份，见 lib/login.js）
//   data/accounts/<id>/config.json    ← 单个云电脑账号的 auth/keepalive/points/power
//   data/accounts/<id>/jwt.txt        ← 该账号的平台会话凭据
//   data/accounts/<id>/state.json     ← 该账号的领取记录
//
// 为什么账号配置要拆成独立文件：各模块（Auth/Scheduler）都从 `config._file`
// 推导落盘路径。一个账号一份文件，模块内部逻辑完全不用改，天然隔离。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeAtomic } = require('./store');
const { normalizeNotify } = require('./settings');

const ID_RE = /^[a-z0-9]{6,16}$/;
const MAX_ACCOUNTS = 20;      // 再多平台风控与内存都不划算
const MAX_NAME_LEN = 24;
const GLOBAL_VERSION = 2;

function cleanName(raw, fallback) {
  const s = String(raw == null ? '' : raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_NAME_LEN);
  return s || fallback;
}

class Accounts {
  constructor({ dataDir, log }) {
    this.dataDir = dataDir;
    this.dir = path.join(dataDir, 'accounts');
    this.file = path.join(dataDir, 'config.json');
    this.log = log;
    this.global = this._load();
  }

  _load() {
    fs.mkdirSync(this.dir, { recursive: true });
    let cur = {};
    if (fs.existsSync(this.file)) {
      try {
        cur = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (e) {
        // 配置损坏（断电/磁盘满写坏）时绝不能让下面的 save() 直接覆盖掉唯一一份：
        // 里面可能还有面板凭据与账号清单，覆盖后只能全部重配。先原样留一份备份。
        const bak = `${this.file}.corrupt-${Date.now()}`;
        try {
          fs.copyFileSync(this.file, bak);
          this.log.error('Accounts', `config.json 解析失败（${e.message}），已备份到 ${bak}，本次按空配置启动`);
        } catch (ee) {
          this.log.error('Accounts', `config.json 解析失败且备份失败（${ee.message}），本次按空配置启动`);
        }
      }
    }

    // 旧版（v1）单账号配置：平台账号部分不再使用（用户选择清空重配），
    // 但面板密码与通知配置属于「面板级」，保留下来，免得升级后要重新设一遍。
    const legacy = !!(cur && cur.auth && !Array.isArray(cur.accounts));
    const rawList = Array.isArray(cur && cur.accounts) ? cur.accounts : [];
    const seen = new Set();
    const accounts = [];
    for (const a of rawList) {
      const id = String((a && a.id) || '').toLowerCase();
      if (!ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      accounts.push({
        id,
        name: cleanName(a.name, `账号 ${accounts.length + 1}`),
        enabled: a.enabled !== false,
        created: String(a.created || new Date().toISOString()).slice(0, 32),
      });
    }

    const g = {
      version: GLOBAL_VERSION,
      panel: (cur && cur.panel) || {},
      notify: normalizeNotify(cur && cur.notify),
      // 平台基址放全局：所有账号共用一个平台，改一处即可
      api_base: String((cur && cur.api_base) || '').trim() || 'https://agent.teleai.com.cn/superCowork/sapi',
      accounts,
    };
    // 账号目录可能被手工删过：这里只补目录，不补数据（补了也是空壳）
    for (const a of accounts) fs.mkdirSync(this.dirOf(a.id), { recursive: true });

    this.global = g;
    this.save();
    if (legacy) {
      this.log.warn('Accounts', '检测到旧版单账号配置：平台账号需在新界面重新登录（面板密码与通知配置已保留）');
    }
    return g;
  }

  save() {
    const out = { ...this.global };
    writeAtomic(this.file, JSON.stringify(out, null, 2));
    return true;
  }

  // 改清单并落盘：写盘失败时整份回滚内存，避免「界面显示已改、重启后又变回去」。
  // accounts.save() 写失败会抛异常（不返回 false），必须 try/catch。
  mutate(fn) {
    const snap = JSON.parse(JSON.stringify(this.global));
    // 关键：必须**原地**回滚，不能 this.global = 新对象。
    // server.js 持有 this.global.accounts 的引用（rt/meta 查找、status 组装），
    // 换对象引用会让这些既有引用永远停在失败后的脏状态。
    const target = this.global;
    try {
      const r = fn();
      this.save();
      return r;
    } catch (e) {
      for (const k of Object.keys(target)) delete target[k];
      Object.assign(target, snap);
      throw e;
    }
  }

  list() { return this.global.accounts.map((a) => ({ ...a })); }

  count() { return this.global.accounts.length; }

  has(id) { return this.global.accounts.some((a) => a.id === id); }

  meta(id) {
    const a = this.global.accounts.find((x) => x.id === id);
    return a ? { ...a } : null;
  }

  dirOf(id) { return path.join(this.dir, id); }

  _newId() {
    for (let i = 0; i < 20; i++) {
      const id = crypto.randomBytes(4).toString('hex');
      if (!this.has(id) && !fs.existsSync(this.dirOf(id))) return id;
    }
    throw new Error('生成账号 ID 失败，请重试');
  }

  create(rawName) {
    if (this.count() >= MAX_ACCOUNTS) {
      throw Object.assign(new Error(`最多 ${MAX_ACCOUNTS} 个账号（再多平台风控与机器负载都不划算）`), { status: 400 });
    }
    const id = this._newId();
    const name = cleanName(rawName, `账号 ${this.count() + 1}`);
    fs.mkdirSync(this.dirOf(id), { recursive: true, mode: 0o700 });
    const meta = { id, name, enabled: true, created: new Date().toISOString() };
    try {
      this.mutate(() => { this.global.accounts.push(meta); });
    } catch (e) {
      // 清单写入失败：刚建的空目录要清掉，否则留下一个「幽灵账号」目录
      try { fs.rmSync(this.dirOf(id), { recursive: true, force: true }); } catch {}
      throw e;
    }
    this.log.info('Accounts', `已添加账号「${name}」（${id}）`);
    return { ...meta };
  }

  rename(id, rawName) {
    const a = this.global.accounts.find((x) => x.id === id);
    if (!a) throw Object.assign(new Error('账号不存在'), { status: 404 });
    const name = cleanName(rawName, a.name);
    if (name === a.name) return { ...a };
    this.log.info('Accounts', `账号改名：「${a.name}」→「${name}」`);
    return { ...this.mutate(() => { a.name = name; return a; }) };
  }

  setEnabled(id, enabled) {
    const a = this.global.accounts.find((x) => x.id === id);
    if (!a) throw Object.assign(new Error('账号不存在'), { status: 404 });
    const r = { ...this.mutate(() => { a.enabled = !!enabled; return a; }) };
    this.log.info('Accounts', `账号「${r.name}」已${r.enabled ? '启用' : '停用'}`);
    return r;
  }

  // 删除：先摘出清单，再把目录改名（避免正在写的文件句柄卡住），最后删干净。
  // 目录里有 jwt.txt 与加密后的密码，不能留在磁盘上。
  // 账号排序：清单里 accounts[] 的顺序就是顶部芯片、管理列表的展示顺序。
  // 只重排元数据，不动账号目录 / jwt / 运行时（运行时按 id 索引，与顺序无关）。
  // ids 必须是「全部账号的一个排列」：少一个、多一个、重复、未知 id 都拒绝，
  // 否则前端局部刷新后会出现账号凭空消失或顺序错乱。
  reorder(ids) {
    if (!Array.isArray(ids)) {
      throw Object.assign(new Error('排序参数必须是账号 id 数组'), { status: 400 });
    }
    const cur = this.global.accounts;
    if (ids.length !== cur.length) {
      throw Object.assign(new Error(`排序需要全部 ${cur.length} 个账号（收到 ${ids.length} 个）`), { status: 400 });
    }
    const known = new Set(cur.map((a) => a.id));
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== 'string' || !known.has(id) || seen.has(id)) {
        throw Object.assign(new Error('排序列表含未知或重复的账号'), { status: 400 });
      }
      seen.add(id);
    }
    const byId = new Map(cur.map((a) => [a.id, a]));
    const next = ids.map((id) => byId.get(id));
    // 原地改内容、不换数组引用：既有持有 accounts[] 的代码不会指向旧的空数组。
    // 写盘失败由 mutate 统一回滚（回滚会重建数组，但内容是写盘前的快照）。
    this.mutate(() => {
      cur.length = 0;
      for (const a of next) cur.push(a);
    });
    return this.list();
  }

  remove(id) {
    const idx = this.global.accounts.findIndex((x) => x.id === id);
    if (idx < 0) throw Object.assign(new Error('账号不存在'), { status: 404 });
    const meta = this.global.accounts[idx];
    try {
      this.mutate(() => { this.global.accounts.splice(idx, 1); });
    } catch (e) {
      // 清单没写成功就绝不能删目录，否则账号「磁盘有记录、数据全没了」
      throw Object.assign(e, { message: `账号未删除：清单写入失败（${e.message}）` });
    }
    const dir = this.dirOf(id);
    const trash = path.join(this.dir, `.deleted-${id}-${Date.now()}`);
    let removed = false;
    let cleanupError = '';
    try {
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, trash);
        fs.rmSync(trash, { recursive: true, force: true });
      }
      removed = true;
    } catch (e) {
      cleanupError = e.message;
      this.log.error('Accounts', `删除账号「${meta.name}」的目录失败：${e.message}（清单已移除，可手工删 ${dir}）`);
    }
    if (removed) this.log.info('Accounts', `已删除账号「${meta.name}」（${id}）及其本地数据`);
    // 目录里还有 jwt.txt 与密码密文：删不掉必须让调用方显式告知用户，
    // 旧实现仍然返回 ok，面板只会显示「已删除」，用户以为凭据已经清掉。
    return {
      ...meta,
      warning: removed ? undefined
        : `账号已从清单移除，但数据目录未能删除（${cleanupError || '未知错误'}）；目录中仍有登录凭据，请手工删除 ${dir}`,
    };
  }
}

Accounts.ID_RE = ID_RE;
Accounts.MAX_ACCOUNTS = MAX_ACCOUNTS;
Accounts.GLOBAL_VERSION = GLOBAL_VERSION;
Accounts.cleanName = cleanName;

module.exports = Accounts;
