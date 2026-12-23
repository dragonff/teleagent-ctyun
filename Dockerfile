# teleagent-ctyun — TeleAgent 云电脑保活/积分/电源管理控制台
# 鉴权用页面「账号登录」（JWT 自动落盘 /app/data/jwt.txt 并自动续期）
#
# 基础镜像走 DaoCloud 公共加速（docker.io/library/node 的国内缓存）：
# 构建机拉不到 Docker Hub 时无需改任何配置；想强制回官方源，构建时传
#   --build-arg NODE_IMAGE=node:22-alpine
#
# 为什么是 22 而不是 20：Node 20（Iron）已于 2026-04 结束维护，不再有安全更新。
ARG NODE_IMAGE=docker.m.daocloud.io/library/node:22-alpine
FROM ${NODE_IMAGE}

# APK_MIRROR：可选（如 mirrors.aliyun.com）；内网构建机连不上官方源时用 --build-arg 换源
ARG APK_MIRROR=""
# 时区：装 tzdata 并设 TZ，保证日志/定时任务（领取时间、重启计划）按北京时间走
# chromium：面板「AI 页面」按需内嵌浏览器（不打开不占内存；每账号独立 profile）
# font-noto-cjk：官方 AI 页面全是中文，Alpine 的 chromium 只带 Open Sans（无 CJK），
#   不装中文字体时页面上所有中文都渲染成豆腐块
RUN if [ -n "$APK_MIRROR" ]; then sed -i "s#dl-cdn.alpinelinux.org#$APK_MIRROR#g" /etc/apk/repositories; fi \
 && apk add --no-cache tzdata chromium font-noto-cjk \
 && rm -rf /var/cache/apk/*

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PORT=8590 \
    TA_HOST=0.0.0.0

WORKDIR /app

# 先只拷依赖清单：改源码能命中缓存，不用重装依赖
COPY package.json package-lock.json ./
# 用 npm ci（严格按 lock 安装、可复现）；本项目零运行期依赖（旧版的 ws 从未被 require，
# 已移除），这一步基本是空转，留着是为了以后加依赖时不会漏装
RUN npm ci --omit=dev --registry=https://registry.npmmirror.com && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public

# 构建信息（面板页头显示「版本 · 更新日期 · 提交号」）：
#   version 取 package.json，构建时刻与提交号由 CI 通过 build-arg 传入。
#   本地 docker build 不传时留空，面板会如实显示「源码运行」，不编造日期。
ARG BUILD_DATE=""
ARG GIT_REVISION=""
RUN BUILD_DATE="${BUILD_DATE}" GIT_REVISION="${GIT_REVISION}" node -e "const fs=require('fs'),p=require('/app/package.json');fs.writeFileSync('/app/build-info.json',JSON.stringify({version:p.version,built_at:process.env.BUILD_DATE||'',revision:process.env.GIT_REVISION||''}))"

# 数据目录预建并交给 node 用户，便于以非 root 运行（compose 里加 user: "1000:1000" 时）
RUN mkdir -p /app/data && chown -R node:node /app/data

EXPOSE 8590
VOLUME ["/app/data"]

# 应用根路径需要登录（未认证返回 401/302），所以健康检查只探 TCP 是否在听。
# 端口从 $PORT 读，别写死 8590：改了 PORT 后健康检查会一直 unhealthy。
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||8590;require('net').connect(p,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
