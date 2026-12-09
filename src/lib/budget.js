/**
 * 提示词预算与分层策略。
 *
 * 四个维度：
 *   1. token 估算：代码约 3.5 字符/token，CJK 约 1 字符/token；
 *   2. 预留输出：prompt + 最大输出 ≤ 上下文窗口，避免被截断；
 *   3. 风险排序：有确定性命中的文件排前面，模型先看最可疑的；
 *   4. 分层预算：小 PR 全量逐行；大 PR 只对高风险文件逐行，其余只给"文件级摘要"。
 *
 * 确定性扫描不适用任何预算——它逐行全扫。
 */

export const DEFAULT_BUDGET = {
  contextTokens: 32000, // 模型上下文窗口（可用 LLM_CONTEXT_TOKENS 覆盖）
  reserveOutput: 2000, // 给模型输出预留
  safety: 1000, // 估算误差缓冲
  perFileLines: 400, // 单文件最多逐行的行数
  tieredThreshold: 300, // 新增行超过这个数就进入分层模式
  tieredFileThreshold: 10, // 文件数超过这个数也进入分层模式
};

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

/** 粗略但够用的 token 估算：CJK 按 1 字符/token，其余按 3.5 字符/token。 */
export function estimateTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (CJK.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 3.5);
}

export function resolveBudget(overrides = {}) {
  return {
    ...DEFAULT_BUDGET,
    contextTokens: Number(process.env.LLM_CONTEXT_TOKENS ?? DEFAULT_BUDGET.contextTokens),
    reserveOutput: Number(process.env.LLM_MAX_OUTPUT_TOKENS ?? DEFAULT_BUDGET.reserveOutput),
    ...overrides,
  };
}

/** 把「新增行 + 相邻上下文行」合并成按行号排序的列表。 */
export function mergeContext(file, window = 2) {
  const added = file.added.map((l) => ({ ...l, kind: 'add' }));
  if (!file.context?.length || !file.added.length) return added;

  const near = file.context.filter((c) =>
    file.added.some((a) => Math.abs(a.line - c.line) <= window),
  );
  return [...added, ...near.map((c) => ({ ...c, kind: 'ctx' }))].sort((a, b) => a.line - b.line);
}

/**
 * 决定哪些文件、哪些行进入提示词。
 * @param files  解析后的 diff 文件
 * @param riskFiles 确定性扫描命中的文件（风险优先）
 * @param budget 预算
 */
export function planPrompt(files, { budget = resolveBudget(), riskFiles = new Set() } = {}) {
  const maxTokens = Math.max(500, budget.contextTokens - budget.reserveOutput - budget.safety);
  const totalAdded = files.reduce((n, f) => n + f.addedCount, 0);
  const tiered = totalAdded > budget.tieredThreshold || files.length > budget.tieredFileThreshold;

  // 高风险文件优先，其余按路径稳定排序
  const ordered = [...files].sort((a, b) => {
    const ra = riskFiles.has(a.path) ? 1 : 0;
    const rb = riskFiles.has(b.path) ? 1 : 0;
    return rb - ra || a.path.localeCompare(b.path);
  });

  const included = [];
  const truncated = [];
  let tokens = 0;

  for (const file of ordered) {
    const isRisk = riskFiles.has(file.path);
    // 分层模式下，非高风险文件只发文件级摘要
    const withLines = !tiered || isRisk;
    // 逐行内容包含上下文行，让模型看得到「改动前后是什么」
    const merged = mergeContext(file);
    const lines = withLines ? merged.slice(0, budget.perFileLines) : [];
    if (withLines && lines.length < merged.length) truncated.push(file.path);

    const sample = [file.path, ...lines.map((l) => l.text)].join('\n');
    const cost = estimateTokens(sample) + 12;
    if (tokens + cost > maxTokens) {
      truncated.push(file.path);
      continue; // 整个文件都放不下就跳过，不塞半个
    }

    included.push({
      path: file.path,
      lines,
      mode: withLines ? 'lines' : 'summary',
      addedCount: file.addedCount,
      removedCount: file.removedCount,
    });
    tokens += cost;
  }

  return {
    included,
    truncated: [...new Set(truncated)],
    tokens,
    maxTokens,
    mode: tiered ? 'tiered' : 'full',
    tieredReason: tiered ? `新增 ${totalAdded} 行 / ${files.length} 个文件` : null,
  };
}
