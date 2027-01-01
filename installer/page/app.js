// The CrowdCode™ app's page: setup (welcome, license, install, report), the model setup
// (setup-view.js, from the installed CrowdCode™'s `ccode setup --events`), then home (the
// model, projects, running sessions, update, uninstall, quit). It talks only to the app on
// this computer; reading the state every few seconds also tells the app the page is open.
// Nothing here asks the person to type a command.
"use strict";

const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "welcome", "license", "install", "report", "setup", "doctor", "home", "bye"];
let state = null;
let step = "welcome"; // before the license is agreed: welcome, then license
let gone = false;
let startedInstall = false;
let mode = null; // "setup" (the model setup or a fix is shown) or "doctor"
let setupDismissed = false;
const setup = { job: null, since: 0, events: [], open: null, view: null, timer: null, title: "" };

async function api(name, body = {}) {
  const r = await fetch(`/api/${name}`, { method: "POST", headers: { "Content-Type": "application/json", "X-CrowdCode": "1" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(j.error || `error ${r.status}`);
  }
  return j;
}

function show(view) {
  for (const v of VIEWS) {
    $(`v-${v}`).hidden = v !== view;
  }
  $("quitTop").hidden = !["welcome", "license", "install", "report", "setup"].includes(view);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) {
    e.className = cls;
  }
  if (text !== undefined) {
    e.textContent = text;
  }
  return e;
}

let toastTimer = null;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 6000);
}

function bye(title, text) {
  gone = true;
  $("byeTitle").textContent = title;
  $("byeText").textContent = text;
  show("bye");
}

async function loadLicense() {
  try {
    const r = await fetch("/api/license");
    const j = await r.json();
    $("licenseText").textContent = `${j.license.trim()}\n\n${"—".repeat(24)}\n\n${j.notice.trim()}`;
  } catch {
    $("licenseText").textContent = "The license could not be loaded. Close this tab and start CrowdCode™ again.";
  }
}

function renderInstall(s) {
  const i = s.install;
  $("installTitle").textContent = s.installed && i.target && i.target !== s.installed ? `Updating CrowdCode™ to ${i.target}` : `Installing CrowdCode™${i.target ? ` ${i.target}` : ""}`;
  $("installPhase").textContent = i.phase || "Starting …";
  const pct = Math.min(99, Math.round((i.fetched / Math.max(1, i.expected)) * 100));
  if (i.fetched > 0) {
    $("installBar").value = pct;
    $("installCount").textContent = `${i.fetched} of about ${i.expected} packages downloaded`;
  } else {
    $("installBar").removeAttribute("value");
    $("installCount").textContent = i.checked > 0 ? `${i.checked} packages checked` : "";
  }
  const log = $("installLog");
  log.textContent = i.lines.join("\n");
  log.scrollTop = log.scrollHeight;
}

function renderReport(s) {
  const i = s.install;
  $("reportTitle").textContent = i.ok ? `CrowdCode™ ${i.target ?? s.installed} is installed` : "CrowdCode™ was not installed";
  $("reportError").hidden = !i.error;
  $("reportError").textContent = i.error;
  $("reportText").hidden = !i.report;
  $("reportText").textContent = i.report;
  $("reportLog").hidden = i.ok || !i.lines.length;
  $("reportLog").textContent = i.lines.join("\n");
  $("reportOk").hidden = !i.ok && !s.installed;
  $("reportOk").textContent = "Continue";
  $("retry").hidden = Boolean(i.ok);
}

function renderModel(s) {
  const m = s.model ?? { servers: [] };
  const list = $("modelList");
  list.replaceChildren();
  $("modelNone").hidden = !m.known || m.configured;
  $("changeModel").textContent = m.configured ? "Change model" : "Set up a model";
  for (const x of m.servers ?? []) {
    const li = el("li");
    const what = el("div", "what");
    const name = el("div", "name");
    name.append(el("span", `dot ${x.up ? "" : x.there ? "off" : "bad"}`), document.createTextNode(x.label));
    const where = x.kind === "url" ? "a server at an address" : x.kind === "ssh" ? "another computer (SSH)" : `this computer${x.runtime ? `, with ${x.runtime}` : ""}`;
    what.append(name, el("div", "path", `${x.role === "media" ? "Reads what you paste" : "Coding model"} · ${where}`));
    li.append(what, el("span", "dim small", x.up ? "running now" : x.there ? "ready: starts when a project opens" : "missing: set it up again"));
    list.append(li);
  }
}

