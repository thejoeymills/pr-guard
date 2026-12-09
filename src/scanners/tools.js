/**
 * 外部扫描工具的归一化接入口。
 *
 * 为什么不在这里执行 gitleaks / semgrep：
 *   - 它们要装二进制、要代码在工作区，版本还经常变；
 *   - Action 默认不 checkout，直接在 action 里跑会破坏"零依赖"。
 *
 * 所以边界划在「JSON 报告」上：
 *   CI 里跑工具产出 JSON → 我们把不同格式归一化成同一种 finding。
 * 好处是工具可替换、可版本化，我们只维护映射。
 */

import { maskSecret } from '../lib/util.js';

const SEV_ICON = { critical: 'critical', high: 'high', medium: 'medium', low: 'low' };

/** gitleaks v8 `--report-format json` 的输出。 */
export function normalizeGitleaks(payload) {
  const list = Array.isArray(payload) ? payload : [];
  return list.map((leak, i) => {
    const ruleId = String(leak.RuleID ?? leak.ruleID ?? 'GITLEAKS-UNKNOWN');
    const secret = String(leak.Secret ?? '');
    return {
      id: `GITLEAKS-${ruleId}:${leak.File}:${leak.StartLine}:${i}`,
      ruleId: `GITLEAKS:${ruleId}`,
      channel: 'deterministic',
      category: 'secret',
      title: `疑似密钥：${leak.Description ?? ruleId}`,
      severity: 'critical',
      blocking: true,
      cwe: 'CWE-798',
      file: String(leak.File ?? '').replace(/^\.\//, ''),
      line: Number(leak.StartLine ?? 0),
      evidence: secret ? maskSecret(secret) : String(leak.Match ?? '').slice(0, 80),
      why: 'gitleaks 按密钥格式匹配命中；这类字符串一旦进入仓库，等价于凭证泄露。',
      fix: '立刻轮换该凭证，改用密钥管理服务，并清理提交历史。',
      confidence: 1,
      source: 'gitleaks',
    };
  });
}

/** semgrep `--json` 的输出。 */
export function normalizeSemgrep(payload) {
  const results = payload?.results ?? [];
  return results.map((r, i) => {
    const level = String(r.extra?.severity ?? 'WARNING').toUpperCase();
    const severity = level === 'ERROR' ? 'high' : level === 'WARNING' ? 'medium' : 'low';
    return {
      id: `SEMGREP-${r.check_id}:${r.path}:${r.start?.line}:${i}`,
      ruleId: `SEMGREP:${String(r.check_id ?? 'unknown').split('.').slice(-1)[0]}`,
      channel: 'deterministic',
      category: 'code',
      title: String(r.extra?.message ?? r.check_id ?? '').split('\n')[0].slice(0, 120),
      // semgrep 的 ERROR 视为安全问题，可阻断；WARNING 只提示
      severity,
      blocking: severity === 'high',
      cwe: Array.isArray(r.extra?.metadata?.cwe) ? String(r.extra.metadata.cwe[0]) : undefined,
      file: String(r.path ?? '').replace(/^\.\//, ''),
      line: Number(r.start?.line ?? 0),
      evidence: String(r.extra?.lines ?? '').trim().slice(0, 160),
      why: String(r.extra?.metadata?.message ?? r.extra?.message ?? '命中了 semgrep 规则。').slice(0, 300),
      fix: String(r.extra?.metadata?.fix ?? '按规则说明修改。').slice(0, 200),
      confidence: 1,
      source: 'semgrep',
    };
  });
}

/** 只保留落在本次新增行上的结果，避免评论历史代码。 */
export function keepOnlyAddedLines(findings, files) {
  const index = new Map();
  for (const f of files) index.set(f.path, new Set(f.added.map((l) => l.line)));
  const paths = [...index.keys()];

  const kept = [];
  const dropped = [];
  for (const f of findings) {
    // 工具的路径可能是绝对路径 / 带 ./ 前缀，按后缀匹配回 diff 里的相对路径
    const normalized = String(f.file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    const hitPath =
      paths.find((p) => p === normalized) ??
      paths.find((p) => normalized.endsWith(`/${p}`)) ??
      paths.find((p) => p.endsWith(`/${normalized}`));

    const lines = hitPath ? index.get(hitPath) : null;
    if (!hitPath || !lines.has(f.line)) {
      dropped.push({ ruleId: f.ruleId, file: f.file, line: f.line, reason: 'line-not-in-diff' });
      continue;
    }
    kept.push({ ...f, file: hitPath });
  }
  return { kept, dropped };
}

export const TOOL_SEVERITY = SEV_ICON;
