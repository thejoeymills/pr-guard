#!/usr/bin/env node
/**
 * 验证 LLM 网关是否可用（中转站 / 内网服务 / 官方 API 都适用）。
 *
 *   LLM_BASE_URL=http://192.168.31.144:8790/api/v1 LLM_API_KEY=sk-xxx node scripts/ping-llm.mjs
 *   加 --models 会先列出网关支持的模型名
 */

import { chatJson } from '../src/ai/provider.js';

const baseUrl = process.env.LLM_BASE_URL ?? '';
const apiKey = process.env.LLM_API_KEY ?? '';
const model = process.env.LLM_MODEL ?? 'deepseek-chat';

if (!baseUrl || !apiKey) {
  console.error('缺少 LLM_BASE_URL 或 LLM_API_KEY');
  process.exit(2);
}

const started = Date.now();

if (process.argv.includes('--models')) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    console.log(`[models] HTTP ${res.status}`);
    console.log((await res.text()).slice(0, 600));
  } catch (err) {
    console.error(`[models] 失败：${err.message}`);
  }
}

try {
  const out = await chatJson({
    system: '只输出 JSON，不要解释。',
    user: '返回 {"ok": true}',
    baseUrl,
    apiKey,
    model,
    timeoutMs: 20000,
  });
  console.log(`[chat] OK ${Date.now() - started}ms →`, JSON.stringify(out));
} catch (err) {
  console.error(`[chat] FAIL ${Date.now() - started}ms：${err.message}`);
  process.exit(1);
}
