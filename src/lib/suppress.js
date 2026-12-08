/**
 * 抑制 / 豁免。
 *
 * 阻断项也能豁免 —— 否则「临时关闭 TLS 校验」这类真实业务会被逼着绕开系统。
 * 但豁免必须同时满足：有责任人、有原因、有到期时间。
 * 过期自动失效，报告里单独列出「已豁免」，不做静默丢弃。
 */

export function applySuppressions(findings, db = [], now = new Date()) {
  const active = [];
  const waived = [];

  for (const f of findings) {
    const hit = db.find((s) => s.fingerprint === f.fingerprint);
    if (!hit) {
      active.push(f);
      continue;
    }
    const expiresAt = hit.expiresAt ? new Date(hit.expiresAt) : null;
    if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
      active.push({ ...f, suppressionExpired: true });
      continue;
    }
    waived.push({
      ...f,
      waiver: {
        owner: hit.owner ?? 'unknown',
        reason: hit.reason ?? '',
        expiresAt: expiresAt.toISOString(),
        createdAt: hit.createdAt ?? null,
      },
    });
  }

  return { active, waived };
}

export function makeSuppression(finding, { owner, reason, days = 30 } = {}) {
  if (!owner || !reason) throw new Error('豁免必须填写责任人和原因');
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
  return {
    fingerprint: finding.fingerprint,
    ruleId: finding.ruleId,
    file: finding.file,
    severity: finding.severity,
    owner,
    reason,
    days,
    createdAt: new Date().toISOString(),
    expiresAt,
  };
}
