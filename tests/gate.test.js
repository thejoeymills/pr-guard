import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePr } from '../src/lib/analyze.js';
import { decide } from '../src/lib/policy.js';
import { fixtureById } from '../src/fixtures/prs.js';
import { makeSuppression } from '../src/lib/suppress.js';

const analyze = (id, options = {}) => analyzePr(fixtureById(id), options);

const cleanPr = {
  id: 't-clean',
  number: 9001,
  title: 'test: 只加测试',
  author: 'qa',
  branch: 'test/only',
  base: 'main',
  diff: [
    'diff --git a/tests/a.test.js b/tests/a.test.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/tests/a.test.js',
    '@@ -0,0 +1,2 @@',
    "+import test from 'node:test';",
    "+test('x', () => {});",
  ].join('\n'),
};

test('密钥 / SQL 拼接 / 依赖漏洞 → 阻断，退出码 1', async () => {
  const report = await analyze(1042);
  assert.equal(report.decision.status, 'block');
  assert.equal(report.decision.exitCode, 1);
  const rules = report.channels.deterministic.findings.map((f) => f.ruleId);
  assert.ok(rules.includes('SEC-AWS-AKID'));
  assert.ok(rules.includes('SEC-SQL-CONCAT'));

  const dep = await analyze(1043);
  assert.equal(dep.decision.status, 'block');
  assert.match(dep.decision.blocking[0].title, /lodash/);
});

test('AI 故障时门禁结论不变，且标记降级', async () => {
  const normal = await analyze(1042);
  const degraded = await analyze(1042, { aiMode: 'down' });

  assert.equal(degraded.decision.status, normal.decision.status);
  assert.equal(degraded.decision.exitCode, 1);
  assert.equal(degraded.channels.ai.status, 'degraded');
  assert.equal(degraded.channels.ai.findings.length, 0);
  assert.match(degraded.channels.ai.degradedReason, /不可用|降级/);
});

test('AI 服务挂了，干净 PR 仍然可以合并', async () => {
  const report = await analyzePr(cleanPr, { aiMode: 'down' });
  assert.equal(report.decision.status, 'pass');
  assert.equal(report.decision.exitCode, 0);
});

test('只有中低风险 / AI 建议时是 warn，不阻断', async () => {
  const report = await analyze(1044);
  assert.equal(report.decision.status, 'warn');
  assert.equal(report.decision.exitCode, 0);
  assert.equal(report.decision.blocking.length, 0);
  assert.ok(report.channels.deterministic.findings.every((f) => f.severity !== 'high'));
});

test('AI 无论给什么 severity 都不能阻断（策略层兜底）', () => {
  const decision = decide({
    deterministic: [],
    ai: { status: 'ok', findings: [{ severity: 'critical', blocking: true, file: 'a.js', line: 1 }] },
  });
  assert.equal(decision.status, 'warn');
  assert.equal(decision.exitCode, 0);
  assert.equal(decision.blocking.length, 0);
});

test('被移除的行不参与扫描', async () => {
  const pr = {
    ...cleanPr,
    id: 't-removed',
    diff: [
      'diff --git a/src/x.js b/src/x.js',
      '--- a/src/x.js',
      '+++ b/src/x.js',
      '@@ -1,2 +1,1 @@',
      "-const KEY = 'AKIA4TQ7Z2M9XKPLW3VN';",
      ' const ok = true;',
    ].join('\n'),
  };
  const report = await analyzePr(pr, { aiMode: 'down' });
  assert.equal(report.channels.deterministic.findings.length, 0);
  assert.equal(report.decision.status, 'pass');
});

test('豁免：带责任人和到期时间才生效，过期自动恢复阻断', async () => {
  const first = await analyze(1045);
  const blocking = first.decision.blocking[0];
  assert.equal(blocking.ruleId, 'SEC-TLS-VERIFY-OFF');

  const waiver = makeSuppression(blocking, { owner: 'wang.lei', reason: '联调环境证书 3 天内更换', days: 3 });

  const waived = await analyze(1045, { suppressions: [waiver] });
  assert.equal(waived.decision.status, 'warn');
  assert.equal(waived.decision.exitCode, 0);
  assert.equal(waived.waived.length, 1);
  assert.equal(waived.waived[0].waiver.owner, 'wang.lei');

  const expired = await analyze(1045, {
    suppressions: [waiver],
    now: new Date(Date.now() + 10 * 86400000),
  });
  assert.equal(expired.decision.status, 'block');
  assert.equal(expired.channels.deterministic.findings[0].suppressionExpired, true);
});

test('报告里不出现密钥原文（避免二次泄露）', async () => {
  const report = await analyze(1042);
  const json = JSON.stringify(report);
  assert.ok(!json.includes('AKIA4TQ7Z2M9XKPLW3VN'), '报告泄露了密钥原文');
  assert.match(report.channels.deterministic.findings[0].evidence, /\*/);
});

test('文件超过 400 行：AI 提示词截断但不影响确定性扫描', async () => {
  const lines = Array.from({ length: 401 }, (_, i) => `const v${i} = ${i};`);
  lines[400] = "const LEAK = 'AKIA4TQ7Z2M9XKPLW3VN';"; // 第 401 行，超出 AI 的 400 行上限
  const diff = [
    'diff --git a/src/big.js b/src/big.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/big.js',
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');

  const report = await analyzePr({ ...cleanPr, id: 't-big', diff }, { aiMode: 'down' });

  assert.deepEqual(report.channels.ai.truncated, ['src/big.js']);
  assert.equal(report.decision.status, 'block', '第 401 行的密钥仍然要被确定性扫描抓到');
  assert.equal(report.channels.deterministic.findings[0].line, 401);
});

test('报告区分两个通道的耗时，证明 AI 不参与判定', async () => {
  const report = await analyze(1042);
  assert.equal(typeof report.metrics.gateLatencyMs, 'number');
  assert.equal(typeof report.metrics.aiLatencyMs, 'number');
  assert.equal(report.channels.ai.canBlock, false);
  assert.equal(report.channels.deterministic.canBlock, true);
});
