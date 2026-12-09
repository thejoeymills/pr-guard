import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFindings, buildStatusComment, parseStatusData } from '../src/lib/status.js';
import { resolveFixedThreads } from '../src/lib/threads.js';

const f = (fingerprint, title = 't', file = 'a.js', line = 1, severity = 'high') => ({
  fingerprint,
  ruleId: 'R',
  title,
  file,
  line,
  severity,
});

test('三分类：新增 / 仍存在 / 已修复', () => {
  const current = [f('aaa'), f('bbb')];
  const previous = [f('bbb'), f('ccc')];
  const result = classifyFindings(current, previous);
  assert.deepEqual(result.added.map((x) => x.fingerprint), ['aaa']);
  assert.deepEqual(result.remaining.map((x) => x.fingerprint), ['bbb']);
  assert.deepEqual(result.fixed.map((x) => x.fingerprint), ['ccc']);
});

test('状态评论：首次运行显示「当前问题」，后续显示三分类', () => {
  const report = {
    pr: { headSha: 'abcdef1234' },
    decision: { status: 'block' },
    channels: {
      deterministic: { findings: [f('aaa', 'SQL 拼接', 'src/a.js', 2)] },
      ai: { findings: [], status: 'ok', model: 'm', degradedReason: null },
    },
    metrics: { gateLatencyMs: 1, aiLatencyMs: 2 },
    cost: { amount: 0.001 },
  };

  const first = buildStatusComment(report, []);
  assert.match(first, /当前问题 · 1/);

  const later = buildStatusComment(report, [f('bbb', '旧问题', 'src/b.js', 3)]);
  assert.match(later, /新增 · 1/);
  assert.match(later, /已修复 · 1/);
  assert.match(later, /旧问题/);

  const data = parseStatusData(later);
  assert.equal(data.findings[0].fingerprint, 'aaa');
});

test('resolve 已修复的 review thread，已 resolve 的跳过', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    if (String(body.query).includes('reviewThreads')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      { id: 'T1', isResolved: false, comments: { nodes: [{ body: '<!-- pr-guard:fp:aaaaaaa1 --> 问题' }] } },
                      { id: 'T2', isResolved: false, comments: { nodes: [{ body: '<!-- pr-guard:fp:bbbbbbb2 --> 问题' }] } },
                      { id: 'T3', isResolved: true, comments: { nodes: [{ body: '<!-- pr-guard:fp:ccccccc3 --> 问题' }] } },
                    ],
                  },
                },
              },
            },
          }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }) };
  };

  const result = await resolveFixedThreads(fetchImpl, 't', 'o/r', 7, ['aaaaaaa1', 'ccccccc3'], () => {});
  assert.equal(result.resolved, 1);
  const mutations = calls.filter((c) => String(c.query).includes('resolveReviewThread'));
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].variables.id, 'T1');
});

test('GraphQL 失败时不影响主流程', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'forbidden' });
  const result = await resolveFixedThreads(fetchImpl, 't', 'o/r', 7, ['aaaaaaa1'], () => {});
  assert.equal(result.resolved, 0);
});
