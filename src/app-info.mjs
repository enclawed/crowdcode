// What the menu's dialogs show (src/web/dialogs.js, installer/page): the same core functions as
// the terminal's commands (`ccode servers`, `ccode training`, `ccode adapters`, `/factor`, …),
// returned as data instead of printed text. `ccode app-info NAME` prints one as JSON (the desktop
// app reads it so); a session's page calls appInfo() directly.
//
// appAction(): the few changes a dialog makes here that need no session (a training candidate
// approved or forgotten, a fine-tuning round removed). Names are fixed ids, arguments checked.

import fs from "node:fs";
import path from "node:path";
import { configDirOf, loadServers } from "./servers.mjs";
import { stateDirReal } from "./state.mjs";

export const INFO = ["factor", "enclaweder", "voice", "servers", "training", "rounds", "conversations", "bugs", "bench", "doctor", "approvals", "runtimes"];

const bad = (m) => Object.assign(new Error(m), { status: 400 });
const tailOf = (file, n = 40) => {
  try {
    const t = fs.readFileSync(file, "utf8");
    return t.split("\n").slice(-n - 1).join("\n").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  } catch {
    return null;
  }
};

/** One dialog's data. project: the session's folder (approvals of this project). */
export async function appInfo(name, { env = process.env, project = null } = {}) {
  if (!INFO.includes(name)) {
    throw bad(`no such information: ${String(name).slice(0, 40)}`);
  }
  const stateDir = stateDirReal(env);
  const configDir = configDirOf(env);
  if (name === "factor") {
    const sf = await import("./second-factor.mjs");
    let status = { credentials: [], totp: [] };
    let error = null;
    try {
      const { fw, ctx } = await sf.setupFactorContext({ env });
      status = await fw.secondFactorStatus(ctx);
    } catch (err) {
      error = String(err.message).split("\n")[0];
    }
    const scopes = sf.loadFactorScopes(env);
    return {
      enrolled: status.credentials.map((c) => ({ id: c.id, label: c.label ?? c.id, kind: c.kind === "passkey" ? "passkey" : "security key" })),
      totp: (status.totp ?? []).map((t) => ({ label: t.label ?? "?", counted: Boolean(t.counted) })),
      device: status.deviceFactor ? { label: status.deviceFactor.label, enrolled: Boolean(status.deviceFactor.enrolled) } : null,
      scopes: Object.entries(sf.SCOPES).map(([id, v]) => ({ id, what: GUI_SCOPE_WORDS[id] ?? v.what, on: scopes.includes(id) })),
      lockAfter: sf.loadLockMinutes(env),
      store: sf.loadFactorStore(env),
      error,
    };
  }
  if (name === "enclaweder") {
    const ew = await import("./enclaweder.mjs");
    let found = { connected: false, where: null, nodes: [] };
    let error = null;
    try {
      found = await ew.findEnclaweder();
    } catch (err) {
      error = err.message;
    }
    return { found, text: ew.describe(found), required: ew.loadRequired(configDir), platform: process.platform, wsl: process.platform === "linux" && ew.isWsl(), env: env.ENCLAWEDER_ROOT ?? null, error };
  }
  if (name === "voice") {
    const { voiceServer, VOICE_MODEL } = await import("./voice-setup.mjs");
    const s = await voiceServer(env).catch(() => null);
    let up = false;
    if (s?.baseUrl) {
      up = await fetch(`${s.baseUrl}/models`, { signal: AbortSignal.timeout(1200) }).then((r) => r.ok, () => false);
    }
    return { setUp: Boolean(s), model: s ? path.basename(String(s.model)).replace(/\.gguf$/i, "") : null, engine: s?.engine ?? null, answers: up, offered: VOICE_MODEL };
  }
  if (name === "servers") {
    const { serversStatus } = await import("./servers.mjs");
    let list = [];
    let error = null;
    try {
      list = loadServers(env);
    } catch (err) {
      error = err.message;
    }
    const rows = await serversStatus({ servers: list, stateDir });
    return { servers: rows.map((r, i) => ({ ...r, engine: list[i]?.engine ?? null, kind: list[i]?.kind ?? null, logTail: r.log ? tailOf(r.log) : null })), error };
  }
  if (name === "training") {
    const { listCandidates } = await import("./training.mjs");
    const { describe } = await import("./training-review.mjs");
    const rows = describe(listCandidates(stateDir));
    return { candidates: rows.map((r) => ({ n: r.n, runId: r.c.run_id, status: r.c.status ?? "candidate", approved: r.c.status === "approved", dropped: r.c.status === "dropped", result: r.result, project: r.project, ask: String(r.ask ?? "").slice(0, 300), field: r.field ?? null, at: r.c.created_at ?? r.c.at ?? null })) };
  }
  if (name === "rounds") {
    const { listRounds } = await import("./finetune.mjs");
    return {
      rounds: listRounds(stateDir).map((r) => {
        const m = r.manifest ?? {};
        return { name: r.name, rank: r.config?.r ?? null, base: path.basename(String(m.base ?? r.config?.base_model_name_or_path ?? "?")), created: m.created ?? null, lessons: m.lessons_all?.length ?? null, fields: (m.labels?.domains ?? []).slice(0, 4).map((d) => `${d.name} ${Math.round(d.share * 100)}%`), live: Boolean(m.live), importedFrom: m.imported_from?.file ?? null };
      }),
    };
  }
  if (name === "conversations") {
    const { listConversations } = await import("./conversations.mjs");
    return { conversations: listConversations(stateDir).map((c) => ({ ...c, here: project ? c.project_dir === project : null })) };
  }
  if (name === "bugs") {
    const { loadHunt, summaryOf } = await import("./bug-hunt.mjs");
    const h = loadHunt(stateDir);
    const s = summaryOf(h);
    return { points: s.points, rank: s.rank, next: s.next, toNext: s.toNext, progress: s.progress, streak: s.streak, longest: s.longest, badges: s.badges.map((b) => ({ id: b.id, name: b.name, what: b.what ?? b.text ?? "" })), reports: s.reports.map((r) => ({ number: r.number, url: r.url, title: r.title, status: r.status, kind: r.kind, filed: r.filed_at })), leaderboard: h.leaderboard ?? null };
  }
  if (name === "bench") {
    const { benchHistory } = await import("./bench.mjs");
    return { history: benchHistory(stateDir).slice(-20).map((r) => ({ at: r.at, model: r.model, adapter: r.adapter, version: r.version, passed: r.passed, runs: r.results.length, rate: r.pass_rate, weighted: r.weighted, seconds: r.seconds, results: r.results.map((x) => ({ id: x.id, status: x.status, seconds: x.seconds })) })) };
  }
  if (name === "doctor") {
    // The checks as the app shows them: their words name buttons, never commands.
    const { checks } = await import("./doctor.mjs");
    const list = await checks({ env: { ...env, CROWDCODE_GUI: "1" } });
    return { checks: list, fails: list.filter((c) => c.status === "fail").length, warns: list.filter((c) => c.status === "warn").length };
  }
  if (name === "approvals") {
    const { readRules, rulesFile } = await import("./approval-rules.mjs");
    return { rules: readRules(rulesFile(stateDir)).filter((r) => !project || r.project === project).map((r) => ({ id: r.id, text: r.text, project: r.project, created: r.created_at })), project };
  }
  // runtimes: what is installed (the install dialogs show it before and after).
  const { detectEngines } = await import("./models-command.mjs");
  const { trainerInfo } = await import("./install-runtime.mjs");
  const e = await detectEngines(env);
  const t = trainerInfo();
  return { runtimes: { "llama.cpp": typeof e["llama.cpp"] === "string" ? e["llama.cpp"] : null, vllm: typeof e.vllm === "string" ? e.vllm : null, airllm: typeof e.airllm === "string" ? e.airllm : null, ollama: Boolean(e.ollama), trainer: t ? { kind: t.kind ?? null, torch: t.torch ?? null } : null } };
}

