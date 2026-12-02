"use strict";

const token = document.querySelector('meta[name="harness-local"]').content;
const byId = (id) => document.getElementById(id);
const settings = byId("settings");
const originsField = settings.elements.androidOssAllowedOrigins;
let currentLogin = "unavailable";
let savedCloud = "";
let bound = false;
let loginRevision = 0;
let runnerState = "unknown";
let latestStatusRequest = 0;
let pollTimer;
const pending = new Set();

async function local(path, input) {
  const options = { headers: { "X-Harness-Local": token } };
  if (input !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(input);
  }
  let response;
  try {
    response = await fetch("/local/" + path, options);
  } catch {
    throw new Error("本机设置暂时无法连接。请重新打开窗口后再试。");
  }
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("本机设置暂时无法连接。请重新打开窗口后再试。");
  }
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || "操作未完成。");
  return value;
}

function message(text, failed = false) {
  const output = byId("message");
  output.textContent = text;
  output.hidden = !text;
  output.classList.toggle("error", failed);
}

function loginState(value) {
  currentLogin = value;
  byId("login").disabled = value === "unavailable" || pending.has(byId("login"));
  byId("login").textContent = value === "enabled" || value === "approval-required" ? "关闭登录时启动" : "登录时启动";
  byId("login-settings").hidden = value !== "approval-required";
  byId("login-status").textContent = {
    enabled: "已设置登录时启动。",
    disabled: "登录时启动已关闭。",
    "approval-required": "登录时启动待批准。请在系统登录项设置中允许花火 Runner。",
    unavailable: "登录项需要 macOS 13 或更新版本，以及已安装的应用包。",
  }[value];
}

async function refreshLogin() {
  if (document.hidden || pending.has(byId("login"))) return;
  const revision = ++loginRevision;
  try {
    const value = await local("login-status");
    if (revision === loginRevision) loginState(value.login);
  } catch (error) {
    if (revision === loginRevision) byId("login-status").textContent = error.message;
  }
}

function runnerControls() {
  const stopped = runnerState === "stopped";
  for (const control of document.querySelectorAll("#settings input, #settings textarea, #save, #wda input, #wda button")) {
    control.disabled = !stopped || pending.has(control);
  }
  byId("start").hidden = !stopped || !bound;
  byId("save").textContent = bound ? "保存设置" : "验证并启动执行器";
  byId("bound-node").hidden = !bound;
  byId("stop").hidden = stopped || runnerState === "unknown";
  byId("stop").disabled = pending.has(byId("stop"));
}

function showRunner(value) {
  runnerState = value.state;
  const label = { running: "进程运行中", restarting: "正在自动重启", stopping: "正在停止", stopped: "已停止", unknown: "状态暂不可用" }[runnerState];
  byId("runner-state").textContent = label;
  byId("runner-state").classList.toggle("running", runnerState === "running");
  const failure = byId("runner-failure");
  if (failure.textContent !== (value.failure || "")) failure.textContent = value.failure || "";
  failure.hidden = !value.failure;
  runnerControls();
}

async function status(full = true) {
  const request = ++latestStatusRequest;
  const revision = loginRevision;
  let value;
  try {
    value = await local(full ? "status" : "runner-status");
  } catch (error) {
    if (request === latestStatusRequest) showRunner({ state: "unknown", failure: error.message });
    if (full) throw error;
    return;
  }
  if (request === latestStatusRequest) showRunner(value);
  if (!full) return;
  savedCloud = value.settings.cloudUrl || "";
  bound = Boolean(value.settings.hasToken && value.settings.nodeId);
  runnerControls();
  for (const name of ["cloudUrl", "nodeId", "androidAppId", "iosAppId"]) {
    settings.elements[name].value = value.settings[name] || "";
  }
  originsField.defaultValue = (value.settings.androidOssAllowedOrigins || []).join("\n");
  originsField.value = originsField.defaultValue;
  settings.elements.token.value = "";
  settings.elements.token.placeholder = value.settings.hasToken ? "已保存，留空以保留" : "输入团队提供的令牌";
  if (revision === loginRevision && !pending.has(byId("login"))) loginState(value.login);
  const routeList = byId("wda-list");
  routeList.replaceChildren();
  for (const [udid, config] of Object.entries(value.managedWda || {})) {
    const row = document.createElement("li");
    row.textContent = ["启动配置", udid, config.bundleId, config.uiTargetBundleId,
      config.startupTimeoutMs && config.startupTimeoutMs + " 毫秒"].filter(Boolean).join(" · ");
    routeList.append(row);
  }
  for (const [udid, endpoint] of Object.entries(value.wda || {})) {
    const row = document.createElement("li");
    row.textContent = ["手动地址", udid, endpoint].join(" · ");
    routeList.append(row);
  }
  routeList.hidden = routeList.children.length === 0;
}

async function perform(button, action) {
  if (pending.has(button)) return;
  pending.add(button);
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    message(error.message, true);
  } finally {
    pending.delete(button);
    button.disabled = button.id === "login" && currentLogin === "unavailable";
    runnerControls();
  }
}

