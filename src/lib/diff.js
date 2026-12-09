/**
 * 极简 unified diff 解析器。
 * 只关心一件事：这个 PR 在哪些文件的哪些「新增行」上动了手。
 * 确定性扫描与 AI 审查都只允许看新增行 —— 避免把历史遗留问题算到本次 PR 头上。
 */

const stripPrefix = (p) => p.replace(/^[ab]\//, '').trim();

export function parseUnifiedDiff(diff = '') {
  const files = [];
  let cur = null;
  let newLine = 0;
  let inHunk = false;

  for (const raw of String(diff).split(/\r?\n/)) {
    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      cur = {
        path: m ? m[2] : null,
        previousPath: m ? m[1] : null,
        status: 'modified',
        added: [],
        context: [],
        addedCount: 0,
        removedCount: 0,
        hunks: [],
      };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;

    if (!inHunk && raw.startsWith('--- ')) {
      cur.previousPath = stripPrefix(raw.slice(4));
      continue;
    }
    if (!inHunk && raw.startsWith('+++ ')) {
      const p = stripPrefix(raw.slice(4));
      if (p === '/dev/null') cur.status = 'deleted';
      else cur.path = p;
      continue;
    }
    if (raw.startsWith('new file mode')) { cur.status = 'added'; continue; }
    if (raw.startsWith('deleted file mode')) { cur.status = 'deleted'; continue; }
    if (raw.startsWith('rename from ')) { cur.previousPath = raw.slice(12); cur.status = 'renamed'; continue; }
    if (raw.startsWith('rename to ')) { cur.path = raw.slice(10); continue; }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[3]);
      cur.hunks.push(raw);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;

    if (raw.startsWith('+')) {
      cur.added.push({ line: newLine, text: raw.slice(1) });
      cur.addedCount += 1;
      newLine += 1;
    } else if (raw.startsWith('-')) {
      cur.removedCount += 1;
    } else if (raw.startsWith(' ')) {
      // 上下文行：不进扫描，但保留下来给 AI 看「改动前后是什么」
      cur.context.push({ line: newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith('\\')) {
      // "\ No newline at end of file"
    }
  }

  return files.filter((f) => f.path);
}

/** 新增行集合，供 AI 输出做「行号合法性」校验。 */
export function addedLineIndex(files) {
  const map = new Map();
  for (const f of files) map.set(f.path, new Set(f.added.map((l) => l.line)));
  return map;
}

export function diffStats(files) {
  return {
    filesChanged: files.length,
    added: files.reduce((n, f) => n + f.addedCount, 0),
    removed: files.reduce((n, f) => n + f.removedCount, 0),
  };
}
