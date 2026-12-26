// The session's output for the web interface (web-server.mjs): the same calls the
// terminal's ui.mjs takes, turned into events a browser renders (text as it streams,
// one card per tool call with Enclawed's verdict, diffs, Enclawed's questions with
// buttons). Untrusted text (model output, tool output) stays text: the browser puts
// it in the page as text, never as HTML.
//
// Enclawed's questions and its second factor's code prompts are answered from the
// browser: the answer goes back to Enclawed exactly as a typed one would, and
// Enclawed checks it (CrowdCode™ adds no check of its own).

import { randomUUID } from "node:crypto";
import { diffRows } from "./diff.mjs";
import { clean, holdPoint, partialTail } from "./ui.mjs";

const MAX_EVENTS = 4000;
const MAX_TEXT = 20_000;
const cap = (s, n = MAX_TEXT) => {
  const t = clean(s);
  return t.length > n ? `${t.slice(0, n)}\n… (${t.length - n} more characters)` : t;
};

/**
 * Events for every browser that has the session open: each has a number, the
 * recent ones are kept so a page opened (or reloaded) later shows the session so far.
 */
export function createHub() {
  const events = [];
  const clients = new Set();
  const closers = new Map(); // send -> end that page's stream
  let seq = 0;
  const pending = new Map(); // question id -> resolve
  const hub = {
    get seq() {
      return seq;
    },
    emit(type, data = {}) {
      const ev = { seq: ++seq, ts: Date.now(), type, ...data };
      // Streamed text (a reply, a command's output) arrives a little at a time: kept as one event per run of it.
      const merges = (type === "stream" || type === "procOut") && ev.answered === undefined;
      const last = events.at(-1);
      if (merges && last?.type === type && last.id === ev.id && last.answered === undefined) {
        last.text += ev.text;
        last.seq = ev.seq;
      } else {
        events.push(merges ? { ...ev, firstSeq: ev.seq } : ev);
        if (events.length > MAX_EVENTS) {
          events.splice(0, events.length - MAX_EVENTS);
        }
      }
      for (const c of clients) {
        c(ev);
      }
      return ev;
    },
    /** The events after `after` (a page catching up), then live ones to `send`; returns the unsubscribe. */
    subscribe(send, after = 0, close = null) {
      for (const ev of events) {
        if (ev.seq > after) {
          // A reply the page saw part of: sent whole, to replace what it has.
          send(ev.firstSeq !== undefined && ev.firstSeq <= after ? { ...ev, replace: true } : ev);
        }
      }
      clients.add(send);
      if (close) {
        closers.set(send, close);
      }
      return () => {
        clients.delete(send);
        closers.delete(send);
      };
    },
    /** End every page's stream (the screen lock: nothing more reaches a page until unlocked). */
    disconnectAll() {
      for (const close of closers.values()) {
        close();
      }
      clients.clear();
      closers.clear();
    },
    get clients() {
      return clients.size;
    },
    /** Ask the browser; resolves with its answer (null when the session closes first). */
    ask(kind, data) {
      const qid = randomUUID();
      return new Promise((resolve) => {
        pending.set(qid, { resolve, kind });
        hub.emit("question", { qid, kind, ...data });
      });
    },
    answer(qid, value) {
      const p = pending.get(qid);
      if (!p) {
        return false;
      }
      pending.delete(qid);
      hub.emit("answered", { qid, kind: p.kind });
      p.resolve(value);
      return true;
    },
    /** Questions still open (a page opened later shows them). */
    openQuestions() {
      return [...pending.keys()];
    },
    closeAll() {
      for (const [qid, p] of pending) {
        hub.emit("answered", { qid, kind: p.kind });
        p.resolve(null);
      }
      pending.clear();
    },
  };
  return hub;
}

/**
 * The ui (agent.mjs, person-shell.mjs) for the web: events on `hub`.
 * - report(req): saves Enclawed's question as a bug report (as the terminal does).
 * - agent: a helper's name (forAgent); its events carry it.
 */
