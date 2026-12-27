export const releasePanel = String.raw`
<section id="releases" data-view-panel aria-labelledby="page-title" hidden>
  <div class="panel">
    <div class="panel-heading">
      <div><h2>huahuo-server</h2><p class="rel-muted" id="rel-check"></p></div>
      <div class="rel-actions"><span class="tag good" id="rel-owner" hidden>GitHub Owner</span>
        <button type="button" class="button" id="rel-connect" hidden>验证 Owner 身份</button>
        <button type="button" class="button" id="rel-refresh">刷新</button></div>
    </div>
    <div class="rel-summary" id="rel-summary"></div>
  </div>
  <p id="rel-notice" role="status"></p>
  <div id="rel-candidates"></div>
  <section class="panel"><div class="panel-heading"><h2>申请与合并记录</h2><span class="rel-muted">团队可见</span></div>
    <div id="rel-events"></div>
  </section>
  <dialog id="rel-dialog" aria-labelledby="rel-dialog-title">
    <h2 id="rel-dialog-title"></h2><p id="rel-dialog-content"></p>
    <label id="rel-note">申请说明（可选）<textarea maxlength="240" rows="3" placeholder="补充验收结果或需要关注的变更"></textarea></label>
    <p id="rel-dialog-error" role="alert"></p>
    <div class="rel-actions"><button type="button" class="button" id="rel-cancel">取消</button>
      <button type="button" class="button primary" id="rel-confirm">确认</button></div>
  </dialog>
</section>`;

