import { callModel } from './provider.js';
import { mockAiReview } from './mock.js';
import { guardAiFindings } from './guard.js';
import { REVIEW_PROMPT } from './prompts.js';
import { estimateTokens, resolveBudget } from '../lib/budget.js';
import { nowMs } from '../lib/util.js';

const MAX_CHUNKS = 3;

/**
 * 大 PR 分块：把文件按 token 预算切成最多 MAX_CHUNKS 组，每组单独调一次模型。
 * 比"截断"覆盖更全，成本上限仍然是 MAX_CHUNKS 次调用。
 */
export function splitChunks(files, { maxChunks = MAX_CHUNKS, budget = resolveBudget() } = {}) {
  if (!files.length) return [];
  const perCall = Math.max(500, budget.contextTokens - budget.reserveOutput - budget.safety);
  const chunks = [];
  let current = [];
  let used = 0;

  for (const file of files) {
    const cost = estimateTokens([file.path, ...file.added.map((l) => l.text)].join('\n')) + 20;
    if (current.length && used + cost > perCall) {
      chunks.push(current);
      current = [];
      used = 0;
      if (chunks.length === maxChunks) break;
    }
    current.push(file);
    used += cost;
  }

  if (current.length && chunks.length < maxChunks) chunks.push(current);
  return chunks;
}

function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    const key = `${f.file}:${f.line}:${f.category}:${f.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/**
 * AI 评审通道入口。
 *
 * 契约：永远返回一个对象，永远不抛异常。
 * 模型超时 / 限流 / 返回脏 JSON，都降级为 { status: 'degraded', findings: [] }，
 * 门禁继续用确定性结果给出结论。
 */
export async function runAiReview(
  input,
  { mode = 'normal', provider = null, timeoutMs = 12000, fetchImpl = fetch } = {},
) {
  const started = nowMs();
  const base = {
    latencyMs: 0,
    model: 'n/a',
    summary: '',
    promptVersion: REVIEW_PROMPT.version,
    degradedReason: null,
    chunks: 0,
  };

  // 增量模式下可能没有新文件：直接跳过，不调模型
  if (!input.files.length) {
    return { ...base, status: 'skipped', findings: [], dropped: [] };
  }

  if (mode === 'down') {
    return {
      ...base,
      status: 'degraded',
      findings: [],
      dropped: [],
      latencyMs: nowMs() - started,
      degradedReason: 'AI 服务不可用（演练注入：上游超时）',
    };
  }

  try {
    // 未配置模型：本地启发式，一次调用即可（不需要分块）
    if (!(provider?.baseUrl && provider?.apiKey)) {
      const raw = { summary: '本地启发式评审（未配置模型，用于离线演示）', findings: mockAiReview(input.files, { noisy: mode === 'noisy' }) };
      const { findings, dropped } = guardAiFindings(raw.findings, input.files, input.deterministic);
      return {
        ...base,
        status: 'ok',
        findings,
        dropped,
        latencyMs: nowMs() - started,
        model: 'mock-heuristic',
        summary: raw.summary,
        chunks: 1,
      };
    }

    // 有模型：按预算分块，逐块调用后合并
    const chunks = splitChunks(input.files);
    const findings = [];
    const dropped = [];
    let summary = '';
    let modelName = provider.model ?? 'unknown';

    for (const chunk of chunks) {
      const raw = await callModel({ ...input, files: chunk }, { ...provider, timeoutMs, fetchImpl });
      summary = summary || String(raw.summary ?? '').slice(0, 300);
      const guarded = guardAiFindings(raw.findings, chunk, input.deterministic);
      findings.push(...guarded.findings);
      dropped.push(...guarded.dropped);
    }

    return {
      ...base,
      status: 'ok',
      findings: dedupe(findings).slice(0, 8),
      dropped,
      latencyMs: nowMs() - started,
      model: modelName,
      summary,
      chunks: chunks.length,
    };
  } catch (err) {
    return {
      ...base,
      status: 'degraded',
      findings: [],
      dropped: [],
      latencyMs: nowMs() - started,
      degradedReason: `${err?.message ?? '未知错误'}`,
    };
  }
}
