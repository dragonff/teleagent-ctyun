// 平台域名强制 IPv4 解析。
//
// 起因（2026-12-10 全部账号保活失败）：容器内 Node 22 的 dns.lookup 默认 verbatim，
// 同时向 Docker 内置 DNS(127.0.0.11) 查 A 与 AAAA；该环境的 IPv6 上游不可达，
// getaddrinfo 直接返回 EAI_AGAIN，即使 A 记录可查也整体失败。
// 实测：dns.lookup(host) 10/10 失败，dns.lookup(host,{family:4}) 10/10 成功，
// getent ahostsv4 与直连公网 IP:443 均正常 —— 网络本身没问题，只是解析路径。
//
// 覆盖 teleai.com.cn 系（agent / www）与 weixin.qq.com 系（企业微信通知 qyapi，
// 以及可能的文件上传子域）：这两组域名的 AAAA 查询在该环境返回 SERVFAIL，
// Node 默认双栈解析会整体 EAI_AGAIN。TMDB 等域名 AAAA 正常，保持默认行为。
// 必须在任何网络模块加载前安装：Node 的 fetch(undici) 也走 dns.lookup，
// 晚装会导致已缓存的引用没被替换。
'use strict';

const dns = require('dns');

const PLATFORM_HOST = /(^|\.)(teleai\.com\.cn|weixin\.qq\.com)$/i;

function installIPv4ForPlatform() {
  const orig = dns.lookup;
  if (!orig || orig.__taIPv4Patched) return false;

  function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = Object.assign({}, options || {});
    if (typeof hostname === 'string' && PLATFORM_HOST.test(hostname)) {
      opts.family = 4;
    }
    return orig.call(dns, hostname, opts, callback);
  }
  lookup.__taIPv4Patched = true;
  dns.lookup = lookup;
  return true;
}

module.exports = { installIPv4ForPlatform, PLATFORM_HOST };
