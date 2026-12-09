# 配置参考

## Action 输入

| 输入 | 默认值 | 说明 |
| --- | --- | --- |
| `llm_model` | `deepseek-chat` | 模型名 |
| `llm_base_url` | 空 | 模型网关地址；留空走内置启发式 |
| `llm_api` | `auto` | `chat` / `responses` / `auto` |
| `llm_timeout_ms` | `20000` | 单次模型调用超时 |
| `ai_mode` | `normal` | `normal` / `noisy` / `down`（后两个用于演练） |
| `fail_on` | `block` | `block` / `warn` / `never` |
| `on_error` | `pass` | 接入层异常时是否阻断 |
| `post_comments` | `true` | 是否发 review 评论 |
| `annotations` | `true` | 是否写 check annotations（需要 `checks: write`） |
| `status_comment` | `true` | 是否维护一条原地更新的「当前状态」评论 |
| `context` | `true` | 是否组装上下文 |
| `incremental` | `false` | AI 只审新增改动（省 token，但视角变窄） |
| `tool_reports` | 空 | 外部工具报告，格式 `gitleaks=leaks.json,semgrep=semgrep.json` |
| `osv` | `false` | 是否查 OSV 漏洞库 |
| `github_token` | 空 | 也可用环境变量 `GITHUB_TOKEN` |

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_API` | 模型接入 |
| `LLM_CONTEXT_TOKENS` / `LLM_MAX_OUTPUT_TOKENS` | 提示词预算 |
| `LLM_PRICE_INPUT_PER_M` / `LLM_PRICE_OUTPUT_PER_M` / `LLM_PRICE_CURRENCY` | 成本核算 |
| `PR_GUARD_PROMPT_VERSION` | 指定提示词版本（`review@3` 等） |
| `GITLAB_TOKEN` / `GITLAB_BASE_URL` | GitLab 入口 |
| `GITHUB_APP_ID` / `GITHUB_APP_KEY_PATH` / `GITHUB_WEBHOOK_SECRET` | App 形态 |

## 仓库内配置

| 文件 | 作用 |
| --- | --- |
| `.pr-guard/conventions.md` | 团队规范，注入 AI 提示词（最多 1500 字） |
| `.pr-guard/rules.json` | 业务规则，可阻断 |
| `.pr-guard/suppressions.json` | 豁免，必须含 `owner`、`reason`、`expiresAt` |

### rules.json 格式

```json
[
  {
    "id": "BIZ-001",
    "title": "禁止直接调用支付 SDK",
    "pattern": "from ['\"]pay-sdk['\"]",
    "severity": "high",
    "blocking": true,
    "why": "直连会绕过风控与对账",
    "fix": "改用内部 payments 模块"
  }
]
```

### suppressions.json 格式

```json
[
  {
    "fingerprint": "abc123def456",
    "ruleId": "SEC-TLS-VERIFY-OFF",
    "file": "src/api/client.js",
    "owner": "wang.lei",
    "reason": "联调证书 3 天后更换",
    "expiresAt": "2026-12-12T00:00:00Z"
  }
]
```

指纹按「规则 + 文件 + 代码行」计算，代码一改自动失效。

## 预算与成本

| 项 | 默认 |
| --- | --- |
| 上下文窗口 | 32,000 tokens |
| 输出预留 | 2,000 tokens |
| 估算缓冲 | 1,000 tokens |
| 单文件逐行 | 400 行 |
| 分层阈值 | 新增 > 300 行 或 > 10 个文件 |
| 确定性扫描 | 无上限 |

确定性扫描永远全量；AI 通道按预算裁剪并在报告 `channels.ai.plan` 中说明。
