/**
 * GitLab 适配器（本地可跑，不需要部署）。
 *
 * 与 GitHub 版的区别只有两个：
 *   取 diff  → MR changes API
 *   回写     → notes（评论）+ commit status（卡合并）
 * 判定核心 analyzePr 完全复用。
 */

import { analyzePr } from '../lib/analyze.js';

const BASE = process.env.GITLAB_BASE_URL ?? 'https://gitlab.com';

async function gl(fetchImpl, token, method, path, body) {
  const res = await fetchImpl(`${BASE}/api/v4${path}`, {
    method,
    headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`GitLab API ${method} ${path} → ${res.status}`);
    err.status = res.status;
    err.body = text.slice(0, 300);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/** GitLab 的 changes 只给 hunk，这里拼回 unified diff。 */
export function toUnifiedDiff(changes = []) {
  return changes
    .filter((c) => c?.diff)
    .map((c) => {
      const oldPath = c.old_path ?? c.new_path;
      const newPath = c.new_path ?? c.old_path;
      return [`diff --git a/${oldPath} b/${newPath}`, `--- a/${oldPath}`, `+++ b/${newPath}`, c.diff].join('\n');
    })
    .join('\n');
}

export async function fetchMergeRequest({ fetchImpl = fetch, token, project, iid }) {
  const id = encodeURIComponent(String(project));
  const data = await gl(fetchImpl, token, 'GET', `/projects/${id}/merge_requests/${iid}/changes?access_raw_diffs=true`);
  return {
    meta: data,
    diff: toUnifiedDiff(data?.changes ?? []),
  };
}

export async function postNote({ fetchImpl = fetch, token, project, iid, body }) {
  const id = encodeURIComponent(String(project));
  return gl(fetchImpl, token, 'POST', `/projects/${id}/merge_requests/${iid}/notes`, { body });
}

export async function setCommitStatus({ fetchImpl = fetch, token, project, sha, state, name = 'pr-guard', description = '' }) {
  const id = encodeURIComponent(String(project));
  return gl(fetchImpl, token, 'POST', `/projects/${id}/statuses/${sha}`, { state, name, description });
}

/** 对 GitLab MR 跑一遍完整流程。 */
export async function processMergeRequest({
  fetchImpl = fetch,
  token,
  project,
  iid,
  aiMode = 'normal',
  provider = null,
  log = console.log,
}) {
  const { meta, diff } = await fetchMergeRequest({ fetchImpl, token, project, iid });
  if (!diff.trim()) return { skipped: true };

  const report = await analyzePr(
    {
      id: `mr-${iid}`,
      number: Number(iid),
      title: meta.title ?? '',
      author: meta.author?.username ?? 'unknown',
      branch: meta.source_branch ?? '',
      base: meta.target_branch ?? '',
      headSha: meta.sha ?? '',
      description: meta.description ?? '',
      diff,
    },
    { aiMode, provider },
  );

  const icon = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };
  const lines = [
    `## PR Guard · ${report.decision.status.toUpperCase()}`,
    '',
    `> ${report.decision.reason}`,
    '',
  ];
  for (const f of report.channels.deterministic.findings) {
    lines.push(`- ${icon[f.severity] ?? '·'} \`${f.ruleId}\` ${f.file}:${f.line} — ${f.title}`);
  }
  for (const f of report.channels.ai.findings) {
    lines.push(`- ${icon[f.severity] ?? '·'} ${f.title} — ${f.file}:${f.line}（置信 ${Math.round(f.confidence * 100)}%）`);
  }
  lines.push('', `<sub>模型 ${report.channels.ai.model} · 门禁 ${report.metrics.gateLatencyMs}ms · AI ${report.metrics.aiLatencyMs}ms</sub>`);

  await postNote({ fetchImpl, token, project, iid, body: lines.join('\n') });
  await setCommitStatus({
    fetchImpl,
    token,
    project,
    sha: report.pr.headSha,
    state: report.decision.status === 'block' ? 'failed' : 'success',
    description: report.decision.reason.slice(0, 200),
  });

  log(`pr-guard[gitlab]: ${report.decision.status.toUpperCase()} · 阻断 ${report.metrics.blocking}`);
  return { report };
}

export { BASE };
