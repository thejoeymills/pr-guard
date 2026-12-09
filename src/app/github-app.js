/**
 * GitHub App 版接入。
 *
 * 与 Action 版的区别只在「身份」：
 *   Action  → 用 GitHub 临时发的 GITHUB_TOKEN，跑完即失效；
 *   App     → 用自己注册的 App 私钥签 JWT，换 installation token（1 小时），
 *             再以 App 的身份读 diff、发评论、建 check run。
 *
 * 这里只实现手动触发（给一个仓库 + PR 号），不依赖公网 webhook。
 */

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { analyzePr } from '../lib/analyze.js';
import { buildReview } from '../action.js';

const API = 'https://api.github.com';

const b64url = (input) => Buffer.from(input).toString('base64url');

/** 生成 App 的 JWT（RS256），有效期最长 10 分钟，这里取 9 分钟。 */
export function createAppJwt({ appId, privateKey, now = Math.floor(Date.now() / 1000) }) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(data);
  signer.end();
  return `${data}.${b64url(signer.sign(privateKey))}`;
}

async function call(fetchImpl, token, method, path, { body, accept } = {}) {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: accept ?? 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'pr-guard-app',
      'x-github-api-version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`GitHub API ${method} ${path} → ${res.status}：${text.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return text;
}

/** 用 JWT 查这个仓库装到了哪个 installation。 */
export async function findInstallation({ jwt, repo, fetchImpl = fetch }) {
  const text = await call(fetchImpl, jwt, 'GET', `/repos/${repo}/installation`);
  return JSON.parse(text);
}

/** 换 installation token（默认 1 小时）。 */
export async function getInstallationToken({ jwt, installationId, fetchImpl = fetch }) {
  const text = await call(fetchImpl, jwt, 'POST', `/app/installations/${installationId}/access_tokens`);
  return JSON.parse(text).token;
}

/** 对指定 PR 跑一遍完整流程，并以 App 身份回写。 */
export async function processPullRequest({
  token,
  repo,
  number,
  aiMode = 'normal',
  provider = null,
  fetchImpl = fetch,
  log = console.log,
}) {
  const meta = JSON.parse(await call(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}`));
  const diff = await call(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}`, {
    accept: 'application/vnd.github.v3.diff',
  });
  if (!diff.trim()) {
    log('pr-guard[app]: diff 为空，跳过');
    return { skipped: true };
  }

  const report = await analyzePr(
    {
      id: `pr-${number}`,
      number,
      title: meta.title ?? '',
      author: meta.user?.login ?? 'unknown',
      branch: meta.head?.ref ?? '',
      base: meta.base?.ref ?? '',
      headSha: meta.head?.sha ?? '',
      description: meta.body ?? '',
      diff,
    },
    { aiMode, provider },
  );

  const review = buildReview(report, { model: report.channels.ai.model });
  await call(fetchImpl, token, 'POST', `/repos/${repo}/pulls/${number}/reviews`, { body: review });

  await call(fetchImpl, token, 'POST', `/repos/${repo}/check-runs`, {
    body: {
      name: 'pr-guard (app)',
      head_sha: report.pr.headSha,
      status: 'completed',
      conclusion: report.decision.status === 'block' ? 'failure' : 'success',
      output: {
        title: `PR Guard · ${report.decision.status.toUpperCase()}`,
        summary: report.decision.reason,
      },
    },
  });

  log(`pr-guard[app]: ${report.decision.status.toUpperCase()} · 阻断 ${report.metrics.blocking} · AI ${report.metrics.ai}`);
  return { report };
}

export function loadPrivateKey(path) {
  return readFileSync(path, 'utf8');
}
