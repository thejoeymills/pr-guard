# 架构说明

## 1. 分层与依赖

```
入口层（平台相关）
  action-main.js / action.js      GitHub Action
  app/server.js                   GitHub App webhook
  gitlab.mjs                      GitLab
  cli.js                          任意 CI
  server.js                       本地评审台
        │
        ▼
编排层（平台无关）
  lib/analyze.js       描述 + 门禁 + AI + 预算 + 成本，产出统一报告
        │
        ├──▶ 通道 A  scanners/*        规则、工具归一化、OSV、业务规则
        │        └── lib/suppress.js   豁免过滤
        │
        └──▶ 通道 B  ai/index.js
                 ├── ai/context.js     上下文组装（约定/提交/文件头/调用方）
                 ├── ai/provider.js    双协议 + 提示词 + 脱敏 + 重试
                 ├── ai/prompts.js     版本化提示词
                 ├── ai/guard.js       输出守卫
                 └── ai/describe.js    PR 描述
        │
        ▼
判定层
  lib/policy.js decide()  ← 唯一能决定阻断的地方
        │
        ▼
报告 + 退出码
```

**依赖方向是单向的**：入口 → 编排 → 通道 → 工具。`policy.js` 不依赖任何通道，只吃数组。

## 2. 核心数据结构

**Finding**（两通道统一）：

```js
{
  ruleId, channel: 'deterministic' | 'ai', category,
  severity: 'critical'|'high'|'medium'|'low'|'info',
  blocking: boolean,          // 只有确定性通道可能为 true
  file, line, evidence, why, fix, confidence,
  fingerprint                 // hash(ruleId|file|代码行)，用于去重/抑制
}
```

**Report**：

```js
{
  pr, policy,
  channels: {
    deterministic: { status, latencyMs, findings, canBlock: true },
    ai: { status, mode, findings, dropped, truncated, plan, promptVersion, canBlock: false }
  },
  decision: { status, exitCode, reason, blocking, warnings },
  waived, ignored, context, cost, description, metrics
}
```

## 3. 状态存在哪

| 状态 | 位置 | 生命周期 |
| --- | --- | --- |
| 豁免 | `.pr-guard/suppressions.json` | 跟随代码，有到期时间 |
| 上次审到的 sha | review 正文标记 | 跟随 PR |
| 已发过的建议指纹 | 行内评论标记 | 跟随 PR |
| 业务规则 / 团队约定 | `.pr-guard/*.md/json` | 跟随代码 |

**不引入数据库**：单仓库场景下，PR 和仓库本身就是最好的状态载体。

## 4. 关键设计决策

| 决策 | 原因 | 代价 |
| --- | --- | --- |
| 阻断权只给确定性通道 | 规则可复现、可审计、可回归 | 复杂逻辑漏洞只能提示 |
| 守卫层而非 prompt 约束 | prompt 是概率，守卫是保证 | 多一层代码与测试 |
| 只扫新增行 | 不背历史债 | 删除行/上下文风险会漏 |
| 豁免必须到期 | 防止静默放过 | 需要人填表 |
| 描述不覆盖人写内容 | 尊重作者 | 描述可能过期，需手动采纳建议 |
| AI 失败降级为空 | CI 不能因模型抖动变红 | 故障时少一轮建议 |
| 状态存 PR/仓库 | 零基础设施 | 无法跨仓库聚合，看板需要另做 |

## 5. 增量与力度的分工

```
门禁（规则）：始终全量 —— 安全边界不能有盲区
AI（模型）：增量     —— 只审新改动，省 token、少重复
```

这是刻意的：**安全不能靠"上次没报"来推断，AI 可以。**

## 6. 平台适配边界

- 核心只依赖 `diff` 文本与元数据；
- 平台差异收敛在入口层：取 diff、发评论、写状态；
- GitLab 的 `changes` 只给 hunk，`platforms/gitlab.js` 负责拼回 unified diff；
- GitLab 的"卡合并"用 commit status（`failed`），GitHub 用 required check。

## 7. 扩展点

| 想加什么 | 改哪里 |
| --- | --- |
| 新规则 | `scanners/patterns.js` 或 `.pr-guard/rules.json` |
| 新工具 | `scanners/tools.js` 加一个归一化函数 |
| 新平台 | 新增 `platforms/*.js`，复用 `analyzePr` |
| 新提示词 | `ai/prompts.js` 注册新版本 |
| 新上下文来源 | `ai/context.js` 加 loader，注意上限与降级 |
