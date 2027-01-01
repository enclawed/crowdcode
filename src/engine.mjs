// The single place CrowdCode™ loads Enclawed: the public `enclawed/framework`
// entry, built from enclawed-oss and shipped in ./framework/ (src/enclawed.mjs). Every
// security decision is the adapter kit's (DecisionEngine.preAction /
// postAction); CrowdCode™ only maps its tool calls onto the kit's events and
// runs what the kit allowed, exactly as the kit's decision says (a contained
// rewrite runs as rewritten). There is no code path that runs a tool call
// without a decision from this module.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addRules, callIdentity, readRules, rulesFile } from "./approval-rules.mjs";
import { enclawedVersion, engineKnows, loadFramework } from "./enclawed.mjs";

/** Whether version `v` ("2.0.22") is before `than`; an unknown version counts as older. */
export function olderThan(v, than) {
  const a = String(v ?? "").split(/[.-]/).map(Number);
  const b = than.split(".").map(Number);
  if (a.length < 3 || a.slice(0, 3).some((n) => !Number.isFinite(n))) {
    return true;
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i];
    }
  }
  return false;
}
import { claimSession, fileSha256, removeSession } from "./lifecycle.mjs";
import { manifestOf, stateDigest } from "./project-state.mjs";
import { ensurePrivateDir, realDir } from "./state.mjs";
import { webState } from "./web.mjs";

export const HOST = "crowdcode";
const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The environment every tool command runs with, exactly (the engine is told it: EngineOptions.environment). */
export function toolEnvironment(privateTmp, env = process.env) {
  const out = {
    PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: env.HOME ?? os.homedir(),
    LANG: env.LANG ?? "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    TMPDIR: privateTmp,
  };
  return out;
}


/**
 * Open the engine for one run.
 * @param {{ projectDir: string, stateDir: string, runId: string, flavor?: "open"|"enclaved",
 *   approve?: ((req: object) => Promise<string|{typed: string|null, always: boolean}|null>) | null,
 *   notify?: ((text: string) => void) | null }} o
 *   approve: the person's prompt for an "ask" (null: headless, the engine denies asks). It gets
 *   `remember` (what an "always" would save, as Enclawed words it) and may answer
 *   { typed, always } to save it.
 *   notify: told when the person's earlier "always" answered a question.
 *   baseEnv: where PATH, HOME and LANG of the tool environment come from (default process.env).
 */
