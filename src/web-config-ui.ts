/**
 * 配置中心单页：与看板同样的 token/cookie 鉴权，不新增端口。
 * 页面只提交结构化补丁，校验与原子写入都在服务端；token/secret 只显示环境变量名。
 */
export const WEB_CONFIG_UI = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pisa 配置中心</title>
<style>
  :root { color-scheme: light dark; --line: #d0d7de; --muted: #6a737d; --accent: #1f6feb; --bad: #cf222e; --ok: #1a7f37; --bg: #f6f8fa; }
  @media (prefers-color-scheme: dark) { :root { --line: #30363d; --muted: #8b949e; --accent: #58a6ff; --bad: #ff7b72; --ok: #3fb950; --bg: #161b22; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system, "Segoe UI", "PingFang SC", sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--bg); z-index: 2; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; }
  h2 { font-size: 14px; margin: 0 0 8px; }
  h3 { font-size: 13px; margin: 12px 0 6px; }
  main { padding: 16px; display: grid; gap: 16px; max-width: 1200px; }
  section { border: 1px solid var(--line); border-radius: 6px; padding: 12px; }
  .spacer { flex: 1; }
  .muted { color: var(--muted); font-size: 12px; }
  .bad { color: var(--bad); }
  .ok { color: var(--ok); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; white-space: nowrap; }
  button, select, textarea, input { font: inherit; color: inherit; }
  button { border: 1px solid var(--line); background: transparent; border-radius: 6px; padding: 3px 10px; cursor: pointer; }
  button:hover { border-color: var(--accent); color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger:hover { border-color: var(--bad); color: var(--bad); }
  button:disabled { opacity: .45; cursor: default; border-color: var(--line); color: inherit; }
  input, select { width: 100%; border: 1px solid var(--line); border-radius: 6px; padding: 3px 6px; background: transparent; }
  input[type=checkbox] { width: auto; }
  textarea { width: 100%; min-height: 48px; resize: vertical; border: 1px solid var(--line); border-radius: 6px; padding: 6px; background: transparent; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px 12px; }
  .form-grid label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); }
  .checks { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 13px; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .help { margin: 0 0 8px; }
  #toast { position: fixed; right: 16px; bottom: 16px; max-width: 460px; padding: 8px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); box-shadow: 0 4px 16px rgba(0,0,0,.15); font-size: 13px; white-space: pre-wrap; }
  #config-errors div { color: var(--bad); }
</style>
</head>
<body>
<header>
  <h1>pisa 配置中心</h1>
  <span id="config-path" class="muted"></span>
  <div class="spacer"></div>
  <a href="/ui">返回看板</a>
  <button id="load-config">重新读取</button>
  <button id="save-config" class="primary">保存配置</button>
</header>
<main>
  <section>
    <h2>当前迭代仓库</h2>
    <div id="active-repo" class="muted">加载中…</div>
    <div class="row">
      <span class="muted">重启命令：</span><code id="restart-command"></code>
      <button id="restart" disabled>重启 pisa</button>
      <span id="restart-note" class="muted"></span>
    </div>
  </section>

  <section>
    <h2>基础</h2>
    <div class="form-grid">
      <label>触发词<input data-bind="trigger" placeholder="/pisa"></label>
      <label>保留天数<input data-bind="retentionDays" data-type="int" type="number" min="0" max="3650"></label>
    </div>
    <div class="checks">
      <label><input data-bind="dmWithoutTrigger" data-type="bool" type="checkbox"> 私聊不带触发词也当任务</label>
    </div>
  </section>

  <section>
    <h2>白名单</h2>
    <p class="muted help">用户与仓库别名用逗号分隔；仓库别名必须出现在下方仓库列表里。注意：Web 操作者必须同时留在用户白名单里。</p>
    <div class="form-grid">
      <label>用户<input data-bind="whitelist.users" data-type="list" placeholder="u1, u2"></label>
      <label>仓库别名<input data-bind="whitelist.repos" data-type="list" placeholder="pisa, family"></label>
    </div>
  </section>

  <section>
    <h2>仓库</h2>
    <p class="muted help">停用后保留配置，但默认仓库、别名派活、看板与健康视图都会跳过；已有任务仍可按别名合并或撤销。保存前会校验启用仓库的路径确实是 git 仓库。</p>
    <table><thead><tr><th>启用</th><th>别名</th><th>路径</th><th>主干</th><th>remote</th><th>校验</th><th></th></tr></thead><tbody id="config-repos"></tbody></table>
    <div class="row"><button id="add-repo">添加仓库</button></div>
  </section>

  <section>
    <h2>Worker</h2>
    <div class="form-grid">
      <label>adapter<input data-bind="worker.adapter"></label>
      <label>command<input data-bind="worker.command"></label>
      <label>并发<input data-bind="worker.concurrency" data-type="int" type="number" min="1" max="64"></label>
      <label>超时（秒）<input data-bind="worker.timeoutSec" data-type="int" type="number" min="1" max="86400"></label>
      <label>合并验证超时（秒）<input data-bind="worker.verifyTimeoutSec" data-type="int" type="number" min="1" max="86400"></label>
      <label>环境变量白名单<input data-bind="worker.envAllow" data-type="list" placeholder="PATH, HOME"></label>
    </div>
    <p id="worker-extra" class="muted help"></p>
  </section>

  <section>
    <h2>交付</h2>
    <div class="checks">
      <label><input data-bind="delivery.push" data-type="bool" type="checkbox"> push 到远端</label>
      <label><input data-bind="delivery.pr" data-type="bool" type="checkbox"> 自动建 PR</label>
    </div>
    <div class="form-grid">
      <label>提交人<input data-bind="delivery.commitName"></label>
      <label>提交邮箱<input data-bind="delivery.commitEmail"></label>
    </div>
  </section>

  <section>
    <h2>通道</h2>
    <div class="checks">
      <label><input data-bind="channels.cli" data-type="bool" type="checkbox"> CLI 通道</label>
      <label><input data-bind="channels.telegram.enabled" data-type="bool" type="checkbox"> Telegram</label>
    </div>
    <div class="form-grid">
      <label>Telegram token 环境变量<input data-bind="channels.telegram.tokenEnv" placeholder="PISA_TELEGRAM_TOKEN"></label>
      <label>代理<input data-bind="channels.telegram.proxy" placeholder="http://127.0.0.1:7897"></label>
    </div>
    <p class="muted">只保存环境变量名；token 值继续由进程环境提供，页面不会读取或回显。</p>
  </section>

  <section>
    <h2>Web 控制台</h2>
    <div class="checks">
      <label><input data-bind="web.enabled" data-type="bool" type="checkbox"> 启用</label>
    </div>
    <div class="form-grid">
      <label>端口<input data-bind="web.port" data-type="int" type="number" min="1" max="65535"></label>
      <label>token 环境变量<input data-bind="web.tokenEnv" placeholder="PISA_WEB_TOKEN"></label>
      <label>userId<input data-bind="web.userId"></label>
      <label>chatId<input data-bind="web.chatId"></label>
    </div>
  </section>

  <section>
    <h2>Webhook</h2>
    <div class="checks">
      <label><input data-bind="webhook.enabled" data-type="bool" type="checkbox"> 启用</label>
    </div>
    <div class="form-grid">
      <label>端口<input data-bind="webhook.port" data-type="int" type="number" min="1" max="65535"></label>
      <label>token 环境变量<input data-bind="webhook.tokenEnv" placeholder="PISA_WEBHOOK_TOKEN"></label>
      <label>chatId<input data-bind="webhook.chatId"></label>
      <label>userId<input data-bind="webhook.userId"></label>
    </div>
  </section>

  <section>
    <h2>GitHub 评论</h2>
    <div class="checks">
      <label><input data-bind="github.enabled" data-type="bool" type="checkbox"> 启用轮询</label>
      <label><input data-bind="github.reviewEnabled" data-type="bool" type="checkbox"> PR 自动评审</label>
    </div>
    <div class="form-grid">
      <label>轮询间隔（秒）<input data-bind="github.intervalSec" data-type="int" type="number" min="10" max="86400"></label>
      <label>token 环境变量<input data-bind="github.tokenEnv" placeholder="GH_TOKEN"></label>
    </div>
    <h3>监听仓库</h3>
    <table><thead><tr><th>owner/repo</th><th>chatId</th><th>userId</th><th></th></tr></thead><tbody id="config-github-repos"></tbody></table>
    <div class="row"><button id="add-github-repo">添加仓库</button></div>
  </section>

  <section>
    <h2>定时任务</h2>
    <div class="form-grid">
      <label>scheduler.chatId<input data-bind="scheduler.chatId"></label>
      <label>scheduler.userId<input data-bind="scheduler.userId"></label>
    </div>
    <h3>任务</h3>
    <table><thead><tr><th>id</th><th>cron</th><th>仓库</th><th>内容</th><th>启用</th><th></th></tr></thead><tbody id="config-schedules"></tbody></table>
    <div class="row"><button id="add-schedule">添加定时任务</button></div>
  </section>

  <section>
    <h2>主动发现</h2>
    <h3>关键词</h3>
    <div class="checks">
      <label><input data-bind="proactive.keywords.enabled" data-type="bool" type="checkbox"> 启用</label>
    </div>
    <div class="form-grid">
      <label>关键词<input data-bind="proactive.keywords.words" data-type="list" placeholder="挂了, 报错"></label>
      <label>冷却（秒）<input data-bind="proactive.keywords.cooldownSec" data-type="int" type="number" min="0"></label>
      <label>chatId<input data-bind="proactive.keywords.chatId"></label>
      <label>userId<input data-bind="proactive.keywords.userId"></label>
    </div>
    <label class="muted">提示词<textarea data-bind="proactive.keywords.prompt"></textarea></label>
    <h3>探针</h3>
    <div class="checks">
      <label><input data-bind="proactive.probe.enabled" data-type="bool" type="checkbox"> 启用</label>
    </div>
    <div class="form-grid">
      <label>命令<input data-bind="proactive.probe.command"></label>
      <label>间隔（秒）<input data-bind="proactive.probe.intervalSec" data-type="int" type="number" min="5"></label>
      <label>冷却（秒）<input data-bind="proactive.probe.cooldownSec" data-type="int" type="number" min="1"></label>
      <label>chatId<input data-bind="proactive.probe.chatId"></label>
      <label>userId<input data-bind="proactive.probe.userId"></label>
      <label>仓库<select data-bind="proactive.probe.repo" id="probe-repo"></select></label>
    </div>
    <label class="muted">提示词<textarea data-bind="proactive.probe.prompt"></textarea></label>
  </section>

  <section>
    <h2>保存</h2>
    <div class="muted help">保存前逐段校验类型、范围与仓库路径；写入使用原子替换，上一版保留为 <code>.bak</code>。保存只改文件，<strong>重启 pisa 后生效</strong>。</div>
    <div id="config-errors"></div>
    <div class="row"><div class="spacer"></div><button id="save-config-bottom" class="primary">保存配置</button></div>
  </section>
</main>
<div id="toast" hidden></div>

<script>
(function () {
  'use strict';
  var token = new URLSearchParams(location.search).get('token');
  if (token) history.replaceState(null, '', location.pathname);
  var cfg = null;
  var meta = { path: '', activeRepo: null, restart: { available: false, command: '' }, runningTasks: 0 };
  var busy = false;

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
    if (text) setTimeout(function () { box.hidden = true; }, 7000);
  }
  async function api(path, init) {
    var opts = Object.assign({ credentials: 'same-origin', headers: {} }, init || {});
    if (opts.body) opts.headers['content-type'] = 'application/json';
    var res = await fetch(withToken(path), opts);
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.ok === false) {
      var err = new Error(data.message || data.error || ('HTTP ' + res.status));
      err.data = data;
      throw err;
    }
    return data;
  }
  function getPath(obj, path) {
    return path.split('.').reduce(function (cur, key) { return cur === undefined || cur === null ? undefined : cur[key]; }, obj);
  }
  function setPath(obj, path, value) {
    var keys = path.split('.');
    var cur = obj;
    for (var i = 0; i < keys.length - 1; i++) {
      if (!cur[keys[i]]) cur[keys[i]] = {};
      cur = cur[keys[i]];
    }
    cur[keys[keys.length - 1]] = value;
  }
  function parseInput(input) {
    var type = input.dataset.type || 'text';
    if (type === 'bool') return input.checked;
    if (type === 'int') {
      var n = Number(input.value);
      return Number.isFinite(n) ? Math.round(n) : 0;
    }
    if (type === 'list') {
      return input.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    }
    return input.value;
  }
  function bindFields() {
    document.querySelectorAll('[data-bind]').forEach(function (input) {
      var path = input.dataset.bind;
      var value = getPath(cfg, path);
      if (input.type === 'checkbox') input.checked = Boolean(value);
      else if (Array.isArray(value)) input.value = value.join(', ');
      else input.value = value === undefined || value === null ? '' : String(value);
      input.onchange = function () { setPath(cfg, path, parseInput(input)); };
      input.oninput = function () { setPath(cfg, path, parseInput(input)); };
    });
  }
  function inputEl(value, placeholder, type) {
    var input = el('input');
    input.type = type || 'text';
    input.value = value === undefined || value === null ? '' : String(value);
    if (placeholder) input.placeholder = placeholder;
    return input;
  }
  function selectEl(value) {
    var select = el('select');
    var none = el('option', null, '（默认）');
    none.value = '';
    select.appendChild(none);
    cfg.repos.forEach(function (repo) {
      var option = el('option', null, repo.alias + (repo.enabled === false ? '（停用）' : ''));
      option.value = repo.alias;
      select.appendChild(option);
    });
    select.value = value || '';
    return select;
  }
  function cell(row, child, cls) {
    var td = el('td', cls);
    td.appendChild(child);
    row.appendChild(td);
  }
  function renderRepos() {
    var body = document.getElementById('config-repos');
    body.textContent = '';
    if (!cfg.repos.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置仓库）');
      td.colSpan = 7;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    cfg.repos.forEach(function (repo, index) {
      var row = el('tr');
      var enabled = inputEl(null, null, 'checkbox');
      enabled.checked = repo.enabled !== false;
      enabled.addEventListener('change', function () { repo.enabled = enabled.checked; });
      cell(row, enabled);
      var alias = inputEl(repo.alias, '别名');
      alias.addEventListener('input', function () { repo.alias = alias.value; });
      cell(row, alias);
      var path = inputEl(repo.path, '/abs/path');
      path.addEventListener('input', function () { repo.path = path.value; });
      cell(row, path);
      var branch = inputEl(repo.baseBranch, 'main');
      branch.addEventListener('input', function () { repo.baseBranch = branch.value; });
      cell(row, branch);
      var remote = inputEl(repo.remote, 'origin');
      remote.addEventListener('input', function () { repo.remote = remote.value; });
      cell(row, remote);
      var result = el('span', 'muted', meta.activeRepo && meta.activeRepo.alias === repo.alias ? '当前迭代仓库' : '-');
      var check = el('button', null, '校验');
      check.addEventListener('click', async function () {
        try {
          var res = await api('/api/config/check-repo?path=' + encodeURIComponent(repo.path));
          result.textContent = res.git ? ('git ✓ ' + (res.branch || '')) : '不是 git 仓库';
          result.className = res.git ? 'ok' : 'bad';
        } catch (err) {
          result.textContent = err.message;
          result.className = 'bad';
        }
      });
      var verify = el('div', 'row');
      verify.appendChild(check);
      verify.appendChild(result);
      cell(row, verify);
      var del = el('button', 'danger', '删除');
      del.addEventListener('click', function () {
        var removed = repo.alias;
        cfg.repos.splice(index, 1);
        // 删除仓库时同步清掉引用，避免留下必然校验失败的别名
        cfg.whitelist.repos = cfg.whitelist.repos.filter(function (alias) { return alias !== removed; });
        var whitelistInput = document.querySelector('[data-bind="whitelist.repos"]');
        if (whitelistInput) whitelistInput.value = cfg.whitelist.repos.join(', ');
        cfg.schedules.forEach(function (job) { if (job.repo === removed) job.repo = ''; });
        if (cfg.proactive.probe.repo === removed) cfg.proactive.probe.repo = '';
        renderRepos();
        renderSchedules();
        renderProbeRepo();
      });
      cell(row, del);
      body.appendChild(row);
    });
  }
  function renderGithubRepos() {
    var body = document.getElementById('config-github-repos');
    body.textContent = '';
    if (!cfg.github.repos.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置仓库）');
      td.colSpan = 4;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    cfg.github.repos.forEach(function (repoRow, index) {
      var row = el('tr');
      var repo = inputEl(repoRow.repo, 'owner/name');
      repo.addEventListener('input', function () { repoRow.repo = repo.value; });
      var chat = inputEl(repoRow.chatId, 'chat id');
      chat.addEventListener('input', function () { repoRow.chatId = chat.value; });
      var user = inputEl(repoRow.userId, 'user id');
      user.addEventListener('input', function () { repoRow.userId = user.value; });
      cell(row, repo); cell(row, chat); cell(row, user);
      var del = el('button', 'danger', '删除');
      del.addEventListener('click', function () {
        cfg.github.repos.splice(index, 1);
        renderGithubRepos();
      });
      cell(row, del);
      body.appendChild(row);
    });
  }
  function renderSchedules() {
    var body = document.getElementById('config-schedules');
    body.textContent = '';
    if (!cfg.schedules.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置定时任务）');
      td.colSpan = 6;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    cfg.schedules.forEach(function (job, index) {
      var row = el('tr');
      var id = inputEl(job.id, 'id');
      id.addEventListener('input', function () { job.id = id.value; });
      var cron = inputEl(job.cron, '*/30 * * * *');
      cron.addEventListener('input', function () { job.cron = cron.value; });
      var repoSelect = selectEl(job.repo);
      repoSelect.addEventListener('change', function () { job.repo = repoSelect.value; });
      var prompt = el('textarea');
      prompt.value = job.prompt;
      prompt.addEventListener('input', function () { job.prompt = prompt.value; });
      var enabled = inputEl(null, null, 'checkbox');
      enabled.checked = job.enabled !== false;
      enabled.addEventListener('change', function () { job.enabled = enabled.checked; });
      cell(row, id); cell(row, cron); cell(row, repoSelect); cell(row, prompt); cell(row, enabled);
      var del = el('button', 'danger', '删除');
      del.addEventListener('click', function () {
        cfg.schedules.splice(index, 1);
        renderSchedules();
      });
      cell(row, del);
      body.appendChild(row);
    });
  }
  function renderProbeRepo() {
    var select = document.getElementById('probe-repo');
    var current = cfg.proactive.probe.repo;
    select.textContent = '';
    var none = el('option', null, '（默认）');
    none.value = '';
    select.appendChild(none);
    cfg.repos.forEach(function (repo) {
      var option = el('option', null, repo.alias + (repo.enabled === false ? '（停用）' : ''));
      option.value = repo.alias;
      select.appendChild(option);
    });
    select.value = current || '';
  }
  function renderMeta(data) {
    document.getElementById('config-path').textContent = data.path;
    var active = data.activeRepo;
    document.getElementById('active-repo').textContent = active
      ? active.alias + ' · ' + active.path + ' · 主干 ' + active.baseBranch
      : '未配置启用的仓库';
    meta.path = data.path;
    meta.activeRepo = active;
    meta.restart = data.restart || { available: false, command: '' };
    meta.runningTasks = data.runningTasks || 0;
    document.getElementById('restart-command').textContent = meta.restart.command;
    var button = document.getElementById('restart');
    button.disabled = !meta.restart.available;
    document.getElementById('restart-note').textContent = meta.restart.available
      ? (meta.runningTasks ? '运行中的 ' + meta.runningTasks + ' 个任务会被中断（转为可恢复）' : '由看护程序拉起新进程')
      : '未在看护模式下运行，请手动执行左侧命令';
    document.getElementById('worker-extra').textContent = '只读：extraArgs ' +
      (data.worker.extraArgs.length ? data.worker.extraArgs.join(' ') : '（空）') +
      '；capabilities 仍直接改文件。';
  }
  function renderErrors(list) {
    var box = document.getElementById('config-errors');
    box.textContent = '';
    (Array.isArray(list) ? list : list ? [list] : []).forEach(function (line) {
      box.appendChild(el('div', null, '· ' + line));
    });
  }
  function collect() {
    var seen = {};
    var repos = cfg.repos.map(function (repo) {
      var alias = String(repo.alias || '').trim();
      if (alias) {
        if (seen[alias]) throw new Error('仓库别名重复：' + alias);
        seen[alias] = true;
      }
      var row = { alias: alias, path: String(repo.path || '').trim(), enabled: repo.enabled !== false };
      if (repo.remote) row.remote = String(repo.remote).trim();
      if (repo.baseBranch) row.baseBranch = String(repo.baseBranch).trim();
      return row;
    });
    return {
      trigger: cfg.trigger,
      dmWithoutTrigger: cfg.dmWithoutTrigger,
      whitelist: { users: cfg.whitelist.users.slice(), repos: cfg.whitelist.repos.slice() },
      repos: repos,
      worker: {
        adapter: cfg.worker.adapter,
        command: cfg.worker.command,
        concurrency: cfg.worker.concurrency,
        timeoutSec: cfg.worker.timeoutSec,
        verifyTimeoutSec: cfg.worker.verifyTimeoutSec,
        envAllow: cfg.worker.envAllow.slice()
      },
      schedules: cfg.schedules.map(function (job) {
        var row = { id: job.id, cron: job.cron, prompt: job.prompt, enabled: job.enabled !== false };
        if (job.repo) row.repo = job.repo;
        return row;
      }),
      delivery: cfg.delivery,
      channels: cfg.channels,
      web: cfg.web,
      webhook: cfg.webhook,
      github: cfg.github,
      scheduler: cfg.scheduler,
      proactive: cfg.proactive,
      retentionDays: cfg.retentionDays
    };
  }
  async function load() {
    try {
      var data = await api('/api/config');
      cfg = data;
      renderMeta(data);
      renderErrors([]);
      bindFields();
      renderRepos();
      renderGithubRepos();
      renderSchedules();
      renderProbeRepo();
    } catch (err) {
      renderErrors(['读取配置失败：' + err.message]);
    }
  }
  async function save() {
    if (busy || !cfg) return;
    var patch;
    try {
      patch = collect();
    } catch (err) {
      renderErrors([err.message]);
      return;
    }
    if (!confirm('保存配置到 ' + meta.path + '？\\n\\n上一版会备份为 .bak；重启 pisa 后生效。')) return;
    busy = true;
    toast('保存中…');
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify({ confirm: true, patch: patch }) });
      renderErrors([]);
      toast(res.message || '已保存，重启后生效');
      await load();
    } catch (err) {
      renderErrors((err.data && err.data.errors) || [err.message]);
      toast(err.message, true);
    } finally {
      busy = false;
    }
  }
  async function restart() {
    if (!confirm('重启 pisa？\\n\\n' + (meta.runningTasks ? '运行中的 ' + meta.runningTasks + ' 个任务会被中断（转为可恢复）。' : '看护程序会立即拉起新进程。'))) return;
    try {
      var res = await api('/api/config/restart', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      toast(res.message);
    } catch (err) {
      toast(err.message, true);
    }
  }
  document.getElementById('load-config').addEventListener('click', load);
  document.getElementById('save-config').addEventListener('click', save);
  document.getElementById('save-config-bottom').addEventListener('click', save);
  document.getElementById('restart').addEventListener('click', restart);
  document.getElementById('add-repo').addEventListener('click', function () {
    cfg.repos.push({ alias: '', path: '', remote: '', baseBranch: 'main', enabled: true });
    renderRepos();
    renderSchedules();
    renderProbeRepo();
  });
  document.getElementById('add-github-repo').addEventListener('click', function () {
    cfg.github.repos.push({ repo: '', chatId: '', userId: '' });
    renderGithubRepos();
  });
  document.getElementById('add-schedule').addEventListener('click', function () {
    cfg.schedules.push({ id: '', cron: '', prompt: '', repo: '', enabled: true });
    renderSchedules();
  });
  load();
})();
</script>
</body>
</html>
`;
