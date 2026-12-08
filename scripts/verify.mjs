#!/usr/bin/env node
/**
 * 一条命令验证「核心约束」是否真的成立。
 * 不依赖网络、不依赖模型：跑的是真实的 analyzePr()，只是数据来自 fixtures。
 */

import { analyzePr } from '../src/lib/analyze.js';
import { fixtureById } from '../src/fixtures/prs.js';

const CASES = [
  { id: 1042, mode: 'normal', decision: 'block', exit: 1, note: '密钥 + SQL 拼接' },
  { id: 1042, mode: 'down', decision: 'block', exit: 1, note: 'AI 故障，结论必须不变' },
  { id: 1043, mode: 'normal', decision: 'block', exit: 1, note: '漏洞依赖' },
  { id: 1044, mode: 'normal', decision: 'warn', exit: 0, note: '只有中风险 → 可合并' },
  { id: 1044, mode: 'noisy', decision: 'warn', exit: 0, droppedMin: 2, note: '注入误报 + 幻觉输出' },
  { id: 1045, mode: 'normal', decision: 'block', exit: 1, note: '关闭 TLS 校验' },
];

let failed = 0;
console.log('');
console.log('PR Guard 约束自检');
console.log('─'.repeat(76));

for (const c of CASES) {
  const report = await analyzePr(fixtureById(c.id), { aiMode: c.mode });

  const checks = [
    ['结论', report.decision.status === c.decision, `${report.decision.status} (期望 ${c.decision})`],
    ['退出码', report.decision.exitCode === c.exit, `${report.decision.exitCode} (期望 ${c.exit})`],
    [
      'AI 不能阻断',
      report.channels.ai.findings.every((f) => f.blocking === false && ['info', 'low', 'medium'].includes(f.severity)),
      '全部 blocking=false 且 severity ≤ medium',
    ],
  ];
  if (c.droppedMin) {
    checks.push(['守卫拦截', report.metrics.aiDropped >= c.droppedMin, `${report.metrics.aiDropped} 条被拦截`]);
  }
  if (c.mode === 'down') {
    checks.push(['降级标记', report.channels.ai.status === 'degraded', report.channels.ai.status]);
  }

  const ok = checks.every(([, pass]) => pass);
  if (!ok) failed += 1;

  console.log(`${ok ? '✓' : '✗'} #${c.id} [${c.mode}] ${c.note}`);
  console.log(
    `   门禁 ${String(report.metrics.gateLatencyMs).padStart(3)}ms · AI ${String(report.metrics.aiLatencyMs).padStart(3)}ms` +
      ` · 确定性 ${report.metrics.deterministic} · AI ${report.metrics.ai} · 拦截 ${report.metrics.aiDropped}`,
  );
  for (const [name, pass, detail] of checks) {
    if (!pass) console.log(`   ✗ ${name}: ${detail}`);
  }
}

console.log('─'.repeat(76));
console.log(failed === 0 ? `全部 ${CASES.length} 组场景通过` : `${failed} 组场景失败`);
console.log('');

process.exit(failed === 0 ? 0 : 1);
