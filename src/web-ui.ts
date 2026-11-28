/**
 * 控制台单页：内联样式与原生脚本，不打包、不引框架。
 * 所有数据渲染都走 createElement + textContent，prompt 与日志不经过 innerHTML。
 * 主视图只放概览统计与任务列表；设置、配置、趋势、历史、审计、任务详情都开页内弹框（web-ui-dialog.ts）。
 * 配置中心体积较大，HTML 与脚本片段拆在 web-ui-config.ts。
 */
import { CONFIG_HTML, CONFIG_SCRIPT } from "./web-ui-config";
import { DIALOG_CSS, DIALOG_SCRIPT } from "./web-ui-dialog";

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
  .stats { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); }
  .stat { border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; display: grid; gap: 2px; }
  .stat .num { font-size: 20px; font-weight: 600; line-height: 1.2; }
  .charts { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .chart { border: 1px solid var(--line); border-radius: 6px; padding: 8px; }
  .chart h3 { margin: 0 0 4px; }
  .legend { display: flex; gap: 10px; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  .chip::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 4px; border-radius: 2px; background: var(--accent); vertical-align: middle; }
  .bars { display: flex; align-items: flex-end; gap: 1px; height: 72px; border-bottom: 1px solid var(--line); }
  .bar-col { flex: 1; display: flex; align-items: flex-end; gap: 1px; height: 100%; }
  .bar { flex: 1; background: var(--accent); }
  .bar.p95, .bar.p95seg { background: #8250df; }
  .bar-col.stacked { flex-direction: column; justify-content: flex-end; }
  .bar-col.stacked .bar { width: 100%; }
  .bar.queue { background: #bf8700; }
  .bar.running, .bar.rate { background: var(--ok); }
  .chip.p95::before { background: #8250df; }
  .chip.queue::before { background: #bf8700; }
  .chip.running::before, .chip.rate::before { background: var(--ok); }
  .axis { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-top: 2px; }
  #toast { position: fixed; right: 16px; bottom: 16px; max-width: 420px; padding: 8px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); box-shadow: 0 4px 16px rgba(0,0,0,.15); font-size: 13px; white-space: pre-wrap; z-index: 20; }
${DIALOG_CSS}
</style>
</head>
<body>
<header>
  <h1>pisa 控制台</h1>
  <span id="daemon" class="muted">连接中…</span>
  <div class="spacer"></div>
  <label class="muted">仓库 <select id="repo"><option value="">全部</option></select></label>
  <button id="open-trend">趋势</button>
  <button id="open-settings">设置</button>
  <button id="open-config">配置</button>
  <button id="open-history">历史</button>
  <button id="open-audit">审计</button>
  <button id="refresh">刷新</button>
</header>
<main>
  <section id="overview">
    <h2>概览 <span id="overview-note" class="badge"></span></h2>
    <div class="stats">
      <div class="stat"><span class="num" id="stat-running">-</span><span class="muted">运行中</span></div>
      <div class="stat"><span class="num" id="stat-queued">-</span><span class="muted">排队</span></div>
      <div class="stat"><span class="num" id="stat-paused">-</span><span class="muted">中断</span></div>
      <div class="stat"><span class="num" id="stat-finished">-</span><span class="muted">最近完成</span></div>
      <div class="stat"><span class="num" id="stat-success">-</span><span class="muted">24h 成功率</span></div>
      <div class="stat"><span class="num" id="stat-p50">-</span><span class="muted">24h P50</span></div>
      <div class="stat"><span class="num" id="stat-p95">-</span><span class="muted">24h P95</span></div>
    </div>
    <div class="row">
      <span id="service-status" class="muted">读取中…</span>
      <span id="service-note" class="badge"></span>
    </div>
  </section>

  <section>
    <h2>运行中 <span id="count-running" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>阶段</th><th>耗时</th><th>内容</th><th>操作</th></tr></thead><tbody id="rows-running"></tbody></table>
  </section>

  <section>
    <h2>排队 <span id="count-queued" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>阶段</th><th>耗时</th><th>内容</th><th>操作</th></tr></thead><tbody id="rows-queued"></tbody></table>
  </section>

  <section>
    <h2>最近完成 <span id="count-finished" class="badge"></span></h2>
    <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>阶段</th><th>耗时</th><th>内容</th><th>操作</th></tr></thead><tbody id="rows-finished"></tbody></table>
  </section>
</main>

<div class="modal-backdrop" id="modal-settings" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
    <div class="modal-header">
      <h2 id="settings-title">设置</h2>
      <div class="spacer"></div>
      <button id="settings-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
      <section>
        <h2>派活</h2>
        <textarea id="prompt" placeholder="描述要做的事；Enter 提交，Shift+Enter 换行"></textarea>
        <div class="row">
          <span id="dispatch-msg" class="muted"></span>
          <div class="spacer"></div>
          <button id="send" class="primary">派活</button>
        </div>
      </section>

      <section>
        <h2>服务</h2>
        <div class="row">
          <button id="service-start">启动</button>
          <button id="service-stop" class="danger">停止</button>
          <button id="service-restart">重启</button>
        </div>
        <pre id="service-commands" class="muted" hidden></pre>
      </section>

      <section>
        <h2>持续改进 <span id="improve-status" class="badge"></span></h2>
        <textarea id="improve-direction" placeholder="改进方向（下一轮提案使用；留空用默认方向）"></textarea>
        <div class="row">
          <label class="muted">间隔（秒）<input id="improve-interval" type="number" min="60" max="86400" style="width:110px"></label>
          <span id="improve-msg" class="muted"></span>
          <div class="spacer"></div>
          <button id="improve-save">保存方向</button>
          <button id="improve-start" class="primary">开始</button>
          <button id="improve-pause">暂停</button>
          <button id="improve-stop" class="danger">停止</button>
        </div>
      </section>

      <section>
        <h2>仓库 <span id="repo-count" class="badge"></span></h2>
        <table><thead><tr><th>别名</th><th>路径</th><th>主干</th><th>remote</th><th>启用</th><th>操作</th></tr></thead><tbody id="rows-repos"></tbody></table>
        <div class="form-grid" style="margin-top:8px">
          <label>别名<input id="repo-alias" placeholder="demo"></label>
          <label>路径<input id="repo-path" placeholder="/path/to/repo"></label>
          <label>主干<input id="repo-branch" placeholder="main"></label>
          <label>remote<input id="repo-remote" placeholder="origin（可选，填了就校验可达）"></label>
        </div>
        <div class="row">
          <span id="repo-msg" class="muted"></span>
          <div class="spacer"></div>
          <button id="repo-add" class="primary">新增仓库</button>
        </div>
        <p class="muted">新增/移除只改配置文件（保留 .bak），绝不删除磁盘文件；重启 pisa 后生效。</p>
      </section>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="modal-trend" hidden>
  <div class="modal large" role="dialog" aria-modal="true" aria-labelledby="trend-title">
    <div class="modal-header">
      <h2 id="trend-title">趋势</h2>
      <span id="metrics-range" class="badge"></span>
      <div class="spacer"></div>
      <button id="trend-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
      <div class="charts" id="charts"></div>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="modal-history" hidden>
  <div class="modal large" role="dialog" aria-modal="true" aria-labelledby="history-title">
    <div class="modal-header">
      <h2 id="history-title">历史</h2>
      <span id="history-total" class="badge"></span>
      <div class="spacer"></div>
      <button id="history-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
      <div class="row" style="margin-top:0;flex-wrap:wrap">
        <select id="history-status">
          <option value="">全部状态</option>
          <option value="paused">中断</option>
          <option value="failed">失败</option>
          <option value="cancelled">取消</option>
          <option value="succeeded">成功</option>
          <option value="rewound">已撤销</option>
          <option value="queued">排队</option>
          <option value="running">运行中</option>
        </select>
        <select id="history-repo"><option value="">全部仓库</option></select>
        <select id="history-range">
          <option value="1">最近 24 小时</option>
          <option value="7" selected>最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="0">全部时间</option>
        </select>
        <input id="history-q" placeholder="关键词：任务号或内容" style="max-width:240px">
        <button id="history-search">筛选</button>
        <button id="history-refresh">刷新</button>
      </div>
      <div id="history-summary" class="muted"></div>
      <table><thead><tr><th>任务号</th><th>仓库</th><th>状态</th><th>阶段</th><th>耗时</th><th>内容</th><th>操作</th></tr></thead><tbody id="rows-history"></tbody></table>
      <div class="row">
        <button id="history-prev">上一页</button>
        <span id="history-page" class="muted"></span>
        <button id="history-next">下一页</button>
      </div>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="modal-audit" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="audit-title">
    <div class="modal-header">
      <h2 id="audit-title">审计</h2>
      <span id="audit-path" class="muted"></span>
      <div class="spacer"></div>
      <button id="audit-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
      <table><thead><tr><th>时间</th><th>动作</th><th>对象</th><th>结果</th><th>详情</th></tr></thead><tbody id="rows-audit"></tbody></table>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="modal-task" hidden>
  <div class="modal large" role="dialog" aria-modal="true" aria-labelledby="task-title">
    <div class="modal-header">
      <h2 id="task-title">任务详情</h2>
      <div class="spacer"></div>
      <button id="task-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
      <div id="detail"></div>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="modal-config" hidden>
  <div class="modal large" role="dialog" aria-modal="true" aria-labelledby="config-modal-title">
    <div class="modal-header">
      <h2 id="config-modal-title">配置中心</h2>
      <span id="config-path" class="muted"></span>
      <div class="spacer"></div>
      <button id="config-close" class="modal-close" data-close aria-label="关闭">✕</button>
    </div>
    <div class="modal-body">
${CONFIG_HTML}
    </div>
  </div>
</div>

<div id="toast" hidden></div>

<script>
(function () {
  'use strict';
  var state = {
    repo: '', busy: false, detail: null, drag: null, taskLogFocus: false,
    history: { status: '', repo: '', range: '7', q: '', page: 1, pageSize: 20, total: 0 }
  };
  var token = new URLSearchParams(location.search).get('token');
  if (token) history.replaceState(null, '', location.pathname);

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
${DIALOG_SCRIPT}
  var dialogs = createDialogs(document);
  var MODALS = {
    settings: 'modal-settings', trend: 'modal-trend', history: 'modal-history',
    audit: 'modal-audit', task: 'modal-task', config: 'modal-config'
  };
  function modalEl(name) { return document.getElementById(MODALS[name]); }
  function openModal(name, onClose) { dialogs.open(modalEl(name), onClose); }
  Object.keys(MODALS).forEach(function (name) { dialogs.attach(modalEl(name)); });

  var PRIORITY_LABEL = { high: '高', normal: '普通', low: '低' };
  function priorityText(value) { return PRIORITY_LABEL[value] || '普通'; }
  function prioritySelect(task) {
    var select = el('select');
    ['high', 'normal', 'low'].forEach(function (value) {
      var option = el('option', null, priorityText(value) + ' · ' + value);
      option.value = value;
      select.appendChild(option);
    });
    select.value = task.queuePriority || 'normal';
    select.addEventListener('change', function () {
      queueWrite('/api/tasks/' + encodeURIComponent(task.id) + '/priority',
        { confirm: true, priority: select.value }, '优先级已改为 ' + priorityText(select.value));
    });
    return select;
  }
  function taskRow(task, kind) {
    var row = el('tr');
    row.dataset.id = task.id;
    if (kind === 'running' || kind === 'queued') {
      row.draggable = true;
      row.addEventListener('dragstart', function (event) {
        state.drag = { id: task.id, status: task.status };
        if (event.dataTransfer) event.dataTransfer.setData('text/plain', task.id);
      });
      row.addEventListener('dragend', function () { state.drag = null; });
    }
    var idBtn = el('button', 'link', task.id);
    idBtn.title = '查看详情';
    idBtn.addEventListener('click', function () { openTask(task.id); });
    cell(row, idBtn, 'num');
    cell(row, el('span', null, task.repo));
    cell(row, el('span', task.status === 'failed' ? 'bad' : (task.status === 'succeeded' ? 'ok' : null), task.statusLabel));
    cell(row, el('span', null, task.stage + '（' + task.stageLabel + '）'), 'num');
    cell(row, el('span', null, task.duration), 'num');
    var prompt = el('div', 'prompt', task.prompt);
    prompt.title = task.prompt;
    cell(row, prompt, 'prompt');
    var log = el('button', 'link', '日志');
    log.title = '打开日志';
    log.addEventListener('click', function () { openTask(task.id, true); });
    cell(row, log, 'num');
    return row;
  }
  function fillRows(id, tasks, kind) {
    var body = document.getElementById(id);
    body.textContent = '';
    if (!tasks.length) {
      var row = el('tr');
      var td = el('td', 'muted', '（空）');
      td.colSpan = 7;
      row.appendChild(td);
      body.appendChild(row);
      return;
    }
    tasks.forEach(function (task) { body.appendChild(taskRow(task, kind)); });
  }
  function renderBoard(data) {
    var daemon = document.getElementById('daemon');
    daemon.className = data.daemon.alive ? 'muted' : 'muted bad';
    daemon.textContent = '守护进程' + (data.daemon.alive ? '在线' : '离线') +
      '（心跳 ' + (data.daemon.ageMs === null ? '无记录' : Math.round(data.daemon.ageMs / 1000) + 's 前') + '）';
    var select = document.getElementById('repo');
    if (select.options.length <= 1 && data.repos.length) {
      data.repos.forEach(function (alias) {
        var option = el('option', null, alias);
        option.value = alias;
        select.appendChild(option);
      });
      select.value = state.repo;
    }
    document.getElementById('stat-running').textContent = String(data.counts.running);
    document.getElementById('stat-queued').textContent = String(data.counts.queued);
    document.getElementById('stat-paused').textContent = String(data.counts.paused);
    document.getElementById('stat-finished').textContent = String(data.finished.length);
    document.getElementById('overview-note').textContent = '运行 ' + data.counts.running + ' / 排队 ' + data.counts.queued + ' / 中断 ' + data.counts.paused;
    document.getElementById('count-running').textContent = data.running.length + ' 条';
    document.getElementById('count-queued').textContent = data.queued.length + ' 条';
    document.getElementById('count-finished').textContent = data.finished.length + ' 条（最多 20）';
    fillRows('rows-running', data.running, 'running');
    fillRows('rows-queued', data.queued, 'queued');
    fillRows('rows-finished', data.finished, 'finished');
    syncRepoOptions('history-repo', data.repos);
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
  function stackedDurationChart(title, items, labelOf) {
    var block = el('div', 'chart');
    block.appendChild(el('h3', null, title));
    var legend = el('div', 'legend');
    legend.appendChild(el('span', 'chip', 'P50（底）'));
    legend.appendChild(el('span', 'chip p95', 'P95−P50（顶）'));
    block.appendChild(legend);
    var max = 0;
    items.forEach(function (item) {
      if (typeof item.p95Ms === 'number' && item.p95Ms > max) max = item.p95Ms;
    });
    var bars = el('div', 'bars');
    items.forEach(function (item) {
      var p50 = typeof item.p50Ms === 'number' ? item.p50Ms : 0;
      var p95 = typeof item.p95Ms === 'number' ? item.p95Ms : 0;
      var upper = Math.max(0, p95 - p50);
      var col = el('div', 'bar-col stacked');
      col.title = [labelOf(item),
        'P50 ' + fmtMs(item.p50Ms),
        'P95 ' + fmtMs(item.p95Ms),
        '样本 ' + item.durationSamples].join('\\n');
      var top = el('div', 'bar p95seg');
      top.style.height = max > 0 ? Math.round((upper / max) * 100) + '%' : '0%';
      var bottom = el('div', 'bar');
      bottom.style.height = max > 0 ? Math.round((p50 / max) * 100) + '%' : '0%';
      col.appendChild(top);
      col.appendChild(bottom);
      bars.appendChild(col);
    });
    block.appendChild(bars);
    var axis = el('div', 'axis');
    if (items.length) {
      axis.appendChild(el('span', null, labelOf(items[0])));
      axis.appendChild(el('span', null, labelOf(items[Math.floor(items.length / 2)])));
      axis.appendChild(el('span', null, labelOf(items[items.length - 1])));
    }
    block.appendChild(axis);
    return block;
  }
  function syncRepoOptions(id, repos) {
    var select = document.getElementById(id);
    if (!select) return;
    var list = repos || [];
    var existing = [];
    for (var i = 1; i < select.options.length; i += 1) existing.push(select.options[i].value);
    if (existing.length === list.length && list.every(function (alias, index) { return existing[index] === alias; })) return;
    var current = select.value;
    while (select.options.length > 1) select.remove(1);
    list.forEach(function (alias) {
      var option = el('option', null, alias);
      option.value = alias;
      select.appendChild(option);
    });
    select.value = current;
  }
  function renderMetrics(data) {
    var summary = data.summary;
    document.getElementById('metrics-range').textContent = data.hours + ' 小时 · 完成 ' + summary.finished +
      ' · 成功率 ' + fmtRate(summary.successRate) + ' · P50 ' + fmtMs(summary.p50Ms) + ' · P95 ' + fmtMs(summary.p95Ms);
    document.getElementById('stat-success').textContent = fmtRate(summary.successRate);
    document.getElementById('stat-p50').textContent = fmtMs(summary.p50Ms);
    document.getElementById('stat-p95').textContent = fmtMs(summary.p95Ms);
    var box = document.getElementById('charts');
    box.textContent = '';
    var buckets = data.buckets || [];
    box.appendChild(chartBlock('成功率', buckets, [{
      label: '成功率', cls: 'rate',
      value: function (b) { return b.successRate; },
      text: function (b) { return fmtRate(b.successRate) + '（完成 ' + b.finished + '）'; }
    }], 1));
    box.appendChild(stackedDurationChart('耗时（每小时）', buckets, function (b) { return hourLabel(b.start); }));
    var repos = data.repos || [];
    if (repos.length) {
      box.appendChild(stackedDurationChart('耗时（按仓库）', repos, function (item) { return item.repo; }));
    }
    box.appendChild(chartBlock('队列', buckets, [
      { label: '排队', cls: 'queue', value: function (b) { return b.queueDepth; }, text: function (b) { return String(b.queueDepth); } },
      { label: '运行', cls: 'running', value: function (b) { return b.running; }, text: function (b) { return String(b.running); } }
    ]));
  }
  async function loadMetrics() {
    try {
      renderMetrics(await api('/api/metrics?hours=24'));
    } catch (err) {
      toast('指标加载失败：' + err.message, true);
    }
  }
  async function loadService() {
    try {
      renderService(await api('/api/service'));
    } catch (err) {
      document.getElementById('service-status').textContent = '服务状态加载失败：' + err.message;
    }
  }
  function renderService(data) {
    var service = data.service;
    var daemon = service.daemon;
    document.getElementById('service-status').textContent =
      'Web 在线 · ' + service.web.port + ' 端口 · ' + Math.round(service.web.uptimeSec / 60) + ' 分钟 · pid ' + service.web.pid +
      ' · 守护进程' + (daemon.alive ? '在线' : '离线') +
      '（心跳 ' + (daemon.ageMs === null ? '无记录' : Math.round(daemon.ageMs / 1000) + 's 前') + '）' +
      (service.executor.paused ? ' · 执行器已暂停' : '');
    document.getElementById('service-note').textContent = service.supervised ? '看护模式' : '手动模式';
    var commands = document.getElementById('service-commands');
    commands.textContent = ['启动：' + service.commands.start, '停止：' + service.commands.stop, '重启：' + service.commands.restart, service.note].join('\\n');
    commands.hidden = false;
    document.getElementById('service-start').disabled = daemon.alive;
    document.getElementById('service-restart').disabled = !service.supervised;
  }
  async function serviceAction(action) {
    var tips = action === 'stop'
      ? '停止 pisa 服务？\\n\\n页面会立即不可用；看护模式（supervise.sh）下不会再拉起，launchd 需另用 bootout 才能彻底停止。'
      : action === 'restart'
        ? '重启 pisa 服务？\\n\\n进程退出 75，由看护拉起新进程，约 1–30 秒。'
        : '启动 pisa 服务？\\n\\n只在守护进程心跳失效时可用。';
    if (!confirm(tips)) return;
    try {
      var body = { confirm: true };
      var res = await api('/api/service/' + action, { method: 'POST', body: JSON.stringify(body) });
      toast(res.message || '已提交');
    } catch (err) {
      toast(err.message, true);
    }
    setTimeout(loadService, 400);
  }
  async function loadImprove() {
    try {
      renderImprove((await api('/api/improve')).improve);
    } catch (err) {
      document.getElementById('improve-status').textContent = '循环状态加载失败：' + err.message;
    }
  }
  function improveLabel(value) {
    return value === 'running' ? '运行中' : value === 'paused' ? '已暂停' : '未启动';
  }
  function renderImprove(data) {
    document.getElementById('improve-status').textContent =
      improveLabel(data.state) + ' · 已派 ' + data.rounds + ' 轮 · 间隔 ' + data.intervalSec + ' 秒' +
      (data.lastRunAt ? ' · 上次 ' + timeText(data.lastRunAt) : '') +
      (data.nextRunAt ? ' · 下一轮 ' + timeText(data.nextRunAt) : '') +
      (data.lastTaskId ? ' · 上轮任务 ' + data.lastTaskId : '') +
      (data.lastError ? ' · 错误：' + data.lastError : '');
    var direction = document.getElementById('improve-direction');
    if (document.activeElement !== direction) direction.value = data.direction || '';
    var interval = document.getElementById('improve-interval');
    if (document.activeElement !== interval) interval.value = String(data.intervalSec);
  }
  async function improveAction(action, extra) {
    var tips = action === 'stop' ? '停止改进循环？\\n\\n只停止之后派新活，运行中的单步任务不受影响。' :
      action === 'pause' ? '暂停改进循环？运行中的任务不受影响。' :
        '开始改进循环？每轮会派一个只读评审提案任务。';
    if (!confirm(tips)) return;
    var body = Object.assign({ confirm: true }, extra || {});
    try {
      var res = await api('/api/improve/' + action, { method: 'POST', body: JSON.stringify(body) });
      renderImprove(res.improve);
      toast('改进循环：' + improveLabel(res.improve.state));
    } catch (err) {
      toast(err.message, true);
    }
  }
  async function saveImproveDirection() {
    var direction = document.getElementById('improve-direction').value;
    var interval = Number(document.getElementById('improve-interval').value);
    if (!confirm('保存改进方向？下一轮提案会使用它。')) return;
    try {
      var res = await api('/api/improve/direction', {
        method: 'POST',
        body: JSON.stringify({ confirm: true, direction: direction, intervalSec: interval })
      });
      renderImprove(res.improve);
      toast('方向已保存');
    } catch (err) {
      toast(err.message, true);
    }
  }
  async function loadHistory() {
    var history = state.history;
    var query = new URLSearchParams();
    if (history.status) query.set('status', history.status);
    if (history.repo) query.set('repo', history.repo);
    if (Number(history.range) > 0) query.set('from', String(Date.now() - Number(history.range) * 86400000));
    if (history.q) query.set('q', history.q);
    query.set('page', String(history.page));
    query.set('pageSize', String(history.pageSize));
    try {
      renderHistory(await api('/api/history?' + query.toString()));
    } catch (err) {
      toast('历史加载失败：' + err.message, true);
    }
  }
  function renderHistory(data) {
    state.history.page = data.page;
    state.history.total = data.total;
    fillRows('rows-history', data.items, 'history');
    var summary = data.summary;
    document.getElementById('history-total').textContent = '共 ' + data.total + ' 条';
    document.getElementById('history-summary').textContent =
      '成功 ' + summary.succeeded + ' · 失败 ' + summary.failed +
      ' · 成功率 ' + fmtRate(summary.successRate) +
      ' · P50 ' + fmtMs(summary.p50Ms) + ' · P95 ' + fmtMs(summary.p95Ms) +
      ' · 样本 ' + summary.durationSamples;
    var pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    document.getElementById('history-page').textContent = '第 ' + data.page + ' / ' + pages + ' 页';
    document.getElementById('history-prev').disabled = data.page <= 1;
    document.getElementById('history-next').disabled = data.page >= pages;
  }
  async function loadRepos() {
    try {
      renderRepos(await api('/api/repos'));
    } catch (err) {
      document.getElementById('repo-msg').textContent = '仓库加载失败：' + err.message;
    }
  }
  function renderRepos(data) {
    document.getElementById('repo-count').textContent = data.repos.length + ' 个';
    var body = document.getElementById('rows-repos');
    body.textContent = '';
    if (!data.repos.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（还没有仓库）');
      td.colSpan = 6;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    data.repos.forEach(function (repo) {
      var row = el('tr');
      cell(row, el('span', null, repo.alias), 'num');
      cell(row, el('span', repo.gitRepo ? null : 'bad', repo.path), 'prompt');
      cell(row, el('span', null, repo.baseBranch || '-'));
      cell(row, el('span', null, repo.remote || '-'));
      cell(row, el('span', repo.enabled ? 'ok' : 'muted', repo.enabled ? '启用' : '停用'));
      var action = el('button', 'danger', '移除');
      action.addEventListener('click', function () {
        if (!confirm('移除仓库 ' + repo.alias + '？\\n\\n只删除配置项与白名单，不删除磁盘文件；重启 pisa 后生效。')) return;
        api('/api/repos/' + encodeURIComponent(repo.alias), {
          method: 'DELETE',
          body: JSON.stringify({ confirm: true })
        }).then(function (res) {
          toast('已移除 ' + repo.alias + (res.removedSchedules && res.removedSchedules.length ? '，并停用 ' + res.removedSchedules.join(',') : ''));
          loadRepos();
          loadBoard();
        }).catch(function (err) { toast(err.message, true); });
      });
      cell(row, action, 'num');
      body.appendChild(row);
    });
  }
  async function addRepo() {
    var alias = document.getElementById('repo-alias').value.trim();
    var path = document.getElementById('repo-path').value.trim();
    var branch = document.getElementById('repo-branch').value.trim();
    var remote = document.getElementById('repo-remote').value.trim();
    var msg = document.getElementById('repo-msg');
    if (!alias || !path) { msg.textContent = '别名与路径必填'; msg.className = 'bad'; return; }
    if (!confirm('新增仓库 ' + alias + '？\\n\\n校验通过后保存配置，重启 pisa 后生效。')) return;
    try {
      var res = await api('/api/repos', {
        method: 'POST',
        body: JSON.stringify({ confirm: true, alias: alias, path: path, baseBranch: branch, remote: remote })
      });
      msg.textContent = '已保存，重启后生效' + (res.backup ? '（备份 ' + res.backup + '）' : '');
      msg.className = 'ok';
      document.getElementById('repo-alias').value = '';
      document.getElementById('repo-path').value = '';
      document.getElementById('repo-branch').value = '';
      document.getElementById('repo-remote').value = '';
      loadRepos();
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'bad';
    }
  }
  async function queueWrite(path, body, doneText) {
    state.busy = true;
    toast('执行中…');
    document.body.style.cursor = 'progress';
    try {
      var res = await api(path, { method: 'POST', body: JSON.stringify(body) });
      toast(res.message || doneText);
    } catch (err) {
      toast(err.message, true);
    } finally {
      state.busy = false;
      document.body.style.cursor = '';
      await loadBoard();
      if (state.detail && dialogs.isOpen(modalEl('task'))) await openDetail(state.detail.id);
      await loadAudit();
    }
  }
  function bindQueueDnD() {
    [['rows-running', 'running'], ['rows-queued', 'queued']].forEach(function (pair) {
      var body = document.getElementById(pair[0]);
      body.addEventListener('dragover', function (event) {
        if (!state.drag) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      });
      body.addEventListener('drop', function (event) {
        if (!state.drag) return;
        event.preventDefault();
        var zone = pair[1];
        var row = event.target.closest ? event.target.closest('tr') : null;
        var data = { confirm: true, id: state.drag.id, zone: zone };
        if (zone === 'queued' && row && row.dataset && row.dataset.id && row.dataset.id !== state.drag.id) {
          data.before = row.dataset.id;
        }
        var id = state.drag.id;
        state.drag = null;
        var tips = zone === 'running'
          ? '把 ' + id + ' 拖到运行区？置顶并尝试立即启动。'
          : '把 ' + id + ' 放到排队区？运行中的任务会先停止，保留分支与上下文后回队。';
        if (!confirm(tips)) return;
        queueWrite('/api/queue', data, zone === 'running' ? '已置顶' : '已调整排队');
      });
    });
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
  function renderDetail(data) {
    state.detail = data.task;
    document.getElementById('task-title').textContent = '任务 ' + data.task.id;
    var box = document.getElementById('detail');
    box.textContent = '';

    var toolbar = el('div', 'row');
    toolbar.style.marginTop = '0';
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
    toolbar.appendChild(copy);
    toolbar.appendChild(reload);
    box.appendChild(toolbar);

    var dl = el('dl');
    detailRow(dl, '状态', data.task.statusLabel);
    detailRow(dl, '阶段', data.task.stage + '（' + data.task.stageLabel + '）');
    detailRow(dl, '优先级', prioritySelect(data.task));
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
    function act(label, cls, enabled, run) {
      var btn = el('button', cls, label);
      btn.disabled = !enabled;
      btn.addEventListener('click', run);
      actions.appendChild(btn);
    }
    var status = data.task.status;
    if (status === 'queued') {
      act('开始', 'primary', true, function () {
        queueWrite('/api/queue', { confirm: true, id: data.task.id, zone: 'running' }, '已置顶并尝试启动');
      });
    }
    if (status === 'running') {
      act('回队列', null, true, function () {
        if (!confirm('停止 ' + data.task.id + ' 并放回队列？\\n\\n保留分支、工作副本与会话，Worker 退出后重新排队。')) return;
        queueWrite('/api/queue', { confirm: true, id: data.task.id, zone: 'queued' }, '正在停止并放回队列');
      });
      act('停止', 'danger', true, function () {
        if (!confirm('取消任务 ' + data.task.id + '？')) return;
        writeAction('/api/tasks/' + encodeURIComponent(data.task.id) + '/cancel', { confirm: true }, '已取消 ' + data.task.id);
      });
    }
    act('取消任务', 'danger', status === 'queued' || status === 'running' || status === 'paused', function () {
      if (!confirm('取消任务 ' + data.task.id + '？')) return;
      writeAction('/api/tasks/' + encodeURIComponent(data.task.id) + '/cancel', { confirm: true }, '已取消 ' + data.task.id);
    });
    act('合并到主干', 'primary', status === 'succeeded' && !!data.task.branch, function () {
      var tips = '把 ' + data.task.branch + ' 合并到 ' + (data.task.baseRef || '主干') + '？\\n\\n合并会先验证（有测试就跑测试），通过后快进主干；失败不会改动主干。';
      if (!confirm(tips)) return;
      writeAction('/api/tasks/' + encodeURIComponent(data.task.id) + '/merge', { confirm: true }, '已合并 ' + data.task.id);
    });
    act('撤销…', 'danger', status === 'succeeded' || status === 'failed' || status === 'cancelled', async function () {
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
        await loadAudit();
      } catch (err) {
        toast(err.message, true);
      } finally {
        state.busy = false;
      }
    });
    box.appendChild(actions);

    box.appendChild(el('h2', null, 'Prompt'));
    box.appendChild(el('pre', null, data.task.prompt));
    box.appendChild(el('h2', null, '日志尾部（最后 ' + data.logTail.length + ' 行）'));
    var log = el('pre', null, data.logTail.length ? data.logTail.join('\\n') : '（还没有日志）');
    box.appendChild(log);
    if (state.taskLogFocus) {
      state.taskLogFocus = false;
      if (log.scrollIntoView) log.scrollIntoView({ block: 'start' });
    }
  }
  async function openDetail(id) {
    try {
      renderDetail(await api('/api/tasks/' + encodeURIComponent(id)));
    } catch (err) {
      toast(err.message, true);
    }
  }
  function openTask(id, focusLog) {
    state.taskLogFocus = !!focusLog;
    openModal('task', function () { state.detail = null; state.taskLogFocus = false; });
    openDetail(id);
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
      if (state.detail && dialogs.isOpen(modalEl('task'))) await openDetail(state.detail.id);
      await loadAudit();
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
      await loadAudit();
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
    loadAudit();
    loadService();
    loadImprove();
  }
  document.getElementById('refresh').addEventListener('click', refreshAll);
  document.getElementById('repo').addEventListener('change', function (event) {
    state.repo = event.target.value;
    loadBoard();
  });
  document.getElementById('open-settings').addEventListener('click', function () {
    openModal('settings');
    loadService();
    loadImprove();
    loadRepos();
  });
  document.getElementById('open-trend').addEventListener('click', function () {
    openModal('trend');
    loadMetrics();
  });
  document.getElementById('open-history').addEventListener('click', function () {
    openModal('history');
    loadHistory();
  });
  document.getElementById('open-audit').addEventListener('click', function () {
    openModal('audit');
    loadAudit();
  });
  document.getElementById('open-config').addEventListener('click', function () {
    openModal('config');
    loadConfigForm();
  });
  document.getElementById('send').addEventListener('click', dispatch);
  document.getElementById('prompt').addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      dispatch();
    }
  });
  document.getElementById('service-start').addEventListener('click', function () { serviceAction('start'); });
  document.getElementById('service-stop').addEventListener('click', function () { serviceAction('stop'); });
  document.getElementById('service-restart').addEventListener('click', function () { serviceAction('restart'); });
  document.getElementById('improve-save').addEventListener('click', saveImproveDirection);
  document.getElementById('improve-start').addEventListener('click', function () {
    improveAction('start', {
      direction: document.getElementById('improve-direction').value,
      intervalSec: Number(document.getElementById('improve-interval').value)
    });
  });
  document.getElementById('improve-pause').addEventListener('click', function () { improveAction('pause'); });
  document.getElementById('improve-stop').addEventListener('click', function () { improveAction('stop'); });
  document.getElementById('history-search').addEventListener('click', function () {
    state.history.status = document.getElementById('history-status').value;
    state.history.repo = document.getElementById('history-repo').value;
    state.history.range = document.getElementById('history-range').value;
    state.history.q = document.getElementById('history-q').value.trim();
    state.history.page = 1;
    loadHistory();
  });
  document.getElementById('history-refresh').addEventListener('click', loadHistory);
  document.getElementById('history-prev').addEventListener('click', function () {
    if (state.history.page > 1) { state.history.page -= 1; loadHistory(); }
  });
  document.getElementById('history-next').addEventListener('click', function () {
    if (state.history.page * state.history.pageSize < state.history.total) { state.history.page += 1; loadHistory(); }
  });
  document.getElementById('repo-add').addEventListener('click', addRepo);
  bindQueueDnD();
  loadBoard();
  loadMetrics();
  loadService();
  loadImprove();
  loadRepos();
  setInterval(function () {
    if (!state.busy && !document.hidden) refreshAll();
  }, 5000);
})();
</script>
</body>
</html>
`;
