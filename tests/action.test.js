import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAction, buildReview } from '../src/action.js';
import { buildStatusComment } from '../src/lib/status.js';
import { analyzePr } from '../src/lib/analyze.js';
import { fixtureById } from '../src/fixtures/prs.js';
import { parseUnifiedDiff } from '../src/lib/diff.js';
import { fingerprint } from '../src/lib/util.js';

const META = {
  number: 7,
  title: 'feat: 演示',
  user: { login: 'lin.wei' },
  head: { ref: 'feat/demo', sha: 'head123' },
  base: { ref: 'main', sha: 'base123' },
  body: '演示 PR',
  html_url: 'https://github.com/acme/shop/pull/7',
};

function res(status, body, raw = false) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (raw ? String(body) : JSON.stringify(body)),
  };
}

function fakeFetch({ diff, reviewStatus = 200, contents = null, throwOnDiff = false, meta = META }) {
  const calls = [];
  const patches = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.includes('/contents/')) return res(contents ? 200 : 404, contents ?? { message: 'Not Found' });
    if (/\/pulls\/7$/.test(url)) {
      if (opts.method === 'PATCH') {
        patches.push(JSON.parse(opts.body));
        return res(200, {});
      }
      if (String(opts.headers?.accept ?? '').includes('diff')) {
        if (throwOnDiff) throw new Error('network down');
        return res(200, diff, true);
      }
      return res(200, meta);
    }
    if (url.endsWith('/reviews')) return res(reviewStatus, reviewStatus === 200 ? { id: 1 } : { message: 'Forbidden' });
    return res(404, {});
  };
  fn.calls = calls;
  fn.patches = patches;
  return fn;
}

function makeEnv({ eventName = 'pull_request', extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prguard-'));
  const eventPath = join(dir, 'event.json');
  const payload = { pull_request: { number: 7 } };
  writeFileSync(eventPath, JSON.stringify(payload));
  const outputPath = join(dir, 'out.txt');
  writeFileSync(outputPath, '');
  return {
    env: {
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_TOKEN: 'ghs_fake',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_SHA: 'head123',
      GITHUB_OUTPUT: outputPath,
      ...extra,
    },
    outputPath,
  };
}

test('阻断 PR：job 退出码 1，评论以 COMMENT 提交，输出写入 GITHUB_OUTPUT', async () => {
  const { env, outputPath } = makeEnv();
  const fetchImpl = fakeFetch({ diff: fixtureById(1042).diff });

  const result = await runAction({ env, fetchImpl, log: () => {} });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.decision.status, 'block');
  assert.equal(result.commentPosted, true);

  const reviewCall = fetchImpl.calls.find((c) => c.url.endsWith('/reviews'));
  assert.ok(reviewCall, '应该发一次 review');
  assert.ok(fetchImpl.calls.some((c) => c.url.includes('/pulls/7/comments')), '应该读取历史评论做去重');
  const body = JSON.parse(reviewCall.opts.body);
  assert.equal(body.event, 'COMMENT');
  assert.equal(body.commit_id, 'head123');
  assert.ok(body.comments.length > 0 && body.comments.length <= 8);
  assert.ok(body.comments.every((c) => c.side === 'RIGHT' && c.path && c.line > 0));
  assert.match(body.body, /PR Guard/);
  assert.match(body.body, /BLOCK/);

  const outputs = readFileSync(outputPath, 'utf8');
  assert.match(outputs, /decision=block/);
  assert.match(outputs, /exit_code=1/);
});

