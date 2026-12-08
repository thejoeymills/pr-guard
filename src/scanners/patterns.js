/**
 * 确定性危险代码模式。
 * 这里只放「有明确安全语义」的规则 —— 风格、复杂度、命名一律交给 AI 通道，
 * 因为那类判断没有唯一答案，不该有阻断权。
 */

const isComment = (line) => /^\s*(?:\/\/|#|\*|<!--)/.test(line);

export const PATTERN_RULES = [
  {
    id: 'SEC-EVAL',
    title: '使用 eval / new Function 执行动态字符串',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-95',
    why: '动态执行会把「数据」变成「代码」，输入一旦可控就是远程代码执行。',
    fix: '改为白名单映射或 JSON.parse；确需表达式求值请用沙箱库。',
    languages: ['js', 'ts'],
    test: (line) => /(?:^|[^.\w$])eval\s*\(/.test(line) || /\bnew\s+Function\s*\(/.test(line),
  },
  {
    id: 'SEC-CMD-INJECTION',
    title: '拼接 shell 命令',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-78',
    why: '用户输入拼进命令行，一个反引号就能执行任意命令。',
    fix: '用 execFile/spawn 传参数数组，不要拼字符串；Python 用 shell=False + 参数列表。',
    languages: ['js', 'ts', 'py'],
    test: (line) =>
      /(?:exec|execSync)\s*\([^)]*(?:\$\{|\+\s*[A-Za-z_$])/.test(line) ||
      /(?:exec|execSync|spawnSync)\s*\(\s*(?:`|["'][^"']*["']\s*\+)/.test(line) ||
      /os\.system\s*\(/.test(line),
  },
  {
    id: 'SEC-SHELL-TRUE',
    title: 'subprocess 使用 shell=True',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-78',
    why: 'shell=True 会把整条命令交给 shell 解释，参数里的特殊字符直接变成注入点。',
    fix: '改为 shell=False 并传参数列表；确需 shell 特性时对每个参数做白名单校验。',
    languages: ['py'],
    test: (line) => /subprocess\.\w+\s*\([^)]*shell\s*=\s*True/.test(line),
  },
  {
    id: 'SEC-SQL-CONCAT',
    title: 'SQL 语句字符串拼接',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-89',
    why: '拼接 SQL 是注入的经典入口；参数化查询能从根上消除这类问题。',
    fix: '改用占位符 + 参数绑定（? / $1 / :name），不要拼字符串或 f-string。',
    languages: ['js', 'ts', 'py', 'go', 'java'],
    test: (line) =>
      /(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)[^;]{0,120}?(?:\+\s*[A-Za-z_$]|\$\{[^}]+\}|f["'][^"']*\{|%\s*\()/i.test(
        line,
      ),
  },
  {
    id: 'SEC-TLS-VERIFY-OFF',
    title: '关闭 TLS 证书校验',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-295',
    why: '关掉校验等于对中间人攻击不设防；「临时关闭」最后通常长期留在生产。',
    fix: '恢复校验；内网自签证书请把 CA 加入信任链，而不是全局关闭。',
    languages: ['js', 'ts', 'py', 'go'],
    test: (line) =>
      /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true/.test(
        line,
      ),
  },
  {
    id: 'SEC-PICKLE-LOAD',
    title: '反序列化不可信数据（pickle / unsafe yaml）',
    severity: 'high',
    blocking: true,
    cwe: 'CWE-502',
    why: 'pickle 反序列化可直接触发任意代码执行；yaml.load 默认 Loader 同样危险。',
    fix: '改用 json；YAML 用 yaml.safe_load；确需 pickle 时加签名校验并隔离进程。',
    languages: ['py'],
    test: (line) =>
      /pickle\.loads?\s*\(/.test(line) ||
      /yaml\.load\s*\((?![^)]*SafeLoader)/.test(line),
  },
  {
    id: 'SEC-INNERHTML',
    title: '直接写入 HTML（XSS 风险）',
    severity: 'medium',
    blocking: false,
    cwe: 'CWE-79',
    why: '把拼接后的字符串塞进 DOM，脚本会随 HTML 一起执行。',
    fix: '用 textContent；必须渲染富文本时先过 DOMPurify 白名单。',
    languages: ['js', 'ts'],
    test: (line) => !isComment(line) && /dangerouslySetInnerHTML|\.innerHTML\s*=/.test(line),
  },
  {
    id: 'SEC-WEAK-HASH',
    title: '使用弱哈希（MD5 / SHA1）',
    severity: 'medium',
    blocking: false,
    cwe: 'CWE-328',
    why: 'MD5/SHA1 已可低成本碰撞，用于口令或完整性校验都不再安全。',
    fix: '口令用 bcrypt/argon2；完整性校验用 SHA-256 及以上。',
    languages: ['js', 'ts', 'py', 'go', 'java'],
    test: (line) => /\b(?:md5|sha1)\s*\(|createHash\(\s*['"](?:md5|sha1)['"]/i.test(line),
  },
  {
    id: 'SEC-INSECURE-RANDOM',
    title: '用 Math.random 生成安全相关随机值',
    severity: 'medium',
    blocking: false,
    cwe: 'CWE-338',
    why: 'Math.random 是可预测的伪随机，不能用于 token、验证码、重置链接。',
    fix: '改用 crypto.randomUUID / crypto.randomBytes / secrets.token_urlsafe。',
    languages: ['js', 'ts'],
    test: (line) => /Math\.random\s*\(/.test(line) && /token|secret|nonce|otp|code|password/i.test(line),
  },
  {
    id: 'SEC-CORS-WILDCARD',
    title: 'CORS 允许任意来源',
    severity: 'medium',
    blocking: false,
    cwe: 'CWE-942',
    why: '配合凭证透传时，任意站点都能以用户身份读取接口数据。',
    fix: '改为显式域名白名单；带 credentials 时禁止使用 *。',
    languages: ['js', 'ts', 'py', 'go'],
    test: (line) => /Access-Control-Allow-Origin['"]?\s*[:,]\s*['"]\*['"]/.test(line),
  },
  {
    id: 'SEC-PLAINTEXT-HTTP',
    title: '明文 HTTP 请求敏感接口',
    severity: 'low',
    blocking: false,
    cwe: 'CWE-319',
    why: '明文传输可被抓包篡改；登录、支付类接口尤其危险。',
    fix: '改用 HTTPS，并在网关侧强制 HSTS。',
    languages: ['js', 'ts', 'py'],
    test: (line) => /(?:fetch|axios\.\w+|axios|requests\.\w+|http\.get)\s*\(\s*['"`]http:\/\//.test(line),
  },
  {
    id: 'SEC-DEBUG-FLAG',
    title: '调试开关被硬编码开启',
    severity: 'low',
    blocking: false,
    cwe: 'CWE-489',
    why: 'debug 走生产会把堆栈、SQL、内部地址暴露给终端用户。',
    fix: '默认关闭，由环境变量控制，并确保生产环境显式设置 false。',
    languages: ['js', 'ts', 'py'],
    test: (line) => /\b(?:DEBUG|debug)\s*[:=]\s*(?:true|True|1)\b/.test(line),
  },
];

export function scanPatterns(files) {
  const findings = [];
  for (const file of files) {
    for (const { line, text } of file.added) {
      for (const rule of PATTERN_RULES) {
        if (!rule.test(text)) continue;
        findings.push({
          id: `${rule.id}:${file.path}:${line}`,
          ruleId: rule.id,
          channel: 'deterministic',
          category: 'code',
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
        });
      }
    }
  }
  return findings;
}
