#!/usr/bin/env python3
"""在 NAS 上更新 teleagent-ctyun 容器（口令只从环境变量 NAS_PW 读，不落盘）。

用法： NAS_PW='xxx' python deploy_nas.py

升级链路：先备份 data → 记录旧镜像 → pull → 比对 digest → up -d →
等 healthy → 核对 build-info.json 与业务日志。镜像没变时不会无谓重建容器。
"""
import os
import re
import shlex
import sys
import time

import paramiko

# 部署目标全部取自环境变量，避免把内网地址 / 用户名 / 数据目录写进仓库：
#   NAS_HOST=192.168.1.100 NAS_PORT=22 NAS_USER=admin \
#   NAS_DIR=/volume1/docker/teleagent-ctyun NAS_PW='***' python deploy_nas.py
HOST = os.environ.get('NAS_HOST', '192.168.1.100')
PORT = int(os.environ.get('NAS_PORT', '22') or 22)
USER = os.environ.get('NAS_USER', 'admin')
DIR = os.environ.get('NAS_DIR', '/volume1/docker/teleagent-ctyun')
# 实际镜像从 compose 读：仓库默认是 ghcr.io，NAS 上可能用国内镜像站，
# 硬编码会让 pull 与 digest 比对的不是同一个镜像。
IMAGE_REF = ''    # 完整 repo:tag（compose 实际使用的那一个）
PW = os.environ.get('NAS_PW', '')
KEEP_BACKUPS = 5


def connect():
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        cli.connect(HOST, port=PORT, username=USER, password=PW, timeout=20)
    except Exception as e:
        sys.exit(f'SSH 连接失败（{HOST}:{PORT}）：{e}')
    return cli


def run(cli, cmd, sudo=False, timeout=900):
    """执行命令；sudo=True 时用 -S 从 stdin 喂口令。返回 (rc, out, err)。"""
    full = f"sudo -S -p '' bash -lc {shlex.quote(cmd)}" if sudo else f"bash -lc {shlex.quote(cmd)}"
    stdin, stdout, stderr = cli.exec_command(full, timeout=timeout)
    if sudo:
        stdin.write(PW + '\n')
        stdin.flush()
    out = stdout.read().decode('utf-8', 'replace')
    err = stderr.read().decode('utf-8', 'replace')
    rc = stdout.channel.recv_exit_status()
    for h in (stdin, stdout, stderr):
        try:
            h.close()
        except Exception:
            pass
    return rc, out.strip(), err.strip()


def show(rc, out, err, limit=1200):
    """stdout/stderr 都要打印：compose 的失败原因常在 stderr。"""
    if out:
        print(out[-limit:])
    if err:
        print('stderr:', err[-limit:])


def rollback(cli, old, use_sudo):
    """升级失败时把旧镜像标签贴回去并重建容器。

    历史坑：`docker images --format '{{.ID}}' <repo>` 同一仓库多 tag 时输出多行，
    old 变成 "id1\nid2"；旧实现贴回的只是 latest 而 compose 用的可能是 :2.2.46；
    返回值没人看，「已尝试自动回滚」印得很硬气但生产上仍是坏版本。
    现在 old 精确取自 compose 当前 tag 的 inspect，且回滚后复查 healthy。
    """
    ids = [x for x in str(old or '').split() if x]
    if not ids:
        print('[回滚] 没有旧镜像 ID，无法自动回滚；请用 data-backup-*.tgz 手工恢复')
        return False
    if not IMAGE_REF:
        print('[回滚] 不知道 compose 用的完整镜像名，无法回滚')
        return False
    rc, out, err = run(cli, f'docker image tag {ids[0]} {IMAGE_REF} && cd {DIR} && docker compose up -d', sudo=use_sudo)
    show(rc, out, err)
    if rc != 0:
        print('[回滚] 失败！容器仍是新版本，请手工执行：docker image tag', ids[0], IMAGE_REF)
        return False
    # up -d 返回 0 只代表命令发出去了，不代表容器真的起来。
    # 回滚后同样要等到 healthy，否则「已切回旧镜像」可能只是换了个坏容器。
    st = ''
    for _ in range(40):
        time.sleep(3)
        st = health(cli, use_sudo)
        if st in ('healthy', 'unhealthy'):
            break
    if st != 'healthy':
        rc, status, _ = run(cli, 'docker ps --filter name=^teleagent-ctyun$ --format "{{.Status}}"', sudo=use_sudo)
        print(f'[回滚] 警告：容器切回旧镜像后仍未 healthy（{st or status or "无状态"}）')
        return False
    print('[回滚] 已切回旧镜像', ids[0], '→', IMAGE_REF, '| 容器 healthy')
    return True