test('干净 PR：退出码 0，不发评论', async () => {
  const { env } = makeEnv();
  const diff = [
    'diff --git a/tests/a.test.js b/tests/a.test.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/tests/a.test.js',
    '@@ -0,0 +1,2 @@',
    "+import test from 'node:test';",
    "+test('x', () => {});",
  ].join('\n');
  const fetchImpl = fakeFetch({ diff });

  const result = await runAction({ env, fetchImpl, log: () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.decision.status, 'pass');
  assert.equal(result.commentPosted, false);
  assert.equal(fetchImpl.calls.filter((c) => c.url.endsWith('/reviews')).length, 0);
});

test('fork PR 无法发评论（403）时不崩，门禁仍靠退出码生效', async () => {
  const { env } = makeEnv();
  const fetchImpl = fakeFetch({ diff: fixtureById(1042).diff, reviewStatus: 403 });

  const result = await runAction({ env, fetchImpl, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.equal(result.commentPosted, false);
  assert.equal(result.report.decision.status, 'block');
});

test('接入层报错：默认放行，on_error=fail 时阻断', async () => {
  const pass = makeEnv();
  const r1 = await runAction({ env: pass.env, fetchImpl: fakeFetch({ diff: '', throwOnDiff: true }), log: () => {} });
  assert.equal(r1.exitCode, 0);
  assert.match(r1.error, /network down/);

  const strict = makeEnv({ extra: { INPUT_ON_ERROR: 'fail' } });
  const r2 = await runAction({ env: strict.env, fetchImpl: fakeFetch({ diff: '', throwOnDiff: true }), log: () => {} });
  assert.equal(r2.exitCode, 1);
});

test('仓库里的 .pr-guard/suppressions.json 会被当作豁免基线', async () => {
  const pr = fixtureById(1045);
  const files = parseUnifiedDiff(pr.diff);
  const line = files[0].added.find((l) => /rejectUnauthorized/.test(l.text));
  const fp = fingerprint('SEC-TLS-VERIFY-OFF', files[0].path, line.text);
  const contents = {
    content: Buffer.from(
      JSON.stringify([
        {
          fingerprint: fp,
          ruleId: 'SEC-TLS-VERIFY-OFF',
          file: files[0].path,
          owner: 'wang.lei',
          reason: '联调证书三天后更换',
          expiresAt: new Date(Date.now() + 3 * 86400000).toISOString(),
        },
      ]),
    ).toString('base64'),
  };

  const { env } = makeEnv();
  const result = await runAction({ env, fetchImpl: fakeFetch({ diff: pr.diff, contents }), log: () => {} });

  assert.equal(result.report.decision.status, 'warn');
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.waived.length, 1);
});

test('非 pull_request 事件直接跳过', async () => {
  const { env } = makeEnv({ eventName: 'push' });
  const result = await runAction({ env, fetchImpl: fakeFetch({ diff: '' }), log: () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(result.skipped, true);
});

test('缺少 GITHUB_TOKEN 属于配置错误，必须显式失败（不能被 on_error 吞掉）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prguard-'));
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }));

  const result = await runAction({
    env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: 'a/b' },
    fetchImpl: fakeFetch({ diff: '' }),
    log: () => {},
  });

  assert.equal(result.exitCode, 1);
  assert.match(result.error, /GITHUB_TOKEN/);
});

test('PR 正文为空时自动填写描述；已有正文时只给建议、不覆盖', async () => {
  const empty = makeEnv();
  const f1 = fakeFetch({ diff: fixtureById(1042).diff, meta: { ...META, body: '' } });
  const r1 = await runAction({ env: empty.env, fetchImpl: f1, log: () => {} });

  assert.equal(r1.descriptionUpdated, true);
  assert.equal(f1.patches.length, 1);
  assert.match(f1.patches[0].body, /变更摘要/);
  assert.match(f1.patches[0].body, /pr-guard:description/);

  const f2 = fakeFetch({ diff: fixtureById(1042).diff }); // META.body 有内容
  const r2 = await runAction({ env: makeEnv().env, fetchImpl: f2, log: () => {} });

  assert.equal(r2.descriptionUpdated, false);
  assert.equal(f2.patches.length, 0);
  const review = JSON.parse(f2.calls.find((c) => c.url.endsWith('/reviews')).opts.body);
  assert.match(review.body, /建议的 PR 描述/);
});

