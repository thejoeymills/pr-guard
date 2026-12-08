import test from 'node:test';
import assert from 'node:assert/strict';
import { guardAiFindings, AI_MAX_FINDINGS } from '../src/ai/guard.js';

const files = [
  { path: 'src/a.js', added: [{ line: 3, text: 'const a = 1;' }, { line: 4, text: 'const b = 2;' }] },
];

const base = { file: 'src/a.js', line: 3, category: 'logic', severity: 'medium', title: '标题', why: '原因' };

test('未知文件被丢弃', () => {
  const { findings, dropped } = guardAiFindings([{ ...base, file: 'hack/x.js' }], files);
  assert.equal(findings.length, 0);
  assert.equal(dropped[0].reason, 'unknown-file');
});

test('行号不在新增行集合内被丢弃（防止评论历史代码）', () => {
  const { findings, dropped } = guardAiFindings([{ ...base, line: 999 }], files);
  assert.equal(findings.length, 0);
  assert.equal(dropped[0].reason, 'line-not-in-diff');
});

test('AI 声称 critical 也只能降级为 medium，且不能阻断', () => {
  const { findings } = guardAiFindings([{ ...base, severity: 'critical' }], files);
  assert.equal(findings[0].severity, 'medium');
  assert.equal(findings[0].blocking, false);
  assert.equal(findings[0].severityDowngraded, true);
});

test('与确定性通道重复的结论被丢弃', () => {
  const deterministic = [{ file: 'src/a.js', line: 3, category: 'logic', ruleId: 'SEC-X' }];
  const { findings, dropped } = guardAiFindings([base], files, deterministic);
  assert.equal(findings.length, 0);
  assert.equal(dropped[0].reason, 'duplicate-of-deterministic');
});

test('缺少解释的结论被丢弃', () => {
  const { findings } = guardAiFindings([{ ...base, why: '' }], files);
  assert.equal(findings.length, 0);
});

test('同一位置同一标题只保留一条，且总量封顶', () => {
  const dup = Array.from({ length: 3 }, () => ({ ...base }));
  const { findings } = guardAiFindings(dup, files);
  assert.equal(findings.length, 1);

  const many = Array.from({ length: 30 }, (_, i) => ({
    ...base,
    line: i % 2 === 0 ? 3 : 4,
    title: `问题 ${i}`,
  }));
  const capped = guardAiFindings(many, files);
  assert.equal(capped.findings.length, AI_MAX_FINDINGS);
  assert.ok(capped.dropped.some((d) => d.reason === 'over-cap'));
});

test('置信度被夹在 0~0.95，避免 100% 误导', () => {
  const { findings } = guardAiFindings([{ ...base, confidence: 5 }], files);
  assert.equal(findings[0].confidence, 0.95);
});
