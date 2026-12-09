/**
 * 依赖漏洞扫描（离线演示库）。
 *
 * 生产环境应接 OSV / GitHub Advisory / Trivy，这里内置一张小表是为了让 demo
 * 在没有网络和 token 的情况下也能跑出真实结论。表里的版本阈值都取自公开公告。
 */

const CVE_DB = [
  { pkg: 'lodash', bad: [4, 17, 21], cve: 'CVE-2021-23337', severity: 'high', title: '命令注入（template 编译）' },
  { pkg: 'minimist', bad: [1, 2, 6], cve: 'CVE-2021-44906', severity: 'high', title: '原型链污染' },
  { pkg: 'jsonwebtoken', bad: [9, 0, 0], cve: 'CVE-2022-23529', severity: 'high', title: '密钥混淆导致越权' },
  { pkg: 'axios', bad: [1, 6, 0], cve: 'CVE-2023-45857', severity: 'high', title: 'SSRF / 凭证泄露' },
  { pkg: 'semver', bad: [7, 5, 2], cve: 'CVE-2022-25883', severity: 'high', title: '正则拒绝服务' },
  { pkg: 'express', bad: [4, 19, 2], cve: 'CVE-2024-29041', severity: 'medium', title: '开放重定向' },
  { pkg: 'tough-cookie', bad: [4, 1, 3], cve: 'CVE-2023-26136', severity: 'medium', title: '原型链污染' },
  { pkg: 'braces', bad: [3, 0, 3], cve: 'CVE-2024-4068', severity: 'medium', title: '正则拒绝服务' },
  { pkg: 'micromatch', bad: [4, 0, 8], cve: 'CVE-2024-4067', severity: 'medium', title: '正则拒绝服务' },
  { pkg: 'path-to-regexp', bad: [0, 1, 10], cve: 'CVE-2024-45296', severity: 'high', title: '正则拒绝服务' },
  { pkg: 'django', bad: [4, 2, 14], cve: 'CVE-2024-38875', severity: 'high', title: '拒绝服务' },
  { pkg: 'requests', bad: [2, 31, 0], cve: 'CVE-2023-32681', severity: 'medium', title: '代理凭证泄露' },
  { pkg: 'urllib3', bad: [2, 0, 7], cve: 'CVE-2023-43804', severity: 'medium', title: 'Cookie 泄露' },
  { pkg: 'flask', bad: [2, 2, 5], cve: 'CVE-2023-30861', severity: 'medium', title: '缓存投毒' },
];

function parseVersion(spec) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(spec ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 判断 v < max（逐段比较）。 */
function semverLt(v, max) {
  for (let i = 0; i < 3; i += 1) {
    if (v[i] < max[i]) return true;
    if (v[i] > max[i]) return false;
  }
  return false;
}

const NPM_DEP = /^\s*"(@?[A-Za-z0-9._\-/]+)"\s*:\s*"([^"]+)"\s*,?\s*$/;
const PY_DEP = /^\s*([A-Za-z0-9._\-]+)\s*==\s*([0-9][0-9.\w]*)\s*$/;

export function scanDependencies(files) {
  const findings = [];

  for (const file of files) {
    const isPackageJson = /(^|\/)package\.json$/.test(file.path);
    const isRequirements = /(^|\/)requirements[\w.-]*\.txt$/.test(file.path);
    if (!isPackageJson && !isRequirements) continue;

    for (const { line, text } of file.added) {
      if (/^\s*\/\//.test(text)) continue;
      const m = isPackageJson ? NPM_DEP.exec(text) : PY_DEP.exec(text);
      if (!m) continue;

      const [, name, spec] = m;
      if (name === 'version' || name === 'name' || name === 'main' || name === 'license') continue;

      const version = parseVersion(spec);
      if (!version) continue;

      const hit = CVE_DB.find((entry) => entry.pkg === name && semverLt(version, entry.bad));
      if (!hit) continue;

      findings.push({
        id: `SEC-DEP-${hit.pkg}:${file.path}:${line}`,
        ruleId: `SEC-DEP-${hit.pkg.toUpperCase()}`,
        channel: 'deterministic',
        category: 'dependency',
        title: `${hit.pkg}@${version.join('.')} 存在已知漏洞：${hit.title}`,
        severity: hit.severity,
        blocking: hit.severity === 'high' || hit.severity === 'critical',
        cve: hit.cve,
        file: file.path,
        line,
        evidence: `${hit.pkg}@${version.join('.')}`,
        why: `${hit.cve}：${hit.title}。漏洞版本在公开公告里可查，攻击成本低。`,
        fix: `升级到 ${hit.pkg}@${hit.bad.join('.')} 或更高，并重新跑一遍依赖测试。`,
        confidence: 1,
        metadata: { package: hit.pkg, installedVersion: version.join('.'), fixedIn: hit.bad.join('.') },
      });
    }
  }

  return findings;
}

export { CVE_DB };

/** 从 diff 里抽出「包名 + 版本 + 位置」，供 OSV 等外部漏洞库查询。 */
export function extractPackages(files) {
  const out = [];
  const seen = new Set();
  for (const file of files) {
    const isPackageJson = /(^|\/)package\.json$/.test(file.path);
    const isRequirements = /(^|\/)requirements[\w.-]*\.txt$/.test(file.path);
    if (!isPackageJson && !isRequirements) continue;

    for (const { line, text } of file.added) {
      const m = isPackageJson ? NPM_DEP.exec(text) : PY_DEP.exec(text);
      if (!m) continue;
      const [, name, spec] = m;
      if (['version', 'name', 'main', 'license'].includes(name)) continue;
      const version = parseVersion(spec);
      if (!version) continue;
      const ecosystem = isPackageJson ? 'npm' : 'PyPI';
      const key = `${ecosystem}:${name}@${version.join('.')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, version: version.join('.'), ecosystem, file: file.path, line });
    }
  }
  return out;
}
