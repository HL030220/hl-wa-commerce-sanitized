import { defaultCloseReason } from "./handoffs.ts";

// 消息区使用消息 ID 恢复阅读位置，包括接口移除最旧消息的情况。
export const adminUi = (passwordEnabled: boolean) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>WhatsApp Support Console</title>
<style>
:root {
  font: 15px system-ui, sans-serif;
  color: #17302a;
  background: #f3f7f5;
}
* {
  box-sizing: border-box;
}
body {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  min-height: 480px;
  margin: 0;
}
header, main {
  width: 100%;
  max-width: 1280px;
  margin: 0 auto;
  padding: 18px;
}
header {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  padding-block: 12px;
}
h1 {
  font-size: 22px;
  margin: 0 auto 0 0;
}
#signIn {
  flex-basis: 100%;
}
.credentials {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 10px 0;
}
.credentials[hidden] {
  display: none;
}
.credentials input {
  min-width: 0;
  max-width: 100%;
}
input, select, textarea, button {
  font: inherit;
  padding: 9px;
  border: 1px solid #b8cbc2;
  border-radius: 7px;
}
button {
  cursor: pointer;
  background: white;
  color: #174f3a;
}
button:disabled {
  opacity: .5;
  cursor: not-allowed;
}
.primary {
  background: #16845b;
  color: white;
  border-color: #16845b;
}
main {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding-top: 0;
}
.tabs {
  display: flex;
  gap: 8px;
}
.active {
  background: #174f3a;
  color: white;
}
.layout {
  display: grid;
  grid-template-columns: minmax(230px,320px) minmax(0,1fr);
  grid-template-rows: auto minmax(0,1fr);
  gap: 12px 14px;
  flex: 1;
  min-height: 0;
}
.layout[hidden] {
  display: none;
}
.panel {
  background: white;
  border: 1px solid #d8e5de;
  border-radius: 10px;
  padding: 14px;
  min-width: 0;
}
.queue {
  display: flex;
  flex-direction: column;
}
#detail {
  grid-area: 1 / 2 / 3 / 3;
  overflow: auto;
}
.toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.list {
  display: grid;
  gap: 8px;
  overflow: auto;
}
.item {
  display: block;
  text-align: left;
  width: 100%;
  white-space: pre-wrap;
}
.item.selected {
  border-color: #16845b;
  background: #ebf8f1;
}
.muted {
  color: #62776c;
}
.chat {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  height: 100%;
  min-height: 280px;
}
.chat .toolbar {
  align-self: stretch;
  margin-bottom: 0;
}
.support-note {
  width: 100%;
  padding: 4px 10px;
  border: 1px solid #e5d6a2;
  border-radius: 8px;
  background: #fff8df;
}
.support-note .toolbar {
  justify-content: space-between;
}
.support-note .support-note-actions {
  justify-content: flex-end;
}
.support-note .toolbar button {
  padding: 4px 8px;
}
.support-note-text {
  max-height: 5em;
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.support-note form[hidden] {
  display: none;
}
.support-note textarea {
  min-height: 54px;
}
.messages {
  flex: 1;
  width: 100%;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  background: #f6f9f7;
  padding: 10px;
  border-radius: 8px;
}
.chat details {
  max-width: 100%;
}
.chat-audit {
  max-height: min(120px, 16dvh);
  overflow: auto;
  overflow-wrap: anywhere;
}
.bubble {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 8px 0;
  padding: 10px;
  border-radius: 8px;
  background: white;
  border: 1px solid #dce8e1;
}
.bubble.outbound {
  margin-left: 12%;
  background: #e5f7ed;
}
.warning {
  color: #a33b16;
  font-weight: 600;
}
textarea {
  width: 100%;
  min-height: 80px;
  resize: vertical;
}
label {
  display: inline-flex;
  gap: 6px;
  align-items: center;
}
#feedback {
  color: #a33b16;
}
#feedback:not(:empty) {
  margin-bottom: 8px;
}
form {
  display: grid;
  gap: 8px;
}
form label {
  display: grid;
}
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
@media(max-width: 700px) {
  body {
    height: auto;
  }
  .layout {
    display: flex;
    flex-direction: column;
  }
  .list {
    max-height: 24dvh;
  }
  .chat {
    height: max(420px, 70dvh);
  }
}
</style>
</head>
<body>
  <header>
    <h1>WhatsApp Support Console</h1>
    <button id="logout" hidden>Sign out</button>
    <section id="signIn" aria-label="Sign in">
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
  </header>
  <main>
    <div id="feedback" role="status" aria-live="polite"></div>
    <div id="workspace" class="layout" hidden>
      <div class="tabs">
        <button id="handoffTab" class="active">Human Handoffs</button>
        <button id="notificationTab">Notifications &amp; Retries</button>
      </div>
      <section class="panel queue">
        <div class="toolbar">
          <select id="filter" aria-label="Filter by status"></select>
          <label><input id="auto" type="checkbox" checked>Auto-refresh every 4s</label>
          <button id="refresh">Refresh</button>
        </div>
        <div id="list" class="list"></div>
      </section>
      <section id="detail" class="panel">
        <p class="muted">Select a record to view details</p>
      </section>
    </div>
  </main>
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
  ai_reply: "AI Reply",
  handoff_confirmation: "Handoff Confirmation",
  agent_reply: "Agent Reply"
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
    const query = filter === "all" && tab === "notification" ? "" : "?status=" + encodeURIComponent(filter);
    const [list, detail] = await Promise.all([
      request(resource + query),
      selected ? request(resource + "/" + encodeURIComponent(selected)) : null
    ]);
    if (generation !== state.generation || state.busy || tab !== state.tab || selected !== state.selected)
      return;
    renderList(tab === "handoff" ? list.handoffs : list.notifications);
    if (detail && tab === "handoff") renderHandoff(detail, latest);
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
  $("detail").replaceChildren(node("p", loading ? "Loading…" : "Select a record to view details", "muted"));
}
function renderList(items) {
  const container = $("list");
  const existing = new Map([...container.querySelectorAll("button")].map(item => [item.dataset.id, item]));
  if (!items.length) {
    if (!container.firstElementChild || existing.size)
      container.replaceChildren(node("div", "No records found", "muted"));
    return;
  }
  items.forEach((item, index) => {
    let text;
    if (state.tab === "handoff") {
      text = [
        item.provider === "meta_cloud" ? "Meta" : item.provider === "evolution" ? "Evolution" : value(item.provider),
        value(item.recipient_hint) || "Number unavailable",
        reasons[item.reason] || value(item.reason),
        item.status === "open" ? "Waiting " + waiting(item.opened_at) : "Closed",
        item.has_support_note ? "Internal note" : "",
        value(item.last_message_preview)
      ].filter(Boolean).join(" · ");
    } else {
      text = [value(item.kind), value(item.status), value(item.provider), value(item.order_ref),
        value(item.last_error_code), stamp(item.created_at)].filter(Boolean).join(" · ");
    }
    let entry = existing.get(item.id);
    if (!entry) {
      entry = button(text, () => {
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
    if (entry.textContent !== text) entry.textContent = text;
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
function createChat(id) {
  const root = node("div", undefined, "chat");
  const heading = line(root);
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
  }, "primary");
  const noteHeaderActions = node("div", undefined, "toolbar support-note-actions");
  noteHeaderActions.append(editNote, close);
  noteHeader.append(node("strong", "Internal note"), noteHeaderActions);
  note.append(noteHeader, noteText, noteAuthor, noteForm);
  const stream = node("div", undefined, "messages");
  stream.tabIndex = 0;
  stream.setAttribute("aria-label", "Conversation messages");
  const audit = node("details");
  const auditEntries = node("div", undefined, "chat-audit");
  audit.append(node("summary", "Audit log"), auditEntries);
  const reply = node("textarea");
  reply.placeholder = "Type a reply; press Ctrl+Enter to send";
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
    if (e.ctrlKey && e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });
  root.append(note, stream, audit, reply, send);
  $("detail").replaceChildren(root);
  return { id, heading, close, stream, auditEntries, reply, send, updateNote, messages: "", audit: "" };
}
function renderHandoff(data, latest) {
  if (!chat || chat.id !== data.id) {
    chat = createChat(data.id);
    latest = true;
  }
  const provider = data.provider === "meta_cloud" ? "Meta" : data.provider === "evolution" ? "Evolution" : value(data.provider);
  chat.heading.textContent = [provider, reasons[data.reason] || value(data.reason), value(data.status)].join(" · ");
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
  const anchor = follow ? null : [...stream.children].find(bubble => bubble.getBoundingClientRect().bottom > streamTop);
  const anchorOffset = anchor?.getBoundingClientRect().top;
  let restoredAnchor;
  stream.replaceChildren(...[...messages].reverse().map(m => {
    const b = node("div", undefined, "bubble " + value(m.direction));
    b.dataset.id = m.direction + ":" + m.id;
    if (b.dataset.id === anchor?.dataset.id) restoredAnchor = b;
    line(b, (labels[m.direction === "inbound" ? "inbound" : m.kind] || value(m.kind)) + " · " + stamp(m.at) + " · " + value(m.status), "muted");
    line(b, value(m.text));
    if (m.last_error_code)
      line(b, m.last_error_code === "outside_customer_service_window" ? "Outside Meta 24-hour customer service window; wait for a new customer message before replying" : value(m.last_error_code), "warning");
    return b;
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
