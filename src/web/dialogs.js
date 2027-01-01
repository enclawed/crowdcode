// The menu's dialogs: each menu item opens one here, with buttons, choices, fields, progress
// bars and a clear result. Nothing in them is a command to type: each calls the session's own
// functions (web-session.mjs: info, act, dialog) or runs a job whose events (setup-events.mjs)
// are drawn by setup-view.js, as the model setup is. Text from the session is put in the page as
// text (textContent), never HTML.
//
// CrowdDialogs.init({ api, record }) once; CrowdDialogs.open(name). app.js hands over the job
// events of a dialog (claim/feed/end) and the questions asked while a dialog is open (adopt).
"use strict";

(function () {
  let api = null;
  let record = null; // the microphone (app.js): record(ms) -> a WAV Blob
  let current = null; // { name, back, body, asks }
  const jobs = new Map(); // tag -> { view, text, ended, onDone }
  const byId = new Map(); // proc id -> tag

  // ---------- small parts ----------
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const btn = (label, cls, onClick) => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  const buttons = (...bs) => {
    const d = el("div", "buttons");
    d.append(...bs.filter(Boolean));
    return d;
  };
  const dim = (t) => el("p", "dlg-dim", t);
  const result = (box, ok, text) => {
    box.replaceChildren(el("p", ok ? "dlg-ok" : "dlg-bad", `${ok ? "✓" : "✗"} ${text}`));
  };
  const loading = (box, t = "Loading …") => {
    const p = el("p", "dlg-dim");
    p.append(el("span", "spinner"), document.createTextNode(` ${t}`));
    box.replaceChildren(p);
  };
  const kv = (rows) => {
    const t = el("dl", "dlg-kv");
    for (const [k, v, cls] of rows) {
      if (v === undefined || v === null || v === "") continue;
      t.append(el("dt", null, k), el("dd", cls ?? null, String(v)));
    }
    return t;
  };
  const toggle = (label, on, onChange, note) => {
    const l = el("label", "dlg-toggle");
    const i = el("input");
    i.type = "checkbox";
    i.checked = Boolean(on);
    i.addEventListener("change", () => onChange(i.checked, i));
    const words = el("span");
    words.append(el("span", null, label));
    if (note) words.append(el("small", "dlg-dim", note));
    l.append(i, words);
    return l;
  };
  const when = (t) => {
    if (!t) return "";
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString();
  };
  const gb = (n) => (n == null ? null : `${n < 10 ? Number(n).toFixed(1) : Math.round(n)} GB`);
  const errText = (e) => String(e?.message ?? e);

  // ---------- the modal ----------
  function shell(name, title, { wide = false } = {}) {
    close();
    const back = el("div", "dlg-back");
    const box = el("section", `dlg${wide ? " wide" : ""}`);
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", title);
    const head = el("header", "dlg-head");
    head.append(el("h2", null, title), btn("✕", "icon-btn dlg-x", () => close()));
    head.lastChild.setAttribute("aria-label", "Close");
    const body = el("div", "dlg-body");
    const asks = el("div", "dlg-asks");
    box.append(head, body, asks);
    back.append(box);
    back.addEventListener("mousedown", (e) => {
      if (e.target === back) close();
    });
    document.body.append(back);
    current = { name, back, body, asks, box };
    setTimeout(() => box.querySelector("button.primary, input, select, button:not(.dlg-x)")?.focus(), 30);
    return body;
  }
  function close() {
    if (!current) return;
    // A job still running in this dialog (a download, an install): stopped only if the person says so.
    const running = [...jobs.values()].filter((j) => !j.ended && !j.finished && current.box.contains(j.root));
    if (running.length) {
      if (!window.confirm("Stop what this window is doing? (A download continues where it stopped when you start it again.)")) return;
      for (const j of running) {
        if (j.id) api("procStop", { id: j.id }).catch(() => {});
      }
    }
    // Questions still open go back to the conversation, where they can be answered.
    const open = [...current.asks.children].filter((c) => !c.classList.contains("done"));
    current.back.remove();
    current = null;
    if (open.length) window.CrowdDialogs.onOrphans?.(open);
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && current) close();
  });

  // ---------- jobs: events drawn by setup-view.js ----------
  /** Run job `action` (fixes.mjs) in `box`; resolves to its done event once it ends. */
  function job(box, action, args = {}, { onEnd = null } = {}) {
    const tag = `${action}-${Math.random().toString(36).slice(2, 10)}`;
    const root = el("div", "dlg-job");
    box.replaceChildren(root);
    return new Promise((resolve) => {
      const j = { text: "", ended: false, finished: false, id: null, done: null, root };
      j.view = window.CrowdSetup.create(root, {
        doneButton: false,
        send: (id, value) => api("procInput", { id: j.id, text: JSON.stringify({ id, value }) }).catch((e) => root.append(el("p", "dlg-bad", `not sent: ${errText(e)}`))),
        onDone: (ok, done) => {
          j.finished = true;
          onEnd?.(ok, done);
          resolve(done ?? { ok });
        },
      });
      j.view.render([], null);
      j.finish = (done) => resolve(done);
      jobs.set(tag, j);
      api("job", { action, args, tag })
        .then((r) => {
          j.id = r.id;
          byId.set(r.id, tag);
        })
        .catch((e) => {
          jobs.delete(tag);
          root.replaceChildren(el("p", "dlg-bad", `✗ Not started: ${errText(e)}`));
          resolve({ ok: false, text: errText(e) });
        });
    });
  }
  function draw(j) {
    const { events, answered } = window.CrowdSetup.parseLines(j.text);
    const lastQ = [...events].reverse().find((e) => e.type === "question");
    const done = events.find((e) => e.type === "done");
    j.view.render(events, lastQ && !answered.has(lastQ.id) && !done && !j.ended ? lastQ.id : null);
    if (j.ended && !done) {
      j.view.render([...events, { type: "done", ok: false, text: "It stopped before it finished." }], null);
    }
  }

  // ---------- the dialogs ----------
  const D = {};

  D.status = async () => {
    const body = shell("status", "Status", { wide: true });
    loading(body);
    try {
      const s = await api("dialog", { name: "status" });
      body.replaceChildren();
      const sec = (title, ...nodes) => {
        const d = el("div", "dlg-sec");
        d.append(el("h3", null, title), ...nodes);
        body.append(d);
      };
      sec(
        "Model",
        kv([
          ["In use", s.model.id],
          ["Runs on", `${s.model.kind} · ${s.model.baseUrl}`],
          ["Reads", ["text", ...s.model.reads].join(", ")],
          ["Context", s.model.context ? `${Math.round(s.model.context / 1024)}k tokens${s.usage?.contextPct != null ? `, ${s.usage.contextPct}% used` : ""}` : null],
          ["Tokens", s.usage ? `${s.usage.prompt} in, ${s.usage.completion} out` : "none yet"],
        ]),
      );
      const srv = el("ul", "dlg-list");
      for (const r of s.servers) {
        const li = el("li");
        li.append(el("span", `st ${r.answers ? "ok" : "fail"}`, r.answers ? "●" : "○"), el("span", null, `${r.name} (${r.role ?? "?"}) · ${r.model} · ${r.where} · ${r.answers ? "answering" : "not running"}`));
        srv.append(li);
      }
      sec("Model servers", s.servers.length ? srv : dim("This session uses a model server CrowdCode™ does not run."));
      sec(
        "Enclawed",
        kv([
          ["Engine", `Enclawed ${s.enclawed.version} (${s.enclawed.flavor})`],
          ["Policy", s.enclawed.policy],
          ["Enclaweder", s.enclaweder.bound ? `bound to this session${s.enclaweder.required ? ", required" : ""}` : s.enclaweder.required ? "required, but not bound" : "none bound (Enclawed uses software keys)", s.enclaweder.bound ? "dlg-ok" : null],
          ["Second factor", s.factor.available ? `${s.factor.name}; asked for: ${s.factor.scopes.length ? s.factor.scopes.join(", ") : "nothing yet"}` : "none enrolled", s.factor.available ? "dlg-ok" : null],
          ["Screen lock", s.factor.lockAfter ? `after ${s.factor.lockAfter} minute(s) without a key` : "only when you lock it"],
          ["Containment", s.containment?.text, s.containment?.ok ? "dlg-ok" : "dlg-warn"],
        ]),
      );
      sec(
        "This session",
        kv([
          ["Project", s.project],
          ["Tasks", `${s.stats.tasks}: ${s.stats.kept} kept, ${s.stats.rolledBack} rolled back`],
          ["Tool calls", `${s.stats.calls}: ${s.stats.asked} asked, ${s.stats.refused} refused`],
          ["Conversation", `${s.conversation.title ?? "untitled"} · ${s.conversation.messages} message(s)`],
          ["Learning", s.learning.text],
          ["Memory", `${s.memory.freeGb} GB free of ${s.memory.totalGb} GB; CrowdCode™ uses ${s.memory.crowdcodeMb} MB`],
          ["Version", `CrowdCode™ ${s.version}`],
        ]),
      );
      body.append(buttons(btn("Refresh", null, () => D.status()), btn("Close", "primary", close)));
    } catch (e) {
      result(body, false, `Status not read: ${errText(e)}`);
    }
  };

  D.models = async (role = "coder") => {
    const body = shell("models", "Models", { wide: true });
    const tabs = el("div", "dlg-tabs");
    const view = el("div");
    const tab = (label, r) => {
      const b = btn(label, role === r ? "on" : null, () => D.models(r));
      b.setAttribute("aria-pressed", String(role === r));
      return b;
    };
    tabs.append(tab("Coding model", "coder"), tab("Model for what you paste", "media"));
    body.append(tabs, view);
    if (role === "media") {
      view.append(dim("A second model reads screenshots, photos, sound and video for the coding model, unless the coding model reads them itself. Choose one from the list (scored for this computer), or search Hugging Face."));
      view.append(buttons(btn("Choose the model for what you paste", "primary", () => runModelJob(view, "choose-model", { role: "media" }))));
      return;
    }
    loading(view, "Scoring the models for this computer …");
    let m;
    try {
      m = await api("dialog", { name: "models" });
    } catch (e) {
      result(view, false, `The list did not load: ${errText(e)}`);
      return;
    }
    view.replaceChildren();
    view.append(kv([["In use", `${m.current.id} · ${m.current.runtime} · ${m.current.baseUrl}`]]));
    if (!m.current.managed) {
      view.append(dim(m.current.baseUrlGiven ? "This session was started with a model server of its own address: CrowdCode™ cannot switch it. Set up a model to let CrowdCode™ run it." : "CrowdCode™ does not run this model server, so it cannot switch it. Set up a model to let CrowdCode™ run it."));
      view.append(buttons(btn("Set up the models", "primary", () => D.setup())));
    }
    if (m.served.length) {
      view.append(el("h3", null, "Fine-tuning rounds this server has"));
      const ul = el("ul", "dlg-list");
      for (const r of m.served) {
        const li = el("li");
        li.append(el("span", "grow", `${r.id} (on ${r.parent})`), r.inUse ? el("span", "cs-tag rec", "in use") : btn("Use", "small", async (e) => {
          e.target.disabled = true;
          try {
            const x = await api("dialog", { name: "model-pick", args: { id: r.id } });
            li.append(el("span", "dlg-ok", x.text));
          } catch (err) {
            li.append(el("span", "dlg-bad", errText(err)));
          }
        }));
        ul.append(li);
      }
      view.append(ul);
    }
    const list = el("div", "cs-models");
    for (const x of m.models) {
      const card = el("div", `cs-model${x.inUse ? " chosen" : ""}${x.blocked ? " blocked" : ""}`);
      const b = el("div", "cs-mbody");
      const name = el("div", "cs-mname", x.name);
      if (x.inUse) name.append(el("span", "cs-tag rec", "in use"));
      if (x.reads?.includes("image")) name.append(el("span", "cs-tag", "reads images"));
      if (x.reads?.length && !x.reads.includes("image")) name.append(el("span", "cs-tag", `reads ${x.reads.join(", ")}`));
      if (x.have) name.append(el("span", "cs-tag", "downloaded"));
      b.append(name, el("div", "cs-mwords", x.words));
      const facts = [gb(x.sizeGb) && `${gb(x.sizeGb)}`, x.params && `${x.params < 10 ? x.params.toFixed(1) : Math.round(x.params)} billion parameters`, x.runtime && `runs with ${x.runtime}${x.runtimeInstalled ? "" : " (CrowdCode™ installs it)"}`].filter(Boolean);
      b.append(el("div", "cs-dim", facts.join(" · ")));
      if (x.blocked) b.append(el("div", "bad", x.blocked));
      let sel = null;
      if (x.runtimes?.length > 1) {
        sel = el("select");
        for (const rt of x.runtimes) {
          const o = el("option", null, `${rt.name}${rt.installed ? "" : " (installs it)"}`);
          o.value = rt.engine;
          sel.append(o);
        }
        sel.value = x.engine;
        const lab = el("label", "cs-runtime");
        lab.append(document.createTextNode("Runtime: "), sel);
        b.append(lab);
      }
      if (!x.inUse && !x.blocked && m.current.managed) {
        b.append(buttons(btn("Switch to this model", "primary small", () => runModelJob(view, "use-model", { id: x.id, ...(sel && sel.value !== x.engine ? { engine: sel.value } : {}) }))));
      }
      card.append(b);
      list.append(card);
    }
    view.append(list);
    const f = el("form", "row dlg-search");
    const i = el("input");
    i.placeholder = "Search Hugging Face (qwen coder), or give a model's id (Qwen/Qwen3-8B)";
    i.spellcheck = false;
    f.append(i, el("button", "primary", "Search"));
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      const t = i.value.trim();
      if (!t) return;
      if (/^[\w.-]+\/[\w.-]+$/.test(t)) runModelJob(view, "use-model", { id: t });
      else runModelJob(view, "choose-model", { search: t.slice(0, 100) });
    });
    view.append(el("h3", null, "Another model"), f);
  };
  /** A model got going (download, checks, test question), then this session switches to it. */
  async function runModelJob(box, action, args) {
    const jobBox = el("div");
    const after = el("div");
    box.replaceChildren(jobBox, after);
    const done = await job(jobBox, action, args);
    if (!done?.ok) {
      after.append(buttons(btn("Back to the models", null, () => D.models(args.role ?? "coder"))));
      return;
    }
    loading(after, "Switching this session to it (your conversation stays) …");
    try {
      const r = await api("dialog", { name: "model-reload" });
      result(after, r.ok, r.text);
    } catch (e) {
      result(after, false, errText(e));
    }
    after.append(buttons(btn("Close", "primary", close), btn("Back to the models", null, () => D.models(args.role ?? "coder"))));
  }

  D.setup = () => {
    const body = shell("setup", "Set up the models", { wide: true });
    const jobBox = el("div");
    const after = el("div");
    body.append(jobBox, after);
    job(jobBox, "setup").then(async (done) => {
      if (!done?.ok) return;
      loading(after, "Switching this session to it …");
      try {
        const r = await api("dialog", { name: "model-reload" });
        result(after, r.ok, r.text);
      } catch (e) {
        result(after, false, errText(e));
      }
      after.append(buttons(btn("Close", "primary", close)));
    });
  };

  D.receipt = async () => {
    const body = shell("receipt", "Last run receipt", { wide: true });
    loading(body);
    try {
      const r = await api("dialog", { name: "receipt" });
      body.replaceChildren();
      if (!r.receipt) {
        body.append(dim("No task has run in this session yet: each task gets a signed receipt of what it did."), buttons(btn("Close", "primary", close)));
        return;
      }
      const p = r.receipt.payload ?? r.receipt;
      body.append(el("p", r.ok ? "dlg-ok" : "dlg-bad", r.ok ? `✓ The signature and the chain of steps check out (${r.selfAttested ? "self-attested: signed by a software key" : "attested"}).` : `✗ Not valid: ${r.problems.join("; ")}`));
      body.append(
        kv([
          ["Outcome", r.outcome],
          ["Task", typeof p.task === "string" ? p.task.slice(0, 300) : (p.task?.text ?? null)],
          ["Model", p.model?.id ?? p.model ?? null],
          ["Run", p.run_id ?? p.runId ?? null],
          ["Started", when(p.started_at ?? p.startedAt)],
          ["Steps", Array.isArray(p.steps) ? p.steps.length : null],
          ["File", r.file],
        ]),
      );
      const det = el("details", "dlg-details");
      det.append(el("summary", null, "The whole receipt"), el("pre", "dlg-pre", r.json));
      const msg = el("div");
      const copy = btn("Copy", null, async () => {
        try {
          await navigator.clipboard.writeText(r.json);
          result(msg, true, "Copied.");
        } catch {
          result(msg, false, "This browser did not allow copying here: open The whole receipt and select it.");
        }
      });
      const down = btn("Download", "primary", () => {
        const a = el("a");
        a.href = URL.createObjectURL(new Blob([r.json], { type: "application/json" }));
        a.download = String(r.file).split(/[\\/]/).pop() || "receipt.json";
        document.body.append(a);
        a.click();
        setTimeout(() => (URL.revokeObjectURL(a.href), a.remove()), 1000);
      });
      body.append(det, buttons(down, copy, btn("Close", null, close)), msg);
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.undo = async () => {
    const body = shell("undo", "Undo the last task");
    loading(body);
    try {
      const u = await api("dialog", { name: "undo-preview" });
      body.replaceChildren();
      if (!u.ok) {
        body.append(dim(u.text[0].toUpperCase() + u.text.slice(1) + "."), buttons(btn("Close", "primary", close)));
        return;
      }
      const files = [...new Set(u.files)];
      body.append(el("p", null, `These ${files.length} file(s) go back to how they were before the last task. A file changed since then is never overwritten.`));
      const ul = el("ul", "dlg-list files");
      files.forEach((f) => ul.append(el("li", null, f)));
      body.append(ul);
      if (u.protectedBy) body.append(dim("Enclawed asks for your second factor first (below)."));
      const res = el("div");
      const go = btn("Undo", "primary danger-bg", async () => {
        go.disabled = true;
        loading(res, "Undoing …");
        try {
          const r = await api("dialog", { name: "undo" });
          result(res, r.ok, r.text);
        } catch (e) {
          result(res, false, errText(e));
        }
        res.append(buttons(btn("Close", "primary", close)));
      });
      body.append(buttons(go, btn("Cancel", null, close)), res);
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.approvals = async () => {
    const body = shell("approvals", '"Always" answers');
    loading(body);
    try {
      const r = await api("info", { name: "approvals" });
      body.replaceChildren(dim('When Enclawed asks before something runs, "Always in this project" lets the same kind of action run from then on without asking. Forget one and Enclawed asks again.'));
      if (!r.rules.length) {
        body.append(el("p", null, 'No "always" answers for this project.'), buttons(btn("Close", "primary", close)));
        return;
      }
      const res = el("div");
      const forget = async (id, b) => {
        b.disabled = true;
        loading(res, "Forgetting …");
        try {
          const x = await api("dialog", { name: "approvals-forget", args: { id } });
          result(res, x.ok, x.text);
          if (x.ok) setTimeout(() => current?.name === "approvals" && D.approvals(), 900);
        } catch (e) {
          result(res, false, errText(e));
          b.disabled = false;
        }
      };
      const ul = el("ul", "dlg-list");
      for (const x of r.rules) {
        const li = el("li");
        const b = btn("Forget", "small", () => forget(x.id, b));
        li.append(el("span", "grow", `${x.text}  (${String(x.created).slice(0, 10)})`), b);
        ul.append(li);
      }
      const all = btn("Forget all", "danger", () => forget("all", all));
      body.append(ul, buttons(all, btn("Close", "primary", close)), res);
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.factor = async () => {
    const body = shell("factor", "Second factor", { wide: true });
    loading(body);
    let f;
    try {
      f = await api("info", { name: "factor" });
    } catch (e) {
      result(body, false, errText(e));
      return;
    }
    body.replaceChildren(dim("Enclawed's second factor proves it is you: a passkey (Touch ID, Windows Hello, your phone), a FIDO2 security key, or an Enclaweder's code. CrowdCode™ asks for it only where you turn it on below; Enclawed checks it and records it in its audit log."));
    const work = el("div", "dlg-work");
    const run = async (action, args) => {
      body.querySelectorAll("button, input").forEach((x) => (x.disabled = true));
      const done = await job(work, action, args);
      work.append(buttons(btn(done?.ok ? "Done" : "Back", "primary", () => D.factor())));
    };
    body.append(el("h3", null, "Enrolled"));
    if (f.error) body.append(el("p", "dlg-warn", `Enclawed's enrollment could not be read: ${f.error}`));
    const ul = el("ul", "dlg-list");
    for (const c of f.enrolled) {
      const li = el("li");
      li.append(el("span", "grow", `${c.label} (${c.kind})`), btn("Remove", "small danger", () => run("factor-remove", { id: c.id })));
      ul.append(li);
    }
    for (const t of f.totp) ul.append(el("li", null, `${t.label} (authenticator app${t.counted ? "" : ", not counted here"})`));
    if (f.device) ul.append(el("li", null, `${f.device.label} (Enclaweder code${f.device.enrolled ? "" : ", not enrolled"})`));
    body.append(f.enrolled.length || f.totp.length || f.device ? ul : el("p", "dlg-warn", "None enrolled yet."));
    const label = el("input");
    label.placeholder = "A name for it (optional), e.g. MacBook Touch ID";
    label.maxLength = 60;
    body.append(el("div", "row", null));
    body.lastChild.append(label);
    const lab = () => (label.value.trim() ? { label: label.value.trim() } : {});
    body.append(buttons(btn("Add a passkey", "primary", () => run("factor-add", { kind: "passkey", ...lab() })), btn("Add a security key", null, () => run("factor-add", { kind: "key", ...lab() }))));
    if (f.enrolled.length) body.append(dim("Adding or removing one needs a factor you have already: Enclawed asks for it first."));
    body.append(el("h3", null, "When CrowdCode™ asks for it"));
    for (const s of f.scopes) {
      body.append(
        toggle(s.what, s.on, (on, box) => {
          box.checked = !on; // it changes once the job says so
          run("factor-scope", { scope: s.id, on });
        }),
      );
    }
    body.append(dim("Turning one off needs the factor (so nobody else at this computer can loosen it)."));
    if (current?.name === "factor" && window.CrowdDialogs.inSession) {
      body.append(el("h3", null, "Screen lock"));
      const sel = el("select");
      for (const [v, t] of [["", "Only when I lock it"], ["5", "After 5 minutes without a key"], ["15", "After 15 minutes"], ["30", "After 30 minutes"], ["60", "After an hour"]]) {
        const o = el("option", null, t);
        o.value = v;
        sel.append(o);
      }
      sel.value = f.lockAfter ? String(f.lockAfter) : "";
      if (f.lockAfter && !sel.value) {
        sel.append(new Option(`After ${f.lockAfter} minutes`, String(f.lockAfter)));
        sel.value = String(f.lockAfter);
      }
      const lmsg = el("div");
      sel.addEventListener("change", async () => {
        loading(lmsg, "Saving …");
        try {
          const r = await api("dialog", { name: "lock-after", args: { minutes: sel.value ? Number(sel.value) : null } });
          result(lmsg, r.ok, r.text);
        } catch (e) {
          result(lmsg, false, errText(e));
        }
      });
      const row = el("label", "dlg-field");
      row.append(el("span", null, "Lock by itself"), sel);
      body.append(row, lmsg);
    }
    body.append(work);
  };

  D.enclaweder = async () => {
    const body = shell("enclaweder", "Enclaweder");
    loading(body, "Looking for an Enclaweder …");
    let x;
    try {
      x = await api("info", { name: "enclaweder" });
    } catch (e) {
      result(body, false, errText(e));
      return;
    }
    body.replaceChildren(dim("The Enclaweder is Enclawed's hardware key. Plugged in, Enclawed binds it to each session: it checks every gated action, a session starts with the code it checks, and unplugging it stops CrowdCode™ until it is back."));
    const ok = x.found?.connected && x.found.where === "here" && x.found.reachable !== false;
    body.append(el("p", ok ? "dlg-ok" : x.found?.connected ? "dlg-warn" : null, `${ok ? "✓ " : ""}${x.text[0].toUpperCase()}${x.text.slice(1)}.`));
    if (x.wsl) body.append(dim("This is WSL: an Enclaweder plugged into Windows is passed into WSL once (Windows asks you to allow it), then it reaches WSL by itself after every replug."));
    if (x.platform === "linux" && !x.wsl) body.append(dim("On Linux, using it without administrator rights needs a udev rule; setting it up asks for your password in the system's own window."));
    const work = el("div", "dlg-work");
    const reqMsg = el("div");
    body.append(
      toggle("Require it: CrowdCode™ will not start without it", x.required, async (on, box) => {
        if (!window.CrowdDialogs.inSession) {
          box.checked = !on;
          const done = await job(work, "enclaweder", {});
          work.append(buttons(btn("Done", "primary", () => D.enclaweder())));
          return done;
        }
        loading(reqMsg, "Saving …");
        try {
          const r = await api("dialog", { name: "enclaweder-require", args: { on } });
          result(reqMsg, r.ok, r.text);
          if (!r.ok) box.checked = !on;
        } catch (e) {
          result(reqMsg, false, errText(e));
          box.checked = !on;
        }
      }, x.env === "required" ? "An administrator requires it on this computer already." : null),
      reqMsg,
    );
    body.append(
      buttons(
        btn(x.found?.connected ? "Set it up again" : "Find and set up my Enclaweder", "primary", async () => {
          body.querySelectorAll("button, input").forEach((b) => (b.disabled = true));
          await job(work, "enclaweder", {});
          work.append(buttons(btn("Done", "primary", () => D.enclaweder())));
        }),
        btn("Check again", null, () => D.enclaweder()),
      ),
      work,
    );
  };

  // Windows sandbox: shared programs (shared-programs.mjs): a card per program that lets every
  // Windows sandbox reach one of its objects, each with a "Block" checkbox, saved through Enclawed
  // (its second factor asked here when a choice made before changes).
  D.shared = async () => {
    const body = shell("shared", "Windows sandbox: shared programs", { wide: true });
    const work = el("div", "dlg-work");
    body.replaceChildren(dim("Enclawed runs the agent's commands in a Windows sandbox. Some programs on this PC let every sandbox reach one of their objects; here you choose which ones contained commands may not reach."), work);
    const done = await job(work, "shared-objects", {});
    work.append(buttons(btn(done?.ok ? "Done" : "Try again", "primary", () => (done?.ok ? close() : D.shared()))));
  };

  D.dictation = async () => {
    const body = shell("dictation", "Dictation");
    loading(body);
    let v;
    try {
      v = await api("info", { name: "voice" });
    } catch (e) {
      result(body, false, errText(e));
      return;
    }
    body.replaceChildren();
    const work = el("div", "dlg-work");
    if (!v.setUp) {
      body.append(el("p", null, "Dictation writes down what you say into the message box. It needs a small speech model on this computer: Voxtral Mini, about 3.2 GB to download, run by llama.cpp next to your coding model."));
      body.append(buttons(btn("Set up dictation", "primary", async () => {
        body.querySelectorAll("button").forEach((b) => (b.disabled = true));
        await job(work, "voice", {});
        work.append(buttons(btn("Done", "primary", () => D.dictation())));
      })), work);
      return;
    }
    body.append(kv([["Speech model", `${v.model} (${v.engine})`], ["Now", v.answers ? "running" : "starts with the session's model servers"]]));
    const mic = document.getElementById("micSelect");
    if (mic) {
      const row = el("label", "dlg-field");
      const sel = mic.cloneNode(true);
      sel.id = "";
      sel.value = mic.value;
      sel.addEventListener("change", () => {
        mic.value = sel.value;
        mic.dispatchEvent(new Event("change"));
      });
      row.append(el("span", null, "Microphone"), sel);
      body.append(row);
    }
    const res = el("div");
    const test = btn("Test: record 4 seconds", "primary", async () => {
      if (!record) return;
      test.disabled = true;
      try {
        loading(res, "Recording … say something");
        const blob = await record(4000);
        loading(res, "Writing it down …");
        const r = await api("voice", null, { raw: blob, headers: { "Content-Type": "audio/wav" } });
        result(res, Boolean(r.text), r.text ? `Heard: "${r.text}"` : "Nothing was heard. Check the microphone above.");
      } catch (e) {
        result(res, false, errText(e));
      }
      test.disabled = false;
    });
    body.append(buttons(test, btn("Close", null, close)), res, dim("In the message box, the microphone button (or Ctrl+R) records; your words go into the box."));
  };

  const confirmDialog = (name, title, text, yes, dialogName) => {
    const body = shell(name, title);
    body.append(el("p", null, text));
    const res = el("div");
    const go = btn(yes, "primary", async () => {
      go.disabled = true;
      loading(res, "Working …");
      try {
        const r = await api("dialog", { name: dialogName });
        result(res, r.ok !== false, r.text[0].toUpperCase() + r.text.slice(1));
      } catch (e) {
        result(res, false, errText(e));
      }
      res.append(buttons(btn("Close", "primary", close)));
    });
    body.append(buttons(go, btn("Cancel", null, close)), res);
  };
  D.compact = () => confirmDialog("compact", "Compact the conversation", "The earlier part of the conversation is summarized, to free the model's context. The recent messages stay as they are. (This also happens by itself when the context fills up.)", "Compact", "compact");
  D.clear = () => confirmDialog("clear", "New conversation", "Start a fresh conversation: the model forgets this one. Your files stay exactly as they are, and this conversation stays in Past conversations.", "Start a new conversation", "clear");

  D.report = () => {
    const body = shell("report", "Report a bug", { wide: true });
    body.append(dim("The report is shown to you in full before anything is sent. It never includes your code; your name, home folder and computer name are removed."));
    const f = el("form", "dlg-form");
    const what = el("textarea");
    what.rows = 4;
    what.placeholder = "What went wrong?";
    const exp = el("textarea");
    exp.rows = 2;
    exp.placeholder = "What did you expect instead? (optional)";
    const sec = el("input");
    sec.type = "checkbox";
    const secL = el("label", "dlg-check");
    secL.append(sec, document.createTextNode(" It is a security problem (sent privately by email, never as a public issue)"));
    f.append(what, exp, secL, buttons(el("button", "primary", "Show the report")));
    const prev = el("div");
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!what.value.trim()) {
        what.focus();
        return;
      }
      loading(prev, "Making the report …");
      try {
        const r = await api("dialog", { name: "report-preview", args: { what: what.value, expected: exp.value, security: sec.checked } });
        f.hidden = true;
        prev.replaceChildren();
        const title = el("input");
        title.value = r.title;
        const tl = el("label", "dlg-field");
        tl.append(el("span", null, "Title"), title);
        const opts = [];
        const check = (label, key) => {
          const i = el("input");
          i.type = "checkbox";
          const l = el("label", "dlg-check");
          l.append(i, document.createTextNode(` ${label}`));
          opts.push([key, i]);
          return l;
        };
        prev.append(tl, el("pre", "dlg-pre", r.preview));
        if (r.hasError) prev.append(check("Leave out the error message", "dropError"));
        if (r.logs) prev.append(check(`Leave out the ${r.logs} log line(s)`, "dropLogs"));
        if (r.askBoard) prev.append(check("Show my GitHub name on the enclawed.com bug hunters board", "board"));
        prev.append(dim(r.sendsTo === "email" ? "Send opens your mail program with a draft to Enclawed's security team." : r.sendsTo === "github" ? "Send files it as a GitHub issue (with your GitHub account when the GitHub command-line tool is signed in; otherwise it opens the issue page, filled in, to check and submit)." : "Send opens the GitHub issue page, filled in: check it there and press Submit."));
        const res = el("div");
        const send = btn("Send", "primary", async () => {
          send.disabled = true;
          loading(res, "Sending …");
          const args = { id: r.id, title: title.value };
          for (const [k, i] of opts) args[k] = i.checked;
          try {
            const x = await api("dialog", { name: "report-send", args });
            result(res, x.ok, x.text);
            if (x.link) {
              const a = el("a", null, "Open the issue page");
              a.href = x.link;
              a.target = "_blank";
              a.rel = "noopener noreferrer";
              res.append(a);
            }
          } catch (err) {
            result(res, false, errText(err));
          }
          res.append(buttons(btn("Close", "primary", close)));
        });
        prev.append(buttons(send, btn("Cancel", null, close)), res);
      } catch (err) {
        result(prev, false, errText(err));
      }
    });
    body.append(f, prev);
    setTimeout(() => what.focus(), 40);
  };

  D.bugs = async () => {
    const body = shell("bugs", "Your bug hunt");
    loading(body);
    try {
      const b = await api("info", { name: "bugs" });
      body.replaceChildren(kv([["Points", b.points], ["Rank", b.rank], ["Streak", `${b.streak} day(s); longest ${b.longest}`]]));
      if (b.next) {
        const p = el("progress");
        p.max = 1;
        p.value = b.progress;
        body.append(p, dim(`${b.toNext} point(s) to ${b.next}`));
      }
      if (b.badges.length) {
        body.append(el("h3", null, "Badges"));
        const ul = el("ul", "dlg-list");
        b.badges.forEach((x) => ul.append(el("li", null, `${x.name}: ${x.what}`)));
        body.append(ul);
      }
      body.append(el("h3", null, "Your reports"));
      if (!b.reports.length) body.append(dim("None yet. A report that gets confirmed earns 50 points; fixed, 100."));
      const ul = el("ul", "dlg-list");
      for (const r of b.reports) {
        const li = el("li");
        li.append(el("span", "grow", `${r.number ? `#${r.number} ` : ""}${r.title} · ${r.status}`));
        if (r.url) {
          const a = el("a", null, "open");
          a.href = r.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          li.append(a);
        }
        ul.append(li);
      }
      body.append(ul, buttons(btn("Report a bug", "primary", () => D.report()), btn("Close", null, close)));
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.servers = async () => {
    const body = shell("servers", "Model servers", { wide: true });
    loading(body);
    try {
      const r = await api("info", { name: "servers" });
      body.replaceChildren();
      if (r.error) body.append(el("p", "dlg-bad", r.error));
      if (!r.servers.length) {
        body.append(el("p", null, "No model server is set up yet."), buttons(btn("Set up the models", "primary", () => D.setup())));
        return;
      }
      const work = el("div", "dlg-work");
      for (const s of r.servers) {
        const card = el("div", "dlg-card");
        const head = el("div", "dlg-card-head");
        head.append(el("span", `st ${s.answers ? "ok" : "fail"}`, s.answers ? "●" : "○"), el("b", null, `${s.name}`), el("span", "dlg-dim", ` ${s.role ?? ""} · ${s.model}`));
        card.append(head, el("div", "dlg-dim", `${s.where} · ${s.answers ? "answering" : "not running"}${s.managed ? " · started by CrowdCode™" : ""}`));
        const row = buttons();
        if (!s.answers && window.CrowdDialogs.inSession && s.kind === "local") {
          row.append(btn("Start", "primary small", async (e) => {
            e.target.disabled = true;
            loading(work, "Starting the model servers (this session's) …");
            try {
              const x = await api("dialog", { name: "model-reload" });
              result(work, x.ok, x.text);
            } catch (err) {
              result(work, false, errText(err));
            }
            setTimeout(() => current?.name === "servers" && D.servers(), 1500);
          }));
        }
        if (s.logTail) {
          const det = el("details", "dlg-details");
          det.append(el("summary", null, "Show the log"), el("pre", "dlg-pre", s.logTail));
          card.append(det);
        }
        card.append(row);
        body.append(card);
      }
      body.append(
        buttons(
          btn("Stop the servers no session uses", null, async () => {
            await job(work, "servers-stop", {});
            work.append(buttons(btn("Refresh", "primary", () => D.servers())));
          }),
          btn("Refresh", null, () => D.servers()),
        ),
        work,
      );
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  const FIXABLE = ["install-runtime", "servers-stop", "state-private"];
  const FIX_LABEL = (a) => ({ setup: "Set up a model", "change-model": "Choose a model", "install-runtime": `Install ${{ "llama.cpp": "llama.cpp", vllm: "vLLM", airllm: "AirLLM", trainer: "the training environment" }[a.args?.engine] ?? ""}`, "servers-stop": "Stop the model servers left running", "state-private": "Make the state folder private", doctor: "Check again" })[a.action] ?? "Fix";
  D.doctor = async () => {
    const body = shell("doctor", "Check everything", { wide: true });
    loading(body, "Checking what CrowdCode™ needs …");
    try {
      const r = await api("info", { name: "doctor" });
      body.replaceChildren(el("p", r.fails ? "dlg-bad" : "dlg-ok", r.fails ? `${r.fails} problem(s) to fix${r.warns ? `, ${r.warns} warning(s)` : ""}.` : `Everything CrowdCode™ needs is in place${r.warns ? ` (${r.warns} warning(s))` : ""}.`));
      const ul = el("ul", "list checks dlg-checks");
      for (const c of r.checks) {
        const li = el("li");
        const what = el("div", "what");
        what.append(el("div", "area", c.area), el("div", null, c.text));
        if (c.fix) what.append(el("div", "dlg-dim", c.fix));
        li.append(el("span", `st ${c.status}`, c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗"), what);
        if (c.action && c.action.action !== "doctor") {
          const work = el("div", "dlg-work");
          const b = btn(FIX_LABEL(c.action), "small primary", async () => {
            if (!FIXABLE.includes(c.action.action)) {
              D.setup();
              return;
            }
            b.disabled = true;
            await job(work, c.action.action, c.action.args ?? {});
            work.append(dim("Checking again …"));
            setTimeout(() => current?.name === "doctor" && D.doctor(), 1200);
          });
          li.append(b);
          what.append(work);
        }
        ul.append(li);
      }
      body.append(ul, buttons(btn("Check again", null, () => D.doctor()), btn("Close", "primary", close)));
    } catch (e) {
      result(body, false, `The check did not run: ${errText(e)}`);
    }
  };

  D.bench = async () => {
    const body = shell("bench", "Benchmark the model", { wide: true });
    const hist = el("div");
    const work = el("div", "dlg-work");
    body.append(dim("Coding tasks, each run headless and contained by Enclawed; hidden checks decide whether each passed. It takes a while (minutes to an hour, by model)."), buttons(btn("Start the benchmark", "primary", async (e) => {
      e.target.disabled = true;
      const done = await job(work, "bench", {});
      if (done?.result) {
        const ul = el("ul", "dlg-list");
        for (const x of done.result.results) ul.append(el("li", x.status === "pass" ? "dlg-ok" : "dlg-bad", `${x.status === "pass" ? "✓" : x.status === "refused" ? "⊘" : "✗"} ${x.id} · ${x.seconds} s`));
        work.append(el("h3", null, `${done.result.passed}/${done.result.runs} passed`), ul);
      }
      showHistory();
    })), work, hist);
    const showHistory = async () => {
      try {
        const r = await api("info", { name: "bench" });
        hist.replaceChildren(el("h3", null, "Earlier results"));
        if (!r.history.length) hist.append(dim("None yet."));
        const ul = el("ul", "dlg-list");
        for (const h of r.history.slice().reverse()) ul.append(el("li", null, `${when(h.at)} · ${h.passed}/${h.runs} (${Math.round(h.rate * 100)}%)${h.weighted != null ? ` · weighted ${Math.round(h.weighted * 100)}%` : ""} · ${h.seconds} s · ${h.model}${h.adapter && h.adapter !== h.model ? ` (${h.adapter})` : ""}`));
        hist.append(ul);
      } catch (e) {
        result(hist, false, errText(e));
      }
    };
    showHistory();
  };

  D.training = async () => {
    const body = shell("training", "Review sessions for training", { wide: true });
    loading(body);
    try {
      const r = await api("info", { name: "training" });
      body.replaceChildren(dim("Every task you finish is kept here as a candidate. Approved ones teach the next fine-tuning round; a session that held a credential is dropped and never used."));
      if (!r.candidates.length) {
        body.append(el("p", null, "No sessions kept yet."), buttons(btn("Close", "primary", close)));
        return;
      }
      const res = el("div");
      const act = async (name, args) => {
        try {
          const x = await api("act", { name, args });
          result(res, x.ok, x.text);
          D.training();
        } catch (e) {
          result(res, false, errText(e));
        }
      };
      const ul = el("ul", "dlg-list");
      for (const c of r.candidates) {
        const li = el("li");
        const words = el("div", "grow");
        words.append(el("div", null, `#${c.n} ${c.ask || "(no words)"}`), el("small", "dlg-dim", [c.project, c.field, c.result, c.approved ? "approved" : null].filter(Boolean).join(" · ")));
        li.append(words);
        if (!c.dropped) li.append(c.approved ? btn("Revoke", "small", () => act("training-revoke", { runId: c.runId })) : btn("Approve", "small primary", () => act("training-approve", { runId: c.runId })));
        li.append(btn("Forget", "small danger", () => act("training-forget", { runId: c.runId })));
        ul.append(li);
      }
      body.append(buttons(btn("Approve all", "primary", () => act("training-approve-all", {})), btn("Fine-tune now", null, () => D.train()), btn("Close", null, close)), res, ul);
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.train = () => {
    const body = shell("train", "Fine-tune now", { wide: true });
    body.append(dim("A fine-tuning round teaches the model the sessions you approved. First the plan: what it learns, how (the tier), how long it takes and the memory it needs. Then Start: it trains, and Enclawed's gate keeps the round only if the model did not get worse."));
    const work = el("div", "dlg-work");
    const lines = el("div");
    const show = (done) => {
      if (done?.lines?.length) {
        const pre = el("pre", "dlg-pre", done.lines.join("\n"));
        lines.replaceChildren(pre);
      }
    };
    const plan = btn("Show the plan", "primary", async () => {
      plan.disabled = start.disabled = true;
      show(await job(work, "train", { dryRun: true }));
      plan.disabled = start.disabled = false;
    });
    const start = btn("Start", null, async () => {
      plan.disabled = start.disabled = true;
      const done = await job(work, "train", {});
      show(done);
      lines.append(buttons(btn("Fine-tuning rounds", "primary", () => D.rounds()), btn("Close", null, close)));
    });
    body.append(buttons(plan, start, btn("Review sessions first", null, () => D.training())), work, lines);
  };

  D.rounds = async () => {
    const body = shell("rounds", "Fine-tuning rounds", { wide: true });
    loading(body);
    try {
      const r = await api("info", { name: "rounds" });
      body.replaceChildren(dim("The newest round on the model's base is the one in use."));
      if (!r.rounds.length) {
        body.append(el("p", null, "No rounds yet."), buttons(btn("Fine-tune now", "primary", () => D.train()), btn("Close", null, close)));
        return;
      }
      const res = el("div");
      const ul = el("ul", "dlg-list");
      for (const x of r.rounds.slice().reverse()) {
        const li = el("li");
        const words = el("div", "grow");
        words.append(el("div", null, x.name), el("small", "dlg-dim", [`on ${x.base}`, x.created?.slice(0, 10), x.lessons != null ? `${x.lessons} lesson(s)` : null, x.rank ? `rank ${x.rank}` : null, x.live ? "learned live" : null, x.fields.join(", "), x.importedFrom ? `from ${x.importedFrom}` : null].filter(Boolean).join(" · ")));
        const rm = btn("Remove", "small danger", async () => {
          if (!rm.dataset.sure) {
            rm.dataset.sure = "1";
            rm.textContent = "Remove for good?";
            return;
          }
          rm.disabled = true;
          loading(res, `Removing ${x.name} …`);
          try {
            const y = await api("act", { name: "round-remove", args: { name: x.name } });
            result(res, y.ok, y.text);
            setTimeout(() => current?.name === "rounds" && D.rounds(), 1000);
          } catch (e) {
            result(res, false, errText(e));
          }
        });
        li.append(words, rm);
        ul.append(li);
      }
      body.append(ul, res, buttons(btn("Close", "primary", close)));
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.conversations = async () => {
    const body = shell("conversations", "Past conversations", { wide: true });
    loading(body);
    try {
      const r = await api("info", { name: "conversations" });
      body.replaceChildren();
      if (!r.conversations.length) {
        body.append(el("p", null, "No conversations kept yet."), buttons(btn("Close", "primary", close)));
        return;
      }
      const res = el("div");
      const ul = el("ul", "dlg-list");
      for (const c of r.conversations) {
        const li = el("li");
        const words = el("div", "grow");
        words.append(el("div", null, c.title || "(untitled)"), el("small", "dlg-dim", `${when(c.updated)} · ${c.count} message(s) · ${c.here ? "this project" : String(c.project_dir ?? "").split(/[\\/]/).pop()}`));
        li.append(words, btn("Resume", "small primary", async (e) => {
          e.target.disabled = true;
          try {
            const x = await api("dialog", { name: "resume", args: { id: c.id } });
            result(res, x.ok, x.text);
          } catch (err) {
            result(res, false, errText(err));
          }
        }));
        ul.append(li);
      }
      body.append(res, ul);
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  const INSTALL = { vllm: ["vLLM", "Runs models on NVIDIA GPUs, fast. Installed in CrowdCode™'s own folder (a Python environment), about 10 GB."], "llama.cpp": ["llama.cpp", "Runs GGUF models on any computer: Apple GPUs, NVIDIA, AMD, or the processor. Installed in CrowdCode™'s own folder."], trainer: ["the training environment", "PyTorch and the fine-tuning libraries (MLX on a Mac), for fine-tuning rounds. Installed in CrowdCode™'s own folder."] };
  D.install = async (engine) => {
    const [name, what] = INSTALL[engine];
    const body = shell(`install-${engine}`, `Install ${name}`);
    body.append(el("p", null, what));
    const state = el("div");
    const work = el("div", "dlg-work");
    body.append(state, work);
    loading(state, "Looking for it …");
    try {
      const r = await api("info", { name: "runtimes" });
      const have = r.runtimes[engine];
      state.replaceChildren(el("p", have ? "dlg-ok" : null, have ? `✓ Installed${typeof have === "string" ? `: ${have}` : have.kind ? ` (trains on the ${have.kind})` : ""}.` : "Not installed yet."));
      state.append(buttons(btn(have ? "Install again (the newest)" : `Install ${name}`, "primary", async (e) => {
        e.target.disabled = true;
        await job(work, "install-runtime", { engine });
        work.append(buttons(btn("Done", "primary", () => D.install(engine))));
      })));
    } catch (e) {
      result(state, false, errText(e));
    }
  };

  D.learn = async () => {
    const body = shell("learn", "Live learning");
    loading(body);
    try {
      const l = await api("dialog", { name: "learn" });
      body.replaceChildren(dim("While this session runs, CrowdCode™ can learn from its tasks in the background: a small round now and then, kept only if Enclawed's gate finds the model did not get worse. Off unless you turn it on, for this session only."));
      const msg = el("div");
      body.append(
        toggle("Learn from this session", l.on, async (on, box) => {
          loading(msg, on ? "Turning it on …" : "Turning it off …");
          try {
            const r = await api("dialog", { name: "learn-set", args: { on } });
            result(msg, r.ok, r.text);
            box.checked = r.on;
          } catch (e) {
            result(msg, false, errText(e));
            box.checked = !on;
          }
        }, l.cannot),
        msg,
        el("p", "dlg-dim", l.text),
      );
      if (l.rounds.length) {
        const ul = el("ul", "dlg-list");
        for (const x of l.rounds) ul.append(el("li", x.result === "kept" ? "dlg-ok" : null, `Round ${x.n}: ${x.result === "kept" ? `kept as ${x.round}` : x.result === "rejected" ? `not kept (${x.reasons.join("; ")})` : `did not finish`}`));
        body.append(el("h3", null, "This session's rounds"), ul);
      }
    } catch (e) {
      result(body, false, errText(e));
    }
  };

  D.help = () => {
    const body = shell("help", "Help");
    const items = [
      ["Status", "the model, its servers, Enclawed, the second factor and this session's numbers"],
      ["Models", "switch the coding model, or search Hugging Face for another"],
      ["Undo the last task", "put back the files the last task changed"],
      ["Second factor", "passkeys and security keys, and when CrowdCode™ asks for one"],
      ["Enclaweder", "Enclawed's hardware key"],
      ["Check everything", "what CrowdCode™ needs, with a Fix button where something is missing"],
    ];
    const ul = el("ul", "dlg-list");
    for (const [a, b] of items) ul.append(el("li", null, `${a}: ${b}`));
    body.append(el("p", null, "Every menu item opens its own window like this one. Type into the message box what you want done in your code; paste or drop files and screenshots onto it."), ul);
    const f = el("form", "row");
    const i = el("input");
    i.placeholder = "Ask the user guide, e.g. how do I attach a screenshot?";
    f.append(i, el("button", "primary", "Ask"));
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!i.value.trim()) return;
      await api("send", { text: `/guide ${i.value.trim()}` }).catch(() => {});
      close();
    });
    body.append(el("h3", null, "The user guide"), f, dim("The answer appears in the conversation, with the guide's sections it comes from."));
  };

  // ---------- what app.js calls ----------
  window.CrowdDialogs = {
    inSession: true,
    init(o) {
      api = o.api;
      record = o.record ?? null;
      if (o.inSession === false) this.inSession = false;
    },
    open(name, arg) {
      const fn = D[name];
      if (!fn) return false;
      fn(arg);
      return true;
    },
    /** A container in a dialog for something app.js draws (pairing, devices). */
    panel(name, title) {
      return shell(name, title);
    },
    close,
    get openName() {
      return current?.name ?? null;
    },
    /** A job's proc started: drawn in its dialog when one asked for it (its tag). */
    claim(ev) {
      if (!ev.tag || !jobs.has(ev.tag)) return false;
      byId.set(ev.id, ev.tag);
      jobs.get(ev.tag).id = ev.id;
      return true;
    },
    feed(ev) {
      const tag = byId.get(ev.id);
      const j = tag && jobs.get(tag);
      if (!j) return false;
      // As app.js keeps a command's output: live pieces appended, a catch-up's whole run replaced.
      j.segs ??= [];
      if (ev.answered !== undefined) {
        j.open = false;
        j.segs.push({ start: ev.seq, text: `\n${ev.answered}\n` });
      } else if (ev.replace || ev.firstSeq !== undefined) {
        const seg = j.segs.find((x) => x.start === ev.firstSeq);
        if (seg) seg.text = ev.text;
        else j.segs.push({ start: ev.firstSeq, text: ev.text });
        j.open = true;
      } else if (j.open && j.segs.length) {
        j.segs.at(-1).text += ev.text;
      } else {
        j.segs.push({ start: ev.seq, text: ev.text });
        j.open = true;
      }
      j.text = j.segs.map((x) => x.text).join("");
      draw(j);
      return true;
    },
    end(ev) {
      const tag = byId.get(ev.id);
      const j = tag && jobs.get(tag);
      if (!j) return false;
      j.ended = true;
      draw(j);
      const { events } = window.CrowdSetup.parseLines(j.text);
      j.finish?.(events.find((e) => e.type === "done") ?? { ok: ev.code === 0 });
      return true;
    },
    /** A question asked while a dialog is open (Enclawed's code, a yes/no): shown in the dialog. */
    adopt(card) {
      if (!current) return false;
      current.asks.append(card);
      card.scrollIntoView({ block: "nearest" });
      return true;
    },
  };
})();
