import test from 'node:test';
import assert from 'node:assert/strict';
import { toUnifiedDiff, processMergeRequest } from '../src/platforms/gitlab.js';

test('GitLab changes → unified diff', () => {
  const diff = toUnifiedDiff([
    { old_path: 'src/a.js', new_path: 'src/a.js', diff: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n const c = 3;\n' },
  ]);
  assert.match(diff, /^diff --git a\/src\/a\.js b\/src\/a\.js/m);
  assert.match(diff, /^\+const b = 2;/m);
});

test('GitLab 流程：取 MR → 判定 → 发 note + commit status', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body });
    const json = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
    if (url.includes('/changes')) {
      return json({
        title: 'feat: 订单导出',
        author: { username: 'lin.wei' },
        source_branch: 'feat/x',
        target_branch: 'main',
        sha: 'abc123',
        description: '',
        changes: [
          {
            old_path: 'src/leak.js',
            new_path: 'src/leak.js',
            diff: "@@ -0,0 +1,2 @@\n+const k = 'AKIA4TQ7Z2M9XKPLW3VN';\n+export const ok = 1;\n",
          },
        ],
      });
    }
    return json({});
  };

  const result = await processMergeRequest({
    fetchImpl,
    token: 't',
    project: 'group/repo',
    iid: 3,
    log: () => {},
  });

  assert.equal(result.report.decision.status, 'block');
  const note = calls.find((c) => c.url.includes('/notes'));
  const status = calls.find((c) => c.url.includes('/statuses/'));
  assert.ok(note && status);
  assert.equal(JSON.parse(status.body).state, 'failed');
  assert.match(JSON.parse(note.body).body, /PR Guard · BLOCK/);
});
