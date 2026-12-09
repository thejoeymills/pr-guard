const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { mode: 'normal', list: [], currentId: null, report: null, tab: 'findings', metrics: null };
let pendingAction = null;

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2600);
}

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const sortFindings = (list) =>
  [...list].sort(
    (a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.file.localeCompare(b.file) || a.line - b.line,
  );

/* ── 列表与加载 ─────────────────────────────────────── */

async function loadList() {
  const { items } = await api(`/api/prs?ai=${state.mode}`);
  state.list = items;
  renderList();
}

function renderList() {
  const rails = state.list;
  $('#railCount').textContent = String(rails.length);
  $('#prList').innerHTML = rails
    .map(
      (pr) => `
      <button class="pr-item ${pr.id === state.currentId ? 'on' : ''}" data-pr="${escapeHtml(pr.id)}">
        <div class="pr-top">
          <span class="pr-num">#${pr.number}</span>
          <span class="pill ${pr.decision}">${pr.decision.toUpperCase()}</span>
        </div>
        <div class="pr-title">${escapeHtml(pr.title)}</div>
        <div class="pr-meta">
          <span>${escapeHtml(pr.author)}</span><span class="dotsep">/</span>
          <span>${pr.blocking} 阻断 · ${pr.ai} 建议</span>
        </div>
      </button>`,
    )
    .join('');
}

async function openPr(id) {
  state.currentId = id;
  renderList();
  const report = await api(`/api/prs/${encodeURIComponent(id)}?ai=${state.mode}`);
  state.report = report;
  renderMain();
}

async function refresh() {
  await loadList();
  if (state.currentId) {
    state.report = await api(`/api/prs/${encodeURIComponent(state.currentId)}?ai=${state.mode}`);
    renderMain();
  }
  await loadMetrics();
}

async function loadMetrics() {
  try {
    state.metrics = await api('/api/metrics');
  } catch {
    state.metrics = null;
  }
  const m = state.metrics;
  const box = $('#miniMetrics');
  if (!m || !m.feedbackTotal) {
    box.innerHTML = `<div class="mm-row"><span>还没有人工反馈</span><b>—</b></div>
      <div class="mm-row"><span>点「误报」即可沉淀抑制</span><b>0</b></div>`;
    return;
  }
  const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
  box.innerHTML = `
    <div class="mm-row"><span>AI 误报率</span><b>${pct(m.falsePositiveRate.ai)}</b></div>
    <div class="mm-row"><span>确定性误报率</span><b>${pct(m.falsePositiveRate.deterministic)}</b></div>
    <div class="mm-row"><span>生效抑制</span><b>${m.suppressions}</b></div>`;
}

/* ── 主区渲染 ───────────────────────────────────────── */

function renderMain() {
  const r = state.report;
  const main = $('#main');
  if (!r) {
    main.innerHTML = '<div class="loading">加载中…</div>';
    return;
  }

  const det = r.channels.deterministic;
  const ai = r.channels.ai;
  const detFindings = sortFindings(det.findings);
  const aiFindings = sortFindings(ai.findings);
  const degraded = ai.status === 'degraded';

  main.innerHTML = `
    <div class="pr-head">
      <div>
        <h2>${escapeHtml(r.pr.title)}</h2>
        <div class="sub">
          <span>#${r.pr.number}</span>
          <span>${escapeHtml(r.pr.author)}</span>
          <code>${escapeHtml(r.pr.branch)} → ${escapeHtml(r.pr.base)}</code>
          <span>+${r.pr.stats.added} / −${r.pr.stats.removed} · ${r.pr.stats.filesChanged} 个文件</span>
        </div>
      </div>
    </div>

    <div class="verdict ${r.decision.status}">
      <span class="word">${r.decision.status.toUpperCase()}</span>
      <span class="why">${escapeHtml(r.decision.reason)}</span>
      <span class="exit">exit ${r.decision.exitCode}</span>
    </div>

    <div class="policy-strip">
      <span class="chip"><span class="k">阻断权</span><strong>确定性通道</strong> · critical / high</span>
      <span class="chip"><span class="k">AI 上限</span><strong>medium</strong> · 永不阻断</span>
      <span class="chip"><span class="k">豁免</span><strong>责任人 + 到期时间</strong></span>
      <span class="chip"><span class="k">模型</span>${escapeHtml(ai.model)}</span>
    </div>

    ${degraded ? `<div class="banner"><span>⚠</span><span>${escapeHtml(ai.degradedReason)}　门禁结论不受影响，CI 不会因此变红。</span></div>` : ''}

    <div class="tabs">
      <button class="tab ${state.tab === 'findings' ? 'on' : ''}" data-action="tab" data-tab="findings">问题清单 (${detFindings.length + aiFindings.length})</button>
      <button class="tab ${state.tab === 'diff' ? 'on' : ''}" data-action="tab" data-tab="diff">代码 diff</button>
    </div>

    ${state.tab === 'findings' ? renderFindings(r, detFindings, aiFindings) : renderDiff(r)}
  `;

  bindMain();
}

function renderFindings(r, detFindings, aiFindings) {
  const ai = r.channels.ai;
  return `
    ${renderDescription(r)}

    <section class="section">
      <div class="section-head">
        <h3>通道 A · 确定性扫描</h3>
        <span class="tag can-block">可阻断</span>
        <span class="count">${detFindings.length} 项 · ${r.channels.deterministic.latencyMs}ms</span>
      </div>
      ${detFindings.length ? detFindings.map((f) => findingCard(f, false)).join('') : emptyState('没有命中密钥、危险模式或依赖漏洞。')}
    </section>

    <section class="section">
      <div class="section-head">
        <h3>通道 B · AI 评审</h3>
        <span class="tag cannot-block">不可阻断</span>
        <span class="count">${aiFindings.length} 条 · ${ai.latencyMs}ms</span>
      </div>
      ${ai.summary ? `<div class="waived-note">${escapeHtml(ai.summary)}</div>` : ''}
      ${aiFindings.length ? aiFindings.map((f) => findingCard(f, true)).join('') : emptyState('没有额外建议。')}
      ${
        ai.truncated?.length
          ? `<div class="waived-note">${ai.truncated.length} 个文件超过 400 行，AI 只看了前 400 行（确定性扫描不受影响）。</div>`
          : ''
      }
      ${
        ai.dropped.length
          ? `<div class="waived-note">守卫拦截了 ${ai.dropped.length} 条异常输出（${[
              ...new Set(ai.dropped.map((d) => d.reason)),
            ]
              .map(reasonLabel)
              .join('、')}），未进入报告。</div>`
          : ''
      }
    </section>

    ${renderWaived(r)}

    <div class="metrics-bar">
      <div class="metric"><div class="k">门禁耗时</div><div class="v">${r.metrics.gateLatencyMs}<small>ms</small></div></div>
      <div class="metric"><div class="k">AI 耗时</div><div class="v">${r.metrics.aiLatencyMs}<small>ms</small></div></div>
      <div class="metric"><div class="k">AI 输出拦截</div><div class="v">${r.metrics.aiDropped}<small>条</small></div></div>
      <div class="metric"><div class="k">生效豁免</div><div class="v">${r.waived.length}<small>项</small></div></div>
    </div>
  `;
}

function findingCard(f, isAi) {
  const loc = `${f.file}:${f.line}`;
  const conf = Math.round((f.confidence ?? 0) * 100);
  return `
    <article class="finding ${f.severity}" data-fp="${escapeHtml(f.fingerprint)}">
      <div class="railbar"></div>
      <div class="f-main">
        <div class="f-top">
          <span class="sev ${f.severity}">${f.severity}</span>
          <span class="rule">${escapeHtml(f.ruleId)}${f.cve ? ` · ${escapeHtml(f.cve)}` : ''}</span>
          <span class="loc" data-action="jump" data-file="${escapeHtml(f.file)}" data-line="${f.line}">${escapeHtml(loc)}</span>
          ${f.anchor === 'file' ? '<span class="rule">整文件</span>' : ''}
          ${isAi ? `<span class="conf">置信 ${conf}%<span class="meter"><i style="width:${conf}%"></i></span></span>` : ''}
          ${f.severityDowngraded ? '<span class="rule">模型给出 high，已按策略降为 medium</span>' : ''}
        </div>
        <div class="f-title">${escapeHtml(f.title)}</div>
        <div class="f-why">${escapeHtml(f.why)}</div>
        ${f.evidence ? `<pre class="f-evidence">${escapeHtml(f.evidence)}</pre>` : ''}
        ${f.fix ? `<div class="f-fix"><b>建议</b>${escapeHtml(f.fix)}</div>` : ''}
      </div>
      <div class="f-actions">
        ${isAi ? '<button class="icon-btn ok" data-action="useful">有用</button>' : ''}
        <button class="icon-btn danger" data-action="waive" data-ai="${isAi ? '1' : '0'}">${isAi ? '误报' : '豁免'}</button>
      </div>
    </article>`;
}

function renderWaived(r) {
  if (!r.waived.length) return '';
  return `
    <section class="section">
      <div class="section-head">
        <h3>已豁免</h3>
        <span class="tag">仍可见 · 到期自动恢复</span>
        <span class="count">${r.waived.length} 项</span>
      </div>
      ${r.waived
        .map(
          (w) => `
        <div class="waived-item">
          <b>${escapeHtml(w.ruleId)}</b> · ${escapeHtml(w.file)}:${w.line} — ${escapeHtml(w.title)}
          <div class="waived-note">责任人 ${escapeHtml(w.waiver.owner)} · 原因「${escapeHtml(w.waiver.reason)}」 · 到期 ${escapeHtml(w.waiver.expiresAt.slice(0, 10))}
            <button class="icon-btn" data-action="revoke" data-fp="${escapeHtml(w.fingerprint)}">撤销豁免</button>
          </div>
        </div>`,
        )
        .join('')}
    </section>`;
}

function emptyState(text) {
  return `<div class="empty"><span>✓</span><span>${escapeHtml(text)}</span></div>`;
}

/** 极简 markdown 渲染，只支持标题、列表、行内代码。 */
function miniMarkdown(text) {
  const out = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('<!--')) continue;
    if (!line.trim()) {
      closeList();
      continue;
    }
    if (/^##\s+/.test(line)) {
      closeList();
      out.push(`<h4>${escapeHtml(line.replace(/^##\s+/, ''))}</h4>`);
    } else if (/^-\s+/.test(line)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(line.replace(/^-\s+/, ''))}</li>`);
    } else if (/^<sub>/.test(line)) {
      closeList();
      out.push(`<p class="desc-foot">${inline(line.replace(/<\/?sub>/g, ''))}</p>`);
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

function inline(text) {
  return escapeHtml(text).replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderDescription(r) {
  const d = r.description;
  if (!d?.text) return '';
  return `
    <section class="section">
      <div class="section-head">
        <h3>PR 描述（AI 生成）</h3>
        <span class="tag">不参与判定</span>
        <span class="count">${escapeHtml(d.source)} · ${d.latencyMs}ms</span>
      </div>
      <div class="desc-card">${miniMarkdown(d.text)}</div>
    </section>`;
}

function reasonLabel(reason) {
  return (
    {
      'unknown-file': '文件不在本次 diff 内',
      'line-not-in-diff': '行号不在新增行上',
      'duplicate-of-deterministic': '与确定性结论重复',
      duplicate: '重复结论',
      'over-cap': '超出条数上限',
      'missing-explanation': '缺少解释',
      'not-an-object': '格式非法',
    }[reason] ?? reason
  );
}

/* ── diff 渲染 ─────────────────────────────────────── */

function parseDiff(diff) {
  const files = [];
  let cur = null;
  let newLine = 0;
  let inHunk = false;

  for (const raw of String(diff ?? '').split('\n')) {
    if (raw.startsWith('diff --git ')) {
      cur = { path: '', status: 'modified', rows: [], added: 0, removed: 0 };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk && raw.startsWith('+++ ')) {
      cur.path = raw.slice(4).replace(/^b\//, '');
      continue;
    }
    if (!inHunk && raw.startsWith('--- ')) {
      if (raw.includes('/dev/null')) cur.status = 'added';
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      cur.rows.push({ kind: 'hunk', text: raw });
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('+')) {
      cur.rows.push({ kind: 'add', no: newLine, text: raw.slice(1) });
      cur.added += 1;
      newLine += 1;
    } else if (raw.startsWith('-')) {
      cur.rows.push({ kind: 'del', no: null, text: raw.slice(1) });
      cur.removed += 1;
    } else if (raw.startsWith(' ')) {
      cur.rows.push({ kind: 'ctx', no: newLine, text: raw.slice(1) });
      newLine += 1;
    }
  }
  return files;
}

function renderDiff(r) {
  const marks = new Map();
  for (const f of [...r.channels.deterministic.findings, ...r.channels.ai.findings]) {
    const key = `${f.file}:${f.line}`;
    const prev = marks.get(key);
    if (!prev || (SEVERITY_RANK[f.severity] ?? 9) < (SEVERITY_RANK[prev] ?? 9)) marks.set(key, f.severity);
  }

  const files = parseDiff(r.diff);
  return files
    .map((file) => {
      const rows = file.rows
        .map((row) => {
          if (row.kind === 'hunk') return `<div class="drow ctx"><span class="no"></span><span class="code">${escapeHtml(row.text)}</span></div>`;
          const sev = row.no != null ? marks.get(`${file.path}:${row.no}`) : null;
          const cls = ['drow', row.kind, sev ? `flagged ${sev}` : ''].filter(Boolean).join(' ');
          return `<div class="${cls}" data-file="${escapeHtml(file.path)}" data-line="${row.no ?? ''}">
            <span class="no">${row.no ?? ''}</span>
            <span class="code">${escapeHtml(row.text) || ' '}</span>
          </div>`;
        })
        .join('');
      return `
        <div class="file-block">
          <div class="file-head">
            <span class="path">${escapeHtml(file.path)}</span>
            <span>${file.status === 'added' ? '新增' : '修改'}</span>
            <span class="stat"><b>+${file.added}</b> <i>−${file.removed}</i></span>
          </div>
          ${rows}
        </div>`;
    })
    .join('');
}

/* ── 交互 ───────────────────────────────────────────── */

function bindMain() {
  const main = $('#main');
  main.onclick = (event) => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const { action } = el.dataset;

    if (action === 'tab') {
      state.tab = el.dataset.tab;
      renderMain();
      return;
    }
    if (action === 'jump') {
      jumpTo(el.dataset.file, Number(el.dataset.line));
      return;
    }
    if (action === 'useful') {
      const fp = el.closest('.finding').dataset.fp;
      const finding = findFinding(fp);
      if (finding) recordFeedback(finding, 'useful');
      return;
    }
    if (action === 'waive') {
      const fp = el.closest('.finding').dataset.fp;
      const finding = findFinding(fp);
      if (finding) openWaive(finding, el.dataset.ai === '1');
      return;
    }
    if (action === 'revoke') {
      revoke(el.dataset.fp);
    }
  };
}

function findFinding(fingerprint) {
  const r = state.report;
  if (!r) return null;
  return [...r.channels.deterministic.findings, ...r.channels.ai.findings].find((f) => f.fingerprint === fingerprint) ?? null;
}

async function jumpTo(file, line) {
  state.tab = 'diff';
  renderMain();
  const row = $$('.drow').find((el) => el.dataset.file === file && el.dataset.line === String(line));
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1500);
  }
}

async function recordFeedback(finding, verdict, extra = {}) {
  await api('/api/feedback', {
    method: 'POST',
    body: JSON.stringify({
      prId: state.report.pr.id,
      fingerprint: finding.fingerprint,
      verdict,
      finding: {
        ruleId: finding.ruleId,
        channel: finding.channel,
        severity: finding.severity,
        title: finding.title,
        file: finding.file,
      },
      ...extra,
    }),
  });
  toast(verdict === 'useful' ? '已记录：这条建议有用' : '已记录为误报，并生成 30 天抑制');
  await refresh();
}

async function revoke(fingerprint) {
  await api(`/api/suppressions/${encodeURIComponent(fingerprint)}`, { method: 'DELETE' });
  toast('已撤销豁免，该项恢复参与门禁');
  await refresh();
}

function openWaive(finding, isAi) {
  pendingAction = { finding, isAi };
  $('#waiveTitle').textContent = isAi ? '这条是误报？' : '豁免一项阻断问题';
  $('#waiveSub').textContent = isAi
    ? '记录后该条会被抑制（默认 30 天），并计入 AI 误报率的统计。'
    : '豁免会削弱门禁，必须填写责任人与到期时间；到期后自动恢复阻断。';
  $('#waiveForm').reset();
  $('#waiveDialog').showModal();
}

/* ── 启动 ───────────────────────────────────────────── */

$('#aiMode').addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-mode]');
  if (!btn) return;
  state.mode = btn.dataset.mode;
  $$('#aiMode button').forEach((b) => b.classList.toggle('on', b === btn));
  await refresh();
});

$('#prList').addEventListener('click', (event) => {
  const item = event.target.closest('[data-pr]');
  if (item) openPr(item.dataset.pr);
});

$('#waiveCancel').addEventListener('click', () => $('#waiveDialog').close());

$('#waiveForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!pendingAction) return;
  const form = new FormData(event.target);
  const { finding, isAi } = pendingAction;
  const owner = String(form.get('owner') ?? '').trim();
  const reason = String(form.get('reason') ?? '').trim();
  const days = Number(form.get('days') ?? 30);
  if (!owner || !reason) return;
  $('#waiveDialog').close();
  await recordFeedback(finding, 'false-positive', { owner, reason, days });
  pendingAction = null;
});

(async function init() {
  try {
    await loadMetrics();
    await loadList();
    if (state.list.length) await openPr(state.list[0].id);
  } catch (err) {
    $('#main').innerHTML = `<div class="empty">加载失败：${escapeHtml(err.message)}</div>`;
  }
})();
