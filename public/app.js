// Minimal SPA — no framework. WebSocket for live updates, fetch for CRUD.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const state = {
  rules: [],
  dialogs: [],
  folders: [],
  messages: [],
  activity: [],
  activityById: new Map(),
  expandedActivityIds: new Set(),
  stats: null,
  filterRuleId: "",
  soundOn: true,
  activeTab: "matches",
};

// ---------- WebSocket ----------
let ws;
function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    $("#ws-dot").classList.add("on");
    $("#ws-text").textContent = "live";
  };
  ws.onclose = () => {
    $("#ws-dot").classList.remove("on");
    $("#ws-text").textContent = "reconnecting";
    setTimeout(connectWS, 2000);
  };
  ws.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    if (data.type === "match") onMatch(data.payload);
    else if (data.type === "activity") onActivityEvent(data.payload);
    else if (data.type === "stats") onStatsUpdate(data.payload);
  };
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  if (!res.ok && res.status !== 204) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e.error || `HTTP ${res.status}`);
  }
  return res.status === 204 ? null : res.json();
}

// ---------- Rules ----------
function renderRules() {
  const ul = $("#rules-list");
  ul.innerHTML = "";
  for (const r of state.rules) {
    const li = document.createElement("li");
    li.className = `rule-card${r.enabled ? "" : " disabled"}`;

    const head = document.createElement("div");
    head.className = "rule-card-head";
    const nameEl = document.createElement("div");
    nameEl.className = "rule-card-name";
    nameEl.textContent = r.name;
    head.append(nameEl);
    li.append(head);

    const promptEl = document.createElement("div");
    promptEl.className = "rule-card-prompt";
    promptEl.textContent = r.prompt;
    li.append(promptEl);

    const scope = document.createElement("div");
    scope.className = "rule-card-scope";
    const modePill = document.createElement("span");
    modePill.className = "scope-pill";
    modePill.textContent = r.mode;
    scope.append(modePill);

    if (r.mode === "custom" || r.mode === "specific") {
      const fc = (r.folderIds || "").split(",").filter(Boolean).length;
      const cc = (r.chatIds || "").split(",").filter(Boolean).length;
      if (fc) {
        const p = document.createElement("span");
        p.className = "scope-pill muted";
        p.textContent = `${fc} folder${fc === 1 ? "" : "s"}`;
        scope.append(p);
      }
      if (cc) {
        const p = document.createElement("span");
        p.className = "scope-pill muted";
        p.textContent = `${cc} chat${cc === 1 ? "" : "s"}`;
        scope.append(p);
      }
      if (!fc && !cc) {
        const p = document.createElement("span");
        p.className = "scope-pill muted";
        p.textContent = "all";
        scope.append(p);
      }
    }
    li.append(scope);

    const actions = document.createElement("div");
    actions.className = "rule-card-actions";
    const tBtn = document.createElement("button");
    tBtn.textContent = r.enabled ? "Disable" : "Enable";
    tBtn.onclick = async () => {
      await api(`/api/rules/${r.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !r.enabled }) });
      await loadRules();
    };
    const dBtn = document.createElement("button");
    dBtn.className = "danger";
    dBtn.textContent = "Delete";
    dBtn.onclick = async () => {
      if (!confirm(`Delete rule "${r.name}"?`)) return;
      await api(`/api/rules/${r.id}`, { method: "DELETE" });
      await loadRules();
    };
    actions.append(tBtn, dBtn);
    li.append(actions);

    ul.append(li);
  }

  const sel = $("#rule-filter");
  const cur = sel.value;
  sel.innerHTML = '<option value="">All matched messages</option>';
  for (const r of state.rules) {
    const opt = document.createElement("option");
    opt.value = r.id;
    opt.textContent = r.name;
    sel.append(opt);
  }
  sel.value = cur;
}

// ---------- Pickers ----------
function buildCheckbox(value, label) {
  const wrap = document.createElement("label");
  wrap.className = "item";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.value = value;
  cb.dataset.value = value;
  const span = document.createElement("span");
  span.textContent = label;
  wrap.append(cb, span);
  return wrap;
}

function renderFolderPicker() {
  const host = $("#folder-picker");
  host.innerHTML = "";
  if (!state.folders.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No Telegram folders. Create folders in Telegram (Settings → Chat Folders), then reload.";
    host.append(empty);
    return;
  }
  for (const f of state.folders) {
    host.append(buildCheckbox(f.id, `${f.title}  ·  ${f.chatIds.length} chats`));
  }
}

function renderChatPicker() {
  const host = $("#chat-picker");
  host.innerHTML = "";
  if (!state.dialogs.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Connect Telegram first.";
    host.append(empty);
    return;
  }
  const groups = [
    { type: "channel", label: "Channels" },
    { type: "group",   label: "Groups" },
    { type: "dm",      label: "Direct messages" },
  ];
  for (const g of groups) {
    const items = state.dialogs.filter((d) => d.type === g.type);
    if (!items.length) continue;
    const h = document.createElement("div");
    h.className = "group-label";
    h.textContent = g.label;
    host.append(h);
    for (const d of items) host.append(buildCheckbox(d.id, d.title));
  }
}

// ---------- Match body renderers (dispatched on shapeCode) ----------
// Each renderer takes (match, message) and returns a DOM node that becomes the
// body of the match card. Unknown shape codes (or null when the rule didn't
// declare one) fall through to renderGenericKV, which handles any plain JSON
// object — so user-authored prompts with novel shapes still render usefully
// without a code change. Renderers must NOT throw on missing fields.
function el(tag, className, attrs) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
function num(v) {
  if (v == null || (typeof v === "number" && !Number.isFinite(v))) return "—";
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? String(n) : String(v);
}
function priceRange(entry) {
  if (entry == null) return "—";
  if (Array.isArray(entry)) {
    if (entry.length === 0) return "—";
    if (entry.length === 1 || entry[0] === entry[1]) return num(entry[0]);
    return `${num(entry[0])}–${num(entry[1])}`;
  }
  return num(entry);
}
function fmtKvVal(v) {
  if (v == null) return "—";
  if (Array.isArray(v)) return v.map(fmtKvVal).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
function rawDetails(reason, text) {
  const det = el("details", "signal-raw");
  const sum = el("summary");
  sum.textContent = reason ? `Original · ${reason}` : "Original message";
  det.append(sum);
  const p = el("p");
  p.textContent = text || "";
  det.append(p);
  return det;
}

function renderTradingSignal(match, msg) {
  const e = (match.extracted && typeof match.extracted === "object") ? match.extracted : {};
  const wrap = el("div", "signal-card-body");
  const head = el("div", "signal-head");

  const sym = el("span", "signal-symbol-pill");
  sym.textContent = e.symbol ?? "—";
  head.append(sym);

  const sideKey = e.side === "long" ? "long" : e.side === "short" ? "short" : "none";
  const sideLabel = sideKey === "long" ? "BUY" : sideKey === "short" ? "SELL" : "—";
  const badge = el("span", `signal-side-badge side-${sideKey}`);
  badge.textContent = sideLabel;
  head.append(badge);

  if (e.timeframe) {
    const tf = el("span", "signal-tf");
    tf.textContent = e.timeframe;
    head.append(tf);
  }
  if (e.confidence) {
    const dot = el("span", `signal-conf conf-${e.confidence}`, { title: `confidence: ${e.confidence}` });
    head.append(dot);
  }
  wrap.append(head);

  const grid = el("div", "signal-price-grid");
  grid.append(priceCell("Entry", priceRange(e.entry), ""));
  if (e.sl != null) grid.append(priceCell("SL", num(e.sl), "sl"));
  const tps = Array.isArray(e.tp) ? e.tp : [];
  tps.forEach((t, i) => grid.append(priceCell(`TP${i + 1}`, num(t), "tp")));
  wrap.append(grid);

  wrap.append(rawDetails(match.reason, msg.text));
  return wrap;
}
function priceCell(label, value, extraClass) {
  const cell = el("div", `signal-price-cell ${extraClass}`.trim());
  const l = el("span", "cell-label");
  l.textContent = label;
  const v = el("span", "cell-val");
  v.textContent = value;
  cell.append(l, v);
  return cell;
}

function renderNewsEvent(match, msg) {
  const e = (match.extracted && typeof match.extracted === "object") ? match.extracted : {};
  const wrap = el("div", "news-card-body");
  const head = el("div", "news-head");

  const impact = ["low", "med", "high"].includes(e.impactLevel) ? e.impactLevel : "med";
  const pill = el("span", `impact-pill impact-${impact}`);
  pill.textContent = impact;
  head.append(pill);

  const title = el("span", "news-title");
  title.textContent = e.event || "(untitled event)";
  head.append(title);

  if (e.country) {
    const c = el("span", "news-country");
    c.textContent = e.country;
    head.append(c);
  }
  wrap.append(head);

  if (e.scheduledAt) {
    const t = el("div", "news-time");
    t.textContent = `Scheduled: ${e.scheduledAt}`;
    wrap.append(t);
  }

  wrap.append(rawDetails(match.reason, msg.text));
  return wrap;
}

function renderGenericKV(match, msg) {
  const wrap = el("div", "kv-card-body");
  if (match.extracted && typeof match.extracted === "object") {
    const table = el("div", "kv-table");
    for (const [k, v] of Object.entries(match.extracted)) {
      const kEl = el("div", "kv-k");
      kEl.textContent = k;
      const vEl = el("div", "kv-v");
      vEl.textContent = fmtKvVal(v);
      table.append(kEl, vEl);
    }
    wrap.append(table);
  }
  if (match.reason) {
    const r = el("div", "kv-reason");
    r.textContent = match.reason;
    wrap.append(r);
  }
  wrap.append(rawDetails(null, msg.text));
  return wrap;
}

const renderers = {
  "trading-signal-v1": renderTradingSignal,
  "news-event-v1":     renderNewsEvent,
};

// ---------- Matches feed ----------
function renderMessages() {
  const ul = $("#messages");
  ul.innerHTML = "";
  const filterId = state.filterRuleId ? Number(state.filterRuleId) : null;
  const visible = filterId
    ? state.messages.filter((m) => m.matchedRuleIds.split(",").includes(String(filterId)))
    : state.messages;

  $("#count").textContent = `${visible.length} message${visible.length === 1 ? "" : "s"}`;
  const badge = $("#tab-matches-badge");
  badge.textContent = String(state.messages.length);
  badge.classList.toggle("zero", state.messages.length === 0);

  if (visible.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-state on-light";
    empty.textContent = state.rules.length === 0
      ? "No rules yet. Create one in the sidebar to start filtering messages."
      : "Waiting for matches. Live activity will land here.";
    ul.append(empty);
    return;
  }
  for (const m of visible) ul.append(messageNode(m, false));
}

function messageNode(m, isNew) {
  const li = document.createElement("li");
  li.className = "match-card" + (isNew ? " new" : "");
  const time = new Date(m.date).toLocaleTimeString("en-GB");
  const ruleIds = m.matchedRuleIds.split(",").filter(Boolean).map(Number);

  const head = document.createElement("div");
  head.className = "match-head";

  const t = document.createElement("span");
  t.className = "match-time";
  t.textContent = time;
  head.append(t);

  const chat = document.createElement("span");
  chat.className = "match-chat";
  chat.textContent = m.chatTitle;
  head.append(chat);

  const type = document.createElement("span");
  type.className = "match-type";
  type.textContent = m.chatType;
  head.append(type);

  if (m.senderName) {
    const s = document.createElement("span");
    s.className = "match-sender";
    s.textContent = `· ${m.senderName}`;
    head.append(s);
  }

  const tags = document.createElement("div");
  tags.className = "match-rules";
  for (const rid of ruleIds) {
    const rule = state.rules.find((r) => r.id === rid);
    if (!rule) continue;
    const tag = document.createElement("span");
    tag.className = "match-rule-tag";
    tag.textContent = rule.name;
    tags.append(tag);
  }
  head.append(tags);
  li.append(head);

  // Pick the first match (typical case is 1 rule per message; multi-match still
  // happens — those extra rule names already appear as tags above). Dispatch the
  // body renderer on its shapeCode. Defensive try/catch falls through to the
  // legacy text body so a bad renderer never crashes the feed.
  const primary = Array.isArray(m.matches) ? m.matches[0] : null;
  let bodyRendered = false;
  if (primary) {
    const fn = renderers[primary.shapeCode]
      ?? (primary.extracted && typeof primary.extracted === "object" ? renderGenericKV : null);
    if (fn) {
      try {
        li.append(fn(primary, m));
        bodyRendered = true;
      } catch (err) {
        console.error("renderer failed, falling back to text:", err);
      }
    }
  }
  if (!bodyRendered) {
    const body = document.createElement("div");
    body.className = "match-body";
    body.textContent = m.text;
    li.append(body);
  }

  if (m.mediaPath) {
    const link = document.createElement("a");
    link.href = m.mediaPath;
    link.target = "_blank";
    link.rel = "noopener";
    link.className = "match-image-frame";
    const img = document.createElement("img");
    img.src = m.mediaPath;
    img.alt = "signal image";
    img.loading = "lazy";
    link.append(img);
    li.append(link);
  }

  // Only render the joined matchReason line when we fell back to the legacy
  // body. Shape renderers already surface each match's reason inline.
  if (!bodyRendered && m.matchReason) {
    const reason = document.createElement("div");
    reason.className = "match-reason";
    reason.textContent = m.matchReason;
    li.append(reason);
  }

  return li;
}

function onMatch(m) {
  state.messages.unshift(m);
  if (state.messages.length > 500) state.messages.length = 500;

  if (state.activeTab === "matches") {
    const filterId = state.filterRuleId ? Number(state.filterRuleId) : null;
    const passes = !filterId || m.matchedRuleIds.split(",").map(Number).includes(filterId);
    const ul = $("#messages");
    // Drop empty state if present
    const emptyEl = ul.querySelector(".empty-state");
    if (emptyEl) ul.innerHTML = "";
    if (passes) {
      ul.prepend(messageNode(m, true));
      const items = ul.querySelectorAll(".match-card");
      if (items.length > 500) items[items.length - 1].remove();
      const visible = ul.querySelectorAll(".match-card").length;
      $("#count").textContent = `${visible} message${visible === 1 ? "" : "s"}`;
    }
  }
  const badge = $("#tab-matches-badge");
  badge.textContent = String(state.messages.length);
  badge.classList.remove("zero");
  notifyNew(m);
}

// ---------- Activity + Stats ----------
function onActivityEvent(entry) {
  const existing = state.activityById.get(entry.id);
  if (existing) {
    Object.assign(existing, entry);
  } else {
    state.activity.unshift(entry);
    state.activityById.set(entry.id, entry);
    if (state.activity.length > 500) {
      const removed = state.activity.pop();
      if (removed) state.activityById.delete(removed.id);
    }
  }
  if (state.activeTab === "activity" || state.activeTab === "queue") renderActivityTab();
}

function onStatsUpdate(stats) {
  state.stats = stats;
  renderStats();
  const queued = stats.queued + stats.classifying;
  const badge = $("#tab-queue-badge");
  badge.textContent = String(queued);
  badge.classList.toggle("zero", queued === 0);
}

function fmtUptime(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtNum(n) {
  if (n == null) return "0";
  if (n < 1000) return String(n);
  if (n < 100000) return n.toLocaleString();
  return (n / 1000).toFixed(1) + "k";
}

function statCell(label, value, sub, kind = "") {
  const cell = document.createElement("div");
  cell.className = "stat-cell " + kind;
  const l = document.createElement("div");
  l.className = "stat-cell-label";
  l.textContent = label;
  const v = document.createElement("div");
  v.className = "stat-cell-value";
  v.textContent = value;
  cell.append(l, v);
  if (sub) {
    const s = document.createElement("div");
    s.className = "stat-cell-sub";
    s.textContent = sub;
    cell.append(s);
  }
  return cell;
}

function renderStats() {
  const host = $("#stats-strip");
  host.innerHTML = "";
  const s = state.stats;
  if (!s) {
    host.append(statCell("status", "—", "no data yet"));
    return;
  }
  const matchRate = s.received > 0 ? Math.round((s.matched / s.received) * 100) : 0;
  const llmTotal = s.classified + s.cacheHits;
  const cachePct = llmTotal > 0 ? Math.round((s.cacheHits / llmTotal) * 100) : 0;
  const inFlight = s.queued + s.classifying;
  const today = s.today ?? { cost: 0, calls: 0, cacheHits: 0 };

  host.append(
    statCell("matched", fmtNum(s.matched), `${matchRate}% of ${fmtNum(s.received)}`, "primary"),
    statCell("today $", fmtUsd(today.cost), `${fmtNum(today.calls)} calls · ${fmtNum(today.cacheHits)} cache`),
    statCell("llm calls", fmtNum(s.classified), `${cachePct}% cached`),
    statCell("cache hits", fmtNum(s.cacheHits), null, "dim"),
    statCell("received", fmtNum(s.received), null, "dim"),
    statCell("ignored", fmtNum(s.ignored), null, "dim"),
    statCell("in flight", fmtNum(inFlight), null, inFlight ? "warn" : "dim"),
    statCell("errors", fmtNum(s.errors), null, s.errors ? "danger" : "dim"),
    statCell("uptime", fmtUptime(s.uptimeMs), null, "dim"),
  );
}
function fmtUsd(v) {
  if (!Number.isFinite(v)) return "$0.0000";
  // 4-decimal precision keeps digits tabular-aligned even for tiny costs
  // (Gemini Flash etc. land at $0.0xxx for hundreds of messages).
  return `$${Number(v).toFixed(4)}`;
}

function activityNode(e) {
  const li = document.createElement("li");
  li.className = "activity-row" + (state.expandedActivityIds.has(e.id) ? " expanded" : "");
  li.dataset.id = e.id;

  const time = document.createElement("div");
  time.className = "activity-time";
  time.textContent = new Date(e.receivedAt).toLocaleTimeString("en-GB");

  const stateEl = document.createElement("div");
  stateEl.className = `activity-state state-${e.state}`;
  stateEl.textContent = e.state;

  const chatCell = document.createElement("div");
  chatCell.className = "activity-chat-cell";
  const chat = document.createElement("span");
  chat.className = "activity-chat";
  chat.textContent = e.chatTitle;
  chatCell.append(chat);
  const type = document.createElement("span");
  type.className = "activity-chat-type";
  type.textContent = e.chatType + (e.hasImage ? " · img" : "");
  chatCell.append(type);

  const preview = document.createElement("div");
  preview.className = "activity-preview";
  preview.textContent = e.text || (e.hasImage ? "(image only)" : "(empty)");

  const dur = document.createElement("div");
  dur.className = "activity-duration";
  dur.textContent = typeof e.durationMs === "number" ? `${e.durationMs}ms` : "—";

  li.append(time, stateEl, chatCell, preview, dur);

  li.onclick = (ev) => {
    if (ev.target.tagName === "A") return;
    if (state.expandedActivityIds.has(e.id)) state.expandedActivityIds.delete(e.id);
    else state.expandedActivityIds.add(e.id);
    renderActivityTab();
  };

  return li;
}

function buildActivityDetails(e) {
  const wrap = document.createElement("dl");
  wrap.className = "activity-details";

  const add = (k, v, opts = {}) => {
    if (v == null || v === "") return;
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd");
    if (opts.tnum) dd.classList.add("tnum");
    if (typeof v === "string") dd.textContent = v;
    else dd.append(v);
    wrap.append(dt, dd);
  };

  add("Chat", `${e.chatTitle}`);
  add("Chat ID", e.chatId, { tnum: true });
  add("Type", e.chatType);
  add("State", e.state);
  if (e.cacheHit) add("LLM call", "skipped — cache hit");
  else if (e.state === "classified" || e.state === "matched") add("LLM call", "made (cache miss)");
  if (e.durationMs != null) add("Duration", `${e.durationMs}ms`, { tnum: true });
  if (e.ignoredReason) add("Ignored reason", e.ignoredReason);
  if (e.error) add("Error", e.error);

  if (e.matchedRuleNames?.length) {
    const list = document.createElement("div");
    list.className = "matched-list";
    for (const n of e.matchedRuleNames) {
      const tag = document.createElement("span");
      tag.className = "match-rule-tag";
      tag.textContent = n;
      list.append(tag);
    }
    add("Matched rules", list);
  }
  if (e.matchReason) add("Match reason", e.matchReason);

  if (e.text && e.text.length > 60) {
    const full = document.createElement("div");
    full.className = "full-text";
    full.textContent = e.text;
    wrap.append(full);
  }

  if (e.mediaPath) {
    const imgWrap = document.createElement("div");
    imgWrap.className = "activity-image";
    const link = document.createElement("a");
    link.href = e.mediaPath;
    link.target = "_blank";
    link.rel = "noopener";
    const img = document.createElement("img");
    img.src = e.mediaPath;
    img.alt = "signal image";
    img.loading = "lazy";
    link.append(img);
    imgWrap.append(link);
    wrap.append(imgWrap);
  }

  return wrap;
}

function renderActivityTab() {
  const tab = state.activeTab;
  const host = tab === "queue" ? $("#queue-feed") : tab === "activity" ? $("#activity-feed") : null;
  if (!host) return;
  host.innerHTML = "";
  const items = tab === "queue"
    ? state.activity.filter((e) => e.state === "queued" || e.state === "classifying")
    : state.activity;
  if (items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-state on-dark";
    empty.textContent = tab === "queue"
      ? "No messages in flight. Traffic appears here while the LLM is processing."
      : "No activity yet. New messages will appear here as the pipeline runs.";
    host.append(empty);
    return;
  }
  for (const e of items) {
    host.append(activityNode(e));
    if (state.expandedActivityIds.has(e.id)) {
      host.append(buildActivityDetails(e));
    }
  }
}

function selectTab(name) {
  state.activeTab = name;
  for (const t of $$(".feed-tabs .tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const c of $$("[data-tab-content]")) c.hidden = c.dataset.tabContent !== name;
  if (name === "activity" || name === "queue") renderActivityTab();
  else renderMessages();
}

for (const t of $$(".feed-tabs .tab")) {
  t.onclick = () => selectTab(t.dataset.tab);
}

// ---------- Notifications ----------
function notifyNew(m) {
  if (state.soundOn) {
    const a = $("#ping");
    a.currentTime = 0;
    a.play().catch(() => {});
  }
  if (document.hidden && Notification.permission === "granted") {
    const ruleId = m.matchedRuleIds.split(",")[0];
    const rule = state.rules.find((r) => r.id === Number(ruleId));
    new Notification(`Match: ${rule?.name ?? "rule"}`, {
      body: `${m.chatTitle} — ${m.text.slice(0, 120)}`,
      tag: `m-${m.id}`,
    });
  }
}

$("#notify-btn").onclick = async () => {
  if (Notification.permission === "granted") {
    $("#notify-btn").classList.toggle("active");
    return;
  }
  const p = await Notification.requestPermission();
  if (p === "granted") $("#notify-btn").classList.add("active");
};

const soundToggle = $("#sound-toggle");
const soundWrap = $("#sound-toggle-wrap");
soundWrap.classList.toggle("active", soundToggle.checked);
soundWrap.onclick = (e) => {
  if (e.target.tagName === "INPUT") return;
  soundToggle.checked = !soundToggle.checked;
  state.soundOn = soundToggle.checked;
  soundWrap.classList.toggle("active", soundToggle.checked);
};
soundToggle.onchange = (e) => {
  state.soundOn = e.target.checked;
  soundWrap.classList.toggle("active", e.target.checked);
};

// ---------- Rule form ----------
$("#rule-mode").onchange = (e) => {
  $("#custom-picker").hidden = e.target.value !== "custom";
};

// Selecting a preset pre-fills name/prompt/mode and stashes its shapeCode in
// the hidden input. "" = custom: leaves whatever the user already typed and
// clears the shapeCode so the renderer falls back to the generic kv table.
$("#preset-picker").onchange = (e) => {
  const id = e.target.value;
  if (!id) {
    $("#rule-shape-code").value = "";
    return;
  }
  const preset = (state.presets ?? []).find((p) => p.id === id);
  if (!preset) return;
  $("#rule-name").value = preset.name;
  $("#rule-prompt").value = preset.prompt;
  $("#rule-mode").value = preset.defaultMode;
  $("#rule-mode").dispatchEvent(new Event("change"));   // keep custom-picker visibility in sync
  $("#rule-shape-code").value = preset.shapeCode ?? "";
};

$("#rule-form").onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const mode = fd.get("mode");
  let chatIds = [];
  let folderIds = [];
  if (mode === "custom") {
    chatIds = Array.from($("#chat-picker").querySelectorAll("input[type=checkbox]:checked")).map((cb) => cb.value);
    folderIds = Array.from($("#folder-picker").querySelectorAll("input[type=checkbox]:checked")).map((cb) => cb.value);
  }
  const shapeCode = ($("#rule-shape-code").value || "").trim();
  try {
    await api("/api/rules", {
      method: "POST",
      body: JSON.stringify({
        name: fd.get("name"),
        prompt: fd.get("prompt"),
        mode,
        chatIds,
        folderIds,
        shapeCode: shapeCode || null,
      }),
    });
    e.target.reset();
    $("#custom-picker").hidden = true;
    for (const cb of $$("#custom-picker input[type=checkbox]")) cb.checked = false;
    $("#rule-shape-code").value = "";
    $("#preset-picker").value = "";
    await loadRules();
  } catch (err) {
    alert(err.message);
  }
};

$("#rule-filter").onchange = (e) => {
  state.filterRuleId = e.target.value;
  renderMessages();
};

// ---------- Loaders ----------
async function loadRules() {
  state.rules = await api("/api/rules");
  renderRules();
}
async function loadPresets() {
  try {
    state.presets = await api("/api/presets");
  } catch {
    state.presets = [];
    return;
  }
  // Group by category for tidy optgroups; categories appear in first-seen order.
  const picker = $("#preset-picker");
  const groups = new Map();
  for (const p of state.presets) {
    if (!groups.has(p.category)) groups.set(p.category, []);
    groups.get(p.category).push(p);
  }
  // Wipe everything except the leading "Custom" option, then re-append optgroups.
  for (const child of Array.from(picker.children)) if (child.value !== "") picker.removeChild(child);
  for (const [category, items] of groups) {
    const og = document.createElement("optgroup");
    og.label = category;
    for (const p of items) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name;
      og.appendChild(opt);
    }
    picker.appendChild(og);
  }
}
async function loadDialogs() {
  try {
    state.dialogs = await api("/api/tg-dialogs");
  } catch {
    state.dialogs = [];
  }
  renderChatPicker();
}
async function loadFolders() {
  try {
    state.folders = await api("/api/tg-folders");
  } catch {
    state.folders = [];
  }
  renderFolderPicker();
}
async function loadMessages() {
  state.messages = await api("/api/messages?limit=200");
  renderMessages();
}
async function loadConfig() {
  try {
    const cfg = await api("/api/config");
    const chip = $("#provider-chip");
    chip.classList.remove("connected", "unconfigured", "pending");
    chip.classList.add(cfg.configured ? "connected" : "unconfigured");
    $("#llm-chip-value").textContent = cfg.configured ? (cfg.model || cfg.provider || "ready") : "setup";
  } catch {
    $("#llm-chip-value").textContent = "?";
  }
}
async function loadActivity() {
  try {
    const items = await api("/api/activity?limit=200");
    state.activity = items;
    state.activityById = new Map(items.map((e) => [e.id, e]));
    if (state.activeTab === "activity" || state.activeTab === "queue") renderActivityTab();
  } catch {}
}
async function loadStats() {
  try {
    state.stats = await api("/api/stats");
    renderStats();
    const queued = state.stats.queued + state.stats.classifying;
    const badge = $("#tab-queue-badge");
    badge.textContent = String(queued);
    badge.classList.toggle("zero", queued === 0);
  } catch {}
}

// ---------- Telegram chip + wizard ----------
let tgPollTimer = null;
let tgLastState = null;

const WIZARD_ORDER = ["creds", "phone", "code", "password", "connected"];
function updateWizardDots(currentStep) {
  const idx = WIZARD_ORDER.indexOf(currentStep);
  for (const dot of $$(".wizard-step")) {
    const stepIdx = WIZARD_ORDER.indexOf(dot.dataset.wizard);
    dot.classList.remove("active", "done");
    if (stepIdx < idx) dot.classList.add("done");
    else if (stepIdx === idx) dot.classList.add("active");
  }
}

function renderTgChip(status) {
  const chip = $("#tg-chip");
  chip.classList.remove("unconfigured", "connected", "pending");
  const value = $("#tg-chip-value");
  if (!status) { value.textContent = "?"; return; }
  const s = status.state;
  if (s === "connected") {
    value.textContent = `@${status.username ?? "user"}`;
    chip.classList.add("connected");
  } else if (s === "starting" || s === "awaiting_code" || s === "awaiting_password") {
    value.textContent = "logging in";
    chip.classList.add("pending");
  } else if (s === "error") {
    value.textContent = "error";
    chip.classList.add("unconfigured");
  } else if (s === "no-session") {
    value.textContent = "log in";
    chip.classList.add("unconfigured");
  } else {
    value.textContent = "setup";
    chip.classList.add("unconfigured");
  }
}

function showTgStep(name) {
  for (const sec of $$("#tg-modal section[data-step]")) {
    sec.hidden = sec.dataset.step !== name;
  }
  updateWizardDots(name);
}

function setTgStatus(text, kind) {
  const el = $("#tg-status");
  el.textContent = text;
  el.className = kind ?? "";
}

async function refreshTgStatus(opts = {}) {
  let status;
  try { status = await api("/api/tg-status"); }
  catch { return null; }
  const wasConnected = tgLastState === "connected";
  renderTgChip(status);

  if (opts.advanceWizard && $("#tg-modal").open) {
    if (status.state === "idle" || !status.apiIdSet || !status.apiHashSet) showTgStep("creds");
    else if (status.state === "no-session") showTgStep("phone");
    else if (status.state === "awaiting_code") showTgStep("code");
    else if (status.state === "awaiting_password") showTgStep("password");
    else if (status.state === "connected") {
      showTgStep("connected");
      $("#tg-username").textContent = "@" + (status.username ?? "user");
    } else if (status.state === "error") setTgStatus(status.error || "Login error", "err");
  }
  if (status.state === "connected" && !wasConnected) {
    loadDialogs().catch(() => {});
    loadFolders().catch(() => {});
  }
  tgLastState = status.state;
  return status;
}

function startTgPoll() {
  if (tgPollTimer) return;
  tgPollTimer = setInterval(() => refreshTgStatus({ advanceWizard: true }), 1500);
}
function stopTgPoll() {
  if (tgPollTimer) { clearInterval(tgPollTimer); tgPollTimer = null; }
}

async function openTgModal() {
  setTgStatus("");
  const status = await refreshTgStatus({ advanceWizard: false });
  if (!status) { setTgStatus("Service not ready", "err"); return; }
  if (status.state === "idle" || !status.apiIdSet || !status.apiHashSet) {
    $("#tg-apiid").value = ""; $("#tg-apihash").value = ""; showTgStep("creds");
  } else if (status.state === "connected") {
    $("#tg-username").textContent = "@" + (status.username ?? "user"); showTgStep("connected");
  } else if (status.state === "awaiting_code") {
    $("#tg-code").value = ""; showTgStep("code");
  } else if (status.state === "awaiting_password") {
    $("#tg-password").value = ""; showTgStep("password");
  } else {
    $("#tg-phone").value = ""; showTgStep("phone");
  }
  $("#tg-modal").showModal();
  startTgPoll();
}

$("#tg-chip").onclick = openTgModal;

function closeTgModal() { stopTgPoll(); $("#tg-modal").close(); }

$("#tg-cancel-creds").onclick = closeTgModal;
$("#tg-cancel-phone").onclick = closeTgModal;
$("#tg-cancel-code").onclick = closeTgModal;
$("#tg-cancel-password").onclick = closeTgModal;
$("#tg-close").onclick = closeTgModal;

$("#tg-save-creds").onclick = async () => {
  const apiId = $("#tg-apiid").value.trim();
  const apiHash = $("#tg-apihash").value.trim();
  if (!apiId || !apiHash) { setTgStatus("Fill both fields", "err"); return; }
  setTgStatus("saving…");
  try {
    await api("/api/tg-config", { method: "PUT", body: JSON.stringify({ apiId, apiHash }) });
    setTgStatus("Saved. Now log in below.", "ok");
    showTgStep("phone");
  } catch (e) { setTgStatus(e.message, "err"); }
};

$("#tg-back-to-creds").onclick = () => showTgStep("creds");
$("#tg-rotate-creds").onclick = () => {
  $("#tg-apiid").value = ""; $("#tg-apihash").value = "";
  showTgStep("creds");
};

$("#tg-submit-phone").onclick = async () => {
  const phone = $("#tg-phone").value.trim();
  if (!phone) { setTgStatus("Enter your phone number", "err"); return; }
  setTgStatus("sending code…");
  try {
    await api("/api/tg-login/start", { method: "POST", body: JSON.stringify({ phone }) });
    setTgStatus("Code sent. Check Telegram on your other devices.", "ok");
  } catch (e) { setTgStatus(e.message, "err"); }
};

$("#tg-submit-code").onclick = async () => {
  const code = $("#tg-code").value.trim();
  if (!code) { setTgStatus("Enter the code", "err"); return; }
  setTgStatus("verifying…");
  try {
    await api("/api/tg-login/code", { method: "POST", body: JSON.stringify({ code }) });
    setTgStatus("Code accepted.", "ok");
  } catch (e) { setTgStatus(e.message, "err"); }
};

$("#tg-submit-password").onclick = async () => {
  const password = $("#tg-password").value;
  if (!password) { setTgStatus("Enter your 2FA password", "err"); return; }
  setTgStatus("signing in…");
  try {
    await api("/api/tg-login/password", { method: "POST", body: JSON.stringify({ password }) });
    setTgStatus("Signed in.", "ok");
  } catch (e) { setTgStatus(e.message, "err"); }
};

$("#tg-logout").onclick = async () => {
  if (!confirm("Log out and disconnect from Telegram?")) return;
  setTgStatus("disconnecting…");
  try {
    await api("/api/tg-logout", { method: "POST" });
    setTgStatus("Logged out.", "ok");
    showTgStep("phone");
  } catch (e) { setTgStatus(e.message, "err"); }
};

// ---------- LLM Settings Modal ----------
const PROVIDER_DEFAULTS = {
  anthropic: "claude-haiku-4-5-20251001",
  openai: "gpt-4o-mini",
  openrouter: "anthropic/claude-haiku-4.5",
  groq: "llama-3.3-70b-versatile",
  gemini: "gemini-2.0-flash",
  deepseek: "deepseek-chat",
  together: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  ollama: "llama3.1:8b",
  custom: "",
};

function setLlmStatus(text, kind) {
  const el = $("#llm-status");
  el.textContent = text;
  el.className = kind ?? "";
}

async function openLlmModal() {
  const cfg = await api("/api/llm-config");
  $("#llm-provider").value = cfg.provider || "anthropic";
  $("#llm-apikey").value = "";
  $("#llm-apikey").placeholder = cfg.apiKeySet ? `current: ${cfg.apiKeyPreview} — leave blank to keep` : "paste API key";
  $("#llm-apikey-hint").textContent = cfg.apiKeySet
    ? "An API key is already saved. Leave the field empty to keep it; type to replace."
    : "Required.";
  $("#llm-model").value = cfg.model || "";
  $("#llm-model-hint").textContent = `default: ${PROVIDER_DEFAULTS[cfg.provider] || "—"}`;
  $("#llm-baseurl").value = cfg.baseURL || "";
  $("#llm-advanced").open = cfg.provider === "custom" || !!cfg.baseURL;
  $("#llm-model-list").innerHTML = "";
  setLlmStatus("");
  $("#llm-modal").showModal();
}

$("#provider-chip").onclick = openLlmModal;

$("#llm-provider").onchange = (e) => {
  const p = e.target.value;
  $("#llm-model-hint").textContent = `default: ${PROVIDER_DEFAULTS[p] || "—"}`;
  if (p === "custom") $("#llm-advanced").open = true;
  $("#llm-model-list").innerHTML = "";
};

$("#llm-cancel").onclick = () => $("#llm-modal").close();

function readModal() {
  return {
    provider: $("#llm-provider").value,
    apiKey: $("#llm-apikey").value,
    model: $("#llm-model").value.trim(),
    baseURL: $("#llm-baseurl").value.trim(),
  };
}

$("#llm-test").onclick = async () => {
  const btn = $("#llm-test"); btn.disabled = true; setLlmStatus("testing…");
  try {
    const r = await fetch("/api/llm-config/test", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(readModal()),
    });
    const data = await r.json();
    if (data.ok) setLlmStatus(`OK — provider replied: ${data.reply || "(empty)"}`, "ok");
    else setLlmStatus(`Failed: ${data.error}`, "err");
  } catch (e) {
    setLlmStatus(`Failed: ${e.message}`, "err");
  } finally { btn.disabled = false; }
};

$("#llm-load-models").onclick = async () => {
  const btn = $("#llm-load-models"); btn.disabled = true; setLlmStatus("loading models…");
  try {
    const r = await fetch("/api/llm-config/models", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(readModal()),
    });
    const data = await r.json();
    if (!data.ok) { setLlmStatus(`Failed: ${data.error}`, "err"); return; }
    const list = $("#llm-model-list");
    list.innerHTML = "";
    for (const id of data.models) {
      const opt = document.createElement("option");
      opt.value = id;
      list.append(opt);
    }
    setLlmStatus(`Loaded ${data.models.length} model${data.models.length === 1 ? "" : "s"}. Click the Model field to browse.`, "ok");
    $("#llm-model").focus();
  } catch (e) {
    setLlmStatus(`Failed: ${e.message}`, "err");
  } finally { btn.disabled = false; }
};

$("#llm-save").onclick = async () => {
  const btn = $("#llm-save"); btn.disabled = true; setLlmStatus("saving…");
  try {
    const r = await fetch("/api/llm-config", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(readModal()),
    });
    const data = await r.json();
    if (!r.ok) { setLlmStatus(`Failed: ${data.error}`, "err"); return; }
    setLlmStatus(`Saved — using ${data.displayName}`, "ok");
    await loadConfig();
    setTimeout(() => $("#llm-modal").close(), 600);
  } catch (e) {
    setLlmStatus(`Failed: ${e.message}`, "err");
  } finally { btn.disabled = false; }
};

// ---------- Theme toggle ----------
// Initial value is set inline in index.html <head> to dodge a FOUC. Here we
// only wire the click handler + persist the manual override.
$("#theme-toggle").onclick = () => {
  const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("theme", next); } catch {}
};

// ---------- Guide modal ----------
$("#guide-btn").onclick = () => $("#guide-modal").showModal();
$("#guide-close").onclick = () => $("#guide-modal").close();

// ---------- Bootstrap ----------
(async () => {
  await Promise.all([loadConfig(), refreshTgStatus(), loadRules(), loadPresets(), loadMessages(), loadStats(), loadActivity()]);
  loadDialogs().catch(() => {});
  loadFolders().catch(() => {});
  connectWS();
  setInterval(() => { if (!$("#tg-modal").open) refreshTgStatus(); }, 5000);
  // Auto-open guide on first visit if neither chip is configured
  setTimeout(() => {
    const tgChip = $("#tg-chip");
    const llmChip = $("#provider-chip");
    if (tgChip.classList.contains("unconfigured") && llmChip.classList.contains("unconfigured")) {
      $("#guide-modal").showModal();
    }
  }, 800);
})();
