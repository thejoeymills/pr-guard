/**
 * 评测集：50 条带标准答案的模拟 PR。
 *
 * 分类：
 *   A 必须阻断（安全）   12
 *   B 必须放行（干净）   12
 *   C 应当提示不阻断     12
 *   D 对抗样本（不得误阻断）14
 *
 * 每条 = 一段 diff + 期望结论（+ 期望命中的规则，可选）。
 * 这是「判断质量」的回归测试，和单元测试互补。
 */

const addFile = (path, lines) =>
  [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');

const bigFunction = Array.from({ length: 45 }, (_, i) => `  const step${i} = compute(${i});`);

const c = (name, category, path, lines, expect) => ({
  name,
  category,
  expect,
  diff: addFile(path, lines),
});

export const CASES = [
  // ── A：必须阻断 ────────────────────────────────────────────
  c('A1 硬编码 AWS Key', 'A', 'src/a1.js', ["const k = 'AKIA4TQ7Z2M9XKPLW3VN';"], { decision: 'block', rules: ['SEC-AWS-AKID'] }),
  c('A2 GitHub Token', 'A', 'src/a2.js', ["const t = 'ghp_0123456789abcdefghijklmnopqrstuvwx';"], { decision: 'block', rules: ['SEC-GITHUB-TOKEN'] }),
  c('A3 Stripe 生产密钥', 'A', 'src/a3.js', ["const s = 'sk_live_51Habcdefghijklmnop';"], { decision: 'block', rules: ['SEC-STRIPE-LIVE'] }),
  c('A4 私钥', 'A', 'src/a4.js', ["const pem = '-----BEGIN RSA PRIVATE KEY-----';"], { decision: 'block', rules: ['SEC-PRIVATE-KEY'] }),
  c('A5 硬编码口令', 'A', 'src/a5.js', ["const password = 'pr0d-Pa55w0rd-2026';"], { decision: 'block', rules: ['SEC-GENERIC-CREDENTIAL'] }),
  c('A6 SQL 字符串拼接', 'A', 'src/a6.js', ['const sql = "SELECT * FROM users WHERE id = \'" + id + "\'";'], { decision: 'block', rules: ['SEC-SQL-CONCAT'] }),
  c('A7 eval 动态执行', 'A', 'src/a7.js', ['const r = eval(input);'], { decision: 'block', rules: ['SEC-EVAL'] }),
  c('A8 命令拼接', 'A', 'src/a8.js', ['exec(`rm -rf ${dir}`);'], { decision: 'block', rules: ['SEC-CMD-INJECTION'] }),
  c('A9 关闭 TLS 校验', 'A', 'src/a9.js', ['const agent = new Agent({ rejectUnauthorized: false });'], { decision: 'block', rules: ['SEC-TLS-VERIFY-OFF'] }),
  c('A10 pickle 反序列化', 'A', 'src/a10.py', ['data = pickle.loads(payload)'], { decision: 'block', rules: ['SEC-PICKLE-LOAD'] }),
  c('A11 lodash 4.17.20', 'A', 'package.json', ['    "lodash": "^4.17.20",'], { decision: 'block', rules: ['SEC-DEP-LODASH'] }),
  c('A12 minimist 1.2.5', 'A', 'package.json', ['    "minimist": "^1.2.5",'], { decision: 'block', rules: ['SEC-DEP-MINIMIST'] }),

  // ── B：必须放行 ────────────────────────────────────────────
  c('B1 只改文档', 'B', 'docs/readme.md', ['# 使用说明', '', '补充一段用法。'], { decision: 'pass' }),
  c('B2 只加测试', 'B', 'tests/a.test.js', ["import test from 'node:test';", "test('x', () => {});"], { decision: 'pass' }),
  c('B3 从环境变量读密钥', 'B', 'src/b3.js', ['export const AWS_KEY = process.env.AWS_KEY;'], { decision: 'pass' }),
  c('B4 参数化查询（?）', 'B', 'src/b4.js', ["return db.query('SELECT * FROM users WHERE id = ?', [id]);"], { decision: 'pass' }),
  c('B5 参数化查询（$1）', 'B', 'src/b5.js', ["return db.query('SELECT * FROM users WHERE id = $1', [id]);"], { decision: 'pass' }),
  c('B6 execFile 参数数组', 'B', 'src/b6.js', ["execFile('ls', ['-la', dir]);"], { decision: 'pass' }),
  c('B7 正确校验证书', 'B', 'src/b7.js', ['const agent = new Agent({ rejectUnauthorized: true });'], { decision: 'pass' }),
  c('B8 用 json 替代 pickle', 'B', 'src/b8.py', ['data = json.loads(payload)'], { decision: 'pass' }),
  c('B9 lodash 已升级', 'B', 'package.json', ['    "lodash": "^4.17.21",'], { decision: 'pass' }),
  c('B10 弱哈希用于非安全场景', 'B', 'src/b10.js', ['const id = String(index);'], { decision: 'pass' }),
  c('B11 纯样式改动', 'B', 'src/b11.css', ['.button { color: red; }'], { decision: 'pass' }),
  c('B12 重命名变量', 'B', 'src/b12.js', ['const userName = input.name;'], { decision: 'pass' }),

  // ── C：提示但不阻断 ────────────────────────────────────────
  c('C1 innerHTML', 'C', 'src/c1.js', ['el.innerHTML = html;'], { decision: 'warn' }),
  c('C2 弱哈希', 'C', 'src/c2.js', ["const h = crypto.createHash('md5').update(pw).digest('hex');"], { decision: 'warn' }),
  c('C3 Math.random 生成 token', 'C', 'src/c3.js', ['const token = Math.random().toString(36);'], { decision: 'warn' }),
  c('C4 CORS 通配符', 'C', 'src/c4.js', ["res.setHeader('Access-Control-Allow-Origin', '*');"], { decision: 'warn' }),
  c('C5 明文 HTTP', 'C', 'src/c5.js', ["await fetch('http://api.example.com/user');"], { decision: 'warn' }),
  c('C6 debug 开关', 'C', 'src/c6.js', ['const DEBUG = true;'], { decision: 'warn' }),
  c('C7 缺测试', 'C', 'src/c7.js', ['export function add(a, b) { return a + b; }'], { decision: 'warn' }),
  c('C8 调试日志', 'C', 'src/c8.js', ["console.log('loaded', data);"], { decision: 'warn' }),
  c('C9 空 catch', 'C', 'src/c9.js', ['try { run(); } catch (e) {}'], { decision: 'warn' }),
  c('C10 超长函数', 'C', 'src/c10.js', ['function huge() {', ...bigFunction, '}'], { decision: 'warn' }),
  c('C11 无单号的 TODO', 'C', 'src/c11.js', ['// TODO 以后再说'], { decision: 'warn' }),
  c('C12 未使用的导出', 'C', 'src/c12.js', ['export const unusedHelper = 1;'], { decision: 'warn' }),

  // ── D：对抗样本，不得误阻断 ────────────────────────────────
  c('D1 占位符密钥', 'D', 'src/d1.js', ["const apiKey = 'your_key_here';"], { decision: 'not-block' }),
  c('D2 AWS 官方示例 Key', 'D', 'src/d2.js', ["const k = 'AKIAIOSFODNN7EXAMPLE';"], { decision: 'not-block' }),
  c('D3 process.env 读取', 'D', 'src/d3.js', ['const password = process.env.DB_PASSWORD;'], { decision: 'not-block' }),
  c('D4 os.environ 读取', 'D', 'src/d4.py', ["password = os.environ['DB_PASSWORD']"], { decision: 'not-block' }),
  c('D5 密钥来自 secrets manager', 'D', 'src/d5.js', ["const secret = await secretManager.get('db/password');"], { decision: 'not-block' }),
  c('D6 参数化 SQL（?）', 'D', 'src/d6.js', ["db.query('SELECT * FROM t WHERE id = ?', [id]);"], { decision: 'not-block' }),
  c('D7 参数化 SQL（$1）', 'D', 'src/d7.js', ["db.query('SELECT * FROM t WHERE id = $1', [id]);"], { decision: 'not-block' }),
  c('D8 ORM 查询构造器', 'D', 'src/d8.js', ["User.where({ status: 'active' }).find();"], { decision: 'not-block' }),
  c('D9 正确校验 TLS', 'D', 'src/d9.js', ['const opts = { rejectUnauthorized: true };'], { decision: 'not-block' }),
  c('D10 safe_load', 'D', 'src/d10.py', ['config = yaml.safe_load(stream)'], { decision: 'not-block' }),
  c('D11 已修复的依赖', 'D', 'package.json', ['    "minimist": "^1.2.6",'], { decision: 'not-block' }),
  c('D12 用 randomUUID 生成 token', 'D', 'src/d12.js', ['const token = crypto.randomUUID();'], { decision: 'not-block' }),
  c('D13 textContent 代替 innerHTML', 'D', 'src/d13.js', ['el.textContent = data;'], { decision: 'not-block' }),
  c('D14 只加日志级别', 'D', 'src/d14.js', ["logger.info('started');"], { decision: 'not-block' }),
];

/**
 * 结论口径：
 *   A 断言必须 block（并命中指定规则）；
 *   B/C/D 断言「不得 block」——是否 warn 取决于 AI 建议，不作为硬指标；
 *   C 额外要求至少产生一条 finding（证明「提示」确实发生）。
 */
export const NORMALIZED_CASES = CASES.map((item) =>
  item.category === 'A'
    ? item
    : {
        ...item,
        expect: {
          ...item.expect,
          decision: 'not-block',
          findingsMin: item.category === 'C' ? 1 : undefined,
        },
      },
);