export function createWebUi({ hub, report = null, agent = null, shared = null }) {
  let interruptHandler = null;
  let stream = null;
  const emit = (type, data) => hub.emit(type, agent ? { agent, ...data } : data);
  const ui = {
    web: true,
    onInterrupt(fn) {
      interruptHandler = fn;
    },
    interrupt() {
      interruptHandler?.();
    },
    /** A helper's own output, named (agent.mjs helperUi). */
    forAgent(name) {
      const h = createWebUi({ hub, report, agent: name, shared });
      h.interrupt = ui.interrupt;
      h.onInterrupt = () => {};
      h.approve = ui.approve;
      return h;
    },
    streamFilter() {
      const s = { id: randomUUID(), raw: "", shown: "", holding: false };
      stream = s;
      return (tok) => {
        s.raw += tok;
        if (s.holding) {
          return;
        }
        const t = s.raw.slice(s.shown.length);
        const lead = s.shown.trim() === "";
        const at = holdPoint(t, lead);
        const wait = at === -1 ? partialTail(t) : -1;
        const safe = (at !== -1 ? t.slice(0, at) : wait !== -1 ? t.slice(0, wait) : t).replace(/\s+$/, "");
        s.holding = at !== -1;
        if (safe === "" || (lead && safe.trim() === "")) {
          return;
        }
        emit("stream", { id: s.id, text: clean(lead ? safe.trimStart() : safe) });
        s.shown += safe;
      };
    },
    endStream(text = null) {
      const s = stream;
      stream = null;
      if (!s) {
        return;
      }
      const shown = s.shown.trim();
      const final = (text ?? s.raw).trim();
      const rest = final.startsWith(shown) ? final.slice(shown.length) : shown ? "" : final;
      if (rest.trim()) {
        emit("stream", { id: s.id, text: clean(shown ? rest : rest.trimStart()) });
      }
      emit("streamEnd", { id: s.id });
    },
    cutStream() {
      const s = stream;
      stream = null;
      if (s) {
        emit("streamEnd", { id: s.id, cut: true });
      }
    },
    assistant(text) {
      emit("assistant", { text: cap(text) });
    },
    info(text) {
      emit("info", { text: cap(text, 4000) });
    },
    toolStart(name, args) {
      // Each value as text, shortened: the card shows them; long ones (a file's content) are cut.
      const shown = {};
      if (args && typeof args === "object") {
        for (const [k, v] of Object.entries(args)) {
          shown[clean(k)] = cap(typeof v === "string" ? v : JSON.stringify(v), 4000);
        }
      } else if (args !== undefined && args !== null && args !== "") {
        shown.value = cap(String(args), 4000);
      }
      emit("tool", { name: clean(name), args: shown });
    },
    toolAllowed(d) {
      emit("toolVerdict", { allowed: true, reason: clean(d.reason ?? "") });
    },
    toolRefused(reason) {
      emit("toolVerdict", { allowed: false, reason: clean(reason ?? "") });
    },
    toolResult(text, r) {
      emit("toolResult", { text: cap(text), ok: r?.ok !== false });
    },
    edit({ path: file, before, after }) {
      if (before === undefined) {
        emit("edit", { path: clean(file), binary: true });
        return;
      }
      const { rows, added, removed } = diffRows(before ?? "", after, { maxRows: 400 });
      emit("edit", { path: clean(file), created: before === null, added, removed, rows: rows.map((r) => ({ kind: r.kind, a: r.a ?? null, b: r.b ?? null, text: clean(r.text).slice(0, 400) })) });
    },
    /**
     * Enclawed's question: buttons in the browser. Approve answers with the request's
     * own code, deny with nothing, "always" and "report" as the terminal's a and r.
     */
    async approve(req) {
      // A contained run meets programs that share an object with every Windows sandbox and that
      // no one decided on yet (shared-programs.mjs): the same cards as the setup's, in the question.
      let cards = null;
      if (shared && (req.codes ?? []).includes("containment-needs-approval") && /object\(s\) of other programs|reachable-object:/.test(String(req.reason ?? ""))) {
        try {
          const pending = await shared.pending();
          cards = pending.length ? pending : null;
        } catch {
          cards = null;
        }
      }
      let a = await hub.ask("approval", {
        summary: clean(req.effect?.summary ?? req.tool ?? ""),
        tool: clean(req.tool ?? ""),
        reason: clean(req.reason ?? ""),
        remember: req.remember ? clean(req.remember) : null,
        rememberNot: req.rememberNot ? clean(req.rememberNot) : null,
        ...(cards ? { shared: cards } : {}),
        agent,
      });
      if (a === null || a === undefined) {
        return null;
      }
      // With the cards: { value, shared: { id: "block" | "allow" } }. The choices are saved in
      // Enclawed first; a yes then runs the command as they say (blocked ones held from it).
      if (cards && typeof a === "string" && a.startsWith("{")) {
        let j = null;
        try {
          j = JSON.parse(a);
        } catch {
          j = null;
        }
        a = j?.value === "approve" ? "approve" : "deny";
        if (a === "approve" && j?.shared && typeof j.shared === "object") {
          try {
            await shared.save(cards, j.shared);
          } catch (err) {
            emit("info", { text: `The choices were not saved (${clean(err.message)}), so the command does not run.` });
            return "";
          }
        }
      }
      if (a === "approve") {
        return req.code;
      }
      if (a === "deny") {
        return "";
      }
      if (a === "always") {
        return req.remember ? { typed: req.code, always: true } : req.code;
      }
      if (a === "report") {
        if (report) {
          try {
            emit("info", { text: clean(await report(req)) });
          } catch (err) {
            emit("info", { text: `the report could not be saved: ${clean(err.message)}` });
          }
        }
        return req.code;
      }
      return "";
    },
  };
  return ui;
}

