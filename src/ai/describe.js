/**
 * PR 描述生成。
 *
 * 职责之一：让 AI 自动写 PR 描述。
 * 三条设计原则：
 *   1. 不覆盖人写的内容 —— 只有 body 为空时才自动填；有内容时只作为「建议」附在评论里；
 *   2. 描述里绝不出现密钥 —— 生成后再跑一遍密钥规则做脱敏；
 *   3. 生成失败永远不影响门禁 —— 模型挂了就退回本地启发式，最差也有描述。
 */

import { chatJson } from './provider.js';
import { SECRET_RULES } from '../scanners/secrets.js';
import { nowMs } from '../lib/util.js';

const MARKER = '<!-- pr-guard:description -->';

const SYSTEM_PROMPT = `你在为一次代码提交写 PR 描述。只输出 JSON，不要 markdown 代码块：
{"summary":"一句话说明这个 PR 做了什么","changes":[{"file":"路径","what":"这个文件改了什么"}],"tests":"测试情况与建议","risks":["风险点1","风险点2"]}
要求：中文；基于 diff 的事实，不猜测业务背景；不要评价安全漏洞（安全由另一个系统负责）；每条 changes 不超过 40 字。`;

function kindOf(file) {
  if (file.status === 'added') return '新增';
  if (file.status === 'deleted') return '删除';
  if (file.status === 'renamed') return '重命名';
  return '修改';
}

function symbolsOf(file) {
  const names = [];
  for (const { text } of file.added) {
    const m =
      /^export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+(\w+)/.exec(text) ||
      /^(?:async\s+)?function\s+(\w+)/.exec(text) ||
      /^class\s+(\w+)/.exec(text) ||
      /^def\s+(\w+)/.exec(text);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names.slice(0, 4);
}

/** 本地启发式：不需要模型也能生成一份可读的描述。 */
export function mockDescription(pr, files) {
  const added = files.reduce((n, f) => n + f.addedCount, 0);
  const removed = files.reduce((n, f) => n + f.removedCount, 0);
  const created = files.filter((f) => f.status === 'added').length;
  const deleted = files.filter((f) => f.status === 'deleted').length;

  const summary = [
    `本 PR 修改了 ${files.length} 个文件（+${added} / −${removed}）`,
    created ? `，其中新增 ${created} 个` : '',
    deleted ? `、删除 ${deleted} 个` : '',
    '。',
  ].join('');

  const changes = files.map((f) => {
    const syms = symbolsOf(f);
    const detail = syms.length ? `涉及 ${syms.join('、')}` : '调整实现细节';
    return { file: f.path, what: `${kindOf(f)}，+${f.addedCount} / −${f.removedCount}，${detail}` };
  });

  const testFiles = files.filter((f) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/.test(f.path));
  const srcFiles = files.filter((f) => /^(?:src|app|lib)\//.test(f.path) && !/\.(?:md|json|css|html)$/.test(f.path));

  const tests = testFiles.length
    ? `已包含测试变更：${testFiles.map((f) => `\`${f.path}\``).join('、')}。`
    : srcFiles.length
      ? '本次改动未包含测试文件，建议补充覆盖新增分支的单元测试。'
      : '本次改动不涉及运行时代码，测试影响较小。';

  const risks = [];
  if (files.some((f) => /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|requirements[\w.-]*\.txt)$/.test(f.path))) {
    risks.push('依赖清单有变更，建议关注构建结果与回归范围。');
  }
  if (srcFiles.length && !testFiles.length) {
    risks.push('运行时代码有改动但缺少配套测试，回归主要依赖人工验证。');
  }
  if (added + removed > 500) {
    risks.push(`本次改动共 ${added + removed} 行，建议拆分为多个 PR 以降低评审成本。`);
  }

  return { summary, changes, tests, risks };
}

function render({ summary, changes, tests, risks }) {
  const lines = [
    MARKER,
    '## 变更摘要',
    '',
    summary,
    '',
    '## 主要改动',
    '',
    ...(changes ?? []).map((c) => `- \`${c.file}\`：${c.what}`),
    '',
    '## 测试',
    '',
    tests || '（未说明）',
    '',
    '## 风险提示',
    '',
    ...(risks?.length ? risks.map((r) => `- ${r}`) : ['- 未发现明显风险点。']),
    '',
    '<sub>本描述由 AI 根据 diff 自动生成，可能不完整，请以代码为准。</sub>',
  ];
  return lines.join('\n');
}

/** 生成后的文本再脱敏一次，避免模型把密钥抄进描述。 */
export function redactSecrets(text) {
  return String(text)
    .split('\n')
    .map((line) => {
      let out = line;
      for (const rule of SECRET_RULES) {
        const hit = rule.match(out);
        if (hit?.raw) out = out.split(hit.raw).join(hit.evidence);
      }
      return out;
    })
    .join('\n');
}

/** 拼给模型的代码清单；命中密钥规则的行先脱敏，避免把密钥发出去。 */
export function buildFileList(files) {
  return files
    .map(
      (f) =>
        `${f.path}（${kindOf(f)}，+${f.addedCount}/−${f.removedCount}）\n${f.added
          .map((l) => `  ${SECRET_RULES.some((rule) => rule.match(l.text)) ? '[已脱敏：命中密钥规则]' : l.text}`)
          .join('\n')}`,
    )
    .join('\n\n')
    .slice(0, 8000);
}

export async function generateDescription({ pr, files }, { provider = null, timeoutMs = 12000 } = {}) {
  const started = nowMs();
  let data = null;
  let source = 'mock-heuristic';

  if (provider?.baseUrl && provider?.apiKey) {
    try {
      const fileList = buildFileList(files);
      const { data: parsed } = await chatJson({
        system: SYSTEM_PROMPT,
        user: `PR 标题：${pr.title}\nPR 描述：${pr.description || '（空）'}\n\n改动：\n${fileList}`,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.model,
        api: provider.api ?? 'auto',
        timeoutMs,
      });
      data = parsed;
      source = provider.model;
    } catch {
      data = null; // 模型失败就退回本地启发式，描述功能不参与任何判定
    }
  }

  if (!data?.summary) {
    data = mockDescription(pr, files);
    source = 'mock-heuristic';
  }

  const text = redactSecrets(render(data)).slice(0, 4000);
  return { text, source, latencyMs: nowMs() - started, status: source === 'mock-heuristic' ? 'fallback' : 'ok' };
}

export { MARKER };
