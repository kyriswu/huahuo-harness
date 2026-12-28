export const devPanel = String.raw`
<section class="panel" id="dev" data-view-panel aria-labelledby="page-title" hidden>
  <div class="dev-layout">
    <div>
      <h2>我的任务</h2>
      <div id="dev-list"></div>
      <details id="dev-new">
        <summary>新建研发任务</summary>
        <form id="dev-form">
          <label>标题<input name="title" required maxlength="160"></label>
          <label>问题描述<textarea name="summary" required maxlength="2400"></textarea></label>
          <label>关联项目<select name="repositories" multiple required size="5"></select></label>
          <label>Server 版本任务<select name="binding"><option value="">只读参考</option></select></label>
          <label>验收条件（每行一条）<textarea name="acceptance" required maxlength="1920"></textarea></label>
          <button type="submit">创建任务</button>
        </form>
      </details>
    </div>
    <article>
      <p id="dev-notice" role="status"></p>
      <div id="dev-detail"></div>
    </article>
  </div>
</section>`;

export const devStyles = String.raw`
  .dev-layout { display:grid; grid-template-columns:minmax(200px, 1fr) minmax(0, 2fr); gap:24px; }
  #dev-list a, #dev-form label { display:block; margin:12px 0; overflow-wrap:anywhere; }
  #dev-form input, #dev-form textarea, #dev-form select { display:block; width:100%; margin-top:6px; }
  #dev-detail pre { white-space:pre-wrap; overflow-wrap:anywhere; font:inherit; line-height:1.65; }
  #dev-detail button { margin-right:12px; }
  #dev-new summary { cursor:pointer; padding:12px 0; }
  @media (max-width:720px) { .dev-layout { grid-template-columns:1fr; } }
`;

export const devScript = String.raw`
  const devLabels = { created:'已创建', 'awaiting-approval':'待审批', running:'模拟执行中',
    completed:'模拟完成', failed:'失败', cancelled:'已取消' };
  const devForm = byId('dev-form');
  let devVersion = 0;
  function devText(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }
  async function showDevTask(id) {
    const version = ++devVersion;
    const detail = byId('dev-detail');
    const notice = byId('dev-notice');
    detail.replaceChildren();
    notice.textContent = '正在读取任务…';
    try {
      const { tasks, projects, versions=[] } = await api('/dev/tasks');
      if (version !== devVersion || !state.authenticated) return;
      byId('dev-list').replaceChildren(...tasks.map(item => {
        const link = devText('a', item.title + ' · ' + devLabels[item.status]);
        link.href = '#dev/' + item.id;
        if (id === item.id) link.setAttribute('aria-current', 'page');
        return link;
      }));
      const select = devForm.elements.repositories;
      if (!select.options.length) {
        for (const project of projects) select.add(new Option(project.id, project.alias));
      }
      const bindings=devForm.elements.binding;
      bindings.replaceChildren(new Option('只读参考',''));
      for(const v of versions)for(const t of v.tasks)bindings.add(new Option(v.title+' / '+t.key,JSON.stringify({id:v.id,task:t.key})));
      notice.textContent = '';
      if (!id) {
        notice.textContent = tasks.length ? '选择一项研发任务查看详情。' : '暂无任务，可以从排障助手创建。';
        return;
      }
      const { task } = await api('/dev/tasks/' + id);
      if (version !== devVersion || !state.authenticated) return;
      const ctx = task.context;
      detail.append(devText('h2', ctx.title), devText('p', devLabels[task.status]), devText('pre', ctx.summary));
      function section(title, lines) {
        detail.append(devText('h3', title), devText('pre', lines.join('\n')));
      }
      section('参考版本', ctx.projects.map(p => p.id + ' · ' + p.revision));
      if(ctx.version)section('版本任务',[ctx.version.task+' → '+ctx.version.branch,ctx.version.acceptance,...ctx.version.needs]);
      section('验收条件', ctx.acceptance);
      if (task.plan) section('执行计划', task.plan);
      if (task.report) section('报告', [task.report]);
      section('任务记录', task.events.map(e => new Date(e.at).toLocaleString() + ' · ' + devLabels[e.status]));
      function action(label, path) {
        const button = devText('button', label);
        button.onclick = async () => {
          for (const control of detail.querySelectorAll('button')) control.disabled = true;
          try {
            await api('/dev/tasks/' + id + '/' + path, { body: {} });
            if (version === devVersion) await showDevTask(id);
          } catch (error) {
            if (version === devVersion) {
              await showDevTask(id);
              notice.textContent = errorMessage(error);
            }
          }
        };
        detail.append(button);
      }
      if (task.status === 'awaiting-approval') action('批准模拟执行', 'approve');
      if (['created', 'awaiting-approval', 'running'].includes(task.status)) action('取消任务', 'cancel');
    } catch (error) {
      if (version === devVersion) notice.textContent = errorMessage(error);
    }
  }
  devForm.onsubmit = async event => {
    event.preventDefault();
    const data = new FormData(devForm);
    const button = devForm.querySelector('button');
    button.disabled = true;
    try {
      const { task } = await api('/dev/tasks', { body: {
        ...(data.get('binding') && {binding:JSON.parse(data.get('binding'))}),
        title: data.get('title'), summary: data.get('summary'), repositories: data.getAll('repositories'),
        acceptance: data.get('acceptance').split(/\r?\n/).map(s => s.trim()).filter(Boolean),
      } });
      devForm.reset();
      byId('dev-new').open = false;
      location.hash = 'dev/' + task.id;
    } catch (error) {
      byId('dev-notice').textContent = errorMessage(error);
    } finally { button.disabled = false; }
  };
`;
