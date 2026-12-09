# PR Guard

> **AI 自动生成 PR 描述 + CI 里做初步代码审查。**
> 硬约束：AI 审查不能阻断合并；安全问题必须强阻断。
>

一句话方案：**两个通道、一套策略。确定性扫描器掌握唯一阻断权，LLM 只产出建议；两者通过「输出守卫 + 策略引擎」解耦，模型故障不会让 CI 变红。**

---

## 1. 约束怎么落地

| 约束 | 做法 | 代码 |
| --- | --- | --- |
| AI 不能阻断 | AI 的 `blocking` 恒为 false、severity 上限 medium；判定只读确定性通道 | `src/ai/guard.js`、`src/lib/policy.js` |
| 安全必须强阻断 | 密钥 / 危险模式 / 依赖漏洞由规则判定，命中即 critical/high | `src/scanners/*` |
| 误报会阻塞团队 | 豁免必须带 owner + 到期；行内 `pr-guard-ignore`；低置信度建议直接丢 | `src/lib/suppress.js`、`action.yml` |
| 描述不能覆盖人写的内容 | 正文为空才填；带标记的才刷新；人写过只给建议 | `src/action.js` |

---

## 2. 一分钟跑起来

```bash
npm test          # 79 条测试
npm run eval      # 50 条带标准答案的评测集
npm run verify    # 约束自检（结论 / 退出码 / AI 不可阻断）
npm start         # 本地评审台 http://127.0.0.1:4173
node src/cli.js 1042 --ai down
```

接真实模型（OpenAI 兼容；chat 与 responses 两种协议都支持）：

```bash
export LLM_BASE_URL=https://api.deepseek.com/v1
export LLM_API_KEY=sk-...
export LLM_MODEL=deepseek-chat
export LLM_API=auto
npm run ping-llm -- --models   # 先验连通性
```

---

## 3. 仓库结构

```
action.yml              GitHub Action 定义（输入输出、node24 入口）
src/
├── action-main.js      Action 入口（无条件执行，避免入口判断失配）
├── action.js           适配层：事件 → diff → 判定 → 回写（PR 描述/评论/annotations）
├── gitlab.mjs          GitLab 入口（MR → note + commit status）
├── cli.js              通用 CI 入口（任何平台可跑，退出码语义）
├── server.js           本地评审台（零依赖 HTTP）
├── platforms/gitlab.js GitLab 适配器（取 diff、发 note、写 status）
├── lib/
│   ├── diff.js         unified diff 解析：新增行 + 上下文行
│   ├── analyze.js      编排：描述 + 门禁 + AI + 预算 + 成本
│   ├── policy.js       唯一判定入口 decide()
│   ├── suppress.js     豁免（指纹 + owner + 到期）
│   ├── budget.js       token 估算、风险排序、分层预算
│   ├── cost.js         成本核算
│   ├── gh-fetch.js     GitHub API 重试/限流（429/403/5xx 退避）
│   └── util.js         打码、指纹、计时
├── scanners/
│   ├── secrets.js      7 条密钥规则
│   ├── patterns.js     12 条危险代码规则
│   ├── deps.js         离线 CVE 表 + 依赖解析
│   ├── custom.js       .pr-guard/rules.json 业务规则
│   ├── tools.js        gitleaks / semgrep 报告归一化
│   └── osv.js          OSV.dev 实时漏洞查询（缓存 + 超时）
├── ai/
│   ├── index.js        AI 通道：分块、降级、合并
│   ├── provider.js     双协议调用 + 提示词拼装 + 密钥脱敏 + 重试
│   ├── prompts.js      提示词注册表（review@3 / describe@1）
│   ├── context.js      上下文组装（约定/提交/文件头/调用方）
│   ├── mock.js         无模型时的启发式评审
│   ├── guard.js        输出守卫（五道闸 + 低置信过滤）
│   └── describe.js     PR 描述生成
├── app/                GitHub App 形态（JWT → installation token，含 webhook 服务）
└── fixtures/prs.js     4 个演示 PR
web/                    本地评审台前端
tests/                  79 条测试
eval/cases.mjs          50 条评测用例
docs/                   架构 / ADR / 评测 / 使用方式 / 配置
examples/               workflow、业务规则、团队约定示例
```

---

