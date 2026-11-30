import { defaultCloseReason } from "./handoffs.ts";

// 消息区使用消息 ID 恢复阅读位置，包括接口移除最旧消息的情况。
// 视觉样式参考 Damir Sokolovsky 的 unslop（@heydamir，CC BY 4.0）。
export const adminUi = (passwordEnabled: boolean, telegramEnabled = false) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>HL Support Console</title>
<style>
:root {
  font: 14px/1.5 "Segoe UI Variable Text","Segoe UI",sans-serif;
  color: #222825;
  background: #f5f6f4;
  font-variant-numeric: tabular-nums;
  --muted: #626a64;
  --border: #e1e5df;
  --accent: #215741;
  --green: #e9f2eb;
}
* { box-sizing: border-box; }
[hidden] { display: none!important; }
body {
  margin: 0;
  min-width: 0;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
}
.topbar {
  height: 68px;
  min-height: 68px;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 32px;
  background: #fff;
  border-bottom: 1px solid var(--border);
}
.mark {
  display: grid;
  place-items: center;
  background: #213d32;
  color: white;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 600;
}
h1,h2,p { margin: 0; }
h1 {
  font-size: 16px;
  font-weight: 600;
}
.topbar h1 { margin-right: auto; }
main {
  width: 100%;
  max-width: 1600px;
  margin-inline: auto;
  padding: 24px 32px;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}
