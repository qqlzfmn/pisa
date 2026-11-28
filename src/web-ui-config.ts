/**
 * 配置中心的 HTML 与脚本片段，拼进 WEB_UI 的同一个 IIFE，共用 api/el/cell/toast 等辅助函数。
 * 脚本刻意不用模板字符串：它本身是模板字符串的内容，反引号与 ${ 会打断拼接。
 */
export const CONFIG_HTML = `  <section id="config">
    <h2>配置中心 <span id="config-path" class="muted"></span></h2>
    <div class="muted" id="config-note">保存只改文件，重启 pisa 后生效；token/secret 只填环境变量名，页面不读取也不显示值。</div>

    <h3>基础</h3>
    <div class="form-grid">
      <label>触发词<input id="cfg-trigger" placeholder="/pisa"></label>
      <label>事件保留天数<input id="cfg-retention" type="number" min="0" max="3650"></label>
    </div>

    <h3>白名单</h3>
    <label class="muted">用户（每行一个，Telegram 填 user id）<textarea id="cfg-users" placeholder="123456789"></textarea></label>
    <div class="muted">仓库白名单就是下面仓库表的「启用」开关：只有启用的仓库能接新任务。</div>

    <h3>仓库 <span class="badge">当前迭代仓库：<span id="cfg-active-repo">（未启用）</span></span></h3>
    <table><thead><tr><th>启用</th><th>别名</th><th>路径</th><th>主干</th><th>remote</th><th></th></tr></thead><tbody id="config-repos"></tbody></table>

    <h3>Worker</h3>
    <div class="form-grid">
      <label>adapter<input id="cfg-adapter" placeholder="omp"></label>
      <label>command<input id="cfg-command" placeholder="omp"></label>
      <label>并发<input id="cfg-concurrency" type="number" min="1" max="64"></label>
      <label>任务超时（秒）<input id="cfg-timeout" type="number" min="1" max="86400"></label>
      <label>验证超时（秒）<input id="cfg-verify-timeout" type="number" min="1" max="86400"></label>
    </div>
    <label class="muted">envAllow（每行一个环境变量名）<textarea id="cfg-env-allow"></textarea></label>
    <div class="muted" id="cfg-extra-args"></div>

    <h3>交付</h3>
    <div class="form-grid">
      <label>commitName<input id="cfg-commit-name"></label>
      <label>commitEmail<input id="cfg-commit-email"></label>
      <label>交付超时（秒）<input id="cfg-delivery-timeout" type="number" min="1" max="86400"></label>
    </div>
    <div class="row">
      <label><input id="cfg-push" type="checkbox"> push</label>
      <label><input id="cfg-pr" type="checkbox"> pr</label>
    </div>

    <h3>通道</h3>
    <div class="row">
      <label><input id="cfg-cli" type="checkbox"> CLI</label>
      <label><input id="cfg-telegram-enabled" type="checkbox"> Telegram</label>
    </div>
    <div class="form-grid">
      <label>token 环境变量名<input id="cfg-telegram-token-env" placeholder="PISA_TELEGRAM_TOKEN"></label>
      <label>proxy<input id="cfg-telegram-proxy" placeholder="http://127.0.0.1:7897"></label>
    </div>

    <h3>Web 控制台</h3>
    <div class="row"><label><input id="cfg-web-enabled" type="checkbox"> 启用</label></div>
    <div class="form-grid">
      <label>端口<input id="cfg-web-port" type="number" min="1" max="65535"></label>
      <label>token 环境变量名<input id="cfg-web-token-env" placeholder="PISA_WEB_TOKEN"></label>
      <label>userId<input id="cfg-web-user-id"></label>
      <label>chatId<input id="cfg-web-chat-id"></label>
    </div>

    <h3>Webhook</h3>
    <div class="row"><label><input id="cfg-webhook-enabled" type="checkbox"> 启用</label></div>
    <div class="form-grid">
      <label>端口<input id="cfg-webhook-port" type="number" min="1" max="65535"></label>
      <label>token 环境变量名<input id="cfg-webhook-token-env" placeholder="PISA_WEBHOOK_TOKEN"></label>
      <label>chatId<input id="cfg-webhook-chat-id"></label>
      <label>userId<input id="cfg-webhook-user-id"></label>
    </div>

    <h3>GitHub</h3>
    <div class="row">
      <label><input id="cfg-github-enabled" type="checkbox"> 评论轮询</label>
      <label><input id="cfg-github-review" type="checkbox"> PR 自动评审</label>
    </div>
    <div class="form-grid">
      <label>轮询间隔（秒）<input id="cfg-github-interval" type="number" min="10" max="86400"></label>
      <label>token 环境变量名<input id="cfg-github-token-env" placeholder="GH_TOKEN"></label>
    </div>
    <table><thead><tr><th>仓库（owner/repo）</th><th>chatId</th><th>userId</th><th></th></tr></thead><tbody id="cfg-github-repos"></tbody></table>
    <div class="row"><button id="cfg-add-github-repo">添加 GitHub 仓库</button></div>

    <h3>定时任务</h3>
    <div class="form-grid">
      <label>scheduler chatId<input id="cfg-scheduler-chat-id"></label>
      <label>scheduler userId<input id="cfg-scheduler-user-id"></label>
    </div>
    <table><thead><tr><th>id</th><th>cron</th><th>仓库</th><th>内容</th><th>启用</th><th></th></tr></thead><tbody id="config-schedules"></tbody></table>

    <h3>主动发现</h3>
    <div class="row">
      <label><input id="cfg-keywords-enabled" type="checkbox"> 关键词</label>
      <label><input id="cfg-probe-enabled" type="checkbox"> 探针</label>
    </div>
    <div class="form-grid">
      <label>关键词（每行一个）<textarea id="cfg-keywords-words"></textarea></label>
      <label>关键词冷却（秒）<input id="cfg-keywords-cooldown" type="number" min="0" max="86400"></label>
      <label>关键词 chatId<input id="cfg-keywords-chat-id"></label>
      <label>关键词 userId<input id="cfg-keywords-user-id"></label>
    </div>
    <label class="muted">关键词提示词<textarea id="cfg-keywords-prompt"></textarea></label>
    <div class="form-grid">
      <label>探针命令<textarea id="cfg-probe-command"></textarea></label>
      <label>探针间隔（秒）<input id="cfg-probe-interval" type="number" min="5" max="86400"></label>
      <label>探针冷却（秒）<input id="cfg-probe-cooldown" type="number" min="1" max="86400"></label>
      <label>探针 chatId<input id="cfg-probe-chat-id"></label>
      <label>探针 userId<input id="cfg-probe-user-id"></label>
      <label>探针仓库别名<input id="cfg-probe-repo"></label>
    </div>
    <label class="muted">探针提示词<textarea id="cfg-probe-prompt"></textarea></label>

    <div class="row">
      <button id="add-repo">添加仓库</button>
      <button id="add-schedule">添加定时任务</button>
      <div class="spacer"></div>
      <button id="load-config">重新读取</button>
      <button id="save-config" class="primary">保存配置</button>
    </div>
    <div id="config-errors" class="bad"></div>
    <div class="row" id="config-restart" hidden>
      <span id="config-restart-msg" class="muted"></span>
      <div class="spacer"></div>
      <code id="config-restart-command"></code>
      <button id="restart-pisa" class="danger">重启 pisa</button>
    </div>
  </section>`;

