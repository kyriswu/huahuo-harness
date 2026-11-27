import { androidOnboardingHtml, androidOnboardingStyles } from './android-onboarding.js';

export const adminHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>花火 Harness · 测试控制台</title>
  <style>
${androidOnboardingStyles}
    :root {
      color-scheme: light;
      --bg: #f4f7f6;
      --surface: #fff;
      --ink: #112923;
      --muted: #50655d;
      --line: #dce6e1;
      --accent: #087259;
      --accent-deep: #075743;
      --tint: #e7f3ee;
      --danger: #9f2d2d;
      --warn: #81500b;
      --mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
      font: 14px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--ink);
      background: var(--bg);
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; }
    a { color: inherit; }
    button, input, select, textarea { font: inherit; }
    button, a, input, select, textarea, summary, .table-scroll { outline-offset: 3px; }
    :focus-visible { outline: 2px solid var(--accent); }
    ::selection { color: var(--ink); background: #bde7d9; }
    h1, h2, h3, p { margin: 0; }
    h1 { font-size: 2.15rem; letter-spacing: -.035em; line-height: 1.2; }
    h2 { font-size: 1.2rem; letter-spacing: -.015em; }
    h3 { font-size: 1rem; }
    header { background: var(--surface); border-bottom: 1px solid var(--line); }
    .masthead, main { width: min(100% - 64px, 1380px); margin-inline: auto; }
    .masthead { display: flex; align-items: center; justify-content: space-between; min-height: 66px; gap: 16px; }
    .brand { display: inline-flex; align-items: center; gap: 12px; font-weight: 750; letter-spacing: -.02em; text-decoration: none; }
    .brand-mark { width: 26px; height: 26px; position: relative; border-radius: 7px; background: var(--ink); }
    .brand-mark::before, .brand-mark::after { content: ""; position: absolute; background: #b7efd9; left: 7px; top: 12px; width: 12px; height: 2px; transform: rotate(-45deg); }
    .brand-mark::after { transform: rotate(45deg); }
    nav { display: flex; align-items: center; gap: 20px; }
    nav a { color: var(--muted); text-decoration: none; font-size: .93rem; white-space: nowrap; }
    nav a:hover { color: var(--accent-deep); text-decoration: underline; text-underline-offset: 4px; }
    main { padding-block: 36px 48px; }
    .page-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 20px; }
    .access { padding: 15px 18px; border: 1px solid var(--line); background: var(--surface); border-radius: 12px; margin-bottom: 24px; }
    .access-row { display: flex; align-items: end; justify-content: space-between; gap: 16px; }
    .access-row form { display: flex; align-items: end; gap: 8px; flex-wrap: wrap; }
    .access-row label { min-width: min(260px, 100%); }
    .session-message { color: var(--muted); font-size: .9rem; margin-top: 8px; }
    .grid { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; gap: 24px; }
    .operations { display: grid; gap: 24px; min-width: 0; }
    .panel { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); min-width: 0; scroll-margin-top: 20px; }
    .panel-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 17px 18px; }
    .muted, .panel-count { color: var(--muted); }
    .panel-count { font-size: .86rem; white-space: nowrap; }
    .table-scroll { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; text-align: left; font-size: .92rem; }
    #device-list table, #run-list table { min-width: 510px; }
    th { color: var(--muted); font-size: .8rem; font-weight: 620; background: #f3f7f4; white-space: nowrap; }
    th, td { padding: 11px 14px; border-block-start: 1px solid var(--line); vertical-align: middle; }
    th:first-child, td:first-child { padding-left: 18px; }
    th:last-child, td:last-child { padding-right: 18px; }
    .nowrap { white-space: nowrap; }
    .entity { display: block; font-weight: 650; overflow-wrap: anywhere; }
    .stamp, .identifier { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .identifier { font: .82rem/1.45 var(--mono); white-space: normal; overflow-wrap: anywhere; }
    .subline { display: block; color: var(--muted); font-size: .82rem; margin-top: 3px; overflow-wrap: anywhere; }
    .empty { padding: 24px 18px; border-top: 1px solid var(--line); color: var(--muted); }
    .tag { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; padding: 2px 8px; border-radius: 6px; font-size: .82rem; font-weight: 600; background: #edf2ee; color: #4c6057; }
    .tag::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
    .tag.good { background: #e4f3ea; color: #216145; }
    .tag.active { background: #e6eff7; color: #27547a; }
    .tag.warning { background: #fbefd9; color: var(--warn); }
    .tag.danger { background: #fae9e6; color: var(--danger); }
    .button { cursor: pointer; border: 1px solid #cbd9d2; background: var(--surface); color: var(--ink); border-radius: 7px; padding: 7px 12px; min-height: 36px; font-weight: 650; white-space: nowrap; }
    .button:hover:not(:disabled) { background: var(--tint); border-color: #adcec0; }
    .button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .button.primary:hover:not(:disabled) { background: var(--accent-deep); border-color: var(--accent-deep); }
    .button:disabled { opacity: .48; cursor: default; }
    .text-button { border: 0; background: none; padding: 4px 0; cursor: pointer; color: var(--accent-deep); font-weight: 650; text-underline-offset: 3px; }
    .text-button:hover { text-decoration: underline; }
    .text-button:disabled { color: var(--muted); cursor: wait; text-decoration: none; }
    .device-action { display: block; margin-top: 4px; white-space: nowrap; }
    .device-message { padding: 0 18px 14px; }
    .chat { margin-bottom: 24px; }
    .chat .panel-heading { align-items: center; border-bottom: 1px solid var(--line); }
    .chat .panel-heading .button { min-height: 32px; padding-block: 5px; }
    .chat-log { display: grid; gap: 22px; max-height: min(510px, 58vh); overflow-y: auto; padding: 20px clamp(16px, 3vw, 34px); }
    .chat-empty { min-height: 160px; display: grid; place-content: center; gap: 8px; text-align: center; color: var(--muted); }
    .chat-empty h3 { color: var(--ink); }
    .chat-turn { display: grid; gap: 10px; }
    .chat-user { justify-self: end; max-width: min(82%, 720px); background: var(--tint); padding: 10px 13px; border-radius: 10px 10px 2px 10px; }
    .chat-agent { justify-self: start; width: min(100%, 760px); padding: 12px 14px; border: 1px solid var(--line); border-radius: 2px 10px 10px 10px; }
    .chat-message { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; color: var(--muted); font-size: .83rem; margin-bottom: 6px; }
    .chat-files, .chat-events, .chat-cases { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 5px; }
    .chat-files li, .chat-events li, .chat-cases li { min-width: 0; overflow-wrap: anywhere; }
    .chat-files li, .chat-events li { color: var(--muted); font-size: .86rem; }
    .chat-cases li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: .88rem; }
    .chat-cases .subline { flex-basis: 100%; }
    .chat-agent .toolbar { margin-top: 8px; }
    .chat-composer { padding: 14px clamp(16px, 3vw, 34px) 18px; border-top: 1px solid var(--line); }
    .chat-composer textarea { min-height: 78px; max-height: 240px; font: inherit; background: var(--surface); padding: 10px 12px; }
    .chat-controls { display: grid; grid-template-columns: max-content minmax(120px, 260px) 1fr max-content; gap: 10px; align-items: center; margin-top: 10px; }
    .chat-controls select { padding-inline: 10px; }
    .chat-controls .send { grid-column: 4; }
    .chat-attachments { display: flex; flex-wrap: wrap; gap: 6px; padding: 0; margin: 8px 0 0; list-style: none; }
    .chat-attachment { display: inline-flex; min-width: 0; max-width: 100%; align-items: center; gap: 6px; padding: 1px 7px 1px 9px; border: 1px solid var(--line); border-radius: 7px; font-size: .85rem; color: var(--muted); }
    .chat-attachment span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
    .chat-attachment button { font-size: 1rem; min-width: 26px; }
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; white-space: nowrap; clip-path: inset(50%); border: 0; }
    #dispatch { padding: 0; }
    #dispatch > summary { list-style-position: inside; padding: 17px 18px; }
    .dispatch-form { border: 0; padding: 0 18px 18px; margin: 0; min-width: 0; }
    fieldset { min-width: 0; padding: 0; border: 0; margin: 0; }
    label { display: grid; min-width: 0; gap: 5px; font-size: .88rem; font-weight: 650; }
    input, select, textarea { border-radius: 7px; border: 1px solid #c5d2cb; background: #fff; color: var(--ink); width: 100%; min-width: 0; min-height: 36px; padding: 7px 9px; }
    input::placeholder, textarea::placeholder { color: #5b6d64; }
    input:disabled, select:disabled, textarea:disabled { background: #f1f5f2; color: var(--muted); }
    textarea { resize: vertical; font: .85rem/1.5 var(--mono); min-height: 132px; background: #f8faf9; tab-size: 2; }
    #case-json { min-height: 190px; }
    .source-fields { display: grid; gap: 10px; margin-top: 10px; }
    details { border: 1px solid var(--line); padding: 8px 10px; border-radius: 7px; }
    summary { cursor: pointer; font-weight: 650; }
    .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .wide { grid-column: 1 / -1; }
    .label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .help { color: var(--muted); font-size: .81rem; font-weight: 400; }
    .dispatch-button { margin-top: 14px; width: 100%; }
    .notice { color: var(--muted); margin-top: 10px; overflow-wrap: anywhere; white-space: pre-wrap; }
    .notice.error { color: var(--danger); }
    .notice.success { color: var(--accent-deep); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    dialog { color: var(--ink); border: 1px solid var(--line); border-radius: 12px; background: var(--surface); padding: 0; width: min(680px, calc(100% - 32px)); max-height: 85vh; overflow: auto; }
    dialog::backdrop { background: rgba(14, 38, 30, .48); }
    .dialog-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 20px; border-bottom: 1px solid var(--line); }
    .dialog-content { padding: 16px 20px 22px; }
    .detail-block { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
    dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin: 0; }
    dt { color: var(--muted); }
    dd { margin: 0; overflow-wrap: anywhere; }
    .event-list { padding-left: 1.5em; margin: 8px 0 0; }
    .event-list li { margin: 6px 0; overflow-wrap: anywhere; }
    .evidence { display: block; width: auto; height: auto; max-width: 100%; max-height: 55vh; margin: 12px 0 0; border: 1px solid var(--line); border-radius: 6px; }
    @media (max-width: 930px) {
      .grid { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 570px) {
      .masthead, main { width: calc(100% - 32px); }
      .masthead { min-height: 56px; }
      main { padding-block: 24px 36px; }
      nav { gap: 12px; }
      .brand { gap: 6px; }
      .brand-mark { width: 22px; height: 22px; }
      .brand-mark::before, .brand-mark::after { left: 5px; top: 10px; }
      h1 { font-size: 1.85rem; }
      .access-row { align-items: start; flex-direction: column; gap: 8px; }
      .access-row:has(#disconnect:not([hidden])) { align-items: center; flex-direction: row; }
      .access-row form, .access-row label { width: 100%; }
      .grid, .operations { gap: 16px; }
      .toolbar .button { min-height: 40px; }
      .chat { margin-bottom: 16px; }
      .chat-controls { grid-template-columns: max-content minmax(75px, 1fr) max-content; gap: 6px; }
      .chat-controls .send { grid-column: 3; }
      .chat-controls .button { padding-inline: 9px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="masthead">
      <a class="brand" href="/admin"><span class="brand-mark" aria-hidden="true"></span>花火 Harness</a>
      <nav aria-label="控制台导航"><a href="#chat">对话</a><a href="#devices">设备</a><a href="#batches">批次</a></nav>
    </div>
  </header>
  <main>
    <div class="page-heading">
      <h1>测试控制台</h1>
      <div class="toolbar">
        <span id="refresh-time" class="muted stamp" aria-live="off" hidden></span>
        <button id="refresh" class="button" type="button" disabled>刷新数据</button>
      </div>
    </div>
    <section class="access" aria-label="管理员访问">
      <div class="access-row">
        <form id="connect" autocomplete="off">
          <label for="token">操作员令牌
            <input id="token" type="password" autocomplete="off" spellcheck="false" required>
          </label>
          <button id="connect-button" class="button primary" type="submit">连接控制台</button>
        </form>
        <p id="connected-state" class="tag good" hidden>已连接</p>
        <button id="disconnect" class="button" type="button" hidden>断开</button>
      </div>
      <p id="access-note" class="session-message notice" role="status">使用云端配置的操作员令牌连接。令牌只在当前页面会话中使用。</p>
    </section>
    <section class="panel chat" id="chat" aria-labelledby="chat-title">
      <div class="panel-heading">
        <h2 id="chat-title">测试对话</h2>
        <button id="chat-new" type="button" class="button" disabled>新建对话</button>
      </div>
      <div id="chat-log" class="chat-log" role="region" aria-label="对话记录" tabindex="0">
        <div class="chat-empty"><h3>想测什么？</h3><p>直接描述需求，或上传用例文件。</p></div>
      </div>
      <p id="chat-progress" class="sr-only" role="status"></p>
      <form id="chat-form" class="chat-composer">
        <fieldset id="chat-fields" disabled>
          <label class="sr-only" for="chat-text">测试要求</label>
          <textarea id="chat-text" rows="2" maxlength="12000" placeholder="例如：打开花火，确认登录页有手机号和验证码输入框。"></textarea>
          <ul id="chat-files" class="chat-attachments" aria-label="待上传附件" hidden></ul>
          <input id="chat-file-input" type="file" multiple hidden>
          <div class="chat-controls">
            <button id="chat-attach" type="button" class="button" aria-describedby="chat-upload-help">添加附件</button>
            <label class="sr-only" for="chat-device">对话执行设备</label>
            <select id="chat-device"><option value="">自动选择设备</option></select>
            <button id="chat-send" type="submit" class="button primary send">发送</button>
          </div>
          <p id="chat-upload-help" class="sr-only">最多 4 个文件，每个不超过 3 MB，合计不超过 8 MB。</p>
        </fieldset>
        <p id="chat-note" class="notice" role="status">连接控制台后开始对话。</p>
      </form>
    </section>
    <div class="grid">
      <div class="operations">
        <section class="panel" id="batches" aria-labelledby="batches-title">
          <div class="panel-heading"><h2 id="batches-title">测试批次</h2><span id="batch-count" class="panel-count"></span></div>
          <div class="table-scroll" id="batch-list" role="region" aria-label="批次列表" tabindex="0" hidden>
            <table>
              <thead><tr><th scope="col">批次 / 设备</th><th scope="col">进度</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
              <tbody id="batch-rows"></tbody>
            </table>
          </div>
          <p id="batch-empty" class="empty">连接后查看批次与 Markdown 报告。</p>
        </section>
        <section class="panel" id="devices" aria-labelledby="devices-title">
          <div class="panel-heading"><h2 id="devices-title">设备</h2><span id="device-count" class="panel-count"></span></div>
          <div class="table-scroll" id="device-list" role="region" aria-label="设备列表" tabindex="0" hidden>
            <table>
              <thead><tr><th scope="col">机型 / 设备 ID</th><th scope="col">系统</th><th scope="col">节点</th><th scope="col">状态</th><th scope="col" class="nowrap">最后上报</th></tr></thead>
              <tbody id="device-rows"></tbody>
            </table>
          </div>
          <p id="device-empty" class="empty">连接后查看执行器上报的设备。</p>
${androidOnboardingHtml}
          <p id="device-note" class="notice device-message" role="status" hidden></p>
        </section>
        <section class="panel" id="runs" aria-labelledby="runs-title">
          <div class="panel-heading"><h2 id="runs-title">任务记录</h2><span id="run-count" class="panel-count"></span></div>
          <div class="table-scroll" id="run-list" role="region" aria-label="任务记录列表" tabindex="0" hidden>
            <table>
              <thead><tr><th scope="col">用例 / 任务 ID</th><th scope="col">设备</th><th scope="col">状态</th><th scope="col" class="nowrap">更新时间</th><th scope="col">操作</th></tr></thead>
              <tbody id="run-rows"></tbody>
            </table>
          </div>
          <p id="run-empty" class="empty">连接后查看任务记录。</p>
        </section>
      </div>
      <details class="panel" id="dispatch">
        <summary>高级操作 · 下发结构化用例</summary>
        <form id="dispatch-form" class="dispatch-form">
          <fieldset id="dispatch-fields" disabled>
            <div class="fields">
              <label for="platform">平台
                <select id="platform"><option value="android">Android</option><option value="ios">iOS</option></select>
              </label>
              <label for="device">执行设备
                <select id="device" required><option value="">选择一台真机</option></select>
              </label>
              <label class="wide" for="app-id">应用标识
                <input id="app-id" value="com.hangzhouchuda.huahuoai" autocomplete="off" spellcheck="false" required>
              </label>
              <label class="wide" for="batch-title">批次名称
                <input id="batch-title" placeholder="如 Android 登录与首页回归" maxlength="160" autocomplete="off" required>
              </label>
              <details class="wide">
                <summary>从原始用例整理</summary>
                <div class="source-fields">
                  <label for="source-text">原始用例
                    <textarea id="source-text" spellcheck="false" placeholder="粘贴测试用例，每条可以使用不同格式。"></textarea>
                  </label>
                  <label for="screen-map">页面和定位符说明（选填）
                    <textarea id="screen-map" spellcheck="false" rows="2" placeholder="补充页面名称、元素 ID 和预期文本。"></textarea>
                  </label>
                  <button id="normalize" type="button" class="button">整理到下方用例</button>
                  <p id="normalize-note" class="notice" role="status" hidden></p>
                </div>
              </details>
              <div class="wide">
                <div class="label-row"><label for="case-json">用例 JSON</label><button id="example" class="text-button" type="button">填入示例</button></div>
                <textarea id="case-json" spellcheck="false" aria-describedby="cases-help" required></textarea>
                <p id="cases-help" class="help">可直接粘贴结构化用例数组，或检查上方整理的结果。批次内按数组顺序执行。</p>
              </div>
            </div>
            <button id="dispatch-button" class="button primary dispatch-button" type="submit">提交批次</button>
          </fieldset>
          <p id="dispatch-note" class="notice" role="status">连接后即可下发任务。</p>
        </form>
      </details>
    </div>
  </main>
  <dialog id="run-dialog" aria-labelledby="run-dialog-title">
    <div class="dialog-heading">
      <div><h2 id="run-dialog-title">任务详情</h2><p id="run-dialog-id" class="subline identifier"></p></div>
      <div class="toolbar">
        <button id="run-dialog-refresh" type="button" class="button">刷新详情</button>
        <button id="run-dialog-close" type="button" class="button" autofocus>关闭</button>
      </div>
    </div>
    <div class="dialog-content">
      <p id="run-dialog-note" class="notice" role="status"></p>
      <div id="run-dialog-data"></div>
    </div>
  </dialog>
  <script>
    'use strict';

    const byId = (id) => document.getElementById(id);
    const apiPrefix = '/api/harness/v1';
    const statuses = {
      ready: ['可用', 'good'], busy: ['使用中', 'active'], unverified: ['待验证', 'warning'],
      unauthorized: ['未授权', 'warning'], blocked: ['受阻', 'warning'], offline: ['离线', ''],
      queued: ['排队中', ''], running: ['执行中', 'active'], completed: ['已结束', ''],
      interrupted: ['已中断', 'warning'], passed: ['通过', 'good'], failed: ['失败', 'danger'],
      'needs-review': ['待核对', 'warning'], 'needs-input': ['需要补充信息', 'warning'],
      planning: ['整理中', 'active'], skipped: ['已跳过', '']
    };
    const eventKinds = { started: '开始', step: '步骤', recovery: '恢复', warning: '提示' };
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    });
    const state = { token: '', devices: [], batches: [], runs: [], preparingDevices: new Set(), refreshInFlight: false, session: 0, detail: null, detailRequest: 0 };
    const dialog = byId('run-dialog');
    let pendingBatchId = '';
    const chat = { id: savedConversationId(), files: [], messages: [], sending: false, pending: null, inFlight: false, revision: 0 };
    const liveChatStatuses = new Set(['planning', 'queued', 'running', 'needs-review']);
    const fileLimit = 3 * 1024 * 1024;
    const attachmentLimit = 8 * 1024 * 1024;

    function savedConversationId() {
      try {
        const id = sessionStorage.getItem('huahuo-current-conversation');
        return /^[\w-]{1,128}$/.test(id || '') ? id : '';
      } catch { return ''; }
    }

    function rememberConversation(id) {
      chat.id = id;
      try {
        if (id) sessionStorage.setItem('huahuo-current-conversation', id);
        else sessionStorage.removeItem('huahuo-current-conversation');
      } catch { /* The conversation still works when session storage is unavailable. */ }
    }

    function element(tag, value, className) {
      const node = document.createElement(tag);
      if (value !== undefined) node.textContent = value;
      if (className) node.className = className;
      return node;
    }

    function note(id, value, tone = '') {
      const item = byId(id);
      item.textContent = value;
      item.classList.toggle('error', tone === 'error');
      item.classList.toggle('success', tone === 'success');
      item.hidden = !value;
    }

    function tag(value) {
      const [label, tone] = Object.hasOwn(statuses, value) ? statuses[value] : [String(value || '未知'), ''];
      return element('span', label, 'tag' + (tone ? ' ' + tone : ''));
    }

    function localTime(epoch) {
      return Number.isFinite(epoch) ? formatter.format(epoch) : '—';
    }

    function platformName(platform) {
      return platform === 'ios' ? 'iOS' : 'Android';
    }

    async function api(path, { token = state.token, body, text = false, timeout = 12000 } = {}) {
      const headers = { Authorization: 'Bearer ' + token };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(apiPrefix + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
        signal: AbortSignal.timeout(timeout)
      });
      if (response.ok && text) return response.text();
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const issues = Array.isArray(data.issues) ? data.issues.map(({ path, message }) => path.join('.') + ' · ' + message) : [];
        const message = response.status === 401 ? '令牌无效或权限不足。' : (data.error || '请求失败');
        const error = new Error([message, ...issues].join('\n'));
        error.status = response.status;
        throw error;
      }
      return data;
    }

    function errorMessage(error) {
      if (error.name === 'TimeoutError') return '请求超时，请重试。';
      if (error instanceof TypeError) return '连接失败，请检查服务是否可达。';
      return error.message;
    }

    function cell(row, value, className) {
      const td = element('td', undefined, className);
      if (value instanceof Node) td.append(value);
      else td.textContent = value;
      row.append(td);
      return td;
    }

    function deviceOptions() {
      const select = byId('device');
      const previouslySelected = select.value;
      const platform = byId('platform').value;
      select.replaceChildren(new Option('选择一台真机', ''));
      const devices = state.devices.filter((device) => device.platform === platform);
      for (const device of devices) {
        select.add(new Option(device.model + ' · ' + device.id + '（' + tag(device.status).textContent + '）', device.id));
      }
      select.value = devices.some((device) => device.id === previouslySelected) ? previouslySelected : '';

      const chatSelect = byId('chat-device');
      const chatSelected = chatSelect.value;
      const chatDevices = state.devices.filter((device) => device.status !== 'offline');
      chatSelect.replaceChildren(new Option('自动选择设备', ''));
      for (const device of chatDevices) {
        chatSelect.add(new Option(device.model + ' · ' + tag(device.status).textContent, device.id));
      }
      // Retain an explicit choice if the handset disconnects while a message is being composed.
      if (chatSelected && !chatDevices.some((device) => device.id === chatSelected)) {
        const lastKnown = state.devices.find((device) => device.id === chatSelected);
        chatSelect.add(new Option((lastKnown?.model || '所选设备') + ' · 离线', chatSelected));
      }
      chatSelect.value = chatSelected;
    }

    function renderDevices() {
      const rows = state.devices.map((device) => {
        const row = element('tr');
        const title = cell(row, element('span', device.model, 'entity'));
        title.append(element('span', device.id, 'subline identifier'));
        cell(row, [platformName(device.platform), device.osVersion].filter(Boolean).join(' '), 'nowrap');
        cell(row, device.nodeId, 'identifier');
        const status = cell(row, tag(device.status));
        if (device.detail) status.append(element('span', device.detail, 'subline'));
        const pending = device.preparationPending || state.preparingDevices.has(device.id);
        const canPrepare = device.canPrepare === true && !device.businessReviewPending && ['unverified', 'blocked'].includes(device.readiness);
        if (pending || canPrepare) {
          const label = pending ? '准备中…' : (device.readiness === 'blocked' ? '重试准备' : '准备设备');
          const button = actionButton(label, label + ' ' + device.model + ' · ' + device.id, () => prepareDevice(device));
          button.classList.add('device-action');
          button.disabled = Boolean(pending);
          status.append(button);
        }
        cell(row, localTime(device.lastSeenAt), 'stamp');
        return row;
      });
      byId('device-rows').replaceChildren(...rows);
      byId('device-list').hidden = rows.length === 0;
      byId('device-empty').hidden = rows.length > 0;
      byId('device-empty').textContent = state.token ? '暂无设备上报。启动 Mac 执行器并连接测试手机。' : '连接后查看执行器上报的设备。';
      byId('device-count').textContent = state.token ? state.devices.filter((device) => device.status === 'ready').length + ' 台可用' : '';
      deviceOptions();
    }

    function renderChatAttachments() {
      const list = byId('chat-files');
      list.replaceChildren(...chat.files.map((file, index) => {
        const row = element('li', undefined, 'chat-attachment');
        row.append(element('span', file.name), actionButton('×', '移除附件 ' + file.name, () => {
          chat.files.splice(index, 1);
          renderChatAttachments();
          byId('chat-attach').focus();
        }));
        return row;
      }));
      list.hidden = !chat.files.length;
    }

    function renderChatTurn(message) {
      const turn = element('article', undefined, 'chat-turn');
      const user = element('section', undefined, 'chat-user');
      user.append(element('div', ['你', localTime(message.createdAt)].join(' · '), 'chat-meta'));
      if (message.text) user.append(element('p', message.text, 'chat-message'));
      if (message.files?.length) {
        const files = element('ul', undefined, 'chat-files');
        for (const file of message.files) {
          const row = element('li', file.name);
          if (file.message || file.status === 'warning') row.append(element('span', file.message || '附件需要核对。', 'subline'));
          files.append(row);
        }
        user.append(files);
      }
      const agent = element('section', undefined, 'chat-agent');
      const meta = element('div', undefined, 'chat-meta');
      meta.append(element('strong', 'Harness'), tag(message.status));
      if (Number.isFinite(message.total) && Number.isFinite(message.finished)) {
        meta.append(element('span', message.finished + ' / ' + message.total + ' 条'));
      }
      agent.append(meta);
      if (message.reply) agent.append(element('p', message.reply, 'chat-message'));
      if (message.cases?.length) {
        const cases = element('ul', undefined, 'chat-cases');
        cases.setAttribute('aria-label', '用例进度');
        for (const item of message.cases) {
          const row = element('li');
          row.append(tag(item.status), element('span', item.title));
          if (item.detail) row.append(element('span', item.detail, 'subline'));
          cases.append(row);
        }
        agent.append(cases);
      }
      if (message.events?.length) {
        const log = element('details', undefined, 'detail-block');
        log.open = liveChatStatuses.has(message.status) || message.status === 'failed'
          || message.events.some((event) => event.kind === 'recovery' || event.kind === 'warning');
        log.append(element('summary', '执行动态'));
        const events = element('ul', undefined, 'chat-events');
        for (const event of message.events) {
          const kind = eventKinds[event.kind] || event.kind;
          events.append(element('li', [kind, event.stepId, event.text].filter(Boolean).join(' · ')));
        }
        log.append(events);
        agent.append(log);
      }
      if (message.batchId) {
        const actions = element('div', undefined, 'toolbar');
        actions.append(actionButton('批次详情', '查看这条消息的执行批次', () => openDetail('batch', message.batchId)));
        if (message.reportAvailable) {
          actions.append(actionButton('下载报告', '下载这条消息的 Markdown 报告', (button) => downloadReport(message.batchId, button, 'chat-note')));
        }
        if (message.status === 'needs-review') {
          actions.append(actionButton('确认恢复', '核对设备后恢复此批次', (button) => resumeBatch(message.batchId, button, 'chat-note')));
        }
        agent.append(actions);
      }
      turn.append(user, agent);
      return turn;
    }

    function showConversation(conversation, follow = false) {
      const messages = conversation?.messages || [];
      if (!follow && JSON.stringify(messages) === JSON.stringify(chat.messages)) return;
      const log = byId('chat-log');
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
      chat.messages = messages;
      log.replaceChildren(...messages.map(renderChatTurn));
      if (!messages.length) {
        const empty = element('div', undefined, 'chat-empty');
        empty.append(element('h3', '想测什么？'), element('p', '直接描述需求，或上传用例文件。'));
        log.append(empty);
      }
      const latest = messages.at(-1);
      const progress = latest ? [tag(latest.status).textContent, Number.isFinite(latest.total) && Number.isFinite(latest.finished) ? '已完成 ' + latest.finished + ' / ' + latest.total + ' 条' : ''].filter(Boolean).join('，') : '';
      if (byId('chat-progress').textContent !== progress) byId('chat-progress').textContent = progress;
      if (follow || atBottom) log.scrollTop = log.scrollHeight;
    }

    async function refreshChat() {
      if (!state.token || !chat.id || chat.inFlight) return;
      const session = state.session;
      const id = chat.id;
      const revision = chat.revision;
      chat.inFlight = true;
      try {
        const { conversation } = await api('/chat/' + encodeURIComponent(id));
        if (session === state.session && id === chat.id && revision === chat.revision) showConversation(conversation);
      } catch (error) {
        if (session !== state.session || id !== chat.id || revision !== chat.revision) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else if (error.status !== 404 && !chat.messages.length && !chat.sending) note('chat-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session && id === chat.id) chat.inFlight = false;
      }
    }

    async function encodeAttachment(file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const chunks = [];
      for (let i = 0; i < bytes.length; i += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
      }
      return { name: file.name, mimeType: file.type || 'application/octet-stream', content: btoa(chunks.join('')) };
    }

    byId('chat-attach').addEventListener('click', () => byId('chat-file-input').click());
    byId('chat-file-input').addEventListener('change', (event) => {
      const input = event.currentTarget;
      const messages = [];
      let total = chat.files.reduce((sum, file) => sum + file.size, 0);
      for (const file of input.files) {
        if (chat.files.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified)) continue;
        if (!file.size) messages.push(file.name + ' 是空文件。');
        else if (file.size > fileLimit) messages.push(file.name + ' 超过 3 MB。');
        else if (chat.files.length >= 4 || total + file.size > attachmentLimit) messages.push(file.name + ' 超出附件上限。每条最多 4 个，合计 8 MB。');
        else { chat.files.push(file); total += file.size; }
      }
      input.value = '';
      renderChatAttachments();
      note('chat-note', messages.join('\n'), messages.length ? 'error' : '');
    });

    byId('chat-new').addEventListener('click', () => {
      if (chat.sending || !state.token) return;
      if ((byId('chat-text').value.trim() || chat.files.length) && !window.confirm('清空当前草稿并开始新对话？')) return;
      rememberConversation('');
      chat.revision += 1;
      chat.inFlight = false;
      chat.pending = null;
      chat.files = [];
      byId('chat-text').value = '';
      renderChatAttachments();
      showConversation(null, true);
      note('chat-note', '');
      byId('chat-text').focus();
    });

    byId('chat-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!state.token || chat.sending) return;
      const text = byId('chat-text').value.trim();
      const files = [...chat.files];
      const deviceId = byId('chat-device').value;
      if (!text && !files.length) {
        note('chat-note', '请输入测试要求或添加附件。', 'error');
        byId('chat-text').focus();
        return;
      }
      const previous = chat.pending;
      const same = previous && previous.text === text && previous.deviceId === deviceId
        && previous.files.length === files.length && previous.files.every((file, index) => file === files[index]);
      const messageId = same ? previous.id : crypto.randomUUID();
      chat.pending = { id: messageId, text, files, deviceId };
      if (!chat.id) rememberConversation(crypto.randomUUID());
      const session = state.session;
      const id = chat.id;
      chat.revision += 1;
      chat.sending = true;
      showSession(true);
      note('chat-note', files.length ? '正在上传附件…' : '正在发送…');
      try {
        const attachments = await Promise.all(files.map(encodeAttachment));
        if (session !== state.session) return;
        const { conversation } = await api('/chat/messages', {
          body: { conversationId: id, messageId, text, attachments, ...(deviceId ? { deviceId } : {}) }, timeout: 60000
        });
        if (session !== state.session || id !== chat.id) return;
        chat.revision += 1;
        chat.files = [];
        chat.pending = null;
        byId('chat-text').value = '';
        renderChatAttachments();
        showConversation(conversation, true);
        note('chat-note', '');
        refresh();
      } catch (error) {
        if (session !== state.session || id !== chat.id) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else {
          if (error.status >= 400 && error.status < 500) chat.pending = null;
          note('chat-note', errorMessage(error), 'error');
        }
      } finally {
        if (session === state.session && id === chat.id) {
          chat.sending = false;
          showSession(true);
          byId('chat-text').focus();
        }
      }
    });

    async function prepareDevice(device) {
      if (!state.token || state.preparingDevices.has(device.id) || device.preparationPending) return;
      const prompt = device.platform === 'android'
        ? '准备此设备可能安装 Appium 辅助 APK。如手机弹出确认窗口，请按提示确认。现在开始？'
        : '准备此设备需要建立一次 Appium 测试连接。请保持手机解锁，并确认手机上的信任提示。现在开始？';
      if (!window.confirm(prompt)) return;
      const session = state.session;
      state.preparingDevices.add(device.id);
      renderDevices();
      note('device-note', '');
      try {
        await api('/devices/' + encodeURIComponent(device.id) + '/prepare', { body: {} });
        if (session !== state.session) return;
        state.devices = state.devices.map((item) => item.id === device.id ? { ...item, preparationPending: true } : item);
        note('device-note', '准备请求已发送，请留意 ' + device.model + ' 上的确认提示。', 'success');
        refresh();
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('device-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session) {
          state.preparingDevices.delete(device.id);
          renderDevices();
        }
      }
    }

    function renderRuns() {
      const rows = state.runs.map((run) => {
        const row = element('tr');
        const name = cell(row, element('span', run.job.caseId, 'entity'));
        name.append(element('span', run.job.runId, 'subline identifier'));
        const device = cell(row, platformName(run.job.platform), 'nowrap');
        if (run.deviceId || run.job.deviceId) device.append(element('span', run.deviceId || run.job.deviceId, 'subline identifier'));
        const status = cell(row, tag(run.status));
        if (run.result) status.append(element('span', tag(run.result.verdict).textContent, 'subline'));
        cell(row, localTime(run.updatedAt), 'stamp');
        const button = element('button', '详情', 'text-button');
        button.type = 'button';
        button.setAttribute('aria-label', '查看任务 ' + run.job.runId);
        button.addEventListener('click', () => openDetail('run', run.job.runId));
        cell(row, button, 'nowrap');
        return row;
      });
      byId('run-rows').replaceChildren(...rows);
      byId('run-list').hidden = rows.length === 0;
      byId('run-empty').hidden = rows.length > 0;
      byId('run-empty').textContent = state.token ? '暂无任务。填写用例后即可提交到队列。' : '连接后查看任务记录。';
      byId('run-count').textContent = state.token ? state.runs.length + ' 条任务' : '';
    }

    function actionButton(label, description, action) {
      const button = element('button', label, 'text-button');
      button.type = 'button';
      button.setAttribute('aria-label', description);
      button.addEventListener('click', () => action(button));
      return button;
    }

    function renderBatches() {
      const rows = state.batches.map((batch) => {
        const row = element('tr');
        const title = cell(row, element('span', batch.title, 'entity'));
        title.append(element('span', platformName(batch.platform) + ' · ' + batch.deviceId, 'subline identifier'));
        cell(row, batch.finished + ' / ' + batch.total, 'stamp');
        cell(row, tag(batch.status));
        const actions = element('div', undefined, 'toolbar');
        actions.append(
          actionButton('详情', '查看批次 ' + batch.batchId, () => openDetail('batch', batch.batchId)),
          actionButton('报告', '下载批次 ' + batch.batchId + ' 的 Markdown 报告', (button) => downloadReport(batch.batchId, button, 'access-note'))
        );
        if (batch.status === 'needs-review') {
          actions.append(actionButton('确认恢复', '确认恢复批次 ' + batch.batchId, (button) => resumeBatch(batch.batchId, button, 'access-note')));
        }
        cell(row, actions);
        return row;
      });
      byId('batch-rows').replaceChildren(...rows);
      byId('batch-list').hidden = rows.length === 0;
      byId('batch-empty').hidden = rows.length > 0;
      byId('batch-empty').textContent = state.token ? '暂无测试批次。提交一组用例后，可在这里跟踪进度及下载报告。' : '连接后查看批次与 Markdown 报告。';
      byId('batch-count').textContent = state.token ? state.batches.length + ' 个批次' : '';
    }

    function showSession(connected) {
      byId('connect').hidden = connected;
      byId('connected-state').hidden = !connected;
      byId('disconnect').hidden = !connected;
      byId('refresh').disabled = !connected;
      byId('refresh-time').hidden = !connected;
      byId('dispatch-fields').disabled = !connected;
      byId('chat-fields').disabled = !connected || chat.sending;
      byId('chat-new').disabled = !connected || chat.sending;
      byId('chat-send').textContent = chat.sending ? '发送中…' : '发送';
    }

    function disconnect(message = '') {
      state.session += 1;
      state.token = '';
      state.devices = [];
      state.batches = [];
      state.runs = [];
      state.preparingDevices.clear();
      state.refreshInFlight = false;
      chat.revision += 1;
      chat.sending = false;
      chat.pending = null;
      chat.files = [];
      chat.inFlight = false;
      byId('chat-text').value = '';
      byId('chat-device').value = '';
      renderChatAttachments();
      showConversation(null, true);
      if (dialog.open) dialog.close();
      showSession(false);
      renderDevices();
      renderBatches();
      renderRuns();
      note('access-note', message || '使用云端配置的操作员令牌连接。令牌只在当前页面会话中使用。', message ? 'error' : '');
      note('dispatch-note', '连接后即可下发任务。');
      note('device-note', '');
      note('normalize-note', '');
      note('chat-note', '连接控制台后开始对话。');
      byId('dispatch-button').disabled = false;
      byId('dispatch-button').textContent = '提交批次';
      byId('normalize').disabled = false;
      byId('normalize').textContent = '整理到下方用例';
      byId('token').focus();
    }

    async function readSnapshot(token = state.token) {
      const [deviceData, batchData, runData] = await Promise.all([
        api('/devices', { token }), api('/batches', { token }), api('/runs', { token })
      ]);
      return { devices: deviceData.devices, batches: batchData.batches, runs: runData.runs };
    }

    function showSnapshot(snapshot) {
      const devicesChanged = JSON.stringify(state.devices) !== JSON.stringify(snapshot.devices);
      const batchesChanged = JSON.stringify(state.batches) !== JSON.stringify(snapshot.batches);
      const runsChanged = JSON.stringify(state.runs) !== JSON.stringify(snapshot.runs);
      Object.assign(state, snapshot);
      if (devicesChanged || !snapshot.devices.length) renderDevices();
      if (batchesChanged || !snapshot.batches.length) renderBatches();
      if (runsChanged || !snapshot.runs.length) renderRuns();
      byId('refresh-time').textContent = '更新于 ' + localTime(Date.now());
    }

    async function refresh() {
      if (!state.token || state.refreshInFlight) return;
      const session = state.session;
      state.refreshInFlight = true;
      byId('refresh').disabled = true;
      try {
        const snapshot = await readSnapshot();
        if (session !== state.session) return;
        showSnapshot(snapshot);
        note('access-note', '');
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('access-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session) {
          state.refreshInFlight = false;
          byId('refresh').disabled = false;
        }
      }
    }

    byId('connect').addEventListener('submit', async (event) => {
      event.preventDefault();
      const token = byId('token').value.trim();
      if (!token) return;
      const button = byId('connect-button');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = '连接中…';
      byId('token').value = '';
      note('access-note', '正在连接…');
      try {
        const snapshot = await readSnapshot(token);
        state.session += 1;
        state.token = token;
        showSession(true);
        showSnapshot(snapshot);
        note('access-note', '');
        note('dispatch-note', '');
        note('chat-note', '');
        refreshChat();
        byId('chat-text').focus();
      } catch (error) {
        note('access-note', errorMessage(error), 'error');
        byId('token').focus();
      } finally {
        button.disabled = false;
        button.textContent = '连接控制台';
      }
    });

    byId('disconnect').addEventListener('click', () => disconnect());
    byId('refresh').addEventListener('click', () => { refresh(); refreshChat(); });
    byId('platform').addEventListener('change', deviceOptions);
    setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    setInterval(() => {
      if (!document.hidden && (chat.pending || chat.messages.some((message) => liveChatStatuses.has(message.status)))) refreshChat();
    }, 2000);

    byId('example').addEventListener('click', () => {
      const cases = byId('case-json');
      if (cases.value.trim() && !window.confirm('用示例替换当前用例？')) return;
      cases.value = JSON.stringify([
        {
          caseId: 'home-smoke', title: '确认首页可见', caseVersion: '1', policyVersion: '1',
          steps: [{ id: 'home-visible', action: 'assertVisible', target: { using: 'accessibility id', value: 'replace-with-home-title-id' }, timeoutMs: 5000 }],
          recovery: {}
        }
      ], null, 2);
      if (!byId('batch-title').value) byId('batch-title').value = '花火首页检查';
      note('dispatch-note', '提交前请把示例定位符替换为测试包里的实际值。');
      cases.focus();
    });

    byId('normalize').addEventListener('click', async () => {
      const sourceText = byId('source-text').value.trim();
      const screenMap = byId('screen-map').value.trim();
      const appId = byId('app-id').value.trim();
      const button = byId('normalize');
      const cases = byId('case-json');
      if (!state.token || button.disabled) return;
      if (!sourceText || !appId) {
        note('normalize-note', '请填写原始用例和应用标识。', 'error');
        return;
      }
      if (cases.value.trim() && !window.confirm('用整理结果替换当前用例？')) return;
      const session = state.session;
      const previousCases = cases.value;
      button.disabled = true;
      button.textContent = '正在整理…';
      note('normalize-note', '');
      try {
        const result = await api('/batches/normalize', {
          body: { sourceText, platform: byId('platform').value, appId, ...(screenMap ? { screenMap } : {}) }
        });
        if (session !== state.session) return;
        if (cases.value !== previousCases) {
          note('normalize-note', '用例在整理过程中已修改。保留了当前内容，可重新整理后确认替换。', 'error');
          return;
        }
        cases.value = JSON.stringify(result.cases, null, 2);
        const pending = result.cases.filter((item) => item.beforeRunIssue).length;
        note('normalize-note', '已整理 ' + result.cases.length + ' 条用例。' + (pending ? '其中 ' + pending + ' 条缺少执行条件，会标记到报告中。补全步骤后可删除对应的 beforeRunIssue。' : '请检查定位符和断言。'), 'success');
        cases.focus();
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('normalize-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session) {
          button.disabled = false;
          button.textContent = '整理到下方用例';
        }
      }
    });

    function parseField(id, label) {
      try { return JSON.parse(byId(id).value); }
      catch { throw new Error(label + '需要是有效的 JSON。'); }
    }

    function makeBatchId() {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      return 'batch-' + Date.now() + '-' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }

    byId('dispatch-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!state.token || byId('dispatch-button').disabled) return;
      const session = state.session;
      const button = byId('dispatch-button');
      let cases;
      try {
        cases = parseField('case-json', '用例');
        if (!Array.isArray(cases) || !cases.length) throw new Error('请提交至少一条用例的 JSON 数组。');
        if (!byId('device').value) throw new Error('请选择一台执行设备。');
      } catch (error) {
        note('dispatch-note', errorMessage(error), 'error');
        return;
      }

      pendingBatchId ||= makeBatchId();
      const body = {
        batchId: pendingBatchId,
        deviceId: byId('device').value,
        title: byId('batch-title').value.trim(),
        platform: byId('platform').value,
        appId: byId('app-id').value.trim(),
        cases
      };
      button.disabled = true;
      button.textContent = '提交中…';
      note('dispatch-note', '');
      try {
        const { batch } = await api('/batches', { body });
        if (session !== state.session) return;
        pendingBatchId = '';
        state.batches = [batch, ...state.batches.filter((item) => item.batchId !== batch.batchId)];
        renderBatches();
        note('dispatch-note', '已提交批次 ' + batch.batchId, 'success');
        refresh();
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) {
          disconnect(errorMessage(error));
          return;
        }
        if (error.status >= 400 && error.status < 500) pendingBatchId = '';
        const message = errorMessage(error);
        note('dispatch-note', pendingBatchId ? message + ' 批次 ID ' + pendingBatchId : message, 'error');
      } finally {
        if (session === state.session) {
          button.disabled = false;
          button.textContent = '提交批次';
        }
      }
    });

    function detailField(fields, label, value) {
      fields.append(element('dt', label), element('dd', value));
    }

    async function downloadReport(batchId, button, noteId) {
      if (!state.token || button.disabled) return;
      const session = state.session;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = '下载中…';
      try {
        const markdown = await api('/batches/' + encodeURIComponent(batchId) + '/report', { text: true });
        if (session !== state.session) return;
        const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = batchId.replace(/[^a-zA-Z0-9_.-]/g, '-') + '.md';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note(noteId, errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    }

    async function resumeBatch(batchId, button, noteId) {
      if (!state.token || button.disabled) return;
      if (!window.confirm('请先核对设备当前页面和上一条用例的结果。确认设备可继续执行剩余用例？')) return;
      const session = state.session;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = '正在恢复…';
      try {
        const { batch } = await api('/batches/' + encodeURIComponent(batchId) + '/resume', { body: { confirmed: true } });
        if (session !== state.session) return;
        if (batch) {
          state.batches = state.batches.map((item) => item.batchId === batchId ? batch : item);
          renderBatches();
        }
        refresh();
        if (dialog.open && state.detail?.id === batchId) loadDetail(state.detail);
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note(noteId, errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    }

    function renderBatchDetail(batch) {
      const panel = byId('run-dialog-data');
      const fields = element('dl');
      const status = element('dd');
      status.append(tag(batch.status));
      fields.append(element('dt', '状态'), status);
      detailField(fields, '批次名称', batch.title);
      detailField(fields, '执行设备', platformName(batch.platform) + ' · ' + batch.deviceId);
      detailField(fields, '进度', batch.finished + ' / ' + batch.total);
      detailField(fields, '创建时间', localTime(batch.createdAt));
      panel.replaceChildren(fields);

      const executions = element('section', undefined, 'detail-block');
      const heading = element('div', undefined, 'label-row');
      const actions = element('div', undefined, 'toolbar');
      if (batch.status === 'needs-review') {
        actions.append(actionButton('确认恢复', '核对状态后恢复此批次', (button) => resumeBatch(batch.batchId, button, 'run-dialog-note')));
      }
      actions.append(
        actionButton('下载 Markdown', '下载此批次的 Markdown 报告', (button) => downloadReport(batch.batchId, button, 'run-dialog-note'))
      );
      heading.append(element('h3', '用例记录'), actions);
      executions.append(heading);
      const entries = batch.cases || batch.runs.map((run) => ({ case: run.job, run }));
      if (entries.length) {
        const list = element('ol', undefined, 'event-list');
        for (const entry of entries) {
          const { case: testCase, run } = entry;
          const row = element('li');
          row.append(
            run ? actionButton(testCase.title || testCase.caseId, '查看任务 ' + run.job.runId, () => openDetail('run', run.job.runId))
              : element('span', testCase.title || testCase.caseId),
            document.createTextNode(' '),
            tag(run ? (run.result?.verdict || run.status) : (testCase.beforeRunIssue ? 'needs-review' : 'queued'))
          );
          if (testCase.beforeRunIssue) row.append(element('span', testCase.beforeRunIssue, 'subline'));
          list.append(row);
        }
        executions.append(list);
      } else {
        executions.append(element('p', '暂无执行记录，下载报告可查看批次中保留的原始用例。', 'notice'));
      }
      panel.append(executions);
    }

    function renderRunDetail(run) {
      const panel = byId('run-dialog-data');
      const fields = element('dl');
      const status = element('dd');
      status.append(tag(run.status));
      if (run.result) {
        status.append(document.createTextNode(' '), tag(run.result.verdict));
      }
      fields.append(element('dt', '状态'), status);
      detailField(fields, '用例', run.job.caseId + ' · v' + run.job.caseVersion);
      detailField(fields, '恢复策略', 'v' + run.job.policyVersion);
      detailField(fields, '应用', run.job.appId);
      detailField(fields, '设备', [platformName(run.job.platform), run.deviceId || run.job.deviceId].filter(Boolean).join(' · '));
      detailField(fields, '更新时间', localTime(run.updatedAt));
      panel.replaceChildren(fields);

      if (run.result) {
        const result = element('section', undefined, 'detail-block');
        result.append(element('h3', '执行结果'), element('p', run.result.message, 'notice'));
        if (run.result.stepId) result.append(element('p', '相关步骤 ' + run.result.stepId, 'subline'));
        const imageData = run.result.screenshot;
        if (typeof imageData === 'string' && imageData.length <= 5500000 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(imageData)) {
          const img = element('img', undefined, 'evidence');
          img.alt = '设备执行结果截图';
          img.src = 'data:image/png;base64,' + imageData;
          result.append(img);
        }
        panel.append(result);
      }

      const events = element('section', undefined, 'detail-block');
      events.append(element('h3', '步骤记录'));
      if (run.events.length) {
        const list = element('ol', undefined, 'event-list');
        for (const event of run.events) {
          const kind = Object.hasOwn(eventKinds, event.kind) ? eventKinds[event.kind] : event.kind;
          list.append(element('li', [kind, event.stepId, event.message].filter(Boolean).join(' · ')));
        }
        events.append(list);
      } else events.append(element('p', '执行器开始处理后会在此处上报步骤。', 'notice'));
      panel.append(events);
    }

    async function loadDetail(detail) {
      if (!detail) return;
      const request = ++state.detailRequest;
      byId('run-dialog-refresh').disabled = true;
      note('run-dialog-note', '正在获取详情…');
      try {
        const isBatch = detail.kind === 'batch';
        const data = await api((isBatch ? '/batches/' : '/runs/') + encodeURIComponent(detail.id));
        if (request !== state.detailRequest || !dialog.open) return;
        if (isBatch) renderBatchDetail(data.batch);
        else renderRunDetail(data.run);
        note('run-dialog-note', '');
      } catch (error) {
        if (request !== state.detailRequest || !dialog.open) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('run-dialog-note', errorMessage(error), 'error');
      } finally {
        if (request === state.detailRequest) byId('run-dialog-refresh').disabled = false;
      }
    }

    function openDetail(kind, id) {
      state.detail = { kind, id };
      byId('run-dialog-title').textContent = kind === 'batch' ? '批次详情' : '任务详情';
      byId('run-dialog-id').textContent = id;
      byId('run-dialog-data').replaceChildren();
      if (!dialog.open) dialog.showModal();
      else byId('run-dialog-close').focus();
      loadDetail(state.detail);
    }

    byId('run-dialog-refresh').addEventListener('click', () => loadDetail(state.detail));
    byId('run-dialog-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      state.detailRequest += 1;
      state.detail = null;
      byId('run-dialog-data').replaceChildren();
    });
  </script>
</body>
</html>`;
