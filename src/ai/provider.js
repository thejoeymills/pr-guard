/**
 * OpenAI 兼容的模型调用（DeepSeek / Qwen / OpenAI 均可）。
 * 只在配置了 LLM_BASE_URL + LLM_API_KEY 时启用；否则走 mock。
 * 超时、限流、返回非 JSON —— 全部按「降级」处理，绝不让 CI 失败。
 */

import { truncate } from '../lib/util.js';

const SYSTEM_PROMPT = `你是资深代码评审员。你会收到一个 PR 的新增代码行，以及确定性安全扫描已经发现的问题。
规则：
1) 只评审新增行，不要评论未改动的历史代码；
2) 不要重复确定性扫描已报告的问题；
3) 不要下「安全漏洞」结论，安全由专门的扫描通道负责，你只做工程判断（逻辑、边界、性能、可维护性、测试）；
4) 每条意见必须给出 why（为什么是问题）和 suggestion（怎么改）；
5) severity 只能是 info / low / medium；
6) 最多 8 条，宁缺毋滥。

只输出 JSON，不要 markdown 代码块，格式：
{"summary":"一句话结论","findings":[{"file":"路径","line":行号,"category":"logic|security|performance|maintainability|testing|style|observability|docs","severity":"info|low|medium","title":"标题","why":"原因","suggestion":"改法","confidence":0.0-1.0,"evidence":"对应代码片段"}]}`;

export function buildUserPrompt({ pr, files, deterministic }) {
  const redacted = new Set(
    deterministic.filter((d) => d.category === 'secret').map((d) => `${d.file}:${d.line}`),
  );
  const lines = [`PR: ${pr.title}`, `作者: ${pr.author}`, ''];
  for (const f of files) {
    lines.push(`### ${f.path}`);
    for (const l of f.added.slice(0, 400)) {
      // 命中密钥规则的代码行不发给模型：外发即二次泄露。
      const text = redacted.has(`${f.path}:${l.line}`) ? '[已脱敏：命中密钥规则]' : truncate(l.text, 220);
      lines.push(`${l.line}: ${text}`);
    }
    lines.push('');
  }
  if (deterministic.length) {
    lines.push('确定性扫描已报告（不要重复）：');
    for (const d of deterministic) lines.push(`- ${d.file}:${d.line} ${d.ruleId} ${d.title}`);
  }
  return lines.join('\n');
}

export function parseModelJson(text) {
  const raw = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('模型输出不含 JSON 对象');
  return JSON.parse(body.slice(start, end + 1));
}

/** 通用的一次 JSON 对话调用，供「代码评审」和「PR 描述」两个用途复用。 */
export async function chatJson({ system, user, baseUrl, apiKey, model, timeoutMs = 12000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`模型返回 HTTP ${res.status}`);
    const payload = await res.json();
    const text = payload?.choices?.[0]?.message?.content ?? '';
    return parseModelJson(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function callModel({ pr, files, deterministic }, { baseUrl, apiKey, model, timeoutMs = 12000 }) {
  return chatJson({
    system: SYSTEM_PROMPT,
    user: buildUserPrompt({ pr, files, deterministic }),
    baseUrl,
    apiKey,
    model,
    timeoutMs,
  });
}
