/**
 * 把「已修复」对应的旧 review thread 标记为 resolved。
 *
 * GitHub 没有 REST 接口做这件事，只能走 GraphQL：
 *   1. 查 PR 的所有 reviewThreads；
 *   2. 找到未 resolved、且首条评论里带 pr-guard:fp 标记的线程；
 *   3. 指纹属于「已修复」集合的，调用 resolveReviewThread。
 *
 * 失败不影响主流程：最差情况是旧线程保持未解决，状态评论仍然能看到三分类。
 */

const GRAPHQL = 'https://api.github.com/graphql';

const QUERY_THREADS = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100){
        nodes{ id isResolved comments(first:1){ nodes{ body } } }
      }
    }
  }
}`;

const MUTATION_RESOLVE = `mutation($id:ID!){
  resolveReviewThread(input:{threadId:$id}){ thread{ isResolved } }
}`;

export async function graphql(fetchImpl, token, query, variables) {
  const res = await fetchImpl(GRAPHQL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'pr-guard-action',
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`GraphQL ${res.status}：${text.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const json = JSON.parse(text);
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

export async function resolveFixedThreads(fetchImpl, token, repo, number, fixedFingerprints, log = console.log) {
  if (!fixedFingerprints.length) return { resolved: 0, skipped: 0 };
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) return { resolved: 0, skipped: 0 };

  try {
    const data = await graphql(fetchImpl, token, QUERY_THREADS, { owner, name, number });
    const threads = data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
    const targets = new Set(fixedFingerprints);
    let resolved = 0;
    let skipped = 0;

    for (const thread of threads) {
      if (thread.isResolved) continue;
      const body = thread.comments?.nodes?.[0]?.body ?? '';
      const m = /<!-- pr-guard:fp:([a-f0-9]{8,64}) -->/.exec(body);
      if (!m || !targets.has(m[1])) continue;

      try {
        await graphql(fetchImpl, token, MUTATION_RESOLVE, { id: thread.id });
        resolved += 1;
      } catch (err) {
        skipped += 1;
        log(`pr-guard: resolve 线程失败：${err.message}`);
      }
    }
    return { resolved, skipped };
  } catch (err) {
    log(`pr-guard: 读取 review threads 失败（${err.status ?? '?'}），跳过 resolve`);
    return { resolved: 0, skipped: 0 };
  }
}
