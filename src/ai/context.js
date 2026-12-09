/**
 * 上下文组装（Action 形态，不需要任何服务器）。
 *
 * 只喂 diff 时模型只能挑语法；补上四类上下文后，它才有机会发现
 * 「改了签名但调用方没改」「不符合团队错误处理约定」这类问题。
 *
 * 所有请求都是 best-effort：任何一项失败都跳过，绝不影响审核。
 */

const CAPS = {
  conventionsChars: 1500,
  fileHeadLines: 30,
  fileHeadFiles: 2,
  callers: 3,
  commits: 10,
  sectionChars: 2400,
};

async function getText(fetchImpl, token, path) {
  const res = await fetchImpl(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'pr-guard',
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!res.ok) {
    const err = new Error(`GitHub API ${path} → ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.text();
}

/** 读取仓库里的团队约定（可选）。 */
export async function loadConventions({ fetchImpl, token, repo, ref }) {
  try {
    const raw = await getText(fetchImpl, token, `/repos/${repo}/contents/.pr-guard%2Fconventions.md?ref=${ref}`);
    const data = JSON.parse(raw);
    if (!data?.content) return '';
    const text = Buffer.from(data.content, 'base64').toString('utf8');
    return text.slice(0, CAPS.conventionsChars);
  } catch {
    return '';
  }
}

/** 最近提交的标题，用来理解"这次改动的意图"。 */
export async function loadCommitSubjects({ fetchImpl, token, repo, number }) {
  try {
    const raw = await getText(fetchImpl, token, `/repos/${repo}/pulls/${number}/commits?per_page=100`);
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.slice(-CAPS.commits).map((c) => String(c.commit?.message ?? c.commit?.message ?? '').split('\n')[0]).filter(Boolean);
  } catch {
    return [];
  }
}

/** 改动文件的头部（imports / 声明），帮模型理解结构。 */
export async function loadFileHeads({ fetchImpl, token, repo, ref, files }) {
  const heads = [];
  const targets = files.filter((f) => /\.(?:js|ts|tsx|jsx|py|go|java)$/.test(f.path)).slice(0, CAPS.fileHeadFiles);
  for (const file of targets) {
    try {
      const raw = await getText(fetchImpl, token, `/repos/${repo}/contents/${encodeURIComponent(file.path)}?ref=${ref}`);
      const data = JSON.parse(raw);
      if (!data?.content) continue;
      const text = Buffer.from(data.content, 'base64').toString('utf8');
      heads.push({ path: file.path, head: text.split('\n').slice(0, CAPS.fileHeadLines).join('\n') });
    } catch {
      // 忽略：文件可能被删除、超大或权限不足
    }
  }
  return heads;
}

/** 谁引用了这个文件（GitHub 代码搜索，限 1 次查询）。 */
export async function loadCallers({ fetchImpl, token, repo, files }) {
  const target = files.find((f) => /^(?:src|app|lib)\//.test(f.path));
  if (!target) return [];
  const base = target.path.split('/').pop()?.replace(/\.(?:[jt]sx?|py|go|java)$/, '');
  if (!base) return [];
  try {
    const q = encodeURIComponent(`repo:${repo} "${base}"`);
    const raw = await getText(fetchImpl, token, `/search/code?q=${q}&per_page=${CAPS.callers}`);
    const data = JSON.parse(raw);
    return (data?.items ?? [])
      .map((i) => i.path)
      .filter((p) => p && p !== target.path)
      .slice(0, CAPS.callers);
  } catch {
    return []; // 搜索有速率限制，失败就当没有
  }
}

/** 把上下文渲染成提示词里的一段（有上限）。 */
export function renderContext({ conventions, commits, fileHeads, callers }) {
  const parts = [];
  if (conventions) parts.push(`### 团队约定\n${conventions}`);
  if (commits?.length) parts.push(`### 本次提交\n${commits.map((c) => `- ${c}`).join('\n')}`);
  if (fileHeads?.length) {
    parts.push(
      `### 改动文件头部\n${fileHeads.map((f) => `#### ${f.path}\n\`\`\`\n${f.head}\n\`\`\``).join('\n\n')}`,
    );
  }
  if (callers?.length) parts.push(`### 可能受影响的调用方\n${callers.map((c) => `- ${c}`).join('\n')}`);

  const text = parts.join('\n\n');
  return text.length > CAPS.sectionChars ? `${text.slice(0, CAPS.sectionChars)}\n…（已截断）` : text;
}

/** 一次组装全部上下文，返回渲染好的文本与统计。 */
export async function gatherContext({ fetchImpl, token, repo, number, ref, files }) {
  const [conventions, commits, fileHeads, callers] = await Promise.all([
    loadConventions({ fetchImpl, token, repo, ref }),
    loadCommitSubjects({ fetchImpl, token, repo, number }),
    loadFileHeads({ fetchImpl, token, repo, ref, files }),
    loadCallers({ fetchImpl, token, repo, files }),
  ]);

  return {
    text: renderContext({ conventions, commits, fileHeads, callers }),
    stats: {
      conventions: Boolean(conventions),
      commits: commits.length,
      fileHeads: fileHeads.length,
      callers: callers.length,
    },
  };
}

export { CAPS };
