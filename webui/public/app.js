import { md, esc } from "/md.js";

const $app = document.getElementById("app");
const S = { tasks: [], repos: [], labels: {}, task: null, events: [], live: "", liveKind: "", lastStep: "", status: "", es: null, esAll: null, timer: null };
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json" }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (r.status === 401 && path !== "/api/login") { showLogin(); throw new Error("login"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Fehler");
  return j;
};
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 60 ? "gerade eben" : s < 3600 ? `vor ${Math.floor(s / 60)} min` : s < 86400 ? `vor ${Math.floor(s / 3600)} h` : `vor ${Math.floor(s / 86400)} T`; };
const mmss = (iso) => { const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const $ = (sel) => document.querySelector(sel);
const PHASE = { chat: "💬 Chat", spec: "📝 Spec", build: "🛠 Bau", accept: "🔎 Abnahme" };

// ---------- Login ----------
function showLogin(msg = "") {
  S.es?.close(); S.esAll?.close();
  $app.innerHTML = `<div class="login"><h1>Software Factory WebUI</h1><form id="lf"><input type="password" id="pw" placeholder="Passwort" autocomplete="current-password" autofocus><div class="row" style="margin-top:12px"><button class="primary" style="width:100%">Anmelden</button></div><div class="err">${esc(msg)}</div></form></div>`;
  $("#lf").onsubmit = async (e) => {
    e.preventDefault();
    try { await api("/api/login", { method: "POST", body: { password: $("#pw").value } }); route(); } catch (err) { showLogin(err.message); }
  };
}

// ---------- Liste ----------
async function showList() {
  S.task = null; S.es?.close(); clearInterval(S.timer);
  const st = await api("/api/state"); Object.assign(S, { tasks: st.tasks, repos: st.repos, labels: st.labels });
  $app.innerHTML = `<header><h1>Software Factory WebUI <span class="sub">${S.repos.length} Repos</span></h1></header><main id="list"></main><button class="primary fab" id="new">+ Neue Aufgabe</button>`;
  renderList();
  $("#new").onclick = newTaskSheet;
  S.esAll?.close();
  S.esAll = new EventSource("/api/stream");
  S.esAll.onmessage = (m) => {
    const e = JSON.parse(m.data); if (e.k !== "task") return;
    const i = S.tasks.findIndex((t) => t.id === e.task.id);
    if (i >= 0) S.tasks[i] = e.task; else S.tasks.unshift(e.task);
    S.tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (!S.task) renderList();
  };
}
function renderList() {
  const el = $("#list"); if (!el) return;
  const open = S.tasks.filter((t) => t.state !== "merged" && t.state !== "closed"), done = S.tasks.filter((t) => t.state === "merged" || t.state === "closed");
  const card = (t) => `<a class="card" href="#${t.id}"><h3>${esc(t.title)}</h3><div class="meta"><span class="chip ${t.state}">${t.state === "running" ? '<span class="pulse"></span> ' : ""}${esc(S.labels[t.state] ?? t.state)}</span><span>${esc(t.repo.split("/")[1])}</span><span>${PHASE[t.phase] ?? ""}</span><span>${ago(t.updatedAt)}</span>${t.costUsd ? `<span>$${t.costUsd.toFixed(2)}</span>` : ""}</div>${t.summary ? `<div class="sum">${esc(t.summary)}</div>` : ""}</a>`;
  el.innerHTML = (open.length ? open.map(card).join("") : '<div class="empty">Noch keine Aufgaben.<br>Tippe auf „Neue Aufgabe“.</div>') + (done.length ? `<h4 style="color:var(--dim);margin:18px 0 8px">Erledigt</h4>${done.slice(0, 15).map(card).join("")}` : "");
}
function newTaskSheet() {
  const el = document.createElement("div"); el.className = "sheet";
  el.innerHTML = `<div><h3 style="margin:0 0 6px">Neue Aufgabe</h3>
  <label>Repo</label><select id="repo">${S.repos.map((r) => `<option>${esc(r)}</option>`).join("")}</select>
  <label>Was soll passieren?</label><textarea id="txt" rows="5" placeholder="z. B. Kontaktformular: Bei Anrede Firma Feld Unternehmen, Name optional"></textarea>
  <label>Art</label><select id="mode"><option value="auftrag">Auftrag (Spec → Bau → Abnahme)</option><option value="chat">Nur Chat (Fragen, Code ansehen, kleine Änderungen)</option></select>
  <div class="tog" id="fastrow"><input type="checkbox" id="fast" checked><div><b>Schnell</b><br><span style="color:var(--dim);font-size:13px">Keine Rückfragen und keine Spec-Freigabe. Claude trifft Annahmen und baut direkt.</span></div></div>
  <div class="row"><button id="cancel" style="flex:1">Abbrechen</button><button class="primary" id="go" style="flex:2">Starten</button></div><div class="err" id="err"></div></div>`;
  document.body.appendChild(el);
  $("#mode").onchange = () => { $("#fastrow").style.display = $("#mode").value === "chat" ? "none" : "flex"; };
  $("#cancel").onclick = () => el.remove();
  el.onclick = (e) => { if (e.target === el) el.remove(); };
  $("#go").onclick = async () => {
    $("#go").disabled = true;
    try {
      const t = await api("/api/tasks", { method: "POST", body: { repo: $("#repo").value, text: $("#txt").value, fast: $("#fast").checked, mode: $("#mode").value } });
      el.remove(); location.hash = t.id;
    } catch (err) { $("#err").textContent = err.message; $("#go").disabled = false; }
  };
  $("#txt").focus();
}

// ---------- Aufgabe ----------
async function showTask(id) {
  S.esAll?.close(); S.es?.close(); S.live = ""; S.lastStep = ""; S.status = "";
  const j = await api(`/api/tasks/${id}`);
  S.task = j.task; S.events = j.events;
  $app.innerHTML = `<header><button class="icon" id="back">←</button><h1 id="ttl"></h1><button class="icon" id="diffbtn" title="Änderungen">±</button></header>
  <main id="feed"></main><div class="status" id="status"></div><div class="actions" id="actions"></div>
  <form class="composer" id="cf"><textarea id="msg" rows="1" placeholder="Nachricht an Claude …"></textarea><button class="primary" id="send">Senden</button></form>`;
  $("#back").onclick = () => { location.hash = ""; };
  $("#diffbtn").onclick = showDiff;
  $("#cf").onsubmit = send;
  $("#msg").onkeydown = (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send(e); };
  $("#msg").oninput = (e) => { e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, window.innerHeight * 0.3) + "px"; };
  renderAll(true);
  const last = S.events.at(-1)?.seq ?? 0;
  S.es = new EventSource(`/api/tasks/${id}/stream?since=${last}`);
  S.es.onmessage = (m) => onEvent(JSON.parse(m.data));
  S.esAll = new EventSource("/api/stream");
  S.esAll.onmessage = (m) => { const e = JSON.parse(m.data); if (e.k === "task" && e.task.id === id) { S.task = e.task; renderChrome(); } };
  clearInterval(S.timer); S.timer = setInterval(renderStatus, 1000);
}
function onEvent(e) {
  if (e.live) {
    if (e.k === "delta") { S.live += e.text; S.status = ""; }
    else if (e.k === "thinking") S.status = "Claude denkt nach …";
    else if (e.k === "status") S.status = e.text;
    renderLive(); renderStatus(); return;
  }
  if (S.events.some((x) => x.seq === e.seq)) return;
  S.events.push(e);
  if (e.k === "text") S.live = "";
  if (e.k === "tool") { S.lastStep = e.label; S.status = ""; }
  if (e.k === "report" || e.k === "user") { S.lastStep = ""; S.live = ""; }
  renderFeed(e.k !== "tool");
  renderStatus();
}