function renderHome(s) {
  renderModel(s);
  $("updateBanner").hidden = !s.updateAvailable;
  $("updateText").textContent = `Update available: CrowdCode™ ${s.latest} (you have ${s.installed})`;
  $("update").textContent = `Update to ${s.latest}`;
  $("versionLine").textContent = `CrowdCode™ ${s.installed} · app ${s.installerVersion}`;

  const ses = $("sessions");
  ses.replaceChildren();
  $("sessionsCard").hidden = !s.sessions.length;
  for (const x of s.sessions) {
    const li = el("li");
    const what = el("div", "what");
    const name = el("div", "name");
    name.append(el("span", "dot"), document.createTextNode(x.name));
    what.append(name, el("div", "path", x.dir + (x.lan ? " · phones allowed" : "")));
    li.append(what);
    if (x.url) {
      const a = el("a", "", "Open");
      a.href = x.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      li.append(a);
    } else {
      li.append(el("span", "dim small", "starting …"));
    }
    const close = el("button", "small", "Close");
    close.addEventListener("click", async () => {
      close.disabled = true;
      await api("close", { id: x.id }).catch((e) => toast(e.message));
      refresh();
    });
    li.append(close);
    ses.append(li);
  }

  const list = $("projects");
  list.replaceChildren();
  $("noProjects").hidden = s.projects.length > 0;
  const running = new Set(s.sessions.map((x) => x.dir));
  for (const p of s.projects) {
    const li = el("li");
    const what = el("div", "what");
    what.append(el("div", "name", p.dir.split(/[\\/]/).filter(Boolean).pop() || p.dir), el("div", "path", p.dir));
    const lan = el("label");
    const box = el("input");
    box.type = "checkbox";
    box.checked = Boolean(p.lan);
    box.addEventListener("change", () => api("project", { dir: p.dir, lan: box.checked }).catch((e) => toast(e.message)));
    lan.append(box, document.createTextNode("Allow phones on this network"));
    const open = el("button", "small primary", running.has(p.dir) ? "Show" : "Open");
    open.addEventListener("click", () => openDir(p.dir, box.checked));
    const forget = el("button", "small", "Remove from list");
    forget.addEventListener("click", async () => {
      await api("forget", { dir: p.dir }).catch((e) => toast(e.message));
      refresh();
    });
    li.append(what, lan, open, forget);
    list.append(li);
  }
}

function render() {
  const s = state;
  if (!s) {
    show("loading");
    return;
  }
  // The Windows sandbox's shared programs: a Windows-only dialog.
  $("openShared").hidden = s.platform !== "win32";
  if (!s.installed && !s.agreed) {
    show(step);
    return;
  }
  if (s.install.running) {
    renderInstall(s);
    show("install");
    return;
  }
  if (s.install.done && (!s.install.seen || !s.installed)) {
    renderReport(s);
    show("report");
    return;
  }
  if (!s.installed) {
    if (!startedInstall) {
      startedInstall = true;
      api("install").then(refresh, (e) => toast(e.message));
    }
    renderInstall(s);
    show("install");
    return;
  }
  if (mode === "doctor") {
    show("doctor");
    return;
  }
  if (s.setupRunning && mode !== "setup") {
    openSetup(null);
  }
  if (mode === "setup") {
    show("setup");
    return;
  }
  if (s.model?.known && !s.model.configured && !s.setupSkipped && !setupDismissed) {
    openSetup({ kind: "setup" });
    show("setup");
    return;
  }
  renderHome(s);
  show("home");
}

