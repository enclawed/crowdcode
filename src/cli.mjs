// crowdcode: a free coding agent on local models, with every tool call
// decided by the Enclawed engine before it runs.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { cloudFolder } from "./project-state.mjs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULTS, contextOf, runTask, systemPrompt } from "./agent.mjs";
import { openAiTools } from "./tools.mjs";
import { findAttachmentPaths, loadAttachment, mediaPart, userContent } from "./attachments.mjs";
import { readClipboard } from "./clipboard.mjs";
import { ABOUT_CROWDCODE, GUIDE_DIR, excerpts, guideMessages, loadGuide, retrieve } from "./guide.mjs";
import { USAGE, parseArgs } from "./args.mjs";
import { gateNetwork, hostAllowed, listHistory, loadPolicy, openEngine, recoverRun, restoreHistory } from "./engine.mjs";
import { configDirOf, loadServers, modelToAsk, serversStatus, startServers, stopIdleServers } from "./servers.mjs";
import { killChildren, removeSession, removeStaleTemps, runJournal, staleSessions, writeFileAtomic } from "./lifecycle.mjs";
import { ADAPTER_NAME, chat, detectServer, findMediaModel, listModelInfo, modelModalities, setServerKey } from "./model-client.mjs";
import { signReceipt, verifyReceipt, writeReceipt } from "./receipt.mjs";
import { ensurePrivateDir, loadOrCreateKey, stateDirOf, stateDirReal } from "./state.mjs";
import { detectTestCommand } from "./tools.mjs";
import { latestConversation, listConversations, loadConversation, pruneConversations, saveConversation } from "./conversations.mjs";
import { labelOne } from "./labels.mjs";
import { markUndone, saveCandidate } from "./training.mjs";
import { createUi } from "./ui.mjs";
import { allQuips, header, pickQuip, promptArt, quipBubble } from "./brand.mjs";
import { adapterDigest, cachedBaseDigest, computeBaseDigest, fineTunability } from "./weights.mjs";
import { systemName } from "./platform.mjs";
import { reportQuestion } from "./report.mjs";
import { livePrompt, throughLive } from "./live-prompt.mjs";
import { personCommandOf, personShell, personShellNote } from "./person-shell.mjs";
import { factorAvailable, factorCommand, factorName, launchGate, loadFactorStore, loadLockMinutes, requireFactor, saveLockMinutes } from "./second-factor.mjs";
import { createScreenLock } from "./screen-lock.mjs";
import { TRANSCRIBE_PROMPT, cleanTranscript, listSources, loadVoice, recorderHint, recorders, saveVoice, startRecording } from "./voice.mjs";
import { sha256Hex } from "./jcs.mjs";
import { ageOf, labelOf, listSessions, printable, setCurrentSession, startSession } from "./sessions.mjs";

const VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;

