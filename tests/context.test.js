import test from 'node:test';
import assert from 'node:assert/strict';
import { renderContext, gatherContext, CAPS } from '../src/ai/context.js';
import { buildUserPrompt } from '../src/ai/provider.js';
import { guardAiFindings } from '../src/ai/guard.js';

const files = [{ path: 'src/order.js', added: [{ line: 1, text: 'x' }], addedCount: 1, removedCount: 0 }];

test('上下文渲染：四段都在，且总长有上限', () => {
  const text = renderContext({
    conventions: '错误处理用 Result',
    commits: ['feat: 订单导出'],
    fileHeads: [{ path: 'src/order.js', head: "import { db } from './db.js';" }],
    callers: ['src/api/routes.ts'],
  });
  assert.match(text, /团队约定/);
  assert.match(text, /本次提交/);
  assert.match(text, /改动文件头部/);
  assert.match(text, /调用方/);

  const long = renderContext({ conventions: 'x'.repeat(10_000) });
  assert.ok(long.length <= CAPS.sectionChars + 40);
});

test('上下文组装：约定/提交/文件头/调用方全部走 API，失败时降级', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const json = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
    if (url.includes('/contents/') && url.includes('conventions')) {
      return json({ content: Buffer.from('错误处理用 Result').toString('base64') });
    }
    if (url.includes('/contents/')) {
      return json({ content: Buffer.from("import { db } from './db.js';\n").toString('base64') });
    }
    if (url.includes('/commits')) {
      return json([{ commit: { message: 'feat: 订单导出\n\n详情' } }]);
    }
    if (url.includes('/search/code')) {
      return json({ items: [{ path: 'src/api/routes.ts' }] });
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const ctx = await gatherContext({ fetchImpl, token: 't', repo: 'o/r', number: 7, ref: 'sha', files });
  assert.equal(ctx.stats.conventions, true);
  assert.equal(ctx.stats.commits, 1);
  assert.equal(ctx.stats.fileHeads, 1);
  assert.equal(ctx.stats.callers, 1);
  assert.match(ctx.text, /feat: 订单导出/);

  const failing = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const empty = await gatherContext({ fetchImpl: failing, token: 't', repo: 'o/r', number: 7, ref: 'sha', files });
  assert.equal(empty.text, '');
  assert.equal(empty.stats.commits, 0);
});

test('提示词里会带上项目上下文', () => {
  const prompt = buildUserPrompt({
    pr: { title: 't', author: 'a' },
    files,
    deterministic: [],
    context: '### 团队约定\n错误处理用 Result',
  });
  assert.match(prompt, /项目上下文/);
  assert.match(prompt, /错误处理用 Result/);
});

test('置信度低于 35% 的 AI 建议被丢弃', () => {
  const { findings, dropped } = guardAiFindings(
    [{ file: 'src/order.js', line: 1, category: 'logic', severity: 'low', title: 't', why: 'w', confidence: 0.2 }],
    files,
  );
  assert.equal(findings.length, 0);
  assert.equal(dropped[0].reason, 'low-confidence');
});