// ---------- the model setup (and fixes), drawn by setup-view.js ----------

/** Show the setup; `start`: { kind: "setup" } or { kind: "fix", fix, label } to start one (null: follow the one running). */
async function openSetup(start) {
  mode = "setup";
  setup.title = start?.kind === "fix" ? start.label : "Set up your AI model";
  $("setupTitle").textContent = setup.title;
  $("setupIntro").hidden = start?.kind === "fix";
  if (!setup.view) {
    setup.view = window.CrowdSetup.create($("setupRoot"), {
      send: (id, value) => {
        setup.open = null;
        api("setupAnswer", { job: setup.job, question: id, value }).catch((e) => toast(e.message));
      },
      onDone: () => closeSetup(),
      restart: () => openSetup({ kind: "setup" }),
    });
  }
  setup.events = [];
  setup.since = 0;
  setup.open = null;
  setup.view.render([], null);
  try {
    if (start) {
      const r = await api("setupStart", start);
      setup.job = r.job;
    }
  } catch (e) {
    toast(e.message);
  }
  pollSetup();
}

async function pollSetup() {
  clearTimeout(setup.timer);
  if (mode !== "setup" || gone) {
    return;
  }
  try {
    const r = await (await fetch(`/api/setup?since=${setup.since}`)).json();
    if (r.job && r.job !== setup.job) {
      setup.job = r.job;
      setup.events = [];
    }
    if (r.job) {
      for (const ev of r.events) {
        const i = ev.type === "progress" ? setup.events.findIndex((x) => x.type === "progress" && x.step === ev.step && x === setup.events[setup.events.length - 1]) : -1;
        if (i >= 0) setup.events[i] = ev;
        else setup.events.push(ev);
      }
      setup.since = r.seq;
      setup.open = r.open;
      setup.view.render(setup.events, r.open);
      $("setupStop").hidden = !r.running || Boolean(r.done);
      $("setupLater").hidden = r.running && !r.done ? true : Boolean(r.done?.ok);
    }
  } catch {
    // the next poll tries again
  }
  setup.timer = setTimeout(pollSetup, 600);
}

function closeSetup() {
  clearTimeout(setup.timer);
  mode = null;
  setupDismissed = true;
  api("model").catch(() => {}).then(refresh);
}

// ---------- check this computer (doctor), with a Fix button where a fix exists ----------

const PAGE_FIXES = ["install-runtime", "servers-stop", "state-private", "enclaweder", "voice", "factor-add", "factor-scope", "factor-remove", "shared-objects"];

// ---------- the home page's dialogs: Second factor, Enclaweder, Dictation ----------
// Each shows what the installed CrowdCode™ reports (app-info); each change runs as a job in the
// setup view (its questions, Enclawed's codes, progress and result), then home again.

