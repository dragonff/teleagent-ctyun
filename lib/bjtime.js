// 统一的北京时间（UTC+8）文本：不依赖容器 TZ，也不依赖 Node 的 ICU 本地化数据。
//
// 之前日志和通知里用 new Date().toLocaleString('zh-CN')，在 TZ=UTC 的 CI/容器里
// 会得到比北京时间早 8 小时的文本，和按 UTC+8 计算的领取日期/时刻对不上。
'use strict';

function bjText(at = Date.now()) {
  const t = new Date(new Date(at).getTime() + 8 * 3600000);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}/${p(t.getUTCMonth() + 1)}/${p(t.getUTCDate())} `
    + `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
}

module.exports = { bjText };
