/**
 * OSV.dev 漏洞查询。
 *
 * 和内置 CVE 表的关系：内置表是离线演示；OSV 是全量、实时。
 * 失败策略：查询超时/报错就跳过，绝不影响门禁（安全门禁的确定性部分仍然生效）。
 */

import { extractPackages } from './deps.js';
import { maskSecret } from '../lib/util.js';

const OSV_URL = 'https://api.osv.dev/v1/query';
const MAX_PACKAGES = 20;

function severityOf(vuln) {
  const db = String(vuln.database_specific?.severity ?? '').toUpperCase();
  if (db === 'CRITICAL') return 'critical';
  if (db === 'HIGH') return 'high';
  if (db === 'MODERATE' || db === 'MEDIUM') return 'medium';
  if (db === 'LOW') return 'low';

  // 退而求其次：解析 CVSS 向量里的分数
  const vector = vuln.severity?.find((s) => s.type?.startsWith('CVSS'))?.score ?? '';
  const score = Number(/\/?AV:.*?(?:\/)?(?:SCORE:)?([\d.]+)$/.exec(vector)?.[1] ?? NaN);
  if (Number.isFinite(score)) return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  return 'medium';
}

const cache = new Map();

export async function scanOsv(files, { fetchImpl = fetch, timeoutMs = 5000, limit = MAX_PACKAGES } = {}) {
  const packages = extractPackages(files).slice(0, limit);
  const findings = [];
  const errors = [];

  for (const pkg of packages) {
    const key = `${pkg.ecosystem}:${pkg.name}@${pkg.version}`;
    let vulns = cache.get(key);

    if (!vulns) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(OSV_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ package: { name: pkg.name, ecosystem: pkg.ecosystem }, version: pkg.version }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`OSV HTTP ${res.status}`);
        vulns = (await res.json()).vulns ?? [];
        cache.set(key, vulns);
      } catch (err) {
        errors.push({ package: key, error: err.message });
        continue;
      } finally {
        clearTimeout(timer);
      }
    }

    for (const vuln of vulns) {
      const severity = severityOf(vuln);
      findings.push({
        id: `OSV-${vuln.id}:${pkg.file}:${pkg.line}`,
        ruleId: `OSV:${vuln.id}`,
        channel: 'deterministic',
        category: 'dependency',
        title: `${pkg.name}@${pkg.version} 存在漏洞：${(vuln.summary ?? vuln.id).slice(0, 80)}`,
        severity,
        blocking: severity === 'critical' || severity === 'high',
        cve: vuln.aliases?.find((a) => a.startsWith('CVE-')) ?? vuln.id,
        file: pkg.file,
        line: pkg.line,
        evidence: `${pkg.name}@${pkg.version}（${pkg.ecosystem}）`,
        why: (vuln.details ?? vuln.summary ?? 'OSV 收录了该版本的已知漏洞。').slice(0, 300),
        fix: '升级到修复版本，或按公告替换依赖。',
        confidence: 1,
        source: 'osv',
        metadata: { ecosystem: pkg.ecosystem, package: pkg.name, version: pkg.version },
      });
    }
  }

  return { findings, errors, queried: packages.length };
}

export { maskSecret };