/** The scopes in the dialog's words (no slash commands). */
const GUI_SCOPE_WORDS = { launch: "when CrowdCode™ starts (before any model server starts)", commands: "your own shell commands (?command)", always: '"always" answers, and forgetting them', undo: "undoing a task" };

export const ACTIONS = ["training-approve", "training-revoke", "training-forget", "training-approve-all", "round-remove"];

/** A change a dialog makes (fixed ids, checked arguments); returns { ok, text }. */
export async function appAction(name, args = {}, { env = process.env } = {}) {
  if (!ACTIONS.includes(name)) {
    throw bad(`no such action: ${String(name).slice(0, 40)}`);
  }
  const stateDir = stateDirReal(env);
  if (name.startsWith("training-") && name !== "training-approve-all") {
    const id = String(args.runId ?? "");
    if (!/^[0-9a-f-]{8,64}$/i.test(id)) {
      throw bad("which session? (its run id)");
    }
    const { listCandidates, setApproval, trainingDir } = await import("./training.mjs");
    if (!listCandidates(stateDir).some((c) => c.run_id === id)) {
      throw Object.assign(new Error("that session is not kept any more"), { status: 404 });
    }
    if (name === "training-forget") {
      fs.rmSync(path.join(trainingDir(stateDir), `${id}.json`), { force: true });
      return { ok: true, text: "forgotten: deleted, never trained on" };
    }
    setApproval(stateDir, id, name === "training-approve");
    return { ok: true, text: name === "training-approve" ? "approved for the next fine-tuning round" : "no longer approved" };
  }
  if (name === "training-approve-all") {
    const { approveAll } = await import("./training.mjs");
    const n = approveAll(stateDir);
    return { ok: true, text: `approved ${Array.isArray(n) ? n.length : (n ?? "every")} session(s)` };
  }
  // round-remove
  const round = String(args.name ?? "");
  if (!/^crowdcode-lora-r\d{4,}$/.test(round)) {
    throw bad("which round?");
  }
  const { removeRound } = await import("./finetune.mjs");
  const r = await removeRound(round, { env });
  return { ok: true, text: `removed ${r.round}${r.notes.length ? `; ${r.notes.join("; ")}` : ""}` };
}
