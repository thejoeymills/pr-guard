import { maskSecret } from '../lib/util.js';

/**
 * 确定性密钥扫描：这一通道的结果可以阻断合并。
 * 设计原则：
 * 1) 误报要有明确的豁免写法（环境变量、占位符、示例值）；
 * 2) 证据一律打码，报告里不复制第二份明文密钥；
 * 3) 命中即 critical，不走「猜」。
 */

const PLACEHOLDER =
  /(example|sample|placeholder|dummy|fake|redacted|changeme|your[_-]?(?:key|token|secret)|xxx+|\.\.\.|process\.env|os\.environ|env\[|getenv|secretsmanager|\$\{)/i;

const isPlaceholderLine = (line) => PLACEHOLDER.test(line);

export const SECRET_RULES = [
  {
    id: 'SEC-AWS-AKID',
    title: '硬编码 AWS 访问密钥',
    severity: 'critical',
    cwe: 'CWE-798',
    why: 'Access Key 明文进仓库后，任何能读代码的人都能拿到云账号权限；删掉文件也不会从 git 历史消失。',
    fix: '立刻在 IAM 轮换该 Key，改用环境变量 / Secrets Manager，并清理提交历史。',
    match(line) {
      const m = /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/.exec(line);
      return m && !isPlaceholderLine(line) ? { raw: m[1], evidence: maskSecret(m[1]) } : null;
    },
  },
  {
    id: 'SEC-PRIVATE-KEY',
    title: '私钥被提交进仓库',
    severity: 'critical',
    cwe: 'CWE-798',
    why: '私钥一旦进入版本库，等价于证书/身份永久泄露。',
    fix: '吊销并重新签发密钥对；用 secret 管理服务下发，禁止落盘到仓库。',
    match(line) {
      const m = /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/.exec(line);
      return m ? { raw: m[0], evidence: '-----BEGIN PRIVATE KEY-----' } : null;
    },
  },
  {
    id: 'SEC-GITHUB-TOKEN',
    title: '硬编码 GitHub Token',
    severity: 'critical',
    cwe: 'CWE-798',
    why: 'Token 可读写仓库、触发 CI，泄露后攻击者可植入后门代码。',
    fix: '在 GitHub 设置中吊销 Token，改用 Actions Secrets / OIDC 短期凭证。',
    match(line) {
      const m = /\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/.exec(line);
      return m && !isPlaceholderLine(line) ? { raw: m[1], evidence: maskSecret(m[1]) } : null;
    },
  },
  {
    id: 'SEC-STRIPE-LIVE',
    title: '硬编码支付平台生产密钥',
    severity: 'critical',
    cwe: 'CWE-798',
    why: '生产模式密钥可发起真实扣款/退款，属于资金与合规双风险。',
    fix: '立即在支付平台轮换密钥；服务端通过密钥管理服务读取。',
    match(line) {
      const m = /\b(sk_live_[A-Za-z0-9]{16,})\b/.exec(line);
      return m && !isPlaceholderLine(line) ? { raw: m[1], evidence: maskSecret(m[1]) } : null;
    },
  },
  {
    id: 'SEC-SLACK-TOKEN',
    title: '硬编码 Slack Token',
    severity: 'high',
    cwe: 'CWE-798',
    why: '可读取内部聊天记录或冒充机器人发消息，是社工与钓鱼的跳板。',
    fix: '吊销 Token 并改用 OAuth 安装流程，凭证放服务端环境变量。',
    match(line) {
      const m = /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/.exec(line);
      return m && !isPlaceholderLine(line) ? { raw: m[1], evidence: maskSecret(m[1]) } : null;
    },
  },
  {
    id: 'SEC-GENERIC-CREDENTIAL',
    title: '疑似硬编码口令 / API Key',
    severity: 'high',
    cwe: 'CWE-798',
    why: '口令类字面量写进代码后，权限边界就只剩下「谁有仓库读权限」。',
    fix: '迁到环境变量或密钥管理服务；若已提交，先轮换再清理历史。',
    match(line) {
      if (isPlaceholderLine(line)) return null;
      if (/^\s*(?:\/\/|#|\*)/.test(line)) return null;
      const m =
        /\b(?:api[_-]?key|apikey|secret|token|passwd|password|private[_-]?key)\b\s*[:=]\s*(['"`])([^'"`\s]{10,})\1/i.exec(
          line,
        );
      if (!m) return null;
      const value = m[2];
      if (/^[0-9]+$/.test(value)) return null;            // 纯数字多为端口/超时
      if (/^[A-Z_]+$/.test(value)) return null;           // 常量名引用
      return { raw: value, evidence: maskSecret(value) };
    },
  },
  {
    id: 'SEC-JWT-LITERAL',
    title: '硬编码 JWT',
    severity: 'high',
    cwe: 'CWE-798',
    why: 'JWT 自带有效期，但在有效期内等同于账号密码，且可被用于越权调试。',
    fix: '不要在代码/测试用例里放真实 JWT；用本地生成的短期测试 token。',
    match(line) {
      if (isPlaceholderLine(line)) return null;
      const m = /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/.exec(line);
      return m ? { raw: m[1], evidence: maskSecret(m[1]) } : null;
    },
  },
];

export function scanSecrets(files) {
  const findings = [];
  for (const file of files) {
    for (const { line, text } of file.added) {
      for (const rule of SECRET_RULES) {
        const hit = rule.match(text);
        if (!hit) continue;
        findings.push({
          id: `${rule.id}:${file.path}:${line}`,
          ruleId: rule.id,
          channel: 'deterministic',
          category: 'secret',
          title: rule.title,
          severity: rule.severity,
          blocking: true,
          cwe: rule.cwe,
          file: file.path,
          line,
          evidence: hit.evidence,
          why: rule.why,
          fix: rule.fix,
          confidence: 1,
        });
      }
    }
  }
  return findings;
}
