// 小工具：原子写文件
// 旧实现各模块各自 writeFileSync 目标文件：写到一半断电/磁盘满 → config.json 变半截 JSON，
// 下次启动 JSON.parse 失败被 catch 成 `{}` → 面板凭据、已存账号密码**静默全部丢失**
// （表现为「设过的密码突然又要重新初始化」）。这里统一 tmp + fsync + rename。
'use strict';

const fs = require('fs');
const path = require('path');

function writeAtomic(fp, text, opts = {}) {
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(fp)}.${process.pid}.${Date.now()}.tmp`);
  const mode = opts.mode || 0o600;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, text);
    try { fs.fsyncSync(fd); } catch { /* 部分文件系统不支持 fsync，忽略 */ }
  } finally {
    fs.closeSync(fd);
  }
  // open 的 mode 只在「文件由本次创建」时起作用，而且**会被目录的 default ACL 覆盖**：
  // 实测飞牛 NAS 的 bind mount 目录（btrfs + default ACL）里，open(…,0o600) 出来的文件是 755，
  // config.json 里的企微 Secret、账号密文就成了同机其他用户可读。这里显式 chmod 兜底。
  try { fs.chmodSync(tmp, mode); } catch { /* 只读挂载等情况，保持可用优先 */ }
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

module.exports = { writeAtomic };
