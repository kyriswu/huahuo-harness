export const releasePanel = String.raw`
<section id="releases" data-view-panel aria-labelledby="page-title" hidden>
  <div class="rel-workspace">
  <div class="panel">
    <div class="panel-heading">
      <p class="rel-muted" id="rel-check"></p>
      <div class="rel-actions"><span class="tag good" id="rel-owner" hidden>GitHub Owner</span>
        <button type="button" class="button" id="rel-connect" hidden>验证 Owner 身份</button>
        <button type="button" class="button" id="rel-refresh">刷新</button></div>
    </div>
  </div>
  <p id="rel-notice" role="status"></p>
  <div id="rel-candidates"></div>
  <section id="rel-history" class="panel"><div class="panel-heading"><h2>团队操作</h2><span class="rel-muted">团队可见</span></div>
    <div id="rel-events"></div>
  </section>
  </div>
  <dialog id="rel-dialog" aria-labelledby="rel-dialog-title">
    <h2 id="rel-dialog-title"></h2><p id="rel-dialog-content"></p>
    <dl id="rel-preview" aria-live="polite" hidden>
      <dt>上次上线</dt><dd id="rel-last"></dd>
      <dt>累计变更</dt><dd id="rel-changes"></dd>
      <dt>发布清单</dt><dd id="rel-plan"></dd>
    </dl>
    <p id="rel-dialog-error" role="alert"></p>
    <div class="rel-actions"><button type="button" class="button" id="rel-cancel">取消</button>
      <button type="button" class="button primary" id="rel-confirm">确认</button></div>
  </dialog>
</section>`;

export const releaseStyles = String.raw`
  #releases { min-width:0 }
  #releases[hidden],#releases [hidden] {display:none!important}
  .rel-workspace {display:grid;gap:14px;min-width:0}
  #releases .panel-heading, .rel-actions, .rel-line, .rel-entry { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; }
  #releases .panel-heading, .rel-entry { justify-content:space-between; }
  #releases .rel-muted { color:var(--muted); font-size:13px; }
  #releases a { color:var(--accent-deep); text-underline-offset:3px; }
  #releases code { font:13px var(--mono); }
  .rel-entry, .rel-item { padding:16px 20px; border-top:1px solid var(--line); }
  .rel-project {display:grid;gap:12px;min-width:0;padding:6px 0}
  .rel-project h2 {margin:0;font-size:20px}
  .rel-project .rel-entry {background:var(--recessed);border-radius:var(--radius)}
  .rel-project strong {font:600 14px var(--mono)}
  #rel-candidates { display:grid; gap:14px; min-width:0; }
  .rel-item { display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; border:1px solid var(--border); }
  .rel-details { display:grid; gap:8px; min-width:0; overflow-wrap:anywhere; }
  .rel-details h2 { font-size:17px; margin:0; }
  .rel-details .rel-line + .rel-line { color:var(--secondary); font-size:14px; }
  .rel-entry { align-items:baseline; overflow-wrap:anywhere; }
  .rel-entry p { width:100%; color:var(--secondary); white-space:pre-wrap; }
  #rel-notice, #rel-dialog-error { color:var(--accent-deep); }
  #rel-notice:empty, #rel-dialog-error:empty, #rel-candidates:empty { display:none; }
  #rel-dialog { width:min(460px,94vw); padding:24px; border:1px solid var(--border); border-radius:var(--radius); }
  #rel-dialog-content { white-space:pre-line; line-height:1.8; margin-block:12px; overflow-wrap:anywhere; }
  #rel-preview { padding-block:12px; border-block:1px solid var(--line); gap:8px 14px; }
  #rel-preview dd { min-width:0; overflow-wrap:anywhere; }
  #rel-preview .warning { color:var(--accent-deep); font-weight:600; }
  #rel-dialog .rel-actions { justify-content:flex-end; margin-top:18px; }
  #rel-dialog::backdrop { background:#211e1b66; }
  @media(max-width:580px) {
    #releases .panel-heading,.rel-entry,.rel-item { padding:14px; }
    #releases .rel-actions { gap:8px; }
  }
`;

