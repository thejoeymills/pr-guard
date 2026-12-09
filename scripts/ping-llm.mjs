#!/usr/bin/env node
/**
 * 验证 LLM 网关是否可用（官方 API / 中转站 / 内网服务都适用）。
 *
 *   LLM_BASE_URL=http://192.168.31.144:8790/api/v1 LLM_API_KEY=sk-xxx node scripts/ping-llm.mjs
 *   LLM_API=responses  ...  强制走 Responses 协议
 *   --models 先列出网关支持的模型名
 */

import { chatJson } from '../src/ai/provider.js';

const baseUrl = process.env.LLM_BASE_URL ?? '';
const apiKey = process.env.LLM_API_KEY ?? '';
const model = process.env.LLM_MODEL ?? 'deepseek-chat';
const api = process.env.LLM_API ?? 'auto';

if (!baseUrl || !apiKey) {
  console.error('缺少 LLM_BASE_URL 或 LLM_API_KEY');
  process.exit(2);
}

console.log(`base=${baseUrl}  model=${model}  api=${api}`);

if (process.argv.includes('--models')) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    console.log(`[models] HTTP ${res.status}`);
    console.log((await res.text()).slice(0, 800));
  } catch (err) {
    console.error(`[models] 失败：${err.message}`);
  }
}

const started = Date.now();
try {
  const { data, mode } = await chatJson({
    system: '只输出 JSON，不要解释。',
    user: '返回 {"ok": true}',
    baseUrl,
    apiKey,
    model,
    api,
    timeoutMs: 20000,
  });
  console.log(`[chat] OK ${Date.now() - started}ms  协议=${mode}  →`, JSON.stringify(data));
} catch (err) {
  console.error(`[chat] FAIL ${Date.now() - started}ms：${err.message}`);
  console.error('');
  console.error('排查建议：');
  console.error('  404 / 405  → 路径不对：网关可能要 /v1 也支持 /api/v1，或改用 LLM_API=responses');
  console.error('  401 / 403  → key 不对，或网关要求别的请求头');
  console.error('  ECONNREFUSED / fetch failed → 地址不可达（内网地址在云端 runner 上一定不可达）');
  console.error('  超时       → LLM_TIMEOUT_MS 调大，或网关太慢');
  process.exit(1);
}
