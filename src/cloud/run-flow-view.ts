// The admin is served as one HTML document. The diagram uses native buttons and
// a scrollable canvas so its data comes from the same authenticated run details.
export const flowDialogHtml = `
<dialog id="flow-dialog" aria-labelledby="flow-title">
  <header class="dialog-heading"><div><div class="flow-kicker">执行流程图</div><h2 id="flow-title">用例步骤</h2></div>
    <button type="button" class="button" id="flow-close" autofocus>关闭</button></header>
  <nav id="flow-cases" aria-label="批次中的用例" hidden></nav>
  <div class="flow-statusbar"><p id="flow-summary" role="status"></p>
    <div class="flow-controls"><button type="button" id="flow-locate">定位当前步骤</button>
      <div class="flow-zoom"><button type="button" id="flow-zoom-out" aria-label="缩小流程图">−</button>
      <output id="flow-scale" aria-label="流程图缩放比例">100%</output><button type="button" id="flow-zoom-in" aria-label="放大流程图">+</button></div>
    </div></div>
  <p id="flow-error" role="alert" hidden></p>
  <div class="flow-layout"><div id="flow-viewport" aria-label="流程图画布" tabindex="0"><ol id="flow-track" aria-label="用例步骤"></ol></div>
    <section id="flow-inspector" aria-label="步骤详情"></section></div>
</dialog>`;

export const flowStyles = `
#flow-dialog { width:min(1180px,calc(100% - 24px)); max-height:90dvh; }
#flow-dialog[open] { display:flex; flex-direction:column; overflow:hidden; }
#flow-dialog .dialog-heading { align-items:center; padding:16px 20px; flex:none; }
#flow-title { margin:0; overflow-wrap:anywhere; font-size:20px; }
.flow-kicker,.flow-meta { font-size:12px; color:var(--muted); }
#flow-cases { display:flex; align-items:center; gap:8px; overflow:auto; padding:8px 20px; flex:none; border-bottom:1px solid var(--line); }
#flow-cases[hidden] { display:none; }
#flow-cases button { white-space:nowrap; }
#flow-cases [aria-pressed=true] { background:var(--accent-wash); border-color:var(--accent); }
.flow-statusbar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; padding:9px 18px; gap:8px 12px; border-bottom:1px solid var(--border); }
#flow-summary { margin:0; font-size:13px; flex:1 1 240px; overflow-wrap:anywhere; max-height:5em; overflow:auto; }
.flow-controls,.flow-zoom { display:flex; gap:6px; align-items:center; }
.flow-controls button,#flow-cases button { color:var(--ink); background:var(--surface); cursor:pointer; border:1px solid var(--border); border-radius:6px; font:inherit; font-size:12px; min-height:30px; padding:3px 9px; }
.flow-controls button:disabled { opacity:.45; cursor:default; }
.flow-zoom { border-inline-start:1px solid var(--border); padding-inline-start:8px; }
.flow-zoom button { font-size:16px; min-width:30px; }
#flow-scale { min-width:38px; text-align:center; font-size:12px; font-variant-numeric:tabular-nums; }
#flow-error { margin:5px 18px; color:var(--danger); }
.flow-layout { display:grid; grid-template-rows:minmax(176px,1.3fr) minmax(130px,1fr); height:min(64dvh,640px); min-height:0; }
#flow-viewport { overflow:auto; background:var(--recessed); overscroll-behavior:contain; }
#flow-track,.flow-lane ol { list-style:none; margin:0; display:flex; align-items:center; gap:28px; }
#flow-track { padding:24px 26px; justify-content:safe center; width:max-content; min-width:100%; min-height:100%; box-sizing:border-box; }
.flow-row { position:relative; flex:none; display:flex; align-items:center; min-height:68px; }
#flow-track > li:not(:last-child)::after { content:""; position:absolute; top:50%; left:100%; width:28px; border-top:2px solid #b8b1a6; }
.flow-step { position:relative; display:flex; align-items:center; gap:9px; text-align:start; width:172px; min-height:56px; padding:8px 10px;
  border:1px solid var(--border); border-radius:9px; background:var(--surface); color:var(--ink); font:inherit; cursor:pointer; }
.flow-step:hover { border-color:var(--muted); }
.flow-step[aria-pressed=true] { outline:2px solid var(--accent); outline-offset:2px; }
.flow-number { display:grid; place-items:center; background:var(--recessed); color:var(--secondary); width:25px; height:25px; flex:none; border-radius:50%; font:600 11px var(--mono); }
.flow-step strong { font-size:13px; font-weight:600; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; }
.flow-step small { display:block; color:var(--muted); font-size:11px; }
.flow-step[data-state=done] .flow-number { background:#e5f2ea; color:#225736; }
.flow-step[aria-current=step] { background:#eaf1f9; border-color:var(--running); }
.flow-step[data-state=waiting],.flow-step[data-state=problem] { background:#fbefdc; border-color:#b17a36; }
.flow-step[data-state=skipped] { border-style:dashed; color:var(--muted); }
.flow-branches { position:absolute; top:calc(100% + 5px); display:flex; gap:3px; flex-wrap:wrap; }
.flow-branch { padding:2px 6px; font:inherit; font-size:11px; color:var(--secondary); border:1px solid var(--border); border-radius:5px; background:var(--surface); cursor:pointer; }
.flow-branch[aria-pressed=true] { border-color:var(--accent); }
.flow-fork { position:relative; display:grid; grid-template-rows:repeat(2,136px); }
.flow-lane { position:relative; display:flex; align-items:center; padding:0 18px; min-width:0; }
.flow-lane::before { content:""; position:absolute; inset-inline:0; height:50%; border:2px solid #b8b1a6; }
.flow-lane:first-child::before { top:50%; border-block-end:0; border-radius:10px 10px 0 0; }
.flow-lane:last-child::before { bottom:50%; border-block-start:0; border-radius:0 0 10px 10px; }
.flow-lane[data-active=true]::before { border-color:#518565; }
.flow-lane[data-active=false]::before { border-style:dashed; }
.flow-lane > span { position:absolute; inset-block-start:6px; inset-inline-start:20px; font-size:11px; color:var(--secondary); max-width:calc(100% - 34px); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.flow-lane ol { padding:0; }
#flow-inspector { border-top:1px solid var(--border); padding:14px 20px; overflow:auto; overflow-wrap:anywhere; overscroll-behavior:contain; }
#flow-inspector h3 { margin:4px 0 10px; font-size:17px; }
#flow-inspector h4 { margin:14px 0 4px; font-size:13px; }
#flow-inspector p { margin:4px 0; }
#flow-inspector .evidence { max-height:230px; }
#flow-inspector a:has(.evidence) { display:flex; flex-direction:column-reverse; align-items:flex-start; gap:4px; width:fit-content; }
.flow-record { border-inline-start:2px solid var(--border); padding-inline-start:10px; margin:8px 0; }
@media(max-width:650px) {
  .flow-layout { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr) minmax(0,.7fr); height:63dvh; }
  #flow-inspector { border-inline-start:0; border-top:1px solid var(--border); padding:10px 16px; }
  #flow-track { padding:18px 12px; } .flow-step { width:145px; } .flow-statusbar { padding:6px 12px; }
}
`;

