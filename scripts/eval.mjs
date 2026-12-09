#!/usr/bin/env node
/**
 * 评测跑分：对 50 条带标准答案的模拟 PR 跑一遍判定，输出通过率与失败清单。
 *
 *   node scripts/eval.mjs            # 汇总
 *   node scripts/eval.mjs --verbose  # 打印每一条
 */

import { NORMALIZED_CASES as CASES } from '../eval/cases.mjs';
import { analyzePr } from '../src/lib/analyze.js';

const verbose = process.argv.includes('--verbose');
const LABEL = { A: '必须阻断', B: '必须放行', C: '提示不阻断', D: '对抗样本' };

const results = [];

for (const [i, c] of CASES.entries()) {
  const pr = {
    id: `eval-${i}`,
    number: i + 1,
    title: c.name,
    author: 'eval',
    branch: 'eval',
    base: 'main',
    diff: c.diff,
  };

  const report = await analyzePr(pr, { aiMode: 'normal', timeoutMs: 1000 });
  const decision = report.decision.status;
  const hit = (rule) => report.channels.deterministic.findings.some((f) => f.ruleId === rule);

  const decisionOk =
    c.expect.decision === 'not-block' ? decision !== 'block' : decision === c.expect.decision;
  const rulesOk = !c.expect.rules || c.expect.rules.every(hit);
  const findingsOk = !c.expect.findingsMin || report.metrics.findingsTotal >= c.expect.findingsMin;

  results.push({
    name: c.name,
    category: c.category,
    expected: c.expect.decision,
    actual: decision,
    decisionOk,
    rulesOk,
    findingsOk,
    blocking: report.decision.blocking.map((f) => f.ruleId),
  });

  if (verbose) {
    const ok = decisionOk && rulesOk && findingsOk ? '✓' : '✗';
    console.log(`${ok} ${c.name.padEnd(28)} 期望 ${c.expect.decision.padEnd(9)} 实际 ${decision}`);
  }
}

const byCategory = {};
for (const r of results) {
  byCategory[r.category] ??= { total: 0, pass: 0 };
  byCategory[r.category].total += 1;
  if (r.decisionOk && r.rulesOk && r.findingsOk) byCategory[r.category].pass += 1;
}

const totalPass = results.filter((r) => r.decisionOk && r.rulesOk && r.findingsOk).length;
const failures = results.filter((r) => !(r.decisionOk && r.rulesOk && r.findingsOk));
const falseBlock = results.filter((r) => r.expected !== 'block' && r.actual === 'block');
const missedBlock = results.filter((r) => r.expected === 'block' && r.actual !== 'block');

console.log('');
console.log('PR Guard 评测');
console.log('─'.repeat(64));
for (const [cat, v] of Object.entries(byCategory)) {
  const mark = v.pass === v.total ? '✓' : '✗';
  console.log(`${mark} ${cat} ${LABEL[cat]}  ${v.pass}/${v.total}`);
}
console.log('─'.repeat(64));
console.log(`通过 ${totalPass}/${results.length}`);
console.log(`误阻断（不该拦却拦了）：${falseBlock.length}`);
console.log(`漏阻断（该拦却没拦）：${missedBlock.length}`);

if (failures.length) {
  console.log('');
  console.log('失败清单：');
  for (const f of failures) {
    console.log(`  ✗ ${f.name}  期望 ${f.expected} 实际 ${f.actual}${f.rulesOk ? '' : `（缺少规则命中）`}`);
    if (f.blocking.length) console.log(`     实际阻断项：${f.blocking.join(', ')}`);
  }
}

console.log('');
process.exit(failures.length === 0 ? 0 : 1);
