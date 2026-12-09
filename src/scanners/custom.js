/**
 * 业务特有规则：用 JSON 配置，不写代码。
 *
 * 现场通用问题（密钥、SQL 注入、漏洞依赖）交给 gitleaks / Semgrep / OSV；
 * 这里只放「只有你们公司才知道」的约束，例如：
 *   - 禁止直接调用某个支付 SDK；
 *   - 内部 ID 必须 org_ 开头；
 *   - 日志里不能出现手机号。
 *
 * 规则格式（.pr-guard/rules.json）：
 *   [{ "id": "BIZ-001", "title": "...", "pattern": "正则", "severity": "high",
 *      "blocking": true, "why": "...", "fix": "..." }]
 */

const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info']);

export function compileCustomRules(spec) {
  const rules = [];
  const errors = [];

  for (const raw of Array.isArray(spec) ? spec : []) {
    try {
      if (!raw?.id || !raw?.title || !raw?.pattern) throw new Error('缺少 id / title / pattern');
      const flags = String(raw.flags ?? '').replace(/g/g, ''); // 去掉 g，避免 lastIndex 副作用
      const re = new RegExp(raw.pattern, flags);
      rules.push({
        id: String(raw.id),
        title: String(raw.title),
        severity: SEVERITIES.has(raw.severity) ? raw.severity : 'medium',
        blocking: raw.blocking === true,
        why: String(raw.why ?? '命中了团队自定义规则。'),
        fix: String(raw.fix ?? '按团队规范修改。'),
        cwe: raw.cwe ? String(raw.cwe) : undefined,
        re,
      });
    } catch (err) {
      errors.push({ id: raw?.id ?? '(unknown)', error: err.message });
    }
  }

  return { rules, errors };
}

export function scanCustomRules(files, spec) {
  const { rules, errors } = compileCustomRules(spec);
  const findings = [];

  if (!rules.length) return { findings, errors };

  for (const file of files) {
    for (const { line, text } of file.added) {
      for (const rule of rules) {
        if (!rule.re.test(text)) continue;
        findings.push({
          id: `${rule.id}:${file.path}:${line}`,
          ruleId: rule.id,
          channel: 'deterministic',
          category: 'business',
          title: rule.title,
          severity: rule.severity,
          blocking: rule.blocking,
          cwe: rule.cwe,
          file: file.path,
          line,
          evidence: text.trim().slice(0, 160),
          why: rule.why,
          fix: rule.fix,
          confidence: 1,
          source: 'custom',
        });
      }
    }
  }

  return { findings, errors };
}
