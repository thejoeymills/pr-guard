/**
 * OpenAI 兼容的模型调用（DeepSeek / Qwen / OpenAI 均可）。
 * 只在配置了 LLM_BASE_URL + LLM_API_KEY 时启用；否则走 mock。
 * 超时、限流、返回非 JSON —— 全部按「降级」处理，绝不让 CI 失败。
 */

import { truncate } from '../lib/util.js';
import { planPrompt } from '../lib/budget.js';
import { getPrompt } from './prompts.js';

const REVIEW_PROMPT = getPrompt('review');
const SYSTEM_PROMPT = REVIEW_PROMPT.system;

/** 单文件进入提示词的默认行数上限（实际预算见 lib/budget.js）。 */

export function buildUserPrompt({ pr, files, deterministic, context = '' }) {
  const riskFiles = new Set(deterministic.map((d) => d.file));
  const plan = planPrompt(files, { riskFiles });
  const redacted = new Set(
    deterministic.filter((d) => d.category === 'secret').map((d) => `${d.file}:${d.line}`),
  );

  const lines = [`PR: ${pr.title}`, `作者: ${pr.author}`, ''];
  for (const f of plan.included) {
    if (f.mode === 'summary') {
      lines.push(`### ${f.path}（+${f.addedCount}/−${f.removedCount}，未逐行发送）`, '');
      continue;
    }
    lines.push(`### ${f.path}`);
    for (const l of f.lines) {
      // 命中密钥规则的代码行不发给模型：外发即二次泄露。
      const text = redacted.has(`${f.path}:${l.line}`) ? '[已脱敏：命中密钥规则]' : truncate(l.text, 220);
      // '+' 是本次新增，空格是上下文（让模型看得到改动前后）
      lines.push(`${l.kind === 'add' ? '+' : ' '} ${l.line}: ${text}`);
    }
    lines.push('');
  }

  if (plan.mode === 'tiered') {
    lines.push(`（本 PR 较大：${plan.tieredReason}，只对高风险文件逐行评审，其余仅看文件级摘要）`, '');
  }
  if (plan.truncated.length) {
    lines.push(`（以下文件超出提示词预算，未发送：${plan.truncated.join('、')}）`, '');
  }
  if (deterministic.length) {
    lines.push('确定性扫描已报告（不要重复）：');
    for (const d of deterministic) lines.push(`- ${d.file}:${d.line} ${d.ruleId} ${d.title}`);
  }
  if (context) {
    lines.push('', '## 项目上下文（只用于理解，不要直接对上下文本身提意见）', '', context);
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

/**
 * 通用的一次 JSON 调用，同时支持两种 OpenAI 协议：
 *
 *   chat       POST /chat/completions   { messages }            → choices[0].message.content
 *   responses  POST /responses          { input, instructions } → output[].content[].text
 *
 * api = 'chat' | 'responses' | 'auto'
 * auto 会先试 chat，遇到 400/404/405 再试 responses —— 中转站两种都可能只开一种。
 *
 * 另外两处兼容：
 *   - 不支持 response_format / text.format 时，去掉参数重试一次；
 *   - 鉴权失败（401/403）、限流（429）、超时立即抛出，不做无谓重试。
 */

function extractText(payload) {
  if (typeof payload?.output_text === 'string') return payload.output_text;
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(payload?.output)) {
    const parts = [];
    for (const item of payload.output) {
      for (const c of item?.content ?? []) {
        if (typeof c?.text === 'string') parts.push(c.text);
        else if (typeof c?.output_text === 'string') parts.push(c.output_text);
      }
    }
    if (parts.length) return parts.join('\n');
  }
  return '';
}

async function postJson({ fetchImpl, url, apiKey, body, timeoutMs, retries = 2 }) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 160);
        const err = new Error(`模型返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastError = err;
      // 只对限流和 5xx 退避重试；超时、鉴权、格式错误立即失败
      const retryable = err.status === 429 || (err.status >= 500 && err.status < 600);
      if (!retryable || attempt === retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error('模型调用失败');
}

async function callChatMode({ system, user, baseUrl, apiKey, model, timeoutMs, fetchImpl }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  let lastError = null;

  for (const jsonMode of [true, false]) {
    try {
      const payload = await postJson({
        fetchImpl,
        url,
        apiKey,
        timeoutMs,
        body: {
          model,
          temperature: 0.1,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        },
      });
      return { data: parseModelJson(extractText(payload)), mode: 'chat' };
    } catch (err) {
      lastError = err;
      if (jsonMode && (err.status === 400 || err.status === 422)) continue;
      throw err;
    }
  }
  throw lastError ?? new Error('chat/completions 调用失败');
}

async function callResponsesMode({ system, user, baseUrl, apiKey, model, timeoutMs, fetchImpl }) {
  const url = `${baseUrl.replace(/\/$/, '')}/responses`;
  let lastError = null;

  for (const jsonMode of [true, false]) {
    try {
      const payload = await postJson({
        fetchImpl,
        url,
        apiKey,
        timeoutMs,
        body: {
          model,
          instructions: system,
          input: user,
          ...(jsonMode ? { text: { format: { type: 'json_object' } } } : {}),
        },
      });
      return { data: parseModelJson(extractText(payload)), mode: 'responses' };
    } catch (err) {
      lastError = err;
      if (jsonMode && (err.status === 400 || err.status === 422)) continue;
      throw err;
    }
  }
  throw lastError ?? new Error('responses 调用失败');
}

export async function chatJson({
  system,
  user,
  baseUrl,
  apiKey,
  model,
  timeoutMs = 12000,
  fetchImpl = fetch,
  api = 'auto',
}) {
  const wantResponses = api === 'responses';
  const modes = wantResponses ? ['responses'] : api === 'chat' ? ['chat'] : ['chat', 'responses'];

  let lastError = null;
  for (const mode of modes) {
    try {
      const args = { system, user, baseUrl, apiKey, model, timeoutMs, fetchImpl };
      return mode === 'chat' ? await callChatMode(args) : await callResponsesMode(args);
    } catch (err) {
      lastError = err;
      // 只有「接口不存在 / 参数不认」才换一种协议；鉴权、限流、超时直接失败
      const retryable = [400, 404, 405].includes(err.status);
      if (mode === 'chat' && modes.length > 1 && retryable) continue;
      throw err;
    }
  }
  throw lastError ?? new Error('模型调用失败');
}

export async function callModel(
  { pr, files, deterministic, context = '' },
  { baseUrl, apiKey, model, timeoutMs = 12000, api = 'auto', fetchImpl = fetch },
) {
  const { data } = await chatJson({
    system: SYSTEM_PROMPT,
    user: buildUserPrompt({ pr, files, deterministic, context }),
    baseUrl,
    apiKey,
    model,
    timeoutMs,
    api,
    fetchImpl,
  });
  return data;
}

export { REVIEW_PROMPT };
