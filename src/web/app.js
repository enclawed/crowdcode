// The CrowdCode™ web interface: the session's events (Server-Sent Events) drawn
// as a conversation, and what the person does sent back as small requests.
// Every text from the session is put in the page as text (textContent), never HTML.
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const log = $("log");
  const input = $("input");
  const state = { running: false, events: null, lastSeq: 0, closed: false, locked: false };

  // ---------- talking to the session ----------
  async function api(what, body, { raw = null, headers = {} } = {}) {
    const res = await fetch(`/api/${what}`, {
      method: "POST",
      headers: { "X-CrowdCode": "1", ...(raw ? headers : { "Content-Type": "application/json" }) },
      body: raw ?? JSON.stringify(body ?? {}),
      credentials: "same-origin",
    });
    let j = {};
    try {
      j = await res.json();
    } catch {
      j = {};
    }
    if (res.status === 423) {
      showLock();
    }
    if (!res.ok) {
      throw new Error(j.error || `${res.status}`);
    }
    return j;
  }

  // ---------- scrolling: follow the end unless the person scrolled up ----------
  let stick = true;
  log.addEventListener("scroll", () => {
    stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  });
  const follow = () => {
    if (stick) {
      requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));
    }
  };
  const add = (node) => {
    log.append(node);
    follow();
    return node;
  };
  const agentTag = (ev, parent) => {
    if (ev.agent) parent.prepend(el("span", "agent-tag", ev.agent));
  };

  // ---------- the events ----------
  const streams = new Map(); // id -> { node, text, pending }
  const lastTool = new Map(); // agent -> tool card
  const questions = new Map(); // qid -> card
  const procs = new Map(); // command id -> its card

  /** A command's output as a terminal would show it (a carriage return rewrites the line); its question gets buttons. */
  function renderProc(p) {
    const text = p.segs.map((x) => x.text).join("");
    if (p.setup) {
      const { events, answered } = window.CrowdSetup.parseLines(text);
      const lastQ = [...events].reverse().find((e) => e.type === "question");
      const done = events.some((e) => e.type === "done");
      p.setup.render(events, lastQ && !answered.has(lastQ.id) && !done && !p.ended ? lastQ.id : null);
      follow();
      return;
    }
    const lines = text.split("\n").map((l) => l.slice(l.lastIndexOf("\r") + 1));
    p.pre.textContent = lines.join("\n");
    p.pre.scrollTop = p.pre.scrollHeight;
    follow();
    if (p.ended) return;
    p.ask.replaceChildren();
    const last = lines.at(-1) ?? "";
    const btn = (label, value, cls) => {
      const b = el("button", cls, label);
      b.type = "button";
      b.addEventListener("click", () => p.reply(value));
      p.ask.append(b);
    };
    const yn = /\[(Y\/n|y\/N)\]\s*$/.exec(last);
    if (yn) {
      btn("Yes", "y", yn[1] === "Y/n" ? "primary" : null);
      btn("No", "n", yn[1] === "y/N" ? "primary" : null);
    } else if (/[:?]\s*(\[[^\]]*\])?:?\s*$/.test(last) && last.trim()) {
      // Numbered choices just above the question ("  1) …"): one button each.
      const opts = [];
      for (let i = lines.length - 2; i >= 0; i--) {
        const m = /^\s*(\d+)\)\s+(.*)$/.exec(lines[i]);
        if (m) opts.unshift([m[1], m[2]]);
        else if (opts.length || !lines[i].trim()) {
          if (opts.length) break;
        } else break;
      }
      const dflt = /\[(\d+)\]/.exec(last)?.[1];
      for (const [n, label] of opts) btn(`${n}. ${label}`, n, n === dflt ? "primary" : null);
    }
    if (last.trim() && !p.asked) {
      p.asked = true;
      notify("A CrowdCode™ command asks you something");
    }
    if (!last.trim()) p.asked = false;
  }

  function renderStream(s) {
    s.pending = false;
    s.node.replaceChildren(window.CCMarkdown.render(s.text));
    follow();
  }

  // ---------- fixes as buttons (the desktop app: never a command to type) ----------
  const FIX_LABELS = { setup: "Set up a model", "change-model": "Choose a model", "servers-stop": "Stop the model servers left running", "state-private": "Make the state folder private", doctor: "Check this computer" };
  const fixLabel = (f) => (f.action === "install-runtime" ? `Install ${{ "llama.cpp": "llama.cpp", vllm: "vLLM", airllm: "AirLLM" }[f.args?.engine] ?? ""}` : FIX_LABELS[f.action] ?? "Fix");
  function withFixes(node, ev) {
    if (!ev.fixes?.length) return node;
    const row = el("div", "buttons fixes");
    for (const f of ev.fixes) {
      const b = el("button", "primary", fixLabel(f));
      b.type = "button";
      b.addEventListener("click", () => {
        b.disabled = true;
        api("fixRun", { fix: f }).catch((err) => add(el("div", "say", `not run: ${err.message}`)));
      });
      row.append(b);
    }
    node.append(row);
    return node;
  }

  const on = {
    hello(ev) {
      // Windows-only menu items (the Windows sandbox's shared programs) appear on Windows only.
      document.querySelectorAll(".win-only").forEach((b) => (b.hidden = ev.platform !== "win32"));
      const card = el("section", "hello");
      const img = el("img", "mark big");
      img.src = "/icon.svg";
      img.alt = "";
      const body = el("div");
      body.append(el("h2", null, `Enclawed CrowdCode™ ${ev.version}`));
      body.append(el("div", "meta", `${ev.model} · ${ev.kind}${ev.reads?.length ? ` · reads text, ${ev.reads.join(", ")}` : ""}`));
      body.append(el("div", "meta", `secured by Enclawed ${ev.enclawed} (${ev.flavor})`));
      body.append(el("div", "meta", ev.project));
      if (ev.quip) body.append(el("div", "quip", typeof ev.quip === "string" ? ev.quip : ev.quip.text ?? ""));
      card.append(img, body);
      add(card);
      $("where").textContent = `${ev.project.split(/[\\/]/).pop()} · ${ev.model}`;
      document.title = `CrowdCode™ · ${ev.project.split(/[\\/]/).pop()}`;
    },
    note(ev) {
      add(withFixes(el("div", "note", ev.text), ev));
    },
    toast(ev) {
      // Bug hunt news (points, rank, badges): a few seconds at the bottom; not again on a reload.
      if (Date.now() - (ev.ts ?? 0) > 15000) return;
      const t = document.body.appendChild(el("div", "toast", ev.text));
      setTimeout(() => t.remove(), 5000);
    },
    info(ev) {
      const d = el("div", "note", ev.text);
      agentTag(ev, d);
      add(withFixes(d, ev));
    },
    say(ev) {
      add(withFixes(el("div", "say", ev.text), ev));
    },
    you(ev) {
      const row = el("div", "you-row");
      row.append(el("div", "you", ev.text));
      add(row);
    },
    stream(ev) {
      let s = streams.get(ev.id);
      if (!s) {
        const node = el("div", "bot md");
        s = { node, text: "", pending: false };
        streams.set(ev.id, s);
        const wrap = el("div");
        if (ev.agent) {
          const t = el("div");
          agentTag(ev, t);
          wrap.append(t);
        }
        wrap.append(node);
        add(wrap);
      }
      s.text = ev.replace ? ev.text : s.text + ev.text;
      if (!s.pending) {
        s.pending = true;
        requestAnimationFrame(() => renderStream(s));
      }
    },
    streamEnd(ev) {
      const s = streams.get(ev.id);
      if (s) {
        renderStream(s);
        if (ev.cut) s.node.classList.add("cut");
        streams.delete(ev.id);
      }
    },
    assistant(ev) {
      const wrap = el("div");
      if (ev.agent) {
        const t = el("div");
        agentTag(ev, t);
        wrap.append(t);
      }
      const n = el("div", "bot md");
      n.append(window.CCMarkdown.render(ev.text));
      wrap.append(n);
      add(wrap);
    },
    tool(ev) {
      const card = el("details", "tool");
      const sum = el("summary");
      const name = el("span", "tname", ev.name);
      const args = ev.args ?? {};
      const main = args.path ?? args.command ?? args.task ?? args.pattern ?? args.query ?? args.value ?? Object.values(args)[0] ?? "";
      const badge = el("span", "badge wait", "Enclawed …");
      sum.append(name, el("span", "targ", String(main).split("\n")[0]), badge);
      agentTag(ev, sum);
      const body = el("div", "tbody");
      const rest = Object.entries(args).filter(([, v]) => v !== main);
      if (rest.length || String(main).includes("\n") || String(main).length > 60) {
        body.append(el("div", "kv", [`${String(main)}`, ...rest.map(([k, v]) => `${k}: ${v}`)].join("\n")));
      }
      card.append(sum, body);
      card._badge = badge;
      card._body = body;
      lastTool.set(ev.agent ?? "", card);
      add(card);
    },
    toolVerdict(ev) {
      const card = lastTool.get(ev.agent ?? "");
      if (!card) return;
      card._badge.className = `badge ${ev.allowed ? "ok" : "bad"}`;
      card._badge.textContent = ev.allowed ? "allowed" : "refused";
      card._body.append(el("div", `verdict${ev.allowed ? "" : " bad"}`, ev.reason));
      if (!ev.allowed) card.open = true;
    },
    toolResult(ev) {
      const card = lastTool.get(ev.agent ?? "");
      const pre = el("pre", `result${ev.ok ? "" : " fail"}`, ev.text);
      if (card) {
        card._body.append(pre);
        if (!ev.ok) card.open = true;
      } else add(pre);
      follow();
    },
    edit(ev) {
      const card = el("section", "diff");
      const head = el("div", "dhead");
      head.append(el("span", null, ev.binary ? "Wrote" : ev.created ? "Created" : "Updated"), el("b", null, ev.path));
      if (!ev.binary) {
        head.append(el("span", "plus", `+${ev.added}`), el("span", "minus", `−${ev.removed}`));
      }
      agentTag(ev, head);
      card.append(head);
      if (ev.rows?.length) {
        const wrap = el("div", "dwrap");
        const table = el("table");
        for (const r of ev.rows) {
          const tr = el("tr", r.kind === "+" ? "add" : r.kind === "-" ? "del" : r.kind === "hunk" ? "hunk" : "");
          if (r.kind === "hunk") {
            const td = el("td", null, r.text);
            td.colSpan = 3;
            tr.append(td);
          } else {
            tr.append(el("td", "n", String((r.kind === "-" ? r.a : r.b) ?? "")), el("td", "n", r.kind === " " ? "" : r.kind), el("td", null, r.text.replace(/\t/g, "  ")));
          }
          table.append(tr);
        }
        wrap.append(table);
        card.append(wrap);
      }
      add(card);
    },
    question(ev) {
      if (questions.has(ev.qid)) return;
      const card = el("section", `question ${ev.kind === "approval" ? "" : ev.kind === "code" ? "code-q" : "text-q"}`);
      questions.set(ev.qid, card);
      const answer = async (value) => {
        try {
          await api("answer", { qid: ev.qid, value });
        } catch (err) {
          card.append(el("div", "qnote", `not sent: ${err.message}`));
        }
      };
      if (ev.kind === "approval") {
        const h = el("h3", null, "Enclawed asks before this runs");
        agentTag(ev, h);
        card.append(h, el("div", "qsum", ev.summary || ev.tool), el("div", "qwhy", ev.reason));
        // Programs this command would reach that share an object with every Windows sandbox and
        // that no one decided on yet: the setup's cards; the choices are saved, then it runs as they say.
        if (ev.shared?.length && window.CrowdSetup?.sharedCards) {
          const cards = window.CrowdSetup.sharedCards(ev.shared, {});
          card.append(el("h4", null, "Windows sandbox: shared programs"), cards.root);
          const b2 = el("div", "buttons");
          const go = el("button", "primary", "Save and run");
          go.type = "button";
          go.addEventListener("click", () => answer(JSON.stringify({ value: "approve", shared: cards.values() })));
          const no = el("button", null, "Don't run");
          no.type = "button";
          no.addEventListener("click", () => answer(JSON.stringify({ value: "deny" })));
          b2.append(go, no);
          card.append(b2, el("div", "qnote", "Blocked ones are kept from this command and every later one; allowed ones stay reachable. You can change this in the menu (changing a choice asks for Enclawed's second factor)."));
          if (!window.CrowdDialogs?.adopt(card)) add(card);
          notify("Enclawed asks before something runs");
          return;
        }
        const b = el("div", "buttons");
        const btn = (label, value, cls) => {
          const x = el("button", cls, label);
          x.type = "button";
          x.addEventListener("click", () => answer(value));
          b.append(x);
          return x;
        };
        btn("Approve", "approve", "primary").autofocus = true;
        btn("Deny", "deny");
        if (ev.remember) btn("Always in this project", "always");
        btn("Approve + report a bug", "report");
        card.append(b);
        if (ev.remember) card.append(el("div", "qnote", `"Always" covers: ${ev.remember}`));
        else if (ev.rememberNot) card.append(el("div", "qnote", `"Always" is not possible here: ${ev.rememberNot}`));
      } else if (ev.kind === "choice") {
        card.append(el("h3", null, "CrowdCode™ asks"), el("div", "qwhy", ev.prompt));
        const b = el("div", "buttons");
        (ev.options ?? []).forEach((o, i) => {
          const x = el("button", i === 0 ? "primary" : null, o);
          x.type = "button";
          x.addEventListener("click", () => answer(o));
          b.append(x);
        });
        card.append(b);
      } else {
        card.append(el("h3", null, ev.kind === "code" ? "Enclawed's second factor" : "CrowdCode™ asks"), el("div", "qwhy", ev.prompt));
        const f = el("form");
        const i = el("input");
        if (ev.kind === "code") {
          // A one-time code stays readable; a PIN, password or recovery code is masked.
          const secret = /\b(pin|password|passphrase|recovery code|secret)\b/i.test(String(ev.prompt ?? ""));
          i.autocomplete = secret ? "current-password" : "one-time-code";
          if (secret) {
            i.type = "password";
          } else {
            i.inputMode = "numeric";
          }
        }
        const s = el("button", null, "Send");
        s.type = "submit";
        f.append(i, s);
        f.addEventListener("submit", (e) => {
          e.preventDefault();
          answer(i.value);
        });
        card.append(f);
        setTimeout(() => i.focus(), 50);
      }
      // Asked while a menu dialog is open (Enclawed's code for an undo, say): shown in that dialog.
      if (!window.CrowdDialogs?.adopt(card)) add(card);
      notify(ev.kind === "approval" ? "Enclawed asks before something runs" : "CrowdCode™ is waiting for you");
    },
    proc(ev) {
      if (procs.has(ev.id)) return;
      // A menu dialog's job: drawn in that dialog (dialogs.js).
      if (window.CrowdDialogs?.claim(ev)) {
        procs.set(ev.id, { dialog: true });
        return;
      }
      const card = el("section", "proc running");
      const head = el("div", "proc-head");
      const status = el("span", "proc-status", "running");
      const stop = el("button", null, "Stop");
      stop.type = "button";
      stop.addEventListener("click", () => api("procStop", { id: ev.id }).catch(() => {}));
      head.append(el("span", "proc-cmd", ev.cmd), status, stop);
      const pre = el("pre", "proc-out");
      const ask = el("div", "buttons proc-ask");
      const form = el("form", "proc-in");
      const field = el("input");
      field.placeholder = "Answer here (Enter sends)";
      field.autocomplete = "off";
      const go = el("button", null, "Send");
      go.type = "submit";
      form.append(field, go);
      const reply = (text) => api("procInput", { id: ev.id, text }).catch((err) => add(el("div", "say", `not sent: ${err.message}`)));
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        reply(field.value);
        field.value = "";
      });
      // The model setup and the installs, as events (src/setup-events.mjs): drawn by setup-view.js.
      if (/^ccode (setup|app-fix) .*--events$/.test(ev.cmd) && window.CrowdSetup) {
        const root = el("div", "setup-proc");
        head.querySelector(".proc-cmd").textContent = /setup/.test(ev.cmd.split(" ")[1]) ? "Set up the model" : "Fixing";
        card.append(head, root);
        // Continue: the session switches to what was just set up (its model servers start), right away.
        const view = window.CrowdSetup.create(root, { send: (id, value) => reply(JSON.stringify({ id, value })), onDone: (ok) => { card.classList.add("done"); if (ok) api("send", { text: "/model reload" }).catch(() => {}); } });
        procs.set(ev.id, { card, pre, ask, field, status, stop, form, segs: [], open: false, reply, setup: view });
        add(card);
        return;
      }
      card.append(head, pre, ask, form);
      procs.set(ev.id, { card, pre, ask, field, status, stop, form, segs: [], open: false, reply });
      add(card);
    },
    procOut(ev) {
      const p = procs.get(ev.id);
      if (!p) return;
      if (p.dialog) {
        window.CrowdDialogs.feed(ev);
        return;
      }
      if (ev.fixes?.length && !p.setup) {
        // A command's output that names a fix: its button under the card (once each).
        p.fixed ??= new Set();
        const fresh = ev.fixes.filter((f) => !p.fixed.has(JSON.stringify(f)));
        fresh.forEach((f) => p.fixed.add(JSON.stringify(f)));
        if (fresh.length) withFixes(p.card, { fixes: fresh });
      }
      if (ev.answered !== undefined) {
        p.open = false;
        p.segs.push({ start: ev.seq, text: `${ev.answered}\n`, answer: true });
      } else if (ev.replace || ev.firstSeq !== undefined) {
        const seg = p.segs.find((x) => x.start === ev.firstSeq);
        if (seg) seg.text = ev.text;
        else p.segs.push({ start: ev.firstSeq, text: ev.text });
        p.open = true;
      } else if (p.open && p.segs.length) {
        p.segs.at(-1).text += ev.text;
      } else {
        p.segs.push({ start: ev.seq, text: ev.text });
        p.open = true;
      }
      renderProc(p);
    },
    procEnd(ev) {
      const p = procs.get(ev.id);
      if (!p) return;
      if (p.dialog) {
        window.CrowdDialogs.end(ev);
        procs.delete(ev.id);
        return;
      }
      p.ended = true;
      p.card.classList.remove("running");
      p.status.textContent = ev.code === 0 ? "done" : `ended (${ev.code})`;
      p.stop.remove();
      p.form.remove();
      p.ask.remove();
      if (p.setup) renderProc(p);
      notify("A CrowdCode™ command finished");
    },
    pair(ev) {
      // Only this computer's page gets these: a device asks to pair.
      const card = el("section", "question pair-q");
      card.dataset.rid = ev.rid;
      card.append(el("h3", null, `${ev.device} asks to connect`), el("div", "qwhy", "Type this code on that device:"), el("div", "pair-code", `${ev.code.slice(0, 3)} ${ev.code.slice(3)}`), el("div", "qnote", `The device must show the same check: ${ev.check}. If it doesn't, don't type the code. The code expires in 2 minutes.`));
      add(card);
      notify(`${ev.device} asks to connect`);
    },
    paired(ev) {
      const card = log.querySelector(`.pair-q[data-rid="${CSS.escape(ev.rid)}"]`);
      if (card) {
        card.classList.add("done");
        card.querySelector("h3").append(ev.paired ? " · paired" : " · not paired");
        card.querySelector(".pair-code")?.remove();
      }
    },
    answered(ev) {
      const card = questions.get(ev.qid);
      if (card) {
        card.classList.add("done");
        card.querySelector("h3")?.append(" · answered");
      }
    },
    queue(ev) {
      const q = $("queue");
      q.replaceChildren();
      if (!ev.items.length) {
        q.hidden = true;
        return;
      }
      q.hidden = false;
      q.append(el("span", "label", state.running ? "waiting (Send now gives them to the model):" : "next:"));
      ev.items.forEach((t, i) => {
        const chip = el("span", "chip");
        const x = el("button", null, "✕");
        x.title = "Remove";
        x.addEventListener("click", () => api("drop", { index: i }).catch(() => {}));
        chip.append(el("span", null, t), x);
        q.append(chip);
      });
    },
    running(ev) {
      state.running = ev.running;
      $("dot").className = `dot${ev.running ? " running" : ""}`;
      $("dot").title = ev.running ? "working" : "idle";
      $("runningBar").hidden = !ev.running;
      if (!ev.running) notify("CrowdCode™ finished");
    },
    lock() {
      showLock();
    },
    closed() {
      state.closed = true;
      state.events?.close();
      $("dot").className = "dot offline";
      add(el("div", "say", state.gui ? "The session is closed. Open the project again from the CrowdCode™ app to go on." : "The session is closed. Start CrowdCode™ again to go on (ccode web)."));
      input.disabled = true;
    },
  };

  function handle(ev) {
    if (ev.seq <= state.lastSeq) return;
    state.lastSeq = Math.max(state.lastSeq, ev.seq);
    (on[ev.type] ?? (() => {}))(ev);
  }

  function connect() {
    state.events?.close();
    const es = new EventSource(`/events?after=${state.lastSeq}`);
    state.events = es;
    es.onmessage = (m) => {
      try {
        handle(JSON.parse(m.data));
      } catch (err) {
        console.error(err);
      }
    };
    es.onopen = () => {
      if (!state.closed) $("dot").className = `dot${state.running ? " running" : ""}`;
    };
    es.onerror = async () => {
      if (state.closed) return;
      $("dot").className = "dot offline";
      try {
        const s = await fetch("/api/state", { credentials: "same-origin" }).then((r) => r.json());
        if (s.locked) {
          es.close();
          showLock(s.factor);
        }
      } catch {
        // the server is gone or restarting: EventSource retries
      }
    };
  }

  // ---------- notifications when the page is in the background ----------
  function notify(text) {
    if (document.visibilityState === "visible" || !("Notification" in window) || Notification.permission !== "granted") return;
    try {
      new Notification("CrowdCode™", { body: text, icon: "/icon.svg", tag: "crowdcode" });
    } catch {
      // not on this browser
    }
  }

  // ---------- the composer ----------
  const COMMANDS = [
    ["/help", "all commands"],
    ["/status", "model, tokens, this session's numbers"],
    ["/model", "models for this computer; /model N switches"],
    ["/undo", "put back what the last task changed"],
    ["/receipt", "the last run receipt, checked"],
    ["/guide", "ask the user guide"],
    ["/report", "report a bug (a GitHub issue, shown in full first)"],
    ["/bugs", "your bug hunt: points, rank, badges"],
    ["/approvals", "your \"always\" answers"],
    ["/compact", "summarize the earlier conversation"],
    ["/clear", "a fresh conversation"],
    ["/lock", "lock now; /lock after N"],
    ["/factor", "Enclawed's second factor"],
    ["/ccode", "a CrowdCode™ command here: setup, models, doctor, bench, train, install…"],
    ["/exit", "close the session"],
  ];
  const coarse = matchMedia("(pointer: coarse)").matches;
  if (matchMedia("(max-width: 560px)").matches) input.placeholder = "Message CrowdCode™";
  let sel = 0;
  function suggestions() {
    const box = $("suggest");
    const v = input.value;
    $("input").parentElement.classList.toggle("shell", /^\s*\?/.test(v));
    if (!/^\/[a-z]*$/.test(v)) {
      box.hidden = true;
      return [];
    }
    const hits = COMMANDS.filter(([c]) => c.startsWith(v));
    box.replaceChildren();
    hits.forEach(([c, what], i) => {
      const b = el("button", i === sel ? "sel" : "");
      b.type = "button";
      b.append(el("b", null, c), el("span", null, what));
      b.addEventListener("click", () => {
        input.value = `${c} `;
        box.hidden = true;
        input.focus();
      });
      box.append(b);
    });
    box.hidden = !hits.length;
    return hits;
  }
  function grow() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.4)}px`;
  }
  async function send(now = false) {
    const text = input.value;
    if (!text.trim()) {
      if (now) await api("sendNow").catch(() => {});
      return;
    }
    input.value = "";
    grow();
    suggestions();
    const own = /^\s*\/?(?:ccode|crowdcode)\s+(.+)$/s.exec(text);
    if (own) {
      try {
        await api("procRun", { cmd: own[1].trim() });
      } catch (err) {
        input.value = text;
        add(el("div", "say", `not run: ${err.message}`));
      }
      return;
    }
    try {
      await api("send", { text, now });
    } catch (err) {
      input.value = text;
      add(el("div", "say", `not sent: ${err.message}`));
    }
  }
  input.addEventListener("input", () => {
    sel = 0;
    grow();
    suggestions();
    activity();
  });
  input.addEventListener("keydown", (e) => {
    const hits = $("suggest").hidden ? [] : COMMANDS.filter(([c]) => c.startsWith(input.value));
    if (hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      sel = (sel + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
      suggestions();
      return;
    }
    if (hits.length && e.key === "Tab") {
      e.preventDefault();
      input.value = `${hits[sel][0]} `;
      suggestions();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !coarse) {
      e.preventDefault();
      send(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      send(true);
    } else if (e.ctrlKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      toggleMic();
    } else if (e.ctrlKey && e.key.toLowerCase() === "l" && e.altKey) {
      e.preventDefault();
      api("lock").catch(() => {});
    }
    activity();
  });
  $("sendBtn").addEventListener("click", () => send(false));
  $("nowBtn").addEventListener("click", () => send(true));
  $("stopBtn").addEventListener("click", () => api("interrupt").catch(() => {}));
  $("lockBtn").addEventListener("click", () =>
    api("lock")
      .then((r) => {
        if (r.ok) return;
        // Nothing could unlock it yet: the Second factor dialog sets one up.
        window.CrowdDialogs.open("factor");
      })
      .catch(() => {}),
  );

  // ---------- the menu ----------
  const menu = $("menu");
  $("menuBtn").addEventListener("click", () => {
    menu.hidden = !menu.hidden;
    $("menuBtn").setAttribute("aria-expanded", String(!menu.hidden));
    if (!menu.hidden) listMics();
  });
  menu.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    menu.hidden = true;
    if (b.dataset.dialog) window.CrowdDialogs.open(b.dataset.dialog, b.dataset.arg);
    if (b.dataset.action === "phone") showPairing();
    if (b.dataset.action === "devices") showDevices();
    if (b.dataset.action === "exit" && confirm("Close this CrowdCode™ session? A running task is stopped and rolled back.")) await api("exit").catch(() => {});
  });
  document.addEventListener("click", (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== $("menuBtn") && !$("menuBtn").contains(e.target)) menu.hidden = true;
  });

  // ---------- files: the button, dropping, pasting ----------
  async function upload(files) {
    for (const f of files) {
      try {
        const r = await api("upload", null, { raw: f, headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(f.name || `pasted-${Date.now()}.png`) } });
        const sep = input.value && !/\s$/.test(input.value) ? " " : "";
        input.value += `${sep}${r.insert} `;
        grow();
      } catch (err) {
        add(el("div", "say", `${f.name}: not added (${err.message})`));
      }
    }
    input.focus();
  }
  $("attachBtn").addEventListener("click", () => $("file").click());
  $("file").addEventListener("change", () => {
    upload([...$("file").files]);
    $("file").value = "";
  });
  let hint = null;
  document.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer?.types ?? [])].includes("Files")) return;
    e.preventDefault();
    if (!hint) hint = document.body.appendChild(el("div", "drop-hint", "Drop to add to your message"));
  });
  document.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null && hint) {
      hint.remove();
      hint = null;
    }
  });
  document.addEventListener("drop", (e) => {
    hint?.remove();
    hint = null;
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    upload([...e.dataTransfer.files]);
  });
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length) {
      e.preventDefault();
      upload(files);
    }
  });

  // ---------- speaking: the microphone, recorded as 16 kHz mono WAV ----------
  let rec = null;
  const micKey = "crowdcode.mic";
  const savedMic = () => {
    try {
      return localStorage.getItem(micKey) || "";
    } catch {
      return "";
    }
  };
  async function listMics() {
    const s = $("micSelect");
    try {
      const devs = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
      const mics = devs.filter((d) => d.kind === "audioinput");
      s.replaceChildren(new Option("The device's default", ""));
      mics.forEach((d, i) => s.append(new Option(d.label || `Microphone ${i + 1}`, d.deviceId)));
      s.value = savedMic();
    } catch {
      // no microphones to list
    }
  }
  $("micSelect").addEventListener("change", (e) => {
    try {
      localStorage.setItem(micKey, e.target.value);
    } catch {
      // kept for this page only
    }
  });
  function wav(chunks, rate) {
    const len = chunks.reduce((n, c) => n + c.length, 0);
    const pcm = new Float32Array(len);
    let o = 0;
    for (const c of chunks) {
      pcm.set(c, o);
      o += c.length;
    }
    const target = 16000;
    const ratio = rate / target;
    const n = Math.floor(pcm.length / ratio);
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (p, s) => [...s].forEach((ch, i) => v.setUint8(p + i, ch.charCodeAt(0)));
    str(0, "RIFF");
    v.setUint32(4, 36 + n * 2, true);
    str(8, "WAVE");
    str(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, target, true);
    v.setUint32(28, target * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, "data");
    v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      // the mean of the samples each output sample covers
      const a = Math.floor(i * ratio);
      const b = Math.min(pcm.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = a; j < b; j++) sum += pcm[j];
      const s = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }
  async function toggleMic() {
    const btn = $("micBtn");
    if (!rec) {
      if (!navigator.mediaDevices?.getUserMedia) {
        add(el("div", "say", "This browser gives no microphone here (it needs this computer's address, or HTTPS)."));
        return;
      }
      try {
        const id = savedMic();
        const stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id }, channelCount: 1 } : { channelCount: 1 } });
        const ctx = new AudioContext();
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const chunks = [];
        proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
        src.connect(proc);
        proc.connect(ctx.destination);
        rec = { stream, ctx, proc, chunks, started: Date.now() };
        btn.classList.add("rec");
        btn.title = "Stop recording (Ctrl+R)";
      } catch (err) {
        add(el("div", "say", `microphone: ${err.message}`));
      }
      return;
    }
    const r = rec;
    rec = null;
    btn.classList.remove("rec");
    btn.title = "Speak (Ctrl+R)";
    r.proc.disconnect();
    r.stream.getTracks().forEach((t) => t.stop());
    const blob = wav(r.chunks, r.ctx.sampleRate);
    r.ctx.close();
    if (Date.now() - r.started < 400) return;
    const placeholder = input.placeholder;
    input.placeholder = "transcribing …";
    try {
      const res = await api("voice", null, { raw: blob, headers: { "Content-Type": "audio/wav" } });
      if (res.text) {
        input.value += `${input.value && !/\s$/.test(input.value) ? " " : ""}${res.text}`;
        grow();
        input.focus();
      } else add(el("div", "say", "nothing was heard"));
    } catch (err) {
      add(el("div", "say", `voice: ${err.message}`));
    } finally {
      input.placeholder = placeholder;
    }
  }
  $("micBtn").addEventListener("click", toggleMic);

  // ---------- activity (the lock's timer) ----------
  let lastPing = 0;
  function activity() {
    if (Date.now() - lastPing > 30_000 && !state.locked) {
      lastPing = Date.now();
      api("activity").catch(() => {});
    }
  }
  document.addEventListener("pointerdown", activity);

  // ---------- the lock ----------
  let rainTimer = null;
  function showLock(factor) {
    if (state.locked) return;
    state.locked = true;
    state.events?.close();
    log.replaceChildren(); // nothing of the session stays in the page
    $("queue").replaceChildren();
    input.value = "";
    $("lock").hidden = false;
    fetch("/api/state", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((s) => {
        // A device from the network signs in the same way the lock opens.
        if (s.signin) {
          $("lock").querySelector("h1").textContent = "Sign in to CrowdCode™";
          $("unlockForm").querySelector("button").textContent = "Sign in";
          $("lockFactor").textContent = `This device is paired. Sign in with ${s.factor ?? "Enclawed's second factor"}.`;
        } else {
          $("lockFactor").textContent = `Unlock with ${s.factor ?? factor ?? "Enclawed's second factor"}.`;
        }
      })
      .catch(() => {});
    rain();
  }
  function rain() {
    const c = $("rain");
    const g = c.getContext("2d");
    const glyphs = "01<>{}[]/\\|=+*#%&$@?!;:~^░▒▓";
    let drops = [];
    const size = 16;
    const fit = () => {
      c.width = c.clientWidth;
      c.height = c.clientHeight;
      drops = Array.from({ length: Math.ceil(c.width / size) }, () => Math.random() * -40);
    };
    fit();
    addEventListener("resize", fit);
    clearInterval(rainTimer);
    rainTimer = setInterval(() => {
      g.fillStyle = "rgba(5,10,20,0.18)";
      g.fillRect(0, 0, c.width, c.height);
      g.font = `${size}px ui-monospace, monospace`;
      drops.forEach((y, i) => {
        const ch = glyphs[Math.floor(Math.random() * glyphs.length)];
        g.fillStyle = Math.random() < 0.08 ? "#e8eef7" : Math.random() < 0.5 ? "#8fb3e0" : "#4a6b96";
        g.fillText(ch, i * size, y * size);
        drops[i] = y * size > c.height && Math.random() > 0.97 ? 0 : y + 1;
      });
    }, 70);
  }
  $("unlockForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("lockMsg").textContent = "Enclawed is checking … (a passkey or security key: answer it on the computer CrowdCode™ runs on)";
    $("lockMsg").style.color = "#8a99b4";
    try {
      const r = await api("unlock", { code: $("unlockCode").value });
      $("unlockCode").value = "";
      if (r.ok) {
        location.reload();
        return;
      }
      $("lockMsg").style.color = "";
      $("lockMsg").textContent = `Not unlocked: ${r.error}`;
    } catch (err) {
      $("lockMsg").style.color = "";
      $("lockMsg").textContent = `Not unlocked: ${err.message}`;
    }
  });

  // ---------- phones ----------
  async function showPairing() {
    try {
      const r = await api("pairLink");
      const card = el("div", "dlg-col");
      const img = el("img", "pair-qr");
      img.src = r.svg;
      img.alt = "QR code that pairs a phone with this computer";
      const other = el("details", "pair-browser");
      const img2 = el("img", "pair-qr");
      img2.src = r.browserSvg;
      img2.alt = "QR code that opens CrowdCode™ in a phone's browser";
      other.append(el("summary", null, "iPhone, or a phone without the app"), el("div", "qnote", `Scan this one with the camera instead. The browser warns that the connection is not private: the certificate is this computer's own, not a public one. Check that its fingerprint (SHA-256) starts with ${r.check.replace("-", " ")}, then continue to the page.`), img2);
      card.append(el("div", "qwhy", "In the CrowdCode™ app: Scan the code on the computer's screen (or point the phone's camera at it)."), img, el("div", "qnote", `${r.name} · ${r.url} · check ${r.check}. The code works once, for 10 minutes. The app can also find this computer by itself (Find computers on this network).`), other);
      window.CrowdDialogs.panel("phone", "Connect a phone").append(card);
    } catch (err) {
      window.CrowdDialogs.panel("phone", "Connect a phone").append(el("p", "dlg-bad", err.message.replace(/ \(Allow phones in the CrowdCode™ app, or ccode web --lan\)/, state.gui ? " (open the project with \"Allow phones on this network\" in the CrowdCode™ app)" : " (Allow phones in the CrowdCode™ app, or ccode web --lan)")));
    }
  }
  async function showDevices() {
    const r = await api("devices").catch((err) => ({ error: err.message }));
    const card = el("div");
    if (r.error) card.append(el("div", "qnote", r.error));
    else if (!r.devices.length) card.append(el("div", "qnote", r.lan ? "None yet: Connect a phone pairs one." : "Phones are not allowed in this session (start it with phones allowed)."));
    for (const d of r.devices ?? []) {
      const row = el("div", "proc-head");
      const forget = el("button", null, "Forget");
      forget.type = "button";
      forget.addEventListener("click", async () => {
        await api("forgetDevice", { id: d.id }).catch(() => {});
        row.remove();
      });
      row.append(el("span", "proc-cmd", d.name), el("span", "proc-status", d.lastSeen ? `last seen ${new Date(d.lastSeen).toLocaleString()}` : "never used"), forget);
      card.append(row);
    }
    window.CrowdDialogs.panel("devices", "Paired devices").append(card);
  }

  // ---------- a recording of `ms` milliseconds (the Dictation dialog's test) ----------
  async function recordFor(ms) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("this browser gives no microphone here (it needs this computer's address, or HTTPS)");
    const id = savedMic();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id }, channelCount: 1 } : { channelCount: 1 } });
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(proc);
    proc.connect(ctx.destination);
    await new Promise((r) => setTimeout(r, ms));
    proc.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    const blob = wav(chunks, ctx.sampleRate);
    ctx.close();
    return blob;
  }
  window.CrowdDialogs.init({ api, record: recordFor });
  // Questions left open in a dialog that was closed: back in the conversation, still answerable.
  window.CrowdDialogs.onOrphans = (cards) => cards.forEach((c) => add(c));

  // ---------- start ----------
  (async () => {
    try {
      const s = await fetch("/api/state", { credentials: "same-origin" }).then((r) => r.json());
      state.gui = Boolean(s.gui);
      if (s.locked) {
        showLock(s.factor);
        return;
      }
    } catch {
      // the events will tell
    }
    connect();
    input.focus();
    if ("Notification" in window && Notification.permission === "default") {
      document.addEventListener("pointerdown", () => Notification.requestPermission().catch(() => {}), { once: true });
    }
  })();
})();