## 4. 一次 PR 的完整流程

```
① PR 事件
   Action 触发（on: pull_request）
   → action-main.js → runAction()

② 取数据
   GITHUB_EVENT_PATH → PR 号
   GET /pulls/{n}                    元数据
   GET /pulls/{n} (Accept: diff)     diff 文本
   GET /pulls/{n}/reviews            上次审到的 sha（增量用）

③ 解析
   diff.js：只保留新增行 + 上下文行

④ 通道 A：确定性扫描（唯一有阻断权）
   secrets / patterns / deps / custom.rules
   + 外部工具报告（gitleaks / semgrep 归一化）
   + OSV 实时查询（可选）
   → findings（规则ID、文件:行、证据、原因、修法）
   → 指纹去重 → 豁免过滤 → 行内忽略

⑤ 通道 B：AI 建议（永远没有阻断权）
   上下文组装：.pr-guard/conventions.md + 提交记录 + 文件头 + 调用方
   预算：风险排序 → 分层 → token 上限
   分块：最多 3 次调用
   → 模型输出 → 守卫五道闸 → 低置信过滤 → 去重 → 封顶 8 条

⑥ PR 描述
   正文为空 → 自动填；带标记 → 刷新；人写过 → 只给建议
   生成后二次脱敏

⑦ 判定
   policy.decide()：确定性 critical/high → BLOCK(exit 1)
                    否则有提示 → WARN(exit 0)
                    否则 → PASS(exit 0)

⑧ 回写
   状态评论（唯一一条，原地更新；按指纹分「新增 / 仍存在 / 已修复」）
   已修复项对应的旧 review thread 自动 resolve
   review 评论（汇总 + 行内，只读去重）
   check annotations（可选，需 checks: write）
   PR 正文（描述）
   退出码 → job 红绿
```

---

## 5. 判定策略

| 情况 | 结论 | 退出码 | 合并按钮 |
| --- | --- | --- | --- |
| 确定性 critical/high 且未豁免 | BLOCK | 1 | 灰 |
| 只有 medium/low 或 AI 建议 | WARN | 0 | 可点 |
| 干净 | PASS | 0 | 可点 |
| AI 降级 / 超时 | 不影响以上结论 | 不变 | 不变 |
| 豁免生效中 | 按剩余问题判定 | 按剩余 | 报告仍显示「已豁免」 |

`decide()` 是唯一入口；AI findings 根本不进 `blocking` 数组。

---

## 6. AI 通道细节

**提示词**（`src/ai/prompts.js`，版本化）：

- `review@3`：只评新增行、不重复确定性结论、severity 上限 medium、优先指出"会被这次改动弄坏的东西"，附两条好建议示例；
- `describe@1`：输出 JSON（摘要/改动/测试/风险），不评价安全。

**上下文**（`src/ai/context.js`，全部 best-effort，失败即跳过）：

| 来源 | 用途 | 上限 |
| --- | --- | --- |
| `.pr-guard/conventions.md` | 团队规范（错误处理、日志、i18n） | 1500 字 |
| 提交记录 | 理解改动意图 | 10 条 |
| 改动文件头部 | 看 imports / 声明 | 前 30 行 × 2 文件 |
| 调用方 | 发现"改签名炸调用方" | 3 个路径 |

**守卫**（`src/ai/guard.js`）：文件在 diff、行号在新增行、severity ≤ medium、不与确定性重复、去重封顶 8、置信度 < 35% 丢弃。

**预算**（`src/lib/budget.js`）：token 估算（CJK 1/字符、代码 3.5/字符）→ 上下文 − 输出预留 − 缓冲 → 风险文件优先 → 大 PR 分层（高风险逐行、其余摘要）→ 超预算整体跳过并记录。

**增量（默认关闭）**：默认每次让 AI 看完整 diff，便于判断修复是否引入新问题；开启 `incremental: true` 后只审 `compare(lastSha...head)` 的改动。状态存在 review 正文的 `<!-- pr-guard:last-sha:... -->` 标记里，不需要数据库。

**分块**：按 token 切最多 3 组分别调用，合并去重；成本上限固定。

**降级**：超时 / 429 / 5xx（退避重试 2 次）/ 脏 JSON / 401 → 一律降级为空建议，CI 不变红。

---

