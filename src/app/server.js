/**
 * GitHub App 的 webhook 服务（产品化形态）。
 *
 * 与 Action 的区别：事件由 GitHub 推到你的服务，仓库零改动。
 * 安全要点：
 *   1. 必须校验 X-Hub-Signature-256，否则任何人都能伪造事件；
 *   2. 只处理 pull_request 的 opened / synchronize / reopened；
 *   3. installation token 现换现用，不落盘。
 */

import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createAppJwt, getInstallationToken, processPullRequest, loadPrivateKey } from './github-app.js';

export const HANDLED_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);

export function verifySignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const actual = Buffer.from(String(signature));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 纯函数的 webhook 处理器，方便单测（不涉及 HTTP）。 */
export async function handleEvent({
  event,
  payload,
  rawBody,
  signature,
  secret,
  appId,
  privateKey,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!verifySignature(rawBody, signature, secret)) {
    return { status: 401, ok: false, reason: 'bad-signature' };
  }
  if (event !== 'pull_request') {
    return { status: 202, ok: true, skipped: `event:${event}` };
  }
  if (!HANDLED_ACTIONS.has(payload?.action)) {
    return { status: 202, ok: true, skipped: `action:${payload?.action}` };
  }

  const repo = payload?.repository?.full_name;
  const number = payload?.pull_request?.number;
  const installationId = payload?.installation?.id;
  if (!repo || !number || !installationId) {
    return { status: 400, ok: false, reason: 'bad-payload' };
  }

  try {
    const jwt = createAppJwt({ appId, privateKey });
    const token = await getInstallationToken({ jwt, installationId, fetchImpl });
    const result = await processPullRequest({ token, repo, number, fetchImpl, log });
    return { status: 200, ok: true, repo, number, decision: result.report?.decision.status ?? 'skipped' };
  } catch (err) {
    log(`pr-guard[app]: 处理失败：${err.message}`);
    // 返回 202 而不是 5xx：GitHub 会重试 5xx，重复评论比漏审更烦
    return { status: 202, ok: false, reason: err.message };
  }
}

export function startServer({
  port = Number(process.env.PORT ?? 8787),
  appId = process.env.GITHUB_APP_ID,
  keyPath = process.env.GITHUB_APP_KEY_PATH,
  secret = process.env.GITHUB_WEBHOOK_SECRET,
  log = console.log,
} = {}) {
  if (!appId || !keyPath || !secret) {
    throw new Error('缺少 GITHUB_APP_ID / GITHUB_APP_KEY_PATH / GITHUB_WEBHOOK_SECRET');
  }
  const privateKey = loadPrivateKey(keyPath);

  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/webhook') {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 5_000_000) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks);

    const result = await handleEvent({
      event: req.headers['x-github-event'],
      payload: JSON.parse(rawBody.toString('utf8') || '{}'),
      rawBody,
      signature: req.headers['x-hub-signature-256'],
      secret,
      appId,
      privateKey,
      log,
    });

    res.writeHead(result.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });

  server.listen(port, () => log(`pr-guard[app]: webhook 服务 http://127.0.0.1:${port}/webhook`));
  return server;
}

const isMain = (process.argv[1] ?? '').replace(/\\/g, '/').endsWith('app/server.js');
if (isMain) startServer();
