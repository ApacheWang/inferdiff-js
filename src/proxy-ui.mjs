export const dashboardCsp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'";

export const dashboardHtml = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>inferdiff · Proxy Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --base: #0b1018;
      --panel: #111a26;
      --line: #293546;
      --ink: #edf3fa;
      --muted: #aab9cb;
      --accent: #7de1c7;
      --breach: #ff9dad;
      --warning: #ffd184;
      --mono: ui-monospace, 'Cascadia Code', Consolas, monospace;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; background: var(--base); color: var(--ink); font: 14px/1.5 system-ui, sans-serif; }
    button, input { font: inherit; }
    button {
      color: var(--ink); background: #182434; border: 1px solid var(--line); border-radius: 7px;
      padding: 7px 12px; cursor: pointer; min-height: 36px;
    }
    button:hover:not(:disabled) { background: #243449; }
    button:disabled { opacity: .55; cursor: default; }
    button:focus-visible, input:focus-visible, summary:focus-visible, [tabindex]:focus-visible {
      outline: 2px solid var(--accent); outline-offset: 3px;
    }
    .shell { width: min(1350px, calc(100% - 64px)); margin-inline: auto; }
    .bar { border-bottom: 1px solid var(--line); background: #0e1621; }
    .bar .shell, .heading, .panel-head, .controls, .filters, .language, .inspector-actions {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    }
    .bar .shell { justify-content: space-between; padding-block: 12px; }
    .brand { display: flex; align-items: center; gap: 9px; font: 700 18px var(--mono); letter-spacing: -.04em; }
    .brand-mark { display: grid; place-items: center; width: 27px; height: 27px; border-radius: 7px; background: var(--accent); color: #102a26; }
    .language { gap: 4px; }
    .language button { min-height: 30px; padding: 3px 9px; border-color: transparent; background: transparent; color: var(--muted); }
    .language button[aria-pressed="true"], .filters button[aria-pressed="true"] {
      border-color: #3c7268; background: #19342f; color: var(--accent);
    }
    main.shell { padding-block: 38px 48px; }
    .heading { justify-content: space-between; align-items: end; gap: 18px; margin-bottom: 23px; }
    h1, h2, p, dl, dd, ul { margin: 0; }
    h1 { font-size: clamp(26px, 4vw, 38px); letter-spacing: -.04em; line-height: 1.15; }
    h2 { font-size: 17px; letter-spacing: -.015em; }
    .control-label, .connection { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); }
    .control-label { cursor: pointer; min-height: 36px; padding-inline: 4px 8px; }
    input { accent-color: var(--accent); width: 15px; height: 15px; margin: 0; }
    .connection { white-space: nowrap; }
    .connection::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .connection[data-state="live"] { color: var(--accent); }
    .connection[data-state="error"] { color: var(--breach); }
    .notice { color: var(--breach); margin-bottom: 12px; }
    .metrics { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-bottom: 20px; }
    .metrics div { padding: 14px 16px; border: 1px solid var(--line); border-radius: 9px; background: var(--panel); }
    .metrics dt, .inspector-fields dt { color: var(--muted); font-size: 12px; }
    .metrics dd { margin-top: 6px; font: 650 clamp(20px, 2.55vw, 30px)/1.2 var(--mono); overflow-wrap: anywhere; }
    .metrics .breach { color: var(--breach); }
    .metrics .warning { color: var(--warning); }
    .metrics .accent { color: var(--accent); }
    .workspace { display: grid; grid-template-columns: minmax(0, 1.8fr) minmax(290px, 1fr); gap: 16px; align-items: start; }
    .panel { min-width: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
    .panel-head { padding: 15px 17px; justify-content: space-between; border-bottom: 1px solid var(--line); }
    .filters { gap: 5px; }
    .filters button { padding: 4px 10px; min-height: 32px; border-radius: 20px; font-size: 12px; }
    #clear { color: var(--muted); background: transparent; }
    #clear:hover:not(:disabled) { color: var(--ink); background: #243449; }
    .scroll { overflow: auto; max-height: min(65vh, 610px); }
    table { width: 100%; border-collapse: separate; border-spacing: 0; text-align: start; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--line); text-align: start; }
    th { position: sticky; top: 0; z-index: 1; background: #172232; color: var(--muted); font-size: 12px; font-weight: 600; white-space: nowrap; }
    th:first-child, td:first-child { padding-inline-start: 17px; }
    tr:last-child td { border-bottom: 0; }
    tbody tr { cursor: pointer; }
    tbody tr:hover { background: #172433; }
    tbody tr[data-selected="true"] { background: #19312f; }
    tbody tr[data-selected="true"] td:first-child { box-shadow: inset 3px 0 var(--accent); }
    .route-button { background: transparent; border: 0; padding: 3px 0; min-height: 30px; font: 600 12px/1.4 var(--mono); text-align: start; overflow-wrap: anywhere; }
    .route-button:hover:not(:disabled) { background: transparent; color: var(--accent); }
    .route-label { display: block; color: var(--muted); font: 11px/1.4 system-ui, sans-serif; }
    .route-label.fallback { color: var(--accent); }
    .num { font-family: var(--mono); white-space: nowrap; }
    .tags { display: flex; gap: 4px; flex-wrap: wrap; }
    .tag { display: inline-block; padding: 2px 5px; border-radius: 4px; font: 600 11px/1.4 var(--mono); }
    .tag.p0 { color: var(--breach); background: #432631; }
    .tag.p1 { color: var(--warning); background: #423526; }
    .empty { min-height: 120px; padding: 28px 18px; color: var(--muted); }
    .inspector { padding: 15px 17px; }
    .inspector-path { font: 650 14px/1.5 var(--mono); overflow-wrap: anywhere; }
    .inspector-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px 14px; padding-block: 15px; }
    .inspector-fields dd { margin-top: 2px; overflow-wrap: anywhere; }
    .inspector-findings { border-top: 1px solid var(--line); padding-block: 13px; }
    .inspector-findings h3 { margin: 0 0 6px; font-size: 13px; }
    .inspector-findings p { color: var(--muted); }
    .inspector-findings ul { padding: 0; list-style: none; }
    .inspector-findings li { display: flex; align-items: baseline; gap: 8px; margin-top: 5px; }
    .inspector-findings .tag { flex-shrink: 0; }
    .inspector-actions { align-items: start; gap: 7px; margin-block: 2px 10px; }
    #copy { background: var(--accent); color: #102a26; border-color: transparent; font-weight: 650; }
    #copy:hover:not(:disabled) { background: #a5f0de; }
    #copy-status { flex-basis: 100%; color: var(--muted); }
    #copy-status:empty { display: none; }
    details { color: var(--muted); }
    summary { cursor: pointer; }
    pre { padding: 9px; border: 1px solid var(--line); border-radius: 6px; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.4 var(--mono); }
    .clipboard-proxy { position: fixed; left: -9999px; top: 0; }
    @media (max-width: 980px) {
      .metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .workspace { grid-template-columns: 1fr; }
      .scroll { max-height: min(48vh, 430px); }
    }
    @media (max-width: 520px) {
      .shell { width: calc(100% - 28px); }
      main.shell { padding-block: 26px; }
      .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
      .metrics div, .panel-head, .inspector { padding: 10px; }
      th, td { padding: 7px; }
      th:first-child, td:first-child { padding-inline-start: 10px; }
    }
  </style>
</head>
<body>
  <header class="bar">
    <div class="shell">
      <div class="brand"><span class="brand-mark" aria-hidden="true">i</span>inferdiff</div>
      <div class="controls">
        <span id="connection" class="connection" data-state="waiting" role="status" data-label="connecting">Connecting</span>
        <div class="language" role="group" aria-label="Language" data-aria="language">
          <button type="button" lang="en" data-lang="en" aria-pressed="true">EN</button>
          <button type="button" lang="zh-CN" data-lang="zh" aria-pressed="false">中文</button>
        </div>
      </div>
    </div>
  </header>
  <main class="shell">
    <div class="heading">
      <h1 data-label="title">Proxy Dashboard</h1>
      <div class="controls">
        <label class="control-label"><input id="auto-refresh" type="checkbox" checked><span data-label="auto">Auto-refresh</span></label>
        <button id="refresh" type="button" data-label="refresh">Refresh</button>
      </div>
    </div>
    <p id="notice" class="notice" role="alert" hidden></p>
    <dl class="metrics" aria-label="Proxy metrics" data-aria="metrics">
      <div><dt data-label="total">Total</dt><dd data-metric="requests_total">—</dd></div>
      <div><dt data-label="streaming">Streaming</dt><dd data-metric="streaming_requests">—</dd></div>
      <div><dt data-label="breachCount">P0 Breaches</dt><dd class="breach" data-metric="p0_breaches">—</dd></div>
      <div><dt data-label="warningCount">P1 Warnings</dt><dd class="warning" data-metric="p1_warnings">—</dd></div>
      <div><dt data-label="failovers">Failovers</dt><dd class="accent" data-metric="failovers_total">—</dd></div>
      <div><dt data-label="median">Median TTFT</dt><dd data-metric="median_ttft_ms">—</dd></div>
    </dl>
    <div class="workspace">
      <section class="panel" aria-labelledby="events-title">
        <div class="panel-head">
          <h2 id="events-title" data-label="events">Recent events</h2>
          <div class="controls">
            <div class="filters" role="group" aria-label="Filter events" data-aria="filters">
              <button type="button" data-filter="all" aria-pressed="true" data-label="all">All</button>
              <button type="button" data-filter="breaches" aria-pressed="false" data-label="breaches">Breaches</button>
              <button type="button" data-filter="failovers" aria-pressed="false" data-label="failovers">Failovers</button>
            </div>
            <button id="clear" type="button" data-label="clear" disabled>Clear history</button>
          </div>
        </div>
        <div id="event-list" class="scroll" role="region" tabindex="0" aria-labelledby="events-title" hidden>
          <table aria-labelledby="events-title">
            <thead><tr>
              <th scope="col" data-label="route">Route</th>
              <th scope="col">HTTP</th>
              <th scope="col">TTFT</th>
              <th scope="col" data-label="findings">Findings</th>
            </tr></thead>
            <tbody id="event-rows"></tbody>
          </table>
        </div>
        <p id="event-empty" class="empty" data-label="loading">Loading…</p>
      </section>
      <section class="panel" aria-labelledby="inspector-title">
        <div class="panel-head"><h2 id="inspector-title" data-label="inspector">Event inspector</h2></div>
        <p id="detail-empty" class="empty" data-label="choose">Select a request to inspect it.</p>
        <div id="detail" class="inspector" hidden>
          <p id="detail-path" class="inspector-path"></p>
          <dl id="detail-fields" class="inspector-fields"></dl>
          <div class="inspector-findings">
            <h3 data-label="findings">Findings</h3>
            <p id="no-findings" data-label="noFindings">No findings for this request.</p>
            <ul id="detail-findings"></ul>
          </div>
          <div class="inspector-actions">
            <button id="copy" type="button" data-label="copy">Copy Redacted Issue Markdown</button>
            <p id="copy-status" role="status"></p>
          </div>
          <details id="issue-preview"><summary data-label="preview">View issue Markdown</summary><pre id="issue-markdown"></pre></details>
        </div>
      </section>
    </div>
  </main>
  <script>
    'use strict';

    const words = {
      en: {
        title: 'Proxy Dashboard', language: 'Language', auto: 'Auto-refresh', refresh: 'Refresh', metrics: 'Proxy metrics',
        total: 'Total', streaming: 'Streaming', breachCount: 'P0 Breaches', warningCount: 'P1 Warnings', failovers: 'Failovers',
        median: 'Median TTFT', events: 'Recent events', filters: 'Filter events', all: 'All', breaches: 'Breaches',
        clear: 'Clear history', route: 'Route', findings: 'Findings', inspector: 'Event inspector',
        choose: 'Select a request to inspect it.', loading: 'Loading…', connecting: 'Connecting', live: 'Live', paused: 'Paused',
        offline: 'Unavailable', statusError: 'Could not load proxy status.', clearError: 'Could not clear history.',
        detailError: 'Could not load this event.', noEvents: 'No captured requests yet.', noMatch: 'No requests match this filter.',
        noFindings: 'No findings for this request.', fallback: 'Fallback', primary: 'Primary', dialect: 'Dialect',
        duration: 'Duration', frames: 'SSE frames', upstream: 'Upstream', preview: 'View issue Markdown',
        copy: 'Copy Redacted Issue Markdown', copied: 'Copied to clipboard.', copyError: 'Select the issue Markdown below to copy it.',
        D1: 'Malformed tool arguments reported as a successful completion.',
        D2: 'Unicode replacement character (U+FFFD) found in the stream.',
        D3: 'Parallel tool calls shared an index.',
        D4: 'The requested trailing usage chunk was missing.',
      },
      zh: {
        title: '代理仪表板', language: '语言', auto: '自动刷新', refresh: '刷新', metrics: '代理指标',
        total: '总请求数', streaming: '流式请求', breachCount: 'P0 违约', warningCount: 'P1 警告', failovers: '故障切换',
        median: '首片段延迟中位数', events: '最近事件', filters: '筛选事件', all: '全部', breaches: '违约',
        clear: '清空历史', route: '路由', findings: '检测结果', inspector: '事件详情',
        choose: '请选择一条请求查看详情。', loading: '正在加载…', connecting: '正在连接', live: '实时', paused: '已暂停',
        offline: '连接失败', statusError: '无法加载代理状态。', clearError: '无法清空历史。',
        detailError: '无法加载此事件。', noEvents: '尚未捕获请求。', noMatch: '没有符合筛选条件的请求。',
        noFindings: '此请求未发现异常。', fallback: '备用上游', primary: '主上游', dialect: '协议类型',
        duration: '总耗时', frames: 'SSE 帧数', upstream: '上游', preview: '查看问题报告 Markdown',
        copy: '复制脱敏问题报告 Markdown', copied: '已复制到剪贴板。', copyError: '请选择并复制下方的问题报告 Markdown。',
        D1: '工具参数损坏，但上游报告请求正常完成。',
        D2: '流中出现 Unicode 替换字符（U+FFFD）。',
        D3: '并行工具调用使用了相同的索引。',
        D4: '缺少请求中指定的流末用量块。',
      },
    };

    const get = id => document.getElementById(id);
    const auto = get('auto-refresh');
    const rows = get('event-rows');
    const copy = get('copy');
    const clear = get('clear');
    const refreshButton = get('refresh');
    const languages = document.querySelectorAll('[data-lang]');
    const filters = document.querySelectorAll('[data-filter]');
    const metrics = document.querySelectorAll('[data-metric]');
    let language = 'en';
    let filter = 'all';
    let snapshot;
    let selectedId = null;
    let detail;
    let detailRequest;
    let statusRequest;
    let clearing = false;
    let listKey;
    let statusError = false;
    let clearError = false;
    let detailError = false;
    let copyFeedback;

    const t = key => words[language][key];
    const eventId = event => String(event.id);
    const formatNumber = value => typeof value === 'number' ? value.toLocaleString(document.documentElement.lang) : '—';
    const milliseconds = value => typeof value === 'number' ? formatNumber(value) + ' ms' : '—';

    function element(tag, content, className) {
      const node = document.createElement(tag);
      if (content !== undefined) node.textContent = content;
      if (className) node.className = className;
      return node;
    }

    function findingTag(finding) {
      const tag = element('span', finding.id, 'tag ' + (finding.severity === 'P0' ? 'p0' : 'p1'));
      tag.title = t(finding.id) || finding.id;
      return tag;
    }

    function renderStatus() {
      const state = statusError ? 'error' : !snapshot ? 'waiting' : auto.checked ? 'live' : 'paused';
      const label = t({ error: 'offline', waiting: 'connecting', live: 'live', paused: 'paused' }[state]);
      const connection = get('connection');
      connection.dataset.state = state;
      if (connection.textContent !== label) connection.textContent = label;
      const notice = get('notice');
      const message = clearError ? t('clearError') : statusError ? t('statusError') : '';
      if (notice.textContent !== message) notice.textContent = message;
      notice.hidden = !message;
      clear.disabled = clearing || !snapshot?.events.length;
      refreshButton.disabled = clearing;
      for (const value of metrics) {
        const key = value.dataset.metric;
        value.textContent = key === 'median_ttft_ms' ? milliseconds(snapshot?.[key]) : formatNumber(snapshot?.[key]);
      }
    }

    function renderDetail() {
      const empty = get('detail-empty');
      empty.hidden = Boolean(detail);
      get('detail').hidden = !detail;
      if (!detail) {
        empty.textContent = t(detailError ? 'detailError' : selectedId === null ? 'choose' : 'loading');
        return;
      }
      get('detail-path').textContent = detail.path;
      const fields = [
        ['HTTP', formatNumber(detail.status)], [t('dialect'), detail.dialect || '—'],
        ['TTFT', milliseconds(detail.ttft_ms)], [t('duration'), milliseconds(detail.total_ms)],
        [t('frames'), formatNumber(detail.frame_count)], [t('upstream'), t(detail.failover_used ? 'fallback' : 'primary')],
      ];
      get('detail-fields').replaceChildren(...fields.map(([label, value]) => {
        const field = element('div');
        field.append(element('dt', label), element('dd', value, 'num'));
        return field;
      }));
      get('no-findings').hidden = detail.findings.length > 0;
      get('detail-findings').replaceChildren(...detail.findings.map(finding => {
        const item = element('li');
        const tag = findingTag(finding);
        tag.textContent = finding.id + ' · ' + finding.severity;
        item.append(tag, element('span', t(finding.id) || finding.id));
        return item;
      }));
      get('issue-markdown').textContent = detail.issue_markdown;
      get('copy-status').textContent = copyFeedback ? t(copyFeedback) : '';
    }

    function updateSelection() {
      for (const button of rows.querySelectorAll('[data-event]')) {
        const selected = button.dataset.event === selectedId;
        button.closest('tr').dataset.selected = selected;
        button.setAttribute('aria-current', selected ? 'true' : 'false');
      }
    }

    async function fetchJson(path, options) {
      const response = await fetch('/_inferdiff' + path, { cache: 'no-store', ...options });
      if (!response.ok) throw new Error('Dashboard request failed');
      if (response.status !== 204) return response.json();
    }

    async function selectEvent(id) {
      if (id === selectedId && !detailError) return;
      detailRequest?.abort();
      detailRequest = undefined;
      selectedId = id;
      detail = undefined;
      detailError = false;
      copyFeedback = undefined;
      get('issue-preview').open = false;
      updateSelection();
      renderDetail();
      if (id === null) return;

      const controller = new AbortController();
      detailRequest = controller;
      try {
        const event = await fetchJson('/event/' + encodeURIComponent(id), { signal: controller.signal });
        if (detailRequest !== controller) return;
        detail = event;
      } catch {
        if (detailRequest !== controller) return;
        detailError = true;
      }
      detailRequest = undefined;
      renderDetail();
    }

    function eventRow(event) {
      const row = element('tr');
      const route = element('td');
      const button = element('button', event.path, 'route-button');
      button.type = 'button';
      button.dataset.event = eventId(event);
      if (event.failover_used) button.append(element('span', t('fallback'), 'route-label fallback'));
      else if (event.dialect) button.append(element('span', event.dialect, 'route-label'));
      route.append(button);

      const findings = element('td');
      if (event.findings.length) {
        const tags = element('div', undefined, 'tags');
        tags.append(...event.findings.map(findingTag));
        findings.append(tags);
      } else {
        findings.textContent = '—';
      }
      row.append(route, element('td', formatNumber(event.status), 'num'),
        element('td', milliseconds(event.ttft_ms), 'num'), findings);
      return row;
    }

    function renderEvents() {
      const events = (snapshot?.events || []).filter(event => {
        if (filter === 'breaches') return event.findings.some(finding => finding.severity === 'P0');
        if (filter === 'failovers') return event.failover_used;
        return true;
      }).reverse();
      const empty = get('event-empty');
      empty.hidden = events.length > 0;
      get('event-list').hidden = !events.length;
      empty.textContent = t(!snapshot ? (statusError ? 'statusError' : 'loading') : filter === 'all' ? 'noEvents' : 'noMatch');

      if (!events.some(event => eventId(event) === selectedId)) {
        selectEvent(events.length ? eventId(events[0]) : null);
      }
      const key = JSON.stringify([language, events]);
      if (listKey === key) return;
      listKey = key;
      const focusId = rows.contains(document.activeElement) ? document.activeElement.dataset.event : undefined;
      rows.replaceChildren(...events.map(eventRow));
      updateSelection();
      if (focusId !== undefined) {
        const button = [...rows.querySelectorAll('[data-event]')].find(item => item.dataset.event === focusId);
        (button || get('event-list')).focus({ preventScroll: true });
      }
    }

    async function refresh() {
      if (statusRequest || clearing) return;
      const controller = new AbortController();
      statusRequest = controller;
      try {
        const data = await fetchJson('/status', { signal: controller.signal });
        if (statusRequest !== controller) return;
        snapshot = data;
        statusError = false;
      } catch {
        if (statusRequest !== controller) return;
        statusError = true;
      }
      statusRequest = undefined;
      renderStatus();
      renderEvents();
    }

    async function clearHistory() {
      clearing = true;
      clearError = false;
      statusRequest?.abort();
      statusRequest = undefined;
      renderStatus();
      try {
        await fetchJson('/clear', { method: 'POST' });
        snapshot = { ...snapshot, events: [], median_ttft_ms: null };
        renderEvents();
      } catch {
        clearError = true;
      } finally {
        clearing = false;
        renderStatus();
        refresh();
      }
    }

    function copyWithSelection(markdown) {
      const input = element('textarea', markdown, 'clipboard-proxy');
      input.readOnly = true;
      document.body.append(input);
      input.select();
      try {
        return document.execCommand('copy');
      } finally {
        input.remove();
        copy.focus({ preventScroll: true });
      }
    }

    async function copyIssue() {
      if (!detail) return;
      const event = detail;
      let copied = false;
      if (navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(event.issue_markdown);
          copied = true;
        } catch {
          // Try copying a selection before opening the preview.
        }
      }
      if (event !== detail) return;
      if (!copied) {
        try { copied = copyWithSelection(event.issue_markdown); } catch { copied = false; }
      }
      copyFeedback = copied ? 'copied' : 'copyError';
      get('copy-status').textContent = t(copyFeedback);
      if (!copied) get('issue-preview').open = true;
    }

    function changeLanguage(next) {
      language = next;
      document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
      document.title = 'inferdiff · ' + t('title');
      for (const node of document.querySelectorAll('[data-label]')) node.textContent = t(node.dataset.label);
      for (const node of document.querySelectorAll('[data-aria]')) node.setAttribute('aria-label', t(node.dataset.aria));
      for (const button of languages) button.setAttribute('aria-pressed', String(button.dataset.lang === next));
      renderStatus();
      renderEvents();
      renderDetail();
    }

    for (const button of languages) button.addEventListener('click', () => changeLanguage(button.dataset.lang));
    for (const button of filters) button.addEventListener('click', () => {
      filter = button.dataset.filter;
      for (const other of filters) other.setAttribute('aria-pressed', String(other === button));
      renderEvents();
    });
    rows.addEventListener('click', event => {
      const button = event.target.closest('tr')?.querySelector('[data-event]');
      if (button) selectEvent(button.dataset.event);
    });
    auto.addEventListener('change', () => {
      renderStatus();
      if (auto.checked) refresh();
    });
    refreshButton.addEventListener('click', refresh);
    clear.addEventListener('click', clearHistory);
    copy.addEventListener('click', copyIssue);
    const refreshIfVisible = () => {
      if (auto.checked && !document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', refreshIfVisible);
    setInterval(refreshIfVisible, 2000);
    refresh();
  </script>
</body>
</html>`;
