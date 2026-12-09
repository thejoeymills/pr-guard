import test from 'node:test';
import assert from 'node:assert/strict';
import { planPrompt, estimateTokens, resolveBudget } from '../src/lib/budget.js';
import { normalizeGitleaks, normalizeSemgrep, keepOnlyAddedLines } from '../src/scanners/tools.js';
import { scanOsv } from '../src/scanners/osv.js';
import { analyzePr } from '../src/lib/analyze.js';
import { parseUnifiedDiff } from '../src/lib/diff.js';
import { buildUserPrompt } from '../src/ai/provider.js';

const mkPr = (diff) => ({ id: 't', number: 1, title: 't', author: 'a', branch: 'b', base: 'main', diff });

const newFile = (path, lines) =>
  [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');

test('token 估算：CJK 按 1 字符/token，代码按 3.5 字符/token', () => {
  assert.equal(estimateTokens('中文五个字'), 5);
  assert.equal(estimateTokens('abcdefghijklmno'), Math.ceil(15 / 3.5));
});

test('风险排序：确定性命中的文件排在最前面', () => {
  const files = [
    { path: 'a.js', added: [{ line: 1, text: 'x' }], addedCount: 1, removedCount: 0 },
    { path: 'b.js', added: [{ line: 1, text: 'y' }], addedCount: 1, removedCount: 0 },
  ];
  const plan = planPrompt(files, { riskFiles: new Set(['b.js']) });
  assert.equal(plan.included[0].path, 'b.js');
});

test('分层预算：大 PR 只对高风险文件逐行，其余给文件级摘要', () => {
  const big = Array.from({ length: 301 }, (_, i) => ({ line: i + 1, text: `line ${i}` }));
  const files = [
    { path: 'risky.js', added: big, addedCount: 301, removedCount: 0 },
    { path: 'other.js', added: [{ line: 1, text: 'ok' }], addedCount: 1, removedCount: 0 },
  ];
  const plan = planPrompt(files, { riskFiles: new Set(['risky.js']) });
  assert.equal(plan.mode, 'tiered');
  const risky = plan.included.find((f) => f.path === 'risky.js');
  const other = plan.included.find((f) => f.path === 'other.js');
  assert.equal(risky.mode, 'lines');
  assert.equal(other.mode, 'summary');
});

test('预留输出：可用预算 = 上下文 - 输出预留 - 缓冲', () => {
  const files = [{ path: 'a.js', added: [{ line: 1, text: 'x'.repeat(6000) }], addedCount: 1, removedCount: 0 }];
  const plan = planPrompt(files, {
    budget: { ...resolveBudget(), contextTokens: 3000, reserveOutput: 1500, safety: 100 },
  });
  assert.equal(plan.maxTokens, 1400);
  assert.equal(plan.included.length, 0);
  assert.deepEqual(plan.truncated, ['a.js']);
});

test('gitleaks 报告归一化：字段映射 + 密钥打码', () => {
  const findings = normalizeGitleaks([
    { RuleID: 'aws-access-token', File: './src/a.js', StartLine: 3, Secret: 'AKIA4TQ7Z2M9XKPLW3VN', Description: 'AWS' },
  ]);
  assert.equal(findings[0].ruleId, 'GITLEAKS:aws-access-token');
  assert.equal(findings[0].category, 'secret');
  assert.equal(findings[0].blocking, true);
  assert.equal(findings[0].file, 'src/a.js');
  assert.ok(!findings[0].evidence.includes('AKIA4TQ7Z2M9XKPLW3VN'), '证据里不能出现明文');
});

test('semgrep 报告归一化：ERROR 可阻断，WARNING 只提示', () => {
  const findings = normalizeSemgrep({
    results: [
      { check_id: 'rules.sql-injection', path: 'src/a.js', start: { line: 5 }, extra: { severity: 'ERROR', message: 'SQL 注入', lines: 'x' } },
      { check_id: 'rules.naming', path: 'src/a.js', start: { line: 9 }, extra: { severity: 'WARNING', message: '命名', lines: 'y' } },
    ],
  });
  assert.equal(findings[0].severity, 'high');
  assert.equal(findings[0].blocking, true);
  assert.equal(findings[1].severity, 'medium');
  assert.equal(findings[1].blocking, false);
});

test('工具结果只保留落在新增行上的部分', () => {
  const files = [{ path: 'src/a.js', added: [{ line: 5, text: 'x' }] }];
  const { kept, dropped } = keepOnlyAddedLines(
    [
      { file: 'src/a.js', line: 5, ruleId: 'X' },
      { file: 'src/a.js', line: 6, ruleId: 'Y' },
      { file: 'src/b.js', line: 1, ruleId: 'Z' },
    ],
    files,
  );
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 2);
});

