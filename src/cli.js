#!/usr/bin/env node
/**
 * CI 用法：
 *   node src/cli.js 1042                 # 人类可读
 *   node src/cli.js 1042 --json          # 输出报告 JSON
 *   node src/cli.js 1042 --ai down       # 演练 AI 故障
 *   node src/cli.js 1042 --fail-on warn  # 严格模式：warn 也返回非 0
 *
 * 退出码：0 = 可合并；1 = 被阻断（或严格模式下的 warn）。
 * 注意：AI 通道的任何状态都不会改变退出码。
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzePr } from './lib/analyze.js';
import { fixtureById } from './fixtures/prs.js';
import { SUPPRESSIONS_PATH } from './lib/paths.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--osv') args.osv = true;
    else if (a === '--ai') args.ai = argv[++i];
    else if (a === '--fail-on') args.failOn = argv[++i];
    else if (a === '--file') args.file = argv[++i];
    else if (a === '--gitleaks') args.gitleaks = argv[++i];
    else if (a === '--semgrep') args.semgrep = argv[++i];
    else if (a === '--rules') args.rules = argv[++i];
    else if (!a.startsWith('--')) args._.push(a);
  }
  return args;
}

function loadPr(args) {
  if (args.file) {
    const p = resolve(args.file);
    if (!existsSync(p)) throw new Error(`找不到文件：${p}`);
    return JSON.parse(readFileSync(p, 'utf8'));
  }
  const pr = fixtureById(args._[0] ?? '1042');
  if (!pr) throw new Error(`未知的演示 PR：${args._[0]}`);
  return pr;
}

function loadSuppressions() {
  if (!existsSync(SUPPRESSIONS_PATH)) return [];
  try {
    return JSON.parse(readFileSync(SUPPRESSIONS_PATH, 'utf8'));
  } catch {
    return [];
  }
}

const SEVERITY_MARK = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };

function printHuman(report) {
  const { pr, decision, channels, metrics } = report;
  const badge = { block: 'BLOCK', warn: 'WARN ', pass: 'PASS ' }[decision.status];
  console.log('');
  console.log(`━━ PR #${pr.number}  ${pr.title}`);
  console.log(`   作者 ${pr.author} · ${pr.branch} → ${pr.base} · +${pr.stats.added}/-${pr.stats.removed}，${pr.stats.filesChanged} 个文件`);
  console.log(`   ${badge}  ${decision.reason}`);
  console.log(`   退出码 ${decision.exitCode}（CI required check）`);
  console.log('');
  if (report.description?.text) {
    console.log(`   [PR 描述] ${report.description.source} · ${report.description.latencyMs}ms · 不参与判定`);
    console.log(
      report.description.text
        .split('\n')
        .filter((l) => !l.startsWith('<!--'))
        .slice(0, 14)
        .map((l) => `     ${l}`)
        .join('\n'),
    );
    console.log('');
  }
  console.log(`   [确定性通道] ${channels.deterministic.findings.length} 项 · ${metrics.gateLatencyMs}ms · 可阻断`);
  if (report.tools?.length) {
    console.log(`   外部工具：${report.tools.map((t) => `${t.tool} ${t.findings} 项（丢弃 ${t.dropped}）`).join('；')}`);
  }
  if (report.osv?.queried) {
    console.log(`   OSV：查询 ${report.osv.queried} 个依赖${report.osv.errors.length ? `，失败 ${report.osv.errors.length}` : ''}`);
  }
  for (const f of channels.deterministic.findings) {
    console.log(`     ${SEVERITY_MARK[f.severity] ?? '·'} ${f.severity.toUpperCase().padEnd(8)} ${f.ruleId.padEnd(22)} ${f.file}:${f.line}`);
    console.log(`       ${f.title}`);
    if (f.evidence) console.log(`       证据: ${f.evidence}`);
  }
  console.log('');
  console.log(`   [AI 通道] ${channels.ai.findings.length} 条建议 · ${metrics.aiLatencyMs}ms · ${channels.ai.status} · 不可阻断`);
  if (channels.ai.degradedReason) console.log(`     ! ${channels.ai.degradedReason}`);
  for (const f of channels.ai.findings) {
    console.log(`     · ${f.severity.padEnd(6)} ${(f.confidence * 100).toFixed(0).padStart(3)}% ${f.file}:${f.line} ${f.title}`);
  }
  if (report.waived.length) {
    console.log('');
    console.log(`   [已豁免] ${report.waived.length} 项（有责任人和到期时间）`);
    for (const w of report.waived) {
      console.log(`     ~ ${w.ruleId} ${w.file}:${w.line} — ${w.waiver.owner} 到期 ${w.waiver.expiresAt.slice(0, 10)}`);
    }
  }
  if (channels.ai.dropped.length) {
    console.log('');
    console.log(`   [AI 输出被拦截] ${channels.ai.dropped.length} 条：${[...new Set(channels.ai.dropped.map((d) => d.reason))].join(', ')}`);
  }
  if (report.ignored?.length) {
    console.log('');
    console.log(`   [行内忽略] ${report.ignored.length} 项（代码里写了 pr-guard-ignore）`);
  }
  console.log('');
}

const args = parseArgs(process.argv.slice(2));
try {
  const pr = loadPr(args);

  const toolReports = [];
  for (const [tool, path] of [
    ['gitleaks', args.gitleaks],
    ['semgrep', args.semgrep],
  ]) {
    if (!path) continue;
    toolReports.push({ tool, payload: JSON.parse(readFileSync(resolve(path), 'utf8')) });
  }

  const customRules = args.rules ? JSON.parse(readFileSync(resolve(args.rules), 'utf8')) : [];

  const report = await analyzePr(pr, {
    aiMode: args.ai ?? 'normal',
    suppressions: loadSuppressions(),
    toolReports,
    customRules,
    osv: Boolean(args.osv),
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHuman(report);
  }

  if (args.failOn === 'warn') {
    process.exit(report.decision.status === 'pass' ? 0 : 1);
  }
  process.exit(report.decision.exitCode);
} catch (err) {
  console.error(`pr-guard: ${err.message}`);
  process.exit(2);
}