export const releaseStyles = String.raw`
  .app-tabs { flex-wrap:wrap; row-gap:0; }
  #releases { display:grid; gap:16px; min-width:0; }
  #releases .panel-heading, .rel-actions, .rel-line, .rel-entry { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; }
  #releases .panel-heading, .rel-entry { justify-content:space-between; }
  #releases .rel-muted { color:var(--muted); font-size:13px; }
  #releases a { color:var(--accent-deep); text-underline-offset:3px; }
  #releases code { font:13px var(--mono); }
  .rel-summary, .rel-entry, .rel-item { padding:16px 20px; border-top:1px solid var(--line); }
  .rel-summary { display:flex; align-items:center; gap:14px; flex-wrap:wrap; background:var(--recessed); }
  .rel-summary strong { font:600 14px var(--mono); }
  #rel-candidates { display:grid; gap:14px; min-width:0; }
  .rel-item { display:grid; gap:12px; overflow-wrap:anywhere; border:1px solid var(--border); }
  .rel-item .rel-line:last-child { justify-content:space-between; border-top:1px solid var(--line); padding-top:12px; }
  .rel-entry { align-items:baseline; overflow-wrap:anywhere; }
  .rel-entry p { width:100%; color:var(--secondary); white-space:pre-wrap; }
  #rel-notice, #rel-dialog-error { color:var(--accent-deep); }
  #rel-notice:empty, #rel-dialog-error:empty, .rel-summary:empty, #rel-candidates:empty { display:none; }
  #rel-dialog { width:min(460px,94vw); padding:24px; border:1px solid var(--border); border-radius:var(--radius); }
  #rel-dialog-content { white-space:pre-line; line-height:1.8; margin-block:12px; overflow-wrap:anywhere; }
  #rel-dialog textarea { display:block; width:100%; margin-block:8px; resize:vertical; }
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
    const note = el('note').querySelector('textarea');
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
    function prompt(item, merge) {
      const { number, head, main, test } = item;
      const target = { number,head,main,test };
      el('dialog-title').textContent = merge ? '确认合并到 main' : '提交合并申请';
      el('dialog-content').textContent = (number ? '#' + number + '  ' : '') + item.title +
        '\n' + (item.control ? '流程变更 ' : '测试版本 ') + short(item.control ? head : test) +
        ' → main ' + short(main) + '\n' + (merge ? '只合并这次核对的提交。合并后将运行主线 CI，不部署正式环境。' :
          number ? '申请会出现在团队记录中，由 Owner 核对并手动合并。' : '先登记当前版本，等待验收通过并生成对应 PR。');
      el('note').hidden = merge;
      note.value = '';
      el('dialog-error').textContent = '';
      el('confirm').disabled = merge;
      el('cancel').disabled = false;
      el('confirm').textContent = merge ? '核对中…' : '提交申请';
      const task = { target, merge };
      action = task;
      dialog.showModal();
      if (!merge) { note.focus(); return; }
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
    dialog.onclose = () => { action = undefined; note.value = ''; };
    el('cancel').onclick = () => dialog.close();
    el('confirm').onclick = async () => {
      const task = action;
      if (!task || task.sending || (task.merge && !task.confirmation)) return;
      task.sending = true;
      el('cancel').disabled = el('confirm').disabled = true;
      el('confirm').textContent = '处理中…';
      try {
        const result = await call(task.merge ? '/merge' : '/request', { ...task.target,
          ...(task.merge ? { confirmation:task.confirmation } : { note:note.value.trim() }) });
        if (action !== task) return;
        dialog.close();
        await show(task.merge ? '已合并至 main · ' + short(result.sha) + '。未部署正式环境。' : '已提交，等待 Owner 核对。');
      } catch(error) {
        if (action !== task) return;
        el('dialog-error').textContent = error.message + ' 请关闭后刷新核对。';
        el('cancel').disabled = false;
        el('confirm').textContent = '未确认完成';
        task.sending = false;
      }
    };
    function candidate(item, board) {
      const num = item.number;
      const tag = text('span', item.control ? '发布流程' : '测试版本','tag');
      const card = text('article','','panel rel-item');
      const meta = row('rel-line',tag);
      if (num) meta.append(link('pull/'+num,'PR #'+num));
      meta.append(text('code',short(item.head)));
      if (num) meta.append(link('pull/'+num+'/files',item.files+' 个文件'));
      if (item.ci) {
        meta.append(text('span',({passed:'CI 已通过',pending:'CI 检查中',failed:'CI 未通过'})[item.ci.status],
          'tag ' + ({passed:'good',pending:'warning',failed:'danger'})[item.ci.status]));
        if (item.ci.run) meta.append(link('actions/runs/'+item.ci.run,'查看 CI'));
      }
      card.append(meta,text('h2',item.title));
      if (item.release) card.append(row('rel-line',text('span','已验收 · '+item.release.roles.join('、')),
        link('actions/runs/'+item.release.run,'测试部署记录')));
      else if (item.control) card.append(text('p','仅更新提案流程，不发布业务服务。自动提案由仓库开关控制。','rel-muted'));
      else if (num) card.append(text('p','尚未核实测试部署和公网验收。','rel-muted'));
      const requested = board.events.some(e => e.kind === 'requested' && e.mine && e.test===item.test && e.base===item.main &&
        (e.head===item.head || (!item.control && !e.pr)));
      const submit = button(requested ? '已申请' : '提交申请', () => prompt(item,false), !board.owner || !num);
      submit.disabled = requested;
      const actions = row('rel-actions',submit);
      if (board.owner && num) {
        const merge = button('合并到 main',() => prompt(item,true),true);
        merge.disabled = !item.ready;
        actions.append(merge);
      }
      const label = !num ? '等待对应 PR' : !item.ready ? '合并条件尚未满足' : '等待 Owner 手动合并';
      card.append(row('rel-line',text('span',label,'rel-muted'),actions));
      return card;
    }
    function render(data) {
      el('owner').hidden = !data.owner;
      el('connect').hidden = !data.configured;
      el('connect').textContent = data.owner ? '断开 GitHub' : '验证 Owner 身份';
      el('check').textContent = data.checkedAt ? 'GitHub · 核对于 '+clock(data.checkedAt) : 'GitHub';
      const events = el('events');
      events.replaceChildren();
      const labels = { requested:'提交申请',confirmed:'确认合并',merged:'合并成功',rejected:'GitHub 拒绝合并',unknown:'合并结果待核对' };
      for (const e of data.events) {
        const line = row('rel-entry',row('rel-line',text('b',e.name),text('span',labels[e.kind]),
          e.pr ? link('pull/'+e.pr,'#'+e.pr) : text('code',short(e.test))),text('time',clock(e.at),'rel-muted'));
        if (e.note) line.append(e.kind === 'merged' ? link('commit/'+e.note,short(e.note)) : text('p',e.note));
        events.append(line);
      }
      if (!data.events.length) events.append(text('p','暂无申请记录。','rel-entry rel-muted'));
      const main = el('summary'), list = el('candidates');
      main.replaceChildren(); list.replaceChildren();
      if (data.problem) { el('notice').textContent = data.problem; return; }
      main.append(text('strong','test'),link('commit/'+data.test,short(data.test)),text('span','→'),
        text('strong','main'),link('commit/'+data.main,short(data.main)),
        text('span',data.ahead ? data.ahead + ' 个提交待同步' : '业务已同步',data.ahead ? 'tag warning' : 'tag good'),
        link('compare/'+data.main+'...'+data.test,'查看差异'));
      for (const id of data.blocked) list.append(row('panel rel-item',link('pull/'+id,'PR #'+id+' 的版本或校验记录已变化，请人工复核。')));
      for (const item of data.proposals) list.append(candidate(item,data));
      if (data.ahead && !data.proposals.some(p=>!p.control)) list.append(candidate({
        number:0, head:data.test, test:data.test, main:data.main, title:'申请将当前 test 同步至 main' },data));
      if (!list.childElementCount) list.append(text('p','没有待合并的版本。','rel-muted'));
      if (!data.configured) el('notice').textContent = '可以提交申请。GitHub 用户授权尚未配置，暂不可合并。';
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
      clear();
      const version = generation;
      el('notice').textContent = '正在核对分支和 CI…';
      el('refresh').disabled = true;
      try {
        const data = await call('');
        if (version !== generation || !state.authenticated) return;
        snapshot = data;
        el('notice').textContent = message || '';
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