async function ollamaDigest(server) {
  if (server.kind !== "ollama" && !/:11434\b/.test(server.baseUrl)) {
    return null;
  }
  try {
    const r = await fetch(`${server.baseUrl.replace(/\/v1$/, "")}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    const m = (j?.models ?? []).find((x) => x?.name === server.model || x?.model === server.model);
    return typeof m?.digest === "string" ? `ollama-manifest:${m.digest}` : null;
  } catch {
    return null;
  }
}

/**
 * Prompted line reads that never lose input: lines that arrive before a
 * prompt is shown (piped input, type-ahead) are queued. null at end of input.
 * A multi-line paste (bracketed paste, on terminals that support it) is one
 * message: its lines are joined with the line the person then finishes.
 */
function lineReader(rl, out, input, live = null) {
  const queue = [];
  const waiting = [];
  let closed = false;
  let pasting = false;
  let pasted = [];
  const onPasteKey = (_s, key) => {
    if (key?.name === "paste-start") {
      pasting = true;
    } else if (key?.name === "paste-end") {
      pasting = false;
    }
  };
  input?.on?.("keypress", onPasteKey);
  rl.on("close", () => input?.off?.("keypress", onPasteKey));
  rl.on("line", (l) => {
    live?.entered(l);
    if (pasting) {
      pasted.push(l);
      return;
    }
    if (pasted.length) {
      l = [...pasted, l].join("\n");
      pasted = [];
    }
    if (waiting.length) {
      waiting.shift()(l);
    } else {
      queue.push(l);
      live?.setQueued(queue.length); // typed while a task runs: runs when it ends, or now with Ctrl+S (sendNow)
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiting.length) {
      waiting.shift()(null);
    }
  });
  const ask = (prompt, { fresh = false } = {}) => {
    // A question that must be answered after it is read (Enclawed's): lines typed
    // before it appeared are not answers to it; they stay queued as messages.
    const fromQueue = !(fresh && input?.isTTY);
    if (live?.active) {
      // A task is running: the question takes the input line that stays on screen.
      const cut = prompt.lastIndexOf("\n");
      if (cut >= 0) {
        out.write(prompt.slice(0, cut + 1));
      }
      live.setPrompt(prompt.slice(cut + 1));
      if (fromQueue && queue.length) {
        live.setPrompt(null);
        const l = queue.shift();
        live.setQueued(queue.length);
        return Promise.resolve(l);
      }
      return closed ? Promise.resolve(null) : new Promise((res) => waiting.push((l) => (live.setPrompt(null), res(l))));
    }
    // A prompt of several lines: all but the last are written as they are; the
    // last is readline's own prompt, so redrawing the line being edited keeps it.
    const cut = prompt.lastIndexOf("\n");
    if (cut >= 0) {
      out.write(prompt.slice(0, cut + 1));
    }
    if (fromQueue && queue.length && input?.isTTY && live) {
      // Typed during the task: shown as sent now, below the prompt it answers; what
      // is being typed (rl.line) stays for the prompt after.
      const l = queue.shift();
      live.setQueued(queue.length);
      out.write(`${prompt.slice(cut + 1)}${l}\n`);
      return Promise.resolve(l);
    }
    if (closed) {
      // The input ended (Ctrl+D, or piped input used up): Node 24 refuses a prompt on a
      // closed readline. Lines already read are still answered, then null ends the session.
      out.write(prompt.slice(cut + 1));
    } else {
      rl.setPrompt(prompt.slice(cut + 1));
      rl.prompt(true);
    }
    if (fromQueue && queue.length) {
      return Promise.resolve(queue.shift());
    }
    return closed ? Promise.resolve(null) : new Promise((res) => waiting.push(res));
  };
  // Ctrl+S during a task: the queued messages and the line being typed go to the model now
  // (commands, /... and ?..., still wait for the prompt). `take` hands them to the task.
  const isCommand = (l) => /^\/[a-z]+(\s|$)/.test(l) || /^\s*\?/.test(l);
  let ready = [];
  ask.sendNow = () => {
    if (!live?.active || live.asking) {
      return 0;
    }
    const typing = rl.line.trim();
    if (typing && !isCommand(typing)) {
      out.write(`\r\u001b[2K`);
      rl.line = "";
      rl.cursor = 0;
      queue.push(typing);
    }
    ready.push(...queue.filter((l) => !isCommand(l)));
    queue.splice(0, queue.length, ...queue.filter(isCommand));
    live.setQueued(queue.length);
    return ready.length;
  };
  ask.take = () => {
    const taken = ready;
    ready = [];
    return taken;
  };
  /** The task ended before it took them: they run next, in order. */
  ask.requeue = () => {
    queue.unshift(...ready);
    ready = [];
    live?.setQueued(queue.length);
  };
  return ask;
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin } = {}) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    stderr.write(`crowdcode: ${err.message}\n${USAGE}`);
    return 2;
  }
  if (o.help) {
    stdout.write(USAGE);
    return 0;
  }
  if (o.version) {
    stdout.write(`Enclawed CrowdCode™ ${VERSION}\n`);
    return 0;
  }
  const [sub, ...rest] = o.positional;
  if (sub === "web") {
    // The same session, in the web browser (web-session.mjs).
    if (o.print !== undefined) {
      stderr.write("crowdcode: web and -p do not go together (-p runs one task with no person)\n");
      return 2;
    }
    o.web = true;
    o.positional = rest;
  }
  if (sub === "receipt" && rest[0] === "verify" && rest[1]) {
    const r = verifyReceipt(JSON.parse(fs.readFileSync(rest[1], "utf8")));
    stdout.write(r.ok ? `receipt ok (${r.selfAttested ? "self-attested: a software key signed it; re-run its verify command to check the run" : "attested"})\n` : `receipt NOT ok:\n${r.problems.map((p) => `  ${p}`).join("\n")}\n`);
    return r.ok ? 0 : 1;
  }
  if (sub === "history") {
    const stateDir = stateDirOf(env);
    if (rest[0] === "restore" && rest[1] && o.to) {
      const r = await restoreHistory(stateDir, rest[1], o.to);
      stdout.write(`restored ${r.hash.slice(0, 12)} to ${r.to}${r.replacedSnapshot ? ` (what it replaced is kept as ${r.replacedSnapshot.slice(0, 12)})` : ""}\n`);
      return 0;
    }
    if (rest.length === 0 || rest[0] === "list") {
      for (const e of await listHistory(stateDir)) {
        stdout.write(`${new Date(e.ts).toISOString()}  ${e.hash ?? "(no content: new file)"}  ${e.op}  ${e.realPath}\n`);
      }
      return 0;
    }
    stderr.write("usage: crowdcode history [list] | crowdcode history restore SNAPSHOT_SHA256 --to PATH\n");
    return 2;
  }
  if (sub === "bench") {
    const { benchCommand } = await import("./bench.mjs");
    return benchCommand(rest, o, { env, stdout, stderr });
  }
  if (sub === "approvals") {
    const { approvalsText } = await import("./approval-rules.mjs");
    const { realDir } = await import("./state.mjs");
    stdout.write(`${approvalsText(stateDirReal(env), rest, { project: o.project ? realDir(path.resolve(o.project)) : null })}\n`);
    return 0;
  }
  if (sub === "doctor") {
    const { doctorCommand } = await import("./doctor.mjs");
    return doctorCommand({ env, stdout });
  }
  if (sub === "install") {
    const mc = await import("./models-command.mjs");
    try {
      await mc.installRuntime(rest[0], { env, stdout, ask: mc.asker(stdin, stdout, o.yes) });
      return 0;
    } catch (err) {
      stderr.write(`crowdcode: ${err.message}\n`);
      return 1;
    }
  }
  if (sub === "models" && !o.digest && rest[0] !== "served") {
    const { modelsCommand } = await import("./models-command.mjs");
    return modelsCommand(rest, o, { env, stdin, stdout, stderr });
  }
  if (sub === "models") {
    const s = await detectServer({ baseUrl: o.baseUrl ?? null });
    stdout.write(`${s.baseUrl} (${s.kind})\n${s.info.map((m) => `  ${m.id}${m.parent ? `  (adapter on ${m.parent})` : ""}${m.id === s.model ? "  (default)" : ""}`).join("\n")}\n`);
    const ft = fineTunability(s);
    stdout.write(ft.ok ? `fine-tunable: yes (${s.base.id}, ${ft.license}, LoRA adapters on vLLM)\n` : `fine-tunable: no\n${ft.problems.map((p) => `  ${p}`).join("\n")}\n`);
    if (s.kind === "vllm" && s.base.root) {
      const stateDir = stateDirReal(env);
      let d = cachedBaseDigest(stateDir, s.base.root);
      if (!d && o.digest) {
        stdout.write(`hashing ${s.base.root} ...\n`);
        d = await computeBaseDigest(stateDir, s.base.root);
      }
      stdout.write(d ? `base weights sha256: ${d} (recorded in every receipt)\n` : "base weights not pinned yet: run `crowdcode models --digest` once\n");
    }
    return 0;
  }
  if (sub === "adapters" && rest[0] === "meter") {
    const { meterCommand } = await import("./finetune.mjs");
    return meterCommand({ env, stdout, stderr });
  }
  if (sub === "adapters" && rest[0] === "compact") {
    const { trainCommand } = await import("./finetune.mjs");
    return trainCommand({ ...o, compactOnly: true }, { env, stdout, stderr });
  }
  if (sub === "adapters") {
    return adaptersCommand(rest, o, { env, stdout, stderr });
  }
  if (sub === "servers") {
    const stateDir = stateDirReal(env);
    const list = loadServers(env);
    if (!list.length) {
      stdout.write(`no model servers configured (${path.join(configDirOf(env), "config.json")}); run \`ccode setup\`\n`);
      return 0;
    }
    if (rest[0] === "stop") {
      const stopped = await stopIdleServers({ servers: list, stateDir, force: o.force === true });
      stdout.write(stopped.length ? `stopped ${stopped.join(", ")}\n` : "nothing to stop (CrowdCode™ stops only servers it started that no session is using; --force stops them anyway)\n");
      return 0;
    }
    for (const r of await serversStatus({ servers: list, stateDir })) {
      stdout.write(`${r.answers ? "●" : "○"} ${r.name.padEnd(8)} ${r.role.padEnd(6)} ${r.model}  ${r.where}  ${r.answers ? "answering" : "not running"}${r.managed ? ", started by CrowdCode™" : ""}${r.log ? `\n    log: ${r.log}` : ""}\n`);
    }
    return 0;
  }
  if (sub === "guide") {
    const q = rest.join(" ").trim();
    if (!q) {
      stdout.write(`The CrowdCode™ user guide: ${GUIDE_DIR}\n  (web pages and PDF: node scripts/build-guide.mjs in a CrowdCode™ folder)\nAsk it: ccode guide "how do I attach a screenshot?"\n`);
      return 0;
    }
    const g = guideMessages(q);
    if (!g) {
      stdout.write("The user guide has nothing on that. Try ccode --help.\n");
      return 1;
    }
    let s = null;
    try {
      const coder = loadServers(env).find((x) => x.role === "coder" && x.kind !== "ssh");
      s = await detectServer({ baseUrl: o.baseUrl ?? coder?.baseUrl ?? null, model: o.model ?? null });
    } catch {
      s = null;
    }
    if (s) {
      const r = await chat({ baseUrl: s.baseUrl, model: s.model, messages: g.messages, temperature: 0.1 });
      stdout.write(`${r.content.trim()}\n`);
    } else {
      stdout.write(`(no model server is running, so here are the matching parts of the guide)\n\n${excerpts(g.found)}\n`);
    }
    stdout.write(`\nfrom the guide: ${[...new Set(g.found.map((f) => `${f.page} › ${f.heading}`))].join("; ")}\n`);
    return 0;
  }
  if (sub === "setup") {
    const { runSetup } = await import("./setup.mjs");
    return runSetup({ env, stdin, stdout, stderr });
  }
  if (sub === "sessions") {
    // The CrowdCode™ sessions running on this computer (sessions.mjs); reach one with /send in a session.
    const list = listSessions(stateDirOf(env));
    if (!list.length) {
      stdout.write("no CrowdCode™ session is running on this computer\n");
      return 0;
    }
    for (const x of list) {
      stdout.write(`${labelOf(x).padEnd(28)} ${x.project ?? "?"}  (running ${ageOf(x.started)})\n`);
    }
    return 0;
  }
  if (sub === "conversations") {
    const list = listConversations(stateDirReal(env));
    stdout.write(list.length ? `${list.map((c) => `${c.id}  ${c.updated}  ${c.count} msgs  ${c.project_dir}\n    ${c.title}`).join("\n")}\n` : "no conversations kept yet\n");
    return 0;
  }
  if (sub === "training") {
    const { trainingCommand: review } = await import("./training-review.mjs");
    return review(rest, { env, stateDir: stateDirReal(env), stdin, stdout, stderr });
  }
  if (sub === "train") {
    const { trainCommand } = await import("./finetune.mjs");
    return trainCommand(o, { env, stdout, stderr });
  }
  if (sub === "patch") {
    const { applyPatch, exportPatch } = await import("./finetune.mjs");
    try {
      if (rest[0] === "export" && rest[1]) {
        const r = await exportPatch(rest[1], { env, round: o.round ?? null, lessons: !o.noLessons, onInfo: (t) => stdout.write(`${t}\n`) });
        stdout.write(`${rest[1]}: ${r.round}, ${(r.bytes / 1e6).toFixed(1)} MB${r.lessons ? `, with ${r.lessons} lesson(s) (your sessions' text: share it only with whom you would share that code)` : ""}\n`);
        return 0;
      }
      if (rest[0] === "apply" && rest[1]) {
        const r = await applyPatch(rest[1], { env });
        stdout.write(r.applied === "adapter" ? `plugged in as ${r.round}: your next CrowdCode™ session uses it\n` : `made for ${r.from ?? "another base"}: its ${r.lessons} lesson(s) are kept, and the next \`ccode train\` learns them on this base\n`);
        return 0;
      }
    } catch (err) {
      stderr.write(`crowdcode: ${err.message}\n`);
      return 1;
    }
    stderr.write("usage: crowdcode patch export FILE [--round NAME] [--no-lessons] | crowdcode patch apply FILE\n");
    return 2;
  }

  const headless = o.print !== undefined;
  const task0 = headless ? o.print : o.positional.join(" ").trim();
  // The web interface's page is up before anything else, so the launch check can already ask there.
  let web = null;
  if (o.web) {
    const { createWebFront } = await import("./web-session.mjs");
    try {
      web = await createWebFront({ o, stdout, env });
    } catch (err) {
      stderr.write(`crowdcode: ${err.message}\n`);
      return 2;
    }
  }
  const out = web ? web.out : headless ? stderr : stdout;
  const projectDir = (process.platform === "win32" ? fs.realpathSync.native : fs.realpathSync)(path.resolve(o.project ?? process.cwd()));
  {
    // Whether Enclawed can run commands contained here is Enclawed's to say (Linux today).
    const { containment } = await import("enclawed/framework");
    const support = containment.containmentSupport();
    if (!support.ok) {
      stderr.write(`crowdcode: Enclawed cannot run commands contained on ${systemName()} (${support.reason}); what it would run contained, it asks about or refuses.\n`);
    }
  }
  const stateDir = stateDirReal(env);
  // Start clean: finish what a CrowdCode™ that died left behind.
  await startClean(stateDir, out);
  // Fine-tuning has the models paused (finetune.mjs): a session would start them on a busy GPU.
  if (!o.baseUrl) {
    const { trainingLock, clock } = await import("./finetune.mjs");
    const lock = trainingLock(stateDir);
    if (lock) {
      out.write(`CrowdCode™ is fine-tuning the model on ${lock.where} (since ${clock(Date.parse(lock.started))}, done about ${clock(lock.eta_end)}); the models are paused until then. Ctrl+C in its terminal stops it, and nothing changes.\n`);
      return 1;
    }
  }
  // What receipts and attachments need to know about the served model (at start, and on /model).
  const describeServer = async (s) => {
    s.digest = await ollamaDigest(s);
    s.baseWeightsSha256 = s.kind === "vllm" ? cachedBaseDigest(stateDir, s.base?.root) : null;
    if (s.adapter) {
      s.adapter.sha256 = await adapterDigest(s.adapter.root);
    }
    s.modalities = await modelModalities({ kind: s.kind, baseUrl: s.baseUrl, model: s.base?.id ?? s.model, root: s.base?.root ?? null });
    return s;
  };
  const key = loadOrCreateKey(stateDir);
  const realProcess = process.stdout === stdout || process.stderr === stderr;

  // In the browser with no model set up yet: setup runs in the page first (no terminal needed).
  // (CROWDCODE_NO_AUTODETECT: don't look for a model server already running here first.)
  if (web && !o.baseUrl && !loadServers(env).length && (env.CROWDCODE_NO_AUTODETECT || !(await detectServer({ baseUrl: null }).catch(() => null)))) {
    for (;;) {
      web.say("No model is set up yet. Setup runs here first: choose where the models run.");
      await web.procs.wait(web.procs.run(["setup"]));
      if (loadServers(env).length) {
        break;
      }
      const pick = await web.hub.ask("choice", { prompt: "Setup did not set up a model.", options: ["Run setup again", "Close the session"] });
      if (pick !== "Run setup again") {
        await web.close();
        return 0;
      }
    }
  }
  // Enclawed's policy for this session (the organization's, then the person's own), and
  // Enclawed as the gate for every host CrowdCode™ itself connects to (DESIGN.md 2.3).
  const configDir = configDirOf(env);
  const layered = await loadPolicy({ flavor: o.policy ?? "open", configDir });
  for (const r of layered.refused) {
    out.write(`crowdcode: Enclawed refused a widening in ${layered.source}: ${r}\n`);
  }
  let ungate = realProcess ? await gateNetwork(layered.policy) : null;
  // The model servers CrowdCode™ runs (config.json): none when --base-url names one.
  let managed = o.baseUrl ? [] : loadServers(env);
  const checkHosts = () => {
    for (const s of managed) {
      const host = s.kind === "url" ? new URL(s.baseUrl).hostname : s.kind === "ssh" ? s.ssh.split("@").pop() : null;
      if (host && !hostAllowed(layered.policy, host)) {
        throw new Error(`server ${s.name}: Enclawed's policy (${layered.source}) does not allow the host ${host}; run \`ccode setup\` or add it to allowedHosts there${web ? ", then start CrowdCode™ again" : ""}`);
      }
      if (s.kind === "url") {
        setServerKey(s.baseUrl, s.apiKey);
      }
    }
  };
  try {
    checkHosts();
  } catch (err) {
    ungate?.();
    await web?.close();
    throw err;
  }

  // The terminal is touched only once the engine is open, so a failed start leaves it as it was.
  let question = null;
  // On a terminal, the input line stays on screen while a task runs (live-prompt.mjs).
  const live = !headless && !web && stdout.isTTY && stdin.isTTY ? livePrompt({ out: stdout, getRl: () => rl }) : null;
  const report = async (req) => {
    // The person reported Enclawed's question: in Enclawed's audit log as well as the saved report.
    await engine.record?.("person.report", { call_id: req.callId ?? null, tool: req.tool ?? null, codes: [...(req.codes ?? [])] }).catch(() => {});
    return reportQuestion(req, { stateDir, crowdcode: VERSION, enclawed: engine.enclawedVersion });
  }; // asked only once the engine runs
  const ui = web
    ? web.ui({ report })
    : createUi({
        out: live ? throughLive(out, live) : out,
        ask: headless ? null : (p, opts) => question(p, opts),
        report,
      });
  // Enclawed's second factor, where the person asked for it (/factor): a code typed after its question.
  const factorIo = web ? web.factorIo(ui) : { readCode: async (p) => String((await question?.(`  ${p.trim()} `, { fresh: true })) ?? ""), say: (l) => ui.info(l) };
  const engine = await openEngine({ projectDir, stateDir, runId: randomUUID(), flavor: layered.flavor, policy: layered.policy, approve: ui.approve, notify: (t) => ui.info(t), beforeRemember: headless ? null : (what) => requireFactor(engine, "always", `always: ${what}`, { env, io: factorIo }), factorChoice: loadFactorStore(env) });
  // At launch, before any model server starts: Enclawed's session-start check (its Enclaweder's
  // code when one is connected, else a security key or passkey; an unlock ticket with no person).
  // Skipped only when nothing is enrolled and no Enclaweder is connected (second-factor.mjs).
  {
    const askOnce = (p) =>
      new Promise((res) => {
        const t = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
        t.question(`  ${p.trim()} `, (a) => {
          t.close();
          res(a);
        });
      });
    const g = await launchGate(engine, { env, headless, io: headless ? {} : web ? factorIo : { readCode: askOnce, say: (l) => out.write(`  ${l}\n`) }, detail: `CrowdCode™ in ${projectDir}` });
    if (g.warning) {
      out.write(`crowdcode: ${g.warning}\n`);
    }
    if (!g.ok) {
      out.write(`crowdcode: ${g.message}\n`);
      await engine.close().catch(() => {});
      await web?.close();
      return 77;
    }
  }
  // A project in OneDrive, iCloud Drive, Dropbox or Google Drive: every run reads every file
  // (its record of what changed), and a file not downloaded yet can time out.
  {
    const cloud = cloudFolder(projectDir, { env });
    if (cloud) {
      ui.info(`This project is in ${cloud}. CrowdCode™ reads every file of the project at each task, so make the folder always available on this computer (right-click it, then "Always Keep on This Device"); files that are only in the cloud can time out.`);
    }
  }
  let servers = null;
  let server;
  // In the browser, a model that does not start is not the end: setup, or try again, from the page.
  for (;;) {
    try {
      if (managed.length) {
        servers = startServers({ servers: managed, stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out) });
        for (const r of await servers.ready("coder")) {
          serverProgress(out)?.done?.();
          if (r.started) {
            // Only an empty line: the logo comes next. (`ccode servers` tells what runs.)
            out.write("\n");
          }
        }
      }
      const coder = managed.find((s) => s.role === "coder");
      // vLLM: the newest fine-tuning round is picked by itself; llama.cpp and Ollama serve the configured model.
      server = await describeServer(await detectServer({ baseUrl: o.baseUrl ?? coder?.baseUrl ?? null, model: o.model ?? modelToAsk(coder) }));
      if (coder?.ctx && !o.baseUrl) {
        server.maxModelLen ??= coder.ctx;
      }
      break;
    } catch (err) {
      serverProgress(out)?.done?.();
      await servers?.stop().catch(() => {});
      servers = null;
      let pick = null;
      if (web && !o.baseUrl) {
        web.say(`The model did not start: ${String(err?.message ?? err).split("\n")[0]}`);
        pick = await web.hub.ask("choice", { prompt: "What now?", options: ["Run setup", "Try again", "Close the session"] });
        if (pick === "Run setup") {
          await web.procs.wait(web.procs.run(["setup"]));
        }
      }
      if (pick === "Run setup" || pick === "Try again") {
        managed = loadServers(env);
        try {
          checkHosts();
          continue;
        } catch (e) {
          web.say(e.message);
        }
      }
      await engine.close();
      ungate?.();
      await web?.close();
      if (pick !== null) {
        return 1;
      }
      throw err;
    }
  }
  const journal = runJournal(engine.sessionDir);
  // Pasted files and voice recordings: a private folder of this session in the system's temp
  // directory (the state folder holds secrets, so Enclawed never lets the model read from it).
  let mediaDirPath = null;
  const mediaDir = () => (mediaDirPath ??= fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-media-")));
  const testCmd = o.testCmd ?? detectTestCommand(projectDir);
  const opts = {
    maxIterations: o.maxIterations ?? DEFAULTS.maxIterations,
    maxSeconds: o.maxSeconds ?? null, // the default depends on the runtime (agent.mjs)
    verifyCmd: o.verifyCmd ?? null,
    testCmd,
    stream: o.stream,
    weightsSha256: o.weightsSha256 ?? null,
    version: VERSION,
  };
  const session = { messages: [] };
  // The conversation (resumable with --continue / --resume), this session's numbers, the last run.
  let conversation = { id: randomUUID(), created: null, title: null };
  let resumed = null;
  if (o.continue || o.resume) {
    const found = o.resume ? loadConversation(stateDir, o.resume) : latestConversation(stateDir, projectDir) && loadConversation(stateDir, latestConversation(stateDir, projectDir).id);
    if (found) {
      session.messages = found.messages;
      session.textMode = found.text_mode;
      conversation = { id: found.id, created: found.created, title: found.title };
      resumed = `resumed "${found.title}" (${found.messages.length} messages, last ${found.updated})`;
    } else {
      out.write("crowdcode: no earlier conversation in this project; starting a new one\n");
    }
  }
  const keepConversation = () => {
    if (o.keepSession && conversation.title) {
      conversation.created = saveConversation(stateDir, { ...conversation, projectDir, model: server.model, messages: session.messages, textMode: session.textMode }).created;
    }
  };
  const stats = { tasks: 0, calls: 0, asked: 0, refused: 0, kept: 0, rolledBack: 0 };
  let lastRun = null;
  let modelList = null; // the last list /model showed (numbers pick from it)
  const pendingLabels = new Set();
  /** This session among the others on this computer (sessions.mjs); null until registered. */
  let peers = null;
  let noticedMessages = 0;
  const statusLine = () => {
    const u = session.usage;
    const k = (n) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const tokens = u ? ` · ${k(u.prompt)} in / ${k(u.completion)} out${contextOf(server) ? ` · context ${Math.round((100 * u.lastPrompt) / contextOf(server))}%` : ""}` : "";
    return `${server.model}${tokens} · ${stats.tasks} task(s): ${stats.kept} kept, ${stats.rolledBack} rolled back · ${stats.calls} call(s), ${stats.asked} asked, ${stats.refused} refused`;
  };
  let rl = null;
  let bracketed = false;
  let onKey = null;
  let running = false;
  let interrupts = 0;
  let sendNow = null; // Ctrl+S (or Ctrl+X then S) while a task runs
  let recording = null; // a voice recording in progress (Ctrl+R)
  let idleTimer = null; // locks the screen after a while without a key (screen-lock.mjs)

  // Close clean: every way out (/exit, Ctrl+D, Ctrl+C, SIGTERM, SIGHUP, a closed terminal or
  // pipe, an internal error) ends here: a running task is interrupted and rolled back, the
  // prompt ends, and the finally block below restores the terminal, stops every child
  // process, ends the Enclawed session and removes the session directory.
  const stop = { code: null };
  let forceTimer = null;
  const hardExit = (code) => {
    // Only when the orderly close itself hangs, or the person insists (a second request).
    if (bracketed) {
      stdout.write("\u001b[?2004l");
    }
    killChildren();
    servers?.killNow();
    process.exit(code);
  };
  const requestStop = (code, why = null) => {
    if (stop.code !== null) {
      hardExit(stop.code);
      return;
    }
    stop.code = code;
    if (why) {
      out.write(`\n  ${why}\n`);
    }
    ui.interrupt();
    rl?.close();
    web?.input.close();
    forceTimer = setTimeout(() => hardExit(code), 60_000);
    forceTimer.unref?.();
  };
  const onSigint = () => {
    if (running && interrupts++ === 0) {
      ui.interrupt(); // the task stops and is rolled back; the session goes on
    } else {
      requestStop(130);
    }
  };
  const signals = {
    SIGINT: onSigint,
    SIGTERM: () => requestStop(143, "terminated: closing"),
    SIGHUP: () => requestStop(129),
    ...(os.constants.signals.SIGBREAK ? { SIGBREAK: () => requestStop(149, "closing") } : {}),
  };
  const onFatal = (err) => {
    try {
      out.write(`\ncrowdcode: internal error: ${err?.stack ?? err}\n`);
    } catch {
      // the output is gone too
    }
    requestStop(1);
  };
  const onOutError = (err) => requestStop(err?.code === "EPIPE" ? 141 : 1);
  const listen = realProcess;
  if (listen) {
    for (const [sig, fn] of Object.entries(signals)) {
      process.on(sig, fn);
    }
    process.on("uncaughtException", onFatal);
    process.on("unhandledRejection", onFatal);
    process.stdout.on("error", onOutError);
    process.stderr.on("error", onOutError);
  }

  // Attachments (DESIGN.md 2.1): the person's own input, sent as the model can read it.
  const mediaModels = new Map();
  const describe = async (att, prompt) => {
    if (!mediaModels.has(att.kind)) {
      const media = managed.find((s) => s.role === "media");
      if (media && servers) {
        ui.info(`waiting for the media model (${media.name}) to finish starting`);
        await servers.ready("media");
      }
      mediaModels.set(att.kind, await findMediaModel(att.kind, { mediaModel: o.mediaModel ?? null, mediaBaseUrl: o.mediaBaseUrl ?? media?.baseUrl ?? null }));
    }
    const m = mediaModels.get(att.kind);
    if (!m.model) {
      if (m.unloaded.length) {
        throw new Error(`${att.name}: the served model cannot take ${att.kind}. Ollama has ${m.unloaded.join(", ")}, which can, but it is not loaded; CrowdCode™ does not load models into a shared GPU unasked. Pass --media-model ${m.unloaded[0]} to use it.`);
      }
      return null;
    }
    const r = await chat({ baseUrl: m.baseUrl, model: m.model, messages: [{ role: "user", content: [{ type: "text", text: prompt }, mediaPart(att)] }], temperature: 0 });
    return { text: r.content, model: m.model };
  };
  // Everything the person enters is in Enclawed's audit log: its kind and a digest (the text
  // of a task stays in the conversation; a command's name is kept).
  const noteInput = (line, during = false) => {
    if (!line) {
      return;
    }
    const kind = personCommandOf(line) !== null ? "shell" : /^\/[a-z]+(\s|$)/.test(line) ? "command" : "message";
    engine.record?.("person.input", { kind, during_task: during, ...(kind === "command" ? { command: line.split(/\s+/)[0] } : {}), text_sha256: sha256Hex(line) }).catch(() => {});
  };
  /** A file of the person's going to a model: a read Enclawed decides first (throws when it is not allowed). */
  const decideRead = async (f) => {
    const d = await engine.decide({ type: "pre-action", actor: engine.actor, callId: `attach-${randomUUID()}`, tool: "read_file", policyIds: ["read_file", "read"], kind: "read", params: { path: f }, reads: [{ path: f }], cwd: projectDir, approvalRoute: engine.approvalRoute, hostMode: engine.approvalRoute === "person" ? "interactive" : "headless" });
    if (d.answer !== "allow") {
      throw new Error(`${path.basename(f)}: ${d.answerReason}`);
    }
  };
  const prepare = async (line, extra = []) => {
    const found = findAttachmentPaths(line, { cwd: projectDir });
    const files = [...new Set([...found.files, ...extra.map((f) => path.resolve(f))])];
    // What the person attaches goes through Enclawed too: each file is a read it decides
    // (a secret, such as a private key, is asked about) before anything reaches the model.
    if (files.length) {
      engine.personTurn?.(line);
      for (const f of files) {
        await decideRead(f);
      }
    }
    const atts = files.map((f) => loadAttachment(f));
    let { content, records } = await userContent(found.text, atts, { modalities: server.modalities, describe, onInfo: (t) => ui.info(t) });
    // A task about CrowdCode™ itself gets the matching user-guide sections (the model answers from them).
    if (ABOUT_CROWDCODE.test(found.text)) {
      const hits = retrieve(found.text, loadGuide(), 3);
      if (hits.length) {
        const block = `<crowdcode-user-guide>\n${excerpts(hits)}\n</crowdcode-user-guide>`;
        content = Array.isArray(content) ? [...content, { type: "text", text: block }] : `${content}\n\n${block}`;
        ui.info(`added ${hits.length} user-guide section(s): the task is about CrowdCode™`);
      }
    }
    return { task: found.text, content, attachments: records };
  };

  const runOne = async (line, extra = []) => {
    let prepared;
    try {
      prepared = await prepare(line, extra);
    } catch (err) {
      ui.info(`not sent: ${err.message}`);
      return null;
    }
    if (stop.code !== null) {
      return null;
    }
    running = true;
    live?.start();
    if (web) {
      web.input.running = true;
    }
    interrupts = 0;
    try {
      let r;
      try {
        // Messages typed while it runs go to the model at its next step.
        const incoming = async () => {
          const got = [];
          for (const l of question?.take?.() ?? []) {
            if (!l.trim()) {
              continue;
            }
            noteInput(l.trim(), true);
            try {
              got.push(await prepare(l));
            } catch (err) {
              ui.info(`not sent: ${err.message}`);
            }
          }
          return got;
        };
        sendNow = () => {
          // "sent to the model: ..." follows when the task takes them (agent.mjs).
          if (question?.sendNow?.()) {
            incoming.cutTurn?.();
          }
        };
        // Messages from other sessions: the model hears that they arrived, and reads them only
        // through read_messages (a decided call); they never count as the person's words.
        const notices = () => {
          const n = peers?.inbox ?? 0;
          if (n === 0) {
            noticedMessages = 0;
            return [];
          }
          if (n === noticedMessages) {
            return [];
          }
          noticedMessages = n;
          return [`${n} message${n === 1 ? "" : "s"} from other CrowdCode™ sessions arrived: read ${n === 1 ? "it" : "them"} with read_messages when it serves the person's task.`];
        };
        r = await runTask({ ...prepared, engine, server, ui, opts, session, journal, incoming, notices });
      } catch (err) {
        // A failure inside the run: roll it back from its journal, as a crash would be on the next start.
        ui.info(`the run failed: ${err.message}`);
        if (journal.active) {
          ui.info(recoveryNote(await recoverRun({ stateDir, journal: journal.state })));
          journal.end();
        }
        return { outcome: "failed" };
      }
      // Kept or rolled back: nothing left to recover. A kept run's journal is what /undo uses.
      const runJournalState = journal.state ? JSON.parse(JSON.stringify(journal.state)) : null;
      journal.end();
      const receipt = signReceipt(r.payload, key);
      const runDir = ensurePrivateDir(path.join(stateDir, "runs", r.payload.run_id));
      const file = o.receipt ? path.resolve(o.receipt) : path.join(runDir, "run-receipt.json");
      writeReceipt(file, receipt);
      writeFileAtomic(path.join(runDir, "patch.json"), r.patch.text, 0o644);
      if (o.keepSession) {
        const kept = saveCandidate({ stateDir, result: r, projectDir, receiptFile: file, findCredentials: engine.findCredentials, conversationId: conversation.id, task: prepared.task, textMode: session.textMode, tools: session.textMode ? null : openAiTools() });
        if (!kept.kept) {
          ui.info(`this session held a credential (${kept.kinds.join(", ")}): not kept for fine-tuning`);
        } else if (server.kind === "vllm") {
          // A summary and a field (physics, testing, ...) for choosing what to fine-tune on, written by
          // the model in the background (labels.mjs); waited for briefly when CrowdCode™ closes.
          const p = labelOne(stateDir, r.payload.run_id, { baseUrl: server.baseUrl, model: server.model }).catch(() => null);
          pendingLabels.add(p);
          p.finally(() => pendingLabels.delete(p));
        }
      }
      const c = r.payload.calls;
      ui.info(`${r.outcome} (stop: ${r.stopReason}; ${c.calls} call(s), ${c.asked} asked, ${c.refused} refused)`);
      ui.info(`run receipt, self-attested (software key): ${file}`);
      stats.tasks++;
      stats.calls += c.calls;
      stats.asked += c.asked;
      stats.refused += c.refused;
      stats[r.outcome === "rolled-back" ? "rolledBack" : "kept"]++;
      lastRun = { runId: r.payload.run_id, outcome: r.outcome, receipt: file, journal: r.outcome === "rolled-back" ? null : runJournalState, files: r.payload.project.files_changed };
      conversation.title ??= prepared.task.replace(/\s+/g, " ").slice(0, 80);
      keepConversation();
      ui.info(`── ${statusLine()} ──`);
      return r;
    } finally {
      sendNow = null;
      question?.requeue?.();
      running = false;
      live?.stop();
      if (web) {
        web.input.running = false;
      }
    }
  };

  try {
    // This session among the other CrowdCode™ sessions on this computer (sessions.mjs).
    try {
      peers = await startSession({
        stateDir,
        project: projectDir,
        version: VERSION,
        onMessage: (m) => {
          // Shown as plain text: no terminal control sequence from another session reaches the screen.
          ui.info(`message from ${m.fromLabel}${m.project ? ` (${printable(path.basename(m.project))})` : ""}: ${printable(m.text)}`);
          ui.info(running ? "the model reads it at its next step (read_messages)" : "the model reads it with your next task (read_messages); a message never starts a task by itself");
          engine.record?.("session.message.received", { from: m.from, text_sha256: sha256Hex(m.text) }).catch(() => {});
        },
      });
      setCurrentSession(peers);
      if (!headless) {
        ui.info(`this session is ${peers.label}: other CrowdCode™ sessions on this computer reach it by that name (/sessions lists them)`);
      }
    } catch (err) {
      ui.info(`other sessions cannot reach this one: ${err.message}`);
    }
    if (headless) {
      noteInput(task0);
      const r = await runOne(task0, o.attach);
      return stop.code ?? (r === null ? 2 : r.outcome === "failed" || r.outcome === "rolled-back" ? 1 : 0);
    }
    if (web) {
      question = web.question;
    } else {
      rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
      question = lineReader(rl, stdout, stdin, live);
      rl.on("SIGINT", onSigint);
    }
    const color = Boolean(stdout.isTTY) && !env.NO_COLOR;
    const reads = server.modalities.size ? `reads text, ${[...server.modalities].join(", ")}` : "reads text";
    const detail = [`${server.model} at ${server.baseUrl} (${server.kind}, ${reads})  ·  engine enclawed ${engine.enclawedVersion} (${engine.flavor})`, projectDir, "Ctrl+V, Alt+V or /paste: paste a screenshot or copied files  ·  @file or drop a file: attach  ·  /exit to quit"];
    const columns = stdout.columns ?? 80;
    if (web) {
      web.hello({ version: VERSION, model: server.model, baseUrl: server.baseUrl, kind: server.kind, reads: [...server.modalities], enclawed: engine.enclawedVersion, flavor: engine.flavor, project: projectDir, quip: pickQuip(Math.random, allQuips({ env })) });
    } else {
      stdout.write(`${header({ version: VERSION, detail, color, columns })}\n\n${quipBubble(pickQuip(Math.random, allQuips({ env })), { color, columns })}\n`);
    }
    // The prompt: box art on a terminal, a plain "> " when the output is not one.
    const promptText = () => {
      if (!stdout.isTTY) {
        return "\n> ";
      }
      const art = promptArt({ project: path.basename(projectDir), model: server.model, color, columns: stdout.columns ?? 80 });
      return `\n${art.top}\n${art.input}`;
    };
    // Pasting from the clipboard: files and images become paths in the line being typed.
    let atPrompt = false;
    let prefill = "";
    const pasteInto = async () => {
      if (web) {
        web.say("in the page: paste (Ctrl+V), drop a file onto it, or use the paper-clip button");
        return;
      }
      let text;
      try {
        text = await clipboardText(await readClipboard(), mediaDir());
      } catch (err) {
        text = { note: `paste: ${err.message}` };
      }
      if (stop.code !== null) {
        return;
      }
      if (text.note) {
        stdout.write(`\n  ${text.note}\n`);
      }
      if (atPrompt) {
        if (text.note) {
          rl.prompt(true);
        }
        rl.write(text.insert ?? "");
      } else {
        prefill += text.insert ?? "";
      }
    };
    let ctrlX = false;
    // Speaking (voice.mjs): Ctrl+R or /voice starts recording from the chosen microphone and
    // stops it; the words go into the input line, to check and send.
    let transcribing = false;
    const notice = (t) => {
      if (web) {
        web.say(t);
        return;
      }
      if (running) {
        ui.info(t);
      } else {
        stdout.write(`\r\u001b[2K  ${t}\n`);
        if (atPrompt) {
          rl.prompt(true);
        }
      }
    };
    const toggleVoice = async () => {
      if (web) {
        web.say("in the page: the microphone button (or Ctrl+R there) records; your words go into the message box");
        return;
      }
      if (transcribing) {
        return;
      }
      if (!recording) {
        const tool = (await recorders({ env }))[0];
        if (!tool) {
          notice(`no recording program here: ${recorderHint({ env })}`);
          return;
        }
        const mic = loadVoice(env);
        try {
          recording = startRecording({ tool, source: mic.source, dir: mediaDir() });
          recording.mic = mic;
          recording.tool = tool;
        } catch (err) {
          notice(`could not record: ${err.message}`);
          recording = null;
          return;
        }
        notice(`● recording from ${mic.name ?? mic.source ?? "the system's microphone"}: Ctrl+R (or /voice) stops`);
        return;
      }
      const rec = recording;
      recording = null;
      transcribing = true;
      try {
        const { file, seconds } = await rec.stop();
        notice(`transcribing ${seconds.toFixed(1)} s …`);
        // The recording goes to a model: a read Enclawed decides, like any attachment.
        await decideRead(file);
        const att = loadAttachment(file);
        const r = await describe(att, TRANSCRIBE_PROMPT);
        if (!r) {
          throw new Error("no model here can hear audio: set up a media model that does (ccode setup), or use one that reads audio");
        }
        const words = cleanTranscript(r.text);
        await engine.record?.("person.voice", { source: rec.mic.source, tool: rec.tool, seconds: Math.round(seconds * 10) / 10, audio_sha256: att.sha256, transcript_sha256: sha256Hex(words), model: r.model }).catch(() => {});
        fs.rmSync(file, { force: true });
        if (!words) {
          notice("nothing was heard");
          return;
        }
        if (atPrompt || running) {
          rl.write(`${rl.line && !/\s$/.test(rl.line) ? " " : ""}${words}`);
        } else {
          prefill += words;
        }
      } catch (err) {
        notice(`voice: ${err.message}`);
      } finally {
        transcribing = false;
      }
    };
    // The screen lock (screen-lock.mjs): /lock or Ctrl+X then L, and by itself after a while
    // without a key. Enclawed's second factor (purpose "unlock") opens it.
    let lastKey = Date.now();
    let lockFactor = await factorName(engine);
    const lockHooks = {
      factorName: () => lockFactor,
      unlock: (io) => engine.secondFactor("unlock", "CrowdCode™ screen lock", io),
      onLock: () => {
        recording?.cancel();
        recording = null;
        engine.record?.("person.lock", { where: web ? "web" : "terminal" }).catch(() => {});
      },
      onUnlock: () => {
        lastKey = Date.now();
        engine.record?.("person.unlock", { where: web ? "web" : "terminal" }).catch(() => {});
      },
    };
    // Phones and other computers on this network (--lan): each signs in with Enclawed's second factor.
    if (web && o.lan) {
      if (await factorAvailable(engine)) {
        await web
          .startLan({ stateDir, project: projectDir, version: VERSION, factorName: async () => lockFactor ?? (await factorName(engine)), unlock: (io) => engine.secondFactor("unlock", "CrowdCode™ sign-in from the network", io) })
          .catch((err) => web.say(`Phones can't connect: ${err.message}`));
      } else {
        web.say("Phones can't connect yet: each one signs in with Enclawed's second factor, which isn't set up on this computer. Set it up with /factor (a passkey, a security key, or an Enclaweder), then start CrowdCode™ again with phones allowed.");
      }
    }
    const screen = web
      ? web.createLock(lockHooks)
      : stdin.isTTY
      ? createScreenLock({
          stdin,
          stdout,
          color,
          factorName: () => lockFactor,
          unlock: (io) => engine.secondFactor("unlock", "CrowdCode™ screen lock", io),
          onLock: () => {
            recording?.cancel();
            recording = null;
            engine.record?.("person.lock", {}).catch(() => {});
          },
          onUnlock: () => {
            lastKey = Date.now();
            engine.record?.("person.unlock", {}).catch(() => {});
          },
        })
      : null;
    const lockNow = async () => {
      if (!screen) {
        notice("the screen lock needs a terminal or the web interface");
        return false;
      }
      if (!(await factorAvailable(engine))) {
        notice("nothing could unlock it: enroll Enclawed's second factor first (enclawed auth enroll --passkey --label laptop, a security key, or over SSH an authenticator app: enclawed auth enroll --totp --label phone)");
        return false;
      }
      lockFactor = await factorName(engine);
      screen.lock();
      return true;
    };
    if (screen) {
      idleTimer = setInterval(async () => {
        const minutes = loadLockMinutes(env);
        if (minutes && !screen.locked && Date.now() - lastKey > minutes * 60_000 && (await factorAvailable(engine))) {
          lockFactor = await factorName(engine);
          screen.lock();
        }
      }, 20_000);
      idleTimer.unref?.();
    }
    onKey = (_s, key) => {
      lastKey = Date.now();
      if (key?.name === "v" && (key.ctrl || key.meta) && !running) {
        pasteInto();
      }
      if (key?.ctrl && key.name === "r") {
        toggleVoice();
        return;
      }
      // Send the queued messages now: Ctrl+S, or Ctrl+X then S (where the terminal keeps Ctrl+S).
      if (key?.ctrl && key.name === "s") {
        ctrlX = false;
        sendNow?.();
        return;
      }
      if (key?.ctrl && key.name === "x") {
        ctrlX = true;
        return;
      }
      if (ctrlX && key?.name === "s" && !key.ctrl && !key.meta) {
        ctrlX = false;
        if (sendNow && rl.cursor > 0 && rl.line[rl.cursor - 1]?.toLowerCase() === "s") {
          // readline already typed the s: take it back out.
          rl.line = rl.line.slice(0, rl.cursor - 1) + rl.line.slice(rl.cursor);
          rl.cursor--;
        }
        sendNow?.();
        return;
      }
      if (ctrlX && key?.name === "l" && !key.ctrl && !key.meta) {
        ctrlX = false;
        if (rl.cursor > 0 && rl.line[rl.cursor - 1]?.toLowerCase() === "l") {
          // readline already typed the l: take it back out.
          rl.line = rl.line.slice(0, rl.cursor - 1) + rl.line.slice(rl.cursor);
          rl.cursor--;
        }
        lockNow();
        return;
      }
      ctrlX = false;
    };
    if (stdin.isTTY && !web) {
      stdout.write("\u001b[?2004h"); // bracketed paste: a multi-line paste is one message
      bracketed = true;
      stdin.on("keypress", onKey);
    }
    if (task0 || o.attach.length) {
      noteInput(task0);
      await runOne(task0, o.attach);
    }
    if (resumed) {
      ui.info(resumed);
    }
    const say = web ? web.say : (t) => stdout.write(`  ${t}\n`);
    /** The session's commands; false when `line` is not one (it is then a task). */
    const slashCommand = async (line) => {
      const [cmd, ...args] = line.split(/\s+/);
      if (!/^\/[a-z]+$/.test(cmd) || fs.existsSync(cmd)) {
        return false;
      }
      switch (cmd) {
        case "/help":
          for (const [c, what] of [
            ["/help", "this list"],
            ["/undo", "put back the files the last kept task changed (never a file changed since)"],
            ["/model [N|ID]", "open models scored for this computer; switch to one (downloads it, restarts the model server, keeps the conversation)"],
            ["/model search NAME", "find any model on Hugging Face, scored the same way"],
            ["/receipt", "the last task's run receipt, checked"],
            ["/status", "model, tokens, context, and this session's numbers"],
            ["/sessions", "this session's name and the other CrowdCode™ sessions on this computer"],
            ["/send NAME TEXT", "send a message to another session (NAME as /sessions shows it)"],
            ["/guide Q", "answers a question about CrowdCode™ from its user guide"],
            ["/approvals", "your \"always\" answers for this project; /approvals forget ID|all"],
            ["/compact", "summarize the earlier conversation to free the model's context (done on its own when it fills up)"],
            ["/clear", "start a fresh conversation (the files stay as they are)"],
            ["/paste", "paste a screenshot or copied files (also Ctrl+V, Alt+V)"],
            ["/voice", "speak: starts and stops recording (also Ctrl+R); your words go into the input line"],
            ["/mic [N]", "the microphones; /mic N picks one, /mic default the system's"],
            ["/lock", "lock the screen now (also Ctrl+X then L); Enclawed's second factor unlocks it. /lock after N|off: also by itself after N minutes without a key (off by default)"],
            ["/factor", "Enclawed's second factor (security key, passkey): which of your actions need it; /factor on|off commands|always|undo|all"],
            ["/exit", "close (also Ctrl+D)"],
            ["@file", "attach a file; or drop it into the terminal"],
            ["?COMMAND", "run a shell command yourself (Enclawed decides it, its audit log records it; the model sees the output)"],
          ]) {
            say(`${c.padEnd(12)} ${what}`);
          }
          return true;
        case "/status":
          say(statusLine());
          return true;
        case "/sessions": {
          if (!peers) {
            say("this session is not registered: other sessions cannot see or reach it");
            return true;
          }
          say(`this session: ${peers.label}`);
          const others = peers.list();
          for (const x of others) {
            say(`${labelOf(x).padEnd(28)} ${x.project ?? "?"}  (running ${ageOf(x.started)})`);
          }
          if (!others.length) {
            say("no other CrowdCode™ session is running on this computer");
          }
          return true;
        }
        case "/send": {
          // /send NAME text, or /send NAME [hex] text
          const m = /^\/send\s+([a-z]+[0-9](?:\s*\[[0-9a-f]{4,64}\])?|[0-9a-f]{4,64})\s+([\s\S]+)$/i.exec(line.trim());
          if (!m) {
            say("usage: /send NAME message   (NAME as /sessions shows it, e.g. gorilla6)");
            return true;
          }
          if (!peers) {
            say("this session is not registered: it cannot send");
            return true;
          }
          try {
            const to = await peers.send(m[1], m[2]);
            say(`sent to ${labelOf(to)}`);
            await engine.record?.("session.message.sent", { to: to.id, by: "person", text_sha256: sha256Hex(m[2]) }).catch(() => {});
          } catch (err) {
            say(`not sent: ${err.message}`);
          }
          return true;
        }
        case "/lock": {
          if (args[0] === "after") {
            const now = loadLockMinutes(env);
            if (!args[1]) {
              say(`the screen locks by itself after ${now ? `${now} minute(s)` : "never"} without a key; /lock after N or /lock after off`);
            } else if (args[1] === "off" || (/^\d+$/.test(args[1]) && Number(args[1]) > (now ?? Infinity))) {
              // Locking later, or never, is less protection: Enclawed's second factor first, when there is one.
              if (await factorAvailable(engine)) {
                try {
                  await engine.secondFactor("disable-protection", `CrowdCode: screen lock after ${args[1]}`, factorIo);
                } catch (err) {
                  say(`left as it was: Enclawed's second factor was not given (${err.code ?? "refused"})`);
                  return true;
                }
              }
              saveLockMinutes(args[1] === "off" ? null : Number(args[1]), env);
              say(args[1] === "off" ? "the screen no longer locks by itself (/lock still locks it)" : `the screen locks by itself after ${args[1]} minute(s) without a key`);
            } else if (/^\d+$/.test(args[1]) && Number(args[1]) > 0) {
              saveLockMinutes(Number(args[1]), env);
              say(`the screen locks by itself after ${args[1]} minute(s) without a key`);
            } else {
              say("/lock after N (minutes), or /lock after off");
            }
            return true;
          }
          await lockNow();
          return true;
        }
        case "/factor":
          for (const l of await factorCommand(args, { engine, env, io: factorIo })) {
            say(l);
          }
          return true;
        case "/voice":
          await toggleVoice();
          return true;
        case "/mic": {
          const tools = await recorders({ env });
          const sources = await listSources({ env });
          const mine = loadVoice(env);
          if (!args.length) {
            if (!tools.length) {
              say(`no recording program here: ${recorderHint({ env })}`);
            }
            say(`microphone: ${mine.name ?? mine.source ?? "the system's default"}${tools.length ? `  (recording with ${tools[0]})` : ""}`);
            sources.forEach((src, i) => say(`  ${String(i + 1).padStart(2)}  ${src.name}${src.default ? "  (system default)" : ""}${src.id === mine.source ? "  ← in use" : ""}`));
            if (!sources.length && tools.length) {
              say("  (this system does not list its microphones; the default one is used)");
            }
            say("/mic N picks one · /mic default uses the system's · Ctrl+R or /voice records");
            return true;
          }
          const want = args.join(" ");
          if (want === "default") {
            saveVoice({ source: null, name: null }, env);
            say("microphone: the system's default");
            return true;
          }
          const pick = /^\d+$/.test(want) ? sources[Number(want) - 1] : (sources.find((x) => x.id === want || x.name === want) ?? { id: want, name: want });
          if (!pick) {
            say(`no microphone ${want}; /mic lists them`);
            return true;
          }
          saveVoice({ source: pick.id, name: pick.name }, env);
          await engine.record?.("person.mic", { source: pick.id }).catch(() => {});
          say(`microphone: ${pick.name} (kept for next time)`);
          return true;
        }
        case "/guide": {
          const q = args.join(" ").trim();
          if (!q) {
            say(`The CrowdCode™ user guide: ${GUIDE_DIR}`);
            say("Ask it anything: /guide how do I run the model on another computer?");
            return true;
          }
          const g = guideMessages(q);
          if (!g) {
            say("The user guide has nothing on that. Try /help or ccode --help.");
            return true;
          }
          try {
            const r = await chat({ baseUrl: server.baseUrl, model: server.model, messages: g.messages, onToken: ui.streamFilter(), temperature: 0.1, streamUsage: server.kind === "vllm" });
            ui.endStream(r.content);
          } catch (err) {
            ui.endStream("");
            say(`the model did not answer (${err.message}); the matching guide sections:`);
            say(excerpts(g.found).replace(/\n/g, "\n  "));
          }
          ui.info(`from the guide: ${[...new Set(g.found.map((f) => `${f.page} › ${f.heading}`))].join("; ")}`);
          return true;
        }
        case "/approvals": {
          const { approvalsText } = await import("./approval-rules.mjs");
          if (args[0] === "forget") {
            try {
              await requireFactor(engine, "always", `/approvals ${args.join(" ")}`, { env, io: factorIo });
            } catch (err) {
              say(`not changed: ${err.message}`);
              return true;
            }
          }
          say(approvalsText(stateDir, args, { project: projectDir }));
          if (args[0] === "forget") {
            await engine.record?.("approval.forget", { which: args.slice(1) }).catch(() => {});
          }
          return true;
        }
        case "/compact": {
          if (session.messages.length < 3) {
            say("nothing to compact yet");
            return true;
          }
          const { fitContext } = await import("./context.mjs");
          const r = await fitContext(session.messages, { maxModelLen: contextOf(server), session, baseUrl: server.baseUrl, model: server.model, force: true });
          keepConversation();
          say(r?.summarized ? `summarized ${r.summarized} earlier message(s); the recent ones are kept as they were` : r?.dropped ? `removed ${r.dropped} earlier message(s) (the model could not summarize them)` : "nothing to compact");
          return true;
        }
        case "/clear":
          session.messages.length = 0;
          session.textMode = false;
          session.usage = null;
          conversation = { id: randomUUID(), created: null, title: null };
          say("fresh conversation. The model remembers nothing; your files are as they were.");
          return true;
        case "/receipt": {
          if (!lastRun) {
            say("no task has run in this session yet");
            return true;
          }
          const v = verifyReceipt(JSON.parse(fs.readFileSync(lastRun.receipt, "utf8")));
          say(`${lastRun.receipt}`);
          say(v.ok ? `ok: signature and step chain check out (${v.selfAttested ? "self-attested: re-run its verify command to check the run itself" : "attested"}); ${lastRun.outcome}` : `NOT ok: ${v.problems.join("; ")}`);
          return true;
        }
        case "/undo": {
          if (!lastRun?.journal || !lastRun.journal.targets?.length) {
            say(lastRun ? "nothing to undo: the last task changed no files, was rolled back, or was undone already" : "nothing to undo yet");
            return true;
          }
          try {
            await requireFactor(engine, "undo", `/undo of run ${lastRun.runId}`, { env, io: factorIo });
          } catch (err) {
            say(`not undone: ${err.message}`);
            return true;
          }
          const rec = await recoverRun({ stateDir, journal: lastRun.journal });
          say(`undo: ${recoveryNote(rec)}`);
          lastRun.journal = null;
          // For fine-tuning: this result was not what the person wanted (a correction, if the next task gets it right).
          markUndone(stateDir, lastRun.runId);
          session.messages.push({ role: "user", content: "[CrowdCode™] The person ran /undo: the files the previous task changed are back as they were before it." });
          keepConversation();
          return true;
        }
        case "/model": {
          const mc = await import("./models-command.mjs");
          const { ENGINE_NAMES, scoreModel } = await import("./catalog.mjs");
          const coderDef = managed.find((x) => x.role === "coder");
          if (!args[0] || args[0] === "list") {
            say(`now: ${server.model} (${coderDef ? ENGINE_NAMES[coderDef.engine] : server.kind}, ${server.baseUrl})`);
            for (const m of server.info.filter((x) => x.parent)) {
              say(`  ${m.id === server.model ? "●" : " "} ${m.id}  (fine-tuning round on ${m.parent})`);
            }
            const current = new Set(managed.filter((x) => x.kind === "local").map((x) => path.basename(x.model)));
            const { list } = await mc.rankedModels({ env, current });
            modelList = list.filter((x) => x.m.role !== "media" && (x.have || x.inUse || (x.s.score ?? 0) >= 40)).slice(0, 16);
            say(mc.HEADER(true));
            modelList.forEach((x, i) => say(mc.row(x.m, x.s, { inUse: x.inUse, have: x.have, n: i + 1 })));
            say("switch: /model N, or /model ORG/NAME for any Hugging Face model · find one: /model search NAME");
            return true;
          }
          if (args[0] === "search" && args[1]) {
            try {
              const { hfModel, hfSearch } = await import("./hf.mjs");
              const { detectHardware } = await import("./hardware.mjs");
              const full = await detectHardware();
              const hw = mc.forRole(full, env, "coder");
              const engines = await mc.detectEngines(env);
              const found = await hfSearch(args.slice(1).join(" "), { env, limit: 15 });
              const cacheDir = path.join(stateDir, "models-cache");
              const detailed = await Promise.all(found.map((f) => hfModel(f.id, { env, cacheDir }).catch(() => f)));
              modelList = detailed.map((m) => ({ m: /gguf/i.test(m.id) ? { ...m, source: "gguf", quantized: null } : m })).map((x) => ({ ...x, s: scoreModel(x.m, hw, { engines, trainHw: full }) }));
              say(mc.HEADER(true));
              modelList.forEach((x, i) => say(`${mc.row(x.m, x.s, { n: i + 1 })}  ${x.m.id}`));
              say("switch: /model N");
            } catch (err) {
              say(`search failed: ${err.message}${/EgressDenied|not allow/i.test(err.message) ? " (allow Hugging Face once with: ccode models search NAME, outside the session)" : ""}`);
            }
            return true;
          }
          const wanted = args.join(" ");
          if (server.info.some((m) => m.id === wanted)) {
            try {
              Object.assign(server, await describeServer(await detectServer({ baseUrl: server.baseUrl, model: wanted })));
              say(`now on ${server.model}${server.modalities.size ? ` (reads text, ${[...server.modalities].join(", ")})` : ""}`);
            } catch (err) {
              say(`not switched: ${err.message}`);
            }
            return true;
          }
          if (!servers || !coderDef || coderDef.kind !== "local") {
            say(o.baseUrl ? "this session uses --base-url: switching to another model needs CrowdCode™ to run the model server (start without --base-url)" : "switching to another model needs CrowdCode™ to run the model server on this computer: set one up with ccode setup");
            return true;
          }
          const yes = async (q) => /^y(es)?$/i.test((await question(`  ${q}`)).trim());
          let netGate = null;
          try {
            const r = await mc.getAndUse(wanted, { env, stdout: out, ask: yes, list: modelList, apply: true, onGate: (u) => (netGate = u) });
            if (!r) {
              say("not switched");
              return true;
            }
            // Hugging Face may have just been allowed: this session's network gate follows the policy file.
            const fresh = await loadPolicy({ flavor: layered.flavor ?? "open", configDir });
            if (realProcess) {
              ungate?.();
              ungate = await gateNetwork(fresh.policy);
            }
            const def = loadServers(env).find((x) => x.name === coderDef.name);
            say(`switching to ${r.m.id} on ${ENGINE_NAMES[r.engine]} (${r.s.how}, ${Math.round((r.s.ctx ?? 0) / 1024)}k context): the model server restarts, your conversation stays`);
            await servers.swap(coderDef.name, def);
            serverProgress(out)?.done?.();
            Object.assign(server, await describeServer(await detectServer({ baseUrl: def.baseUrl ?? coderDef.baseUrl, model: modelToAsk(def) })));
            if (coderDef.ctx) {
              server.maxModelLen ??= coderDef.ctx;
            }
            session.textMode = false;
            if (session.messages.length) {
              session.messages[0] = { role: "system", content: systemPrompt({ engine, testCmd, textMode: false }) };
            }
            keepConversation();
            say(`now on ${server.model}. It stays the default (ccode models use NAME changes it).`);
          } catch (err) {
            serverProgress(out)?.done?.();
            say(`not switched: ${err.message.split("\n")[0]}`);
          } finally {
            netGate?.();
          }
          return true;
        }
        default:
          say(`unknown command ${cmd}; /help lists them`);
          return true;
      }
    };
    // "?command": the person's own shell command, through Enclawed (person-shell.mjs).
    const runPersonShell = async (cmd) => {
      running = true;
      live?.start();
      if (web) {
        web.input.running = true;
      }
      interrupts = 0;
      const abort = new AbortController();
      ui.onInterrupt?.(() => abort.abort(new Error("interrupted")));
      try {
        const r = await personShell(cmd, { engine, ui, testCmd, timeoutMs: o.commandTimeoutMs ?? DEFAULTS.commandTimeoutMs, signal: abort.signal, confirm: () => requireFactor(engine, "commands", `?${cmd}`, { env, io: factorIo }) });
        if (session.messages.length === 0) {
          session.messages.push({ role: "system", content: systemPrompt({ engine, testCmd, textMode: session.textMode ?? false }) });
        }
        session.messages.push({ role: "user", content: personShellNote(cmd, r) });
        keepConversation();
      } catch (err) {
        ui.info(`not run: ${err.message}`);
      } finally {
        running = false;
        live?.stop();
        if (web) {
          web.input.running = false;
        }
      }
    };
    if (web) {
      // What the page can ask of this session (web-session.mjs): the same paths as the terminal's keys.
      const { saveUpload, saveVoice } = await import("./web-session.mjs");
      web.attach({
        state: async () => ({ version: VERSION, project: projectDir, model: server.model, enclawed: engine.enclawedVersion, status: statusLine(), lockAfter: loadLockMinutes(env), canLock: await factorAvailable(engine) }),
        activity: () => {
          lastKey = Date.now();
        },
        interrupt: () => {
          if (running) {
            ui.interrupt();
          }
        },
        sendNow: () => sendNow?.(),
        lockNow,
        upload: async (name, buffer) => {
          const f = saveUpload(mediaDir(), name, buffer);
          return { path: f, insert: quoted(f) };
        },
        voice: async (buffer) => {
          // The page's recording (WAV) goes to a model: a read Enclawed decides, like any attachment.
          const file = saveVoice(mediaDir(), buffer);
          try {
            await decideRead(file);
            const att = loadAttachment(file);
            const r = await describe(att, TRANSCRIBE_PROMPT);
            if (!r) {
              throw Object.assign(new Error("no model here can hear audio: set up a media model that does (ccode setup), or use one that reads audio"), { status: 409 });
            }
            const words = cleanTranscript(r.text);
            await engine.record?.("person.voice", { source: "web", tool: "browser", seconds: Math.round(((buffer.length - 44) / 32000) * 10) / 10, audio_sha256: att.sha256, transcript_sha256: sha256Hex(words), model: r.model }).catch(() => {});
            return { text: words };
          } finally {
            fs.rmSync(file, { force: true });
          }
        },
      });
    }
    while (stop.code === null) {
      atPrompt = true;
      const pending = web ? web.input.next() : question(promptText());
      if (prefill && rl) {
        rl.write(prefill);
        prefill = "";
      }
      const raw = await pending;
      atPrompt = false;
      if (raw === null) {
        break;
      }
      const line = raw.trim();
      noteInput(line);
      if (line === "/exit" || line === "/quit") {
        break;
      }
      if (line === "/paste") {
        await pasteInto();
        continue;
      }
      if (await slashCommand(line)) {
        continue;
      }
      const personCmd = personCommandOf(line);
      if (personCmd !== null) {
        if (!personCmd) {
          say("?COMMAND runs a shell command yourself; Enclawed decides it and its audit log records it");
          continue;
        }
        await runPersonShell(personCmd);
        continue;
      }
      if (line) {
        await runOne(line);
      }
    }
    return stop.code ?? 0;
  } finally {
    if (bracketed) {
      stdout.write("\u001b[?2004l");
    }
    if (onKey) {
      stdin.off("keypress", onKey);
    }
    rl?.close();
    recording?.cancel();
    clearInterval(idleTimer);
    await peers?.close().catch(() => {});
    setCurrentSession(null);
    await web?.close().catch(() => {});
    if (mediaDirPath) {
      fs.rmSync(mediaDirPath, { recursive: true, force: true });
    }
    if (pendingLabels.size) {
      await Promise.race([Promise.allSettled([...pendingLabels]), new Promise((res) => setTimeout(res, 8000).unref?.())]);
    }
    killChildren();
    if (listen) {
      for (const [sig, fn] of Object.entries(signals)) {
        process.off(sig, fn);
      }
      process.off("uncaughtException", onFatal);
      process.off("unhandledRejection", onFatal);
      process.stdout.off("error", onOutError);
      process.stderr.off("error", onOutError);
    }
    // The model servers CrowdCode™ started stop with it, unless another session still uses them.
    if (servers && !o.keepServers) {
      const stopped = await servers.stop().catch(() => []);
      if (stopped.length) {
        out.write(`  stopped ${stopped.join(", ")}\n`);
      }
    }
    ungate?.();
    // An unfinished run keeps its session directory and journal: the next start rolls it back.
    const closing = engine.close({ keepSessionDir: journal.active });
    const timeout = new Promise((res) => {
      const t = setTimeout(res, 10_000);
      t.unref?.();
    });
    await Promise.race([closing, timeout]);
    clearTimeout(forceTimer);
  }
}

/**
 * A status line while a model server starts: one updating line on a terminal,
 * a line at the start and none after elsewhere. done() clears it.
 */
function serverProgress(out) {
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  const said = new Set();
  const fn = (s, secs) => {
    if (s.role !== "coder") {
      return; // the media model loads in the background, quietly: the prompt is already open
    }
    const what = `${path.basename(s.model ?? s.baseUrl)}${s.kind === "ssh" ? ` on ${s.ssh}` : ""}`;
    if (s.retry) {
      // Said on every output: the download dropped and resumes by itself.
      out.write(`${fn.active && out.isTTY ? "\r\u001b[2K" : ""}  Ollama's download of ${what} dropped (${s.reason}); resuming (try ${s.retry + 1})\n`);
      fn.active = false;
      return;
    }
    if (out.isTTY) {
      const doing = s.pulling != null ? `Ollama is downloading ${what}: ${Math.round(s.pulling * 100)}%` : `warming up ${what} …`;
      out.write(`\r\u001b[2K  ${frames[secs % frames.length]} ${doing} ${secs} s`);
      fn.active = true;
    } else if (!said.has(s.name)) {
      said.add(s.name);
      out.write(`  starting ${s.name}: ${what}\n`);
    }
  };
  fn.done = () => {
    if (fn.active && out.isTTY) {
      out.write("\r\u001b[2K");
      fn.active = false;
    }
  };
  serverProgress.cache ??= new WeakMap();
  if (!serverProgress.cache.has(out)) {
    serverProgress.cache.set(out, fn);
  }
  return serverProgress.cache.get(out);
}

/** What a recovery did, in one line. */
function recoveryNote(r) {
  const parts = [`rolled back ${r.restored} file(s)`];
  if (r.skipped.length) {
    parts.push(`left ${r.skipped.length} changed since then as they are: ${r.skipped.join(", ")}`);
  }
  if (r.problems.length) {
    parts.push(`problems: ${r.problems.join("; ")}`);
  }
  parts.push(r.complete ? "the project is as it was before that run" : "the project still differs from before that run");
  return parts.join("; ");
}

/**
 * Start clean: sessions whose CrowdCode™ is gone are removed, and a run one
 * of them left unfinished (killed, power lost) is rolled back first, as an
 * interrupted run is. Its journal is kept with the run's records.
 */
async function startClean(stateDir, out) {
  for (const s of staleSessions(stateDir)) {
    if (s.journal?.run_id && Array.isArray(s.journal.targets)) {
      const j = s.journal;
      let note;
      try {
        note = recoveryNote(await recoverRun({ stateDir, journal: j }));
      } catch (err) {
        note = `could not roll it back: ${err.message}`;
      }
      const runDir = ensurePrivateDir(path.join(stateDir, "runs", String(j.run_id).replace(/[^0-9a-f-]/gi, "")));
      writeFileAtomic(path.join(runDir, "unfinished-run.json"), `${JSON.stringify({ ...j, recovered_at: new Date().toISOString(), recovery: note }, null, 2)}\n`);
      out.write(`crowdcode: a run that did not finish (started ${j.started} in ${j.project_dir}): ${note}\n`);
    }
    removeSession(s.dir);
  }
  removeStaleTemps(path.join(stateDir, "training"));
  removeStaleTemps(path.join(stateDir, "runs"));
  removeStaleTemps(path.join(stateDir, "conversations"));
  pruneConversations(stateDir);
}

const quoted = (p) => (/[\s"'@]/.test(p) ? `@"${p}"` : `@${p}`);

/**
 * What a clipboard read puts in the line: copied files as `@path`, an image
 * saved in the session directory (0600) as `@path`, text as itself.
 * Returns { insert, note }.
 */
function clipboardText(clip, sessionDir) {
  if (clip.files?.length) {
    return { insert: `${clip.files.map(quoted).join(" ")} ` };
  }
  if (clip.image) {
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp" }[clip.image.mime] ?? "png";
    // In the session directory: removed when the session closes.
    const dir = ensurePrivateDir(path.join(sessionDir, "pasted"));
    const file = path.join(dir, `${createHash("sha256").update(clip.image.bytes).digest("hex").slice(0, 16)}.${ext}`);
    fs.writeFileSync(file, clip.image.bytes, { mode: 0o600 });
    return { insert: `${quoted(file)} `, note: `pasted image (${(clip.image.bytes.length / 1024).toFixed(0)} KB)` };
  }
  if (clip.text) {
    return { insert: clip.text.replace(/\r?\n/g, " ") };
  }
  return { insert: "", note: "the clipboard holds no file, image or text" };
}

async function adaptersCommand(rest, o, { env, stdout, stderr }) {
  if (rest.length === 0 || rest[0] === "list") {
    // The kept rounds (no server needed): each with what it learned, by field.
    const { listRounds } = await import("./finetune.mjs");
    const rounds = listRounds(stateDirReal(env));
    if (!rounds.length) {
      stdout.write("no fine-tuning rounds yet: choose sessions with `ccode training`, then `ccode train`\n");
      return 0;
    }
    for (const r of rounds) {
      const m = r.manifest ?? {};
      const fields = (m.labels?.domains ?? []).slice(0, 4).map((d) => `${d.name} ${Math.round(d.share * 100)}%`).join(", ");
      stdout.write(`${r.name}  rank ${r.config?.r ?? "?"}  on ${path.basename(m.base ?? r.config?.base_model_name_or_path ?? "?")}  ${m.created?.slice(0, 10) ?? ""}  ${m.lessons_all?.length ?? "?"} lesson(s)${fields ? `  ${fields}` : ""}${m.imported_from ? `  (from ${m.imported_from.file})` : ""}\n`);
    }
    stdout.write("the newest is used; ccode adapters meter: how full it is\n");
    return 0;
  }
  const s = await detectServer({ baseUrl: o.baseUrl ?? null });
  if (s.kind !== "vllm") {
    stderr.write(`crowdcode: adapters need vLLM (this server is ${s.kind}); start it with scripts/vllm-serve.sh\n`);
    return 1;
  }
  const adapters = s.info.filter((m) => m.parent);
  if (rest[0] === "served") {
    stdout.write(adapters.length ? `${adapters.map((m) => `${m.id}  on ${m.parent}  ${m.root ?? ""}`).join("\n")}\n` : `no adapters served; ${s.base.id} runs as is\n`);
    return 0;
  }
  if (rest[0] === "load" && rest[1]) {
    const dir = fs.realpathSync(path.resolve(rest[1]));
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(dir, "adapter_config.json"), "utf8"));
    } catch {
      stderr.write(`crowdcode: ${dir} has no adapter_config.json (not a LoRA adapter)\n`);
      return 1;
    }
    // An adapter runs only on the base it was trained against: the pinned one.
    const tail = (x) => String(x ?? "").replace(/\/+$/, "").split("/").pop().toLowerCase();
    if (tail(cfg.base_model_name_or_path) !== tail(s.base.root ?? s.base.id)) {
      stderr.write(`crowdcode: ${dir} was trained on ${cfg.base_model_name_or_path}, but the served base is ${s.base.root ?? s.base.id}; refusing to load it\n`);
      return 1;
    }
    // The adapter is copied into CrowdCode™'s state (its bytes pinned, its digest stable), where
    // scripts/vllm-serve.sh loads every round again on each restart.
    const kept = ensurePrivateDir(path.join(stateDirReal(env), "adapters"));
    const rounds = [...adapters.map((m) => m.id), ...fs.readdirSync(kept)].map((n) => Number(ADAPTER_NAME.exec(n)?.[1] ?? 0));
    const name = `crowdcode-lora-r${String(Math.max(0, ...rounds) + 1).padStart(4, "0")}`;
    const target = path.join(kept, name);
    fs.mkdirSync(target, { mode: 0o700 });
    for (const f of fs.readdirSync(dir)) {
      if (fs.statSync(path.join(dir, f)).isFile()) {
        fs.copyFileSync(path.join(dir, f), path.join(target, f));
      }
    }
    const r = await fetch(`${s.baseUrl.replace(/\/v1$/, "")}/v1/load_lora_adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lora_name: name, lora_path: target }) });
    if (!r.ok) {
      const why = r.status === 404 ? "vLLM was started without VLLM_ALLOW_RUNTIME_LORA_UPDATING=True (use scripts/vllm-serve.sh)" : await r.text();
      fs.rmSync(target, { recursive: true, force: true });
      stderr.write(`crowdcode: vLLM did not load the adapter: ${why}\n`);
      return 1;
    }
    const info = await listModelInfo(s.baseUrl);
    stdout.write(`loaded ${name} (kept as ${target}, sha256 ${await adapterDigest(target)}); new runs use it${info?.some((m) => m.id === name) ? "" : " (not listed yet)"}\n`);
    return 0;
  }
  stderr.write("usage: crowdcode adapters [list] | crowdcode adapters load DIR\n");
  return 2;
}

