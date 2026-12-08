/**
 * 评审台服务端：零依赖（node:http + node:fs）。
 *
 * 只做三件事：
 *  1. 把 PR 分析结果以 JSON 暴露给前端；
 *  2. 接收「有用 / 误报」反馈，把误报沉淀成带到期时间的抑制条目；
 *  3. 托管静态页面。
 */

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { analyzePr } from './lib/analyze.js';
import { makeSuppression } from './lib/suppress.js';
import { FIXTURES, fixtureById } from './fixtures/prs.js';
import { DATA_DIR, SUPPRESSIONS_PATH, FEEDBACK_PATH, WEB_DIR } from './lib/paths.js';

const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const cache = new Map();

async function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(path, value) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const loadSuppressions = () => readJson(SUPPRESSIONS_PATH, []);
const loadFeedback = () => readJson(FEEDBACK_PATH, []);

function invalidate() {
  cache.clear();
}

async function analyzeCached(pr, aiMode) {
  const key = `${pr.id}|${aiMode}`;
  if (cache.has(key)) return cache.get(key);
  const suppressions = await loadSuppressions();
  const report = await analyzePr(pr, { aiMode, suppressions, includeDiff: true });
  cache.set(key, report);
  return report;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = resolve(WEB_DIR, `.${normalize(rel)}`);
  if (!filePath.startsWith(resolve(WEB_DIR))) return send(res, 403, 'forbidden');
  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(body);
  } catch {
    send(res, 404, 'not found');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const { pathname } = url;

  try {
    // ── 列表 ────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/prs') {
      const aiMode = url.searchParams.get('ai') ?? 'normal';
      const items = [];
      for (const pr of FIXTURES) {
        const r = await analyzeCached(pr, aiMode);
        items.push({
          id: r.pr.id,
          number: r.pr.number,
          title: r.pr.title,
          author: r.pr.author,
          branch: r.pr.branch,
          description: r.pr.description,
          stats: r.pr.stats,
          decision: r.decision.status,
          reason: r.decision.reason,
          blocking: r.metrics.blocking,
          deterministic: r.metrics.deterministic,
          ai: r.metrics.ai,
          aiStatus: r.channels.ai.status,
          gateLatencyMs: r.metrics.gateLatencyMs,
          aiLatencyMs: r.metrics.aiLatencyMs,
        });
      }
      return send(res, 200, { items });
    }

    // ── 单条详情 ────────────────────────────────────────────
    const detail = /^\/api\/prs\/([\w-]+)$/.exec(pathname);
    if (req.method === 'GET' && detail) {
      const pr = fixtureById(detail[1]);
      if (!pr) return send(res, 404, { error: 'PR not found' });
      const aiMode = url.searchParams.get('ai') ?? 'normal';
      if (!['normal', 'noisy', 'down'].includes(aiMode)) return send(res, 400, { error: 'bad ai mode' });
      const report = await analyzeCached(pr, aiMode);
      return send(res, 200, report);
    }

    // ── 反馈 ────────────────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/feedback') {
      const body = await readBody(req);
      const { prId, fingerprint, verdict, finding = {}, owner, reason, days = 30 } = body;
      if (!prId || !fingerprint || !['useful', 'false-positive'].includes(verdict)) {
        return send(res, 400, { error: '参数不完整' });
      }

      const feedback = await loadFeedback();
      feedback.push({
        prId,
        fingerprint,
        verdict,
        ruleId: finding.ruleId ?? null,
        channel: finding.channel ?? null,
        severity: finding.severity ?? null,
        title: finding.title ?? null,
        at: new Date().toISOString(),
      });
      await writeJson(FEEDBACK_PATH, feedback);

      if (verdict === 'false-positive') {
        const suppressions = await loadSuppressions();
        if (!suppressions.some((s) => s.fingerprint === fingerprint)) {
          suppressions.push(
            makeSuppression(
              { fingerprint, ruleId: finding.ruleId, file: finding.file, severity: finding.severity },
              { owner: owner || 'demo-user', reason: reason || '人工判定误报', days: Number(days) || 30 },
            ),
          );
          await writeJson(SUPPRESSIONS_PATH, suppressions);
        }
        invalidate();
      }

      return send(res, 200, { ok: true, suppressions: (await loadSuppressions()).length });
    }

    // ── 撤销豁免 ────────────────────────────────────────────
    if (req.method === 'DELETE' && pathname.startsWith('/api/suppressions/')) {
      const fp = decodeURIComponent(pathname.split('/').pop());
      const suppressions = await loadSuppressions();
      const next = suppressions.filter((s) => s.fingerprint !== fp);
      await writeJson(SUPPRESSIONS_PATH, next);
      invalidate();
      return send(res, 200, { ok: true, removed: suppressions.length - next.length });
    }

    // ── 指标 ────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/metrics') {
      const feedback = await loadFeedback();
      const suppressions = await loadSuppressions();
      const byChannel = {};
      for (const f of feedback) {
        const ch = f.channel ?? 'unknown';
        byChannel[ch] ??= { useful: 0, falsePositive: 0 };
        if (f.verdict === 'useful') byChannel[ch].useful += 1;
        else byChannel[ch].falsePositive += 1;
      }
      const rate = (c) => {
        const total = c.useful + c.falsePositive;
        return total ? c.falsePositive / total : 0;
      };
      return send(res, 200, {
        feedbackTotal: feedback.length,
        suppressions: suppressions.length,
        byChannel,
        falsePositiveRate: Object.fromEntries(Object.entries(byChannel).map(([k, v]) => [k, rate(v)])),
      });
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return send(res, 200, { ok: true, prs: FIXTURES.length });
    }

    if (pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    return serveStatic(req, res, pathname);
  } catch (err) {
    return send(res, 500, { error: err?.message ?? 'internal error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`pr-guard 评审台  http://${HOST}:${PORT}`);
  console.log('演示 PR：1042 密钥+SQL / 1043 依赖漏洞 / 1044 仅建议 / 1045 TLS 校验');
});