function tool(title) {
  $("toolTitle").textContent = title;
  const body = $("toolBody");
  body.replaceChildren(el("p", "dim", "Loading …"));
  if (!$("toolDialog").open) $("toolDialog").showModal();
  return body;
}
function toolButton(label, cls, onClick) {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
function toolJob(fix, label) {
  $("toolDialog").close();
  runFix(fix, label);
}

async function openFactor() {
  const body = tool("Second factor");
  let f;
  try {
    f = await api("info", { name: "factor" });
  } catch (e) {
    body.replaceChildren(el("p", "bad", e.message));
    return;
  }
  body.replaceChildren(el("p", "dim", "Enclawed's second factor proves it is you: a passkey (Touch ID, Windows Hello, your phone), a FIDO2 security key, or an Enclaweder's code. CrowdCode™ asks for it only where you turn it on below."));
  body.append(el("h3", null, "Enrolled"));
  const ul = el("ul", "list");
  for (const c of f.enrolled) {
    const li = el("li");
    li.append(el("div", "what", `${c.label} (${c.kind})`), toolButton("Remove", "small danger", () => toolJob({ action: "factor-remove", args: { id: c.id } }, `Remove ${c.label}`)));
    ul.append(li);
  }
  if (f.device) ul.append(el("li", null, `${f.device.label} (Enclaweder code)`));
  body.append(f.enrolled.length || f.device ? ul : el("p", "warn", "None enrolled yet."));
  const name = el("input");
  name.type = "text";
  name.placeholder = "A name for it (optional), e.g. MacBook Touch ID";
  name.maxLength = 60;
  const lab = () => (name.value.trim() ? { label: name.value.trim() } : {});
  const row = el("div", "buttons");
  row.append(toolButton("Add a passkey", "primary", () => toolJob({ action: "factor-add", args: { kind: "passkey", ...lab() } }, "Add a passkey")), toolButton("Add a security key", null, () => toolJob({ action: "factor-add", args: { kind: "key", ...lab() } }, "Add a security key")));
  body.append(name, row, el("h3", null, "When CrowdCode™ asks for it"));
  for (const sc of f.scopes) {
    const l = el("label", "toggle");
    const i = el("input");
    i.type = "checkbox";
    i.checked = sc.on;
    i.addEventListener("change", () => {
      const on = i.checked;
      i.checked = !on;
      toolJob({ action: "factor-scope", args: { scope: sc.id, on } }, on ? "Ask for the second factor" : "Stop asking for the second factor");
    });
    l.append(i, el("span", null, sc.what));
    body.append(l);
  }
  body.append(el("p", "dim small", "Turning one off, or removing a factor, needs the factor (so nobody else at this computer can loosen it)."));
}

async function openEnclaweder() {
  const body = tool("Enclaweder");
  let x;
  try {
    x = await api("info", { name: "enclaweder" });
  } catch (e) {
    body.replaceChildren(el("p", "bad", e.message));
    return;
  }
  const ok = x.found?.connected && x.found.where === "here" && x.found.reachable !== false;
  body.replaceChildren(el("p", "dim", "The Enclaweder is Enclawed's hardware key. Plugged in, Enclawed binds it to each session: it checks every gated action, and unplugging it stops CrowdCode™ until it is back."));
  body.append(el("p", ok ? "ok" : x.found?.connected ? "warn" : null, `${x.text[0].toUpperCase()}${x.text.slice(1)}.`), el("p", null, x.required ? "Required: CrowdCode™ starts only with it connected." : "Not required: without it, Enclawed uses software keys."));
  if (x.wsl) body.append(el("p", "dim small", "This is WSL: an Enclaweder plugged into Windows is passed into WSL once (Windows asks you to allow it), then it reaches WSL by itself after every replug."));
  if (x.platform === "linux" && !x.wsl) body.append(el("p", "dim small", "On Linux, using it without administrator rights needs a udev rule: setting it up asks for your password in the system's own window."));
  const row = el("div", "buttons");
  row.append(toolButton(x.found?.connected ? "Set it up again (and choose whether to require it)" : "Find and set up my Enclaweder", "primary", () => toolJob({ action: "enclaweder", args: {} }, "Set up the Enclaweder")), toolButton("Check again", null, () => openEnclaweder()));
  body.append(row);
}

async function openDictation() {
  const body = tool("Dictation");
  let v;
  try {
    v = await api("info", { name: "voice" });
  } catch (e) {
    body.replaceChildren(el("p", "bad", e.message));
    return;
  }
  body.replaceChildren();
  if (v.setUp) {
    body.append(el("p", "ok", `Dictation is set up: ${v.model} (${v.engine}) starts with each project's models.`), el("p", "dim", "In a project's page, the microphone button (or Ctrl+R) records; the menu's Dictation lets you choose the microphone and try it."));
    return;
  }
  body.append(el("p", null, "Dictation writes down what you say into the message box. It needs a small speech model on this computer: Voxtral Mini, about 3.2 GB to download, run by llama.cpp next to your coding model."));
  const row = el("div", "buttons");
  row.append(toolButton("Set up dictation", "primary", () => toolJob({ action: "voice", args: {} }, "Set up dictation")));
  body.append(row);
}

// The Windows sandbox's shared programs (shared-programs.mjs): a card per program that lets
// every Windows sandbox reach one of its objects, with a "Block" checkbox, saved through Enclawed.
function openShared() {
  const body = tool("Windows sandbox: shared programs");
  body.replaceChildren(
    el("p", null, "Enclawed runs the agent's commands in a Windows sandbox. Some programs on this PC let every sandbox reach one of their objects, which Windows does not stop. Choose which ones contained commands may not reach; Enclawed keeps your choice, and changing a choice you made before asks for its second factor."),
  );
  const row = el("div", "buttons");
  row.append(toolButton("Review the shared programs", "primary", () => toolJob({ action: "shared-objects", args: {} }, "Windows sandbox: shared programs")));
  body.append(row);
}

async function openDoctor() {
  mode = "doctor";
  show("doctor");
  $("doctorIntro").textContent = "Checking what CrowdCode™ needs …";
  $("doctorList").replaceChildren();
  try {
    const r = await api("doctor");
    $("doctorIntro").textContent = r.fails ? `${r.fails} problem(s) to fix${r.warns ? `, ${r.warns} warning(s)` : ""}.` : `Everything CrowdCode™ needs is in place${r.warns ? ` (${r.warns} warning(s))` : ""}.`;
    for (const c of r.checks) {
      const li = el("li");
      const what = el("div", "what");
      what.append(el("div", "area", c.area), el("div", null, c.text));
      if (c.fix) what.append(el("div", "dim small", c.fix));
      li.append(el("span", `st ${c.status}`, c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗"), what);
      if (c.action) {
        const label = fixLabel(c.action);
        li.append(
          el("button", "small primary", label),
        );
        li.lastChild.addEventListener("click", () => runFix(c.action, label));
      }
      $("doctorList").append(li);
    }
  } catch (e) {
    $("doctorIntro").textContent = `The check did not run: ${e.message}`;
  }
}

function fixLabel(a) {
  const names = { "llama.cpp": "llama.cpp", vllm: "vLLM", airllm: "AirLLM" };
  return { setup: "Set up a model", "change-model": "Choose a model", "install-runtime": `Install ${names[a.args?.engine] ?? "the training environment"}`, "servers-stop": "Stop the model servers left running", "state-private": "Make the state folder private", doctor: "Check again" }[a.action] ?? "Fix";
}

function runFix(action, label) {
  if (PAGE_FIXES.includes(action.action)) {
    openSetup({ kind: "fix", fix: action, label });
  } else if (action.action === "doctor") {
    openDoctor();
  } else {
    openSetup({ kind: "setup" });
  }
  render();
}

async function refresh() {
  if (gone) {
    return;
  }
  try {
    const r = await fetch("/api/state");
    if (r.status === 401) {
      bye("This page has expired", "Start CrowdCode™ again from its icon.");
      return;
    }
    state = await r.json();
    render();
  } catch {
    bye("CrowdCode™ has stopped", "You can close this tab. To start CrowdCode™ again, use its icon.");
  }
}

// The page reads the state every few seconds (every second while installing); this is also its heartbeat.
async function loop() {
  await refresh();
  if (!gone) {
    setTimeout(loop, state?.install?.running || state?.setupRunning ? 1000 : 4000);
  }
}

async function openDir(dir, lan) {
  const msg = $("openMsg");
  const name = String(dir).split(/[\\/]/).filter(Boolean).pop() || dir;
  msg.hidden = false;
  msg.className = "msg";
  msg.textContent = `Starting CrowdCode™ in ${name} …`;
  try {
    const r = await api("open", { dir, lan });
    msg.textContent = r.already ? `${name} is already open: its tab was shown again.` : `${name} opened in a new tab.`;
  } catch (e) {
    msg.className = "msg bad";
    msg.textContent = e.message;
  }
  refresh();
}

function wire() {
  $("changeModel").addEventListener("click", () => {
    openSetup({ kind: "setup" });
    render();
  });
  $("checkComputer").addEventListener("click", () => openDoctor());
  $("openFactor").addEventListener("click", () => openFactor());
  $("openEnclaweder").addEventListener("click", () => openEnclaweder());
  $("openDictation").addEventListener("click", () => openDictation());
  $("openShared").addEventListener("click", () => openShared());
  $("toolClose").addEventListener("click", () => $("toolDialog").close());
  $("doctorBack").addEventListener("click", () => {
    mode = null;
    render();
  });
  $("doctorAgain").addEventListener("click", () => openDoctor());
  $("setupStop").addEventListener("click", async () => {
    if (confirm("Stop the setup? What is downloaded so far is kept, and the next setup continues from there.")) {
      await api("setupCancel").catch((e) => toast(e.message));
    }
  });
  $("setupLater").addEventListener("click", async () => {
    await api("skipSetup").catch(() => {});
    closeSetup();
  });
  $("toLicense").addEventListener("click", () => {
    step = "license";
    loadLicense();
    render();
  });
  $("agree").addEventListener("click", async () => {
    $("agree").disabled = true;
    try {
      await api("agree");
      startedInstall = true;
      await api("install");
    } catch (e) {
      toast(e.message);
    }
    $("agree").disabled = false;
    refresh();
  });
  $("disagree").addEventListener("click", async () => {
    await api("quit").catch(() => {});
    bye("CrowdCode™ was not installed", "Nothing was installed. You can close this tab.");
  });
  $("reportOk").addEventListener("click", async () => {
    await api("seen").catch(() => {});
    refresh();
  });
  $("retry").addEventListener("click", async () => {
    await api("install").catch((e) => toast(e.message));
    refresh();
  });
  $("update").addEventListener("click", async () => {
    if (state?.sessions?.length && !confirm("Projects that are open keep the version they started with until you close and open them again. Update now?")) {
      return;
    }
    await api("install").catch((e) => toast(e.message));
    refresh();
  });
  $("pick").addEventListener("click", async () => {
    $("pick").disabled = true;
    try {
      const r = await api("pick");
      if (r.noDialog) {
        $("typeForm").hidden = false;
        $("showType").hidden = true;
        $("typeDir").focus();
        toast("This computer has no folder dialog: type the folder's path.");
      } else if (r.dir) {
        await openDir(r.dir);
      }
    } catch (e) {
      toast(e.message);
    }
    $("pick").disabled = false;
  });
  $("showType").addEventListener("click", () => {
    $("typeForm").hidden = false;
    $("showType").hidden = true;
    $("typeDir").focus();
  });
  $("typeForm").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const d = $("typeDir").value.trim();
    if (d) {
      openDir(d);
    }
  });
  $("uninstall").addEventListener("click", () => {
    $("removeData").checked = false;
    $("uninstallDialog").showModal();
  });
  $("uninstallDialog").addEventListener("close", async () => {
    if ($("uninstallDialog").returnValue !== "remove") {
      return;
    }
    const s = state;
    const removeData = $("removeData").checked;
    try {
      await api("uninstall", { removeData });
    } catch (e) {
      toast(e.message);
      return;
    }
    const more = s.platform === "darwin" ? " To remove the app itself too, drag CrowdCode from Applications to the Trash." : s.platform === "win32" ? " Its Start menu entry and its entry in Settings › Apps are removed too." : " To remove the app itself too, remove CrowdCode™ in the Software app.";
    bye("CrowdCode™ was removed", `${removeData ? "Its settings, history and downloaded models were removed too; your projects stay." : "Your projects, settings, history and models stay."}${more} You can close this tab.`);
  });
  const doQuit = async () => {
    await api("quit").catch(() => {});
    bye("CrowdCode™ has stopped", "Open projects were closed. You can close this tab. To start CrowdCode™ again, use its icon.");
  };
  $("quit").addEventListener("click", doQuit);
  $("quitTop").addEventListener("click", doQuit);
}

wire();
loop();
