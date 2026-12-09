#!/usr/bin/env node
/**
 * GitHub Action 入口。
 *
 * 这是把「本地演示」接到真实 PR 上的一层薄适配：
 *   1. 从 GITHUB_EVENT_PATH 读事件 → 拿 PR 号；
 *   2. 用 GITHUB_TOKEN 调 API 取 diff 与元数据；
 *   3. 复用 analyzePr()（和 CLI/评审台完全同一套判定）；
 *   4. 退出码决定 job 红绿，review comment 承载建议。
 *
 * 设计要点：
 *   - 不需要 actions/checkout：diff 直接从 API 拿，工作区里没有代码也能跑；
 *   - 不创建 check run：job 本身就是要被设为 required 的 check，少一层状态；
 *   - fork PR 的 token 是只读的：发评论会 403，此时降级为「只算结论、不发评论」；
 *   - 接入层自己出错时默认放行（on_error=pass），避免基础设施故障挡住全团队。
 */

import { readFileSync, appendFileSync } from 'node:fs';
import { analyzePr } from './lib/analyze.js';
import { MARKER } from './ai/describe.js';

const API = 'https://api.github.com';
const ICON = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };

export function input(env, name, fallback = '') {
  return env[`INPUT_${name.toUpperCase()}`] ?? fallback;
}

export async function github(fetchImpl, token, method, path, { accept = 'application/vnd.github+json', body } = {}) {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept,
      'content-type': 'application/json',
      'user-agent': 'pr-guard-action',
      'x-github-api-version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`GitHub API ${method} ${path} → ${res.status}`);
    err.status = res.status;
    err.body = text.slice(0, 500);
    throw err;
  }
  return { status: res.status, text };
}

