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
import { parseUnifiedDiff } from './lib/diff.js';
import { gatherContext, loadCommitSubjects } from './ai/context.js';
import { ghFetchWithRetry } from './lib/gh-fetch.js';
import { MARKER } from './ai/describe.js';

const API = 'https://api.github.com';
const ICON = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };

export function input(env, name, fallback = '') {
  return env[`INPUT_${name.toUpperCase()}`] ?? fallback;
}

export async function github(fetchImpl, token, method, path, { accept = 'application/vnd.github+json', body } = {}) {
  const res = await ghFetchWithRetry(
    `${API}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept,
        'content-type': 'application/json',
        'user-agent': 'pr-guard-action',
        'x-github-api-version': '2022-11-28',
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { fetchImpl },
  );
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
export function buildReview(
  report,
  { model = 'unknown', suggestion = null, existingFingerprints = new Set() } = {},
) {
  const det = report.channels.deterministic.findings;
  const ai = report.channels.ai.findings;
  const lines = [
    `## PR Guard · ${report.decision.status.toUpperCase()}`,
    '',
    '> 本次运行结果，以此为准；历史评论保留，便于追溯。',
    '',
    `> ${report.decision.reason}`,
    '',
  ];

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

  if (report.channels.ai.truncated?.length || report.channels.ai.plan?.mode === 'tiered') {
    const plan = report.channels.ai.plan;
    const parts = [];
    if (plan?.mode === 'tiered') parts.push(`PR 较大（${plan.tieredReason}），只对高风险文件逐行评审`);
    if (report.channels.ai.truncated?.length) parts.push(`${report.channels.ai.truncated.length} 个文件超出提示词预算`);
    lines.push(`> 注：${parts.join('；')}（确定性扫描不受影响）。`, '');
  }

  if (report.tools?.length) {
    lines.push(
      `> 外部工具：${report.tools.map((t) => `${t.tool} ${t.findings} 项`).join('、')}${
        report.osv?.queried ? `；OSV 查询 ${report.osv.queried} 个依赖` : ''
      }`,
      '',
    );
  }

  if (report.ignored?.length) {
    lines.push(`> 另有 ${report.ignored.length} 项被行内 pr-guard-ignore 忽略。`, '');
  }

  // PR 描述不是空的时候不覆盖作者内容，只在这里给一份可复制的建议
  if (suggestion) {
    lines.push('<details><summary>建议的 PR 描述（可直接复制）</summary>', '', suggestion, '', '</details>', '');
  }

  lines.push(
    `<sub>模型 ${model} · 门禁 ${report.metrics.gateLatencyMs}ms · AI ${report.metrics.aiLatencyMs}ms · 由 PR Guard 生成</sub>`,
  );
  // 记录本次审到的 head sha，下次运行据此只审新增改动
  if (report.pr.headSha) lines.push(`<!-- pr-guard:last-sha:${report.pr.headSha} -->`);

  const comments = [];
  const seen = new Set();
  for (const f of ai) {
    if (f.anchor === 'file') continue; // 文件级结论放在汇总里，避免占用无效行号
    const key = `${f.file}:${f.line}`;
    if (seen.has(key)) continue;
    // 该条建议之前已经评论过（读旧评论按指纹判断），本轮不重复发
    if (existingFingerprints.has(f.fingerprint)) continue;
    seen.add(key);
    comments.push({
      path: f.file,
      line: f.line,
      side: 'RIGHT',
      body: `**[${f.severity}] ${f.title}**\n\n${f.why}\n\n**建议**：${f.fix || '—'}\n\n<sub>置信度 ${Math.round(
        f.confidence * 100,
      )}% · ${f.ruleId}</sub>\n\n<!-- pr-guard:fp:${f.fingerprint} -->`,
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

/**
 * 读取本 PR 的历史行内评论，收集已经发过的建议指纹。
 * 只读不写：不删旧评论、不改旧评论，靠「跳过已发过的」实现去重。
 */
async function loadExistingFingerprints(fetchImpl, token, repo, number, log) {
  const set = new Set();
  try {
    for (let page = 1; page <= 3; page += 1) {
      const res = await github(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}/comments?per_page=100&page=${page}`);
      const list = JSON.parse(res.text || '[]');
      if (!Array.isArray(list) || list.length === 0) break;
      for (const c of list) {
        const re = /<!-- pr-guard:fp:([a-f0-9]{8,64}) -->/g;
        let m;
        while ((m = re.exec(String(c.body ?? '')))) set.add(m[1]);
      }
      if (list.length < 100) break;
    }
  } catch (err) {
    log(`pr-guard: 读取历史评论失败（${err.status ?? '?'}），本轮不做去重`);
  }
  return set;
}

/** 从历史 review 里找上一次审到的 head sha。 */
export async function loadLastReviewedSha(fetchImpl, token, repo, number, log) {
  try {
    const res = await github(fetchImpl, token, 'GET', `/repos/${repo}/pulls/${number}/reviews?per_page=100`);
    const list = JSON.parse(res.text || '[]');
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = /<!-- pr-guard:last-sha:([0-9a-f]{7,40}) -->/.exec(String(list[i].body ?? ''));
      if (m) return m[1];
    }
  } catch (err) {
    log(`pr-guard: 读取上次审到的 sha 失败（${err.status ?? '?'}），本轮按全量处理`);
  }
  return null;
}

const STATUS_MARKER = '<!-- pr-guard:status -->';
const STATUS_DATA = /<!-- pr-guard:data:([A-Za-z0-9+/=]+) -->/;

const STATUS_ICON = { critical: '✖', high: '✖', medium: '▲', low: '·', info: '·' };

/** 生成「当前状态」评论：永远只有一条，每次运行原地覆盖。 */
export function buildStatusComment(report, previous = [], now = new Date()) {
  const det = report.channels.deterministic.findings;
  const ai = report.channels.ai.findings;
  const current = [...det, ...ai];
  const currentFps = new Set(current.map((f) => f.fingerprint));
  const fixed = previous.filter((p) => !currentFps.has(p.fingerprint));
  const time = now.toISOString().replace('T', ' ').slice(0, 16);
  const sha = String(report.pr.headSha ?? '').slice(0, 7) || 'unknown';

  const lines = [
    STATUS_MARKER,
    `## PR Guard 状态 · ${report.decision.status.toUpperCase()}`,
    '',
    `> 更新于 ${time} · 提交 \`${sha}\` · **以本条为准**（下方历史评论仅作记录）`,
    '',
  ];

  if (det.length) {
    lines.push(`**门禁（可阻断）· ${det.length}**`, '');
    for (const f of det) lines.push(`- ${STATUS_ICON[f.severity] ?? '·'} \`${f.ruleId}\` ${f.file}:${f.line} — ${f.title}`);
    lines.push('');
  } else {
    lines.push('**门禁：通过**（没有未豁免的阻断项）', '');
  }

  if (ai.length) {
    lines.push(`**AI 建议（不阻断）· ${ai.length}**`, '');
    for (const f of ai) {
      lines.push(`- ${STATUS_ICON[f.severity] ?? '·'} ${f.title} — ${f.file}:${f.line}（置信 ${Math.round(f.confidence * 100)}%）`);
    }
    lines.push('');
  }

  if (fixed.length) {
    lines.push(`**本次修复 · ${fixed.length}**`, '');
    for (const f of fixed.slice(0, 20)) lines.push(`- ✅ \`${f.ruleId}\` ${f.file}:${f.line} — ${f.title}`);
    lines.push('');
  }

  if (report.channels.ai.status === 'degraded') {
    lines.push(`> ⚠ AI 通道降级：${report.channels.ai.degradedReason}。门禁结论不受影响。`, '');
  }

  lines.push(
    `<sub>模型 ${report.channels.ai.model} · 门禁 ${report.metrics.gateLatencyMs}ms · AI ${report.metrics.aiLatencyMs}ms${
      report.cost ? ` · 约 ¥${report.cost.amount}` : ''
    }</sub>`,
    '',
    `<!-- pr-guard:data:${Buffer.from(
      JSON.stringify({
        headSha: report.pr.headSha ?? '',
        findings: current.map((f) => ({ fingerprint: f.fingerprint, ruleId: f.ruleId, file: f.file, line: f.line, title: f.title })),
      }),
    ).toString('base64')} -->`,
  );

  return lines.join('\n');
}

function parseStatusData(body) {
  const m = STATUS_DATA.exec(String(body ?? ''));
  if (!m) return null;
  try {
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** 找到并更新状态评论；不存在则创建。 */
async function upsertStatusComment(fetchImpl, token, repo, number, report, log) {
  const listRes = await github(fetchImpl, token, 'GET', `/repos/${repo}/issues/${number}/comments?per_page=100`);
  const list = JSON.parse(listRes.text || '[]');
  const existing = Array.isArray(list) ? list.find((c) => String(c.body ?? '').includes(STATUS_MARKER)) : null;
  const previous = existing ? parseStatusData(existing.body)?.findings ?? [] : [];
  const body = buildStatusComment(report, previous);

  if (existing?.id) {
    await github(fetchImpl, token, 'PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body: { body } });
  } else {
    await github(fetchImpl, token, 'POST', `/repos/${repo}/issues/${number}/comments`, { body: { body } });
  }

  const currentFps = new Set(
    [...report.channels.deterministic.findings, ...report.channels.ai.findings].map((f) => f.fingerprint),
  );
  return { updated: Boolean(existing), fixed: previous.filter((p) => !currentFps.has(p.fingerprint)).length };
}

/** 把结论写成 check-run annotations，GitHub 会在 diff 里直接标出来。 */
async function postAnnotations(fetchImpl, token, repo, report, log) {
  if (!report.pr.headSha) return false;
  const all = [...report.channels.deterministic.findings, ...report.channels.ai.findings].slice(0, 50);
  if (!all.length) return false;

  const annotations = all.map((f) => ({
    path: f.file,
    start_line: f.line,
    end_line: f.line,
    annotation_level: ['critical', 'high'].includes(f.severity)
      ? 'failure'
      : f.severity === 'medium'
        ? 'warning'
        : 'notice',
    message: f.title,
    title: f.ruleId,
  }));

  try {
    await github(fetchImpl, token, 'POST', `/repos/${repo}/check-runs`, {
      body: {
        name: 'pr-guard annotations',
        head_sha: report.pr.headSha,
        status: 'completed',
        conclusion: 'neutral',
        output: {
          title: `PR Guard · ${report.decision.status.toUpperCase()}`,
          summary: report.decision.reason,
          annotations,
        },
      },
    });
    return true;
  } catch (err) {
    // 需要 checks: write 权限；没有就跳过，不影响门禁
    log(`pr-guard: annotations 写入失败（${err.status ?? '?'}），跳过`);
    return false;
  }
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

/** 仓库里的 .pr-guard/rules.json：团队自己的业务规则。 */
async function loadCustomRules(fetchImpl, token, repo, ref) {
  if (!repo || !ref) return [];
  try {
    const res = await github(fetchImpl, token, 'GET', `/repos/${repo}/contents/.pr-guard%2Frules.json?ref=${ref}`);
    const data = parseJson(res);
    if (!data?.content) return [];
    const parsed = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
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
    const customRules = await loadCustomRules(fetchImpl, token, repo, meta.base?.sha);

    // 增量：门禁始终全量；AI 只审上次 review 之后的新改动
    const headSha = meta.head?.sha ?? '';
    const lastSha = await loadLastReviewedSha(fetchImpl, token, repo, number, log);
    let aiDiff;
    if (lastSha && headSha && lastSha !== headSha) {
      try {
        const cmp = await github(fetchImpl, token, 'GET', `/repos/${repo}/compare/${lastSha}...${headSha}`, {
          accept: 'application/vnd.github.v3.diff',
        });
        aiDiff = cmp.text;
        log(`pr-guard: 增量模式 ${lastSha.slice(0, 7)}...${headSha.slice(0, 7)}`);
      } catch (err) {
        log(`pr-guard: 取增量 diff 失败（${err.status ?? '?'}），退化为全量`);
      }
    } else if (lastSha && lastSha === headSha) {
      aiDiff = '';
      log('pr-guard: 该 commit 已审过，跳过 AI 评审');
    }

    // 上下文组装：团队约定 + 提交意图 + 文件头部 + 调用方（全部 best-effort）
    const parsedFiles = parseUnifiedDiff(diff);
    const commits = await loadCommitSubjects({ fetchImpl, token, repo, number });
    let context = '';
    let contextStats = null;
    if (String(input(env, 'context', 'true')) === 'true') {
      const ctx = await gatherContext({
        fetchImpl,
        token,
        repo,
        number,
        ref: headSha,
        files: parsedFiles,
      });
      context = ctx.text;
      contextStats = ctx.stats;
      log(
        `pr-guard: 上下文 conventions=${ctx.stats.conventions} commits=${ctx.stats.commits} ` +
          `fileHeads=${ctx.stats.fileHeads} callers=${ctx.stats.callers}`,
      );
    }

    // 外部工具报告（gitleaks / semgrep）：格式 tool=path，逗号分隔
    const toolReports = [];
    for (const item of String(input(env, 'tool_reports', '')).split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = item.indexOf('=');
      if (eq <= 0) continue;
      const tool = item.slice(0, eq);
      const path = item.slice(eq + 1);
      try {
        toolReports.push({ tool, payload: JSON.parse(readFileSync(path, 'utf8')) });
      } catch (err) {
        log(`pr-guard: 读取 ${tool} 报告失败（${path}）：${err.message}`);
      }
    }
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
        toolReports,
        customRules,
        aiDiff,
        context,
        contextStats,
        commits,
        osv: String(input(env, 'osv', 'false')) === 'true',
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
        const existingFingerprints = await loadExistingFingerprints(fetchImpl, token, repo, number, log);
        const review = buildReview(report, {
          model: report.channels.ai.model,
          suggestion: descriptionUpdated ? null : report.description?.text,
          existingFingerprints,
        });
        await github(fetchImpl, token, 'POST', `/repos/${repo}/pulls/${number}/reviews`, { body: review });
        commentPosted = true;
        log(
          `pr-guard: 已发布 review comment（行内 ${review.comments.length} 条，跳过已发 ${existingFingerprints.size} 条）`,
        );
      } catch (err) {
        // fork PR 的 token 只读，403 是预期内的；门禁仍然靠退出码生效
        log(`pr-guard: 评论发布失败（${err.status ?? '?'}），已降级为仅门禁：${err.message}`);
      }
    }

    let annotationsPosted = false;
    if (String(input(env, 'annotations', 'true')) === 'true') {
      annotationsPosted = await postAnnotations(fetchImpl, token, repo, report, log);
      if (annotationsPosted) log('pr-guard: 已写入 check annotations');
    }

    // 当前状态评论：永远只有一条，每次运行原地更新，便于看"现在还剩什么"
    let statusCommentPosted = false;
    if (String(input(env, 'status_comment', 'true')) === 'true') {
      try {
        const status = await upsertStatusComment(fetchImpl, token, repo, number, report, log);
        statusCommentPosted = true;
        log(`pr-guard: 状态评论已${status.updated ? '更新' : '创建'}，本次修复 ${status.fixed} 项`);
      } catch (err) {
        log(`pr-guard: 状态评论写入失败（${err.status ?? '?'}）`);
      }
    }

    const failOn = input(env, 'fail_on', 'block');
    let exitCode = 0;    if (failOn === 'never') exitCode = 0;
    else if (failOn === 'warn') exitCode = report.decision.status === 'pass' ? 0 : 1;
    else exitCode = report.decision.status === 'block' ? 1 : 0;

    setOutputs(env, {
      decision: report.decision.status,
      blocking_count: report.metrics.blocking,
      exit_code: exitCode,
      description_updated: descriptionUpdated,
    });

    return { exitCode, report, commentPosted, descriptionUpdated, annotationsPosted, statusCommentPosted };
  } catch (err) {
    const strict = err.config === true || input(env, 'on_error', 'pass') === 'fail';
    log(`pr-guard: 接入层错误：${err.message}（on_error=${strict ? 'fail' : 'pass'}）`);
    setOutputs(env, { decision: 'error', blocking_count: 0, exit_code: strict ? 1 : 0 });
    return { exitCode: strict ? 1 : 0, error: err.message };
  }
}
