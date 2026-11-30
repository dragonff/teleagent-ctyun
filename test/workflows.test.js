'use strict';
// 工作流静态守护：v2.2.44 / v2.2.45 的镜像一直发不出来，
// 根因是 docker.yml 的门禁写成了 `.sort((a, b) +new Date(...))`，少了 `=>`。
// 语法完全合法（`.sort(<数字>)`），只在 runner 上运行时抛 TypeError，镜像永远不构建。
// 所以这里既做语法编译，也把门禁脚本用假 GitHub API 真跑一遍。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const WF_DIR = path.join(__dirname, '..', '.github', 'workflows');

function listWorkflows() {
  return fs.readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
}

// 按块自身缩进切出 `script: |` 的正文（去掉公共缩进）
function scriptBlocks(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)script:\s*\|\s*$/.exec(lines[i]);
    if (!m) continue;
    const base = m[1].length;
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const ln = lines[j];
      if (ln.trim() === '') { body.push(''); continue; }
      const cur = ln.match(/^[ \t]*/)[0].length;
      if (cur <= base) break;
      body.push(ln.slice(Math.min(cur, base + 2)));
    }
    out.push({ line: i + 1, code: body.join('\n') });
    i = j - 1;
  }
  return out;
}

test('workflow 里的 github-script 都必须能通过语法检查', () => {
  const files = listWorkflows();
  assert.ok(files.length > 0, '没找到任何 workflow 文件');
  const bad = [];
  let total = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    for (const b of scriptBlocks(text)) {
      total++;
      try {
        // 只编译不执行；github-script 顶层允许 await，用 async 包装
        // eslint-disable-next-line no-new-func
        new Function('"use strict"; return (async () => {\n' + b.code + '\n});');
      } catch (e) {
        bad.push(`${f}:${b.line} ${e.message}`);
      }
    }
  }
  assert.ok(total > 0, '没抽到 script 块，说明提取逻辑失效了');
  assert.deepEqual(bad, [], '工作流脚本存在语法错误，runner 上会直接失败');
});

// ===== 门禁逻辑真跑一遍 =====

const DOCKER_YML = fs.readFileSync(path.join(WF_DIR, 'docker.yml'), 'utf8');
const GATE = scriptBlocks(DOCKER_YML).find((b) => b.code.includes('listWorkflowRunsForRepo'));

function ciRun(over = {}) {
  return {
    name: 'CI', head_sha: 'abc1234', event: 'push', head_branch: null,
    status: 'completed', conclusion: 'success',
    created_at: '2026-11-27T01:30:00Z', ...over,
  };
}

// 用假 API 跑门禁脚本；setTimeout 换成同步触发，避免等 15 分钟
async function runGate(runs, opts = {}) {
  const calls = { info: [], failed: [] };
  const core = {
    info: (m) => calls.info.push(String(m)),
    warning: (m) => calls.info.push('WARN: ' + String(m)),
    setFailed: (m) => calls.failed.push(String(m)),
  };
  // 门禁必须用 listWorkflowRuns（workflow_id 才有效）；老接口也兜着，
  // 免得改回 listWorkflowRunsForRepo 时测试直接崩掉而不是给出有意义的失败
  const github = {
    rest: {
      actions: {
        listWorkflowRuns: async (args) => {
          assert.equal(args.workflow_id, 'ci.yml', '门禁必须按 ci.yml 过滤，而不是拉全仓库 run');
          assert.equal(args.head_sha, 'abc1234', '门禁必须按本次提交的 sha 过滤');
          return { data: { workflow_runs: runs } };
        },
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: runs } }),
      },
    },
  };
  const context = {
    sha: 'abc1234',
    ref: opts.ref || 'refs/tags/v2.2.46',
    eventName: opts.event || 'push',
    repo: { owner: 'dragonff', repo: 'teleagent-ctyun' },
    runId: 1,
  };
  assert.ok(GATE, 'docker.yml 里找不到发布门禁脚本');
  // eslint-disable-next-line no-new-func
  const fn = new Function(
    'github', 'context', 'core', 'setTimeout',
    '"use strict"; return (async () => {\n' + GATE.code + '\n})();'
  );
  // 门禁脚本会 `await new Promise((r) => setTimeout(r, 15000))`；
  // 这里换成 setImmediate，保证循环能推进但测试是毫秒级。
  await fn(github, context, core, (f) => setImmediate(f));
  return calls;
}

test('门禁：CI 绿 → 放行（比较函数必须真的是函数）', async () => {
  const r = await runGate([ciRun()]);
  assert.deepEqual(r.failed, [], 'CI 已成功却拦住了发版：' + r.failed.join('; '));
});

test('门禁：CI 红 → 中止发版', async () => {
  const r = await runGate([ciRun({ conclusion: 'failure' })]);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /CI 未通过/);
});

test('门禁：找不到 CI → 中止发版，而不是放行', async () => {
  const r = await runGate([]);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /未找到 CI run/);
});

test('门禁：不能把 Docker run 自己当成 CI', async () => {
  // 老版本用 head_sha 找 run，会把正在等待的 Docker run 自己认成 CI，死等到超时
  const r = await runGate([ciRun({ name: 'Docker', conclusion: null, status: 'in_progress' })]);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /未找到 CI run/);
});