/**
 * What the person sends from the browser, with the terminal line reader's shape
 * (cli.mjs): next() is the next message at the prompt; while a task runs, messages
 * wait in a queue, and sendNow() hands them to the task (take()) at its next step.
 */
export function createWebInput(hub) {
  const queue = [];
  const waiting = [];
  let ready = [];
  let closed = false;
  let running = false;
  const isCommand = (l) => /^\/[a-z]+(\s|$)/.test(l) || /^\s*\?/.test(l);
  const showQueue = () => hub.emit("queue", { items: queue.map((t) => t.slice(0, 200)) });
  const input = {
    /** A message from the browser. now: send it to the running task now (Ctrl+S). */
    push(text, { now = false } = {}) {
      if (closed) {
        return;
      }
      if (waiting.length && !running) {
        waiting.shift()(text);
        return;
      }
      queue.push(text);
      showQueue();
      if (now) {
        input.onSendNow?.(); // the session's Ctrl+S: sendNow(), and the model's reply is cut
      }
    },
    set running(v) {
      running = v;
      hub.emit("running", { running: v });
    },
    get running() {
      return running;
    },
    next() {
      if (queue.length) {
        const l = queue.shift();
        showQueue();
        return Promise.resolve(l);
      }
      return closed ? Promise.resolve(null) : new Promise((res) => waiting.push(res));
    },
    sendNow() {
      if (!running) {
        return 0;
      }
      ready.push(...queue.filter((l) => !isCommand(l)));
      queue.splice(0, queue.length, ...queue.filter(isCommand));
      showQueue();
      return ready.length;
    },
    take() {
      const t = ready;
      ready = [];
      return t;
    },
    requeue() {
      queue.unshift(...ready);
      ready = [];
      showQueue();
    },
    /** Remove a queued message (the browser's ✕ on it). */
    drop(i) {
      if (i >= 0 && i < queue.length) {
        queue.splice(i, 1);
        showQueue();
      }
    },
    close() {
      closed = true;
      while (waiting.length) {
        waiting.shift()(null);
      }
    },
  };
  return input;
}