test('正文是上次自动生成的（带标记）时，会覆盖更新而不是跳过', async () => {
  const fetchImpl = fakeFetch({
    diff: fixtureById(1042).diff,
    meta: { ...META, body: '<!-- pr-guard:description -->\n## 旧描述\n已经过期' },
  });
  const result = await runAction({ env: makeEnv().env, fetchImpl, log: () => {} });

  assert.equal(result.descriptionUpdated, true);
  assert.equal(fetchImpl.patches.length, 1);
  assert.match(fetchImpl.patches[0].body, /变更摘要/);
});

test('行内评论去重：已发过的指纹不再重复发，汇总仍更新', () => {
  const report = {
    pr: { headSha: 'sha' },
    decision: { status: 'warn', reason: '仅建议' },
    channels: {
      deterministic: { findings: [], status: 'pass' },
      ai: {
        status: 'ok',
        findings: [
          { anchor: 'line', file: 'a.js', line: 3, severity: 'low', title: 't1', why: 'w', fix: 'f', confidence: 0.5, ruleId: 'AI-REVIEW', fingerprint: 'aaaaaaaaaaaa' },
          { anchor: 'line', file: 'a.js', line: 5, severity: 'low', title: 't2', why: 'w', fix: 'f', confidence: 0.5, ruleId: 'AI-REVIEW', fingerprint: 'bbbbbbbbbbbb' },
        ],
        degradedReason: null,
      },
    },
    waived: [],
    metrics: { gateLatencyMs: 1, aiLatencyMs: 2 },
  };

  const review = buildReview(report, { existingFingerprints: new Set(['aaaaaaaaaaaa']) });
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].line, 5);
  assert.match(review.comments[0].body, /pr-guard:fp:bbbbbbbbbbbb/);
  assert.match(review.body, /以此为准/);
});

test('会把结论写成 check annotations', async () => {
  const base = fakeFetch({ diff: fixtureById(1042).diff });
  const checkBodies = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/check-runs')) {
      checkBodies.push(JSON.parse(opts.body));
      return { ok: true, status: 200, text: async () => '{}' };
    }
    return base(url, opts);
  };

  const result = await runAction({ env: makeEnv().env, fetchImpl, log: () => {} });

  assert.equal(result.annotationsPosted, true);
  assert.equal(checkBodies.length, 1);
  const annotations = checkBodies[0].output.annotations;
  assert.ok(annotations.length >= 2);
  assert.equal(annotations[0].annotation_level, 'failure');
  assert.equal(annotations[0].path, 'src/export/orders.js');
});

test('状态评论：区分新增/仍存在/已修复，且带机器可读标记', async () => {
  const report = await analyzePr(fixtureById(1042), { aiMode: 'down' });
  const prev = [
    { fingerprint: 'deadbeef', ruleId: 'SEC-TLS-VERIFY-OFF', file: 'src/api/client.js', line: 11, title: '关闭 TLS 证书校验' },
  ];
  const body = buildStatusComment(report, prev);

  assert.match(body, /PR Guard 状态 · BLOCK/);
  assert.match(body, /已修复 · 1/);
  assert.match(body, /关闭 TLS 证书校验/);
  assert.match(body, /以本条为准/);
  assert.match(body, /pr-guard:data:/);

  const firstRun = buildStatusComment(report, []);
  assert.match(firstRun, /当前问题/);
});

test('buildReview 不会把文件级建议塞成行内评论', () => {
  const review = buildReview(
    {
      pr: { headSha: 'sha' },
      decision: { status: 'warn', reason: '仅建议' },
      channels: {
        deterministic: { findings: [], status: 'pass' },
        ai: {
          status: 'ok',
          findings: [
            { anchor: 'file', file: 'a.js', line: 1, severity: 'medium', title: '缺测试', why: 'w', fix: 'f', confidence: 0.7, ruleId: 'AI-REVIEW' },
            { anchor: 'line', file: 'a.js', line: 3, severity: 'low', title: '日志', why: 'w', fix: 'f', confidence: 0.8, ruleId: 'AI-REVIEW' },
          ],
          degradedReason: null,
        },
      },
      waived: [],
      metrics: { gateLatencyMs: 1, aiLatencyMs: 2 },
    },
    { model: 'mock' },
  );
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].line, 3);
  assert.match(review.body, /缺测试/);
});
