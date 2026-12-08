import { callModel } from './provider.js';
import { mockAiReview } from './mock.js';
import { guardAiFindings } from './guard.js';
import { nowMs } from '../lib/util.js';

/**
 * AI 评审通道入口。
 *
 * 契约：永远返回一个对象，永远不抛异常。
 * 模型超时 / 限流 / 返回脏 JSON，都降级为 { status: 'degraded', findings: [] }，
 * 门禁继续用确定性结果给出结论。
 */
export async function runAiReview(input, { mode = 'normal', provider = null, timeoutMs = 12000 } = {}) {
  const started = nowMs();

  if (mode === 'down') {
    return {
      status: 'degraded',
      findings: [],
      dropped: [],
      latencyMs: nowMs() - started,
      model: 'n/a',
      summary: '',
      degradedReason: 'AI 服务不可用（演练注入：上游超时）',
    };
  }

  try {
    let raw;
    let modelName = 'mock-heuristic';

    if (provider?.baseUrl && provider?.apiKey) {
      raw = await callModel(input, { ...provider, timeoutMs });
      modelName = provider.model ?? 'unknown';
    } else {
      raw = {
        summary: '本地启发式评审（未配置模型，用于离线演示）',
        findings: mockAiReview(input.files, { noisy: mode === 'noisy' }),
      };
    }

    const { findings, dropped } = guardAiFindings(raw.findings, input.files, input.deterministic);
    return {
      status: 'ok',
      findings,
      dropped,
      latencyMs: nowMs() - started,
      model: modelName,
      summary: String(raw.summary ?? '').slice(0, 300),
      degradedReason: null,
    };
  } catch (err) {
    return {
      status: 'degraded',
      findings: [],
      dropped: [],
      latencyMs: nowMs() - started,
      model: provider?.model ?? 'mock-heuristic',
      summary: '',
      degradedReason: `AI 通道降级：${err?.message ?? '未知错误'}`,
    };
  }
}
