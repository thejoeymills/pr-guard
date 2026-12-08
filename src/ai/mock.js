/**
 * 本地 Mock 评审器。
 *
 * 存在意义：没有 LLM Key 也能完整演示「AI 建议通道」，并且可以按需注入
 * 噪声（noisy）和故障（down），用来验证「误报会不会阻断」和「AI 挂了 CI 会不会挂」。
 * 真实接入见 provider.js，接口契约完全一致。
 */

const CATEGORY = {
  logic: 'logic',
  perf: 'performance',
  test: 'testing',
  style: 'style',
  obs: 'observability',
  maint: 'maintainability',
};

function finding(file, line, category, severity, title, why, suggestion, confidence, evidence) {
  return {
    file,
    line,
    category,
    severity,
    title,
    why,
    suggestion,
    confidence,
    evidence: evidence ?? '',
    anchor: 'line',
  };
}

export function mockAiReview(files, { noisy = false } = {}) {
  const findings = [];
  const corpus = files.flatMap((f) => f.added.map((l) => l.text)).join('\n');

  for (const file of files) {
    const added = file.added;
    if (!added.length) continue;

    // 1) 调试日志进主流程
    for (const { line, text } of added) {
      if (/\bconsole\.(log|debug|info)\s*\(|^\s*print\(/.test(text) && !/\btest\b/i.test(file.path)) {
        findings.push(
          finding(
            file.path,
            line,
            CATEGORY.obs,
            'low',
            '调试日志可能进入生产',
            '这类日志会带出内部字段，也会稀释真正的告警信号；线上排查应该走结构化日志。',
            '改用项目 logger（带 level），或直接删除调试输出。',
            0.78,
            text.trim(),
          ),
        );
        break;
      }
    }

    // 2) 空 catch / 吞异常
    const emptyCatch = added.find(({ text }) => /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(text));
    if (emptyCatch) {
      findings.push(
        finding(
          file.path,
          emptyCatch.line,
          CATEGORY.logic,
          'medium',
          '异常被静默吞掉',
          '空 catch 会让失败变成「看起来成功」，线上只能靠猜。',
          '至少记录 error 并带上上下文；确实可忽略时写注释说明原因。',
          0.86,
          emptyCatch.text.trim(),
        ),
      );
    }

    // 3) 魔法数字 / 超时写死
    const magic = added.find(({ text }) => /timeout\s*[:=]\s*\d{3,}\b|setTimeout\([^,]+,\s*\d{4,}\)/.test(text));
    if (magic) {
      findings.push(
        finding(
          file.path,
          magic.line,
          CATEGORY.maint,
          'low',
          '超时时间写死在调用点',
          '不同下游的合理超时不同，写死之后无法按环境调整，也容易被复制到别处。',
          '抽成配置项并给出默认值。',
          0.64,
          magic.text.trim(),
        ),
      );
    }

    // 4) TODO 没有关联单号
    const todo = added.find(({ text }) => /\b(TODO|FIXME)\b/.test(text) && !/(#\d+|https?:\/\/)/.test(text));
    if (todo) {
      findings.push(
        finding(
          file.path,
          todo.line,
          CATEGORY.maint,
          'info',
          'TODO 没有关联任务',
          '没有单号的 TODO 基本不会被清理，半年后没人知道上下文。',
          '补上 issue 链接，或直接在本 PR 完成。',
          0.9,
          todo.text.trim(),
        ),
      );
    }

    // 5) 大函数：新增行里出现跨度过大的函数体
    const fnBlocks = [];
    let depth = 0;
    let start = null;
    for (const { line, text } of added) {
      if (/(?:function\s+\w+|=>\s*\{|\)\s*\{)\s*$/.test(text)) {
        if (depth === 0) start = line;
        depth += 1;
      }
      if (/^\s*\}/.test(text)) {
        depth = Math.max(0, depth - 1);
        if (depth === 0 && start) {
          fnBlocks.push({ from: start, to: line, size: line - start });
          start = null;
        }
      }
    }
    const bigFn = fnBlocks.find((b) => b.size >= 40);
    if (bigFn) {
      findings.push(
        finding(
          file.path,
          bigFn.from,
          CATEGORY.maint,
          'medium',
          `函数体约 ${bigFn.size} 行，职责可能过重`,
          '超过 40 行的函数通常同时承担了校验、编排和 IO，单测很难覆盖全部分支。',
          '按「校验 / 编排 / IO」拆成 2–3 个函数，便于单独测试。',
          0.58,
          `函数起始于第 ${bigFn.from} 行`,
        ),
      );
    }

    // 6) 新增导出缺少任何调用方（粗判：在本次 diff 里找引用）
    const newExport = added.find(({ text }) => {
      if (!/^export\s+(?:async\s+)?(?:function|const|class)\s+\w+/.test(text)) return false;
      const name = /(?:function|const|class)\s+(\w+)/.exec(text)?.[1];
      if (!name) return false;
      const uses = corpus.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
      return uses <= 1;
    });
    if (newExport) {
      findings.push(
        finding(
          file.path,
          newExport.line,
          CATEGORY.logic,
          'info',
          '新增导出未见调用方',
          '如果是给后续 PR 预留，建议标注；否则可能是死代码。',
          '确认调用方，或在 PR 描述里说明后续计划。',
          0.42,
          newExport.text.trim(),
        ),
      );
    }
  }

  // 7) 改了源码但没动测试
  const hasSrc = files.some((f) => /^(?:src|app|lib)\//.test(f.path) && !/\.(?:md|json|css|html)$/.test(f.path));
  const hasTest = files.some((f) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/.test(f.path));
  if (hasSrc && !hasTest) {
    const target = files.find((f) => /^(?:src|app|lib)\//.test(f.path) && f.added.length);
    if (target) {
      findings.push({
        ...finding(
          target.path,
          target.added[0].line,
          CATEGORY.test,
          'medium',
          '行为变更没有配套测试',
          '这个 PR 改了运行时代码，但 diff 里没有任何测试文件；回归只能靠人工。',
          '至少补一个覆盖新分支的单测，或说明为什么无法测试。',
          0.7,
          target.path,
        ),
        anchor: 'file',
      });
    }
  }

  if (noisy) {
    // 故意注入的误报：用来演示「抑制基线」和误报率看板
    for (const file of files) {
      const cryptoLine = file.added.find(({ text }) => /from ['"](?:node:)?crypto['"]|require\(['"](?:node:)?crypto['"]\)/.test(text));
      if (cryptoLine) {
        findings.push(
          finding(
            file.path,
            cryptoLine.line,
            CATEGORY.style,
            'medium',
            '检测到加密库调用，可能存在弱加密',
            '加密算法选择存在风险。',
            '请人工确认。',
            0.23,
            cryptoLine.text.trim(),
          ),
        );
        break;
      }
    }
    const localhost = files.flatMap((f) => f.added.map((l) => ({ file: f.path, ...l }))).find((l) => /localhost/.test(l.text));
    if (localhost) {
      findings.push(
        finding(
          localhost.file,
          localhost.line,
          CATEGORY.style,
          'medium',
          '硬编码内网地址，疑似 SSRF',
          '请求目标写死在代码里。',
          '请改为配置项。',
          0.19,
          localhost.text.trim(),
        ),
      );
    }

    // 故意注入的非法输出：演示守卫如何拦截「幻觉行号」和「越权 severity」
    const first = files.find((f) => f.added.length);
    if (first) {
      findings.push(
        finding(first.path, 9999, CATEGORY.logic, 'high', '这里可能空指针', '第 9999 行存在未判空访问。', '加判空。', 0.4),
      );
      findings.push(
        finding('vendor/legacy.js', 1, 'security', 'critical', '疑似后门调用', '该文件存在可疑外联。', '删除。', 0.2),
      );
      findings.push(
        finding(first.path, first.added[0].line, 'security', 'critical', '疑似注入风险', '模型认为这里需要人工确认。', '请安全同学复核。', 0.35),
      );
    }
  }

  return findings.slice(0, 12);
}
