import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUserPrompt, chatJson, callModel } from '../src/ai/provider.js';
import { runAiReview } from '../src/ai/index.js';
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

  assert.deepEqual(out.data, { ok: true });
  assert.equal(out.mode, 'chat');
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

test('Responses 协议：chat 接口 404 时自动切到 /responses 并解析 output', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.endsWith('/chat/completions')) {
      return { ok: false, status: 404, text: async () => 'not found' };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({
        output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }],
      }),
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

  assert.equal(out.mode, 'responses');
  assert.deepEqual(out.data, { ok: true });
  assert.ok(urls.some((u) => u.endsWith('/responses')));
  assert.ok(!urls.some((u) => u.includes('/chat/completions') && u.includes('/responses')));
});

test('callModel 把上下文拼进提示词，且不再出现 input is not defined', async () => {
  let sent;
  const fetchImpl = async (url, opts) => {
    sent = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ choices: [{ message: { content: '{"summary":"ok","findings":[]}' } }] }),
    };
  };

  const data = await callModel(
    {
      pr: { title: 't', author: 'a' },
      files: [{ path: 'a.js', added: [{ line: 1, text: 'x' }], addedCount: 1, removedCount: 0, context: [] }],
      deterministic: [],
      context: '团队约定：错误处理用 Result',
    },
    { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm', fetchImpl },
  );

  assert.equal(data.summary, 'ok');
  const user = sent.messages.find((m) => m.role === 'user').content;
  assert.match(user, /团队约定/);
});

test('模型报错时降级文案不重复前缀', async () => {
  const result = await runAiReview(
    {
      pr: { title: 't', author: 'a' },
      files: [{ path: 'a.js', added: [{ line: 1, text: 'x' }], addedCount: 1, removedCount: 0, context: [] }],
      deterministic: [],
    },
    {
      provider: { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' },
      fetchImpl: async () => {
        throw new Error('boom');
      },
    },
  );

  assert.equal(result.status, 'degraded');
  assert.equal(result.degradedReason, 'boom');
  assert.equal(result.findings.length, 0);
});

test('显式指定 responses 时不会先去试 chat', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ output_text: '{"ok":true}' }),
    };
  };

  const out = await chatJson({
    system: 's',
    user: 'u',
    baseUrl: 'http://x/api/v1',
    apiKey: 'k',
    model: 'm',
    api: 'responses',
    fetchImpl,
  });

  assert.equal(out.mode, 'responses');
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith('/responses'));
});
