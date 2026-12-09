import test from 'node:test';
import assert from 'node:assert/strict';
import { splitChunks } from '../src/ai/index.js';
import { analyzePr } from '../src/lib/analyze.js';
import { loadLastReviewedSha } from '../src/action.js';

const mkPr = (diff) => ({ id: 't', number: 1, title: 't', author: 'a', branch: 'b', base: 'main', diff });

const file = (path, lines) =>
  [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');

test('分块：按 token 预算切组，且不超过 maxChunks', () => {
  const make = (n) => ({
    path: `f${n}.js`,
    added: Array.from({ length: 80 }, (_, i) => ({ line: i + 1, text: 'x'.repeat(200) })),
    addedCount: 80,
    context: [],
  });
  const files = [make(1), make(2), make(3), make(4)];
  const chunks = splitChunks(files, {
    maxChunks: 3,
    budget: { contextTokens: 4000, reserveOutput: 500, safety: 100, perFileLines: 400, tieredThreshold: 300, tieredFileThreshold: 10 },
  });
  assert.ok(chunks.length >= 1 && chunks.length <= 3);
  assert.ok(chunks.flat().length <= 4);
});

test('增量：门禁看全量，AI 只看增量 diff', async () => {
  const full = [
    file('src/a.js', ["const k = 'AKIA4TQ7Z2M9XKPLW3VN';"]),
    file('src/b.js', ["console.log('loaded');"]),
  ].join('\n');
  const incremental = file('src/b.js', ["console.log('loaded');"]);

  const report = await analyzePr(mkPr(full), { aiMode: 'normal', aiDiff: incremental });

  assert.equal(report.channels.ai.mode, 'incremental');
  assert.ok(report.channels.deterministic.findings.some((f) => f.ruleId === 'SEC-AWS-AKID'));
  assert.ok(report.channels.ai.findings.length > 0);
  assert.ok(report.channels.ai.findings.every((f) => f.file === 'src/b.js'));
});

test('增量：没有新改动时跳过 AI，但门禁仍然全量', async () => {
  const full = file('src/a.js', ["const k = 'AKIA4TQ7Z2M9XKPLW3VN';"]);
  const report = await analyzePr(mkPr(full), { aiMode: 'normal', aiDiff: '' });

  assert.equal(report.channels.ai.mode, 'skipped');
  assert.equal(report.channels.ai.findings.length, 0);
  assert.equal(report.decision.status, 'block');
});

test('从历史 review 里提取上次审到的 sha', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify([
        { body: '## PR Guard · BLOCK\n\n<!-- pr-guard:last-sha:aaaaaaa -->' },
        { body: '## PR Guard · WARN\n\n<!-- pr-guard:last-sha:bbbbbbb -->' },
      ]),
  });
  const sha = await loadLastReviewedSha(fetchImpl, 't', 'o/r', 7, () => {});
  assert.equal(sha, 'bbbbbbb');
});
