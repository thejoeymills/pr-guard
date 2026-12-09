import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUserPrompt, chatJson } from '../src/ai/provider.js';
import { parseUnifiedDiff } from '../src/lib/diff.js';
import { fixtureById } from '../src/fixtures/prs.js';

test('发给模型的 prompt 会先对命中密钥规则的行做脱敏', () => {
  const pr = fixtureById(1042);
  const files = parseUnifiedDiff(pr.diff);
  const prompt = buildUserPrompt({
    pr,
    files,
    deterministic: [
      { file: 'src/export/orders.js', line: 4, ruleId: 'SEC-AWS-AKID', category: 'secret', title: '硬编码密钥' },
    ],
  });

  assert.ok(!prompt.includes('AKIA4TQ7Z2M9XKPLW3VN'), '密钥原文被发给了模型');
  assert.match(prompt, /已脱敏/);
  assert.ok(prompt.includes('console.log'), '非敏感代码仍应参与评审');
});

test('中转站不支持 response_format 时自动去掉参数重试', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    if (body.response_format) {
      return { ok: false, status: 400, text: async () => 'unsupported parameter: response_format' };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }),
    };
  };

  const out = await chatJson({
    system: 's',
    user: 'u',
    baseUrl: 'http://192.168.31.144:8790/api/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl,
  });

  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].response_format, undefined);
});

test('鉴权失败（401）不重试，直接抛出', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: false, status: 401, text: async () => 'invalid api key' };
  };

  await assert.rejects(
    () => chatJson({ system: 's', user: 'u', baseUrl: 'http://x/api/v1', apiKey: 'bad', model: 'm', fetchImpl }),
    /401/,
  );
  assert.equal(calls, 1);
});
