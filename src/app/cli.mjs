#!/usr/bin/env node
/**
 * 手动触发一次 App 审查（不需要公网 webhook）：
 *
 *   $env:GITHUB_APP_ID="123456"
 *   $env:GITHUB_APP_KEY_PATH="D:\work\pr-guard\secrets\app.pem"
 *   node src/app/cli.mjs --repo bugricee/pr-guard-demo --pr 1
 *
 * 可选 --ai down|noisy，以及模型环境变量（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）。
 */

import {
  createAppJwt,
  findInstallation,
  getInstallationToken,
  processPullRequest,
  loadPrivateKey,
} from './github-app.js';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1] ?? fallback;
}

const repo = arg('repo') || process.env.GITHUB_REPOSITORY || '';
const number = Number(arg('pr', '0'));
const aiMode = arg('ai', 'normal');
const appId = process.env.GITHUB_APP_ID ?? '';
const keyPath = process.env.GITHUB_APP_KEY_PATH ?? '';

if (!repo || !number) {
  console.error('用法：node src/app/cli.mjs --repo owner/name --pr 1');
  process.exit(2);
}
if (!appId || !keyPath) {
  console.error('缺少 GITHUB_APP_ID 或 GITHUB_APP_KEY_PATH');
  process.exit(2);
}

try {
  const privateKey = loadPrivateKey(keyPath);
  const jwt = createAppJwt({ appId, privateKey });
  const installation = await findInstallation({ jwt, repo });
  console.log(`pr-guard[app]: 已找到 installation ${installation.id}（账号 ${installation.account?.login}）`);

  const token = await getInstallationToken({ jwt, installationId: installation.id });
  const baseUrl = process.env.LLM_BASE_URL ?? '';
  const apiKey = process.env.LLM_API_KEY ?? '';
  const model = process.env.LLM_MODEL ?? 'deepseek-chat';

  const result = await processPullRequest({
    token,
    repo,
    number,
    aiMode,
    provider: baseUrl && apiKey ? { baseUrl, apiKey, model, api: process.env.LLM_API ?? 'auto' } : null,
  });

  process.exit(result.report?.decision.status === 'block' ? 1 : 0);
} catch (err) {
  console.error(`pr-guard[app]: ${err.message}`);
  process.exit(3);
}
