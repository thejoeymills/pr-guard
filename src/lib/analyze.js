import { parseUnifiedDiff, diffStats } from './diff.js';
import { scanSecrets } from '../scanners/secrets.js';
import { scanPatterns } from '../scanners/patterns.js';
import { scanDependencies } from '../scanners/deps.js';
import { scanCustomRules } from '../scanners/custom.js';
import { normalizeGitleaks, normalizeSemgrep, keepOnlyAddedLines } from '../scanners/tools.js';
import { scanOsv } from '../scanners/osv.js';
import { runAiReview } from '../ai/index.js';
import { generateDescription } from '../ai/describe.js';
import { planPrompt, estimateTokens } from './budget.js';
import { estimateCost } from './cost.js';
import { decide, POLICY } from './policy.js';
import { applySuppressions } from './suppress.js';
import { fingerprint, nowMs } from './util.js';

const IGNORE_MARKER = /(?:pr-guard-ignore|ai-review-ignore)/i;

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
    toolReports = [],
    customRules = [],
    osv = false,
    aiDiff,
    osvOptions = {},
    context = '',
    contextStats = null,
    commits = [],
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

  // 外部工具（gitleaks / semgrep）的 JSON 报告 → 统一 finding，只保留新增行
  const toolRaw = [];
  const toolStatus = [];
  for (const report of toolReports) {
    const normalized =
      report.tool === 'gitleaks'
        ? normalizeGitleaks(report.payload)
        : report.tool === 'semgrep'
          ? normalizeSemgrep(report.payload)
          : [];
    const { kept, dropped } = keepOnlyAddedLines(normalized, files);
    toolRaw.push(...kept);
    toolStatus.push({ tool: report.tool, findings: kept.length, dropped: dropped.length });
  }

  // OSV 实时漏洞库（可选，失败不影响门禁）
  const osvResult = osv ? await scanOsv(files, osvOptions) : { findings: [], errors: [], queried: 0 };

  // 团队自己的业务规则（.pr-guard/rules.json）
  const customResult = scanCustomRules(files, customRules);

  const rawDeterministic = [
    ...scanSecrets(files),
    ...scanPatterns(files),
    ...scanDependencies(files),
    ...customResult.findings,
    ...toolRaw,
    ...osvResult.findings,
  ].map((f) => ({
    ...f,
    fingerprint: fpFor(f),
  }));
  const gateLatencyMs = nowMs() - gateStart;

  // 行内忽略标记：本行或上一行写了 pr-guard-ignore / ai-review-ignore 就跳过
  const ignored = [];
  const applyIgnore = (list) => {
    const keep = [];
    for (const f of list) {
      const current = codeIndex.get(`${f.file}:${f.line}`) ?? '';
      const previous = codeIndex.get(`${f.file}:${f.line - 1}`) ?? '';
      if (IGNORE_MARKER.test(current) || IGNORE_MARKER.test(previous)) {
        ignored.push({ ruleId: f.ruleId, file: f.file, line: f.line, channel: f.channel });
        continue;
      }
      keep.push(f);
    }
    return keep;
  };

  const det = applySuppressions(applyIgnore(rawDeterministic), suppressions, now);

  // ── 通道 B：AI 建议（永远没有阻断权） ────────────────────────────
  // 增量模式：门禁始终看全量 diff，AI 只看「上次审完之后的新改动」
  const aiFiles = aiDiff === undefined ? files : parseUnifiedDiff(aiDiff);
  const ai = await runAiReview(
    { pr, files: aiFiles, deterministic: det.active, context },
    { mode: aiMode, provider, timeoutMs },
  );
  const aiFindings = ai.findings.map((f) => ({ ...f, fingerprint: fpFor(f) }));
  const aiApplied = applySuppressions(applyIgnore(aiFindings), suppressions, now);

  const aiChannel = { ...ai, findings: aiApplied.active };
  aiChannel.mode =
    aiDiff === undefined ? 'full' : aiFiles.length === 0 ? 'skipped' : 'incremental';
  // 提示词预算：风险文件优先 + token 上限 + 大 PR 分层，被裁掉的文件暴露在报告里
  const promptPlan = planPrompt(aiFiles, { riskFiles: new Set(det.active.map((f) => f.file)) });
  aiChannel.truncated = promptPlan.truncated;
  aiChannel.plan = {
    mode: promptPlan.mode,
    tieredReason: promptPlan.tieredReason,
    tokens: promptPlan.tokens,
    maxTokens: promptPlan.maxTokens,
  };
  const decision = decide({ deterministic: det.active, ai: aiChannel });

  // ── PR 描述（只写文字，不参与任何判定） ────────────────────────────
  const description = await generateDescription({ pr, files, commits }, { provider, timeoutMs });

  // 成本核算：提示词 + 描述输入，建议 + 描述输出
  const cost = estimateCost({
    inputTokens: promptPlan.tokens + estimateTokens(description.text ?? ''),
    outputTokens:
      estimateTokens(JSON.stringify(aiChannel.findings ?? [])) + estimateTokens(description.text ?? ''),
  });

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
        truncated: aiChannel.truncated,
        plan: aiChannel.plan,
        promptVersion: aiChannel.promptVersion,
        mode: aiChannel.mode,
        chunks: aiChannel.chunks,
        degradedReason: aiChannel.degradedReason,
        canBlock: false,
      },
    },
    decision,
    waived,
    ignored,
    context: contextStats,
    tools: toolStatus,
    customRules: { configured: Array.isArray(customRules) ? customRules.length : 0, errors: customResult.errors },
    osv: { queried: osvResult.queried, errors: osvResult.errors },
    description: {
      text: description.text,
      source: description.source,
      status: description.status,
      latencyMs: description.latencyMs,
      promptVersion: description.promptVersion,
    },
    cost,
    metrics: {
      findingsTotal: det.active.length + aiChannel.findings.length,
      deterministic: det.active.length,
      ai: aiChannel.findings.length,
      waived: waived.length,
      ignored: ignored.length,
      aiDropped: aiChannel.dropped.length,
      promptTokens: promptPlan.tokens,
      promptMode: promptPlan.mode,
      costAmount: cost.amount,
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