def health(cli, use_sudo):
    """用 Health.Status 精确判断；'healthy' in 'unhealthy' 会把坏版本误判成功。"""
    rc, out, _ = run(cli, 'docker inspect --format "{{.State.Health.Status}}" teleagent-ctyun 2>/dev/null', sudo=use_sudo)
    return out.strip() if rc == 0 else ''


def main():
    global IMAGE_REF
    if not PW:
        sys.exit('缺少 NAS_PW 环境变量')
    cli = connect()
    try:
        rc, out, err = run(cli, 'docker info --format "{{.ServerVersion}}"')
        use_sudo = rc != 0
        if use_sudo:
            rc, out, err = run(cli, 'docker info --format "{{.ServerVersion}}"', sudo=True)
            if rc != 0:
                sys.exit(f'无法访问 docker（rc={rc}）：{err[:300]}')
        print('[1] docker 可用，需要 sudo:', use_sudo, '| server', out)

        rc, out, err = run(cli, f'cd {DIR} && docker compose config --images', sudo=use_sudo)
        if rc != 0 or not out.strip():
            sys.exit(f'无法从 compose 读取镜像地址：{err[:300]}')
        IMAGE_REF = out.strip().splitlines()[0].strip()
        print('    镜像:', IMAGE_REF)

        stamp = time.strftime('%Y-%m-%d-%H%M%S')
        # 旧镜像 ID 要在 pull 之前记，且必须精确取「当前 tag」指向的那一个。
        # `docker images <repo>` 会列出同一仓库的所有 tag（2.2.48 / 2.2 / latest），
        # 第一个可能不是 compose 实际使用的那个 ⇒ digest 误判「未变化」跳过升级，
        # 或回滚时贴错版本。
        rc, out, _ = run(cli, f"docker image inspect --format '{{{{.Id}}}}' {IMAGE_REF} 2>/dev/null", sudo=use_sudo)
        old = out.strip().replace('sha256:', '')[:12]
        print('    旧镜像:', old or '(空)')

        rc, out, err = run(cli, f'cd {DIR} && docker compose pull', sudo=use_sudo, timeout=1800)
        show(rc, out, err)
        if rc != 0:
            sys.exit(f'pull 失败 rc={rc}，容器未改动')

        rc, new, _ = run(cli, f"docker image inspect --format '{{{{.Id}}}}' {IMAGE_REF} 2>/dev/null", sudo=use_sudo)
        new = new.strip().replace('sha256:', '')[:12]
        if not new:
            sys.exit('pull 后找不到目标镜像，容器未改动')
        if old and new == old:
            print(f'    镜像未变化（{new}），容器未重建')
            return

        # 备份放在「确认镜像真的变了」之后：空跑不再把有用的备份挤掉。
        # GNU tar 的 rc=1 是「归档期间文件被改动」（日志正在写），不是失败。
        rc, out, err = run(cli, f'tar czf {DIR}/data-backup-{stamp}.tgz -C {DIR} data', sudo=use_sudo)
        if rc not in (0, 1):
            sys.exit(f'备份失败（rc={rc}），中止升级：{err[:300]}')
        print('[2] 已备份:', f'{DIR}/data-backup-{stamp}.tgz')
        # 备份与 data 同目录，长期不清理会写满磁盘反过来让下一次升级失败
        run(cli, f"cd {DIR} && ls -t data-backup-*.tgz 2>/dev/null | tail -n +{KEEP_BACKUPS + 1} | xargs -r rm -f", sudo=use_sudo)
        print('[3] 新镜像:', new)

        rc, out, err = run(cli, f'cd {DIR} && docker compose up -d', sudo=use_sudo)
        show(rc, out, err)
        if rc != 0:
            ok = rollback(cli, old, use_sudo)
            note = '已尝试自动回滚' if ok else '自动回滚失败，请手工恢复'
            sys.exit(f'up 失败 rc={rc}；{note}，备份在 {DIR}/data-backup-{stamp}.tgz')

        # Dockerfile HEALTHCHECK: interval=60s retries=3 ⇒ 最长 180s 才判 unhealthy。
        # 旧脚本只等 60s，会把还在 starting 的好版本误判成失败。
        print('[4] 等待容器 healthy（最多 240 秒）…')
        st = ''
        for _ in range(80):
            time.sleep(3)
            st = health(cli, use_sudo)
            if st == 'healthy':
                break
            if st == 'unhealthy':
                break
        # 子串匹配会命中 teleagent-ctyun-old 之类；锚定容器名
        rc, status, _ = run(cli, 'docker ps --filter name=^teleagent-ctyun$ --format "{{.Status}}"', sudo=use_sudo)
        print('    状态:', status or '(空)', '| health:', st or '(无)')
        if st != 'healthy':
            ok = rollback(cli, old, use_sudo)
            note = '已尝试自动回滚' if ok else '自动回滚失败，请手工恢复'
            sys.exit(f'容器未 healthy（{st or status}）；{note}，备份在 {DIR}/data-backup-{stamp}.tgz')

        rc, out, _ = run(cli, 'docker exec teleagent-ctyun cat /app/build-info.json 2>/dev/null', sudo=use_sudo)
        print('[5] build-info:', out or '(缺失)')
        m = re.search(r'"version"\s*:\s*"([^"]+)"', out or '')
        if not m:
            ok = rollback(cli, old, use_sudo)
            note = '已尝试回滚' if ok else '自动回滚失败，请手工恢复'
            sys.exit(f'build-info 缺失或格式异常；{note}，备份在 {DIR}/data-backup-{stamp}.tgz')
        # 只校验「是版本号格式」发现不了镜像站把 latest 指到旧版本：要比对期望值
        want = os.environ.get('EXPECT_VERSION', '').strip()
        tail = IMAGE_REF.split('/')[-1]
        tag = tail.split(':', 1)[1] if ':' in tail else ''
        if not want and re.fullmatch(r'\d+\.\d+\.\d+', tag or ''):
            want = tag
        # tag 是 latest/2.2 这种浮动标签、又没设 EXPECT_VERSION 时，
        # 镜像站缓存旧版也会「校验通过」。默认拒绝这种不可确认的部署；
        # 确有意部署浮动标签时，显式 ALLOW_UNPINNED=1 才放行。
        if not want and os.environ.get('ALLOW_UNPINNED') != '1':
            ok = rollback(cli, old, use_sudo)
            note = '已尝试回滚' if ok else '自动回滚失败，请手工恢复'
            sys.exit(f'镜像 tag 为 {tag or "(无)"} 且未设 EXPECT_VERSION，无法确认版本'
                     f'（容器报告 {m.group(1)}）；{note}，备份在 {DIR}/data-backup-{stamp}.tgz。'
                     f'如确需部署浮动标签，请显式设置 ALLOW_UNPINNED=1')
        if want and m.group(1) != want:
            ok = rollback(cli, old, use_sudo)
            note = '已尝试回滚' if ok else '自动回滚失败，请手工恢复'
            sys.exit(f'版本不符：容器 {m.group(1)}，期望 {want}；{note}，备份在 {DIR}/data-backup-{stamp}.tgz')
        # 日志文件可能还不存在（首次部署/轮转）：ls 为空时 grep 会读 stdin 卡到超时
        rc, out, _ = run(cli, f'f=$(ls -t {DIR}/data/logs/dashboard-*.jsonl 2>/dev/null | head -1); if [ -n "$f" ]; then grep -o \'\"message\":\"teleagent-ctyun 已就绪[^\"]*\"\' "$f" < /dev/null | tail -1; else echo "(无日志文件)"; fi', sudo=use_sudo)
        print('    启动日志:', out or '(未找到，检查 data/logs)')
        print('\n完成。备份:', f'{DIR}/data-backup-{stamp}.tgz')
    finally:
        cli.close()


if __name__ == '__main__':
    main()
