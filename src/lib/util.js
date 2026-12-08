import { createHash } from 'node:crypto';

/** 把疑似密钥打码，报告里只保留定位所需的前后几位。 */
export function maskSecret(value = '') {
  const s = String(value);
  if (s.length <= 8) return '*'.repeat(s.length);
  return `${s.slice(0, 4)}${'*'.repeat(Math.max(4, s.length - 8))}${s.slice(-4)}`;
}

/** 稳定指纹：用于去重、抑制基线和反馈回流。不含密钥原文。 */
export function fingerprint(ruleId, file, text) {
  const norm = String(text).replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(`${ruleId}|${file}|${norm}`).digest('hex').slice(0, 12);
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

export function truncate(s, n) {
  const str = String(s ?? '');
  return str.length <= n ? str : `${str.slice(0, n - 1)}…`;
}
