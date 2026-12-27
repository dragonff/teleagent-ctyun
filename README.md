# teleagent-ctyun（TeleAgent 云电脑控制台 · 修复版）

TeleAgent 云电脑的 **实例保活 + 一键打开 AI 页面 + 每日积分 + 电源管理 + 状态监控** 控制台。单进程 Node.js，零运行期依赖，Docker 部署到 NAS / VPS 即可。

> 基于 [ihpdc/teleagent-baohuo](https://github.com/ihpdc/teleagent-baohuo) v2.1.8 整理。当前版本 `2.2.81`；逐条修复历史见 [CHANGELOG.md](CHANGELOG.md)（146 条）。

## 功能

- **多账号**：上限 20，各自独立保活 / 领取 / 电源计划，凭据隔离、领取时刻自动错峰。
- **实例保活**：默认 30 分钟换票并发送 `refresh`/`heartbeat`；无实例自动创建，关机/排队自动拉起，重启或重置后主动复查。
- **一键打开**：「打开云电脑」生成官方临时入口；「打开 AI 页面」走 `/go/<账号>/teleagent` 同域免登录代理，点开即登录当前账号、多账号不串号、浏览器原生渲染（原内嵌截图流入口保留在 设置 → AI 页面）。
- **每日积分**：自动领取福利社 100 积分（可补领、时间随机错峰），统计余额 / 今日获得与消耗 / 各批到期日，到期前提醒。
- **电源管理**：重启、重置（二次确认 + 输入 `RESET`）、取消排队、定时重启。
- **登录与续期**：页面内手机号 + 密码登录（自动过滑块），JWT 落盘，到期或 401 自动重登。
- **运维可视化**：CPU / 内存 / 磁盘、带账号归属的日志、双主题（暗紫 / 绿白）、多渠道通知；「概览」看运行状态，「设置」管凭据与配置。
- **零配置启动**：compose 不含密码，首次打开 `/setup` 自设管理员密码。

## 快速开始（Docker）

```yaml
services:
  teleagent-ctyun:
    image: ghcr.io/dragonff/teleagent-ctyun   # 不写标签 = 最新正式版
    container_name: teleagent-ctyun
    restart: unless-stopped
    ports:
      - "8590:8590"
    environment:
      - TZ=Asia/Shanghai
      - PORT=8590
      - TA_HOST=0.0.0.0
      # - TA_SETUP_TOKEN=随机串   # 仅「经反代访问且尚未初始化」时需要
    volumes:
      - ./data:/app/data
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
```

```bash
docker compose up -d      # docker compose ps 期望 Up (healthy)
```

打开 `http://<机器IP>:8590` → `/setup` 设管理员账号密码（≥8 位）→ 「设置 → 🔑 账号登录」填 TeleAgent 手机号与密码。

> **初始化请走内网直连**。反代/隧道会把来源统一成 `127.0.0.1`，未初始化阶段的初始化请求一律 403；此时先设 `TA_SETUP_TOKEN=<随机串>` 重启容器，再在页面填入同一串。已初始化的面板不受影响。

| 命令 | 作用 |
|---|---|
| `docker compose logs -f --tail=50` | 看日志 |
| `docker compose pull && docker compose up -d` | 升级镜像 |
| `TA_PANEL_RESET=1 docker compose up -d` | 忘记面板密码：回到未初始化，重新 `/setup`（完成后删掉该变量） |

> 别删 `./data`：面板凭据、JWT、加密后的账号密码都在里面。仓库自带的 [`docker-compose.yml`](docker-compose.yml) 已参数化，`cp .env.example .env` 后按需改 `TA_PORT` / `TA_TAG`。

## 多账号与数据

顶部「+ 添加账号」起名 → 切到该账号 → 「设置 → 🔑 账号登录」。防风控：领取时刻每天随机、全局串行 ≥60 秒、登录队列间隔 20 秒、保活间隔 ±10% 抖动。

```
data/
  config.json                 面板凭据、通知、api_base、账号清单（不含平台账号密码）
  .secret                     密码加密密钥（全局一份）
  accounts/<id>/{config,jwt.txt,state.json}   单账号配置 / 平台会话 / 领取记录
  logs/                       活动日志（每条带账号 id 与显示名）
```

> **从 v2.1.x 升级**：旧 `data/config.json` 的平台账号配置不再使用，需重新添加并登录；面板密码与通知配置保留。

## 镜像

`ghcr.io/dragonff/teleagent-ctyun`，`linux/amd64` + `linux/arm64`，由 `.github/workflows/docker.yml` 构建（已关闭 provenance attestation，兼容旧版 Watchtower）。

| 标签 | 更新时机 |
|---|---|
| 无标签 / `latest` | 只在打 `v*` tag 时更新 |
| `2.2.81` / `2.2` | 固定版本 / 同 `2.2.x` 正式版时更新 |
| `beta` | 每次 push `main` 重建（Watchtower 推荐监控） |
| `sha-xxxxxxx` | 每次提交快照 |

## 其他运行方式

```bash
git clone https://github.com/dragonff/teleagent-ctyun.git && cd teleagent-ctyun
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build   # teleagent-ctyun:local

npm ci && node server.js        # 本机直跑 http://127.0.0.1:8590，首次访问跳 /setup
```

需要 Node.js **22.22.2+ 或 24.15+**（基础镜像 `node:22-alpine`）。本机直跑默认只监听 `127.0.0.1`，局域网访问需设 `TA_HOST=0.0.0.0`。源码构建默认走 DaoCloud，直连 Docker Hub 正常时可设 `NODE_IMAGE=node:22-alpine`。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `TA_SETUP_TOKEN` | 经反代/隧道访问且尚未初始化时的额外口令 | 空 |
| `TA_PANEL_RESET` | 设 `1` 启动一次：忽略已存凭据回到 `/setup` 重设 | 未设 |
| `TA_IMAGE` / `TA_TAG` | compose 镜像地址与标签（`TA_TAG` 空 = `latest`） | `ghcr.io/dragonff/…` / 空 |
| `TA_BIND` / `TA_PORT` | 宿主机绑定地址与对外端口（容器内固定 8590） | `0.0.0.0` / `8590` |
| `TA_PANEL_USER` / `TA_PANEL_PASSWORD` | 可选预置面板凭据；不设走 `/setup` | `admin` / 空 |
| `TA_HOST` / `PORT` | 应用监听地址与端口（一般不用碰） | `127.0.0.1` / `8590` |
| `TA_DATA_DIR` | 数据目录 | `./data` |
| `TA_OFFLINE` / `TA_DIAG` | `1` = 不访问平台接口 / `1` = 开放福利社 API 探测 | 空 |
| `TA_TMDB_KEY` / `TA_PANEL_HINT` / `TA_CLAIM_JITTER_MIN` | 壁纸 TMDB key / 登录页显示用户名提示 / `fixed` 模式固定偏移上限（分钟） | 空 / 不显示 / `10` |

## 运行时配置

配置分两层：**面板级** `data/config.json`（`panel`、`notify.*`、`api_base`、账号清单）与**账号级** `data/accounts/<id>/config.json`（下表除 `notify.*` 外，每账号一份；面板改的是当前选中账号）。

| 键 | 说明 | 默认 |
|---|---|---|
| `keepalive.enabled` | 保活开关 | `true` |
| `keepalive.refreshSec` | 换票间隔（秒，60~3600；面板按分钟 1~60 输入）。一轮 4 请求，1800 ≈ 190 次/天，缩短无额外收益且放大风控面 | `1800` |
| `points.claim_time` | 每日领取基准时间 `HH:MM`（非法值保存即报错） | `08:05` |
| `points.claim_jitter_mode` / `claim_random_min` | `daily` 每天随机 / `fixed` 按账号 id 固定偏移；随机范围 0~180 分钟，`0` = 精确时刻 | `daily` / `30` |
| `points.catchup_on_start` / `poll_minutes` / `stats_minutes` | 启动补领 / 积分轮询（2~120 分）/ 统计刷新（1~120 分，独立定时器） | `true` / `10` / `10` |
| `points.expire_warn_days` / `expire_notify` | 到期预警窗口（0~90 天，`0` 关闭）/ 到期推送（同批只推一次） | `7` / `true` |
| `power.restart_plan` | 定时重启（`daily`/`weekly` + 时间 + 星期） | 关闭 |
| `notify.enabled` / `mode` / `cooldownMin` | 通知总开关 / 渠道（见下表）/ 同事件最短间隔（1~1440 分，过期提醒 20 小时） | `false` / `webhook` / `30` |
| `notify.events` | 三个积分事件开关（`expire` / `claim` / `claimFail`），只控制推送 | 全开 |

> `keepalive.mode` 已删除，旧配置下次保存时自动清掉。各渠道密钥字段在面板「设置 → 通知」填写，保存后永不回显（留空 = 沿用），Secret 存 `data/config.json`（0600）。

## 通知渠道（单选）

| 方式 | 需要填写 | 说明 |
|---|---|---|
| 企业微信应用（推荐） | CorpID、应用 Secret、AgentId、接收人（`@all` 或 `a\|b`） | 可发指定成员，不用建群 |
| 企业微信群机器人 | webhook 地址 | 配置最少，只能发一个群 |
| Bark（iOS） | 设备 Key；服务器可空（默认 `https://api.day.app`） | 支持自建 |
| Server酱 / PushPlus | SendKey（`SCT` 开头）/ Token | 微信推送 |
| ntfy / Gotify | ntfy 服务器（默认 `https://ntfy.sh`）/ Topic / 可选 Token；Gotify 服务器与 App Token 必填 | 开源自建推送 |
| 钉钉 / 飞书群机器人 | Webhook（`oapi.dingtalk.com` / `open.feishu.cn`）、可选加签 Secret | 支持签名校验 |
| Telegram Bot | Bot Token、Chat ID（数字或 `@频道`） | 需能访问 `api.telegram.org` |

除企微外仅接受官方域名或显式填写的 http(s) 自建地址；同一时间只启用一种。企微 CorpID 在「我的企业 → 企业信息」，AgentId / Secret 在「应用管理 → 自建应用」，出口 IP 需加入「企业可信 IP」；常见 errcode：`40013/40001` Secret 不对、`60020` 出口 IP 未加白、`81013` 接收人不在可见范围。token 缓存 7200 秒，正文按 UTF-8 截断 2048 字节。

## 安全

- 未初始化时除 `/setup` 外页面全 302、接口全 401；初始化只接受内网来源，经反代必须带 `TA_SETUP_TOKEN`，成功后 `/setup` 永久关闭。
- 面板密码以 **scrypt（随机盐）** 存储，旧 sha256 记录改一次密码即升级；登录失败 10 分钟 8 次锁定（表单与 Basic 共用）；请求体上限 64KB，写请求校验 `Origin` 同站；响应带 `X-Frame-Options: DENY` / `nosniff` / `no-store`。
- 面板不可 iframe 嵌入（HA 网页卡片也不行）——面板能重启/重置云电脑，iframe 等于点击劫持。确需嵌入请自行去掉 `server.js` 对应行。
- 容器带 `no-new-privileges`；非 root 运行：`mkdir -p data && sudo chown -R 1000:1000 data`，再在 compose 打开 `user: "1000:1000"`。
- `data/` 含 `jwt.txt`、加密后的账号密码与 `.secret`，备份时带走、不要外发；企微 Secret 必须可逆故明文存盘（0600，仅本机）。

## 排错

| 现象 | 处理 |
|---|---|
| 首页总跳 `/setup` | 未初始化，或 `./data` 没挂到 `/app/data` |
| 初始化报「只允许本机或内网」 | 走反代并设 `TA_SETUP_TOKEN`，或临时仅绑 `127.0.0.1` 本机初始化 |
| 面板数据不动、按钮没反应 | 会话过期或别处改了密码，重新登录 |
| `port is already allocated` | 改 `.env` 的 `TA_PORT`（容器内仍 8590） |
| 拉了镜像还是旧代码 | 固定标签不会变：改版本号或去标签用 `latest` 再 `pull` |
| ARM 报 `exec format error` | 多半是旧 `2.1.8` 单架构镜像 |
| 定时任务时间不对 | `TZ` 必须 `Asia/Shanghai`，不要写 `UTC+8` |
| 通知收不到 / 报 60020 | 部署机出口 IP 加入「企业可信 IP」 |
| 提示「保存的密码无法解密」 | `data/.secret` 变过，重新登录一次 |
| 面板密码忘了 | `TA_PANEL_RESET=1` 启动一次 → `/setup` 重设 → 删变量 |
| 保存配置报「时间格式不正确」 | 领取/重启时间必须 `HH:MM`（00:00–23:59） |

## 版本与测试

当前 **v2.2.81**：修复免登录代理 POST 请求体转发（`IncomingMessage` 无 `arrayBuffer()` 导致 502）；v2.2.80 起 AI 页面走按账号免登录同域代理直开并补齐 WebSocket 升级。完整 147 条修复明细见 [CHANGELOG.md](CHANGELOG.md)。

```bash
npm test        # node --test，369 项（368 过，1 项为既有 workflows.test.js 基线失败）；CI 在 Node 22 / 24 跑测试 + 端到端冒烟
```

主要目录：`server.js`（HTTP 路由与状态聚合）、`lib/runtime.js`（账号运行时装配）、`lib/tawebproxy.js`（AI 页面同域免登录代理）、`lib/keepalive.js` / `lib/scheduler.js` / `lib/power.js` / `lib/login.js` / `lib/panelauth.js` / `lib/notify.js` / `lib/settings.js` / `lib/accounts.js` / `lib/store.js`、`public/`（前端页面）、`test/`（node:test 回归）、`.github/workflows/`（ci.yml / docker.yml）。
