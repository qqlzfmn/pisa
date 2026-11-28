/**
 * 控制台单页：内联样式与原生脚本，不打包、不引框架。
 * 所有数据渲染都走 createElement + textContent，prompt 与日志不经过 innerHTML。
 * 配置中心体积较大，HTML 与脚本片段拆在 web-ui-config.ts。
 */
import { CONFIG_HTML, CONFIG_SCRIPT } from "./web-ui-config";
import { MODAL_FACTORY } from "./web-ui-modal";

export const WEB_UI = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pisa 控制台</title>
<style>
  :root { color-scheme: light dark; --line: #d0d7de; --muted: #6a737d; --accent: #1f6feb; --bad: #cf222e; --ok: #1a7f37; --bg: #f6f8fa; }
  @media (prefers-color-scheme: dark) { :root { --line: #30363d; --muted: #8b949e; --accent: #58a6ff; --bad: #ff7b72; --ok: #3fb950; --bg: #161b22; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system, "Segoe UI", "PingFang SC", sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--bg); z-index: 2; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; }
  h2 { font-size: 14px; margin: 0 0 8px; display: flex; align-items: center; gap: 8px; }
  h3 { font-size: 13px; margin: 14px 0 6px; }
  main { padding: 16px; display: grid; gap: 16px; max-width: 1400px; }
  section { border: 1px solid var(--line); border-radius: 6px; padding: 12px; }
  .spacer { flex: 1; }
  .muted { color: var(--muted); font-size: 12px; }
  .badge { font-size: 12px; font-weight: normal; color: var(--muted); }
  .bad { color: var(--bad); }
  .ok { color: var(--ok); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; white-space: nowrap; }
  td.prompt { max-width: 520px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  td.num { white-space: nowrap; }
  button, select, textarea, input { font: inherit; color: inherit; }
  button { border: 1px solid var(--line); background: transparent; border-radius: 6px; padding: 3px 10px; cursor: pointer; }
  button:hover { border-color: var(--accent); color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger:hover { border-color: var(--bad); color: var(--bad); }
  button:disabled { opacity: .45; cursor: default; border-color: var(--line); color: inherit; }
  button.link { border: 0; padding: 0; color: var(--accent); }
  textarea { width: 100%; min-height: 68px; resize: vertical; border: 1px solid var(--line); border-radius: 6px; padding: 8px; background: transparent; }
  input { width: 100%; border: 1px solid var(--line); border-radius: 6px; padding: 3px 6px; background: transparent; }
  input[type=checkbox] { width: auto; }
  td textarea { min-height: 40px; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px 12px; }
  .form-grid label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); }
  pre { margin: 0; padding: 8px; border: 1px solid var(--line); border-radius: 6px; overflow: auto; max-height: 360px; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0 0 12px; font-size: 13px; }
  dt { color: var(--muted); }
  dd { margin: 0; word-break: break-all; }
  body.modal-open { overflow: hidden; }
  dialog.modal { width: min(960px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: inherit; overflow: hidden; }
  dialog.modal[open] { display: flex; flex-direction: column; }
  dialog.modal::backdrop { background: rgba(0, 0, 0, .45); }
  dialog.modal.wide { width: min(1200px, calc(100vw - 32px)); }
  .modal-head { display: flex; align-items: center; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  .modal-head h2 { margin: 0; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .modal-close { margin-left: auto; flex: none; font-size: 15px; line-height: 1; padding: 4px 8px; }
  .modal-body { padding: 12px 16px 16px; overflow: auto; }
  @media (max-width: 640px) {
    dialog.modal, dialog.modal.wide { width: 100vw; max-width: 100vw; height: 100dvh; max-height: 100dvh; margin: 0; border: 0; border-radius: 0; }
    dialog.modal[open] { height: 100dvh; }
  }
  .stats { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); margin-bottom: 12px; }
  .stat { border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; }
  .stat-value { font-size: 18px; font-weight: 600; }
  .stat-label { font-size: 12px; color: var(--muted); }
  .charts { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .chart { border: 1px solid var(--line); border-radius: 6px; padding: 8px; }
  .chart h3 { margin: 0 0 4px; }
  .legend { display: flex; gap: 10px; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  .chip::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 4px; border-radius: 2px; background: var(--accent); vertical-align: middle; }
  .bars { display: flex; align-items: flex-end; gap: 1px; height: 72px; border-bottom: 1px solid var(--line); }
  .bar-col { flex: 1; display: flex; align-items: flex-end; gap: 1px; height: 100%; }
  .bar { flex: 1; background: var(--accent); }
  .bar.p95 { background: #8250df; }
  .bar.queue { background: #bf8700; }
  .bar.running, .bar.rate { background: var(--ok); }
  .chip.p95::before { background: #8250df; }
  .chip.queue::before { background: #bf8700; }
  .chip.running::before, .chip.rate::before { background: var(--ok); }
  .axis { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-top: 2px; }
  #toast { position: fixed; right: 16px; bottom: 16px; max-width: 420px; padding: 8px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); box-shadow: 0 4px 16px rgba(0,0,0,.15); font-size: 13px; white-space: pre-wrap; }
</style>
</head>
<body>
<header>
  <h1>pisa 控制台</h1>
  <span id="daemon" class="muted">连接中…</span>
  <div class="spacer"></div>
  <label class="muted">仓库 <select id="repo"><option value="">全部</option></select></label>
  <button id="open-dispatch" class="primary">派活</button>
  <button id="open-config">配置</button>
  <button id="open-audit">审计</button>
  <button id="refresh">刷新</button>
</header>
<main>
  <section id="overview">
    <h2>概览 <span id="metrics-range" class="badge"></span></h2>
    <div class="stats" id="stats"></div>
    <div class="charts" id="charts"></div>
  </section>

  <section>
    <h2>运行中 <span id="count-running" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>耗时</th><th>内容</th></tr></thead><tbody id="rows-running"></tbody></table>
  </section>

  <section>
    <h2>排队 <span id="count-queued" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>耗时</th><th>内容</th></tr></thead><tbody id="rows-queued"></tbody></table>
  </section>

  <section>
    <h2>最近任务 <span id="count-finished" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>耗时</th><th>内容</th></tr></thead><tbody id="rows-finished"></tbody></table>
  </section>
</main>

<dialog id="dialog-task" class="modal" aria-labelledby="task-title">
  <div class="modal-head">
    <h2 id="task-title">任务</h2>
    <button id="task-close" class="modal-close" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="task-body"></div>
</dialog>

<dialog id="dialog-dispatch" class="modal" aria-labelledby="dispatch-title">
  <div class="modal-head">
    <h2 id="dispatch-title">派活</h2>
    <button id="dispatch-close" class="modal-close" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="dispatch-body">
    <textarea id="prompt" placeholder="描述要做的事；Enter 提交，Shift+Enter 换行"></textarea>
    <div class="row">
      <span id="dispatch-msg" class="muted"></span>
      <div class="spacer"></div>
      <button id="send" class="primary">派活</button>
    </div>
  </div>
</dialog>

<dialog id="dialog-config" class="modal wide" aria-labelledby="config-title">
  <div class="modal-head">
    <h2 id="config-title">配置中心 <span id="config-path" class="muted"></span></h2>
    <button id="config-close" class="modal-close" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="config-body">
${CONFIG_HTML}
  </div>
</dialog>

<dialog id="dialog-audit" class="modal wide" aria-labelledby="audit-title">
  <div class="modal-head">
    <h2 id="audit-title">审计 <span id="audit-path" class="muted"></span></h2>
    <button id="audit-close" class="modal-close" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="audit-body">
    <table><thead><tr><th>时间</th><th>动作</th><th>对象</th><th>结果</th><th>详情</th></tr></thead><tbody id="rows-audit"></tbody></table>
  </div>
</dialog>
<div id="toast" hidden></div>

<script>
(function () {
  'use strict';
  var state = { repo: '', busy: false, detail: null, board: null, metrics: null };
  var token = new URLSearchParams(location.search).get('token');
  if (token) history.replaceState(null, '', location.pathname);
${MODAL_FACTORY}

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function withToken(path) {
    if (!token) return path;
    return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
  }
  function toast(text, bad) {
    var box = document.getElementById('toast');
    box.textContent = text || '';
    box.className = bad ? 'bad' : '';
    box.hidden = !text;
    if (text) setTimeout(function () { box.hidden = true; }, 6000);
  }
  function showAuth() {
    document.getElementById('daemon').textContent = '未授权：请用启动日志里 /ui?token=... 的地址打开';
    document.getElementById('daemon').className = 'bad';
  }
  async function api(path, init) {
    var opts = Object.assign({ credentials: 'same-origin', headers: {} }, init || {});
    if (opts.body) opts.headers['content-type'] = 'application/json';
    var res = await fetch(withToken(path), opts);
    if (res.status === 401) { showAuth(); throw new Error('未授权'); }
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.ok === false) {
      var err = new Error(data.message || data.error || ('HTTP ' + res.status));
      err.data = data;
      throw err;
    }
    return data;
  }
  function cell(row, child, cls) {
    var td = el('td', cls);
    td.appendChild(child);
    row.appendChild(td);
  }
  function inputEl(value, placeholder, type) {
    var input = el('input');
    input.type = type || 'text';
    input.value = value === undefined || value === null ? '' : String(value);
    if (placeholder) input.placeholder = placeholder;
    return input;
  }
  function modalFor(dialogId, titleId, bodyId, closeId, dynamic) {
    return createModal(document, window, {
      dialog: document.getElementById(dialogId),
      title: document.getElementById(titleId),
      body: document.getElementById(bodyId),
      close: document.getElementById(closeId),
      dynamic: dynamic === true
    });
  }
  var modalTask = modalFor('dialog-task', 'task-title', 'task-body', 'task-close', true);
  var modalDispatch = modalFor('dialog-dispatch', 'dispatch-title', 'dispatch-body', 'dispatch-close');
  var modalConfig = modalFor('dialog-config', 'config-title', 'config-body', 'config-close');
  var modalAudit = modalFor('dialog-audit', 'audit-title', 'audit-body', 'audit-close');
  function taskRow(task) {
    var row = el('tr');
    var idBtn = el('button', 'link', task.id);
    idBtn.title = '打开任务详情';
    idBtn.addEventListener('click', function () { openDetail(task.id); });
    cell(row, idBtn, 'num');
    cell(row, el('span', null, task.repo));
    cell(row, el('span', task.status === 'failed' ? 'bad' : (task.status === 'succeeded' ? 'ok' : null), task.statusLabel));
    cell(row, el('span', null, task.duration), 'num');
    var prompt = el('div', 'prompt', task.prompt);
    prompt.title = task.prompt;
    cell(row, prompt, 'prompt');
    return row;
  }
  function fillRows(id, tasks) {
    var body = document.getElementById(id);
    body.textContent = '';
    if (!tasks.length) {
      var row = el('tr');
      var td = el('td', 'muted', '（空）');
      td.colSpan = 5;
      row.appendChild(td);
      body.appendChild(row);
      return;
    }
    tasks.forEach(function (task, index) { body.appendChild(taskRow(task, index)); });
  }
  function renderBoard(data) {
    state.board = data;
    var daemon = document.getElementById('daemon');
    daemon.className = data.daemon.alive ? 'muted' : 'muted bad';
    daemon.textContent = '守护进程' + (data.daemon.alive ? '在线' : '离线') +
      '（心跳 ' + (data.daemon.ageMs === null ? '无记录' : Math.round(data.daemon.ageMs / 1000) + 's 前') + '）' +
      ' · 运行 ' + data.counts.running + ' / 排队 ' + data.counts.queued + ' / 中断 ' + data.counts.paused;
    var select = document.getElementById('repo');
    if (select.options.length <= 1 && data.repos.length) {
      data.repos.forEach(function (alias) {
        var option = el('option', null, alias);
        option.value = alias;
        select.appendChild(option);
      });
      select.value = state.repo;
    }
    document.getElementById('count-running').textContent = data.running.length + ' 条';
    document.getElementById('count-queued').textContent = data.queued.length + ' 条';
    document.getElementById('count-finished').textContent = data.finished.length + ' 条（最多 20）';
    fillRows('rows-running', data.running);
    fillRows('rows-queued', data.queued);
    fillRows('rows-finished', data.finished);
    renderStats();
  }
  async function loadBoard() {
    try {
      var query = state.repo ? '?repo=' + encodeURIComponent(state.repo) : '';
      renderBoard(await api('/api/tasks' + query));
    } catch (err) {
      document.getElementById('daemon').textContent = '加载失败：' + err.message;
      document.getElementById('daemon').className = 'bad';
    }
  }
  function fmtMs(ms) {
    if (ms === null || ms === undefined) return '-';
    return ms >= 60000 ? (ms / 60000).toFixed(1) + ' 分' : Math.round(ms / 1000) + ' 秒';
  }
  function fmtRate(rate) {
    return rate === null || rate === undefined ? '-' : Math.round(rate * 100) + '%';
  }
  function renderStats() {
    var box = document.getElementById('stats');
    box.textContent = '';
    var board = state.board;
    var summary = state.metrics ? state.metrics.summary : null;
    var items = [
      { label: '运行中', value: board ? board.counts.running : '-' },
      { label: '排队', value: board ? board.counts.queued : '-' },
      { label: '中断', value: board ? board.counts.paused : '-' },
      { label: '24h 完成', value: summary ? summary.finished : '-' },
      { label: '成功率', value: summary ? fmtRate(summary.successRate) : '-' },
      { label: 'P50', value: summary ? fmtMs(summary.p50Ms) : '-' },
      { label: 'P95', value: summary ? fmtMs(summary.p95Ms) : '-' }
    ];
    items.forEach(function (item) {
      var card = el('div', 'stat');
      card.appendChild(el('div', 'stat-value', item.value));
      card.appendChild(el('div', 'stat-label', item.label));
      box.appendChild(card);
    });
  }
  function hourLabel(ts) {
    var d = new Date(ts);
    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':00';
  }
  function chartBlock(title, buckets, series, fixedMax) {
    var block = el('div', 'chart');
    block.appendChild(el('h3', null, title));
    var legend = el('div', 'legend');
    series.forEach(function (s) { legend.appendChild(el('span', 'chip ' + s.cls, s.label)); });
    block.appendChild(legend);
    var max = fixedMax || 0;
    buckets.forEach(function (b) {
      series.forEach(function (s) {
        var v = s.value(b);
        if (typeof v === 'number' && v > max) max = v;
      });
    });
    var bars = el('div', 'bars');
    buckets.forEach(function (b) {
      var col = el('div', 'bar-col');
      col.title = [hourLabel(b.start)].concat(series.map(function (s) { return s.label + ' ' + s.text(b); })).join('\\n');
      series.forEach(function (s) {
        var v = s.value(b);
        var bar = el('div', 'bar ' + s.cls);
        var ratio = max > 0 && typeof v === 'number' ? v / max : 0;
        bar.style.height = Math.round(ratio * 100) + '%';
        col.appendChild(bar);
      });
      bars.appendChild(col);
    });
    block.appendChild(bars);
    var axis = el('div', 'axis');
    if (buckets.length) {
      axis.appendChild(el('span', null, hourLabel(buckets[0].start)));
      axis.appendChild(el('span', null, hourLabel(buckets[Math.floor(buckets.length / 2)].start)));
      axis.appendChild(el('span', null, hourLabel(buckets[buckets.length - 1].start)));
    }
    block.appendChild(axis);
    return block;
  }
  function renderMetrics(data) {
    var summary = data.summary;
    document.getElementById('metrics-range').textContent = data.hours + ' 小时 · 完成 ' + summary.finished +
      ' · 成功率 ' + fmtRate(summary.successRate) + ' · P50 ' + fmtMs(summary.p50Ms) + ' · P95 ' + fmtMs(summary.p95Ms);
    var box = document.getElementById('charts');
    box.textContent = '';
    var buckets = data.buckets || [];
    box.appendChild(chartBlock('成功率', buckets, [{
      label: '成功率', cls: 'rate',
      value: function (b) { return b.successRate; },
      text: function (b) { return fmtRate(b.successRate) + '（完成 ' + b.finished + '）'; }
    }], 1));
    box.appendChild(chartBlock('耗时', buckets, [
      { label: 'P50', cls: 'p50', value: function (b) { return b.p50Ms; }, text: function (b) { return fmtMs(b.p50Ms); } },
      { label: 'P95', cls: 'p95', value: function (b) { return b.p95Ms; }, text: function (b) { return fmtMs(b.p95Ms); } }
    ]));
    box.appendChild(chartBlock('队列', buckets, [
      { label: '排队', cls: 'queue', value: function (b) { return b.queueDepth; }, text: function (b) { return String(b.queueDepth); } },
      { label: '运行', cls: 'running', value: function (b) { return b.running; }, text: function (b) { return String(b.running); } }
    ]));
  }
  async function loadMetrics() {
    try {
      state.metrics = await api('/api/metrics?hours=24');
      renderMetrics(state.metrics);
      renderStats();
    } catch (err) {
      toast('指标加载失败：' + err.message, true);
    }
  }
${CONFIG_SCRIPT}
  function renderAudit(data) {
    document.getElementById('audit-path').textContent = data.file;
    var body = document.getElementById('rows-audit');
    body.textContent = '';
    var entries = data.entries || [];
    if (!entries.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（还没有记录）');
      td.colSpan = 5;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    entries.slice().reverse().forEach(function (entry) {
      var row = el('tr');
      cell(row, el('span', null, timeText(entry.ts)), 'num');
      cell(row, el('span', null, entry.action));
      cell(row, el('span', null, entry.target), 'num');
      cell(row, el('span', entry.ok ? 'ok' : 'bad', entry.ok ? '成功' : '失败'));
      cell(row, el('span', entry.ok ? 'muted' : 'bad', entry.detail || '-'), 'prompt');
      body.appendChild(row);
    });
  }
  async function loadAudit() {
    try {
      renderAudit(await api('/api/audit?limit=50'));
    } catch (err) {
      toast('审计加载失败：' + err.message, true);
    }
  }
  function timeText(value) {
    return value ? new Date(value).toLocaleString() : '-';
  }
  function detailRow(dl, key, value) {
    dl.appendChild(el('dt', null, key));
    var dd = el('dd');
    if (value instanceof Node) dd.appendChild(value); else dd.textContent = value === null || value === undefined || value === '' ? '-' : String(value);
    dl.appendChild(dd);
  }
  function renderTaskDetail(data) {
    state.detail = data.task;
    var box = document.getElementById('task-body');
    box.textContent = '';

    var dl = el('dl');
    detailRow(dl, '状态', data.task.statusLabel);
    detailRow(dl, '阶段', data.task.stage + '（' + data.task.stageLabel + '）');
    detailRow(dl, '仓库', data.task.repo);
    detailRow(dl, '耗时', data.task.duration);
    detailRow(dl, '分支', data.task.branch);
    if (data.task.prUrl) {
      var pr = el('a', null, data.task.prUrl);
      pr.href = data.task.prUrl;
      pr.target = '_blank';
      pr.rel = 'noopener';
      detailRow(dl, 'PR', pr);
    }
    detailRow(dl, '主干', data.task.baseRef);
    detailRow(dl, '创建', timeText(data.task.createdAt));
    detailRow(dl, '开始', timeText(data.task.startedAt));
    detailRow(dl, '结束', timeText(data.task.endedAt));
    detailRow(dl, '摘要', data.task.summary);
    if (data.task.error) detailRow(dl, '错误', data.task.error);
    detailRow(dl, '副作用', data.effects.length ? data.effects.map(function (e) { return e.kind + ' ' + e.target; }).join('；') : '无');
    box.appendChild(dl);

    var actions = el('div', 'row');
    var copy = el('button', null, '复制任务号');
    copy.addEventListener('click', async function () {
      try {
        await navigator.clipboard.writeText(data.task.id);
        toast('已复制 ' + data.task.id);
      } catch (err) {
        toast('复制失败，请手动选择', true);
      }
    });
    var reload = el('button', null, '刷新');
    reload.addEventListener('click', function () { openDetail(data.task.id); });
    var cancel = el('button', 'danger', '取消任务');
    var cancellable = data.task.status === 'queued' || data.task.status === 'running' || data.task.status === 'paused';
    cancel.disabled = !cancellable;
    cancel.addEventListener('click', function () {
      if (!confirm('取消任务 ' + data.task.id + '？')) return;
      writeAction('/api/tasks/' + data.task.id + '/cancel', { confirm: true }, '已取消 ' + data.task.id);
    });
    var merge = el('button', 'primary', '合并到主干');
    merge.disabled = data.task.status !== 'succeeded' || !data.task.branch;
    merge.addEventListener('click', function () {
      var tips = '把 ' + data.task.branch + ' 合并到 ' + (data.task.baseRef || '主干') + '？\\n\\n合并会先验证（有测试就跑测试），通过后快进主干；失败不会改动主干。';
      if (!confirm(tips)) return;
      writeAction('/api/tasks/' + data.task.id + '/merge', { confirm: true }, '已合并 ' + data.task.id);
    });
    var rewind = el('button', 'danger', '撤销…');
    rewind.disabled = !(data.task.status === 'succeeded' || data.task.status === 'failed' || data.task.status === 'cancelled');
    rewind.addEventListener('click', async function () {
      state.busy = true;
      try {
        var preview = await api('/api/tasks/' + encodeURIComponent(data.task.id) + '/rewind');
        if (!confirm(preview.text)) return;
        toast('撤销中…');
        var res = await api('/api/tasks/' + encodeURIComponent(data.task.id) + '/rewind', {
          method: 'POST',
          body: JSON.stringify({ confirm: true })
        });
        toast(res.message);
        await loadBoard();
        await openDetail(data.task.id);
        if (modalAudit.isOpen()) await loadAudit();
      } catch (err) {
        toast(err.message, true);
      } finally {
        state.busy = false;
      }
    });
    actions.appendChild(copy);
    actions.appendChild(reload);
    actions.appendChild(cancel);
    actions.appendChild(merge);
    actions.appendChild(rewind);
    box.appendChild(actions);

    box.appendChild(el('h3', null, 'Prompt'));
    box.appendChild(el('pre', null, data.task.prompt));
    box.appendChild(el('h3', null, '日志尾部（最后 ' + data.logTail.length + ' 行）'));
    box.appendChild(el('pre', null, data.logTail.length ? data.logTail.join('\\n') : '（还没有日志）'));
  }
  async function openDetail(id) {
    modalTask.open({
      title: '任务 ' + id,
      render: function (box) { box.appendChild(el('div', 'muted', '加载中…')); },
      onClose: function () { state.detail = null; }
    });
    try {
      renderTaskDetail(await api('/api/tasks/' + encodeURIComponent(id)));
    } catch (err) {
      toast(err.message, true);
      modalTask.close();
    }
  }
  async function writeAction(path, body, doneText) {
    state.busy = true;
    toast('执行中…');
    document.body.style.cursor = 'progress';
    try {
      var res = await api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
      toast(res.message || doneText);
    } catch (err) {
      toast(err.message, true);
    } finally {
      state.busy = false;
      document.body.style.cursor = '';
      await loadBoard();
      if (state.detail && modalTask.isOpen()) await openDetail(state.detail.id);
      if (modalAudit.isOpen()) await loadAudit();
    }
  }
  async function dispatch() {
    var area = document.getElementById('prompt');
    var text = area.value.trim();
    var msg = document.getElementById('dispatch-msg');
    if (!text) { msg.textContent = '任务内容不能为空'; msg.className = 'bad'; return; }
    if (!confirm('派活到 ' + (state.repo || '默认仓库') + '？\\n\\n' + text)) return;
    var button = document.getElementById('send');
    button.disabled = true;
    msg.className = 'muted';
    msg.textContent = '提交中…';
    state.busy = true;
    try {
      var body = { prompt: text, confirm: true };
      if (state.repo) body.repo = state.repo;
      var res = await api('/api/tasks', { method: 'POST', body: JSON.stringify(body) });
      area.value = '';
      msg.textContent = '已接单 · ' + (res.taskId || '');
      msg.className = 'ok';
      await loadBoard();
      if (modalAudit.isOpen()) await loadAudit();
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'bad';
    } finally {
      state.busy = false;
      button.disabled = false;
    }
  }
  function refreshAll() {
    loadBoard();
    loadMetrics();
    if (modalAudit.isOpen()) loadAudit();
  }
  document.getElementById('refresh').addEventListener('click', refreshAll);
  document.getElementById('repo').addEventListener('change', function (event) {
    state.repo = event.target.value;
    loadBoard();
  });
  document.getElementById('open-dispatch').addEventListener('click', function () {
    modalDispatch.open({});
  });
  document.getElementById('open-config').addEventListener('click', function () {
    modalConfig.open({});
    loadConfigForm();
  });
  document.getElementById('open-audit').addEventListener('click', function () {
    modalAudit.open({});
    loadAudit();
  });
  document.getElementById('send').addEventListener('click', dispatch);
  document.getElementById('prompt').addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      dispatch();
    }
  });
  loadBoard();
  loadMetrics();
  setInterval(function () {
    if (!state.busy && !document.hidden) refreshAll();
  }, 5000);
})();
</script>
</body>
</html>
`;
