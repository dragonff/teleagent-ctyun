// 面板背景壁纸：与 MoviePilot 同款 TMDB 源（trending movie 的 backdrop）。
// 纯无依赖实现：服务端拉一次列表并缓存，前端拿 URL 后自行直连 image.tmdb.org 轮换。
// 拉不到（无网络 / TMDB 抖动 / 无 key）时返回空数组，前端回退到纯渐变背景，绝不影响面板主功能。
'use strict';

const TMDB_API = 'https://api.themoviedb.org/3/trending/movie/week';
const IMG_ROOT = 'https://image.tmdb.org/t/p/';
const TTL_MS = 30 * 60 * 1000;   // 列表缓存 30 分钟：trending 名单无需频繁拉
const FETCH_TIMEOUT_MS = 8000;
// TMDB key 属于个人凭据，不随代码分发：请自行到
// https://www.themoviedb.org/settings/api 申请，用 TA_TMDB_KEY 注入。
// 未设置时壁纸直接降级为渐变背景，不影响面板任何功能。
const DEFAULT_KEY = '';

// 尺寸白名单。original 的 backdrop 单张 1~2.5MB，而面板背景上盖着暗色遮罩 + 磨砂，
// 根本用不到那个分辨率：w1280 单张约 200KB（实测 10 张 12.4MB → 1.9MB），手机取 w780 更省。
const SIZES = ['w300', 'w780', 'w1280', 'original'];
const DEFAULT_SIZE = 'w1280';

// 一天一张一小时 = 24 张循环一圈。TMDB trending 每页固定 20 条，所以要翻两页凑够，
// 第二页拉失败就只用第一页的 20 张，不影响轮换。
const TARGET_COUNT = 24;
const PAGE_SIZE = 20;
const MAX_PAGES = Math.ceil(TARGET_COUNT / PAGE_SIZE);

function pickSize(s) {
  return SIZES.includes(s) ? s : DEFAULT_SIZE;
}

class Wallpaper {
  constructor(opts = {}) {
    this.log = opts.log || { info() {}, warn() {}, error() {} };
    // key 优先来自环境变量/构造参数，最后回退到内置默认（与 MP 同款）
    this.apiKey = process.env.TA_TMDB_KEY || opts.apiKey || DEFAULT_KEY;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.now = opts.now || (() => Date.now());
    this.imageRoot = opts.imageRoot || IMG_ROOT;
    // 缓存的是 backdrop 路径（/xxx.jpg），尺寸在返回时才拼，
    // 这样前后端切尺寸不用重新打 TMDB。
    this._cache = { at: 0, paths: [] };
    this._inflight = null;
  }

  // 返回背景图 URL 数组；任何异常都降级为空数组，不抛出
  async urls(size) {
    const s = pickSize(size);
    if (!this.apiKey) return [];
    if (!this._cache.paths.length || this.now() - this._cache.at >= TTL_MS) {
      await this._refresh();
    }
    return this._cache.paths.map((p) => this.imageRoot + s + p);
  }

  _refresh() {
    if (this._inflight) return this._inflight;
    this._inflight = this._fetch().then((paths) => {
      if (paths.length) this._cache = { at: this.now(), paths };
      return paths;
    }).catch((e) => {
      this.log.warn('Wallpaper', `拉取 TMDB 壁纸失败：${e.message}（面板回退到渐变背景）`);
      // 有旧缓存就继续用，别因为一次抖动把背景清空
      return this._cache.paths;
    }).finally(() => { this._inflight = null; });
    return this._inflight;
  }

  async _fetch() {
    const paths = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES && paths.length < TARGET_COUNT; page++) {
      let list;
      try {
        list = await this._fetchPage(page);
      } catch (e) {
        // 第一页失败才算整体失败；后面几页失败就少几张，不拖累整组
        if (page === 1) throw e;
        this.log.warn('Wallpaper', `第 ${page} 页壁纸拉取失败：${e.message}（用已拿到的 ${paths.length} 张继续）`);
        break;
      }
      for (const m of list) {
        const p = m && m.backdrop_path;
        if (typeof p === 'string' && p.startsWith('/') && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
          if (paths.length >= TARGET_COUNT) break;
        }
      }
    }
    if (!paths.length) throw new Error('TMDB 未返回可用 backdrop');
    return paths;
  }

  async _fetchPage(page) {
    const url = `${TMDB_API}?api_key=${encodeURIComponent(this.apiKey)}&page=${page}`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    return Array.isArray(j.results) ? j.results : [];
  }
}

Wallpaper.SIZES = SIZES;
Wallpaper.DEFAULT_SIZE = DEFAULT_SIZE;
module.exports = Wallpaper;