test('门禁：最新的 CI 被取消时，回退认更早的一次成功', async () => {
  // 并发组/手动取消不是代码问题：最新那条 cancelled 不该让发版永远卡死
  const r = await runGate([
    ciRun({ created_at: '2026-11-27T01:20:00Z', conclusion: 'success' }),
    ciRun({ created_at: '2026-11-27T01:40:00Z', status: 'completed', conclusion: 'cancelled' }),
  ]);
  assert.deepEqual(r.failed, [], '最新 run 只是被取消，应回退认旧的成功记录');
});

test('门禁：同一提交有多个 CI 时取最新一次，旧的成功不能放行新的失败', async () => {
  const r = await runGate([
    ciRun({ created_at: '2026-11-27T01:20:00Z', conclusion: 'success' }),
    ciRun({ created_at: '2026-11-27T01:40:00Z', conclusion: 'failure' }),
  ]);
  assert.equal(r.failed.length, 1, '取到了旧的成功记录');
});

test('门禁：tag 推送时 head_branch 为空或为 tag 名都能匹配上', async () => {
  for (const hb of [null, 'v2.2.46', '']) {
    const r = await runGate([ciRun({ head_branch: hb })]);
    assert.deepEqual(r.failed, [], `head_branch=${JSON.stringify(hb)} 时没匹配上 CI`);
  }
});

test('门禁：tag 推送时 CI 的 head_branch 是提交所在分支也应放行', async () => {
  // v2.2.50：非 main 分支上打 v* tag 时，CI 的 head_branch 是分支名；
  // 按 head_sha 查找已是同一份代码，版本一致性由下一步独立校验。
  const r = await runGate([ciRun({ head_branch: 'feature/claim-fix' })]);
  assert.deepEqual(r.failed, [], 'tag 场景不应因 head_branch 是分支名而卡死发版');
});

test('发版门禁仍然存在：等 CI + 校验版本一致', () => {
  assert.ok(/name === 'CI'/.test(DOCKER_YML), '门禁丢了 name === CI 过滤');
  assert.ok(/未找到 CI run/.test(DOCKER_YML), '门禁丢了「找不到 CI 就失败」');
  assert.ok(/等待 CI 超时/.test(DOCKER_YML), '门禁丢了「等待超时」单独分支');
  assert.ok(/校验 tag 与 package\.json 版本一致/.test(DOCKER_YML), 'docker.yml 缺少本地版本一致性校验');
});

test('CI 必须被 tag 推送触发（否则门禁等不到结论）', () => {
  const t = fs.readFileSync(path.join(WF_DIR, 'ci.yml'), 'utf8');
  const onBlock = t.slice(0, t.indexOf('jobs:'));
  assert.ok(/push:/.test(onBlock), 'CI 没有 push 触发');
  assert.ok(/tags:\s*\[\s*'v\*'\s*\]/.test(onBlock), 'CI 没在 tag 上触发');
});

test('workflow 文件不含 tab 缩进（YAML 会解析失败）', () => {
  for (const f of listWorkflows()) {
    const text = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    const hit = text.split(/\r?\n/).findIndex((l) => /^\t/.test(l));
    assert.equal(hit, -1, `${f} 第 ${hit + 1} 行用了 tab 缩进`);
  }
});

// 按块自身缩进切出 `run: |` 的正文（与 scriptBlocks 同一套规则，只是键名不同）
function runBlocks(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)run:\s*\|\s*$/.exec(lines[i]);
    if (!m) continue;
    const base = m[1].length;
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const ln = lines[j];
      if (ln.trim() === '') { body.push(''); continue; }
      const cur = ln.match(/^[ \t]*/)[0].length;
      if (cur <= base) break;
      body.push(ln.slice(Math.min(cur, base + 2)));
    }
    out.push({ line: i + 1, code: body.join('\n') });
    i = j - 1;
  }
  return out;
}

test('每个 run: 脚本都能通过 bash -n（YAML 合法不代表 shell 合法）', (t) => {
  const { spawnSync } = require('node:child_process');
  const probe = spawnSync('bash', ['-c', 'exit 0']);
  if (probe.error || probe.status !== 0) { t.skip('本机没有 bash'); return; }
  for (const f of listWorkflows()) {
    const text = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    for (const b of runBlocks(text)) {
      const r = spawnSync('bash', ['-n'], { input: b.code, encoding: 'utf8' });
      assert.equal(r.status, 0, `${f}:${b.line} 的 run 脚本语法错误：${(r.stderr || '').trim()}`);
    }
  }
});

// v2.2.48 把「非法领取时间」从静默回落默认值改成 400，
// ci.yml 里的冒烟脚本原来按旧约定断言 200，结果 CI 红、镜像发不出来。
// 这里锁住两边的契约，改了服务端行为就必须同步改冒烟断言。
test('冒烟脚本的配置断言与服务端契约一致（非法时间 400，不再静默回落）', () => {
  const t = fs.readFileSync(path.join(WF_DIR, 'ci.yml'), 'utf8');
  assert.ok(/'points":\{"claim_time":"99:99"'[\s\S]{0,160}?= "400"/.test(t)
    || /claim_time":"99:99"[\s\S]{0,200}?= "400"/.test(t),
    '冒烟脚本没有断言「非法领取时间 → 400」');
  assert.ok(!/claim_time":"99:99"[^\n]*= "200"/.test(t), '冒烟脚本仍在期待非法时间返回 200');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/格式不正确，应为 HH:MM/.test(srv), '服务端丢了时间格式校验');
});