settings.addEventListener("submit", (event) => {
  event.preventDefault();
  perform(event.submitter, async () => {
    const input = Object.fromEntries(new FormData(settings));
    if (originsField.value === originsField.defaultValue) {
      delete input.androidOssAllowedOrigins;
    } else {
      input.androidOssAllowedOrigins = originsField.value.split("\n").map(line => line.trim()).filter(Boolean);
    }
    const firstBinding = !bound;
    const verify = firstBinding || savedCloud !== input.cloudUrl || Boolean(input.token);
    if (verify) {
      delete input.nodeId;
      message("正在向云端验证这台 Mac 的节点凭据…");
    }
    const result = await local(verify ? "bind" : "settings", input);
    if (firstBinding) {
      try {
        await local("start", {});
      } catch (error) {
        await status();
        throw new Error("云端已确认节点 " + result.nodeId + "。执行器启动失败：" + error.message);
      }
    }
    await status();
    message(firstBinding ? "已绑定节点 " + result.nodeId + "，执行器已启动。"
      : verify ? "云端已确认节点 " + result.nodeId + "，设置已保存。" : "设置已保存。");
  });
});

for (const action of ["start", "stop"]) {
  const button = byId(action);
  button.addEventListener("click", () => perform(button, async () => {
    message("");
    await local(action, {});
    await status(false);
  }));
}

for (const action of ["pair", "connect"]) {
  const form = byId(action);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = Object.fromEntries(new FormData(form));
    if (action === "pair") form.elements.code.value = "";
    perform(event.submitter, async () => {
      const result = await local(action, input);
      if (action === "pair" && !result.connected) {
        message("配对已成功。暂未确认这台手机的无线连接，请填写无线调试主页面的调试地址。");
        byId("connect").elements.address.focus();
        return;
      }
      const connected = action === "pair" ? "配对成功，已无线连接。" : "已无线连接。";
      try {
        await refreshDevices(connected);
      } catch (error) {
        message(connected + "设备列表未能刷新。" + error.message, true);
      }
    });
  });
}

for (const [formId, route, label] of [
  ["managed-wda", "wda-managed", "WDA 启动配置"],
  ["manual-wda", "wda", "手动 WDA 地址"],
]) {
  const form = byId(formId);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const udid = byId("wda-udid");
    if (!udid.reportValidity() || !event.submitter) return;
    const remove = event.submitter.value === "remove";
    const input = { udid: udid.value };
    if (remove) {
      input.remove = true;
    } else {
      Object.assign(input, Object.fromEntries(new FormData(form)));
      if (route === "wda-managed") {
        if (input.startupTimeoutMs) input.startupTimeoutMs = Number(input.startupTimeoutMs);
        else delete input.startupTimeoutMs;
      }
    }
    perform(event.submitter, async () => {
      await local(route, input);
      await status();
      form.reset();
      message(label + (remove ? "已移除。" : "已保存。"));
    });
  });
}

async function refreshDevices(connectionMessage = "") {
  const list = byId("device-list");
  list.replaceChildren();
  list.hidden = true;
  const { devices, warnings = [] } = await local("devices");
  list.hidden = devices.length === 0;
  for (const device of devices) {
    const row = document.createElement("li");
    const readiness = { unverified: "待验证", ready: "可用", unauthorized: "待授权", offline: "离线", "setup-required": "待准备", blocked: "待处理" };
    row.textContent = [device.name || device.model || device.id, device.platform, device.connection, readiness[device.readiness]].filter(Boolean).join(" · ");
    if (device.platform === "ios" && device.connection === "connected" &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{16})$/i.test(device.connectionId || "")) {
      const choose = document.createElement("button");
      choose.type = "button";
      choose.textContent = "使用 " + device.connectionId.slice(-6) + " 配置 WDA";
      choose.addEventListener("click", () => {
        const field = byId("wda-udid");
        byId("iphone-setup").open = true;
        field.value = device.connectionId;
        if (field.disabled) {
          message("已填入这台 iPhone 的 UDID。停止执行器后可保存 WDA 配置。");
        } else {
          field.focus();
        }
      });
      row.append(" ", choose);
    }
    list.append(row);
  }
  if (warnings.length) {
    message(connectionMessage + warnings.join(" "), true);
  } else {
    message(connectionMessage + (devices.length === 0 ? "尚未发现已连接设备。" : "设备列表已刷新。"));
  }
}

byId("refresh-devices").addEventListener("click", (event) => perform(event.currentTarget, () => refreshDevices()));

byId("login").addEventListener("click", (event) => perform(event.currentTarget, async () => {
  ++loginRevision;
  const enabled = currentLogin !== "enabled" && currentLogin !== "approval-required";
  const result = await local("login", { enabled });
  loginState(result.login);
}));
byId("login-settings").addEventListener("click", (event) => perform(event.currentTarget, async () => {
  await local("login-settings", {});
}));
byId("authorize").addEventListener("click", (event) => perform(event.currentTarget, async () => {
  await local("notifications", {});
  message("请确认 macOS 通知提示，或在系统设置中查看花火 Runner 的通知权限。");
}));
byId("notify").addEventListener("click", (event) => perform(event.currentTarget, async () => {
  await local("test-notification", {});
  message("已请求测试通知。若未出现，请检查 macOS 通知权限。");
}));

function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  pollTimer = setTimeout(async () => {
    try {
      if (!document.hidden && pending.size === 0) {
        await status(false);
        if (currentLogin === "approval-required") await refreshLogin();
      }
    } finally {
      schedulePoll();
    }
  }, 2000);
}

window.addEventListener("focus", refreshLogin);
document.addEventListener("visibilitychange", () => {
  refreshLogin();
  schedulePoll();
});
status().catch((error) => message(error.message, true)).finally(schedulePoll);