function parseJson(res) {
  try {
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

/** 报告 → GitHub review 请求体（纯函数，方便单测）。 */
export function buildReview(report, { model = 'unknown', suggestion = null } = {}) {
  const det = report.channels.deterministic.findings;
  const ai = report.channels.ai.findings;
  const lines = [`## PR Guard · ${report.decision.status.toUpperCase()}`, '', `> ${report.decision.reason}`, ''];

  if (det.length) {
    lines.push('**门禁（可阻断）**', '');
    for (const f of det) {
      lines.push(`- ${ICON[f.severity] ?? '·'} \`${f.ruleId}\` ${f.file}:${f.line} — ${f.title}`);
    }
    lines.push('');
  }

  if (report.waived.length) {
    lines.push('**已豁免（到期自动恢复阻断）**', '');
    for (const w of report.waived) {
      lines.push(`- ~ \`${w.ruleId}\` ${w.file}:${w.line} — ${w.waiver.owner} · ${w.waiver.expiresAt.slice(0, 10)}`);
    }
    lines.push('');
  }

  if (ai.length) {
    lines.push('**AI 建议（不阻断，仅供参考）**', '');
    for (const f of ai) {
      lines.push(`- ${ICON[f.severity] ?? '·'} ${f.title} — ${f.file}:${f.line}（置信 ${Math.round(f.confidence * 100)}%）`);
    }
    lines.push('');
  }

  if (report.channels.ai.status === 'degraded') {
    lines.push(`> ⚠ AI 通道降级：${report.channels.ai.degradedReason}。门禁结论不受影响。`, '');
  }

  // PR 描述不是空的时候不覆盖作者内容，只在这里给一份可复制的建议
  if (suggestion) {
    lines.push('<details><summary>建议的 PR 描述（可直接复制）</summary>', '', suggestion, '', '</details>', '');
  }

  lines.push(
    `<sub>模型 ${model} · 门禁 ${report.metrics.gateLatencyMs}ms · AI ${report.metrics.aiLatencyMs}ms · 由 PR Guard 生成</sub>`,
  );

  const comments = [];
  const seen = new Set();
  for (const f of ai) {
    if (f.anchor === 'file') continue; // 文件级结论放在汇总里，避免占用无效行号
    const key = `${f.file}:${f.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    comments.push({
      path: f.file,
      line: f.line,
      side: 'RIGHT',
      body: `**[${f.severity}] ${f.title}**\n\n${f.why}\n\n**建议**：${f.fix || '—'}\n\n<sub>置信度 ${Math.round(f.confidence * 100)}% · ${f.ruleId}</sub>`,
    });
    if (comments.length >= 8) break;
  }

  return {
    commit_id: report.pr.headSha,
    event: 'COMMENT', // 永远不用 REQUEST_CHANGES
    body: lines.join('\n'),
    comments,
  };
}

async function loadSuppressions(fetchImpl, token, repo, ref) {
  if (!repo || !ref) return [];
  try {
    const res = await github(fetchImpl, token, 'GET', `/repos/${repo}/contents/.pr-guard%2Fsuppressions.json?ref=${ref}`);
    const data = parseJson(res);
    if (!data?.content) return [];
    const parsed = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return []; // 文件不存在 / 无权限都当没有基线
  }
}

function setOutputs(env, values) {
  if (!env.GITHUB_OUTPUT) return;
  const body = Object.entries(values)
    .map(([k, v]) => `${k}=${String(v).replace(/\n/g, ' ')}`)
    .join('\n');
  appendFileSync(env.GITHUB_OUTPUT, `${body}\n`);
}

export async function runAction({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const token = env.GITHUB_TOKEN || env.INPUT_GITHUB_TOKEN || '';
  const repo = env.GITHUB_REPOSITORY ?? '';

  // 第一行就打印，确保「job 绿但什么都没做」这种情况能被立刻发现
  log(`pr-guard: 启动 event=${env.GITHUB_EVENT_NAME ?? '(none)'} repo=${repo || '(none)'} node=${process.version}`);

  try {
    // 配置错误不能静默放行，否则门禁形同虚设；这类错误无视 on_error 直接失败
    if (!env.GITHUB_EVENT_PATH) {
      throw Object.assign(new Error('缺少 GITHUB_EVENT_PATH（不在 GitHub Actions 环境里）'), { config: true });
    }
    if (!token) {
      throw Object.assign(
        new Error('缺少 GITHUB_TOKEN：workflow 里需要 env: GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}'),
        { config: true },
      );
    }
    if (env.GITHUB_EVENT_NAME && env.GITHUB_EVENT_NAME !== 'pull_request') {
      log(`pr-guard: 跳过事件 ${env.GITHUB_EVENT_NAME}（只处理 pull_request）`);
      return { exitCode: 0, skipped: true };
    }

    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    const number = pr?.number ?? event.number;
    if (!number) throw new Error('事件里没有 PR 编号');

    log(`pr-guard: 评审 ${repo}#${number}`);

    const meta = parseJson(
      await github(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}`),
    );
    if (!meta) throw new Error('读取 PR 元数据失败');

    const diff = (
      await github(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}`, {
        accept: 'application/vnd.github.v3.diff',
      })
    ).text;
    if (!diff.trim()) {
      log('pr-guard: diff 为空，跳过');
      return { exitCode: 0, skipped: true };
    }

    const suppressions = await loadSuppressions(fetchImpl, token, repo, meta.base?.sha);
    // 支持两种配置方式：with.llm_base_url，或直接给环境变量 LLM_BASE_URL
    const baseUrl = input(env, 'llm_base_url') || env.LLM_BASE_URL || '';
    const apiKey = env.LLM_API_KEY ?? '';
    const model = input(env, 'llm_model') || env.LLM_MODEL || 'deepseek-chat';
    const api = input(env, 'llm_api') || env.LLM_API || 'auto';
    const timeoutMs = Number(input(env, 'llm_timeout_ms') || env.LLM_TIMEOUT_MS || 20000) || 20000;

    const report = await analyzePr(
      {
        id: `pr-${number}`,
        number,
        title: meta.title ?? '',
        author: meta.user?.login ?? 'unknown',
        branch: meta.head?.ref ?? '',
        base: meta.base?.ref ?? '',
        headSha: meta.head?.sha ?? env.GITHUB_SHA ?? '',
        url: meta.html_url ?? null,
        description: meta.body ?? '',
        diff,
      },
      {
        aiMode: input(env, 'ai_mode', 'normal'),
        suppressions,
        timeoutMs,
        provider: baseUrl && apiKey ? { baseUrl, apiKey, model, api } : null,
      },
    );

    log(
      `pr-guard: ${report.decision.status.toUpperCase()} · 阻断 ${report.metrics.blocking} · AI ${report.metrics.ai} · ` +
        `门禁 ${report.metrics.gateLatencyMs}ms / AI ${report.metrics.aiLatencyMs}ms`,
    );

    let commentPosted = false;
    let descriptionUpdated = false;

    // PR 描述：
    //   - 正文为空 → 自动填；
    //   - 正文是上次自动生成的（带标记）→ 覆盖更新，避免描述过期；
    //   - 正文由人写过 → 绝不覆盖，只在评论里给建议。
    const body = String(meta.body ?? '').trim();
    const bodyIsOurs = body.startsWith(MARKER);
    if ((body === '' || bodyIsOurs) && report.description?.text) {
      try {
        await github(fetchImpl, token, 'PATCH', `/repos/${repo}/pulls/${number}`, {
          body: { body: report.description.text },
        });
        descriptionUpdated = true;
        log(bodyIsOurs ? 'pr-guard: 已刷新自动生成的 PR 描述' : 'pr-guard: PR 正文为空，已自动生成描述');
      } catch (err) {
        log(`pr-guard: 自动填写描述失败（${err.status ?? '?'}），改为在评论里给建议`);
      }
    }

    if (String(input(env, 'post_comments', 'true')) === 'true' && (report.metrics.findingsTotal > 0)) {
      try {
        const review = buildReview(report, {
          model: report.channels.ai.model,
          suggestion: descriptionUpdated ? null : report.description?.text,
        });
        await github(fetchImpl, token, 'POST', `/repos/${repo}/pulls/${number}/reviews`, { body: review });
        commentPosted = true;
        log('pr-guard: 已发布 review comment');
      } catch (err) {
        // fork PR 的 token 只读，403 是预期内的；门禁仍然靠退出码生效
        log(`pr-guard: 评论发布失败（${err.status ?? '?'}），已降级为仅门禁：${err.message}`);
      }
    }

    const failOn = input(env, 'fail_on', 'block');
    let exitCode = 0;
    if (failOn === 'never') exitCode = 0;
    else if (failOn === 'warn') exitCode = report.decision.status === 'pass' ? 0 : 1;
    else exitCode = report.decision.status === 'block' ? 1 : 0;

    setOutputs(env, {
      decision: report.decision.status,
      blocking_count: report.metrics.blocking,
      exit_code: exitCode,
      description_updated: descriptionUpdated,
    });

    return { exitCode, report, commentPosted, descriptionUpdated };
  } catch (err) {
    const strict = err.config === true || input(env, 'on_error', 'pass') === 'fail';
    log(`pr-guard: 接入层错误：${err.message}（on_error=${strict ? 'fail' : 'pass'}）`);
    setOutputs(env, { decision: 'error', blocking_count: 0, exit_code: strict ? 1 : 0 });
    return { exitCode: strict ? 1 : 0, error: err.message };
  }
}
