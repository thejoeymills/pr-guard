/**
 * 「当前状态」评论。
 *
 * 目标：PR 上看不清"现在还剩什么"是常见痛点。解法不是删历史，而是：
 *   一条状态评论，原地更新，按指纹做三分类：
 *     新增（这次新引入）/ 仍存在（之前就有）/ 已修复（之前有、这次没了）
 * 历史 review 保留，但状态评论永远只有一条，是"当前态"的唯一出口。
 */

export const STATUS_MARKER = '<!-- pr-guard:status -->';
const DATA_RE = /<!-- pr-guard:data:([A-Za-z0-9+/=]+) -->/;
const ICON = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };

/** 按指纹把当前 findings 和上一轮对比。 */
export function classifyFindings(current, previous) {
  const currentFps = new Set(current.map((f) => f.fingerprint));
  const previousFps = new Set(previous.map((f) => f.fingerprint));
  return {
    added: current.filter((f) => !previousFps.has(f.fingerprint)),
    remaining: current.filter((f) => previousFps.has(f.fingerprint)),
    fixed: previous.filter((f) => !currentFps.has(f.fingerprint)),
  };
}

const renderItem = (f) =>
  `- ${ICON[f.severity] ?? '·'} ${f.ruleId ? `\`${f.ruleId}\` ` : ''}${f.file}:${f.line} — ${f.title}`;

export function buildStatusComment(report, previous = [], now = new Date()) {
  const current = [...report.channels.deterministic.findings, ...report.channels.ai.findings];
  const { added, remaining, fixed } = classifyFindings(current, previous);
  const firstRun = previous.length === 0;
  const time = now.toISOString().replace('T', ' ').slice(0, 16);
  const sha = String(report.pr.headSha ?? '').slice(0, 7) || 'unknown';

  const lines = [
    STATUS_MARKER,
    `## PR Guard 状态 · ${report.decision.status.toUpperCase()}`,
    '',
    `> 更新于 ${time} · 提交 \`${sha}\` · **以本条为准**（历史评论仅作记录）`,
    '',
  ];

  if (!current.length) {
    lines.push('**当前没有发现问题。**', '');
  } else if (firstRun) {
    lines.push(`**当前问题 · ${added.length}**`, '', ...added.map(renderItem), '');
  } else {
    if (added.length) lines.push(`**新增 · ${added.length}**`, '', ...added.map(renderItem), '');
    if (remaining.length) lines.push(`**仍存在 · ${remaining.length}**`, '', ...remaining.map(renderItem), '');
  }

  if (fixed.length) {
    lines.push(`**已修复 · ${fixed.length}**`, '', ...fixed.slice(0, 20).map(renderItem), '');
  }

  if (report.channels.ai.status === 'degraded') {
    lines.push(`> ⚠ AI 通道降级：${report.channels.ai.degradedReason}。门禁结论不受影响。`, '');
  }

  lines.push(
    `<sub>模型 ${report.channels.ai.model} · 门禁 ${report.metrics.gateLatencyMs}ms · AI ${report.metrics.aiLatencyMs}ms${
      report.cost ? ` · 约 ¥${report.cost.amount}` : ''
    }</sub>`,
    '',
    `<!-- pr-guard:data:${Buffer.from(
      JSON.stringify({
        headSha: report.pr.headSha ?? '',
        findings: current.map((f) => ({
          fingerprint: f.fingerprint,
          ruleId: f.ruleId,
          file: f.file,
          line: f.line,
          title: f.title,
          severity: f.severity,
        })),
      }),
    ).toString('base64')} -->`,
  );

  return lines.join('\n');
}

/** 从旧的状态评论里取出上一轮 findings。 */
export function parseStatusData(body) {
  const m = DATA_RE.exec(String(body ?? ''));
  if (!m) return null;
  try {
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
}
