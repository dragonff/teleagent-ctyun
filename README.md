# teleagent-ctyun（TeleAgent 云电脑控制台 · 修复版）

TeleAgent 云电脑的 **实例保活 + 一键打开 + 每日积分 + 电源管理 + 机器状态** 控制台。单进程 Node.js，零运行期依赖，可 Docker 部署到 NAS / VPS / 任意常开机器。

> 基于 [ihpdc/teleagent-baohuo](https://github.com/ihpdc/teleagent-baohuo) v2.1.8 整理。当前版本见 `package.json` 与面板页头；逐条修复历史见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

- **多账号**：一个面板管多个云电脑账号（上限 20），各自独立保活 / 领取 / 电源计划，凭据与配置互不影响；领取时刻自动错峰。
- **实例保活**：默认每 30 分钟换票（`instance/connect`）并发官方 `refresh` / `heartbeat` 活跃信号；名下有账号但没有云电脑时自动创建；关机/排队自动拉起；重启或重置后主动复查，不用等下一轮。
- **一键打开云电脑**：换票生成官方网页端临时入口。
- **每日积分**：自动/手动领取福利社 100 积分，时间可配、启动可补领；统计总积分 / 今日获得与消耗 / 各批积分到期日，到期前企微提醒。
- **电源管理**：重启、重置（二次确认 + 输入 `RESET`）、取消排队、定时重启计划、平台服务状态。
- **登录与续期**：页面内手机号 + 密码登录（自动过滑块），JWT 落盘，到期或 401 自动重登。
- **双主题**：默认暗紫（紫夜），顶栏一键切绿白（白卡 + 翠绿强调），选择记在本机 localStorage。
- **运维可视化**：CPU / 内存 / 磁盘、带账号归属的活动日志、多渠道通知（企业微信应用 / 群机器人、Bark、Server酱、PushPlus、ntfy、Gotify、钉钉、飞书、Telegram）；「概览」只看账号在跑什么，「设置」放凭据、面板密码、通知、部署机状态。
- **零配置启动**：compose 不写任何密码，首次打开 `/setup` 自设管理员密码，之后随时可改。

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

> **初始化请走内网直连**。若面板在反代/隧道（Lucky、NPM、Cloudflare Tunnel…）后面，反代会把来源统一成 `127.0.0.1`，服务无法判断请求是否来自公网，**未初始化阶段的初始化请求会被一律拒绝**。此时先设 `TA_SETUP_TOKEN=<随机串>` 重启容器，再在页面填入同一串。已初始化的面板不受影响。

| 命令 | 作用 |
|---|---|
| `docker compose logs -f --tail=50` | 看日志 |
| `docker compose pull && docker compose up -d` | 升级镜像 |
| `TA_PANEL_RESET=1 docker compose up -d` | 忘记面板密码：回到未初始化，重新 `/setup`（完成后删掉该变量） |

> 别删 `./data`：面板凭据、JWT、加密后的账号密码都在里面。

仓库自带的 [`docker-compose.yml`](docker-compose.yml) 已参数化，`cp .env.example .env` 后只需改 `TA_PORT` / `TA_TAG`。

## 多账号

顶部「+ 添加账号」起名 → 切到该账号 → 「设置 → 🔑 账号登录」。之后它自己保活、自己领积分。

```
data/
  config.json                 面板凭据、通知、api_base、账号清单（不含平台账号密码）
  .secret                     密码加密密钥（全局一份）
  accounts/<id>/config.json   该账号的保活间隔 / 领取时间 / 重启计划 / 自动续期
  accounts/<id>/jwt.txt       平台会话
  accounts/<id>/state.json    领取记录
  logs/                       活动日志（每条带账号 id 与显示名）
```

为避免平台按 IP 风控：领取时刻默认每天在基准时间后随机（可改 `fixed` 按账号 id 固定错开）；领取全局串行、间隔 ≥60 秒；登录共用一条队列（间隔 20 秒，失败 10 分钟 20 次封顶）；保活间隔带 ±10% 抖动。

> **从 v2.1.x 升级**：旧 `data/config.json` 里的平台账号配置不再使用，需重新添加并登录；面板密码与通知配置保留。

## 镜像

`ghcr.io/dragonff/teleagent-ctyun`，`linux/amd64` + `linux/arm64`，由 `.github/workflows/docker.yml` 构建（先等 CI 通过，再校验 tag 与版本一致）。

| 写法 | 实际标签 | 更新时机 |
|---|---|---|
| `…/teleagent-ctyun` | `latest` | 只在打 `v*` tag 时更新 |
| `…/teleagent-ctyun:2.2.48` | 固定版本 | 永不变化，升级要改标签 |
| `…/teleagent-ctyun:2.2` | 次版本 | 同 `2.2.x` 正式版时更新 |
| `…/teleagent-ctyun:beta` | 浮动 | 每次 push `main` 都重建 |
| `…/teleagent-ctyun:sha-xxxxxxx` | 提交快照 | 每次提交 |

Watchtower 自动升级监控 `beta` 或 `latest` 即可。镜像已关闭 provenance attestation，避免旧版 Watchtower 把 attestation 当新 manifest。

## 其他运行方式

```bash
# 源码构建（改代码，或拉不到 ghcr）
git clone https://github.com/dragonff/teleagent-ctyun.git && cd teleagent-ctyun
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build   # 产物 teleagent-ctyun:local

# 本机直接跑
npm ci
node server.js        # http://127.0.0.1:8590，首次访问跳 /setup
```

需要 Node.js **22.22.2+ 或 24.15+**（基础镜像 `node:22-alpine`）。裸跑默认只监听 `127.0.0.1`，要让局域网访问需设 `TA_HOST=0.0.0.0`。源码构建默认走 DaoCloud，直连 Docker Hub 正常时可设 `NODE_IMAGE=node:22-alpine`。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `TA_SETUP_TOKEN` | 首次初始化的额外口令。内网直连不用；只有「经反代/隧道访问且尚未初始化」时必须设 | 空 |
| `TA_PANEL_RESET` | 设 `1` 启动一次：忽略已存的面板凭据，回到 `/setup` 重设（忘记密码的逃生口） | 未设 |
| `TA_IMAGE` / `TA_TAG` | 镜像地址与标签（compose 镜像模式），`TA_TAG` 留空 = `latest` | `ghcr.io/dragonff/…` / 空 |
| `TA_BIND` / `TA_PORT` | 宿主机绑定地址与对外端口（容器内固定 8590） | `0.0.0.0` / `8590` |
| `TA_PANEL_USER` / `TA_PANEL_PASSWORD` | 可选的预置凭据；不设则走 `/setup` | `admin` / 空 |
| `TA_HOST` / `PORT` | 应用监听地址与端口（一般不用碰） | `127.0.0.1` / `8590` |
| `TA_DATA_DIR` | 数据目录 | `./data` |
| `TA_OFFLINE` | `1` = 完全不访问平台接口（本地测试/演示） | 空 |
| `TA_DIAG` | `1` = 开放福利社 API 探测接口（会回传平台原始响应） | 空 |
| `TA_TMDB_KEY` | 覆盖背景壁纸用的 TMDB key | 空 |
| `TA_PANEL_HINT` | 登录页是否显示用户名提示 | 不显示 |
| `TA_CLAIM_JITTER_MIN` | 仅 `claim_jitter_mode=fixed` 时生效：固定偏移上限（分钟），`0` = 不偏移 | `10` |

## 运行时配置

配置分两层：**面板级** `data/config.json`（`panel`、`notify.*`、`api_base`、账号清单）与**账号级** `data/accounts/<id>/config.json`（下表除 `notify.*` 外的键，每个账号一份，面板改的是当前选中账号）。

| 键 | 说明 | 默认 |
|---|---|---|
| `keepalive.enabled` | 保活开关 | `true` |
| `keepalive.refreshSec` | 换票间隔（秒，60~3600）。一轮 4 个请求，1800 约 190 次/天；缩短对「不被回收」无额外收益，反而放大风控面。面板按分钟输入（1~60） | `1800` |
| `points.claim_time` | 每日领取基准时间（实际在之后随机），格式必须 `HH:MM`，非法值保存直接报错 | `08:05` |
| `points.claim_jitter_mode` | `daily` = 每天重新随机；`fixed` = 按账号 id 固定偏移 | `daily` |
| `points.claim_random_min` | `daily` 的随机范围（分钟，0~180），`0` = 精确按基准时间 | `30` |
| `points.catchup_on_start` | 启动时补领 | `true` |
| `points.poll_minutes` | 积分轮询间隔（分钟，2~120） | `10` |
| `points.stats_minutes` | 统计接口（3 个只读请求）刷新间隔（分钟，1~120），有独立定时器 | `10` |
| `points.expire_warn_days` | 到期预警窗口（天，0~90），`0` = 关闭 | `7` |
| `points.expire_notify` | 有积分要过期时推送（同批到期日只推一次） | `true` |
| `power.restart_plan` | 定时重启（`daily`/`weekly` + 时间 + 星期） | 关闭 |
| `notify.enabled` | 通知总开关 | `false` |
| `notify.mode` | 推送方式：`app`（企微应用）/ `webhook`（企微群机器人）/ `bark` / `serverchan` / `pushplus` / `ntfy` / `gotify` / `dingtalk` / `feishu` / `telegram` | `webhook` |
| `notify.cooldownMin` | 同一事件最短推送间隔（分钟，1~1440）。事件自身必要间隔更长时以更长的为准（过期提醒 20 小时）；「已拉起」不冷却 | `30` |
| `notify.corpId` / `corpSecret` / `agentId` / `toUser` | 应用模式四件套；`toUser` 为 `@all` 或 `a\|b` | 空 / 空 / `0` / `@all` |
| `notify.wecomWebhook` | 企微群机器人 webhook | 空 |
| `notify.barkUrl` / `barkKey` | Bark 服务器地址（可空，默认官方）/ 设备 Key | 空 / 空 |
| `notify.serverchanKey` | Server酱 SendKey（SCT 开头） | 空 |
| `notify.pushplusToken` | PushPlus Token | 空 |
| `notify.ntfyUrl` / `ntfyTopic` / `ntfyToken` | ntfy 服务器（默认官方）/ Topic / Access Token（可选） | 空 / 空 / 空 |
| `notify.gotifyUrl` / `gotifyToken` | Gotify 服务器地址 / App Token | 空 / 空 |
| `notify.dingtalkWebhook` / `dingtalkSecret` | 钉钉机器人 Webhook / 加签 Secret（可选） | 空 / 空 |
| `notify.feishuWebhook` / `feishuSecret` | 飞书机器人 Webhook / 签名 Secret（可选） | 空 / 空 |
| `notify.telegramToken` / `telegramChatId` | Telegram Bot Token / Chat ID（数字或 `@频道`） | 空 / 空 |
| `notify.events` | 三个积分事件开关（`expire` / `claim` / `claimFail`），只控制推送 | 全开 |

> `keepalive.mode` 已删除：保活只有「换票 + refresh/heartbeat」一种机制，旧配置里的该字段会在下次保存时被清掉。

## 通知推送（多渠道，单选）

| 方式 | 要填 | 说明 |
|---|---|---|
| 企业微信应用（推荐） | CorpID、应用 Secret、AgentId、接收人 | 可发指定成员，不用建群 |
| 企业微信群机器人 | webhook 地址 | 只能发到一个群，配置最少 |
| Bark（iOS） | 设备 Key；服务器地址可空（默认 `https://api.day.app`，支持自建） | 免费，推送到 iPhone |
| Server酱 | SendKey（SCT 开头） | 微信服务号推送 |
| PushPlus | Token | 微信推送，支持公众号消息 |
| ntfy | 服务器地址可空（默认 `https://ntfy.sh`，支持自建）、Topic、可选 Token | 轻量开源推送，可自建 |
| Gotify | 服务器地址（必填，自建）、App Token | 自建推送服务 |
| 钉钉群机器人 | Webhook（`oapi.dingtalk.com`）、可选加签 Secret | 支持加签校验 |
| 飞书群机器人 | Webhook（`open.feishu.cn`）、可选签名 Secret | 支持签名校验 |
| Telegram Bot | Bot Token、Chat ID（数字或 `@频道`） | 需能访问 `api.telegram.org` |

除企业微信外的渠道均只接受官方域名或显式填写的 http(s) 自建地址；密钥字段保存后永不回显，留空即保持原值。同一时间只启用一种推送方式。

取数位置：CorpID 在「我的企业 → 企业信息」底部；AgentId / Secret 在「应用管理 → 自建应用」，Secret 只显示一次；部署机出口 IP 要加进该应用的「企业可信 IP」。

token 缓存 7200 秒（提前 5 分钟刷新），失效自动重试一次；正文按 UTF-8 截断到 2048 字节；Secret 存 `data/config.json`（0600），面板永不回显，保存时留空 = 沿用。

| errcode | 含义 | 处理 |
|---|---|---|
| 40013 / 40001 | CorpID 或 Secret 不对（常见：填了「通讯录同步」的 Secret） | 重新取「应用 Secret」 |
| 60020 | 出口 IP 不在可信 IP 列表 | 按报错里的 `from ip` 加白 |
| 81013 | 接收人不在应用可见范围 | 「应用管理 → 可见范围」加成员，或填 `@all` |

## 安全

- 未初始化时除 `/setup` 外页面全 302、接口全 401；初始化只接受本机/内网来源，经反代必须带 `TA_SETUP_TOKEN`，否则 403。初始化成功后 `/setup` 永久关闭。
- 面板密码以 **scrypt（随机盐）** 存储，旧 sha256 记录仍可登录、改一次密码即升级；改密码会作废旧会话。
- 登录失败 10 分钟 8 次锁定（表单与 Basic 共用）；请求体上限 64KB；写请求校验 `Origin` 同站；响应带 `X-Frame-Options: DENY` / `nosniff` / `no-store`。
- 面板不能被 iframe 嵌入（HA 网页卡片也不行）——面板能重启/重置云电脑，套 iframe 等于点击劫持。确实需要时自行去掉 `server.js` 里那一行。
- 容器带 `no-new-privileges`；非 root 运行：`mkdir -p data && sudo chown -R 1000:1000 data`，再在 compose 打开 `user: "1000:1000"`。
- `data/` 含 `jwt.txt`、加密后的账号密码与 `.secret`，备份时一起带走，不要外发。企微 Secret 必须可逆所以是明文（0600，仅本机）。

## 排错

| 现象 | 处理 |
|---|---|
| 首页总跳 `/setup` | 还没初始化；若设过，检查 `./data` 是否真挂到 `/app/data` |
| 初始化报「只允许本机或内网」 | 请求来自公网：走反代并设 `TA_SETUP_TOKEN`，或临时只绑 `127.0.0.1` 在本机初始化 |
| 面板数据不动、按钮没反应 | 会话已过期（或别的设备改了密码），重新登录 |
| `port is already allocated` | 改 `.env` 的 `TA_PORT`（容器内仍 8590） |
| 拉了镜像还是旧代码 | 固定标签不会自己变：改版本号或去掉标签用 `latest`，再 `pull` |
| ARM 报 `exec format error` | 多半是旧 `2.1.8` 单架构镜像 |
| 定时任务时间不对 | `TZ` 必须是 `Asia/Shanghai`，不要写 `UTC+8` |
| 通知收不到 / 报 60020 | 把部署机出口 IP 加进应用「企业可信 IP」 |
| 提示「保存的密码无法解密」 | `data/.secret` 变过，重新登录一次 |
| 面板密码忘了 | `TA_PANEL_RESET=1` 启动一次 → `/setup` 重设 → 删变量 |
| 保存配置报「时间格式不正确」 | 领取/重启时间必须是 `HH:MM`（00:00–23:59），不再静默回落默认值 |

## 版本摘要

| 版本 | 要点 |
|---|---|
| v2.2.80 | 代码核查全修：补齐 `/go/<账号>` 的 WebSocket 升级代理（恢复语音输入 ASR / relay），修复 fetch(URL 对象)、协议相对重定向、JSON 业务外链误改、流式断连取消上游；代理单测 8→12 项（本地构建，未推 GitHub） |
| v2.2.79 | 修复免登录代理页账号信息空白：把运行时配置下发的绝对官方域 API 一并收进 `/go/<账号>` 代理，7 个账号实测 0 个 403（本地构建，未推 GitHub） |
| v2.2.78 | 「🤖 打开 AI 页面」改为新标签打开 `/go/<账号>/teleagent` 同域免登录代理：点开即自动登录当前账号、多账号并行不串号、浏览器原生渲染无截图流延迟；原内嵌弹窗入口仍在 设置 → AI 页面（本地构建，未推 GitHub） |
| v2.2.77 | 「🤖 打开 AI 页面」改为浏览器新标签直开官方页面（原生渲染，零截图流延迟）；原内嵌 Chromium 模式（按账号隔离·免浏览器登录）入口移到 设置 → AI 页面 →「以内嵌方式打开」（本地构建，未推 GitHub） |
| v2.2.76 | 核查修正：`aiCtx()` 统一创建带 `{alpha:false, desynchronized:true}` 的画布上下文，避免首帧前断开/重连时被默认 `getContext('2d')` 抢先创建而丢失低延迟合成优化；README 记录数 116→141（本地构建，未推 GitHub） |
| v2.2.75 | 实例保活卡 4 个操作按钮统一为高亮主按钮 + 图标（🚀 打开云电脑 / 🤖 打开 AI 页面 / ⏯️ 暂停/恢复 / 🔄 立即保活）；360/412px 窄屏实测单排不溢出（本地构建） |
| v2.2.74 | AI 页面解码降负：客户端按显示区物理像素 ×1.4 请求帧宽（`start?w=`），服务端仍以 2 倍密度栅格化但 screencast 下采样输出（实测 2560×1720→~1600×1075，单帧解码 45ms→~16ms）；`#aiperf` 探针追加帧尺寸→画布尺寸（本地构建，未推 GitHub） |
| v2.2.73 | AI 页面跟手感：帧节流 90→55ms（≈18fps）、前端拉帧间隔收紧（200 后 40→24ms / kick 25→10ms）、canvas 上下文缓存并启用 `desynchronized`；新增 `#aiperf` 性能探针（左下角实时显示 rAF fps / 长任务 / 拉帧 / 解码 / 绘制耗时）（本地构建，未推 GitHub） |
| v2.2.72 | AI 页面观感与性能：服务端导航门闸改为「画面稳定」放行（不再把骨架屏半成品放给用户，消除打开时整页跳变闪屏）；前端改 `<canvas>` 整帧贴图 + `createImageBitmap` 线程池解码并缩到显示物理像素、纯白帧检查只在首帧做，消除每帧整图重采样/纹理上传造成的整体卡顿（本地构建，未推 GitHub） |
| v2.2.71 | AI 页面打开/刷新不再闪：服务端导航门闸（页面 load 前不吐白屏/半成品帧，前端保持遮罩/旧帧）；前端新帧先在离屏 Image 解码完成再换 `<img>`；镜像补装 `font-noto-cjk`（此前无 CJK 字体，官方页面中文全是豆腐块）（本地构建，未推 GitHub） |
| v2.2.70 | AI 页面优化：输入改单飞队列（连续文字合并、按序送达）、输入完成立刻催帧，帧率 14→11fps 降解码卡顿、图片异步解码；弹窗内新增账号标签，点其它账号自动关闭弹窗（停旧会话）并切换（本地构建，未推 GitHub） |
| v2.2.69 | 按钮文案改为「打开 AI 页面」（本地构建，未推 GitHub） |
| v2.2.68 | AI 页面入口改为弹窗：「实例保活」卡片在「打开云电脑」后新增「AI 页面」按钮，点开弹窗显示画面/输入；移除顶部「AI 页面」页签；关闭弹窗（按钮/Esc/点遮罩）即断开并回收 Chromium（本地构建，未推 GitHub） |
| v2.2.67 | AI 页面清晰度：JPEG 质量 55→82；按显示区物理像素自动 2 倍密度渲染（2560×1720，逻辑视口仍 1280×860，点击坐标不偏），低分屏/小窗保持 1 倍省资源（本地构建，未推 GitHub） |
| v2.2.66 | AI 页面核查修复：触屏轻点不再重复点击、闲置回收两级判据（动画页不会永不关闭）、首帧竞态不再误报断开、启动超时放宽到 45 秒、按账号停止 + pagehide 断开、切账号并发代号、Chromium 降权 nobody + profile 缓存上限；新增 `scripts/aiview-smoke.js`（本地构建，未推 GitHub） |
| v2.2.65 | 新增「AI 页面」页签：服务端按需 Chromium（每账号独立 profile 互不串号、闲置 5 分钟自动关闭），面板内实时画面 + 输入转发（本地构建，未推 GitHub） |
| v2.2.64 | 项目地址改为固定视口左下角的悬浮胶囊（磨砂玻璃、适配暗紫/绿白主题、窄屏缩小），无需滚动即可看到 |
| v2.2.63 | 面板左下角新增项目地址页脚，链接到 GitHub 仓库（新窗口安全打开，适配暗紫/绿白主题）；新增 1 例回归测试，测试 340 → 341 |
| v2.2.62 | 移除 notify 模式兜底的冗余三元分支（纯代码清理，无行为变化） |
| v2.2.61 | 修复设置页黄点（通知配置不完整提示）对多渠道的误判：切换渠道后旧企微字段残留不再误报，残缺配置按当前渠道完整度判断；新增 1 例回归测试，测试 339 → 340 |
| v2.2.60 | 通知推送新增 Bark、Server酱、PushPlus、ntfy、Gotify、钉钉、飞书、Telegram 8 类渠道；新增 25 例回归测试，测试 314 → 339 |
| v2.2.59 | 面板新增绿白主题：顶栏胶囊按钮在暗紫 / 绿白间切换，白玻璃卡 + 翠绿强调 + 浅绿壁纸水印，选择持久化 localStorage；新增 4 例回归测试，测试 310 → 314 |
| v2.2.58 | 保活通知 A 方案：瞬时 `http-403` / `10012` / 拉起超时首轮只记日志，约 3 分钟后下一轮仍失败才推通知；成功轮换票撤销待确认标记，非瞬时错误仍首轮即报；测试 310 |
| v2.2.57 | dnsfix 覆盖企业微信通知域名：`qyapi.weixin.qq.com` / `www.teleai.com.cn` 强制 IPv4，修复 AAAA SERVFAIL 导致的 `EAI_AGAIN`；测试 304 |
| v2.2.56 | 平台域名强制 IPv4 解析：修复容器内 Node AAAA 查询失败导致的全部保活停摆（`EAI_AGAIN`）；测试 303 |
| v2.2.55 | 平台瞬时 `http-403` 纳入快速重试：下一轮 3 分钟（原 30 分钟），成功自动恢复常规间隔；测试 299 |
| v2.2.54 | 保活通知降噪：掉线拉起/自愈成功只记日志，仅保活最终失败推一条（6 小时冷却）；测试 297 |
| v2.2.53 | 账号芯片状态点改为综合判定：保活异常/登录失效=红、启动中/自愈中=黄、主动关闭保活不误报；悬浮显示异常原因；测试 293 |
| v2.2.52 | 日志 id 跨重启续增（同一秒的增量不再漏显示）、显式设置 `keepAliveTimeout` 65s / `headersTimeout` 66s（消除反代后偶发 502）；测试 290 |
| v2.2.51 | 公开仓库前脱敏：TMDB key 改由 `TA_TMDB_KEY` 注入、部署脚本目标改环境变量、测试内网 IP 换保留地址 |
| v2.2.50 | 第九轮 15 项：停用账号隔离、会话撤销、setup 门禁、统计风暴退避、领取守卫、重启撞车、前端切号残留、登录超时、门禁放行非 main tag、旧镜像 ID 精确取、latest 版本核对、回滚健康复查、写盘错误脱敏、刷新节流竞态 |
| v2.2.49 | 修复「当前积分」变空：平台余额实际是字符串，严格 number 校验把它判为无效 |
| v2.2.48 | 日志按账号 id 归属（改名不丢历史）、删除 `keepalive.mode`、通知冷却配置真正生效并可在设置页调整、非法时间保存即报错、保活长等待分片校时、刷新按钮客户端冷却；测试 270 |
| v2.2.47 | 第七轮全方位排查 20+ 项：账号边界、CSRF、统计独立定时器、跨零点补发、前端滚动/弹窗/超时、部署回滚真正生效 |
| v2.2.46 | 修复发版门禁比较函数漏写箭头导致镜像从未构建，并新增 workflow 门禁回归测试 |
| v2.2.44 / 45 | 门禁只认本次推送、部署 healthy/回滚、登录限流、配置改动立即生效 |

完整 146 条记录（问题 / 影响 / 修法）见 [CHANGELOG.md](CHANGELOG.md)。

## 测试与目录

```bash
npm test        # node --test，284 个用例；CI 在 Node 22 / 24 上跑测试 + 端到端冒烟
```

```
server.js            HTTP 路由（?acct= 账号维度）/ 状态聚合 / 初始化门禁
lib/runtime.js       账号运行时装配（一账号一套 auth/api/keepalive/power/scheduler）
lib/keepalive.js     保活循环、换票、自愈、平台电源接口
lib/scheduler.js     每日领取调度        lib/power.js       定时重启计划
lib/login.js         平台登录（RSA + 滑块） lib/panelauth.js   面板鉴权与口令哈希
lib/log.js           日志（环形 + 按天落盘） lib/notify.js      多渠道推送
lib/settings.js      配置归一化（间隔/时间/唯一的校验入口）
lib/accounts.js      账号注册表          lib/store.js       原子写文件
public/              index.html / login.html / setup.html
.github/workflows/   ci.yml（测试 + 冒烟）/ docker.yml（多架构镜像）
test/                node:test 回归用例，按 *.test.js 自动发现
```