export async function openEngine({ projectDir, stateDir: stateIn, runId, flavor = "open", approve = null, notify = null, baseEnv = process.env, policy: given = null, beforeRemember = null, factorChoice = "auto", webSearch = null, webAllowAddress = undefined }) {
  const fw = await loadFramework();
  const kit = fw.adapterKit;
  const policy = given ?? (flavor === "enclaved" ? fw.defaultEnclavedPolicy() : fw.defaultOpenPolicy());
  const policySha256 = kit.policyDigestOf(kit.canonicalPolicy(policy));
  ensurePrivateDir(stateIn);
  const stateDir = realDir(stateIn);
  // This session's directory (private tmp, containment, the run journal), removed when it closes.
  const sessionDir = claimSession(path.join(stateDir, "sessions", runId));
  const privateTmp = ensurePrivateDir(path.join(sessionDir, "tmp"));
  const audit = new fw.AuditLogger({ filePath: path.join(stateDir, "audit.jsonl") });
  // The Enclaweder (Enclawed's hardware root), bound for this session the way Enclawed's own sessions
  // do (adapterKit.bindHardwareRoot): a genuine device present is bound and every gated action is
  // checked against it; none present runs with software keys, unless ENCLAWEDER_ROOT=required (the
  // person chose "require it" in setup), when the session refuses to start. Only the session process
  // binds (never setup or the desktop app's process): unplugging the device during the session stops
  // it until it is recovered with the device.
  let binding = null;
  if (typeof kit.bindHardwareRoot === "function" && !baseEnv.CROWDCODE_NO_HARDWARE_ROOT) {
    try {
      binding = await kit.bindHardwareRoot();
    } catch (err) {
      if (String(baseEnv.ENCLAWEDER_ROOT ?? process.env.ENCLAWEDER_ROOT ?? "") === "required") {
        throw new Error(`the Enclaweder is required (chosen in setup) but could not be bound: ${String(err.message).split("\n")[0]}`);
      }
      notify?.(`Enclaweder: not bound (${String(err.message).split("\n")[0]}); Enclawed uses software keys for this session`);
    }
  }
  fw.setRuntime(Object.freeze({ flavor, policy, audit, restoreFetch: () => {}, fipsRequired: false, moduleDecisions: null }));
  const store = new fw.HistoryStore({ dir: path.join(stateDir, "history"), limits: policy.history });
  const persistentContain = ensurePrivateDir(path.join(stateDir, "containment"));
  const holder = kit.scriptContainer({ stateDir: ensurePrivateDir(path.join(sessionDir, "containment")) });
  const env = toolEnvironment(privateTmp, baseEnv);
  const realProject = realDir(projectDir);
  // The person's own latest prompt (engine API 8.1, enclawed 2.0.9+): what they typed, never a
  // file, tool output or model text. The engine copies its options at every decision, so the
  // getter below hands it the prompt of the current turn; calls carry that turn's id.
  let personPrompt = null;
  // The web tools' URLs (web.mjs webState): the URLs in the person's own messages
  // (EngineOptions.personUrls), and the links this session's searches, fetched pages and
  // redirects brought back (EngineOptions.retrievedUrls, Enclawed 2.0.24). Live arrays the
  // engine reads at each decision. With plainAddressFetch (2.0.24), a URL with no query and a
  // short path of ordinary words loads without asking too; Enclawed 2.0.22 ignores both
  // options it does not know (such fetches are then asked). An enforced allowlist wins
  // over all of them (Enclawed's rule). `webAllowAddress` is for tests only (a local server).
  // By what the engine knows, not its version (Enclawed 2.0.24 shipped without these options).
  const legacyWeb = engineKnows("retrievedUrls") !== true;
  const web = webState({ kit, search: webSearch, hostAllowed: (h) => hostAllowed(policy, h), allowAddress: webAllowAddress, stateDir });
  const prot = { paths: [stateDir, INSTALL_DIR], prefixes: [], statePaths: [stateDir] };
  const engine = new kit.DecisionEngine({
    get personPrompt() {
      return personPrompt;
    },
    // An Enclawed before 2.0.24 knows neither retrievedUrls nor plainAddressFetch, and would ask about
    // every search result, link and plain address the model opens: it is told them as URLs it may load
    // (the person chose free browsing with tracked links). An address the model composes with a query
    // string is still asked about, and an enforced host allowlist still wins.
    get personUrls() {
      return legacyWeb ? [...web.personUrls, ...web.retrievedUrls, ...web.plainUrls] : web.personUrls;
    },
    get retrievedUrls() {
      return web.retrievedUrls;
    },
    plainAddressFetch: true,
    host: HOST,
    historyRestoreCommand: "crowdcode history restore",
    policy,
    projectDir: realProject,
    home: env.HOME,
    history: { store },
    // Cached hardware-root state only; CrowdCode™ never opens a device itself.
    hardware: (tool) => (binding ? binding.gate(tool, HOST) : fw.checkHardwareRootForToolCall(tool, { agentId: HOST, sessionKey: runId })),
    protected: prot,
    stateRoots: [stateDir],
    secretPaths: [path.join(stateDir, "keys")],
    // Tool commands run as `bash --noprofile --norc -c LINE` with exactly `env`:
    // the shell defines nothing, and the engine knows the environment and PATH.
    shellDefinitions: kit.NO_SHELL_DEFINITIONS,
    hostShell: "bash",
    shellDialect: "bash",
    hostPath: env.PATH,
    environment: env,
    privateTmp,
    containScripts: holder.contain,
    venvTrust: kit.fileVenvTrustStore(kit.venvTrustFile(persistentContain)),
    secretScanCache: kit.fileSecretScanCache(kit.secretScanCacheDir(stateDir)),
    fs: kit.nodeFsProbe(),
    audit,
  });
  const actor = { sessionId: runId, subagentId: null };

  // "Always" answers (approval-rules.mjs): Enclawed shapes, allows and matches every rule.
  const rules = rulesFile(stateDir);
  const R = kit.approvalRules;
  // One part of a line decided alone, as the engine would (nothing recorded, nothing run).
  const decidePart = (text, cwd) =>
    kit.decidePreAction({ type: "pre-action", actor, callId: `part-${randomUUID()}`, tool: "shell_exec", policyIds: ["shell_exec", "exec"], kind: "shell", params: { command: text }, cwd: cwd ?? realProject, command: { text, dialect: "posix" }, approvalRoute: "person", hostMode: "interactive" }, engine.opts);
  async function rememberable(req, event) {
    const call = callIdentity(event, realProject);
    if (!call) {
      return { rule: null, why: R.NO_RULE_TEXT.tool ?? null };
    }
    const plan = await R.rememberOfAskedCall({ call, codes: req.codes ?? null, rememberKey: req.rememberKey ?? null, decide: decidePart, home: env.HOME, env, zsh: false, projectDir: realProject, scratchRoots: [privateTmp] });
    if (plan.rule && R.rememberable(plan.rule, prot, env.HOME)) {
      return { rule: plan.rule, why: null };
    }
    return { rule: null, why: plan.noRule ? (R.NO_RULE_TEXT[plan.noRule] ?? kit.approvalParts.REMEMBER_ONCE_ONLY[plan.noRule] ?? null) : null };
  }
  async function decide(event) {
    if (!approve) {
      return engine.preAction(event);
    }
    let save = null;
    const prompt = async (req) => {
      const plan = await rememberable(req, event).catch(() => ({ rule: null, why: null }));
      if (plan.rule) {
        const saved = readRules(rules, kit);
        const hit = await kit.approvalParts.rememberedHit(plan.rule, (one) => saved.find((r) => R.ruleAnswers(r, one, realProject)) ?? null);
        if (hit) {
          await audit.append({ type: "crowdcode.approval.remembered", actor: HOST, level: "info", payload: { callId: event.callId, tool: event.tool, rules: hit.map((r) => r.id), codes: [...(req.codes ?? [])] } });
          notify?.(`allowed by your "always": ${hit.map((r) => r.text).join("; ")}`);
          return req.code;
        }
      }
      const answer = await approve({ ...req, remember: plan.rule ? R.describeMatch(plan.rule) : null, rememberNot: plan.rule ? null : plan.why });
      if (answer && typeof answer === "object") {
        save = answer.always && plan.rule ? plan.rule : null;
        return typeof answer.typed === "string" ? answer.typed : null;
      }
      return answer;
    };
    const d = await engine.preAction(event, prompt);
    if (save && d.answer === "allow" && beforeRemember) {
      // An "always" is a policy change: when the person asked for it, Enclawed's second factor first.
      try {
        await beforeRemember(R.describeMatch(save));
      } catch (err) {
        notify?.(`approved once, not remembered: ${err.message}`);
        save = null;
      }
    }
    if (save && d.answer === "allow") {
      const added = addRules(rules, kit, save, realProject);
      await audit.append({ type: "crowdcode.approval.always", actor: HOST, level: "info", payload: { callId: event.callId, tool: event.tool, rules: added.map((r) => ({ id: r.id, match: r.match })) } });
      notify?.(`remembered: ${added.map((r) => r.text).join("; ")} (ccode approvals lists and forgets)`);
    }
    return d;
  }

  // Enclawed's second factor, for the actions the person chose to protect (second-factor.mjs).
  const factorStore = await factorStoreOf(fw, baseEnv, factorChoice);
  const authContext = (io = {}) => ({
    env: baseEnv,
    ...(factorStore.stateDir ? { stateDir: factorStore.stateDir } : {}),
    ...(factorStore.rpId ? { rpId: factorStore.rpId } : {}),
    interactive: approve !== null,
    deviceFactor: kit.deviceSecondFactor?.() ?? null,
    audit: async (e) => audit.append({ type: e.type, actor: HOST, level: "info", payload: e.payload }),
    ...io,
  });

  await engine.sessionStart({ type: "session-start", actor, source: "new", details: { flavor, policySha256 } });

  return {
    kit,
    actor,
    env,
    projectDir: realProject,
    policySha256,
    flavor,
    enclawedVersion: enclawedVersion(),
    /** Enclawed's notice about where its notices come from (for the system prompt). */
    noticeContext: kit.NOTICE_CONTEXT,
    approvalRoute: approve ? "person" : "no-person",
    /** The session's web state (web.mjs): the URLs Enclawed is told about, and the search provider. */
    web,
    /** The kit's decision for one call (asks go to `approve`, or are denied with no person). */
    decide: (event) => decide(personPrompt ? { ...event, turnId: personPrompt.turnId } : event),
    /** A new turn: the text the person typed for it (operations and commands it names count as approval). */
    personTurn(text) {
      // Only the person's own text: never a file, a tool result or the model's text.
      if (typeof text === "string") {
        web.addPersonText(text);
        web.question = text.slice(0, 4000); // what the person asked: a search's summary is written for it
      }
      personPrompt = typeof text === "string" && text.trim() ? Object.freeze({ v: 1, text: text.slice(0, 20_000), at: Date.now(), turnId: randomUUID() }) : null;
    },
    /**
     * The kit's credential detector over any JSON value: { removed, kinds }
     * (removed > 0: it holds a credential). Text the kit already redacted
     * (its placeholders) counts too: a credential was there.
     */
    findCredentials: (value) => {
      const r = kit.redactCredentialsIn(value);
      const kinds = [...(r.kinds ?? [])];
      let removed = r.removed ?? 0;
      const json = JSON.stringify(value);
      for (const ph of [kit.SECRET_LINE_PLACEHOLDER, kit.SECRET_VALUE_PLACEHOLDER, "[credential removed by Enclawed]"]) {
        if (typeof ph === "string" && ph && json.includes(ph)) {
          removed++;
          kinds.push("redacted-by-enclawed");
          break;
        }
      }
      return { removed, kinds };
    },
    /**
     * Enclawed's two-factor gate (security key, passkey, or the Enclaweder's code): resolves
     * when the person proved it, throws SecondFactorError otherwise; Enclawed audits each try.
     * `io`: { readCode, say } for an authenticator code and progress lines.
     */
    secondFactor: (purpose, detail, io = {}) => fw.assertSecondFactor(authContext(io), { purpose, detail, allowTicket: false }),
    /** What is enrolled for Enclawed's second factor (status for /factor and doctor). */
    factorStatus: () => fw.secondFactorStatus(authContext()),
    /** Which enrollment is used: Enclawed's own, or Enclawed Code's. */
    factorStore: factorStore.source,
    /** The Enclaweder, when one is connected and can check a code (null otherwise). */
    device: () => kit.deviceSecondFactor?.() ?? null,
    /**
     * The session start, through Enclawed's own check (adapterKit.activateSession, purpose
     * "session-start"): with an Enclaweder connected, the code it checks (and an enrolled key
     * or passkey first, as Enclawed asks); without one, a security key or passkey; with no
     * person (ccode -p), Enclawed's unlock ticket (enclawed auth unlock). Throws when refused.
     */
    activate: ({ detail, io = {}, headless = false } = {}) => {
      const device = kit.deviceSecondFactor?.() ?? null;
      return kit.activateSession({ ...authContext(io), interactive: !headless, deviceFactor: device }, { purpose: "session-start", bound: Boolean(device), allowTicket: headless, detail });
    },
    /** The kit's cleaning of a result before the model reads it. */
    post: (event) => engine.postAction(event),
    /** A record in Enclawed's audit log of something the person did (type: crowdcode.<type>). */
    record: (type, payload) => audit.append({ type: `crowdcode.${type}`, actor: HOST, level: "info", payload }),
    /** Put back the files the run's decided writes changed (see rollbackTargets). */
    rollback: (targets) => rollbackTargets({ fw, store, projectDir: realProject, targets }),
    sessionDir,
    /** End the session. `keepSessionDir`: a run did not finish (its journal is left for recovery). */
    async close({ keepSessionDir = false } = {}) {
      await engine.sessionEnd({ type: "session-end", actor, reason: "run-finished" }).catch(() => {});
      await holder.close().catch(() => {});
      await binding?.close().catch(() => {});
      await audit.close?.().catch(() => {});
      if (!keepSessionDir) {
        removeSession(sessionDir);
      }
    },
  };
}

