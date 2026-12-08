import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUserPrompt } from '../src/ai/provider.js';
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
