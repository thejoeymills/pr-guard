import test from 'node:test';
import assert from 'node:assert/strict';
import { ghFetchWithRetry, shouldRetry } from '../src/lib/gh-fetch.js';

const res = (status, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k] ?? null },
  text: async () => '',
});

test('429 会按 retry-after 退避后重试', async () => {
  const waits = [];
  const calls = [];
  const fetchImpl = async () => {
    calls.push(1);
    return calls.length === 1 ? res(429, { 'retry-after': '2' }) : res(200);
  };
  const out = await ghFetchWithRetry('http://x', {}, { fetchImpl, sleep: async (ms) => waits.push(ms) });
  assert.equal(out.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [2000]);
});

test('主限流（x-ratelimit-remaining: 0）会重试', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1 ? res(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1) }) : res(200);
  };
  const out = await ghFetchWithRetry('http://x', {}, { fetchImpl, sleep: async () => {} });
  assert.equal(out.status, 200);
  assert.equal(calls, 2);
});

test('5xx 重试到上限后返回最后一次响应', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return res(502);
  };
  const out = await ghFetchWithRetry('http://x', {}, { fetchImpl, retries: 2, sleep: async () => {} });
  assert.equal(out.status, 502);
  assert.equal(calls, 3);
});

test('401 / 404 不重试', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return res(401);
  };
  await ghFetchWithRetry('http://x', {}, { fetchImpl, sleep: async () => {} });
  assert.equal(calls, 1);
  assert.equal(shouldRetry(res(404)), false);
  assert.equal(shouldRetry(res(403, { 'retry-after': '1' })), true);
});
