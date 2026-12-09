#!/usr/bin/env node
/**
 * GitLab 入口：
 *
 *   $env:GITLAB_TOKEN="glpat-..."
 *   node src/gitlab.mjs --project group/repo --iid 3
 *
 * 可选：GITLAB_BASE_URL（自建 GitLab）、LLM_*（接模型）、--ai down|noisy
 * 退出码：0 = 可合；1 = 被阻断。
 */

import { processMergeRequest } from './platforms/gitlab.js';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1] ?? fallback;
}

const project = arg('project') || process.env.CI_PROJECT_PATH || '';
const iid = Number(arg('iid') || process.env.CI_MERGE_REQUEST_IID || 0);
const aiMode = arg('ai', 'normal');
const token = process.env.GITLAB_TOKEN ?? '';

if (!project || !iid) {
  console.error('用法：node src/gitlab.mjs --project group/repo --iid 3');
  process.exit(2);
}
if (!token) {
  console.error('缺少 GITLAB_TOKEN');
  process.exit(2);
}

const baseUrl = process.env.LLM_BASE_URL ?? '';
const apiKey = process.env.LLM_API_KEY ?? '';
const model = process.env.LLM_MODEL ?? 'deepseek-chat';

const result = await processMergeRequest({
  token,
  project,
  iid,
  aiMode,
  provider: baseUrl && apiKey ? { baseUrl, apiKey, model, api: process.env.LLM_API ?? 'auto' } : null,
});

process.exit(result.report?.decision.status === 'block' ? 1 : 0);