test('接入 gitleaks 报告后可以阻断 PR', async () => {
  const diff = newFile('src/a.js', ['const k = 1;']);
  const report = await analyzePr(mkPr(diff), {
    aiMode: 'down',
    toolReports: [
      {
        tool: 'gitleaks',
        payload: [{ RuleID: 'aws', File: 'src/a.js', StartLine: 1, Secret: 'AKIA4TQ7Z2M9XKPLW3VN' }],
      },
    ],
  });
  assert.equal(report.decision.status, 'block');
  assert.equal(report.tools[0].tool, 'gitleaks');
  assert.equal(report.tools[0].findings, 1);
});

test('OSV：命中高危漏洞即阻断，查询失败不影响结论', async () => {
  const diff = newFile('package.json', ['   "left-pad": "1.0.0",']);
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.package.name === 'left-pad') {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({
          vulns: [{ id: 'GHSA-test', summary: '原型污染', database_specific: { severity: 'HIGH' }, aliases: ['CVE-2024-0001'] }],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ vulns: [] }) };
  };

  const report = await analyzePr(mkPr(diff), { aiMode: 'down', osv: true, osvOptions: { fetchImpl } });
  assert.equal(report.osv.queried, 1);
  assert.ok(report.channels.deterministic.findings.some((f) => f.ruleId.startsWith('OSV:')));
  assert.equal(report.decision.status, 'block');

  const failing = async () => {
    throw new Error('network down');
  };
  const diff2 = newFile('package.json', ['   "no-cache-pkg": "9.9.9",']);
  const report2 = await analyzePr(mkPr(diff2), { aiMode: 'down', osv: true, osvOptions: { fetchImpl: failing } });
  assert.equal(report2.osv.errors.length, 1);
  assert.equal(report2.decision.status, 'pass', 'OSV 失败不应阻断 PR');
});

test('业务规则：命中即产生 finding 并可阻断', async () => {
  const diff = newFile('src/pay.js', ["import { pay } from 'pay-sdk';"]);
  const customRules = [
    { id: 'BIZ-001', title: '禁止直连支付 SDK', pattern: "from ['\"]pay-sdk['\"]", severity: 'high', blocking: true },
  ];
  const report = await analyzePr(mkPr(diff), { aiMode: 'down', customRules });
  assert.equal(report.decision.status, 'block');
  assert.equal(report.channels.deterministic.findings[0].ruleId, 'BIZ-001');
  assert.equal(report.customRules.configured, 1);
});

test('非法业务规则被跳过并记录错误，不影响其他规则', async () => {
  const diff = newFile('src/a.js', ['const x = 1;']);
  const report = await analyzePr(mkPr(diff), {
    aiMode: 'down',
    customRules: [{ id: 'BAD', title: '坏正则', pattern: '(' }],
  });
  assert.equal(report.customRules.errors.length, 1);
  assert.equal(report.decision.status, 'pass');
});

test('hunk 上下文会进入提示词，新增行用 + 标记', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,3 +1,4 @@',
    ' const before = 1;',
    '+const added = 2;',
    ' const after = 3;',
  ].join('\n');

  const files = parseUnifiedDiff(diff);
  assert.equal(files[0].context.length, 2);

  const prompt = buildUserPrompt({ pr: { title: 't', author: 'a' }, files, deterministic: [] });
  assert.match(prompt, /\+ 2: const added = 2;/);
  assert.match(prompt, / {2}1: const before = 1;/);
});

test('行内 pr-guard-ignore 可以让命中的问题被忽略', async () => {
  const diff = newFile('src/a.js', [
    "const password = 'pr0d-Pa55w0rd-2026'; // pr-guard-ignore 测试夹具",
  ]);
  const report = await analyzePr(mkPr(diff), { aiMode: 'down' });
  assert.equal(report.decision.status, 'pass');
  assert.equal(report.ignored.length, 1);
  assert.equal(report.ignored[0].channel, 'deterministic');
});

test('scanOsv 对同一个包做缓存，不重复请求', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ vulns: [] }) };
  };
  const files = [
    {
      path: 'package.json',
      added: [{ line: 1, text: '   "cache-test-pkg": "2.0.0",' }],
    },
  ];
  await scanOsv(files, { fetchImpl });
  await scanOsv(files, { fetchImpl });
  assert.equal(calls, 1);
});