export const flowScript = String.raw`
    const flowDialog = byId('flow-dialog');
    let flowView;

    function flowShot(run) {
      const link = resultScreenshotLink(run);
      const image = element('img', undefined, 'evidence');
      image.alt = run.result.screenshotScope === 'document' ? '本次保存的公开文档长截图' : '本次保存的现场截图';
      image.loading = 'lazy';
      image.src = link.href;
      link.append(image);
      return link;
    }

    function showFlowEvidence(view, node, index) {
      const panel = byId('flow-inspector');
      panel.replaceChildren(element('div', '步骤 ' + (index + 1) + ' / ' + view.model.nodes.length + ' · ' + node.label, 'flow-meta'),
        element('h3', node.title));
      const step = view.run.job.steps[index];
      if (node.fork) {
        const f = node.fork;
        const decision = node.state === 'problem' ? '本次未能区分' : '等待区分';
        panel.append(element('p', f.choice ? '本次已核实「' + f[f.choice] + '」，沿这条路径继续。' : decision + '「' + f.first + '」和「' + f.second + '」。'));
      } else if (step.target) {
        const expected = element('details');
        expected.dataset.record = 'definition';
        expected.append(element('summary', '查看步骤定义'), element('p', step.target.using + ' · ' + step.target.value),
          element('p', handoffProof(step)));
        panel.append(expected);
      }
      function heading(key, title) {
        const h = element('h4', title);
        h.dataset.branch = key;
        return h;
      }
      const rules = (view.run.job.recovery?.alerts || []).filter(rule => rule.stepId === node.id);
      if (rules.length) panel.append(heading('rule', '用例中的条件处理'));
      for (const rule of rules) panel.append(element('p', '若弹窗包含「' + rule.textIncludes + '」，点「' + rule.buttonLabel + '」后核对原步骤。'));
      for (const request of node.requests) {
        panel.append(heading('handoff', request.challenge ? challengeTitle(request) : '人工接手记录'));
        if (request.prompt !== node.title) panel.append(element('p', request.prompt));
        panel.append(element('p', handoffStatus(request), 'subline'), fieldLink(request, '查看现场反馈'));
        if (request.hasReviewScreenshot) appendHandoffScreenshot(panel, request);
      }
      const result = view.run.result;
      const stepResult = result?.stepId === node.id;
      panel.append(heading('record', '现场证据'));
      if (view.run.diagnosis?.stepId === node.id) appendFailureDiagnosis(panel, view.run.diagnosis);
      if (stepResult) {
        panel.append(element('p', resultMessage(view.run)));
        if (result.screenshotScope) panel.append(flowShot(view.run));
      }
      // Repeated observations can accumulate while waiting. Show their count,
      // keeping distinct receipts and diagnostic records in their original order.
      const records = [];
      for (const event of node.events) {
        const last = records.at(-1);
        if (last && event.kind === 'recovery' && !event.diagnostic && last.event.kind === event.kind && last.event.message === event.message) last.count++;
        else records.push({event, count:1});
      }
      for (const {event, count} of records) {
        const box = element('div', undefined, 'flow-record');
        const kind = event.completionSource === 'branch-not-taken' ? '本次未走' : event.kind === 'step' ? '步骤回执' : event.kind === 'recovery' ? '现场记录' : eventKinds[event.kind] || event.kind;
        box.append(element('span', '#' + event.sequence + ' · ' + kind + (count > 1 ? ' · 连续 ' + count + ' 次' : ''), 'flow-meta'),
          element('p', event.message === 'Step completed.' ? 'Runner 已上报这一步完成。' : event.message));
        appendDiagnostic(box, event.diagnostic);
        const diagnostic = box.querySelector('details');
        if (diagnostic) diagnostic.dataset.record = 'diagnostic-' + event.sequence;
        panel.append(box);
      }
      if (!stepResult && !records.length) panel.append(element('p', '尚无这一步的执行回执。', 'subline'));
      if (result?.screenshotScope && !result.stepId) {
        const evidence = element('details', undefined, 'detail-block');
        evidence.dataset.record = 'case-screenshot';
        evidence.append(element('summary', '本条用例的结果截图'), flowShot(view.run));
        panel.append(evidence);
      }
    }

    function selectFlowNode(view, id, branch, locate) {
      const index = view.model.nodes.findIndex(node => node.id === id);
      if (index < 0) return;
      const sameNode = view.selected === id;
      const changedBranch = !sameNode || view.branch !== branch;
      view.selected = id;
      view.branch = branch;
      const buttons = byId('flow-track').querySelectorAll('button');
      let chosen;
      for (const button of buttons) {
        const selected = button.dataset.step === id && (button.dataset.branch || '') === branch;
        button.setAttribute('aria-pressed', String(selected));
        if (selected) chosen = button;
      }
      const inspector = byId('flow-inspector');
      const expanded = new Set(sameNode ? Array.from(inspector.querySelectorAll('details[open]'), d => d.dataset.record) : []);
      const focusedRecord = sameNode && inspector.contains(document.activeElement) && document.activeElement.closest('details')?.dataset.record;
      showFlowEvidence(view, view.model.nodes[index], index);
      if (!sameNode) inspector.scrollTop = 0;
      for (const details of inspector.querySelectorAll('details')) {
        details.open = expanded.has(details.dataset.record);
        if (focusedRecord === details.dataset.record) details.querySelector('summary')?.focus({preventScroll:true});
      }
      if (branch && changedBranch) Array.from(inspector.querySelectorAll('[data-branch]')).find(h => h.dataset.branch === branch)?.scrollIntoView({block:'nearest'});
      if (locate) chosen?.scrollIntoView({block:'nearest',inline:'center'});
    }

    function flowDeviceHint(run) {
      if (run.status !== 'running') return '';
      const device = state.devices.find(d => d.id === run.deviceId);
      if (!device) return '';
      if (device.connection !== 'connected' && !device.nodes?.length) return '等设备重新连接';
      return deviceLockState(device) === 'locked' ? '等手机解锁' : '';
    }

    function renderFlow(view, run, deviceHint) {
      const model = flowSteps(run, flowLocatorText);
      view.run = run;
      view.model = model;
      const track = byId('flow-track');
      const focused = document.activeElement;
      const focusedId = track.contains(focused) && focused.dataset.step;
      const focusBranch = focused.dataset.branch;
      const evidenceScroll = byId('flow-inspector').scrollTop;
      const rows = [];
      for (const [index, node] of model.nodes.entries()) {
        const row = element('li', undefined, 'flow-row');
        function select(branch) {
          view.follow = false;
          selectFlowNode(view, node.id, branch, false);
        }
        const step = actionButton('', '第 ' + (index + 1) + ' 步 · ' + node.title + ' · ' + node.label, () => select(''));
        step.className = 'flow-step';
        step.dataset.state = node.state;
        step.dataset.step = node.id;
        if (node.id === model.currentId) step.setAttribute('aria-current', 'step');
        const name = element('span');
        name.append(element('strong', node.title), element('small', node.label));
        step.append(element('span', String(index + 1), 'flow-number'), name);
        row.append(step);
        const branches = element('div', undefined, 'flow-branches');
        function addBranch(key, label) {
          const branch = actionButton(label, '查看第 ' + (index + 1) + ' 步的' + label, () => select(key));
          branch.className = 'flow-branch';
          branch.dataset.step = node.id;
          branch.dataset.branch = key;
          branches.append(branch);
        }
        if (run.job.recovery?.alerts?.some(rule => rule.stepId === node.id)) addBranch('rule', '条件处理');
        if (node.requests.length) addBranch('handoff', '人工接手');
        if (node.events.some(e => e.kind === 'warning' || e.kind === 'recovery') && !node.requests.length) addBranch('record', '现场记录');
        if (branches.childElementCount) row.append(branches);
        rows.push(row);
      }
      const groups = [];
      for (let i = 0; i < rows.length; i++) {
        groups.push(rows[i]);
        const fork = model.nodes[i].fork;
        if (!fork) continue;
        const group = element('li', undefined, 'flow-fork');
        for (const key of ['first','second']) {
          const count = key === 'first' ? fork.firstSteps : fork.secondSteps;
          const lane = element('div', undefined, 'flow-lane');
          const label = '若「' + fork[key] + '」可见';
          const activity = fork.choice ? fork.choice === key ? ' · 本次路径' : ' · 本次未走' : '';
          if (fork.choice) lane.dataset.active = String(fork.choice === key);
          const caption = element('span', label + activity);
          caption.title = caption.textContent;
          const list = element('ol');
          list.setAttribute('aria-label', label + activity);
          list.append(...rows.slice(i + 1, i + 1 + count));
          lane.append(caption, list);
          group.append(lane);
          i += count;
        }
        groups.push(group);
      }
      track.replaceChildren(...groups);
      const summary = run.result?.verdict === 'passed' && run.result.message === 'All steps completed.' && run.status === 'completed'
        ? '已通过 · ' + model.nodes.filter(n => n.state === 'done').length + ' / ' + model.nodes.length + ' 步已完成' : model.summary;
      const unused = model.nodes.filter(n => n.label === '本次未走').length;
      const completed = unused && run.status === 'completed' && run.result?.verdict === 'passed'
        ? '已通过 · 已执行 ' + model.nodes.filter(n => n.state === 'done').length + ' 步 · 本次未走 ' + unused + ' 步' : summary;
      byId('flow-summary').textContent = [deviceHint, !run.reviewPending && run.diagnosis?.title || completed].filter(Boolean).join(' · ');
      byId('flow-locate').disabled = !model.currentId;
      const pausedAt = run.status === 'interrupted' && run.interruptionReason === 'lease-expired'
        && (run.caseStartedAt || run.events.some(e => e.kind === 'started')) && model.nodes.find(n => n.state === 'pending')?.id;
      const fallback = model.currentId || run.result?.stepId || run.diagnosis?.stepId || pausedAt || model.nodes.findLast(n => n.events.length)?.id || model.nodes[0]?.id;
      const id = view.follow ? fallback : view.selected || fallback;
      if (id) {
        const moved = view.selected !== id;
        selectFlowNode(view, id, view.follow ? '' : view.branch, view.follow && moved);
        if (!moved) byId('flow-inspector').scrollTop = evidenceScroll;
      }
      if (focusedId) Array.from(track.querySelectorAll('button')).find(b => b.dataset.step === focusedId && b.dataset.branch === focusBranch)?.focus({preventScroll:true});
    }

    async function refreshFlow() {
      const view = flowView;
      if (!view || !view.id || view.loading || view.finished || !flowDialog.open) return;
      view.loading = true;
      try {
        const {run} = await api('/runs/' + encodeURIComponent(view.id) + '?view=flow');
        if (flowView !== view || !flowDialog.open) return;
        byId('flow-error').hidden = true;
        const deviceHint = flowDeviceHint(run);
        const stamp = JSON.stringify([run.status,run.events.length,run.handoffs,run.result,run.installPrompt,run.caseStartedAt,run.interruptionReason,
          run.reviewPending,run.diagnosis,deviceHint]);
        if (view.stamp !== stamp) {
          renderFlow(view, run, deviceHint);
          view.stamp = stamp;
        }
        view.finished = run.status === 'completed' && !run.reviewPending;
      } catch (error) {
        if (flowView !== view || !flowDialog.open) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else { byId('flow-error').textContent = '暂时无法更新流程图 · ' + errorMessage(error); byId('flow-error').hidden = false; }
      } finally { view.loading = false; }
    }

    function changeFlowScale(value) {
      const scale = Math.max(60,Math.min(180,value));
      flowView.scale = scale;
      byId('flow-track').style.zoom = String(scale / 100);
      byId('flow-scale').textContent = scale + '%';
      byId('flow-zoom-in').disabled = scale === 180;
      byId('flow-zoom-out').disabled = scale === 60;
    }

    async function openFleetBatchFlow(batch, runId) {
      openFlow(null, null, batch.title);
      const view = flowView;
      byId('flow-summary').textContent = '正在读取批次用例…';
      try {
        const data = await api('/batches/' + encodeURIComponent(batch.batchId));
        if (view === flowView && flowDialog.open) openFlow(runId, data.batch);
      } catch (error) {
        if (view !== flowView || !flowDialog.open) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else byId('flow-summary').textContent = errorMessage(error);
      }
    }

    function openFlow(runId, batch, singleTitle) {
      const entries = batch?.cases || [];
      const selected = runId ? entries.find(e => e.run?.job.runId === runId)
        : entries.find(e => e.run?.status === 'running') || entries.find(e => e.run?.status === 'queued') || entries[0];
      if (!flowDialog.open) flowDialog.showModal();
      const cases = byId('flow-cases');
      cases.replaceChildren();
      cases.hidden = entries.length < 2;
      function show(entry) {
        const view = { id:entry ? entry.run?.job.runId : runId, follow:true, branch:'' };
        flowView = view;
        byId('flow-title').textContent = entry?.case.title || singleTitle || entry?.case.caseId || '用例步骤';
        byId('flow-summary').textContent = view.id ? '正在读取执行记录…' : entry?.case.beforeRunIssue || '尚未创建执行任务。';
        byId('flow-error').hidden = true;
        byId('flow-track').replaceChildren();
        byId('flow-inspector').replaceChildren();
        byId('flow-locate').disabled = true;
        for (const [i,button] of Array.from(cases.querySelectorAll('button')).entries()) button.setAttribute('aria-pressed', String(entries[i] === entry));
        changeFlowScale(100);
        if (view.id) void refreshFlow();
      }
      if (!cases.hidden) for (const [i,entry] of entries.entries()) {
        const title = entry.case.title || entry.case.caseId;
        cases.append(actionButton((i+1) + '. ' + title, '查看用例 ' + title, () => show(entry)));
      }
      show(selected);
    }

    byId('flow-zoom-in').addEventListener('click', () => changeFlowScale(flowView.scale + 20));
    byId('flow-zoom-out').addEventListener('click', () => changeFlowScale(flowView.scale - 20));
    byId('flow-locate').addEventListener('click', () => {
      flowView.follow = true;
      selectFlowNode(flowView, flowView.model.currentId, '', true);
    });
    byId('flow-close').addEventListener('click', () => flowDialog.close());
    flowDialog.addEventListener('close', () => {
      if (flowDialog.open) return;
      flowView = null;
      for (const id of ['flow-title','flow-summary','flow-cases','flow-track','flow-inspector','flow-error']) byId(id).replaceChildren();
    });
`;
