/**
 * 成本核算。
 *
 * 目标不是精确到分，而是让"每个 PR 花多少钱"变成报告里的一个数字，
 * 这样调预算、换模型、改分层策略时能看到代价。
 */

export const DEFAULT_PRICE = {
  inputPerM: 1, // 每百万输入 token 的价格（元），默认按 DeepSeek 量级
  outputPerM: 2,
  currency: 'CNY',
};

export function resolvePrice(overrides = {}) {
  return {
    inputPerM: Number(process.env.LLM_PRICE_INPUT_PER_M ?? DEFAULT_PRICE.inputPerM),
    outputPerM: Number(process.env.LLM_PRICE_OUTPUT_PER_M ?? DEFAULT_PRICE.outputPerM),
    currency: process.env.LLM_PRICE_CURRENCY ?? DEFAULT_PRICE.currency,
    ...overrides,
  };
}

export function estimateCost({ inputTokens = 0, outputTokens = 0, price = resolvePrice() }) {
  const amount = (inputTokens / 1_000_000) * price.inputPerM + (outputTokens / 1_000_000) * price.outputPerM;
  return {
    inputTokens,
    outputTokens,
    amount: Number(amount.toFixed(6)),
    currency: price.currency,
  };
}
