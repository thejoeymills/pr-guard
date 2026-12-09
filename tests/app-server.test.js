import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { verifySignature, handleEvent } from '../src/app/server.js';
import { fixtureById } from '../src/fixtures/prs.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SECRET = 'webhook-secret';
const sign = (body) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

const payload = {
  action: 'opened',
  installation: { id: 42 },
  repository: { full_name: 'bugricee/pr-guard-demo' },
  pull_request: { number: 7 },
};

test('签名校验：正确/错误/缺失', () => {
  const body = Buffer.from(JSON.stringify(payload));
  assert.equal(verifySignature(body, sign(body), SECRET), true);
  assert.equal(verifySignature(body, 'sha256=deadbeef', SECRET), false);
  assert.equal(verifySignature(body, undefined, SECRET), false);
  assert.equal(verifySignature(body, sign(body), 'other'), false);
});

test('非 pull_request 事件直接跳过', async () => {
  const body = Buffer.from(JSON.stringify(payload));
  const result = await handleEvent({
    event: 'issues',
    payload,
    rawBody: body,
    signature: sign(body),
    secret: SECRET,
    appId: 1,
    privateKey,
  });
  assert.equal(result.status, 202);
  assert.equal(result.skipped, 'event:issues');
});

test('不处理的 action 直接跳过（例如 closed）', async () => {
  const body = Buffer.from(JSON.stringify({ ...payload, action: 'closed' }));
  const result = await handleEvent({
    event: 'pull_request',
    payload: { ...payload, action: 'closed' },
    rawBody: body,
    signature: sign(body),
    secret: SECRET,
    appId: 1,
    privateKey,
  });
  assert.equal(result.status, 202);
  assert.equal(result.skipped, 'action:closed');
});

test('签名错误返回 401，不执行任何分析', async () => {
  const body = Buffer.from(JSON.stringify(payload));
  let called = false;
  const result = await handleEvent({
    event: 'pull_request',
    payload,
    rawBody: body,
    signature: 'sha256=bad',
    secret: SECRET,
    appId: 1,
    privateKey,
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  assert.equal(result.status, 401);
  assert.equal(called, false);
});

test('opened 事件：换 installation token 并跑完整流程', async () => {
  const body = Buffer.from(JSON.stringify(payload));
  const pr = fixtureById(1042);
  const calls = [];

  const fetchImpl = async (url, opts = {}) => {
    calls.push(url);
    const json = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
    if (url.includes('/access_tokens')) return json({ token: 'installation-token' });
    if (/\/pulls\/7$/.test(url)) {
      if (String(opts.headers?.accept ?? '').includes('diff')) {
        return { ok: true, status: 200, text: async () => pr.diff };
      }
      return json({
        number: 7,
        title: pr.title,
        user: { login: 'lin.wei' },
        head: { ref: 'feat/x', sha: 'head123' },
        base: { ref: 'main' },
        body: '',
      });
    }
    return json({});
  };

  const result = await handleEvent({
    event: 'pull_request',
    payload,
    rawBody: body,
    signature: sign(body),
    secret: SECRET,
    appId: 12345,
    privateKey,
    fetchImpl,
    log: () => {},
  });

  assert.equal(result.status, 200);
  assert.equal(result.decision, 'block');
  assert.ok(calls.some((u) => u.includes('/access_tokens')));
  assert.ok(calls.some((u) => u.endsWith('/reviews')));
  assert.ok(calls.some((u) => u.endsWith('/check-runs')));
});
