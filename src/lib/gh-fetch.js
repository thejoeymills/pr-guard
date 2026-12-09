/**
 * GitHub API 重试与限流处理。
 *
 * GitHub 的限流有两类：
 *   1. 主限流：403/429 + x-ratelimit-remaining: 0 + x-ratelimit-reset（UTC 秒）
 *   2. 二级限流：403 + retry-after（秒），常见于搜索、评论等写操作
 * 两者都要退避；但 401、404 这类错误不重试。
 */

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function retryAfterMs(res) {
  const headers = res.headers;
  if (!headers?.get) return null;
  const retryAfter = Number(headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;

  const remaining = headers.get('x-ratelimit-remaining');
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (remaining === '0' && Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - Date.now());
  }
  return null;
}

export function shouldRetry(res) {
  if (RETRYABLE_STATUS.has(res.status)) return true;
  if (res.status === 403) {
    const headers = res.headers;
    const remaining = headers?.get?.('x-ratelimit-remaining');
    const retryAfter = headers?.get?.('retry-after');
    return remaining === '0' || Boolean(retryAfter);
  }
  return false;
}

export async function ghFetchWithRetry(
  url,
  options = {},
  { fetchImpl = fetch, retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxWaitMs = 5000 } = {},
) {
  let lastResponse = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const res = await fetchImpl(url, options);
    if (!shouldRetry(res) || attempt === retries) return res;

    lastResponse = res;
    const wait = Math.min(retryAfterMs(res) ?? 400 * (attempt + 1), maxWaitMs);
    if (wait > 0) await sleep(wait);
  }

  return lastResponse;
}