export const releaseScript = String.raw`
  const releaseView = (() => {
    const names = {server:'Server', agent:'Agent'};
    const github = project => 'https://github.com/kyriswu/huahuo-' + project + '/';
    let timer;
    const el = id => byId('rel-' + id);
    const dialog = el('dialog');
    let generation = 0;
    let snapshot, action;
    const call = (path, body) => api('/releases' + path, {body, timeout:60000});
    function text(tag, value, css) {
      const node = document.createElement(tag);
      node.textContent = value;
      if (css) node.className = css;
      return node;
    }
    function link(path,label,project) {
      const a = text('a',label);
      a.href = github(project) + path;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return a;
    }
    function button(label, handle, primary) {
      const b = text('button', label, primary ? 'button primary' : 'button');
      b.type = 'button';
      b.onclick = handle;
      return b;
    }
    function row(css, ...nodes) {
      const div = text('div', '', css);
      div.append(...nodes);
      return div;
    }
    const short = hash => hash.slice(0,8);
    const clock = at => new Date(at).toLocaleString('zh-CN',{hour12:false});
    function prompt(item, publish) {
      const { project, number, head, main } = item;
      const target = { project, number, head, main, publish };
      el('dialog-title').textContent = names[project] + (publish ? ' · 合并并发布' : ' · 仅合并');
      el('dialog-content').textContent = '#' + number + '  ' + item.title +
        '\n' + item.author + ' · ' + item.ref + ' ' + short(head) + ' → main ' + short(main) +
        (publish ? '\n合并后运行 main CI，通过后以你的身份批准这次正式部署。' : '\n合并后运行 main CI 并生成摘要。');
      el('dialog-error').textContent = '';
      el('preview').hidden = true;
      el('confirm').disabled = true;
      el('cancel').disabled = false;
      el('confirm').textContent = '核对中…';
      const task = { target };
      action = task;
      dialog.showModal();
      call('/prepare', target).then(({ confirmation, preview }) => {
        if (action !== task) return;
        if (publish) {
          el('last').replaceChildren(preview.run
            ? link('actions/runs/' + preview.run, preview.last, project)
            : preview.last);
          el('changes').textContent = preview.changes;
          el('plan').textContent = preview.plan;
          el('plan').classList.toggle('warning', preview.warning);
          el('preview').hidden = false;
        }
        task.confirmation = confirmation;
        el('confirm').disabled = false;
        el('confirm').textContent = publish ? '确认合并并发布' : '确认合并';
      }).catch(error => {
        if (action === task) { el('dialog-error').textContent = error.message; el('confirm').textContent = '暂不可合并'; }
      });
    }
    dialog.oncancel = e => { if (action?.sending) e.preventDefault(); };
    dialog.onclose = () => { action = undefined; };
    el('cancel').onclick = () => dialog.close();
    el('confirm').onclick = async () => {
      const task = action;
      if (!task || task.sending || !task.confirmation) return;
      task.sending = true;
      el('cancel').disabled = el('confirm').disabled = true;
      el('confirm').textContent = '处理中…';
      try {
        const result = await call('/merge', { ...task.target, confirmation:task.confirmation });
        if (action !== task) return;
        dialog.close();
        await show(names[task.target.project] + ' 已合并至 main · ' + short(result.sha) + (result.publishing ? '，等待 CI 和正式审批。' : '。'));
      } catch(error) {
        if (action !== task) return;
        el('dialog-error').textContent = error.message + ' 请关闭后刷新核对。';
        el('cancel').disabled = false;
        el('confirm').textContent = '未确认完成';
        task.sending = false;
      }
    };
    function candidate(item, data) {
      const {project, number: num} = item;
      const title = row('rel-line', link('pull/'+num,'#'+num,project), text('h2', item.title));
      const meta = row('rel-line', text('span', item.author), text('code',item.ref+' · '+short(item.head)),
        link('pull/'+num+'/files', item.files+' 个文件',project), link('actions/runs/'+item.ci.run,'CI 已通过',project));
      const card = row('panel rel-item', row('rel-details', title, meta));
      if (data.owner && !data.publishing.includes(project)) {
        const actions = row('rel-actions', button('仅合并', () => prompt(item, false)));
        if (data.allowed.includes(project)) actions.append(button('合并并发布', () => prompt(item, true), true));
        card.append(actions);
      }
      return card;
    }
    const labels = {requested:'提交申请',confirmed:'确认合并',merged:'合并成功',rejected:'GitHub 拒绝合并',
      unknown:'合并结果待核对',waiting:'等待 main CI 和发布检查',approved:'已批准正式部署',
      stopped:'自动审批已停止',reviewUnknown:'审批回执待核对',deployed:'正式发布成功',failed:'正式发布失败',
      resultUnknown:'发布结果待核对'};
    function entry(e) {
      const project=e.project || 'server';
      const result=row('rel-entry',text('b',e.name),text('span',names[project]+' · '+(labels[e.kind]||e.kind)),
        e.pr?link('pull/'+e.pr,'#'+e.pr,project):text('span',e.note||''),text('time',clock(e.at)));
      if(e.run) result.append(link('actions/runs/'+e.run,'发布记录',project));
      if(e.pr && e.note && ['stopped','reviewUnknown','resultUnknown'].includes(e.kind)) result.append(text('p',e.note));
      return result;
    }
    function render(data) {
      el('owner').hidden = !data.owner;
      el('connect').hidden = !data.configured;
      el('connect').textContent = data.owner ? '断开 GitHub' : '验证 Owner 身份';
      el('check').textContent = 'GitHub · 核对于 '+clock(Date.now());
      const list=el('candidates');
      list.replaceChildren();
      let active = data.publishing.length > 0;
      for (const project of ['server','agent']) {
        const board=data.projects[project];
        const section=text('section','','rel-project');
        const header=row('rel-line',text('h2',names[project]));
        section.append(header);
        list.append(section);
        if(board.problem){section.append(text('p',board.problem,'rel-muted'));continue;}
        header.append(text('strong','main'),link('commit/'+board.main,short(board.main),project));
        const recent = data.events.find(e => e.project === project && ['waiting','approved','stopped','reviewUnknown','deployed','failed','resultUnknown'].includes(e.kind));
        if (recent && (recent.note === board.main || data.publishing.includes(project) ||
            ['stopped','reviewUnknown','failed'].includes(recent.kind))) {
          section.append(entry(recent));
          if (recent.kind === 'approved' && Date.now() - recent.at < 105 * 60000) active = true;
        }
        const ready=board.proposals.filter(item=>item.ready);
        for (const item of ready) section.append(candidate(item,data));
        if (!ready.length) section.append(text('p','暂无可合并的主线 PR。','rel-muted'));
        if (data.owner && !data.allowed.includes(project)) {
          section.append(text('p','请重新连接 GitHub 并确认 '+names[project]+' 的部署读写权限。','rel-muted'));
        }
      }
      if (!data.configured) el('notice').textContent = 'GitHub 用户授权尚未配置，暂不可合并。';
      if (active) timer = setTimeout(() => { if (!dialog.open) void show(); }, 15000);
    }
    function clear() {
      clearTimeout(timer);
      ++generation;
      snapshot = action = undefined;
      if (dialog.open) dialog.close();
      for (const id of ['events','candidates','notice','check']) el(id).replaceChildren();
      el('connect').hidden = el('owner').hidden = true;
      el('refresh').disabled = false;
    }
    async function show(message) {
      const tab=location.hash.split('/')[1] || 'merges';
      el('history').hidden=tab!=='history';el('candidates').hidden=tab!=='merges';
      clear();
      const version = generation;
      el('notice').textContent = tab==='history' ? '正在读取操作记录…' : '正在核对分支和 CI…';
      el('refresh').disabled = true;
      try {
        const data = await call(tab==='history'?'/history':'');
        if (version !== generation || !state.authenticated) return;
        snapshot = data;
        el('notice').textContent = message || '';
        if(tab==='history'){
          const entries=[...data.versionEvents.map(e=>({name:e.actor,kind:e.action,note:e.title,at:e.at})),...data.events].sort((a,b)=>b.at-a.at);
          el('events').replaceChildren(...entries.map(entry));
          if(!entries.length)el('events').append(text('p','暂无操作记录。','rel-entry'));
          return;
        }
        render(data);
      } catch(error) {
        if (version === generation) el('notice').textContent = error.message;
      } finally { if (version === generation) el('refresh').disabled = false; }
    }
    el('refresh').onclick = () => show();
    el('connect').onclick = async () => {
      const current = generation;
      el('connect').disabled = true;
      try {
        if (snapshot?.owner) {
          await call('/disconnect',{});
          if (generation === current) await show();
        } else {
          const result = await call('/authorize',{});
          if (generation === current) location.assign(result.url);
        }
      } catch(error) { if (generation === current) el('notice').textContent = error.message; }
      finally { el('connect').disabled = false; }
    };
    return { show, clear };
  })();
`;
