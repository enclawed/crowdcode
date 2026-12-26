// The model setup, drawn from `ccode setup --events` (src/setup-events.mjs): this computer,
// the questions as buttons and fields, each step with its progress bar and its check, and a
// failure with Retry. Shared by the desktop app's page (installer/page) and the session page
// (src/web). Text from the events is put in the page as text (textContent), never HTML.
//
// CrowdSetup.create(root, { send(id, value), onDone(ok, done), restart(), doneButton }) -> { render(events, open) }
//   doneButton: false: no Continue button; onDone is called as soon as the end is drawn.
//   events: every event so far; open: the id of the question waiting for an answer (null: none;
//   undefined: the last question not yet answered here).
"use strict";

(function () {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const button = (label, cls, onClick) => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  const bytes = (n) => (n == null ? "?" : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);
  const duration = (s) => (s == null ? null : s >= 5400 ? `${Math.round(s / 3600)} h` : s >= 90 ? `${Math.round(s / 60)} min` : `${Math.max(1, Math.round(s))} s`);

  /** The progress line of a step: "1.20 GB of 3.40 GB · 35% · 12.0 MB/s · 3 min left". */
  function progressText(p) {
    if (!p) return "";
    if (p.total) {
      const pct = Math.min(100, Math.floor((100 * (p.done ?? 0)) / p.total));
      const parts = [`${bytes(p.done ?? 0)} of ${bytes(p.total)}`, `${pct}%`];
      if (p.rate) parts.push(`${bytes(p.rate)}/s`);
      const left = duration(p.left);
      if (left && pct < 100) parts.push(`${left} left`);
      return `${p.text ? `${p.text}: ` : ""}${parts.join(" · ")}`;
    }
    return p.text ?? "";
  }

  function create(root, { send, onDone = () => {}, restart = null, doneButton = true }) {
    root.classList.add("cs");
    const comp = el("div", "cs-computer");
    const notices = el("div", "cs-notices");
    const steps = el("ol", "cs-steps");
    const qbox = el("div", "cs-question");
    const doneBox = el("div", "cs-done");
    root.replaceChildren(comp, steps, notices, qbox, doneBox);
    const answered = new Set();
    const openLogs = new Set();
    let shownQ = null;
    let shownDone = null;

    const answer = (q, value) => {
      answered.add(q.id);
      qbox.replaceChildren(el("p", "cs-dim", "…"));
      send(q.id, value);
    };

    function renderSteps(events) {
      const byId = new Map();
      for (const ev of events) {
        if (ev.type === "step") {
          const s = byId.get(ev.id) ?? { id: ev.id, log: [] };
          Object.assign(s, { title: ev.title, state: ev.state, detail: ev.detail ?? s.detail, reason: ev.state === "failed" ? ev.reason : null });
          if (ev.state === "running") s.progress = null;
          byId.set(ev.id, s);
        } else if (ev.type === "progress" && byId.has(ev.step)) {
          const s = byId.get(ev.step);
          s.progress = ev.total ? ev : { ...(s.progress?.total ? s.progress : {}), text: ev.text };
        } else if (ev.type === "log" && byId.has(ev.step)) {
          byId.get(ev.step).log.push(ev.text);
        }
      }
      steps.replaceChildren();
      for (const s of byId.values()) {
        const li = el("li", `cs-step ${s.state}`);
        const head = el("div", "cs-step-head");
        head.append(el("span", "cs-icon", s.state === "ok" ? "✓" : s.state === "failed" ? "✗" : "…"), el("span", "cs-title", s.title));
        li.append(head);
        if (s.state === "running") {
          const bar = el("progress", "cs-bar");
          if (s.progress?.total) {
            bar.max = s.progress.total;
            bar.value = Math.min(s.progress.total, s.progress.done ?? 0);
          }
          li.append(bar, el("div", "cs-ptext", progressText(s.progress) || "Working …"));
        } else if (s.state === "ok" && s.detail) {
          li.append(el("div", "cs-detail", s.detail));
        } else if (s.state === "failed") {
          li.append(el("div", "cs-reason", s.reason));
        }
        if (s.log.length) {
          const t = button(openLogs.has(s.id) ? "Hide the log" : "Show the log", "link cs-logbtn", () => {
            if (openLogs.has(s.id)) openLogs.delete(s.id);
            else openLogs.add(s.id);
            renderSteps(events);
          });
          li.append(t);
          if (openLogs.has(s.id)) {
            const pre = el("pre", "cs-log", s.log.slice(-200).join("\n"));
            li.append(pre);
            requestAnimationFrame(() => (pre.scrollTop = pre.scrollHeight));
          }
        }
        steps.append(li);
      }
    }

    function renderQuestion(q) {
      qbox.replaceChildren();
      if (!q) return;
      if (q.kind === "yesno") {
        qbox.append(el("h3", null, q.text), el("div", "buttons"));
        qbox.lastChild.append(button("Yes", q.default ? "primary" : "", () => answer(q, true)), button("No", q.default ? "" : "primary", () => answer(q, false)));
      } else if (q.kind === "text") {
        // A typed answer (a code Enclawed asks for): a PIN or password is masked, a one-time code readable.
        const f = el("form", "row");
        const i = el("input");
        i.type = q.secret ? "password" : "text";
        i.autocomplete = q.secret ? "current-password" : "one-time-code";
        i.spellcheck = false;
        const go = button("Send", "primary", () => answer(q, i.value));
        go.type = "submit";
        f.append(i, go);
        f.addEventListener("submit", (e) => {
          e.preventDefault();
          answer(q, i.value);
        });
        qbox.append(el("h3", null, q.text), f);
        setTimeout(() => i.focus(), 0);
      } else if (q.kind === "smi") {
        const f = el("form", "row");
        const i = el("input");
        i.type = "text";
        i.value = q.hint ?? "";
        i.spellcheck = false;
        i.autocomplete = "off";
        f.append(i, el("button", "primary", "Try this path"));
        f.addEventListener("submit", (e) => {
          e.preventDefault();
          if (i.value.trim()) answer(q, { path: i.value.trim() });
        });
        qbox.append(el("h3", null, q.text), f, el("div", "buttons"));
        qbox.lastChild.append(button("Continue without a GPU", "", () => answer(q, { path: null })));
      } else if (q.kind === "model") {
        renderModels(q);
      } else if (q.kind === "consent") {
        qbox.append(el("h3", null, "Allow CrowdCode™ to reach these computers?"), el("p", null, q.text));
        const ul = el("ul", "cs-hosts");
        for (const r of q.reasons ?? []) {
          const li = el("li");
          li.append(el("strong", null, r.why), el("div", "cs-dim", r.hosts.join(", ")));
          ul.append(li);
        }
        const lab = el("label", "cs-check");
        const box = el("input");
        box.type = "checkbox";
        box.checked = true;
        lab.append(box, document.createTextNode(` Also allow the usual code and package hosts (npm, PyPI, GitHub, crates.io, Go modules), so the agent's own downloads work too`));
        qbox.append(ul, lab, el("p", "cs-dim", "They are added to your Enclawed policy. You can change it any time; nothing else is allowed."), el("div", "buttons"));
        qbox.lastChild.append(button("Allow", "primary", () => answer(q, { allow: true, common: box.checked })), button("Don't allow", "", () => answer(q, { allow: false })));
      } else if (q.kind === "shared-objects") {
        qbox.append(el("h3", null, q.text));
        if (q.intro) qbox.append(el("p", null, q.intro));
        const cards = sharedCards(q.objects ?? [], q.choices ?? {});
        qbox.append(cards.root);
        if (q.factor) qbox.append(el("p", "cs-dim", "Changing a choice you made before asks for Enclawed's second factor."));
        qbox.append(el("div", "buttons"));
        qbox.lastChild.append(button("Save", "primary", () => answer(q, { choices: cards.values() })), button("Decide later", "", () => answer(q, { skip: true })));
      } else if (q.kind === "failed") {
        qbox.append(el("h3", "bad", "This step did not succeed"), el("p", null, q.text), el("div", "buttons"));
        qbox.lastChild.append(
          button(/download/.test(q.step ?? "") ? "Retry (the download continues where it stopped)" : "Retry", "primary", () => answer(q, "retry")),
          button("Choose another model", "", () => answer(q, "other")),
          button("Stop the setup", "", () => answer(q, "cancel")),
        );
      }
      const first = qbox.querySelector("input[type=text], button.primary");
      if (first) setTimeout(() => first.focus(), 30);
    }

    function renderModels(q) {
      qbox.append(el("h3", null, q.text));
      if (q.searched) qbox.append(el("p", "cs-dim", `Hugging Face models matching "${q.searched}":`));
      if (q.wantMedia && q.role === "coder") qbox.append(el("p", "cs-dim", "Models that read images see pasted pictures themselves; with any other, a second model reads them."));
      const list = el("div", "cs-models");
      let chosen = (q.models.find((m) => m.id === q.recommended) ?? q.models.find((m) => !m.blocked))?.id ?? null;
      const engineOf = new Map();
      const draw = () => {
        list.replaceChildren();
        if (!q.models.length) list.append(el("p", "cs-dim", "No model suits this computer well. Search for one below."));
        for (const m of q.models) {
          const card = el("label", `cs-model${m.id === chosen ? " chosen" : ""}${m.blocked ? " blocked" : ""}`);
          const r = el("input");
          r.type = "radio";
          r.name = `m-${q.id}`;
          r.checked = m.id === chosen;
          r.disabled = Boolean(m.blocked);
          r.addEventListener("change", () => {
            chosen = m.id;
            draw();
          });
          const body = el("div", "cs-mbody");
          const name = el("div", "cs-mname", m.name);
          if (m.id === q.recommended) name.append(el("span", "cs-tag rec", "recommended"));
          if (m.reads?.length) name.append(el("span", "cs-tag", `reads ${m.reads.join(", ")}`));
          if (m.have) name.append(el("span", "cs-tag", "already downloaded"));
          body.append(name, el("div", "cs-mwords", m.words));
          const facts = [];
          if (m.sizeGb) facts.push(`${m.sizeGb < 10 ? m.sizeGb.toFixed(1) : Math.round(m.sizeGb)} GB download`);
          if (m.params) facts.push(`${m.params < 10 ? m.params.toFixed(1) : Math.round(m.params)} billion parameters`);
          if (m.runtime) facts.push(`runs with ${m.runtime}${m.runtimeInstalled ? "" : " (CrowdCode™ installs it)"}`);
          body.append(el("div", "cs-dim", facts.join(" · ")));
          if (m.note) body.append(el("div", "cs-dim", m.note));
          if (m.gated) body.append(el("div", "cs-dim", "Needs its license accepted on huggingface.co first."));
          if (m.blocked) body.append(el("div", "bad", m.blocked));
          if (m.id === chosen && m.runtimes?.length > 1) {
            const sel = el("select");
            for (const rt of m.runtimes) {
              const o = el("option", null, `${rt.name}${rt.installed ? "" : " (installs it)"} · ${rt.how}`);
              o.value = rt.engine;
              sel.append(o);
            }
            sel.value = engineOf.get(m.id) ?? m.engine;
            sel.addEventListener("change", () => engineOf.set(m.id, sel.value));
            const lab = el("div", "cs-runtime");
            lab.append(document.createTextNode("Runtime: "), sel);
            body.append(lab);
          }
          card.append(r, body);
          list.append(card);
        }
      };
      draw();
      const go = button("Use this model", "primary", () => {
        if (!chosen) return;
        const m = q.models.find((x) => x.id === chosen);
        const engine = engineOf.get(chosen);
        answer(q, { id: chosen, ...(engine && engine !== m?.engine ? { engine } : {}) });
      });
      const buttons = el("div", "buttons");
      buttons.append(go);
      if (q.optional) buttons.append(button("Not now", "", () => answer(q, { skip: true })));
      const more = el("details", "cs-more");
      more.append(el("summary", null, "More models: search Hugging Face, or give a model's id"));
      const f = el("form", "row");
      const i = el("input");
      i.type = "text";
      i.placeholder = "A name to search for (qwen coder), or an id (Qwen/Qwen3-8B)";
      i.spellcheck = false;
      i.autocomplete = "off";
      f.append(i, el("button", null, "Search"));
      f.addEventListener("submit", (e) => {
        e.preventDefault();
        const t = i.value.trim();
        if (!t) return;
        answer(q, /^[\w.-]+\/[\w.-]+$/.test(t) ? { id: t } : { search: t });
      });
      more.append(f);
      qbox.append(list, buttons, more);
    }

    function render(events, open) {
      const computer = [...events].reverse().find((e) => e.type === "computer");
      comp.replaceChildren();
      if (computer) {
        comp.append(el("div", "cs-label", "This computer"), el("div", "cs-hw", computer.text));
      }
      notices.replaceChildren();
      const lastQ = [...events].reverse().find((e) => e.type === "question");
      const since = lastQ ? events.lastIndexOf(lastQ) : -1;
      // The notices since the last question was asked (or the last three).
      const recent = events.filter((e, i) => e.type === "notice" && (i > since - 4)).slice(-3);
      for (const n of recent) notices.append(el("p", `cs-notice ${n.level}`, n.text));
      renderSteps(events);
      const done = [...events].reverse().find((e) => e.type === "done");
      const openId = open === undefined ? (lastQ && !answered.has(lastQ.id) && !done ? lastQ.id : null) : open;
      const q = openId ? events.find((e) => e.type === "question" && e.id === openId) : null;
      if ((q?.id ?? null) !== shownQ) {
        shownQ = q?.id ?? null;
        renderQuestion(q);
      } else if (!q) {
        qbox.replaceChildren();
      }
      if (done && shownDone !== done) {
        shownDone = done;
        doneBox.replaceChildren();
        if (done.ok) {
          doneBox.append(el("h3", "ok", done.text || "Done."));
          if (done.reply) doneBox.append(el("blockquote", "cs-reply", done.reply));
        } else {
          doneBox.append(el("h3", "bad", "Not finished"), el("p", null, done.text || "The setup stopped."));
        }
        if (doneButton) {
          const b = el("div", "buttons");
          b.append(button(done.ok ? "Continue" : "Close", "primary", () => onDone(done.ok, done)));
          if (!done.ok && restart) b.append(button("Start again", "", () => restart()));
          doneBox.append(b);
        } else {
          // The dialog that runs it goes on by itself (its own buttons come after).
          setTimeout(() => onDone(done.ok, done), 0);
        }
      } else if (!done) {
        doneBox.replaceChildren();
        shownDone = null;
      }
    }

    return { render };
  }

  /** What an object is, in words (Enclawed's object types). */
  const KIND_WORDS = { "ALPC Port": "RPC endpoint", Section: "shared memory", Event: "signal", Mutant: "lock", Semaphore: "counter", Timer: "timer", Directory: "object folder", SymbolicLink: "link", Job: "process group" };
  const RISK_LABEL = { escape: "can escape the sandbox", tamper: "can tamper", read: "read only" };

  /** The sentences of a blurb (Enclawed's words end each with a period). */
  function sentences(text) {
    return String(text ?? "").split(/(?<=\.)\s+/).map((t) => t.trim()).filter(Boolean);
  }

  /**
   * The objects grouped by program (same owner, publisher, account, risk, blockability), as
   * shared-programs.mjs groupsOf: one card and one checkbox per program. The card's text is the
   * sentences all its objects' blurbs share; what differs is listed per object.
   */
  function groupsOf(objects) {
    const groups = new Map();
    for (const o of objects) {
      const key = JSON.stringify([o.ownerName ?? "", o.publisher ?? "", !!o.runsAsSystem, !!o.elevated, o.risk ?? "", !!o.canBlockWithoutAdmin]);
      if (!groups.has(key)) groups.set(key, { o, members: [] });
      groups.get(key).members.push(o);
    }
    return [...groups.values()].map(({ o, members }) => {
      const lists = members.map((m) => sentences(m.blurb));
      const common = lists[0].filter((t) => lists.every((l) => l.includes(t)));
      const recorded = new Set(members.map((m) => m.choice ?? null));
      return {
        ownerName: o.ownerName, publisher: o.publisher, runsAsSystem: o.runsAsSystem, elevated: o.elevated, risk: o.risk, canBlockWithoutAdmin: o.canBlockWithoutAdmin,
        blurb: (members.length === 1 ? lists[0] : common).join(" "),
        items: members.map((m, i) => ({ id: m.id, type: m.type, name: m.name, access: m.access, own: members.length === 1 ? "" : lists[i].filter((t) => !common.includes(t)).join(" ") })),
        choice: recorded.size === 1 ? [...recorded][0] : "mixed",
        defaultBlock: members.some((m) => m.defaultBlock),
      };
    });
  }

  /**
   * "Windows sandbox: shared programs": a card per program that lets every Windows sandbox reach
   * its objects (shared-programs.mjs): one "Block" checkbox for all of them, the owner and
   * publisher, a risk badge, Enclawed's words, and the objects it shares. Used by the setup's
   * question, the menu's job and a session's card.
   * -> { root, values() } (values: { id: "block" | "allow" }, every object of a card the same).
   */
  function sharedCards(objects, choices) {
    const root = el("div", "cs-shared");
    const boxes = [];
    for (const g of groupsOf(objects)) {
      const card = el("div", `cs-so risk-${g.risk}`);
      const head = el("label", "cs-so-head");
      const box = el("input");
      box.type = "checkbox";
      const now = g.items.map((it) => choices[it.id]).filter(Boolean);
      const start = now.length && now.every((c) => c === now[0]) ? now[0] : g.choice === "block" || g.choice === "allow" ? g.choice : g.defaultBlock || g.choice === "mixed" ? "block" : "allow";
      box.checked = start === "block";
      box.setAttribute("aria-label", `Block ${g.ownerName}`);
      boxes.push([g.items.map((it) => it.id), box]);
      const n = g.items.length;
      head.append(box, el("span", "cs-so-block", n > 1 ? `Block all ${n}` : "Block"), el("span", "cs-so-name", g.ownerName), el("span", `cs-risk ${g.risk}`, RISK_LABEL[g.risk] ?? g.risk));
      const facts = [g.publisher ? `by ${g.publisher}` : "publisher not given", g.runsAsSystem ? "runs as SYSTEM" : g.elevated ? "runs with administrator rights" : null].filter(Boolean);
      card.append(head, el("div", "cs-dim cs-so-facts", facts.join(" · ")), el("p", "cs-so-blurb", g.blurb));
      const list = el("ul", "cs-so-items");
      for (const it of g.items) {
        const leaf = String(it.name ?? "").split("\\").filter(Boolean).pop() ?? it.name;
        const li = el("li", null, `${KIND_WORDS[it.type] ?? it.type} ${leaf}${it.access ? ` · sandboxes may ${it.access}` : ""}`);
        if (it.own) li.append(el("div", "cs-dim", it.own));
        list.append(li);
      }
      card.append(el("div", "cs-dim", n > 1 ? `It shares ${n} objects with every sandbox:` : "It shares with every sandbox:"), list);
      if (!g.canBlockWithoutAdmin) card.append(el("p", "cs-so-note", "Only this program (or an administrator) can change who reaches it: blocked, contained commands do not run while it shares it."));
      if (g.choice === "block" || g.choice === "allow") card.append(el("p", "cs-dim", `Your choice so far: ${g.choice}.`));
      else if (g.choice === "mixed") card.append(el("p", "cs-dim", "Your choices so far differ between its objects; saving sets them all the same."));
      const mark = () => card.classList.toggle("blocked", box.checked);
      box.addEventListener("change", mark);
      mark();
      root.append(card);
    }
    return { root, values: () => Object.fromEntries(boxes.flatMap(([ids, b]) => ids.map((id) => [id, b.checked ? "block" : "allow"]))) };
  }

  /** Events from a command's text output (one JSON object per line); answers sent are { id } lines. */
  function parseLines(text) {
    const events = [];
    const answered = new Set();
    for (const line of String(text).split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const j = JSON.parse(t);
        if (j.type) events.push(j);
        else if (j.id) answered.add(j.id);
      } catch {
        // a partial line
      }
    }
    return { events, answered };
  }

  window.CrowdSetup = { create, parseLines, progressText, sharedCards };
})();