## 7. 外部工具与业务规则

工具先产出 JSON，pr-guard 归一化（不绑定工具版本）：

```bash
gitleaks detect --no-git --redact --report-format json --report-path leaks.json
semgrep --config p/ci --json --quiet . > semgrep.json
node src/cli.js --file pr.json --gitleaks leaks.json --semgrep semgrep.json --osv
```

本地或 CI 安装工具：gitleaks（单文件二进制，从 releases 下载）、semgrep（pip install semgrep）。\n\n- gitleaks → 密钥，critical 可阻断；
- semgrep → ERROR=high 可阻断、WARNING=medium 只提示；
- OSV → 按 diff 里的依赖版本实时查询，失败跳过；
- 工具结果只保留落在新增行上的部分。

业务规则写 JSON，不用改代码：

```json
[{ "id": "BIZ-001", "title": "禁止直连支付 SDK", "pattern": "from ['\"]pay-sdk['\"]",
   "severity": "high", "blocking": true, "why": "...", "fix": "..." }]
```

放在 `.pr-guard/rules.json`，Action 自动加载。规则要保持「正例 + 反例」都有测试覆盖。

---

## 8. 成本与性能

| 项 | 值 |
| --- | --- |
| 确定性扫描 | 毫秒级，无上限 |
| AI 调用 | 最多 3 分块，单次 20s 超时 |
| 每 PR 成本 | 演示 PR ≈ ¥0.0009（DeepSeek 价格） |
| 成本可配 | `LLM_PRICE_INPUT_PER_M` / `LLM_PRICE_OUTPUT_PER_M` |
| 报告字段 | `metrics.promptTokens` / `promptMode` / `cost` |

---

## 9. 评测与测试

- `npm test`：79 条，覆盖守卫、判定、降级、增量、分块、预算、限流、GitLab、annotations；
- `npm run eval`：50 条标注集（A 必须阻断 12 / B 必须放行 12 / C 提示不阻断 12 / D 对抗样本 14），当前 **50/50，误阻断 0，漏阻断 0**；
- 评测口径：只有 A 断言"必须 block"，其余断言"不得 block"（AI 建议是否出现不作为硬指标）。

---

## 10. 接入方式

| 形态 | 能不能用 | 说明 |
| --- | --- | --- |
| GitHub Action | ✅ 现在就能 | 加一个 workflow 文件，仓库无需改动 |
| GitHub App | ✅ 代码就绪 | `src/app/`：JWT、webhook 验签、installation token；需要服务器 |
| GitLab | ✅ 本地可跑 | `node src/gitlab.mjs --project group/repo --iid 3` |
| 任意 CI | ✅ | `node src/cli.js --file pr.json`，退出码即结论 |

每种形态的配置步骤见 [docs/usage.md](docs/usage.md)。

Action 需要的配置：`GITHUB_TOKEN`（自动）+ `LLM_API_KEY`（可选）+ 分支保护里把 `pr-guard` 设为 required check。

---

## 11. 代码管理

- 分支：`main` 只接受 PR；`feat/*`、`fix/*` 短生命周期；
- 发布：`v1` 是浮动标签，兼容变更直接移动；破坏性变更打 `v2`；
- 配置即代码：`.pr-guard/rules.json`（业务规则）、`.pr-guard/conventions.md`（团队约定）、`.pr-guard/suppressions.json`（豁免，必须有 owner + 到期）；
- 版本：报告里记录 `promptVersion`、模型名、成本，便于回滚与对账。

---

## 12. 已知边界

- 只评 diff，不做全仓库扫描；删除行不逐行扫描（只统计）；
- 上下文有限：调用方靠代码搜索（有速率限制），拿不到完整调用图；
- 语义漏洞仍需 Semgrep/CodeQL 这类工具，正则只能覆盖有固定形态的问题；
- 增量状态存在评论里，force push/rebase 时退化为全量；
- GitHub App 只服务 GitHub；GitLab 用适配器，其他平台用 CLI 兜底；
- 看板不做，直接用平台自带的 MR/PR 列表与 pipeline 记录。

---

## 13. 贡献与协议

- 贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)；
- 配置项（Action 输入、环境变量、仓库内文件）见 [docs/configuration.md](docs/configuration.md)；
- 许可证：[MIT](LICENSE)。