.workspace {
  display: grid;
  grid-template-columns: 348px minmax(0,1fr);
  grid-template-rows: 44px minmax(0,1fr);
  gap: 0;
  flex: 1;
  min-height: 0;
}
.tabs {
  grid-column: 1/-1;
  display: flex;
  gap: 24px;
  align-items: stretch;
  position: relative;
  z-index: 1;
}
.tabs button {
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  padding: 0 4px;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.tabs button.active {
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.layout-panel {
  min-width: 0;
  min-height: 0;
  background: white;
  border: 1px solid var(--border);
}
.queue {
  border-radius: 12px 0 0 12px;
  background: #fcfcfb;
  display: flex;
  flex-direction: column;
}
#detail {
  border-left: 0;
  border-radius: 0 12px 12px 0;
  overflow: auto;
}
button,input,select,textarea {
  font: inherit;
  color: inherit;
}
button,select {
  padding: 0 12px;
  height: 36px;
  border: 1px solid #dce2db;
  border-radius: 8px;
  background: #fff;
}
button {
  cursor: pointer;
  transition: background-color 120ms ease-out,border-color 120ms ease-out;
}
button:hover { background: #f2f4f1; }
button:disabled {
  opacity: .55;
  cursor: not-allowed;
}
button.primary {
  color: #fff;
  background: var(--accent);
  border-color: var(--accent);
}
button.primary:hover { background: #174532; }
:focus-visible {
  outline: 2px solid #36785b;
  outline-offset: 2px;
}
.icon {
  display: inline-block;
  width: 16px;
  height: 16px;
  vertical-align: -3px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.queue-head {
  padding: 20px 20px 16px;
  border-bottom: 1px solid var(--border);
}
.queue-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.queue-title h2 {
  font-size: 19px;
  font-weight: 600;
}
.queue-count {
  padding: 0 6px;
  border-radius: 4px;
  background: #eef0ed;
  color: #515b53;
  font: 12px/20px "Cascadia Mono",monospace;
}
.list > .muted { padding: 12px; }
.toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.status-filter { min-width: 92px; }
.auto-label {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.auto-label input {
  margin: 0;
  accent-color: var(--accent);
}
.refresh {
  width: 36px;
  padding: 0;
}
.list {
  padding: 8px 12px;
  overflow: auto;
  min-height: 0;
}
.item {
  height: auto;
  min-height: 88px;
  width: 100%;
  text-align: left;
  border-color: transparent;
  background: transparent;
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 2px 8px;
  align-content: center;
  padding: 8px 12px;
}
.item + .item { margin-top: 4px; }
.item.selected {
  background: #eaf1eb;
  border-color: #d8e5db;
  box-shadow: inset 3px 0 var(--accent);
}
.item-title {
  font-size: 14px;
  font-weight: 600;
}
.item-time {
  align-self: center;
  font-size: 12px;
  color: var(--muted);
}
.item-context,.item-preview {
  grid-column: 1/-1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-context {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.item-context .icon { width: 16px; }
.item-preview {
  color: #515b53;
  font-size: 13px;
}
.muted { color: var(--muted); }
.empty-detail { margin: 24px; }
.chat {
  height: 100%;
  min-height: 560px;
  display: flex;
  flex-direction: column;
}
.conversation-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 76px;
  padding: 12px 24px;
  border-bottom: 1px solid var(--border);
}
.conversation-title {
  font-size: 20px;
  font-weight: 600;
}
.conversation-meta {
  color: var(--muted);
  font-size: 13px;
  margin-top: 2px;
}
.conversation-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.takeover-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--accent);
  background: var(--green);
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
}
.takeover-status.closed {
  background: #eef0ed;
  color: var(--muted);
}
.takeover-status::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.support-note {
  margin: 12px 24px 0;
  padding: 8px 12px 10px;
  background: #f8f5eb;
  border: 1px solid #ebe3cd;
  border-left: 3px solid #ad8750;
  border-radius: 8px;
}
.support-note .toolbar { justify-content: space-between; }
.note-heading {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  font-weight: 600;
  color: #594827;
}
.support-note .toolbar button {
  height: 28px;
  padding: 0 8px;
}
.support-note .toolbar button:not(.primary) { background: #fffdf7; }
.support-note-text {
  max-height: 2em;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: #403b32;
}
.support-note small { font-size: 12px; }
.support-note textarea { height: 68px; }
.support-note form { margin-top: 8px; }
.messages {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  background: #f7f8f6;
  margin-top: 12px;
  padding: 12px 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  border-block: 1px solid var(--border);
}
.date-rule,.event-rule {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--muted);
  font-size: 12px;
}
.date-rule::before,.date-rule::after,.event-rule::before,.event-rule::after {
  content: "";
  height: 1px;
  flex: 1;
  background: var(--border);
}
.event-rule {
  color: var(--accent);
  margin: 0 0 8px;
  width: 100%;
  font-weight: 600;
}
.event-rule::before,.event-rule::after { background: #d5e3d8; }
.bubble {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: min(80%,600px);
  align-self: flex-start;
  flex: none;
}
.bubble.outbound { align-self: flex-end; }
.bubble.handoff-event {
  max-width: none;
  width: 100%;
  align-self: stretch;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.bubble.handoff-event .message-card {
  max-width: 560px;
  background: #fff;
}
.message-card {
  border: 1px solid var(--border);
  border-radius: 4px 10px 10px 10px;
  padding: 8px 12px;
  background: white;
}
.outbound .message-card {
  background: #eaf2ec;
  border-color: #dce8dd;
  border-radius: 10px 4px 10px 10px;
}
.message-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 2px;
  font-size: 12px;
  color: var(--muted);
}
.message-meta strong {
  font-weight: 600;
  color: #37433a;
}
.delivery-receipt { color: #315942; }
.warning,#feedback { color: #8e3a24; }
#feedback:not(:empty) { padding: 0 0 8px; }
.chat details {
  margin: 8px 24px;
  color: #515b53;
  font-size: 13px;
}
summary { cursor: pointer; }
.chat-audit {
  max-height: 88px;
  overflow: auto;
  overflow-wrap: anywhere;
}
.composer {
  padding: 8px 24px 16px;
  background: #fff;
  border-radius: 0 0 12px 0;
}
.composer textarea,textarea {
  display: block;
  width: 100%;
  min-height: 68px;
  resize: vertical;
  border: 1px solid #dce2db;
  border-radius: 8px;
  background: #fff;
  padding: 8px 12px;
}
.composer-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
  color: var(--muted);
  font-size: 12px;
}
.composer-actions button {
  font-size: 14px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
kbd {
  font: 11px "Cascadia Mono",monospace;
  background: #f4f5f3;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 2px 4px;
}
form {
  display: grid;
  gap: 8px;
}
form label { display: grid; }
.credentials {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.credentials input {
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
#signIn {
  width: calc(100% - 32px);
  max-width: 400px;
  margin: 64px auto 0;
  padding: 24px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 12px;
}
#signIn h2 {
  font-size: 22px;
  font-weight: 600;
  margin-bottom: 16px;
}
#signIn .credentials {
  display: grid;
  gap: 12px;
}
#signIn .credentials[hidden] { display: none; }
#signIn .credentials input {
  min-width: 0;
  height: 40px;
}
body:has(#signIn:not([hidden])) #feedback {
  width: 100%;
  max-width: 400px;
  margin-inline: auto;
}
#detail:has(> :first-child:not(.chat):not(.empty-detail)) { padding: 20px; }
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
@media (min-width: 761px) {
  body {
    height: 100dvh;
    min-height: 680px;
  }
}
@media (min-width: 761px) and (max-height: 780px) {
  .topbar {
    height: 60px;
    min-height: 60px;
  }
  main { padding-block: 12px; }
  .chat { min-height: 480px; }
  .conversation-head { min-height: 64px; }
  .composer textarea { min-height: 60px; }
}
@media (min-width: 761px) {
  .workspace:has(.chat) .tabs {
    grid-column: 1;
    gap: 16px;
  }
  .workspace:has(.chat) #detail {
    grid-area: 1 / 2 / 3 / 3;
    position: relative;
    top: -12px;
    height: calc(100% + 12px);
    border-left: 1px solid var(--border);
    border-radius: 12px 12px 12px 0;
  }
  .workspace:has(.chat) .queue {
    grid-area: 2 / 1;
    border-right: 0;
  }
  .chat .conversation-head {
    min-height: 56px;
    padding: 4px 20px;
    background: #e5ebe5;
    border-bottom-color: #cbd5cc;
    border-radius: 11px 11px 0 0;
  }
  .chat .conversation-title { font-size: 18px; }
  .chat .conversation-meta { margin-top: 0; }
  .conversation-actions button { height: 32px; }
  .support-note {
    margin: 8px 20px 0;
    padding: 4px 8px;
  }
  .support-note .toolbar button {
    height: 24px;
    font-size: 12px;
  }
  .support-note-text { font-size: 13px; }
  .support-note small:empty { display: none; }
  .messages {
    margin-top: 8px;
    padding: 12px 20px;
  }
  .chat details { margin: 4px 20px; }
  .composer {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 4px 20px 8px;
  }
  .composer textarea {
    height: 44px;
    min-height: 44px;
  }
  .composer-actions {
    align-self: end;
    justify-content: end;
    margin-top: 0;
    min-height: 44px;
  }
}
@media (max-width: 760px) {
  .topbar {
    padding: 0 16px;
    gap: 8px;
  }
  main { padding: 8px 12px 16px; }
  .workspace {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tabs {
    min-height: 44px;
    gap: 16px;
  }
  .queue,#detail {
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .queue-head { padding: 12px; }
  .list { max-height: 196px; }
  .chat {
    height: auto;
    min-height: 0;
  }
  .conversation-head { padding: 12px; }
  .conversation-title { font-size: 17px; }
  .conversation-head button { font-size: 12px; }
  .support-note { margin-inline: 12px; }
  .messages {
    min-height: 380px;
    padding: 12px;
  }
  .bubble { max-width: 90%; }
  .chat details { margin-inline: 12px; }
  .composer { padding: 8px 12px 12px; }
}
@media (prefers-reduced-motion: reduce) {
  button { transition: none; }
}
</style>
</head>
<body>
  <header class="topbar">
    <span class="mark">HL</span>
    <h1>HL Support Console</h1>
    <button id="logout" hidden>Sign out</button>
  </header>
  <section id="signIn" aria-labelledby="sign-in-title">
      <h2 id="sign-in-title">Sign in</h2>
      ${passwordEnabled ? `<form id="accountLogin" method="post" class="credentials">
        <input id="username" type="text" autocomplete="username" placeholder="Username" aria-label="Username" maxlength="128" required>
        <input id="password" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" maxlength="1024" required>
        <button class="primary" type="submit">Continue</button>
      </form>` : ""}
      <form id="tokenLogin" method="post" class="credentials"${passwordEnabled ? " hidden" : ""}>
        <input id="token" type="password" autocomplete="off" placeholder="Operator token" aria-label="Operator token" required>
        <button class="primary" type="submit">${passwordEnabled ? "Verify token and sign in" : "Sign in with token"}</button>
        ${passwordEnabled ? '<button id="backToAccount" type="button">Back</button>' : ""}
      </form>
  </section>
  <main>
    <div id="feedback" role="status" aria-live="polite"></div>
    <div id="workspace" class="workspace" hidden>
      <div class="tabs">
        <button id="handoffTab" class="active"><svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2"/><path d="M3 11h4l1.5 2h3l1.5-2h4"/></svg>Human handoffs</button>
        <button id="notificationTab"><svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M8 16a2 2 0 0 0 4 0m-8-2h12l-2-3V8a4 4 0 1 0-8 0v3z"/></svg>Notifications &amp; retries</button>
      </div>
      <section class="layout-panel queue">
        <div class="queue-head">
          <div class="queue-title">
            <h2 id="queue-title">Handoff queue</h2>
            <span id="queue-count" class="queue-count"></span>
          </div>
          <div class="toolbar">
            <select class="status-filter" id="filter" aria-label="Filter by status"></select>
            <select id="channelFilter" aria-label="Filter by channel"${telegramEnabled ? "" : " hidden"}><option value="all">All channels</option><option value="whatsapp">WhatsApp</option><option value="telegram_bot">Telegram</option></select>
            <label class="auto-label"><input id="auto" type="checkbox" checked>Auto-refresh · 4s</label>
            <button class="refresh" id="refresh" aria-label="Refresh" title="Refresh">
              <svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M16 8a6 6 0 1 0 .1 4m-.1-8v4h-4"/></svg>
            </button>
          </div>
        </div>
        <div id="list" class="list"></div>
      </section>
      <section id="detail" class="layout-panel">
        <p class="muted empty-detail">Select a record to view details</p>
      </section>
    </div>
  </main>
  <template id="note-icon">
    <svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="3" width="12" height="14" rx="2"/><path d="M7 8h6m-6 4h4"/></svg>
  </template>
  <template id="send-icon">
    <svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m3 9 14-6-5 14-2.5-6zm6.5 2L17 3"/></svg>
  </template>
<script type="module">
const $ = id => document.getElementById(id);
const tokenStorage = "wa_operator_token";
const sessionStorageKey = "wa_operator_session";
const supportPage = "/admin/whatsapp/ui";
const accountForm = $("accountLogin");
let challenge = "";
let pendingRefresh = null;
let chat = null;
const state = {
  tab: "handoff", selected: null, generation: 0, busy: false
};
const telegramEnabled = ${telegramEnabled};
const reasons = {
  order_unavailable: "Repeated order lookup failures",
  refund: "Refund request",
  refund_request: "Refund request",
  complaint: "Complaint",
  human_requested: "Customer requested human agent",
  ai_handoff: "AI handoff",
  order_lookup_error: "Order lookup service error"
};
const labels = {
  inbound: "Customer",
  ai_reply: "AI reply",
  handoff_confirmation: "Handoff confirmation",
  agent_reply: "Support agent"
};
function node(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined)
    e.textContent = String(text);
  if (cls)
    e.className = cls;
  return e;
}
function line(parent, text, cls) {
  const e = node("div", text, cls);
  parent.append(e);
  return e;
}
function value(v) {
  return v == null ? "" : String(v);
}
function stamp(v) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? value(v) : d.toLocaleString("en-MY", {
    timeZone: "Asia/Kuala_Lumpur"
  });
}
function waiting(v) {
  const n = Math.max(0, Math.floor((Date.now() - new Date(v).getTime()) / 60000));
  if (!Number.isFinite(n))
    return "unknown";
  if (n < 60)
    return n + (n === 1 ? " min" : " mins");
  const hrs = Math.floor(n / 60);
  const mins = n % 60;
  return hrs + (hrs === 1 ? " hr " : " hrs ") + mins + (mins === 1 ? " min" : " mins");
}
function feedback(text) {
  $("feedback").textContent = text;
}
function token() {
  return sessionStorage.getItem(accountForm ? sessionStorageKey : tokenStorage) || "";
}
function updateSignIn() {
  const signedIn = Boolean(token());
  $("signIn").hidden = signedIn;
  $("logout").hidden = !signedIn;
  $("workspace").hidden = !signedIn;
  if (accountForm) {
    accountForm.hidden = Boolean(challenge);
    $("tokenLogin").hidden = !challenge;
  }
}
function resetSignIn() {
  challenge = "";
  sessionStorage.removeItem(tokenStorage);
  sessionStorage.removeItem(sessionStorageKey);
  $("token").value = "";
  $("auto").checked = true;
  state.selected = null;
  ++state.generation;
  $("list").replaceChildren();
  resetDetail();
  updateSignIn();
}
async function request(path, body) {
  const currentToken = token();
  if (!currentToken)
    throw new Error("Please sign in first");
  const headers = {
    authorization: "Bearer " + currentToken
  };
  if (body) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = crypto.randomUUID();
  }
  const response = await fetch(path, {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && currentToken === token()) {
    resetSignIn();
    feedback("Your session is invalid or has expired. Please sign in again.");
  }
  if (!response.ok)
    throw new Error(value(data.error) || ("Request failed: " + response.status));
  return data;
}
function setBusy(on) {
  state.busy = on;
  document.querySelectorAll("button, select, textarea, input").forEach(e => {
    if (on) {
      e.dataset.wasDisabled = String(e.disabled);
      e.disabled = true;
    } else {
      e.disabled = e.dataset.wasDisabled === "true";
      delete e.dataset.wasDisabled;
    }
  });
}
function options() {
  const pairs = state.tab === "handoff"
    ? [["open", "Open"], ["closed", "Closed"], ["all", "All"]]
    : [["failed", "Failed"], ["unknown", "Unknown"], ["pending", "Pending"],
      ["accepted", "Accepted"], ["delivered", "Delivered"], ["all", "All"]];
  $("filter").replaceChildren(...pairs.map(([v, t]) => {
    const o = node("option", t);
    o.value = v;
    return o;
  }));
}
function base() {
  return "/admin/whatsapp/" + (state.tab === "handoff" ? "handoffs" : "notifications");
}
async function refresh({ latest = false, forceDetail = false, background = false } = {}) {
  if (state.busy || !token() || (background && pendingRefresh === state.generation))
    return;
  const generation = ++state.generation, tab = state.tab, selected = state.selected, resource = base();
  pendingRefresh = generation;
  try {
    const filter = $("filter").value;
    const params = new URLSearchParams();
    if (filter !== "all" || tab === "handoff") params.set("status", filter);
    const channel = $("channelFilter").value;
    if (telegramEnabled && channel !== "all") params.set(tab === "handoff" ? "channel" : "provider", channel);
    const query = params.size ? "?" + params.toString() : "";
    const [list, detail] = await Promise.all([
      request(resource + query),
      selected ? request(resource + "/" + encodeURIComponent(selected)) : null
    ]);
    if (generation !== state.generation || state.busy || tab !== state.tab || selected !== state.selected)
      return;
    renderList(tab === "handoff" ? list.handoffs : list.notifications);
    if (detail && tab === "handoff") renderHandoff(detail, latest, list.handoffs.find(item => item.id === selected)?.recipient_hint);
    if (detail && tab === "notification" && (forceDetail || !editingNotification()))
      renderNotification(detail);
    if ($("feedback").textContent.startsWith("Failed to load:")) feedback("");
  }
  catch (e) {
    if (generation === state.generation)
      feedback("Failed to load: " + e.message);
  }
  finally {
    if (pendingRefresh === generation) pendingRefresh = null;
  }
}
function editingNotification() {
  const detail = $("detail");
  return detail.contains(document.activeElement) || [...detail.querySelectorAll("textarea, input")].some(e => e.value.trim());
}
function resetDetail(loading = false) {
  chat = null;
  $("detail").replaceChildren(node("p", loading ? "Loading…" : "Select a record to view details", "muted empty-detail"));
}
function renderList(items) {
  const container = $("list");
  $("queue-count").textContent = items.length;
  const existing = new Map([...container.querySelectorAll("button")].map(item => [item.dataset.id, item]));
  if (!items.length) {
    if (!container.firstElementChild || existing.size)
      container.replaceChildren(node("div", "No records found", "muted"));
    return;
  }
  items.forEach((item, index) => {
    const handoff = state.tab === "handoff";
    const text = handoff ? [
      item.recipient_hint || "Number unavailable",
      item.status === "open" ? waiting(item.opened_at) : "Closed",
      [providerName(item.provider), reasons[item.reason] || value(item.reason)].filter(Boolean).join(" · "),
      value(item.last_message_preview),
      Boolean(item.has_support_note)
    ] : [value(item.kind), value(item.status), value(item.provider), value(item.order_ref),
      value(item.last_error_code), stamp(item.created_at)];
    const snapshot = JSON.stringify(text);
    let entry = existing.get(item.id);
    if (!entry) {
      entry = button("", () => {
        if (item.id === state.selected) {
          void refresh({ latest: true });
          return;
        }
        state.selected = item.id;
        resetDetail(true);
        void refresh();
      }, "item");
      entry.dataset.id = item.id;
    }
    if (entry.dataset.text !== snapshot) {
      entry.dataset.text = snapshot;
      if (handoff) {
        const [number, wait, contextLabel, preview, hasNote] = text;
        const context = node("span", contextLabel, "item-context");
        if (hasNote) {
          const noteMark = node("span");
          noteMark.title = "Internal note";
          noteMark.setAttribute("aria-label", "Internal note");
          noteMark.setAttribute("role", "img");
          noteMark.append($("note-icon").content.cloneNode(true));
          context.append(noteMark);
        }
        entry.replaceChildren(
          node("span", number, "item-title"),
          node("span", wait, "item-time"),
          context,
          node("span", preview, "item-preview")
        );
      } else entry.textContent = text.filter(Boolean).join(" · ");
    }
    entry.setAttribute("aria-pressed", String(item.id === state.selected));
    entry.classList.toggle("selected", item.id === state.selected);
    const current = container.children[index];
    if (entry !== current) container.insertBefore(entry, current || null);
  });
  while (container.children.length > items.length) container.lastElementChild.remove();
}
function button(text, handler, cls) {
  const b = node("button", text, cls);
  b.type = "button";
  b.addEventListener("click", handler);
  return b;
}
async function action(path, body, success, { latest = true, confirmation = "Action completed" } = {}) {
  if (state.busy)
    return;
  ++state.generation;
  setBusy(true);
  feedback("Processing…");
  let message, succeeded = false;
  try {
    await request(path, body);
    success?.();
    message = confirmation;
    succeeded = true;
  }
  catch (e) {
    message = "Action failed: " + e.message;
  }
  finally {
    setBusy(false);
  }
  await refresh({ latest: succeeded && latest, forceDetail: succeeded });
  feedback(message);
}
function providerName(provider) {
  return provider === "telegram_bot" ? "Telegram" : provider === "meta_cloud" || provider === "evolution" ? "WhatsApp" : value(provider);
}
const formatTime = new Intl.DateTimeFormat("en-MY", {
  timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const formatDate = new Intl.DateTimeFormat("en-MY", {
  timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", year: "numeric"
});
function createChat(id) {
  const root = node("div", undefined, "chat");
  const head = node("div", undefined, "conversation-head");
  const headingGroup = node("div");
  const title = node("h2", undefined, "conversation-title");
  const heading = node("div", undefined, "conversation-meta");
  const status = node("span", undefined, "takeover-status");
  headingGroup.append(title, heading);
  root.append(head);
  const resource = base() + "/" + encodeURIComponent(id);
  const note = node("section", undefined, "support-note");
  note.setAttribute("aria-label", "Internal note");
  const noteHeader = node("div", undefined, "toolbar");
  const noteText = node("div", undefined, "support-note-text");
  const noteAuthor = node("small", undefined, "muted");
  const noteForm = node("form");
  const noteInput = node("textarea");
  noteInput.setAttribute("aria-label", "Internal note for support staff");
  noteInput.rows = 2;
  noteInput.maxLength = 500;
  let savedNote = "", noteAtEditStart = "";
  const editNote = button("Add note", () => {
    noteAtEditStart = savedNote;
    noteInput.value = savedNote;
    noteForm.hidden = false;
    editNote.hidden = true;
    noteInput.focus();
  });
  function endNoteEdit() {
    noteForm.hidden = true;
    editNote.hidden = false;
  }
  endNoteEdit();
  const noteActions = node("div", undefined, "toolbar");
  const saveNote = node("button", "Save note", "primary");
  saveNote.type = "submit";
  noteActions.append(saveNote, button("Cancel", endNoteEdit));
  noteForm.append(noteInput, noteActions);
  noteForm.addEventListener("submit", event => {
    event.preventDefault();
    const supportNote = noteInput.value.trim();
    if (supportNote === noteAtEditStart) {
      endNoteEdit();
      return;
    }
    void action(resource + "/note", { supportNote }, endNoteEdit, {
      latest: false, confirmation: supportNote ? "Internal note saved" : "Internal note cleared"
    });
  });
  function updateNote(data) {
    savedNote = value(data?.text);
    if (noteText.textContent !== savedNote) noteText.textContent = savedNote;
    const author = data ? [data.actor_id, stamp(data.created_at)].filter(Boolean).join(" · ") : "";
    if (noteAuthor.textContent !== author) noteAuthor.textContent = author;
    editNote.textContent = savedNote ? "Edit note" : "Add note";
  }
  const close = button("Unmute & Resume AI", () => {
    const body = { reason: ${JSON.stringify(defaultCloseReason)} };
    if (!noteForm.hidden && noteInput.value.trim() !== noteAtEditStart) body.supportNote = noteInput.value.trim();
    void action(resource + "/close", body, endNoteEdit);
  });
  const noteHeaderActions = node("div", undefined, "toolbar support-note-actions");
  const noteTitle = node("span", undefined, "note-heading");
  noteTitle.append($("note-icon").content.cloneNode(true), "Internal note");
  noteHeaderActions.append(editNote);
  noteHeader.append(noteTitle, noteHeaderActions);
  const controls = node("div", undefined, "conversation-actions");
  controls.append(status, close);
  head.append(headingGroup, controls);
  note.append(noteHeader, noteText, noteAuthor, noteForm);
  const stream = node("div", undefined, "messages");
  stream.tabIndex = 0;
  stream.setAttribute("aria-label", "Conversation messages");
  const audit = node("details");
  const auditEntries = node("div", undefined, "chat-audit");
  audit.append(node("summary", "Audit log"), auditEntries);
  const reply = node("textarea");
  reply.placeholder = "Write a WhatsApp reply";
  reply.setAttribute("aria-label", "WhatsApp reply");
  reply.maxLength = 4000;
  const send = button("Send reply", submit, "primary");
  function submit() {
    const text = reply.value.trim();
    if (!text) {
      feedback("Please enter a reply message");
      return;
    }
    void action(resource + "/reply", {
      text, reason: "Manual agent reply via support console"
    }, () => { reply.value = ""; });
  }
  reply.addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      reply.setRangeText("\\n", reply.selectionStart, reply.selectionEnd, "end");
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !send.disabled) submit();
    }
  });
  const composer = node("div", undefined, "composer");
  const actions = node("div", undefined, "composer-actions");
  send.append($("send-icon").content.cloneNode(true));
  actions.append(send);
  composer.append(reply, actions);
  root.append(note, stream, audit, composer);
  $("detail").replaceChildren(root);
  return { id, heading, title, status, close, stream, auditEntries, reply, send, updateNote, messages: "", audit: "" };
}
function renderHandoff(data, latest, recipientHint) {
  if (!chat || chat.id !== data.id) {
    chat = createChat(data.id);
    latest = true;
  }
  const provider = providerName(data.provider);
  if (recipientHint || !chat.title.textContent)
    chat.title.textContent = provider + " " + (recipientHint || "conversation");
  chat.heading.textContent = [provider, reasons[data.reason] || value(data.reason)].join(" · ");
  chat.status.textContent = data.status === "open" ? "AI paused" : "Closed";
  chat.status.classList.toggle("closed", data.status !== "open");
  chat.close.disabled = chat.reply.disabled = chat.send.disabled = data.status !== "open";
  chat.updateNote(data.support_note);
  const audit = data.audit || [];
  const auditSnapshot = JSON.stringify(audit);
  if (auditSnapshot !== chat.audit) {
    chat.audit = auditSnapshot;
    chat.auditEntries.replaceChildren(...audit.map(a => node("div", [stamp(a.created_at), a.actor_id, a.action, a.reason].map(value).join(" · "))));
  }
  updateMessages(data.messages || [], latest);
}
function updateMessages(messages, latest) {
  const { stream } = chat;
  const snapshot = JSON.stringify(messages);
  if (snapshot === chat.messages) {
    if (latest) stream.scrollTop = stream.scrollHeight;
    return;
  }
  chat.messages = snapshot;
  const previousScroll = stream.scrollTop;
  const streamTop = stream.getBoundingClientRect().top;
  const follow = latest || stream.scrollHeight - stream.clientHeight - previousScroll <= 48;
  const anchor = follow ? null : [...stream.querySelectorAll(".bubble")].find(bubble => bubble.getBoundingClientRect().bottom > streamTop);
  const anchorOffset = anchor?.getBoundingClientRect().top;
  let restoredAnchor;
  const ordered = [...messages].reverse();
  let lastDate;
  stream.replaceChildren(...ordered.flatMap(m => {
    const date = formatDate.format(new Date(m.at));
    const divider = date !== lastDate ? node("div", date, "date-rule") : null;
    lastDate = date;
    const b = node("div", undefined, "bubble " + value(m.direction));
    b.dataset.id = m.direction + ":" + m.id;
    if (b.dataset.id === anchor?.dataset.id) restoredAnchor = b;
    const handoff = m.kind === "handoff_confirmation";
    if (handoff) {
      b.classList.add("handoff-event");
      b.append(node("div", "Handed to human support · AI paused", "event-rule"));
    }
    const card = node("div", undefined, "message-card");
    const meta = node("div", undefined, "message-meta");
    const label = labels[m.direction === "inbound" ? "inbound" : m.kind] || value(m.kind);
    meta.append(node("strong", label), node("time", formatTime.format(new Date(m.at))));
    if (m.status) meta.append(node("span", value(m.status), m.status === "delivered" || m.status === "read" ? "delivery-receipt" : "muted"));
    card.append(meta, node("div", value(m.text)));
    if (m.last_error_code)
      line(card, m.last_error_code === "outside_customer_service_window" ? "Outside Meta 24-hour customer service window; wait for a new customer message before replying" : value(m.last_error_code), "warning");
    b.append(card);
    return divider ? [divider, b] : [b];
  }));
  if (follow) stream.scrollTop = stream.scrollHeight;
  else if (restoredAnchor) stream.scrollTop += restoredAnchor.getBoundingClientRect().top - anchorOffset;
  else stream.scrollTop = 0;
}
function renderNotification(data) {
  const root = $("detail");
  root.replaceChildren();
  line(root, [data.kind, data.status, data.provider, data.order_ref].map(value).join(" · "));
  line(root, "Error: " + (value(data.last_error_code) || "None"));
  if (data.status === "failed" && data.retryable)
    root.append(button("Retry delivery", () => void action(base() + "/" + data.id + "/retry", {
      reason: "Operator retried failed notification via support console"
    }), "primary"));
  if (data.status === "unknown") {
    const form = node("form");
    const heading = node("h3", "Resolve unknown status");
    form.append(heading);
    function field(label, el) {
      const l = node("label", label);
      l.append(el);
      form.append(l);
      return el;
    }
    const outcome = field("Resolution outcome", node("select"));
    [["accepted", "Accepted"], ["delivered", "Delivered"], ["not_sent", "Not sent"], ["not_delivered", "Not delivered"]].forEach(([v, t]) => {
      const o = node("option", t);
      o.value = v;
      outcome.append(o);
    });
    const source = field("Evidence source", node("select"));
    [["gateway_record", "Gateway record"], ["recipient_verification", "Recipient confirmation (delivered only)"]].forEach(([v, t]) => {
      const o = node("option", t);
      o.value = v;
      source.append(o);
    });
    const reference = field("Evidence reference", node("input"));
    reference.required = true;
    reference.maxLength = 500;
    const attempt = field("Attempt ID", node("input"));
    attempt.required = true;
    attempt.value = value(data.active_attempt_id);
    const providerId = field("Provider message ID (required depending on outcome)", node("input"));
    providerId.maxLength = 255;
    const reason = field("Resolution reason", node("input"));
    reason.required = true;
    reason.maxLength = 500;
    const submit = node("button", "Submit resolution", "primary");
    submit.type = "submit";
    form.append(submit);
    form.addEventListener("submit", e => {
      e.preventDefault();
      const evidence = {
        source: source.value, reference: reference.value.trim(), attemptId: attempt.value.trim()
      };
      if (providerId.value.trim())
        evidence.providerMessageId = providerId.value.trim();
      void action(base() + "/" + data.id + "/resolve", {
        outcome: outcome.value, evidence, reason: reason.value.trim()
      });
    });
    root.append(form);
  }
  const attempts = node("details");
  attempts.append(node("summary", "Delivery attempts & audit log"));
  [...(data.attempts || []), ...(data.audit || [])].forEach(a => line(attempts, [a.id || a.actor_id, a.status || a.action, a.error_code || a.reason, a.started_at || a.created_at].map(value).filter(Boolean).join(" · ")));
  root.append(attempts);
}
function switchTab(tab) {
  state.tab = tab;
  $("channelFilter").hidden = !telegramEnabled;
  $("queue-title").textContent = tab === "handoff" ? "Handoff queue" : "Notifications";
  state.selected = null;
  ++state.generation;
  $("handoffTab").classList.toggle("active", tab === "handoff");
  $("notificationTab").classList.toggle("active", tab === "notification");
  options();
  resetDetail();
  void refresh();
}
async function submitSignIn(body, resultKey) {
  const response = await fetch(supportPage, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data[resultKey] !== "string")
    throw new Error(value(data.error) || "Unable to sign in");
  return data[resultKey];
}
$("tokenLogin").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.busy || (accountForm && !challenge)) return;
  const enteredToken = $("token").value.trim();
  if (!enteredToken) {
    feedback("Please enter an operator token first");
    return;
  }
  if (!accountForm) {
    resetSignIn();
    sessionStorage.setItem(tokenStorage, enteredToken);
    updateSignIn();
  } else {
    $("token").value = "";
    setBusy(true);
    feedback("Verifying token…");
    try {
      const session = await submitSignIn({ challenge, operatorToken: enteredToken }, "token");
      resetSignIn();
      sessionStorage.setItem(sessionStorageKey, session);
      updateSignIn();
    } catch (error) {
      resetSignIn();
      feedback(error.message);
    } finally {
      setBusy(false);
    }
  }
  if (token()) {
    feedback("");
    await refresh();
  } else $("password").focus();
});
accountForm?.addEventListener("submit", async event => {
  event.preventDefault();
  if (state.busy) return;
  const username = $("username").value.trim(), password = $("password").value;
  $("password").value = "";
  setBusy(true);
  feedback("Verifying account…");
  try {
    resetSignIn();
    challenge = await submitSignIn({ username, password }, "challenge");
    updateSignIn();
    feedback("Account verified. Enter your operator token.");
  } catch (error) {
    feedback(error.message);
  } finally {
    setBusy(false);
  }
  $(challenge ? "token" : "password").focus();
});
$("backToAccount")?.addEventListener("click", () => {
  resetSignIn();
  feedback("");
  $("password").focus();
});
$("logout").addEventListener("click", async () => {
  if (state.busy) return;
  ++state.generation;
  const session = sessionStorage.getItem(sessionStorageKey);
  if (session) {
    setBusy(true);
    try {
      const response = await fetch(supportPage, {
        method: "DELETE", headers: { authorization: "Bearer " + session }, cache: "no-store"
      });
      if (!response.ok && response.status !== 404)
        throw new Error("Unable to sign out. Please try again.");
    } catch (error) {
      feedback(error.message);
      return;
    } finally {
      setBusy(false);
    }
  }
  resetSignIn();
  feedback("Signed out");
});
$("handoffTab").addEventListener("click", () => switchTab("handoff"));
$("notificationTab").addEventListener("click", () => switchTab("notification"));
$("filter").addEventListener("change", () => {
  state.selected = null;
  ++state.generation;
  resetDetail();
  void refresh();
});
$("channelFilter").addEventListener("change", () => void refresh());
$("refresh").addEventListener("click", () => void refresh({ latest: true }));
setInterval(() => {
  if ($("auto").checked)
    void refresh({ background: true });
}, 4000);
options();
updateSignIn();
if (token())
  void refresh();
</script>
</body>
</html>`;
