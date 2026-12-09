import test from 'node:test';
import assert from 'node:assert/strict';
import { generateDescription, mockDescription, redactSecrets, buildFileList, MARKER } from '../src/ai/describe.js';
import { parseUnifiedDiff } from '../src/lib/diff.js';
import { fixtureById } from '../src/fixtures/prs.js';

const pr = fixtureById(1042);
const files = parseUnifiedDiff(pr.diff);

test('本地也能生成结构化描述：摘要 / 改动 / 测试 / 风险', async () => {
  const d = await generateDescription({ pr, files });

  assert.equal(d.source, 'mock-heuristic');
  assert.equal(d.status, 'fallback');
  assert.ok(d.text.startsWith(MARKER));
  assert.match(d.text, /## 变更摘要/);
  assert.match(d.text, /## 主要改动/);
  assert.match(d.text, /src\/export\/orders\.js/);
  assert.match(d.text, /exportOrders/);
  assert.match(d.text, /## 测试/);
  assert.match(d.text, /未包含测试文件/);
});

test('描述里不会出现密钥原文', async () => {
  const d = await generateDescription({ pr, files });
  assert.ok(!d.text.includes('AKIA4TQ7Z2M9XKPLW3VN'), '描述泄露了密钥');

  const redacted = redactSecrets("const key = 'AKIA4TQ7Z2M9XKPLW3VN';");
  assert.ok(!redacted.includes('AKIA4TQ7Z2M9XKPLW3VN'));
  assert.match(redacted, /\*/);
});

test('发给模型的代码清单也会先脱敏（描述通道不能把密钥外发）', () => {
  const fileList = buildFileList(files);
  assert.ok(!fileList.includes('AKIA4TQ7Z2M9XKPLW3VN'), '提示词里出现了密钥原文');
  assert.match(fileList, /已脱敏/);
  assert.match(fileList, /console\.log/, '非敏感行应保留');
});

test('依赖变更与缺测试会写进风险提示', () => {
  const depFiles = parseUnifiedDiff(fixtureById(1043).diff);
  const data = mockDescription(fixtureById(1043), depFiles);
  assert.ok(data.risks.some((r) => /依赖/.test(r)));
});

test('描述会参考提交记录', async () => {
  const d = await generateDescription({ pr, files, commits: ['feat: 订单导出', 'fix: 补导出测试'] });
  assert.match(d.text, /2 个提交/);
});

test('模型不可用时退回本地生成，不抛异常', async () => {
  const d = await generateDescription(
    { pr, files },
    { provider: { baseUrl: 'http://127.0.0.1:9', apiKey: 'x', model: 'm' }, timeoutMs: 30 },
  );
  assert.equal(d.source, 'mock-heuristic');
  assert.match(d.text, /变更摘要/);
});
