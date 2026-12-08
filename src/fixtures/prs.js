/**
 * 演示用 PR 数据。
 *
 * diff 由小工具从「代码行数组」生成，行号与 hunk 头自动对齐，
 * 避免手写 unified diff 时最常见的行号错位。
 */

/** 新增文件：全部行都是 +，行号从 1 开始。 */
function addFile(path, lines) {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
}

/** 修改文件：body 每项自带前缀（空格 / - / +），hunk 数量自动计算。 */
function modifyFile(path, oldStart, newStart, body) {
  const oldCount = body.filter((l) => l.startsWith(' ') || l.startsWith('-')).length;
  const newCount = body.filter((l) => l.startsWith(' ') || l.startsWith('+')).length;
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...body,
  ].join('\n');
}

const base = { branch: 'feature', base: 'main', url: null };

const ordersExport = [
  "import { db } from '../db.js';",
  "import { logger } from '../logger.js';",
  '',
  "const AWS_ACCESS_KEY = 'AKIA4TQ7Z2M9XKPLW3VN';",
  'const EXPORT_TIMEOUT = 30000;',
  '',
  'export async function exportOrders(req, res) {',
  '  const { start, end, status } = req.query;',
  "  console.log('export request', req.query);",
  '  const sql = "SELECT * FROM orders WHERE created_at >= \'" + start + "\' AND status = \'" + status + "\'";',
  '  const rows = await db.query(sql);',
  "  const csv = rows.map((r) => [r.id, r.amount, r.status].join(',')).join('\\n');",
  "  res.setHeader('content-type', 'text/csv');",
  '  res.send(csv);',
  '}',
  '',
  'export async function exportOrdersV2(req, res) {',
  '  try {',
  '    const data = await collect(req.query);',
  '    res.json({ data });',
  '  } catch (e) {}',
  '}',
  '',
  '// TODO 支持按 SKU 过滤',
  'async function collect(query) {',
  '  const result = [];',
  '  for (const day of daysBetween(query.start, query.end)) {',
  '    const chunk = await db.query(',
  '      "SELECT * FROM orders WHERE created_at >= \'" + query.start + "\' AND created_at < \'" + day + "\'",',
  '    );',
  '    result.push(...chunk);',
  '  }',
  '  return result;',
  '}',
  '',
  'function daysBetween(a, b) {',
  '  const out = [];',
  '  let cur = new Date(a);',
  '  const end = new Date(b);',
  '  while (cur < end) {',
  '    out.push(cur.toISOString());',
  '    cur = new Date(cur.getTime() + 86400000);',
  '  }',
  '  return out;',
  '}',
];

const netUtil = [
  "import crypto from 'node:crypto';",
  '',
  "export const BASE_URL = 'http://localhost:8080';",
  '',
  'export function sign(payload) {',
  "  const token = crypto.randomBytes(16).toString('hex');",
  '  return { token, payload };',
  '}',
  '',
  'export const RETRY_TIMEOUT = 15000;',
];

const profilePage = [
  "import React, { useEffect, useState } from 'react';",
  "import { fetchProfile } from '../api/profile.js';",
  '',
  'export default function Profile({ userId }) {',
  '  const [profile, setProfile] = useState(null);',
  '  const [loading, setLoading] = useState(true);',
  '',
  '  useEffect(() => {',
  '    fetchProfile(userId).then((data) => {',
  "      console.log('profile loaded', data);",
  '      setProfile(data);',
  '      setLoading(false);',
  '    });',
  '  }, [userId]);',
  '',
  "  if (loading) return <div>加载中…</div>;",
  '',
  '  return (',
  '    <section className="profile">',
  '      <h1>{profile.name}</h1>',
  '      <div dangerouslySetInnerHTML={{ __html: profile.bio }} />',
  '    </section>',
  '  );',
  '}',
];

const profileApi = [
  "import crypto from 'node:crypto';",
  '',
  "const ENDPOINT = 'http://localhost:8000/profile';",
  '',
  'export async function fetchProfile(userId) {',
  "  const cacheKey = crypto.createHash('md5').update(userId).digest('hex');",
  "  const res = await fetch(ENDPOINT + '/' + userId, { headers: { 'x-cache': cacheKey } });",
  '  return res.json();',
  '}',
];

export const FIXTURES = [
  {
    ...base,
    id: 'pr-1042',
    number: 1042,
    title: 'feat: 订单导出接口',
    author: 'lin.wei',
    branch: 'feat/order-export',
    description: '新增订单 CSV 导出，给运营做月度对账。',
    diff: addFile('src/export/orders.js', ordersExport),
  },
  {
    ...base,
    id: 'pr-1043',
    number: 1043,
    title: 'chore: 升级基础依赖',
    author: 'zhao.min',
    branch: 'chore/bump-deps',
    description: '把 lodash 升一个补丁版本，顺手补一个签名工具。',
    diff: [
      modifyFile('package.json', 14, 14, [
        '   "dependencies": {',
        '     "express": "^4.19.2",',
        '-    "lodash": "^4.17.19",',
        '+    "lodash": "^4.17.20",',
        '     "jsonwebtoken": "^9.0.2",',
        '     "minimist": "^1.2.6"',
        '   },',
      ]),
      addFile('src/utils/net.js', netUtil),
    ].join('\n'),
  },
  {
    ...base,
    id: 'pr-1044',
    number: 1044,
    title: 'refactor: 拆分用户资料页',
    author: 'chen.yu',
    branch: 'refactor/profile-page',
    description: '把资料页从 dashboard 里拆出来，去掉冗余状态。',
    diff: [addFile('src/pages/Profile.jsx', profilePage), addFile('src/api/profile.js', profileApi)].join('\n'),
  },
  {
    ...base,
    id: 'pr-1045',
    number: 1045,
    title: 'fix: 联调环境先关闭证书校验',
    author: 'wang.lei',
    branch: 'fix/tls-debug',
    description: '测试环境证书过期，先关掉校验把链路跑通，回头再修。',
    diff: modifyFile('src/api/client.js', 8, 8, [
      ' const agent = new https.Agent({',
      '   keepAlive: true,',
      '-  rejectUnauthorized: true,',
      '+  // 联调环境证书过期，先关掉',
      '+  rejectUnauthorized: false,',
      ' });',
      '',
    ]),
  },
];

export const fixtureById = (id) => FIXTURES.find((f) => f.id === id || String(f.number) === String(id));
