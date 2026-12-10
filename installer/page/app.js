// The CrowdCode™ app's page: setup (welcome, license, install, report), then home
// (projects, running sessions, update, uninstall, quit). It talks only to the app on
// this computer; reading the state every few seconds also tells the app the page is open.
"use strict";

const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "welcome", "license", "install", "report", "home", "bye"];
let state = null;
let step = "welcome"; // before the license is agreed: welcome, then license
let gone = false;
let startedInstall = false;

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
  $("quitTop").hidden = !["welcome", "license", "install", "report"].includes(view);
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

function renderHome(s) {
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
  renderHome(s);
  show("home");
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
    setTimeout(loop, state?.install?.running ? 1000 : 4000);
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
  $("uninstall").addEventListener("click", async () => {
    const s = state;
    if (!confirm(`Remove CrowdCode™ from this computer?\n\nThis closes the open projects and removes CrowdCode™ and its folder:\n${s.appDir}\n\nYour projects, and your CrowdCode™ settings and history (${s.settingsDir}), stay.`)) {
      return;
    }
    try {
      await api("uninstall");
    } catch (e) {
      toast(e.message);
      return;
    }
    const more = s.platform === "darwin" ? " To remove the app itself too, drag CrowdCode from Applications to the Trash." : s.platform === "win32" ? " Its Start menu entry and its entry in Settings › Apps are removed too." : " To remove the app itself too, remove CrowdCode™ in the Software app.";
    bye("CrowdCode™ was removed", `Your projects, settings and history stay.${more} You can close this tab.`);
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