function group(events) {
  const out = []; let steps = null;
  for (const e of events) {
    if (e.k === "tool") { if (!steps) { steps = { k: "steps", items: [] }; out.push(steps); } steps.items.push({ label: e.label, id: e.id }); continue; }
    if (e.k === "tool-result" && !e.ok && steps) { const it = steps.items.find((x) => x.id === e.id); if (it) it.fail = e.snippet; continue; }
    if (e.k === "text" || e.k === "user" || e.k === "report" || e.k === "phase") steps = null;
    out.push(e);
  }
  return out;
}
function reportHtml(e) {
  const body = e.body ? `<details ${e.status === "draft" ? "open" : ""}><summary>${e.status === "draft" ? "Spec-Entwurf" : "Details"}</summary><pre>${esc(e.body)}</pre></details>` : "";
  const pr = e.pr ? `<div><a class="btn" style="margin-top:8px" href="${esc(e.pr)}" target="_blank" rel="noopener noreferrer">Pull Request öffnen</a></div>` : "";
  const cost = e.costUsd ? `<div style="color:var(--dim);font-size:12px;margin-top:6px">Lauf: $${Number(e.costUsd).toFixed(2)}</div>` : "";
  const M = {
    done: ["", "Fertig"], question: ["warn", "Rückfrage"], draft: ["warn", "Spec-Entwurf zur Freigabe"], "spec-ready": ["ok", "Spec liegt vor"],
    built: ["", "Gebaut, Abnahme folgt"], accepted: ["ok", "Abnahme bestanden"], rework: ["warn", "Abnahme nicht bestanden, zurück in den Bau"],
    unresolved: ["warn", "Abnahme nicht bestanden, du entscheidest"], failed: ["bad", "Fehlgeschlagen"], none: ["bad", "Kein Ergebnis gemeldet"],
  }[e.status] ?? ["", e.status];
  const q = e.question ? `<div style="margin-top:6px">${md(e.question)}</div>` : "";
  const err = e.error ? `<details><summary>Fehlerausgabe</summary><pre>${esc(e.error)}</pre></details>` : "";
  return `<div class="report ${M[0]}"><h4>${M[1]}</h4>${e.summary ? `<div>${md(e.summary)}</div>` : ""}${q}${body}${err}${pr}${cost}</div>`;
}
function renderFeed(stick = true) {
  const feed = $("#feed"); if (!feed) return;
  const near = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
  const html = group(S.events).map((e) => {
    switch (e.k) {
      case "user": return `<div class="msg user">${md(e.text)}</div>`;
      case "text": return `<div class="msg claude">${md(e.text)}</div>`;
      case "steps": return `<details class="steps"><summary>${e.items.length} Schritt${e.items.length > 1 ? "e" : ""}: ${esc(e.items.at(-1).label.slice(0, 60))}</summary><ul>${e.items.map((i) => `<li class="${i.fail ? "fail" : ""}">${esc(i.label)}${i.fail ? ` ✗ ${esc(i.fail.slice(0, 120))}` : ""}</li>`).join("")}</ul></details>`;
      case "phase": return `<div class="divider">${PHASE[e.phase] ?? e.phase}${e.kind === "rework" ? " · Nachbesserung" : ""}</div>`;
      case "report": return reportHtml(e);
      case "notice": return `<div class="notice">${esc(e.text)}</div>`;
      default: return "";
    }
  }).join("");
  feed.innerHTML = html + '<div id="live"></div>';
  renderLive();
  if (stick && near) feed.scrollTop = feed.scrollHeight;
}
function renderLive() {
  const el = $("#live"); if (!el) return;
  el.innerHTML = S.live ? `<div class="msg claude">${md(S.live)}</div>` : "";
  const feed = $("#feed"); if (feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160) feed.scrollTop = feed.scrollHeight;
}
function renderStatus() {
  const el = $("#status"); if (!el || !S.task) return;
  const t = S.task;
  if (t.state === "running" || t.state === "queued") {
    const what = S.live ? "schreibt …" : S.status || S.lastStep || (t.state === "queued" ? "Wartet auf einen freien Platz" : "arbeitet …");
    el.innerHTML = `<span class="pulse"></span><span class="txt">${esc(PHASE[t.phase] ?? "")} · ${esc(what)}</span>${t.runningSince ? `<span>${mmss(t.runningSince)}</span>` : ""}<button class="bad" id="stop">Stopp</button>`;
    $("#stop").onclick = () => api(`/api/tasks/${t.id}/stop`, { method: "POST" }).catch((e) => alert(e.message));
  } else {
    el.innerHTML = `<span class="chip ${t.state}">${esc(S.labels[t.state] ?? t.state)}</span><span class="txt">${esc(t.repo.split("/")[1])} · ${esc(t.branch)}</span>${t.costUsd ? `<span>$${t.costUsd.toFixed(2)}</span>` : ""}`;
  }
}
function renderChrome() {
  const t = S.task; if (!t) return;
  $("#ttl").innerHTML = `${esc(t.title)}<div class="sub">${esc(t.repo)} → ${esc(t.base)}</div>`;
  const a = $("#actions");
  const btns = [];
  if (t.state === "draft") btns.push(`<button class="ok" data-a="approve">Spec freigeben</button>`);
  if (t.state === "review" && t.pr) btns.push(`<a class="btn" href="${esc(t.pr)}" target="_blank" rel="noopener noreferrer">Pull Request</a>`, `<button class="ok" data-a="merge">Mergen</button>`);
  if (t.state === "review" || t.state === "idle" || t.state === "failed" || t.state === "question") btns.push(`<button class="bad" data-a="close">Schließen</button>`);
  a.innerHTML = btns.join("");
  a.querySelectorAll("button[data-a]").forEach((b) => b.onclick = async () => {
    const act = b.dataset.a;
    if (act === "merge" && !confirm(`Pull Request in ${t.base} mergen?`)) return;
    if (act === "close" && !confirm("Aufgabe schließen? Der Branch bleibt bestehen.")) return;
    b.disabled = true;
    try { await api(`/api/tasks/${t.id}/${act}`, { method: "POST" }); } catch (e) { alert(e.message); b.disabled = false; }
  });
  const closed = t.state === "merged" || t.state === "closed";
  $("#cf").style.display = closed ? "none" : "flex";
  $("#msg").placeholder = t.state === "draft" ? "Änderungswunsch zum Entwurf …" : t.state === "question" ? "Antwort …" : t.state === "review" ? "Änderungswunsch …" : "Nachricht an Claude …";
  $("#send").disabled = t.state === "running" || t.state === "queued";
  renderStatus();
}
function renderAll(stick) { renderChrome(); renderFeed(stick); const f = $("#feed"); if (f) f.scrollTop = f.scrollHeight; }
async function send(e) {
  e.preventDefault();
  const ta = $("#msg"), text = ta.value.trim(); if (!text) return;
  $("#send").disabled = true;
  try { await api(`/api/tasks/${S.task.id}/message`, { method: "POST", body: { text } }); ta.value = ""; ta.style.height = "auto"; }
  catch (err) { alert(err.message); $("#send").disabled = false; }
}
async function showDiff() {
  const el = document.createElement("div"); el.className = "sheet";
  el.innerHTML = `<div><div class="row" style="margin:0 0 8px"><h3 style="margin:0;flex:1">Änderungen</h3><button id="x">Schließen</button></div><div class="diff" id="d">Lädt …</div></div>`;
  document.body.appendChild(el); $("#x").onclick = () => el.remove(); el.onclick = (e) => { if (e.target === el) el.remove(); };
  const j = await api(`/api/tasks/${S.task.id}/diff`).catch((e) => ({ diff: String(e.message) }));
  $("#d").innerHTML = j.diff ? j.diff.split("\n").map((l) => `<div class="${l.startsWith("+") && !l.startsWith("+++") ? "a" : l.startsWith("-") && !l.startsWith("---") ? "d" : l.startsWith("@@") || l.startsWith("diff ") ? "h" : ""}">${esc(l) || " "}</div>`).join("") : "Noch keine Änderungen auf dem Branch.";
}

function route() {
  const id = location.hash.slice(1);
  (id ? showTask(id) : showList()).catch((e) => { if (e.message !== "login") $app.innerHTML = `<main><div class="empty">${esc(e.message)}<br><br><a class="btn" href="#">Zur Liste</a></div></main>`; });
}
window.addEventListener("hashchange", route);
if ("Notification" in window && Notification.permission === "default") document.addEventListener("click", () => Notification.requestPermission(), { once: true });
route();
