import { parseUnifiedDiff, diffStats } from './diff.js';
import { scanSecrets } from '../scanners/secrets.js';
import { scanPatterns } from '../scanners/patterns.js';
import { scanDependencies } from '../scanners/deps.js';
import { runAiReview } from '../ai/index.js';
import { generateDescription } from '../ai/describe.js';
import { decide, POLICY } from './policy.js';
import { applySuppressions } from './suppress.js';
import { fingerprint, nowMs } from './util.js';

/**
 * 一次完整评审 = 确定性门禁 + AI 建议通道。
 *
 * 两个通道并行跑、分别计时，报告里分开列账：
 * 这样能直接回答「AI 到底有没有拖慢合并」——判定只依赖确定性通道的耗时。
 */
export async function analyzePr(pr, options = {}) {
  const {
    aiMode = 'normal',
    suppressions = [],
    provider = null,
    timeoutMs = POLICY.aiTimeoutMs,
    includeDiff = false,
    now = new Date(),
  } = options;

  const files = parseUnifiedDiff(pr.diff);
  const codeIndex = new Map();
  for (const f of files) for (const l of f.added) codeIndex.set(`${f.path}:${l.line}`, l.text);

  const fpFor = (f) => {
    const code = codeIndex.get(`${f.file}:${f.line}`) ?? '';
    return f.channel === 'ai'
      ? fingerprint(`${f.ruleId}:${f.category}`, f.file, `${code}|${f.title}`)
      : fingerprint(f.ruleId, f.file, code);
  };

  // ── 通道 A：确定性扫描（唯一有阻断权） ───────────────────────────
  const gateStart = nowMs();
  const rawDeterministic = [...scanSecrets(files), ...scanPatterns(files), ...scanDependencies(files)].map((f) => ({
    ...f,
    fingerprint: fpFor(f),
  }));
  const gateLatencyMs = nowMs() - gateStart;
  const det = applySuppressions(rawDeterministic, suppressions, now);

  // ── 通道 B：AI 建议（永远没有阻断权） ────────────────────────────
  const ai = await runAiReview({ pr, files, deterministic: det.active }, { mode: aiMode, provider, timeoutMs });
  const aiFindings = ai.findings.map((f) => ({ ...f, fingerprint: fpFor(f) }));
  const aiApplied = applySuppressions(aiFindings, suppressions, now);

  const aiChannel = { ...ai, findings: aiApplied.active };
  const decision = decide({ deterministic: det.active, ai: aiChannel });

  // ── PR 描述（只写文字，不参与任何判定） ────────────────────────────
  const description = await generateDescription({ pr, files }, { provider, timeoutMs });

  const waived = [...det.waived, ...aiApplied.waived];

  const report = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    pr: {
      id: pr.id,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      branch: pr.branch,
      base: pr.base,
      headSha: pr.headSha ?? null,
      url: pr.url ?? null,
      description: pr.description ?? '',
      stats: diffStats(files),
    },
    policy: { ...POLICY },
    channels: {
      deterministic: {
        status: det.active.some((f) => f.blocking) ? 'fail' : det.active.length ? 'warn' : 'pass',
        latencyMs: gateLatencyMs,
        findings: det.active,
        canBlock: true,
      },
      ai: {
        status: aiChannel.status,
        latencyMs: aiChannel.latencyMs,
        model: aiChannel.model,
        summary: aiChannel.summary,
        findings: aiChannel.findings,
        dropped: aiChannel.dropped,
        degradedReason: aiChannel.degradedReason,
        canBlock: false,
      },
    },
    decision,
    waived,
    description: {
      text: description.text,
      source: description.source,
      status: description.status,
      latencyMs: description.latencyMs,
    },
    metrics: {
      findingsTotal: det.active.length + aiChannel.findings.length,
      deterministic: det.active.length,
      ai: aiChannel.findings.length,
      waived: waived.length,
      aiDropped: aiChannel.dropped.length,
      blocking: decision.blocking.length,
      gateLatencyMs,
      aiLatencyMs: aiChannel.latencyMs,
      descriptionMs: description.latencyMs,
      totalLatencyMs: gateLatencyMs + aiChannel.latencyMs + description.latencyMs,
    },
    files: files.map((f) => ({
      path: f.path,
      previousPath: f.previousPath,
      status: f.status,
      addedCount: f.addedCount,
      removedCount: f.removedCount,
    })),
  };

  // 默认不把原始 diff 放进报告：CI 日志/制品里不该出现第二份代码副本，
  // 更不该出现被扫描到的密钥原文。只有受信任的评审台才按需带上。
  if (includeDiff) report.diff = pr.diff;

  return report;
}
