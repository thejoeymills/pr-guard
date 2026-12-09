/**
 * AI 输出守卫。
 *
 * 这里是整个方案的安全阀：模型说什么都不能直接变成「阻断」。
 * 所有输出必须过五道检查才能进入报告：
 *   1. 文件必须在本次 diff 里；
 *   2. 行号必须落在新增行上（防止模型指向未改动的历史代码）；
 *   3. severity 上限锁死在 medium，且 blocking 恒为 false；
 *   4. 与确定性通道重复的结论直接丢弃（避免同一问题报两遍）；
 *   5. 数量封顶 + 指纹去重。
 */

import { clamp, truncate } from '../lib/util.js';

export const AI_MAX_FINDINGS = 8;
/** 置信度低于这个值的建议直接丢弃——宁可少说，也不制造噪音。 */
export const MIN_CONFIDENCE = 0.35;

const SEVERITIES = new Set(['info', 'low', 'medium', 'high', 'critical']);
const CATEGORIES = new Set([
  'logic',
  'security',
  'performance',
  'maintainability',
  'testing',
  'style',
  'observability',
  'docs',
]);

function normalizeSeverity(raw) {
  const s = String(raw ?? 'medium').toLowerCase();
  if (!SEVERITIES.has(s)) return { severity: 'medium', downgraded: false };
  if (s === 'critical' || s === 'high') return { severity: 'medium', downgraded: true };
  return { severity: s, downgraded: false };
}

export function guardAiFindings(rawFindings, files, deterministicFindings = []) {
  const results = [];
  const dropped = [];
  const seen = new Set();

  const addedIndex = new Map();
  for (const f of files) addedIndex.set(f.path, new Set(f.added.map((l) => l.line)));
  const detIndex = new Set(deterministicFindings.map((f) => `${f.file}:${f.line}:${f.category}`));

  for (const raw of Array.isArray(rawFindings) ? rawFindings : []) {
    if (!raw || typeof raw !== 'object') {
      dropped.push({ reason: 'not-an-object' });
      continue;
    }

    const file = String(raw.file ?? '').replace(/^[ab]\//, '');
    const line = Number(raw.line);
    if (!addedIndex.has(file)) {
      dropped.push({ reason: 'unknown-file', file });
      continue;
    }
    if (!Number.isFinite(line) || !addedIndex.get(file).has(line)) {
      dropped.push({ reason: 'line-not-in-diff', file, line });
      continue;
    }

    const title = truncate(raw.title ?? '', 120).trim();
    const why = truncate(raw.why ?? '', 400).trim();
    if (!title || !why) {
      dropped.push({ reason: 'missing-explanation', file, line });
      continue;
    }

    const category = CATEGORIES.has(raw.category) ? raw.category : 'maintainability';
    if (detIndex.has(`${file}:${line}:${category}`)) {
      dropped.push({ reason: 'duplicate-of-deterministic', file, line });
      continue;
    }

    const { severity, downgraded } = normalizeSeverity(raw.severity);
    const confidence = clamp(Number(raw.confidence ?? 0.5), 0, 0.95);
    if (confidence < MIN_CONFIDENCE) {
      dropped.push({ reason: 'low-confidence', file, line, confidence });
      continue;
    }
    const key = `${file}:${line}:${category}:${title}`;
    if (seen.has(key)) {
      dropped.push({ reason: 'duplicate', file, line });
      continue;
    }
    seen.add(key);

    if (results.length >= AI_MAX_FINDINGS) {
      dropped.push({ reason: 'over-cap', file, line });
      continue;
    }

    results.push({
      id: `AI-${file}:${line}:${results.length}`,
      ruleId: 'AI-REVIEW',
      channel: 'ai',
      category,
      title,
      severity,
      blocking: false,
      file,
      line,
      anchor: raw.anchor === 'file' ? 'file' : 'line',
      evidence: truncate(raw.evidence ?? '', 200),
      why,
      fix: truncate(raw.suggestion ?? '', 300),
      confidence,
      severityDowngraded: downgraded,
      originalSeverity: downgraded ? String(raw.severity) : undefined,
    });
  }

  return { findings: results, dropped };
}