/** Second factors Enclawed counts in a status: keys and passkeys, and authenticator apps (Enclawed 2.0.21). */
const countedFactors = (st) => st.credentials.length + (st.totp ?? []).filter((t) => t.counted).length;

/**
 * Where the person's second factor is enrolled: Enclawed's own store (enclawed auth enroll),
 * or else Enclawed Code's, so a passkey or key enrolled for Enclawed Code works here too,
 * under the relying party it was enrolled for. Enclawed's gate reads and checks it either way.
 * { stateDir, rpId, source } (stateDir null: Enclawed's default).
 */
export async function factorStoreOf(fw, env = process.env, choice = "auto") {
  const own = { stateDir: null, rpId: null, source: "enclawed" };
  let base = null;
  let ownHas = false;
  try {
    const st = await fw.secondFactorStatus({ env });
    ownHas = countedFactors(st) > 0;
    base = path.dirname(st.dir);
  } catch {
    // Enclawed's own store is unreadable: its gate will say so when asked
  }
  // A store in another Enclawed-based program's state folder, under the relying party it records.
  const at = async (stateDir, source) => {
    try {
      const rpId = JSON.parse(fs.readFileSync(path.join(stateDir, "auth", "factors.json"), "utf8")).rpId;
      const r = { stateDir, rpId: typeof rpId === "string" && rpId ? rpId : null, source };
      const st = await fw.secondFactorStatus({ env, stateDir, ...(r.rpId ? { rpId: r.rpId } : {}) });
      return { ...r, has: countedFactors(st) > 0 };
    } catch {
      return null;
    }
  };
  const code = base ? path.join(base, "claude-code") : null;
  if (choice === "enclawed") {
    return own;
  }
  if (choice === "enclawed-code") {
    const r = code ? await at(code, "enclawed-code") : null;
    return r ? { stateDir: r.stateDir, rpId: r.rpId, source: r.source } : { stateDir: code, rpId: null, source: "enclawed-code" };
  }
  if (choice && choice !== "auto") {
    const dir = path.resolve(choice.replace(/^~(?=\/|$)/, os.homedir()));
    const r = await at(dir, dir);
    return r ? { stateDir: r.stateDir, rpId: r.rpId, source: r.source } : { stateDir: dir, rpId: null, source: dir };
  }
  if (ownHas || !code) {
    return own;
  }
  const r = await at(code, "enclawed-code");
  return r?.has ? { stateDir: r.stateDir, rpId: r.rpId, source: r.source } : own;
}

