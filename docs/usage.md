# 使用方式

五种形态，共用同一套判定核心（`analyzePr`），区别只在「谁触发、往哪回写」。

---

## 1. GitHub Action（推荐，零部署）

仓库根目录加 `.github/workflows/pr-guard.yml`：

```yaml
name: pr-guard
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions:
  contents: read
  pull-requests: write
  checks: write          # annotations 需要
jobs:
  guard:
    runs-on: ubuntu-latest
    steps:
      - uses: thejoeymills/pr-guard@v1
        with:
          fail_on: block
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          LLM_API_KEY: ${{ secrets.LLM_API_KEY }}
          LLM_BASE_URL: https://api.deepseek.com/v1
```

**生效前提**：Settings → Branches 把 `pr-guard` 设为 required check。

**产出**：PR 描述自动填、review 评论、行内建议、check annotations、job 红绿。

---

## 2. GitLab

```bash
export GITLAB_TOKEN=glpat-...
export GITLAB_BASE_URL=https://gitlab.example.com   # 自建才需要

node src/gitlab.mjs --project group/repo --iid 3
```

做的事：取 MR changes → 跑判定 → 发 MR note → 写 commit status（`failed` 会挡住合并）。

放进 `.gitlab-ci.yml`：

```yaml
pr-guard:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - GITLAB_TOKEN=$CI_JOB_TOKEN node src/gitlab.mjs --project "$CI_PROJECT_PATH" --iid "$CI_MERGE_REQUEST_IID"
```

---

## 3. 任意 CI / 本地命令

```bash
node src/cli.js 1042                     # 内置演示 PR
node src/cli.js --file pr.json           # 任意 diff 数据
node src/cli.js --file pr.json --json    # 机器可读报告
node src/cli.js --file pr.json --ai down # 演练模型故障
```

退出码：`0` 可合，`1` 被阻断。任何能跑命令的 CI 都能用。

---

## 4. 本地评审台（web/）

```bash
npm start        # http://127.0.0.1:4173
```

它把判定结果可视化：双通道分栏、点问题跳 diff 行、切「AI 正常/噪声/故障」演练、点误报→生成抑制。数据来自 `src/fixtures/prs.js` 的 4 个演示 PR。

适合：本地调试规则、演示双通道设计。生产审查不经过它。

---

## 5. GitHub App（需要一台服务器）

适合「组织内几十个仓库、不想每个仓库加 workflow」的场景。

```bash
# 1. 创建 App（权限：Contents read / Pull requests write / Checks write）
# 2. 安装到组织，下载私钥
# 3. 本地手动触发（不需要公网）
$env:GITHUB_APP_ID="123456"
$env:GITHUB_APP_KEY_PATH="D:\work\pr-guard\secrets\app.pem"
node src/app/cli.mjs --repo owner/name --pr 1

# 4. 自动触发（需要公网 HTTPS）
$env:GITHUB_WEBHOOK_SECRET="..."
node src/app/server.js     # POST /webhook，验签后处理 pull_request
```

---

## 6. 外部扫描工具

工具先产出 JSON，pr-guard 归一化：

```bash
gitleaks detect --no-git --redact --report-format json --report-path leaks.json
semgrep --config p/ci --json --quiet . > semgrep.json
node src/cli.js --file pr.json --gitleaks leaks.json --semgrep semgrep.json --osv
```

CI 里怎么装：

```yaml
- run: pip install --quiet semgrep
- run: |
    curl -sSL https://github.com/gitleaks/gitleaks/releases/download/v8.18.4/gitleaks_8.18.4_linux_x64.tar.gz | tar -xz gitleaks
    ./gitleaks detect --no-git --redact --report-format json --report-path leaks.json || true
```

---

## 7. 团队配置（仓库内文件）

| 文件 | 作用 |
| --- | --- |
| `.pr-guard/conventions.md` | 团队规范，注入 AI 提示词 |
| `.pr-guard/rules.json` | 业务规则（正则），可阻断 |
| `.pr-guard/suppressions.json` | 豁免，必须有 owner + 到期时间 |

示例见 `examples/`。

---

## 8. 验证与演示

```bash
npm test          # 79 条
npm run eval      # 50 条评测集
npm run verify    # 约束自检
npm start         # 本地评审台
```
