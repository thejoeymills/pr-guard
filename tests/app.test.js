import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { createAppJwt, processPullRequest } from '../src/app/github-app.js';
import { fixtureById } from '../src/fixtures/prs.js';

test('App JWT：header/payload 正确，签名可验证', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = createAppJwt({ appId: 12345, privateKey, now: 1_700_000_000 });
  const [h, p, s] = jwt.split('.');

  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(header.alg, 'RS256');
  assert.equal(payload.iss, '12345');
  assert.equal(payload.exp - payload.iat, 600);

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${h}.${p}`);
  assert.equal(verifier.verify(publicKey, Buffer.from(s, 'base64url')), true);
});

test('App 流程：读 PR → 分析 → 发 review → 建 check run', async () => {
  const pr = fixtureById(1042);
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body });
    const text = async (v) => JSON.stringify(v);
    if (/\/pulls\/7$/.test(url)) {
      if (String(opts.headers?.accept ?? '').includes('diff')) {
        return { ok: true, status: 200, text: async () => pr.diff };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            number: 7,
            title: pr.title,
            user: { login: 'lin.wei' },
            head: { ref: 'feat/x', sha: 'head123' },
            base: { ref: 'main' },
            body: '',
          }),
      };
    }
    if (url.endsWith('/reviews') || url.endsWith('/check-runs')) return { ok: true, status: 200, text: async () => '{}' };
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const result = await processPullRequest({
    token: 't',
    repo: 'acme/shop',
    number: 7,
    fetchImpl,
    log: () => {},
  });

  assert.equal(result.report.decision.status, 'block');
  const review = calls.find((c) => c.url.endsWith('/reviews'));
  const check = calls.find((c) => c.url.endsWith('/check-runs'));
  assert.ok(review && check);
  assert.equal(JSON.parse(check.body).conclusion, 'failure');
  assert.equal(JSON.parse(review.body).event, 'COMMENT');
});
