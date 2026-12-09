/**
 * 门禁策略：唯一可以决定「阻断合并」的地方。
 *
 * 硬规则：
 *  - 只有确定性通道 + critical/high 才能阻断；
 *  - AI 通道无论说什么，blocking 恒为 false，最多把结论抬到 warn；
 *  - AI 降级不影响结论（CI 不因为模型挂了而变红）。
 */

export const POLICY = {
  version: '1.0.0',
  blockingSeverities: ['critical', 'high'],
  aiCanBlock: false,
  aiMaxFindings: 8,
  aiTimeoutMs: 12000,
  /** 豁免必须带责任人和到期时间，过期自动恢复阻断。 */
  requireWaiverExpiry: true,
};

export function decide({ deterministic = [], ai = { findings: [], status: 'ok' } }) {
  const blocking = deterministic.filter(
    (f) => f.blocking === true && POLICY.blockingSeverities.includes(f.severity),
  );
  const warnings = deterministic.filter((f) => !blocking.includes(f));

  const aiAdvisory = ai.status === 'ok' ? ai.findings : [];
  const aiCounts = aiAdvisory.length ? `，另有 ${aiAdvisory.length} 条 AI 建议（不影响合并）` : '';

  if (blocking.length) {
    const LABEL = { secret: '密钥泄露', code: '危险代码', dependency: '依赖漏洞', business: '业务规则' };
    const kinds = [...new Set(blocking.map((f) => LABEL[f.category] ?? f.category))].join('、');
    return {
      status: 'block',
      exitCode: 1,
      reason: `${blocking.length} 项确定性${kinds}问题必须修复${aiCounts}`,
      blocking,
      warnings,
      aiInfluence: 'advisory',
    };
  }

  if (warnings.length || aiAdvisory.length) {
    const parts = [];
    if (warnings.length) parts.push(`${warnings.length} 项非阻断提示`);
    if (aiAdvisory.length) parts.push(`${aiAdvisory.length} 条 AI 建议`);
    return {
      status: 'warn',
      exitCode: 0,
      reason: `${parts.join('、')}，可合并`,
      blocking: [],
      warnings,
      aiInfluence: 'advisory',
    };
  }

  return {
    status: 'pass',
    exitCode: 0,
    reason: '两个通道都没有发现问题',
    blocking: [],
    warnings: [],
    aiInfluence: 'advisory',
  };
}