export const CONFIG_SCRIPT = `
  var config = { repos: [], schedules: [], githubRepos: [], restart: null };
  function field(id) { return document.getElementById(id); }
  function fieldValue(id) { return field(id).value; }
  function fieldLines(id) { return fieldValue(id).split('\\n').map(function (s) { return s.trim(); }).filter(Boolean); }
  function intField(id, label) {
    var raw = fieldValue(id).trim();
    var n = Number(raw);
    if (!raw || !Number.isFinite(n) || Math.floor(n) !== n) throw new Error(label + ' 需要整数，当前：' + raw);
    return n;
  }
  function showConfigErrors(message) {
    var box = field('config-errors');
    box.textContent = '';
    var list = Array.isArray(message) ? message : message ? [message] : [];
    list.forEach(function (line) { box.appendChild(el('div', null, '· ' + line)); });
  }
  function repoRow(repo, index) {
    var row = el('tr');
    var enabled = el('input');
    enabled.type = 'checkbox';
    enabled.checked = repo.enabled !== false;
    enabled.addEventListener('change', function () { repo.enabled = enabled.checked; });
    cell(row, enabled);
    var alias = inputEl(repo.alias, '别名');
    alias.addEventListener('input', function () { repo.alias = alias.value; });
    cell(row, alias);
    var path = inputEl(repo.path, '/abs/path');
    path.addEventListener('input', function () { repo.path = path.value; });
    var pathCell = el('div');
    pathCell.appendChild(path);
    if (!repo.gitRepo) pathCell.appendChild(el('div', 'muted', '上次校验：不是 git 仓库'));
    cell(row, pathCell);
    var branch = inputEl(repo.baseBranch, 'main');
    branch.addEventListener('input', function () { repo.baseBranch = branch.value; });
    cell(row, branch);
    var remote = inputEl(repo.remote, 'origin');
    remote.addEventListener('input', function () { repo.remote = remote.value; });
    cell(row, remote);
    var del = el('button', 'danger', '删除');
    del.addEventListener('click', function () {
      config.repos.splice(index, 1);
      renderRepoRows();
      renderScheduleRows();
    });
    cell(row, del);
    return row;
  }
  function renderRepoRows() {
    var body = field('config-repos');
    body.textContent = '';
    if (!config.repos.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置仓库）');
      td.colSpan = 6;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    config.repos.forEach(function (repo, index) { body.appendChild(repoRow(repo, index)); });
  }
  function renderGithubRows() {
    var body = field('cfg-github-repos');
    body.textContent = '';
    if (!config.githubRepos.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置 GitHub 仓库）');
      td.colSpan = 4;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    config.githubRepos.forEach(function (entry, index) {
      var row = el('tr');
      var repo = inputEl(entry.repo, 'owner/repo');
      repo.addEventListener('input', function () { entry.repo = repo.value; });
      cell(row, repo);
      var chatId = inputEl(entry.chatId, 'chat id');
      chatId.addEventListener('input', function () { entry.chatId = chatId.value; });
      cell(row, chatId);
      var userId = inputEl(entry.userId, 'user id');
      userId.addEventListener('input', function () { entry.userId = userId.value; });
      cell(row, userId);
      var del = el('button', 'danger', '删除');
      del.addEventListener('click', function () {
        config.githubRepos.splice(index, 1);
        renderGithubRows();
      });
      cell(row, del);
      body.appendChild(row);
    });
  }
  function renderScheduleRows() {
    var body = field('config-schedules');
    body.textContent = '';
    if (!config.schedules.length) {
      var empty = el('tr');
      var td = el('td', 'muted', '（未配置定时任务）');
      td.colSpan = 6;
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    config.schedules.forEach(function (job, index) {
      var row = el('tr');
      var id = inputEl(job.id, 'id');
      id.addEventListener('input', function () { job.id = id.value; });
      cell(row, id);
      var cron = inputEl(job.cron, '*/30 * * * *');
      cron.addEventListener('input', function () { job.cron = cron.value; });
      cell(row, cron);
      var repoSelect = el('select');
      var none = el('option', null, '（默认）');
      none.value = '';
      repoSelect.appendChild(none);
      config.repos.forEach(function (repo) {
        var option = el('option', null, repo.alias);
        option.value = repo.alias;
        repoSelect.appendChild(option);
      });
      repoSelect.value = job.repo || '';
      repoSelect.addEventListener('change', function () { job.repo = repoSelect.value; });
      cell(row, repoSelect);
      var prompt = el('textarea');
      prompt.value = job.prompt;
      prompt.addEventListener('input', function () { job.prompt = prompt.value; });
      cell(row, prompt, 'prompt');
      var enabled = el('input');
      enabled.type = 'checkbox';
      enabled.checked = job.enabled !== false;
      enabled.addEventListener('change', function () { job.enabled = enabled.checked; });
      cell(row, enabled);
      var del = el('button', 'danger', '删除');
      del.addEventListener('click', function () {
        config.schedules.splice(index, 1);
        renderScheduleRows();
      });
      cell(row, del);
      body.appendChild(row);
    });
  }
  function renderRestart(restart, message) {
    config.restart = restart || null;
    var box = field('config-restart');
    if (!config.restart) { box.hidden = true; return; }
    box.hidden = false;
    field('config-restart-msg').textContent = message || (config.restart.supervised
      ? '配置已保存：重启 pisa 后生效。'
      : '配置已保存：当前进程不在看护模式下运行，请手动重启。');
    field('config-restart-command').textContent = config.restart.command || '';
    var button = field('restart-pisa');
    button.disabled = !config.restart.supervised;
    button.title = config.restart.supervised ? '退出 75，由看护拉起新进程' : '不在看护模式下运行';
  }
  function renderConfig(data) {
    field('config-path').textContent = data.path;
    field('config-note').textContent = '保存只改文件，重启 pisa 后生效；token/secret 只填环境变量名，页面不读取也不显示值。' +
      (data.schedulerConfigured ? '' : ' 当前没有 scheduler 身份，定时任务不会运行。');
    var active = data.activeRepo;
    field('cfg-active-repo').textContent = active
      ? active.alias + ' · ' + active.path + (active.gitRepo ? '' : '（不是 git 仓库）')
      : '（未启用）';

    field('cfg-trigger').value = data.trigger;
    field('cfg-retention').value = data.retentionDays;
    field('cfg-users').value = data.whitelist.users.join('\\n');

    config.repos = data.repos.map(function (repo) {
      return {
        alias: repo.alias,
        path: repo.path,
        remote: repo.remote || '',
        baseBranch: repo.baseBranch || '',
        enabled: repo.enabled !== false,
        gitRepo: repo.gitRepo !== false
      };
    });
    config.githubRepos = data.github.repos.map(function (entry) {
      return { repo: entry.repo, chatId: entry.chatId, userId: entry.userId };
    });
    config.schedules = data.schedules.map(function (job) {
      return { id: job.id, cron: job.cron, prompt: job.prompt, repo: job.repo || '', enabled: job.enabled !== false };
    });
    renderRepoRows();
    renderGithubRows();
    renderScheduleRows();

    field('cfg-adapter').value = data.worker.adapter;
    field('cfg-command').value = data.worker.command;
    field('cfg-concurrency').value = data.worker.concurrency;
    field('cfg-timeout').value = data.worker.timeoutSec;
    field('cfg-verify-timeout').value = data.worker.verifyTimeoutSec;
    field('cfg-env-allow').value = data.worker.envAllow.join('\\n');
    field('cfg-extra-args').textContent = 'extraArgs 只读：' +
      (data.worker.extraArgs.length ? data.worker.extraArgs.join(' ') : '（空）') + '；改它请直接编辑配置文件。';

    field('cfg-push').checked = data.delivery.push;
    field('cfg-pr').checked = data.delivery.pr;
    field('cfg-commit-name').value = data.delivery.commitName;
    field('cfg-commit-email').value = data.delivery.commitEmail;
    field('cfg-delivery-timeout').value = String(data.delivery.timeoutSec);

    field('cfg-cli').checked = data.channels.cli;
    field('cfg-telegram-enabled').checked = data.channels.telegram.enabled;
    field('cfg-telegram-token-env').value = data.channels.telegram.tokenEnv;
    field('cfg-telegram-proxy').value = data.channels.telegram.proxy;

    field('cfg-web-enabled').checked = data.web.enabled;
    field('cfg-web-port').value = data.web.port;
    field('cfg-web-token-env').value = data.web.tokenEnv;
    field('cfg-web-user-id').value = data.web.userId;
    field('cfg-web-chat-id').value = data.web.chatId;

    field('cfg-webhook-enabled').checked = data.webhook.enabled;
    field('cfg-webhook-port').value = data.webhook.port;
    field('cfg-webhook-token-env').value = data.webhook.tokenEnv;
    field('cfg-webhook-chat-id').value = data.webhook.chatId;
    field('cfg-webhook-user-id').value = data.webhook.userId;

    field('cfg-github-enabled').checked = data.github.enabled;
    field('cfg-github-review').checked = data.github.review.enabled;
    field('cfg-github-interval').value = data.github.intervalSec;
    field('cfg-github-token-env').value = data.github.tokenEnv;

    field('cfg-scheduler-chat-id').value = data.scheduler.chatId;
    field('cfg-scheduler-user-id').value = data.scheduler.userId;

    field('cfg-keywords-enabled').checked = data.proactive.keywords.enabled;
    field('cfg-keywords-words').value = data.proactive.keywords.words.join('\\n');
    field('cfg-keywords-cooldown').value = data.proactive.keywords.cooldownSec;
    field('cfg-keywords-chat-id').value = data.proactive.keywords.chatId;
    field('cfg-keywords-user-id').value = data.proactive.keywords.userId;
    field('cfg-keywords-prompt').value = data.proactive.keywords.prompt;

    field('cfg-probe-enabled').checked = data.proactive.probe.enabled;
    field('cfg-probe-command').value = data.proactive.probe.command;
    field('cfg-probe-interval').value = data.proactive.probe.intervalSec;
    field('cfg-probe-cooldown').value = data.proactive.probe.cooldownSec;
    field('cfg-probe-chat-id').value = data.proactive.probe.chatId;
    field('cfg-probe-user-id').value = data.proactive.probe.userId;
    field('cfg-probe-repo').value = data.proactive.probe.repo;
    field('cfg-probe-prompt').value = data.proactive.probe.prompt;

    renderRestart(data.restart, '');
  }
  function collectPatch() {
    return {
      trigger: fieldValue('cfg-trigger').trim(),
      whitelist: {
        users: fieldLines('cfg-users'),
        repos: config.repos.filter(function (repo) { return repo.enabled !== false; }).map(function (repo) {
          return repo.alias.trim();
        })
      },
      repos: config.repos.map(function (repo) {
        return { alias: repo.alias.trim(), path: repo.path.trim(), remote: repo.remote.trim(), baseBranch: repo.baseBranch.trim() };
      }),
      worker: {
        adapter: fieldValue('cfg-adapter').trim(),
        command: fieldValue('cfg-command').trim(),
        concurrency: intField('cfg-concurrency', '并发'),
        timeoutSec: intField('cfg-timeout', '任务超时'),
        verifyTimeoutSec: intField('cfg-verify-timeout', '验证超时'),
        envAllow: fieldLines('cfg-env-allow')
      },
      delivery: {
        push: field('cfg-push').checked,
        pr: field('cfg-pr').checked,
        commitName: fieldValue('cfg-commit-name').trim(),
        commitEmail: fieldValue('cfg-commit-email').trim(),
        timeoutSec: intField('cfg-delivery-timeout', '交付超时')
      },
      channels: {
        cli: field('cfg-cli').checked,
        telegram: {
          enabled: field('cfg-telegram-enabled').checked,
          tokenEnv: fieldValue('cfg-telegram-token-env').trim(),
          proxy: fieldValue('cfg-telegram-proxy').trim()
        }
      },
      web: {
        enabled: field('cfg-web-enabled').checked,
        port: intField('cfg-web-port', 'Web 端口'),
        tokenEnv: fieldValue('cfg-web-token-env').trim(),
        userId: fieldValue('cfg-web-user-id').trim(),
        chatId: fieldValue('cfg-web-chat-id').trim()
      },
      webhook: {
        enabled: field('cfg-webhook-enabled').checked,
        port: intField('cfg-webhook-port', 'Webhook 端口'),
        tokenEnv: fieldValue('cfg-webhook-token-env').trim(),
        chatId: fieldValue('cfg-webhook-chat-id').trim(),
        userId: fieldValue('cfg-webhook-user-id').trim()
      },
      github: {
        enabled: field('cfg-github-enabled').checked,
        intervalSec: intField('cfg-github-interval', 'GitHub 轮询间隔'),
        tokenEnv: fieldValue('cfg-github-token-env').trim(),
        review: { enabled: field('cfg-github-review').checked },
        repos: config.githubRepos.map(function (entry) {
          return { repo: entry.repo.trim(), chatId: entry.chatId.trim(), userId: entry.userId.trim() };
        })
      },
      scheduler: {
        chatId: fieldValue('cfg-scheduler-chat-id').trim(),
        userId: fieldValue('cfg-scheduler-user-id').trim()
      },
      schedules: config.schedules.map(function (job) {
        return { id: job.id.trim(), cron: job.cron.trim(), prompt: job.prompt.trim(), repo: job.repo, enabled: job.enabled !== false };
      }),
      proactive: {
        keywords: {
          enabled: field('cfg-keywords-enabled').checked,
          words: fieldLines('cfg-keywords-words'),
          cooldownSec: intField('cfg-keywords-cooldown', '关键词冷却'),
          chatId: fieldValue('cfg-keywords-chat-id').trim(),
          userId: fieldValue('cfg-keywords-user-id').trim(),
          prompt: fieldValue('cfg-keywords-prompt').trim()
        },
        probe: {
          enabled: field('cfg-probe-enabled').checked,
          command: fieldValue('cfg-probe-command').trim(),
          intervalSec: intField('cfg-probe-interval', '探针间隔'),
          cooldownSec: intField('cfg-probe-cooldown', '探针冷却'),
          chatId: fieldValue('cfg-probe-chat-id').trim(),
          userId: fieldValue('cfg-probe-user-id').trim(),
          repo: fieldValue('cfg-probe-repo').trim(),
          prompt: fieldValue('cfg-probe-prompt').trim()
        }
      },
      retentionDays: intField('cfg-retention', '保留天数')
    };
  }
  async function saveConfig() {
    var patch;
    try {
      patch = collectPatch();
    } catch (err) {
      showConfigErrors([err.message]);
      return;
    }
    if (!confirm('保存配置到 ' + field('config-path').textContent + '？\\n\\n保存会先备份上一版，重启 pisa 后才生效。')) return;
    state.busy = true;
    toast('保存中…');
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify({ confirm: true, patch: patch }) });
      showConfigErrors([]);
      toast(res.message || '已保存，重启后生效');
      await loadConfigForm();
      renderRestart(res.restart, res.message);
      await loadAudit();
    } catch (err) {
      showConfigErrors((err.data && err.data.errors) || [err.message]);
      toast(err.message, true);
    } finally {
      state.busy = false;
    }
  }
  async function restartPisa() {
    if (!confirm('重启 pisa？执行中的任务会被中断（排队的保留），看护会拉起新进程。')) return;
    state.busy = true;
    toast('正在重启…');
    try {
      var res = await api('/api/restart', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      toast(res.message || '正在重启');
      setTimeout(function () { loadBoard(); loadAudit(); }, 3000);
    } catch (err) {
      toast(err.message, true);
    } finally {
      state.busy = false;
    }
  }
  async function loadConfigForm() {
    try {
      renderConfig(await api('/api/config'));
      showConfigErrors([]);
    } catch (err) {
      showConfigErrors(['读取配置失败：' + err.message]);
    }
  }
  field('add-repo').addEventListener('click', function () {
    config.repos.push({ alias: '', path: '', remote: '', baseBranch: '', enabled: true, gitRepo: true });
    renderRepoRows();
    renderScheduleRows();
  });
  field('add-schedule').addEventListener('click', function () {
    config.schedules.push({ id: '', cron: '', prompt: '', repo: '', enabled: true });
    renderScheduleRows();
  });
  field('cfg-add-github-repo').addEventListener('click', function () {
    config.githubRepos.push({ repo: '', chatId: '', userId: '' });
    renderGithubRows();
  });
  field('load-config').addEventListener('click', loadConfigForm);
  field('save-config').addEventListener('click', saveConfig);
  field('restart-pisa').addEventListener('click', restartPisa);
  loadConfigForm();
`;