/**
 * Undo the writes a run made, newest first, from what the engine recorded
 * when it decided each one (Decision.targets): a kept snapshot is restored
 * through the framework's restoreSnapshot, a file that did not exist is
 * removed, and a git-clean file gets its committed content back (read with
 * `git cat-file`, which runs no filter or hook). This is mechanics, not a
 * decision; DESIGN.md asks for an engine API that does it (and also covers
 * what contained runs wrote). The caller checks the result by comparing the
 * project's digest with the pre-run digest.
 */
export async function rollbackTargets({ fw, store, projectDir, targets }) {
  const problems = [];
  for (const t of [...targets].reverse()) {
    const p = t.realPath;
    try {
      if (t.prior === "absent") {
        fs.rmSync(p, { force: true });
      } else if (t.basis === "snapshot" && typeof t.snapshot === "string") {
        await fw.restoreSnapshot({ hash: t.snapshot, to: p, store, actor: HOST });
      } else if (t.basis === "git-clean" || /git/.test(String(t.basis))) {
        const rel = path.relative(projectDir, p);
        const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "cat-file", "blob", `HEAD:${rel}`], { cwd: projectDir, maxBuffer: 64 << 20 });
        if (r.status !== 0) {
          throw new Error(`git cat-file failed for ${rel}`);
        }
        fs.writeFileSync(p, r.stdout);
      } else {
        problems.push(`${p}: no way back recorded (basis ${t.basis})`);
      }
    } catch (err) {
      problems.push(`${p}: ${err.message}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * The session's Enclawed policy, layered by the kit (kit.layerPolicies): the
 * organization's managed policy (/etc/enclawed/policy.json, root-owned), then
 * the person's own (<config>/crowdcode/policy.json), tighten-only over the
 * managed one. Each file is an Enclawed policy document:
 *   { "enclawed": { "policy": { "allowedHosts": [...], ... } }, "crowdcode": { ... } }
 * Returns the kit's LayeredPolicy ({ policy, flavor, source, refused, ... }).
 */
export async function loadPolicy({ flavor = "open", configDir }) {
  const fw = await loadFramework();
  const kit = fw.adapterKit;
  const candidates = [
    ...(process.platform === "win32" ? [] : [{ kind: "managed", path: path.join(kit.SYSTEM_POLICY_DIR, "policy.json") }]),
    { kind: "user", path: path.join(configDir, "policy.json") },
  ];
  return kit.layerPolicies({ candidates, shellFlavor: flavor, names: { block: HOST } });
}

/**
 * Enclawed as the gate for CrowdCode™'s own network traffic (model servers,
 * near or far): when the policy lists allowed hosts (or enforces its
 * allowlists), the framework's egress guard is installed on fetch, and only
 * those hosts can be reached. The rule is Enclawed's; CrowdCode™ only installs
 * the guard. Returns the guard's uninstall function, or null when the policy
 * gates nothing.
 */
export async function gateNetwork(policy) {
  if (!hostsGated(policy)) {
    return null;
  }
  const fw = await loadFramework();
  return fw.installEgressGuard({ allowedHosts: policy.allowedHosts });
}

/**
 * Whether the policy limits the hosts CrowdCode™ may reach, and if so whether
 * `host` is one: Enclawed's own rule for network destinations ("enforced, or
 * any host listed"). Used for the SSH connections CrowdCode™ makes to start a
 * remote server, which do not go through fetch (DESIGN.md 8.13).
 */
export function hostsGated(policy) {
  return Boolean(policy?.enforceAllowlists || policy?.allowedHosts?.size > 0);
}
export function hostAllowed(policy, host) {
  return !hostsGated(policy) || policy.allowedHosts.has(String(host).toLowerCase());
}

/**
 * Roll back a run that never finished (its journal, lifecycle.mjs): what an
 * interrupted run gets, on the next start. A file is put back only while it
 * still holds what the run left in it; a file changed since (by the person,
 * say) is left alone and reported. Returns { restored, skipped, problems,
 * complete } (complete: the project is back to its state before the run).
 */
export async function recoverRun({ stateDir, journal }) {
  const projectDir = journal.project_dir;
  if (!projectDir || !fs.existsSync(projectDir)) {
    return { restored: 0, skipped: [], problems: [`project ${projectDir} is gone`], complete: false };
  }
  const { fw, store, audit } = await historyStoreOf(stateDir);
  try {
    const skipped = [];
    const targets = (journal.targets ?? []).filter((t) => {
      const after = journal.after?.[t.realPath];
      if (after === undefined || fileSha256(t.realPath) === after) {
        return true;
      }
      if (!skipped.includes(t.realPath)) {
        skipped.push(t.realPath);
      }
      return false;
    });
    const r = await rollbackTargets({ fw, store, projectDir, targets });
    const complete = stateDigest(await manifestOf(projectDir)) === journal.pre_state_sha256;
    return { restored: new Set(targets.map((t) => t.realPath)).size, skipped, problems: r.problems, complete };
  } finally {
    await audit.close?.().catch(() => {});
  }
}

/** The history store of a state directory (for `crowdcode history`). */
async function historyStoreOf(stateDir) {
  const fw = await loadFramework();
  const policy = fw.defaultOpenPolicy();
  // A restore is recorded in the same audit log as the run that kept the version.
  const audit = new fw.AuditLogger({ filePath: path.join(ensurePrivateDir(stateDir), "audit.jsonl") });
  fw.setRuntime(Object.freeze({ flavor: "open", policy, audit, restoreFetch: () => {}, fipsRequired: false, moduleDecisions: null }));
  return { fw, audit, store: new fw.HistoryStore({ dir: path.join(stateDir, "history"), limits: policy.history }) };
}

/**
 * The kept versions, newest first. The index is not authenticated, so a
 * restore never takes its path from it: the person names the target (--to).
 */
export async function listHistory(stateDir) {
  const { store } = await historyStoreOf(stateDir);
  return (await store.list()).slice().reverse();
}

/** Restore a kept version (full snapshot hash) to the path the person names. */
export async function restoreHistory(stateDir, hash, to) {
  const { fw, store, audit } = await historyStoreOf(stateDir);
  try {
    return await fw.restoreSnapshot({ hash, to: path.resolve(to), store, actor: HOST });
  } finally {
    await audit.close?.().catch(() => {});
  }
}
