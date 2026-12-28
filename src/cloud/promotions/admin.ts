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
    <div class="rel-summary" id="rel-summary"></div>
  </div>
  <p id="rel-notice" role="status"></p>
  <div id="rel-candidates"></div>
  <section id="rel-history" class="panel"><div class="panel-heading"><h2>团队操作</h2><span class="rel-muted">团队可见</span></div>
    <div id="rel-events"></div>
  </section>
  </div>
  <dialog id="rel-dialog" aria-labelledby="rel-dialog-title">
    <h2 id="rel-dialog-title"></h2><p id="rel-dialog-content"></p>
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
  .rel-summary, .rel-entry, .rel-item { padding:16px 20px; border-top:1px solid var(--line); }
  .rel-summary { display:flex; align-items:center; gap:14px; flex-wrap:wrap; background:var(--recessed); }
  .rel-summary strong { font:600 14px var(--mono); }
  #rel-candidates { display:grid; gap:14px; min-width:0; }
  .rel-item { display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; border:1px solid var(--border); }
  .rel-details { display:grid; gap:8px; min-width:0; overflow-wrap:anywhere; }
  .rel-details h2 { font-size:17px; margin:0; }
  .rel-details .rel-line + .rel-line { color:var(--secondary); font-size:14px; }
  .rel-entry { align-items:baseline; overflow-wrap:anywhere; }
  .rel-entry p { width:100%; color:var(--secondary); white-space:pre-wrap; }
  #rel-notice, #rel-dialog-error { color:var(--accent-deep); }
  #rel-notice:empty, #rel-dialog-error:empty, .rel-summary:empty, #rel-candidates:empty { display:none; }
  #rel-dialog { width:min(460px,94vw); padding:24px; border:1px solid var(--border); border-radius:var(--radius); }
  #rel-dialog-content { white-space:pre-line; line-height:1.8; margin-block:12px; overflow-wrap:anywhere; }
  #rel-dialog .rel-actions { justify-content:flex-end; margin-top:18px; }
  #rel-dialog::backdrop { background:#211e1b66; }
  @media(max-width:580px) {
    #releases .panel-heading,.rel-summary,.rel-entry,.rel-item { padding:14px; }
    .rel-summary { gap:8px; }
    #releases .rel-actions { gap:8px; }
  }
`;

export const releaseScript = String.raw`
  const releaseView = (() => {
    const github = 'https://github.com/kyriswu/huahuo-server/';
    const el = id => byId('rel-' + id);
    const dialog = el('dialog');
    let generation = 0;
    let snapshot, action;
    const call = (path, body) => api('/promotions' + path, {body, timeout:60000});
    function text(tag, value, css) {
      const node = document.createElement(tag);
      node.textContent = value;
      if (css) node.className = css;
      return node;
    }
    function link(path,label) {
      const a = text('a',label);
      a.href = github + path;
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
    function prompt(item) {
      const { number, head, main } = item;
      const target = { number,head,main };
      el('dialog-title').textContent = '确认合并到 main';
      el('dialog-content').textContent = '#' + number + '  ' + item.title +
        '\n' + item.author + ' · ' + item.ref + ' ' + short(head) + ' → main ' + short(main) +
        '\n合并后自动运行主线 CI。';
      el('dialog-error').textContent = '';
      el('confirm').disabled = true;
      el('cancel').disabled = false;
      el('confirm').textContent = '核对中…';
      const task = { target };
      action = task;
      dialog.showModal();
      call('/prepare', target).then(({ confirmation }) => {
        if (action !== task) return;
        task.confirmation = confirmation;
        el('confirm').disabled = false;
        el('confirm').textContent = '确认合并 #' + number;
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
        await show('已合并至 main · ' + short(result.sha) + '。');
      } catch(error) {
        if (action !== task) return;
        el('dialog-error').textContent = error.message + ' 请关闭后刷新核对。';
        el('cancel').disabled = false;
        el('confirm').textContent = '未确认完成';
        task.sending = false;
      }
    };
    function candidate(item, owner) {
      const num = item.number;
      const title = row('rel-line', link('pull/'+num,'#'+num), text('h2', item.title));
      const meta = row('rel-line', text('span', item.author), text('code',item.ref+' · '+short(item.head)),
        link('pull/'+num+'/files', item.files+' 个文件'), link('actions/runs/'+item.ci.run,'CI 已通过'));
      const card = row('panel rel-item', row('rel-details', title, meta));
      if (owner) card.append(button('合并到 main', () => prompt(item), true));
      return card;
    }
    function render(data) {
      el('owner').hidden = !data.owner;
      el('connect').hidden = !data.configured;
      el('connect').textContent = data.owner ? '断开 GitHub' : '验证 Owner 身份';
      el('check').textContent = data.checkedAt ? 'GitHub · 核对于 '+clock(data.checkedAt) : 'GitHub';
      const main=el('summary'),list=el('candidates');
      main.replaceChildren();list.replaceChildren();
      if(data.problem){el('notice').textContent=data.problem;return;}
      main.append(text('strong','main'),link('commit/'+data.main,short(data.main)));
      for (const item of data.proposals) if (item.ready) list.append(candidate(item, data.owner));
      if (!list.childElementCount) list.append(text('p','暂无可合并的主线 PR。','rel-muted'));
      if (!data.configured) el('notice').textContent = 'GitHub 用户授权尚未配置，暂不可合并。';
    }
    function clear() {
      ++generation;
      snapshot = action = undefined;
      if (dialog.open) dialog.close();
      for (const id of ['events','summary','candidates','notice','check']) el(id).replaceChildren();
      el('connect').hidden = el('owner').hidden = true;
      el('refresh').disabled = false;
    }
    async function show(message) {
      const tab=location.hash.split('/')[1] || 'merges';
      el('history').hidden=tab!=='history';el('candidates').hidden=tab!=='merges';
      el('summary').hidden=tab!=='merges';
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
          const labels={requested:'提交申请',confirmed:'确认合并',merged:'合并成功',rejected:'GitHub 拒绝合并',unknown:'合并结果待核对'};
          el('events').replaceChildren(...entries.map(e=>row('rel-entry',text('b',e.name),text('span',labels[e.kind]||e.kind),
            e.pr?link('pull/'+e.pr,'#'+e.pr):text('span',e.note||''),text('time',clock(e.at)))));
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
