// crowdcode: a free coding agent on local models, with every tool call
// decided by the Enclawed engine before it runs.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { cloudFolder } from "./project-state.mjs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULTS, contextOf, runTask, saysWrong, systemPrompt } from "./agent.mjs";
import { openAiTools } from "./tools.mjs";
import { findAttachmentPaths, loadAttachment, mediaPart, userContent } from "./attachments.mjs";
import { readClipboard } from "./clipboard.mjs";
import { aboutCrowdCode, GUIDE_DIR, excerpts, guideMessages, loadGuide, retrieve } from "./guide.mjs";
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
import { markContradicted, markUndone, saveCandidate } from "./training.mjs";
import { learnSetting, liveLearner } from "./live-learn.mjs";
import { loadScore, noteTask, resolvePending, saveScore } from "./learn-score.mjs";
import { createUi } from "./ui.mjs";
import { allQuips, header, pickQuip, promptArt, quipBubble } from "./brand.mjs";
import { adapterDigest, cachedBaseDigest, computeBaseDigest, fineTunability } from "./weights.mjs";
import { systemName } from "./platform.mjs";
import { livePrompt, throughLive } from "./live-prompt.mjs";
import { personCommandOf, personShell, personShellNote } from "./person-shell.mjs";
import { factorAvailable, factorCommand, factorName, launchGate, loadFactorScopes, loadFactorStore, loadLockMinutes, requireFactor, saveLockMinutes } from "./second-factor.mjs";
import { createScreenLock } from "./screen-lock.mjs";
import { TRANSCRIBE_PROMPT, cleanTranscript, listSources, loadVoice, recorderHint, recorders, saveVoice, startRecording } from "./voice.mjs";
import { sha256Hex } from "./jcs.mjs";
import { loadSearchConfig } from "./web.mjs";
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
  // "Require the Enclaweder", chosen in setup: ENCLAWEDER_ROOT=required before Enclawed loads.
  try {
    const { applyRequired } = await import("./enclaweder.mjs");
    applyRequired(env, configDirOf(env));
    if (env !== process.env && env.ENCLAWEDER_ROOT && !process.env.ENCLAWEDER_ROOT) {
      process.env.ENCLAWEDER_ROOT = env.ENCLAWEDER_ROOT;
    }
  } catch {
    // no choice saved
  }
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
  if (sub === "report") {
    const { reportCommand } = await import("./bug-report.mjs");
    return reportCommand(rest, o, { env, stdin, stdout, stderr });
  }
  if (sub === "learn") {
    const { learnText, loadScore } = await import("./learn-score.mjs");
    stdout.write(`${learnText(loadScore(stateDirReal(env)))}\n`);
    return 0;
  }
  if (sub === "bugs") {
    const { bugsCommand } = await import("./bug-report.mjs");
    return bugsCommand(rest, { env, stdout });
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
    const { doctorCommand, doctorJson } = await import("./doctor.mjs");
    return o.json ? doctorJson({ env, stdout }) : doctorCommand({ env, stdout });
  }
  if (sub === "app-info") {
    // What a dialog of the desktop app's page shows, as JSON (app-info.mjs).
    const { appInfo } = await import("./app-info.mjs");
    try {
      stdout.write(`${JSON.stringify(await appInfo(rest[0], { env, project: o.project ? path.resolve(o.project) : null }))}\n`);
      return 0;
    } catch (err) {
      stdout.write(`${JSON.stringify({ error: err.message })}\n`);
      return 1;
    }
  }
  if (sub === "app-fix" && o.events) {
    // One fix from the desktop app's page (an action id, checked), as JSON events (setup-events.mjs).
    const { runSetupEvents } = await import("./setup-events.mjs");
    // Arguments: install-runtime ENGINE, or the action's arguments as one JSON object (checked by checkFix).
    const action = rest[0];
    let args = {};
    if (action === "install-runtime") {
      args = { engine: rest[1] };
    } else if (rest[1]) {
      try {
        args = JSON.parse(rest[1]);
      } catch {
        stderr.write("crowdcode: app-fix takes its arguments as one JSON object\n");
        return 2;
      }
    }
    return runSetupEvents({ env, stdin, stdout, fix: { action, args } });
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
    if (o.status) {
      const { setupStatus } = await import("./setup-events.mjs");
      stdout.write(`${JSON.stringify(await setupStatus({ env }))}\n`);
      return 0;
    }
    if (o.events) {
      // The setup for the desktop app's page: JSON events out, answers in (setup-events.mjs).
      const { runSetupEvents } = await import("./setup-events.mjs");
      return runSetupEvents({ env, stdin, stdout });
    }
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
    const { asker } = await import("./models-command.mjs");
    return trainCommand(o, { env, stdout, stderr, ask: asker(stdin, stdout, o.yes) });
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
        const { asker } = await import("./models-command.mjs");
        const r = await applyPatch(rest[1], { env, ask: asker(stdin, stdout, o.yes) });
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
    const { containment } = await import("./enclawed.mjs").then((m) => m.loadFramework());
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
      if (web.exitAsked) {
        await web.close();
        return 0;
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
  // Bug reports (bug-report.mjs): GitHub through gh only where Enclawed's policy lets CrowdCode™ reach it.
  const githubAllowed = () => hostAllowed(layered.policy, "api.github.com") && hostAllowed(layered.policy, "github.com");
  const uiOut = live ? throughLive(out, live) : out;
  const reportIo = () =>
    web
      ? { ask: (p) => web.question(p), say: (t) => web.say(t), toast: (t) => web.hub.emit("toast", { text: t }) }
      : { ask: (p) => question(p, { fresh: true }), say: (t) => uiOut.write(`${String(t).replace(/^/gm, "  ")}\n`), out: uiOut, input: stdin.isTTY ? stdin : null, tty: Boolean(stdout.isTTY) };
  const fileBug = async (opts) => {
    const { fileReport } = await import("./bug-report.mjs");
    return fileReport({ stateDir, env, allowGh: githubAllowed(), ...opts }, reportIo());
  };
  const report = async (req) => {
    // The person reported Enclawed's question: in Enclawed's audit log as well as the saved report.
    await engine.record?.("person.report", { call_id: req.callId ?? null, tool: req.tool ?? null, codes: [...(req.codes ?? [])] }).catch(() => {});
    // A GitHub issue of kind enclawed-question, shown in full and confirmed first (bug-report.mjs).
    const r = await fileBug({ kind: "enclawed-question", req });
    return r.line ?? "cancelled: nothing was sent";
  }; // asked only once the engine runs
  const ui = web
    ? web.ui({ report })
    : createUi({
        out: uiOut,
        ask: headless ? null : (p, opts) => question(p, opts),
        report,
      });
  // Enclawed's second factor, where the person asked for it (/factor): a code typed after its question.
  const factorIo = web ? web.factorIo(ui) : { readCode: async (p) => String((await import("./secret-input.mjs").then((m) => m.readCodeFor(`  ${p.trim()} `, { input: stdin, output: uiOut, plain: (q) => question?.(q, { fresh: true }) }))) ?? ""), say: (l) => ui.info(l) };
  const engine = await openEngine({ projectDir, stateDir, runId: randomUUID(), flavor: layered.flavor, policy: layered.policy, approve: ui.approve, notify: (t) => ui.info(t), beforeRemember: headless ? null : (what) => requireFactor(engine, "always", `always: ${what}`, { env, io: factorIo }), factorChoice: loadFactorStore(env), webSearch: loadSearchConfig(configDir) });
  // At launch, before any model server starts: Enclawed's session-start check (its Enclaweder's
  // code when one is connected, else a security key or passkey; an unlock ticket with no person).
  // Skipped only when nothing is enrolled and no Enclaweder is connected (second-factor.mjs).
  {
    // A PIN or password is typed without showing it (dots); a one-time code stays readable.
    const askOnce = async (p) => (await import("./secret-input.mjs")).readCodeFor(`  ${p.trim()} `, { input: stdin, output: stdout });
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
  // Until the session's own close handling is in place (below), an interrupt while a model server
  // starts (Ctrl+C during "warming up", a closed terminal) stops the servers this session started:
  // they run in their own process group, and would otherwise keep the model in memory.
  const earlySignals = {};
  if (realProcess) {
    for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
      earlySignals[sig] = () => {
        servers?.killNow();
        process.exit(code);
      };
      process.on(sig, earlySignals[sig]);
    }
  }
  // In the browser, a model that does not start is not the end: setup, or try again, from the page.
  for (;;) {
    try {
      if (managed.length) {
        // A prerequisite the system lacks (llama.cpp's libgomp): asked in a terminal, installed with the person's yes.
        const askYes = process.stdin.isTTY && o.print === undefined ? async (q) => {
          const readline = await import("node:readline/promises");
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try {
            return /^y(es)?$/i.test((await rl.question(`  ${q} [y/N] `)).trim());
          } finally {
            rl.close();
          }
        } : null;
        servers = startServers({ servers: managed, stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out), ask: askYes });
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
      // Kept for `ccode report --last-server-error`, and offered as a bug report (bug-report.mjs).
      const bugs = await import("./bug-report.mjs");
      let failure = null;
      try {
        bugs.saveLastServerError(stateDir, { message: String(err?.message ?? err), server: bugs.serverOfError(err?.message, managed) });
        failure = bugs.loadLastServerError(stateDir);
      } catch {
        failure = null;
      }
      const reportFailure = () => fileBug({ kind: "server", error: failure?.message.split("\n")[0] ?? String(err?.message ?? err), logFile: failure?.log && fs.existsSync(failure.log) ? failure.log : null, server: failure?.server ?? null });
      let pick = null;
      // In the desktop app, a model that is not there (deleted, never downloaded) or a runtime
      // that is missing opens the model setup in the page at once.
      const missing = /is not a GGUF file|is not a model directory|is not installed|program .* is missing|does not allow the host/.test(String(err?.message ?? err));
      if (web && !o.baseUrl && missing && env.CROWDCODE_GUI === "1") {
        web.say(`The model is not ready: ${String(err?.message ?? err).split("\n")[0]}. Set it up here:`);
        await web.procs.wait(web.procs.run(["setup", "--events"]));
        pick = "Run setup";
      } else if (web && !o.baseUrl) {
        web.say(`The model did not start: ${String(err?.message ?? err).split("\n")[0]}`, err?.fix ? [err.fix] : null);
        pick = await web.hub.ask("choice", { prompt: "What now?", options: ["Run setup", "Try again", "Report this as a bug", "Close the session"] });
        if (pick === "Report this as a bug") {
          await reportFailure().catch((e) => web.say(`the report could not be made: ${e.message}`));
          pick = await web.hub.ask("choice", { prompt: "What now?", options: ["Run setup", "Try again", "Close the session"] });
        }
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
      if (!web && !headless && stdin.isTTY && stdout.isTTY && failure) {
        // A person at a terminal: the error, then one key to report it.
        stderr.write(`crowdcode: ${err?.message ?? err}\n`);
        const a = await new Promise((res) => {
          const t = readline.createInterface({ input: stdin, output: stdout, terminal: true });
          t.question("\n  press b then Enter to report this as a bug (Enter to close): ", (x) => {
            t.close();
            res(x);
          });
          t.on("close", () => res(null));
        });
        if (/^b$/i.test(String(a ?? "").trim())) {
          const { reportCommand } = await import("./bug-report.mjs");
          await reportCommand([], { lastServerError: true }, { env, stdin, stdout, stderr });
        }
        return 1;
      }
      if (failure && err instanceof Error) {
        err.message += "\nreport it: ccode report --last-server-error";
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
    // A task that did not finish cleanly but wrote files: the person decides whether they stay (no one to ask with -p).
    keepAsk: headless ? null : async (q) => /^y(es)?$/i.test(String((await (web ? web.question(`${q} [y/N] `) : question(`  ${q} [y/N] `, { fresh: true }))) ?? "").trim()),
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
  // Live learning (live-learn.mjs): off unless this session opts in (--learn, /learn on, "learn": true).
  const liveCoder = managed.find((x) => x.role === "coder");
  const learner = liveLearner({
    stateDir,
    env,
    sessionId: `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    train: async (lo, io) => (await import("./finetune.mjs")).trainCommand(lo, io),
    record: (t, p) => engine.record?.(t, p) ?? Promise.resolve(),
    notice: (t) => ui.info(t),
    gpuFreeMiB: async () => {
      const { nvidiaSmi } = await import("./hardware.mjs");
      const r = spawnSync(nvidiaSmi(), ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 10_000 });
      const v = (r.stdout ?? "").split("\n").map(Number).filter((x) => x > 0);
      return v.length ? Math.max(...v) : null;
    },
    gpuLimitSetting: o.gpuLimitGb ? Number(o.gpuLimitGb) : null,
    keepSession: o.keepSession,
  });
  /** A live round kept: put it in use the runtime's way (vLLM at the next request; the others restarted or rebuilt with it). */
  const useRound = async (name) => {
    const def = loadServers(env).find((x) => x.name === liveCoder?.name);
    if (!def) {
      throw new Error("the model server is not in the configuration any more");
    }
    if ((def.engine ?? "vllm") === "vllm") {
      // Registered again from where the round is kept (the check loaded it from its work folder).
      const root = server.baseUrl.replace(/\/v1$/, "");
      const dir = path.join(stateDir, "adapters", name);
      await fetch(`${root}/v1/unload_lora_adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lora_name: name }) }).catch(() => {});
      const r = await fetch(`${root}/v1/load_lora_adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lora_name: name, lora_path: dir }) });
      if (!r.ok) {
        throw new Error(`vLLM did not load ${name}: ${(await r.text()).slice(0, 200)}`);
      }
      Object.assign(server, await describeServer(await detectServer({ baseUrl: server.baseUrl, model: name })));
    } else {
      if (def.engine !== "ollama") {
        // llama.cpp (--lora) and MLX (--adapter-path) take a round when they start.
        await servers.swap(def.name, def);
        serverProgress(out)?.done?.();
      }
      Object.assign(server, await describeServer(await detectServer({ baseUrl: def.baseUrl, model: modelToAsk(def) })));
      if (def.ctx) {
        server.maxModelLen ??= def.ctx;
      }
    }
    ui.info(`learning from this session: now using ${name}`);
  };
  const learnable = () => (o.baseUrl || !liveCoder || liveCoder.kind !== "local" ? "learning needs the model CrowdCode™ runs on this computer (set up with ccode setup), not --base-url or another computer" : liveCoder.engine === "airllm" ? "learning does not work with AirLLM yet (it does not apply a trained round)" : null);
  let lastRun = null;
  let lastError = null; // the last task's failure, offered in /report
  let modelList = null; // the last list /model showed (numbers pick from it)
  const pendingReports = new Map(); // bug reports made in the page's dialog, before its Send
  const pendingLabels = new Set();
  /** This session among the others on this computer (sessions.mjs); null until registered. */
  let peers = null;
  let noticedMessages = 0;
  const statusLine = () => {
    const u = session.usage;
    const k = (n) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const tokens = u ? ` · ${k(u.prompt)} in / ${k(u.completion)} out${contextOf(server) ? ` · context ${Math.round((100 * u.lastPrompt) / contextOf(server))}%` : ""}` : "";
    const learning = learner.on || learner.rounds.length ? ` · ${learner.status().replace(/^learning from this session: /, "learning ")}` : "";
    return `${server.model}${tokens} · ${stats.tasks} task(s): ${stats.kept} kept, ${stats.rolledBack} rolled back · ${stats.calls} call(s), ${stats.asked} asked, ${stats.refused} refused${learning}`;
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
  for (const [sig, fn] of Object.entries(earlySignals)) {
    process.off(sig, fn);
  }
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
      // Sound goes to the speech model when there is one (dictation, voice notes); the rest to the media model.
      const voice = att.kind === "audio" ? managed.find((s) => s.role === "voice") : null;
      const media = voice ?? managed.find((s) => s.role === "media");
      if (media && servers) {
        ui.info(`waiting for the ${voice ? "speech" : "media"} model (${media.name}) to finish starting`);
        await servers.ready(voice ? "voice" : "media");
      }
      mediaModels.set(att.kind, await findMediaModel(att.kind, { mediaModel: voice ? null : (o.mediaModel ?? null), mediaBaseUrl: voice?.baseUrl ?? o.mediaBaseUrl ?? media?.baseUrl ?? null }));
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
  // No model here hears: dictation set up on a yes (Voxtral Mini on llama.cpp), started, and used.
  const hearOrSetUp = async (att, ask) => {
    let r = await describe(att, TRANSCRIBE_PROMPT);
    if (r || o.baseUrl || !ask) {
      return r;
    }
    const { voiceStep } = await import("./voice-setup.mjs");
    const v = await voiceStep({ env, yes: ask, say: (t) => ui.info(t) });
    ui.info(v.text);
    if (!v.ok) {
      return null;
    }
    const def = loadServers(env).find((s) => s.role === "voice");
    if (!def) {
      return null;
    }
    managed = [...managed.filter((s) => s.role !== "voice"), def];
    if (servers) {
      servers.add?.(def) ?? (servers = startServers({ servers: managed.filter((s) => s.kind === "local"), stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out) }));
    } else {
      servers = startServers({ servers: [def], stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out) });
    }
    mediaModels.delete("audio");
    r = await describe(att, TRANSCRIBE_PROMPT);
    return r;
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
    if (aboutCrowdCode(found.text)) {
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
    // "That's wrong" about the last answer: a failed check, recorded at once as a mistake to learn from
    // (finetune.mjs pairs it with the answer the person accepts next), and the model is told to look it up again (agent.mjs).
    const wrong = Boolean(lastRun) && saysWrong(line);
    if (wrong && o.keepSession && markContradicted(stateDir, lastRun.runId, line)) {
      ui.info("noted: the last answer was wrong (a failed check; kept as a mistake to learn from)");
      learner.noteWrong(lastRun.runId);
    }
    // The learning score: a retry after "that's wrong" that this message does not call wrong again was accepted.
    try {
      const sc = loadScore(stateDir);
      if (sc.pending) {
        const g = resolvePending(sc, { wrongAgain: wrong });
        saveScore(stateDir, sc);
        for (const l of g.lines) {
          ui.info(l);
        }
      }
    } catch {
      // the score is a bonus: never in the way of the task
    }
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
        // A live round kept since the last task: in use from this one.
        await learner.beforeTask(useRound);
        r = await runTask({ ...prepared, engine, server, ui, opts, session, journal, incoming, notices });
      } catch (err) {
        // A failure inside the run: roll it back from its journal, as a crash would be on the next start.
        ui.info(`the run failed: ${err.message}`);
        lastError = err.message;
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
      let candidateKept = false;
      if (o.keepSession) {
        const kept = saveCandidate({ stateDir, result: r, projectDir, receiptFile: file, findCredentials: engine.findCredentials, conversationId: conversation.id, task: prepared.task, textMode: session.textMode, tools: session.textMode ? null : openAiTools() });
        candidateKept = kept.kept;
        if (!kept.kept) {
          ui.info(`this session held a credential (${kept.kinds.join(", ")}): not kept for fine-tuning${learner.on ? " nor learned from" : ""}`);
        } else if (server.kind === "vllm") {
          // A summary and a field (physics, testing, ...) for choosing what to fine-tune on, written by
          // the model in the background (labels.mjs); waited for briefly when CrowdCode™ closes.
          const p = labelOne(stateDir, r.payload.run_id, { baseUrl: server.baseUrl, model: server.model }).catch(() => null);
          pendingLabels.add(p);
          p.finally(() => pendingLabels.delete(p));
        }
      }
      const rw = learner.noteTask(r, { candidateKept });
      const c = r.payload.calls;
      ui.info(`${r.outcome} (stop: ${r.stopReason}; ${c.calls} call(s), ${c.asked} asked, ${c.refused} refused)`);
      if (rw) {
        ui.info(`learning from this session: this task counts ${rw.reward > 0 ? "+" : ""}${rw.reward} (${rw.why}${rw.confirmed ? "" : "; counted once you keep it"})`);
      }
      ui.info(`run receipt, self-attested (software key): ${file}`);
      stats.tasks++;
      stats.calls += c.calls;
      stats.asked += c.asked;
      stats.refused += c.refused;
      stats[r.outcome === "rolled-back" ? "rolledBack" : "kept"]++;
      try {
        const sc = loadScore(stateDir);
        noteTask(sc, { model: server.model, outcome: r.outcome, learning: r.learning });
        saveScore(stateDir, sc);
      } catch {
        // the score is a bonus
      }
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
    if (o.learn || learnSetting(configDir)) {
      ui.info(learnable() ?? (await learner.set(true)));
    }
    if (headless) {
      noteInput(task0);
      const r = await runOne(task0, o.attach);
      if (learner.on) {
        // The round this task started finishes before the session ends (the next session uses it if kept).
        await learner.drain();
        ui.info(learner.status());
      }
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
      web.hello({ version: VERSION, platform: process.platform, model: server.model, baseUrl: server.baseUrl, kind: server.kind, reads: [...server.modalities], enclawed: engine.enclawedVersion, flavor: engine.flavor, project: projectDir, quip: pickQuip(Math.random, allQuips({ env })) });
    } else {
      stdout.write(`${header({ version: VERSION, detail, color, columns })}\n\n${quipBubble(pickQuip(Math.random, allQuips({ env })), { color, columns })}\n`);
    }
    // The bug hunt: what became of this computer's bug reports, from GitHub's public API (at
    // most every 6 hours, in the background, never in the way); shown before the next prompt.
    let huntNews = null;
    if (githubAllowed() && !env.CROWDCODE_NO_BUG_SYNC) {
      (async () => {
        const hunt = await import("./bug-hunt.mjs");
        const { httpGet } = await import("./web.mjs");
        const r = await hunt.syncHunt({ stateDir, get: httpGet });
        if (r.changed.length && (r.news?.gained || r.news?.badges.length)) {
          const word = { confirmed: "was confirmed", fixed: "is fixed", duplicate: "is a duplicate", invalid: "is not a bug", closed: "was closed" };
          huntNews = { kind: r.changed.some((c) => c.to === "fixed") ? "fixed" : "confirmed", lines: [...r.changed.map((c) => `your report #${c.number} ${word[c.to] ?? c.to}: ${c.title}`), ...hunt.newsLines(hunt.summaryOf(hunt.loadHunt(stateDir)), r.news)] };
        }
      })().catch(() => {});
    }
    const showHuntNews = async () => {
      const n = huntNews;
      huntNews = null;
      if (web) {
        for (const l of n.lines) {
          web.say(l);
        }
        web.hub.emit("toast", { text: n.lines.at(-1) });
      } else {
        const { celebrate } = await import("./bug-hunt.mjs");
        await celebrate(n.lines, { out: stdout, input: stdin.isTTY ? stdin : null, kind: n.kind, env });
      }
    };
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
        const r = await hearOrSetUp(att, async (q, d = true) => {
          const a = String((await question(`  ${q} [${d ? "Y/n" : "y/N"}] `, { fresh: true })) ?? "").trim();
          return a ? /^y(es)?$/i.test(a) : d;
        });
        if (!r) {
          throw new Error("no model here can hear audio: dictation needs its speech model (setup offers it)");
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
    // The bodies of /undo, /compact, /clear, /receipt, /approvals and /model reload: the terminal
    // prints their text; the page's dialogs (web-session.mjs) show their results.
    const undoPreview = () => {
      if (!lastRun?.journal || !lastRun.journal.targets?.length) {
        return { ok: false, files: [], text: lastRun ? "nothing to undo: the last task changed no files, was rolled back, or was undone already" : "nothing to undo yet" };
      }
      return { ok: true, runId: lastRun.runId, outcome: lastRun.outcome ?? null, files: lastRun.journal.targets.map((t) => (typeof t === "string" ? t : (t.realPath ?? t.path ?? String(t)))), protectedBy: loadFactorScopes(env).includes("undo") ? "second factor" : null };
    };
    const undoNow = async () => {
      const pre = undoPreview();
      if (!pre.ok) {
        return pre;
      }
      try {
        await requireFactor(engine, "undo", `/undo of run ${lastRun.runId}`, { env, io: factorIo });
      } catch (err) {
        return { ok: false, text: `not undone: ${err.message}` };
      }
      const rec = await recoverRun({ stateDir, journal: lastRun.journal });
      const text = `undo: ${recoveryNote(rec)}`;
      lastRun.journal = null;
      // For fine-tuning: this result was not what the person wanted (a correction, if the next task gets it right).
      markUndone(stateDir, lastRun.runId);
      learner.noteUndo(lastRun.runId);
      try {
        const sc = loadScore(stateDir);
        if (sc.pending) {
          resolvePending(sc, { wrongAgain: false, undone: true });
          saveScore(stateDir, sc);
        }
      } catch {
        // the score is a bonus
      }
      session.messages.push({ role: "user", content: "[CrowdCode™] The person ran /undo: the files the previous task changed are back as they were before it." });
      keepConversation();
      return { ok: true, text, files: pre.files };
    };
    const compactNow = async () => {
      if (session.messages.length < 3) {
        return { ok: false, text: "nothing to compact yet" };
      }
      const { fitContext } = await import("./context.mjs");
      const r = await fitContext(session.messages, { maxModelLen: contextOf(server), session, baseUrl: server.baseUrl, model: server.model, force: true });
      keepConversation();
      return { ok: Boolean(r?.summarized || r?.dropped), text: r?.summarized ? `summarized ${r.summarized} earlier message(s); the recent ones are kept as they were` : r?.dropped ? `removed ${r.dropped} earlier message(s) (the model could not summarize them)` : "nothing to compact" };
    };
    const clearConversation = () => {
      session.messages.length = 0;
      session.textMode = false;
      session.usage = null;
      conversation = { id: randomUUID(), created: null, title: null };
      return { ok: true, text: "fresh conversation. The model remembers nothing; your files are as they were." };
    };
    const receiptNow = () => {
      if (!lastRun) {
        return { ok: false, receipt: null, text: "no task has run in this session yet" };
      }
      const receipt = JSON.parse(fs.readFileSync(lastRun.receipt, "utf8"));
      const v = verifyReceipt(receipt);
      return { ok: v.ok, file: lastRun.receipt, receipt, outcome: lastRun.outcome, selfAttested: Boolean(v.selfAttested), problems: v.problems ?? [], text: v.ok ? `ok: signature and step chain check out (${v.selfAttested ? "self-attested: re-run its verify command to check the run itself" : "attested"}); ${lastRun.outcome}` : `NOT ok: ${v.problems.join("; ")}` };
    };
    const approvalsNow = async (args) => {
      const { approvalsText } = await import("./approval-rules.mjs");
      if (args[0] === "forget") {
        try {
          await requireFactor(engine, "always", `/approvals ${args.join(" ")}`, { env, io: factorIo });
        } catch (err) {
          return { ok: false, text: `not changed: ${err.message}` };
        }
      }
      const text = approvalsText(stateDir, args, { project: projectDir });
      if (args[0] === "forget") {
        await engine.record?.("approval.forget", { which: args.slice(1) }).catch(() => {});
      }
      return { ok: !/^no "always" answer /.test(text), text };
    };
    /** What setup just saved: this session moves to it (model servers started or switched), conversation kept. */
    const reloadModel = async () => {
      const fresh = loadServers(env);
      const coder = fresh.find((x) => x.role === "coder") ?? fresh.find((x) => x.name === "coder");
      if (!coder) {
        say("no model is set up yet");
        return { ok: false, text: "no model is set up yet" };
      }
      try {
        const mine = managed.find((x) => x.name === coder.name);
        if (servers && mine && mine.kind === "local") {
          const same = mine.model === coder.model && mine.engine === coder.engine && mine.port === coder.port;
          if (!same) {
            say(`switching to ${path.basename(coder.model)}: your conversation stays`);
            await servers.swap(coder.name, coder);
          }
        } else if (coder.kind === "local") {
          say(`starting ${path.basename(coder.model)}: your conversation stays`);
          servers = startServers({ servers: fresh.filter((x) => x.kind === "local"), stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out) });
          await servers.ready("coder");
        }
        // The model for what you paste, changed too (the Models dialog): its server switches as well.
        const media = fresh.find((x) => x.role === "media" && x.kind === "local");
        const oldMedia = managed.find((x) => x.name === media?.name);
        if (servers && media && oldMedia && oldMedia.kind === "local" && (oldMedia.model !== media.model || oldMedia.engine !== media.engine)) {
          say(`switching the model for what you paste to ${path.basename(media.model)}`);
          await servers.swap(media.name, media);
        }
        serverProgress(out)?.done?.();
        managed = fresh;
        Object.assign(server, await describeServer(await detectServer({ baseUrl: coder.baseUrl, model: modelToAsk(coder) })));
        session.textMode = false;
        if (session.messages.length) {
          session.messages[0] = { role: "system", content: systemPrompt({ engine, testCmd, textMode: false }) };
        }
        // The media model (pictures, sound) set up with it is found again for the next paste.
        mediaModels.clear();
        const text = `now on ${server.model}${server.modalities?.size ? ` (reads text, ${[...server.modalities].join(", ")})` : ""}`;
        say(text);
        return { ok: true, text, model: server.model };
      } catch (err) {
        serverProgress(out)?.done?.();
        const text = `not switched: ${err.message.split("\n")[0]}`;
        say(text);
        return { ok: false, text };
      }
    };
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
            ["/learn on|off", "learn from this session's tasks while it runs (off unless you turn it on)"],
            ["/model [N|ID]", "open models scored for this computer; switch to one (downloads it, restarts the model server, keeps the conversation)"],
            ["/model search NAME", "find any model on Hugging Face, scored the same way"],
            ["/receipt", "the last task's run receipt, checked"],
            ["/status", "model, tokens, context, and this session's numbers"],
            ["/sessions", "this session's name and the other CrowdCode™ sessions on this computer"],
            ["/send NAME TEXT", "send a message to another session (NAME as /sessions shows it)"],
            ["/guide Q", "answers a question about CrowdCode™ from its user guide"],
            ["/report [TEXT]", "report a bug as a GitHub issue (shown in full first, never your code); /report --security: privately by email"],
            ["/wrong [WHY]", "the last answer is wrong: the model looks it up again, and the mistake is kept to learn from"],
            ["/bugs", "your bug hunt: points, rank, streak, badges and reports"],
            ["/learn", "how this session's learning goes, and the learning score: your points for teaching the model, and the model's for learning"],
            ["/approvals", "your \"always\" answers for this project; /approvals forget ID|all"],
            ["/compact", "summarize the earlier conversation to free the model's context (done on its own when it fills up)"],
            ["/clear", "start a fresh conversation (the files stay as they are)"],
            ["/copy [code]", "the last answer (or its last code block) onto your clipboard, over SSH too"],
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
        case "/report": {
          // A bug report (bug-report.mjs): shown in full, editable, sent only on the person's Enter.
          const security = args[0] === "--security";
          const io = reportIo();
          let what = args.slice(security ? 1 : 0).join(" ").trim();
          if (!what) {
            what = String((await io.ask("What went wrong? ")) ?? "").trim();
            if (!what) {
              say("cancelled: nothing was sent");
              return true;
            }
          }
          const expected = security ? "" : String((await io.ask("What did you expect instead? (Enter to skip) ")) ?? "").trim();
          try {
            await fileBug({ kind: security ? "security" : "bug", what, expected, error: lastError });
          } catch (err) {
            say(`the report could not be made: ${err.message}`);
          }
          return true;
        }
        case "/bugs": {
          const { loadHunt, statsText } = await import("./bug-hunt.mjs");
          say(statsText(loadHunt(stateDir), new Date(), { color: !web && Boolean(stdout.isTTY) && !env.NO_COLOR }).replace(/\n/g, "\n  "));
          return true;
        }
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
        case "/copy": {
          // CrowdCode™'s last answer (or its last code block) onto the clipboard of the computer at
          // the terminal: OSC 52, which reaches it over SSH too (iTerm2, Windows Terminal, kitty,
          // WezTerm, Ghostty, Alacritty, tmux; not Apple's Terminal).
          const last = [...session.messages].reverse().find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim() && !m.content.includes("<tool_call>"));
          if (!last) {
            say("nothing to copy yet");
            return true;
          }
          let text = last.content;
          if (args[0] === "code") {
            const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
            if (!blocks.length) {
              say("the last answer has no code block; /copy copies the whole answer");
              return true;
            }
            text = blocks.at(-1)[1];
          }
          if (web) {
            say("in the browser, select the text and copy it (or use the copy button on a code block)");
            return true;
          }
          const { osc52 } = await import("./clipboard.mjs");
          stdout.write(osc52(text, env));
          say(`copied ${text.length} characters to your clipboard${env.TERM_PROGRAM === "Apple_Terminal" ? " (Apple's Terminal ignores this: use iTerm2, or select the text with the mouse)" : ""}`);
          return true;
        }
        case "/factor":
          const factorYes = async (q, dflt = false) => {
            const a = String((await (web ? web.question(`${q} [${dflt ? "Y/n" : "y/N"}] `) : question(`  ${q} [${dflt ? "Y/n" : "y/N"}] `, { fresh: true }))) ?? "").trim();
            return a ? /^y(es)?$/i.test(a) : dflt;
          };
          for (const l of await factorCommand(args, { engine, env, io: { ...factorIo, yes: factorYes } })) {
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
        case "/approvals":
          say((await approvalsNow(args)).text);
          return true;
        case "/compact":
          say((await compactNow()).text);
          return true;
        case "/clear":
          say(clearConversation().text);
          return true;
        case "/receipt": {
          const rc = receiptNow();
          if (!rc.receipt) {
            say(rc.text);
            return true;
          }
          say(`${rc.file}`);
          say(rc.text);
          return true;
        }
        case "/learn": {
          const w = (args[0] ?? "").toLowerCase();
          if (w === "on" || w === "off") {
            say(w === "on" ? (learnable() ?? (await learner.set(true))) : await learner.set(false));
          } else {
            // No word: this session's live learning, then the learning score.
            say(learner.status());
            for (const x of learner.rounds) {
              say(`  round ${x.n}: ${x.result === "kept" ? `kept as ${x.round}` : x.result === "rejected" ? `not kept (${x.reasons.join("; ")})` : `did not finish (${x.log})`}`);
            }
            const { learnText, loadScore } = await import("./learn-score.mjs");
            say(learnText(loadScore(stateDir)).replace(/\n/g, "\n  "));
          }
          return true;
        }
        case "/undo":
          say((await undoNow()).text);
          return true;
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
          if (args[0] === "reload") {
            await reloadModel();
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
          if ((!servers || !coderDef || coderDef.kind !== "local") && server.kind === "ollama" && !o.baseUrl) {
            // An Ollama found running (not set up through CrowdCode™): the model is chosen, pulled
            // if needed, and kept as this computer's coding model; Ollama itself keeps running.
            const yes = async (q) => /^y(es)?$/i.test((await question(`  ${q}`)).trim());
            try {
              if (/^\d+$/.test(wanted) && !modelList?.length) {
                const { list } = await mc.rankedModels({ env });
                modelList = list.filter((x) => x.m.role !== "media" && (x.have || (x.s.score ?? 0) >= 40)).slice(0, 16);
              }
              const r = await mc.getAndUse(wanted, { env, stdout: out, ask: yes, list: modelList, apply: true, engine: "ollama" });
              if (!r) {
                say("not switched");
                return true;
              }
              const def = loadServers(env).find((x) => x.role === "coder" || x.name === "coder");
              say(`switching to ${r.m.id} on Ollama: your conversation stays`);
              servers = startServers({ servers: [def], stateDir, sessionDir: engine.sessionDir, progress: serverProgress(out) });
              await servers.ready("coder");
              serverProgress(out)?.done?.();
              managed.push(def);
              Object.assign(server, await describeServer(await detectServer({ baseUrl: def.baseUrl, model: modelToAsk(def) })));
              say(`now on ${server.model}. It stays the default for new sessions.`);
            } catch (err) {
              serverProgress(out)?.done?.();
              say(`not switched: ${err.message.split("\n")[0]}`);
            }
            return true;
          }
          if (!servers || !coderDef || coderDef.kind !== "local") {
            say(o.baseUrl ? "this session uses --base-url: switching to another model needs CrowdCode™ to run the model server (start without --base-url)" : "switching to another model needs CrowdCode™ to run the model server on this computer: choose one in setup (/ccode setup)");
            return true;
          }
          if (/^\d+$/.test(wanted) && !modelList?.length) {
            // "/model 2" before any list was shown: the list it means is made first.
            const current = new Set(managed.filter((x) => x.kind === "local").map((x) => path.basename(x.model)));
            const { list } = await mc.rankedModels({ env, current });
            modelList = list.filter((x) => x.m.role !== "media" && (x.have || x.inUse || (x.s.score ?? 0) >= 40)).slice(0, 16);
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
            say(`switching to ${r.m.id} on ${ENGINE_NAMES[r.engine]}${mc.planDetail(r.s)}: the model server restarts, your conversation stays`);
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
        // The menu's dialogs that need this session (web-session.mjs): the same functions as its /commands.
        dialog: async (name, args = {}) => {
          const busy = () => {
            if (running) {
              throw Object.assign(new Error("a task is running: wait for it to finish, or stop it first"), { status: 409 });
            }
          };
          const mc = await import("./models-command.mjs");
          const { ENGINE_NAMES } = await import("./catalog.mjs");
          switch (name) {
            case "status": {
              const { serversStatus } = await import("./servers.mjs");
              const { loadRequired } = await import("./enclaweder.mjs");
              let containment = null;
              try {
                const { containment: c } = await import("./enclawed.mjs").then((m) => m.loadFramework());
                const sup = c.containmentSupport();
                containment = { ok: Boolean(sup.ok), text: sup.ok ? `Enclawed runs commands contained on ${systemName()}` : `not on ${systemName()} (${sup.reason ?? "unsupported"}): what Enclawed would run contained, it asks about or refuses` };
              } catch (err) {
                containment = { ok: false, text: err.message };
              }
              const u = session.usage;
              const ctx = contextOf(server);
              return {
                version: VERSION,
                project: projectDir,
                model: { id: server.model, kind: server.kind, baseUrl: server.baseUrl, reads: [...(server.modalities ?? [])], context: ctx ?? null },
                servers: await serversStatus({ servers: managed, stateDir }).catch(() => []),
                enclawed: { version: engine.enclawedVersion, flavor: engine.flavor, policy: layered.source ?? null },
                enclaweder: { bound: Boolean(engine.device?.()), required: loadRequired(configDir) || env.ENCLAWEDER_ROOT === "required" },
                factor: { name: await factorName(engine), available: await factorAvailable(engine), scopes: loadFactorScopes(env), lockAfter: loadLockMinutes(env) },
                containment,
                memory: { totalGb: Math.round(os.totalmem() / 1e9), freeGb: Math.round(os.freemem() / 1e9), crowdcodeMb: Math.round(process.memoryUsage().rss / 1e6) },
                usage: u ? { prompt: u.prompt, completion: u.completion, contextPct: ctx ? Math.round((100 * u.lastPrompt) / ctx) : null } : null,
                stats: { ...stats },
                learning: { on: Boolean(learner.on), rounds: learner.rounds.length, text: learner.status() },
                conversation: { title: conversation.title, messages: session.messages.length },
                line: statusLine(),
              };
            }
            case "models": {
              const core = await import("./setup-core.mjs");
              const coderDef = managed.find((x) => x.role === "coder");
              const current = new Set(managed.filter((x) => x.kind === "local").map((x) => path.basename(x.model)));
              const { list, hw, engines } = await mc.rankedModels({ env, current });
              const rows = list.filter((x) => x.m.role !== "media" && (x.have || x.inUse || (x.s.score ?? 0) >= 40)).slice(0, 16);
              modelList = rows;
              return {
                current: { id: server.model, engine: coderDef ? (coderDef.engine ?? "vllm") : server.kind, runtime: coderDef ? ENGINE_NAMES[coderDef.engine ?? "vllm"] : server.kind, baseUrl: server.baseUrl, managed: Boolean(servers && coderDef && coderDef.kind === "local") || (server.kind === "ollama" && !o.baseUrl), baseUrlGiven: Boolean(o.baseUrl) },
                served: server.info.filter((m) => m.parent).map((m) => ({ id: m.id, parent: m.parent, inUse: m.id === server.model })),
                models: rows.map((x) => ({ ...core.modelView(x.m, x.s, { have: x.have, engines, hw }), inUse: x.inUse })),
              };
            }
            case "model-pick": {
              // A model the running server already serves (a fine-tuning round): no download, no restart.
              busy();
              const wanted = String(args.id ?? "");
              if (!server.info.some((m) => m.id === wanted)) {
                throw Object.assign(new Error("the model server does not serve that model"), { status: 400 });
              }
              Object.assign(server, await describeServer(await detectServer({ baseUrl: server.baseUrl, model: wanted })));
              return { ok: true, text: `now on ${server.model}` };
            }
            case "model-reload":
              busy();
              return reloadModel();
            case "receipt": {
              const r = receiptNow();
              return r.receipt ? { ...r, json: JSON.stringify(r.receipt, null, 2) } : r;
            }
            case "undo-preview":
              return undoPreview();
            case "undo":
              busy();
              return undoNow();
            case "approvals-forget": {
              const which = String(args.id ?? "");
              if (!(which === "all" || /^[0-9a-f]{8}$/.test(which))) {
                throw Object.assign(new Error("which answer?"), { status: 400 });
              }
              return approvalsNow(["forget", which]);
            }
            case "compact":
              busy();
              return compactNow();
            case "clear":
              busy();
              return clearConversation();
            case "learn":
              return { on: Boolean(learner.on), text: learner.status(), cannot: learnable(), rounds: learner.rounds.map((x) => ({ n: x.n, result: x.result, round: x.round ?? null, reasons: x.reasons ?? [], log: x.log ?? null })) };
            case "learn-set": {
              const on = args.on === true;
              const text = on ? (learnable() ?? (await learner.set(true))) : await learner.set(false);
              return { ok: on ? Boolean(learner.on) : !learner.on, text, on: Boolean(learner.on) };
            }
            case "resume": {
              busy();
              const id = String(args.id ?? "");
              const found = /^[\w-]{8,64}$/.test(id) ? loadConversation(stateDir, id) : null;
              if (!found) {
                throw Object.assign(new Error("that conversation is not kept any more"), { status: 404 });
              }
              session.messages = found.messages;
              session.textMode = found.text_mode;
              session.usage = null;
              conversation = { id: found.id, created: found.created, title: found.title };
              return { ok: true, text: `resumed "${found.title}" (${found.messages.length} messages, last ${found.updated})` };
            }
            case "enclaweder-require": {
              const { saveRequired, loadRequired } = await import("./enclaweder.mjs");
              const on = args.on === true;
              if (!on && loadRequired(configDir) && (await factorAvailable(engine))) {
                // Not requiring it any more is less protection: Enclawed's second factor first.
                try {
                  await engine.secondFactor("disable-protection", "CrowdCode: stop requiring the Enclaweder", factorIo);
                } catch (err) {
                  return { ok: false, text: `left as it was: Enclawed's second factor was not given (${err.code ?? "refused"})` };
                }
              }
              saveRequired(configDir, on);
              await engine.record?.("enclaweder.required", { required: on }).catch(() => {});
              return { ok: true, text: on ? "Required: CrowdCode™ starts only with the Enclaweder connected (from the next start)." : "Not required: without it, Enclawed uses software keys." };
            }
            case "lock-after": {
              const v = args.minutes === null ? null : Number(args.minutes);
              if (v !== null && !(Number.isInteger(v) && v > 0 && v <= 1440)) {
                throw Object.assign(new Error("minutes: 1 to 1440, or never"), { status: 400 });
              }
              const now = loadLockMinutes(env);
              if ((v === null || v > (now ?? Infinity)) && (await factorAvailable(engine))) {
                try {
                  await engine.secondFactor("disable-protection", `CrowdCode: screen lock after ${v ?? "off"}`, factorIo);
                } catch (err) {
                  return { ok: false, text: `left as it was: Enclawed's second factor was not given (${err.code ?? "refused"})` };
                }
              }
              saveLockMinutes(v, env);
              return { ok: true, text: v ? `the screen locks by itself after ${v} minute(s) without a key` : "the screen no longer locks by itself" };
            }
            case "report-preview": {
              const { collect, previewOf } = await import("./bug-report.mjs");
              const { loadHunt } = await import("./bug-hunt.mjs");
              const kind = args.security === true ? "security" : "bug";
              const what = String(args.what ?? "").trim().slice(0, 4000);
              if (!what) {
                throw Object.assign(new Error("say what went wrong first"), { status: 400 });
              }
              const rep = await collect({ kind, what, expected: kind === "security" ? "" : String(args.expected ?? "").trim().slice(0, 2000), error: lastError, env });
              const id = randomUUID();
              pendingReports.set(id, rep);
              return { id, kind, title: rep.title, preview: previewOf(rep), hasError: Boolean(rep.error), logs: rep.logs.length, askBoard: kind !== "security" && (loadHunt(stateDir).leaderboard ?? null) === null, sendsTo: kind === "security" ? "email" : githubAllowed() ? "github" : "link" };
            }
            case "report-send": {
              const rep = pendingReports.get(String(args.id ?? ""));
              if (!rep) {
                throw Object.assign(new Error("that report is gone: make it again"), { status: 404 });
              }
              pendingReports.delete(String(args.id));
              const red = rep.redact ?? ((x) => x);
              if (typeof args.title === "string" && args.title.trim()) {
                rep.title = red(args.title.trim().slice(0, 200));
              }
              if (args.dropError === true) {
                rep.error = null;
              }
              if (args.dropLogs === true) {
                rep.logs = [];
              }
              const said = [];
              const { fileReport } = await import("./bug-report.mjs");
              // The terminal's questions, answered by the dialog: the board choice, then send.
              const ask = async (p) => (/bug hunters board/.test(p) ? (args.board ? "y" : "n") : /paste the issue's address/.test(p) ? String(args.issueUrl ?? "") : "");
              const r = await fileReport({ stateDir, env, allowGh: githubAllowed(), report: rep }, { ask, say: (t) => said.push(String(t)), toast: (t) => web.hub.emit("toast", { text: t }) });
              const link = said.find((l) => /^https:\/\/github\.com\//.test(l)) ?? null;
              return { ok: Boolean(r.sent), text: r.line ?? (r.cancelled ? "cancelled: nothing was sent" : said.at(-1) ?? ""), said: said.filter((l) => l.trim()), link };
            }
            default:
              throw Object.assign(new Error(`no dialog ${String(name).slice(0, 40)}`), { status: 400 });
          }
        },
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
            const r = await hearOrSetUp(att, async (q, d = true) => {
              const a = String((await web.question(`${q} [${d ? "Y/n" : "y/N"}] `)) ?? "").trim();
              return a ? /^y(es)?$/i.test(a) : d;
            });
            if (!r) {
              throw Object.assign(new Error("no model here can hear audio: dictation needs its speech model (setup offers it)"), { status: 409 });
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
      if (huntNews) {
        await showHuntNews().catch(() => {});
      }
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
      let line = raw.trim();
      noteInput(line);
      if (line === "/exit" || line === "/quit") {
        break;
      }
      if (line === "/paste") {
        await pasteInto();
        continue;
      }
      // /wrong [what is wrong]: the last answer is wrong, for certain (a plain "that's wrong" works too,
      // but a question or a hypothetical with "wrong" in it does not count).
      if (/^\/wrong(\s|$)/.test(line)) {
        if (!lastRun) {
          say("nothing to call wrong yet: no answer in this session");
          continue;
        }
        const why = line.slice("/wrong".length).trim();
        line = `That's wrong.${why ? ` ${why}` : ""}`;
      } else if (await slashCommand(line)) {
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
    // A live round still training stops with the session (nothing changes: only a round that passed its check is ever kept).
    learner.stop();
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
  if (rest[0] === "remove" && rest[1]) {
    // A round forgotten (and, for Ollama, the model built with it).
    const { removeRound } = await import("./finetune.mjs");
    try {
      const r = await removeRound(rest[1], { env });
      stdout.write(`removed ${r.round}${r.notes.length ? `; ${r.notes.join("; ")}` : ""}\n`);
      return 0;
    } catch (err) {
      stderr.write(`crowdcode: ${err.message}\n`);
      return 1;
    }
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
  stderr.write("usage: crowdcode adapters [list] | crowdcode adapters load DIR | crowdcode adapters remove NAME\n");
  return 2;
}

