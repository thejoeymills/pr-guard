import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUnifiedDiff, diffStats, addedLineIndex } from '../src/lib/diff.js';

test('解析新增行号，跳过 +++ 头', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -10,3 +10,4 @@',
    ' const x = 1;',
    '-const y = 2;',
    '+const y = 3;',
    '+const z = 4;',
    ' export {};',
  ].join('\n');

  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, 'src/a.js');
  assert.equal(file.status, 'modified');
  assert.deepEqual(file.added.map((l) => [l.line, l.text]), [
    [11, 'const y = 3;'],
    [12, 'const z = 4;'],
  ]);
  assert.equal(file.removedCount, 1);
  assert.equal(file.addedCount, 2);
});

test('新增文件从第 1 行开始，hunk 数量不影响行号递增', () => {
  const diff = [
    'diff --git a/new.js b/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.js',
    '@@ -0,0 +1,3 @@',
    '+a',
    '+b',
    '+c',
  ].join('\n');
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.status, 'added');
  assert.deepEqual(file.added.map((l) => l.line), [1, 2, 3]);
  assert.deepEqual(diffStats([file]), { filesChanged: 1, added: 3, removed: 0 });
});

test('删除文件被标记且没有新增行', () => {
  const diff = [
    'diff --git a/old.js b/old.js',
    'deleted file mode 100644',
    '--- a/old.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-x',
    '-y',
  ].join('\n');
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.status, 'deleted');
  assert.equal(file.added.length, 0);
});

test('多文件 diff 各自建索引', () => {
  const diff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1,1 +1,2 @@',
    ' keep',
    '+add-a',
    'diff --git a/b.js b/b.js',
    '--- a/b.js',
    '+++ b/b.js',
    '@@ -5,0 +6,1 @@',
    '+add-b',
  ].join('\n');
  const files = parseUnifiedDiff(diff);
  const index = addedLineIndex(files);
  assert.deepEqual([...index.get('a.js')], [2]);
  assert.deepEqual([...index.get('b.js')], [6]);
});
