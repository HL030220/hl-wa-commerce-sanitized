export const adminUi = `<!doctype html>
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
  margin: 0;
}
header, main {
  max-width: 1280px;
  margin: auto;
  padding: 18px;
}
header {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
h1 {
  font-size: 22px;
  margin: 0 auto 0 0;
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
.tabs {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.active {
  background: #174f3a;
  color: white;
}
.layout {
  display: grid;
  grid-template-columns: minmax(230px,320px) 1fr;
  gap: 14px;
}
.panel {
  background: white;
  border: 1px solid #d8e5de;
  border-radius: 10px;
  padding: 14px;
  min-width: 0;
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
  max-height: 68vh;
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
.messages {
  height: 42vh;
  overflow: auto;
  background: #f6f9f7;
  padding: 10px;
  border-radius: 8px;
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
  min-height: 1.5em;
  color: #a33b16;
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
  .layout {
    grid-template-columns: 1fr;
  }
  .list {
    max-height: 30vh;
  }
}
</style>
</head>
<body>
  <header>
    <h1>WhatsApp Support Console</h1>
    <input id="token" type="password" autocomplete="off" placeholder="Operator token" aria-label="Operator token">
    <button id="login">Sign in</button>
    <button id="logout">Sign out</button>
  </header>
  <main>
    <div class="tabs">
      <button id="handoffTab" class="active">Human Handoffs</button>
      <button id="notificationTab">Notifications &amp; Retries</button>
    </div>
    <div id="feedback" role="status" aria-live="polite"></div>
    <div class="layout">
      <section class="panel">
        <div class="toolbar">
          <select id="filter" aria-label="Filter by status"></select>
          <label><input id="auto" type="checkbox">Auto-refresh every 4s</label>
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
  return sessionStorage.getItem("wa_operator_token") || "";
}
async function request(path, body) {
  if (!token())
    throw new Error("Please enter an operator token first");
  const headers = {
    authorization: "Bearer " + token()
  };
  if (body) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = crypto.randomUUID();
  }
  const response = await fetch(path, {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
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
async function refresh(forceDetail = false) {
  if (state.busy || !token())
    return;
  const generation = ++state.generation, tab = state.tab, selected = state.selected, resource = base();
  try {
    const filter = $("filter").value;
    const query = filter === "all" && tab === "notification" ? "" : "?status=" + encodeURIComponent(filter);
    const list = await request(resource + query);
    if (generation !== state.generation)
      return;
    const detail = selected ? await request(resource + "/" + encodeURIComponent(selected)) : null;
    if (generation !== state.generation || state.busy || tab !== state.tab || selected !== state.selected)
      return;
    const editing = $("detail").contains(document.activeElement) || [...$("detail").querySelectorAll("textarea, input")].some(e => e.value.trim());
    renderList(tab === "handoff" ? list.handoffs : list.notifications);
    if (detail && (forceDetail || !editing))
      renderDetail(detail);
  }
  catch (e) {
    if (generation === state.generation)
      feedback("Failed to load: " + e.message);
  }
}
function renderList(items) {
  const container = $("list");
  container.replaceChildren();
  if (!items.length) {
    line(container, "No records found", "muted");
    return;
  }
  items.forEach(item => {
    let text;
    if (state.tab === "handoff") {
      text = [
        item.provider === "meta_cloud" ? "Meta" : item.provider === "evolution" ? "Evolution" : value(item.provider),
        value(item.recipient_hint) || "Number unavailable",
        reasons[item.reason] || value(item.reason),
        item.status === "open" ? "Waiting " + waiting(item.opened_at) : "Closed",
        value(item.last_message_preview)
      ].filter(Boolean).join(" · ");
    } else {
      text = [value(item.kind), value(item.status), value(item.provider), value(item.order_ref),
        value(item.last_error_code), stamp(item.created_at)].filter(Boolean).join(" · ");
    }
    const button = node("button", text, "item" + (item.id === state.selected ? " selected" : ""));
    button.addEventListener("click", () => {
      state.selected = item.id;
      ++state.generation;
      $("detail").replaceChildren(node("p", "Loading…"));
      void refresh();
    });
    container.append(button);
  });
}
function button(text, handler, cls) {
  const b = node("button", text, cls);
  b.type = "button";
  b.addEventListener("click", handler);
  return b;
}
async function action(path, body, success) {
  if (state.busy)
    return;
  ++state.generation;
  setBusy(true);
  feedback("Processing…");
  let message, succeeded = false;
  try {
    await request(path, body);
    success?.();
    message = "Action completed";
    succeeded = true;
  }
  catch (e) {
    message = "Action failed: " + e.message;
  }
  finally {
    setBusy(false);
  }
  await refresh(succeeded);
  feedback(message);
}
function renderDetail(data) {
  const root = $("detail");
  root.replaceChildren();
  if (state.tab === "handoff") {
    line(root, (data.provider === "meta_cloud" ? "Meta" : data.provider === "evolution" ? "Evolution" : value(data.provider)) + " · " + (reasons[data.reason] || value(data.reason)) + " · " + value(data.status));
    const bar = node("div", undefined, "toolbar");
    const note = node("input");
    note.placeholder = "Close note (optional)";
    note.maxLength = 500;
    const close = button("Unmute & Resume AI", () => void action(base() + "/" + data.id + "/close", {
      reason: note.value.trim() || "Operator resumed AI handling via support console"
    }), "primary");
    close.disabled = data.status !== "open";
    bar.append(note, close);
    root.append(bar);
    const stream = node("div", undefined, "messages");
    [...(data.messages || [])].reverse().forEach(m => {
      const b = node("div", undefined, "bubble " + value(m.direction));
      line(b, (labels[m.direction === "inbound" ? "inbound" : m.kind] || value(m.kind)) + " · " + stamp(m.at) + " · " + value(m.status), "muted");
      line(b, value(m.text));
      if (m.last_error_code)
        line(b, m.last_error_code === "outside_customer_service_window" ? "Outside Meta 24-hour customer service window; wait for a new customer message before replying" : value(m.last_error_code), "warning");
      stream.append(b);
    });
    root.append(stream);
    const audit = node("details");
    audit.append(node("summary", "Audit log"));
    (data.audit || []).forEach(a => line(audit, [stamp(a.created_at), a.actor_id, a.action, a.reason].map(value).join(" · ")));
    root.append(audit);
    const reply = node("textarea");
    reply.placeholder = "Type a reply; press Ctrl+Enter to send";
    reply.maxLength = 4000;
    reply.disabled = data.status !== "open";
    const send = button("Send reply", submit, "primary");
    send.disabled = data.status !== "open";
    function submit() {
      const text = reply.value.trim();
      if (!text) {
        feedback("Please enter a reply message");
        return;
      }
      void action(base() + "/" + data.id + "/reply", {
        text, reason: "Manual agent reply via support console"
      }, () => {
        reply.value = "";
      });
    }
    reply.addEventListener("keydown", e => {
      if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    root.append(reply, send);
  } else {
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
}
function switchTab(tab) {
  state.tab = tab;
  state.selected = null;
  ++state.generation;
  $("handoffTab").classList.toggle("active", tab === "handoff");
  $("notificationTab").classList.toggle("active", tab === "notification");
  options();
  $("detail").replaceChildren(node("p", "Select a record to view details", "muted"));
  void refresh();
}
$("token").value = token();
$("login").addEventListener("click", () => {
  const enteredToken = $("token").value.trim();
  sessionStorage.removeItem("wa_operator_token");
  state.selected = null;
  ++state.generation;
  $("list").replaceChildren();
  $("detail").replaceChildren(node("p", "Select a record to view details", "muted"));
  if (!enteredToken) {
    feedback("Please enter an operator token first");
    return;
  }
  sessionStorage.setItem("wa_operator_token", enteredToken);
  feedback("");
  void refresh();
});
$("logout").addEventListener("click", () => {
  sessionStorage.removeItem("wa_operator_token");
  $("token").value = "";
  state.selected = null;
  ++state.generation;
  $("list").replaceChildren();
  $("detail").replaceChildren(node("p", "Signed out", "muted"));
  feedback("Operator token cleared");
});
$("handoffTab").addEventListener("click", () => switchTab("handoff"));
$("notificationTab").addEventListener("click", () => switchTab("notification"));
$("filter").addEventListener("change", () => {
  state.selected = null;
  ++state.generation;
  $("detail").replaceChildren(node("p", "Select a record to view details", "muted"));
  void refresh();
});
$("refresh").addEventListener("click", () => void refresh());
setInterval(() => {
  if ($("auto").checked)
    void refresh();
}, 4000);
options();
if (token())
  void refresh();
</script>
</body>
</html>`;
