// `ccode web`: the session of cli.mjs, shown in the web browser instead of the
// terminal. Everything the person does there goes the same way as in the terminal:
// messages, `?commands` and `/commands` into the session, answers to Enclawed's
// questions back to Enclawed, recordings and files as reads Enclawed decides.
//
// This module only connects the page (web-server.mjs, src/web/) to the session.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clean } from "./ui.mjs";
import { qrSvg, qrText } from "./qr.mjs";
import { advertise, checkOf, createDevices, createPairing, lanAddresses, loadOrCreateTls, pairingLink } from "./web-lan.mjs";
import { fixWords, createProcs } from "./web-procs.mjs";
import { checkFix, guiMode, menuWords, pageMessage } from "./fixes.mjs";
import { appAction, appInfo } from "./app-info.mjs";

/** A dialog's result for the page: its words name menu items, never a command to type (the receipt and report text stay as they are). */
export function pageWords(v, key = "") {
  if (typeof v === "string") {
    return ["json", "preview", "file", "project", "project_dir", "baseUrl", "logTail", "id", "runId", "url", "link"].includes(key) ? v : pageMessage(v).text;
  }
  if (Array.isArray(v)) {
    return v.map((x) => pageWords(x, key));
  }
  if (v && typeof v === "object" && !(key === "receipt")) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pageWords(x, k)]));
  }
  return v;
}

/**
 * The Windows sandbox's shared programs for a session's questions (shared-programs.mjs): the ones
 * no one decided on yet, and saving the person's choice through Enclawed. Off Windows: none.
 */
function sharedProgramsOf(env, platform = process.platform) {
  if (platform !== "win32") {
    return null;
  }
  return {
    async pending() {
      const sp = await import("./shared-programs.mjs");
      const r = await sp.listShared({ platform });
      return r.available ? r.objects.filter((o) => o.choice === null) : [];
    },
    async save(objects, choices) {
      const sp = await import("./shared-programs.mjs");
      return sp.saveShared(objects, choices, { env, platform });
    },
  };
}

/** Jobs that change this computer's protection: only from its own page, never a paired phone. */
const LOCAL_JOBS = ["enclaweder", "factor-add", "factor-scope", "factor-remove", "shared-objects"];
import { startWebServer } from "./web-server.mjs";
import { createHub, createWebInput, createWebUi } from "./web-ui.mjs";

/** Open `url` in the person's browser (best effort; the address is printed anyway). */
export function openBrowser(url, { platform = process.platform, env = process.env } = {}) {
  const wsl = platform === "linux" && (env.WSL_DISTRO_NAME || /microsoft/i.test(safeRead("/proc/version")));
  const [cmd, args] =
    platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : wsl ? ["cmd.exe", ["/c", "start", '""', url.replace(/&/g, "^&")]] : env.TERMUX_VERSION ? ["termux-open-url", [url]] : ["xdg-open", [url]];
  try {
    const child = execFile(cmd, args, { windowsHide: true }, () => {});
    child.on("error", () => {});
    child.unref?.();
  } catch {
    // no browser to open: the printed address is enough
  }
}

function safeRead(f) {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return "";
  }
}

/** A file name from the browser, safe in a folder: no path, no control characters, kept short. */
export function safeName(name) {
  const base = path.basename(String(name ?? "").replace(/\\/g, "/"));
  const s = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^\.+/, "_").slice(-120);
  return s || "file";
}

/**
 * The web front of one session. Starts the server at once (so the launch check can
 * already ask in the page); the session fills in the rest with attach().
 */
export async function createWebFront({ o, stdout, env = process.env }) {
  const hub = createHub();
  {
    // The page has a menu: a message that names a /command names its menu item instead.
    const emit = hub.emit.bind(hub);
    hub.emit = (type, data) => (["say", "note", "info", "error"].includes(type) && typeof data?.text === "string" ? emit(type, { ...data, text: menuWords(data.text) }) : emit(type, data));
  }
  if (guiMode(env)) {
    // The desktop app's page: a message that names a CrowdCode™ command shows a button that
    // runs the fix instead (fixes.mjs); the person never reads a command to type.
    const emit = hub.emit.bind(hub);
    hub.emit = (type, data) => {
      if (["say", "note", "info", "error", "procOut"].includes(type) && typeof data?.text === "string" && data.text && !(type === "procOut" && data.text.trimStart().startsWith("{"))) {
        const m = pageMessage(data.text, data.fixes ?? []);
        return emit(type, m.fixes.length ? { ...data, text: m.text, fixes: m.fixes } : data);
      }
      return emit(type, data);
    };
  }
  const input = createWebInput(hub);
  const token = randomBytes(24).toString("base64url");
  let session = null; // attach()
  let lock = null;
  let lan = null; // startLan(): the network listener, its devices and pairing
  const signedIn = new Set(); // devices signed in with Enclawed's second factor in this session
  // What CrowdCode™ writes for the person (servers starting, notes): the terminal and the page.
  const out = {
    isTTY: false,
    write(s) {
      stdout.write(s);
      const t = clean(String(s)).replace(/\r/g, "").trimEnd();
      if (t.trim()) {
        hub.emit("note", { text: t.replace(/^\s+/gm, "") });
      }
      return true;
    },
  };
  // CrowdCode™'s own commands (setup, models, doctor, …), run from the page.
  const procs = createProcs(hub, { env, cwd: o.project ? path.resolve(o.project) : process.cwd(), log: (t) => stdout.write(`  ${t}\n`) });
  const refuseLocked = () => {
    if (lock?.locked) {
      throw Object.assign(new Error("the session is locked"), { status: 423 });
    }
  };
  let exitAsked = false;
  const handlers = {
    // Only this computer's page may show a pairing code or manage the devices.
    localOnly: ["pairLink", "devices", "forgetDevice"],
    locked: () => Boolean(lock?.locked),
    async state(ctx = { local: true }, { waiting = false } = {}) {
      if (waiting) {
        return { locked: true, signin: true, factor: await lan.factorName() };
      }
      if (lock?.locked) {
        return { locked: true, factor: await lock.factorName() };
      }
      return { locked: false, phase: session ? "ready" : "starting", running: input.running, seq: hub.seq, gui: guiMode(env), ...(session ? await session.state() : {}) };
    },
    async send({ text, now = false }) {
      refuseLocked();
      session?.activity();
      const t = String(text ?? "").replace(/\r\n/g, "\n");
      if (!t.trim()) {
        return { ok: false };
      }
      hub.emit("you", { text: t.slice(0, 20_000) });
      input.push(t.trim(), { now: Boolean(now) });
      return { ok: true };
    },
    async answer({ qid, value }) {
      refuseLocked();
      session?.activity();
      return { ok: hub.answer(String(qid), value === null ? null : String(value ?? "")) };
    },
    async procRun({ cmd }) {
      refuseLocked();
      return { id: procs.run(String(cmd ?? "")) };
    },
    /** A fix button: an action id with checked arguments (fixes.mjs), never a command line. */
    async fixRun({ fix }) {
      refuseLocked();
      return { id: procs.run(fixWords(fix)) };
    },
    /** A menu dialog's long job (fixes.mjs actions with checked arguments), drawn as events in that dialog. */
    async job({ action, args = {}, tag = null }, ctx = { local: true }) {
      refuseLocked();
      const fix = checkFix({ action, args });
      if (!ctx.local && LOCAL_JOBS.includes(fix.action)) {
        throw Object.assign(new Error("only on the computer CrowdCode™ runs on"), { status: 403 });
      }
      return { id: procs.run(fixWords(fix), { tag }) };
    },
    /** What a menu dialog shows (app-info.mjs): the same functions as the terminal's commands, as data. */
    async info({ name }) {
      refuseLocked();
      return pageWords(await appInfo(String(name ?? ""), { env, project: o.project ? path.resolve(o.project) : process.cwd() }));
    },
    /** A change a menu dialog makes that needs no session (app-info.mjs appAction). */
    async act({ name, args = {} }) {
      refuseLocked();
      return pageWords(await appAction(String(name ?? ""), args && typeof args === "object" ? args : {}, { env }));
    },
    /** A menu dialog that needs this session (cli.mjs: the bodies of its /commands). */
    async dialog({ name, args = {} }) {
      refuseLocked();
      if (!session?.dialog) {
        throw Object.assign(new Error("the session is still starting"), { status: 409 });
      }
      session.activity?.();
      return pageWords(await session.dialog(String(name ?? ""), args && typeof args === "object" ? args : {}));
    },
    async procInput({ id, text }) {
      refuseLocked();
      procs.input(id, text);
      return { ok: true };
    },
    async procStop({ id }) {
      refuseLocked();
      procs.stop(id);
      return { ok: true };
    },
    async sendNow() {
      refuseLocked();
      input.onSendNow?.();
      return { ok: true };
    },
    async interrupt() {
      refuseLocked();
      session?.interrupt();
      return { ok: true };
    },
    async drop({ index }) {
      refuseLocked();
      input.drop(Number(index));
      return { ok: true };
    },
    async activity() {
      session?.activity();
      return { ok: true };
    },
    async voice(buffer, type) {
      refuseLocked();
      if (!session) {
        throw Object.assign(new Error("the session is still starting"), { status: 409 });
      }
      return session.voice(buffer, type);
    },
    async upload(name, buffer) {
      refuseLocked();
      if (!session) {
        throw Object.assign(new Error("the session is still starting"), { status: 409 });
      }
      return session.upload(safeName(name), buffer);
    },
    async lock() {
      return { ok: (await session?.lockNow()) ?? false };
    },
    async unlock({ code = "" }, ctx = { local: true }, { waiting = false } = {}) {
      if (waiting) {
        // A paired device signs in: Enclawed's second factor, as for unlocking.
        try {
          await lan.unlock({ readCode: async () => String(code ?? ""), say: () => {} });
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err).split("\n")[0].slice(0, 200) };
        }
        signedIn.add(ctx.id);
        hub.emit("note", { text: `${ctx.name} signed in from the network.` });
        return { ok: true };
      }
      if (!lock?.locked) {
        return { ok: true };
      }
      return lock.unlock(String(code ?? ""));
    },
    /** The QR code that pairs a phone (valid 10 minutes, until used). */
    async pairLink() {
      if (!lan) {
        throw Object.assign(new Error("phones can connect only when CrowdCode™ was started for them (Allow phones in the CrowdCode™ app, or ccode web --lan)"), { status: 409 });
      }
      const token = lan.devices.issue("phone (QR code)", { pendingMs: 10 * 60_000 });
      const link = pairingLink({ url: lan.url, token, fp: lan.fp, name: lan.name });
      // A phone without the app (an iPhone): the same pairing, straight in its browser.
      const browser = `${lan.url}/?t=${encodeURIComponent(token)}`;
      const svg = (t) => `data:image/svg+xml;base64,${Buffer.from(qrSvg(t)).toString("base64")}`;
      return { link, svg: svg(link), browser, browserSvg: svg(browser), check: checkOf(lan.fp), name: lan.name, url: lan.url };
    },
    async devices() {
      return { devices: lan ? lan.devices.list() : [], lan: Boolean(lan) };
    },
    async forgetDevice({ id }) {
      signedIn.delete(String(id));
      return { ok: lan ? lan.devices.forget(String(id)) : false };
    },
    async exit() {
      refuseLocked();
      exitAsked = true;
      input.push("/exit");
      // A command the page runs (setup before any model is set up) holds the session until it
      // ends: stop it too, or /exit waits behind it forever.
      procs.stopAll();
      return { ok: true };
    },
  };
  const server = await startWebServer({ hub, handlers, token, host: o.host ?? "127.0.0.1", port: o.port ? Number(o.port) : 0, log: (t) => stdout.write(`${t}\n`) });
  stdout.write(`\n  CrowdCode™ in your browser: ${server.url}\n  (this address carries this session's secret: share it with no one; Ctrl+C here closes the session)\n\n`);
  if (o.open !== false) {
    openBrowser(server.url, { env });
  }
  const front = {
    hub,
    input,
    procs,
    /** The page asked to close the session (before the session reads its /exit). */
    get exitAsked() {
      return exitAsked;
    },
    out,
    server,
    ui: ({ report }) => createWebUi({ hub, report, shared: sharedProgramsOf(env) }),
    /** Enclawed's second factor asks for a code: in the page. */
    factorIo: (ui) => ({ readCode: async (p) => String((await hub.ask("code", { prompt: clean(p).trim() })) ?? ""), say: (l) => ui.info(l) }),
    /** The session's question(): a line of text from the page. */
    question: Object.assign(async (p) => hub.ask("text", { prompt: clean(p).trim() }), {
      take: () => input.take(),
      sendNow: () => input.sendNow(),
      requeue: () => input.requeue(),
    }),
    /** A message in the page; `fixes`: actions it offers as buttons (fixes.mjs). */
    say: (t, fixes = null) => hub.emit("say", { text: clean(t), ...(fixes?.length ? { fixes } : {}) }),
    hello: (data) => hub.emit("hello", data),
    attach(s) {
      session = s;
      input.onSendNow = () => s.sendNow();
    },
    /**
     * The screen lock in the page: the page shows its animation; the server stops
     * sending the session (events, state) until Enclawed's second factor (purpose
     * "unlock") is given. A code is typed in the lock screen; a passkey or security
     * key is asked for by Enclawed on this computer.
     */
    createLock({ unlock, factorName, onLock, onUnlock }) {
      let locked = false;
      lock = {
        get locked() {
          return locked;
        },
        factorName,
        lock() {
          if (locked) {
            return;
          }
          locked = true;
          hub.emit("lock", {});
          hub.disconnectAll();
          onLock();
        },
        async unlock(code) {
          try {
            await unlock({ readCode: async () => code, say: () => {} });
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err).split("\n")[0].slice(0, 200) };
          }
          locked = false;
          onUnlock();
          hub.emit("unlock", {});
          return { ok: true };
        },
      };
      return lock;
    },
    /**
     * Phones and other computers on this network (--lan): HTTPS with this computer's own
     * certificate, paired devices, the announcement, and sign-in with Enclawed's second
     * factor (`unlock`, as the screen lock's). Returns { url, fp, name, link }.
     */
    async startLan({ stateDir, unlock, factorName, project = "CrowdCode™", version = "", port = 7443 }) {
      const tls = loadOrCreateTls(stateDir);
      const devices = createDevices(stateDir);
      const name = `${path.basename(project)} on ${os.hostname()}`.slice(0, 60);
      const ips = lanAddresses();
      const pairing = createPairing({
        devices,
        name,
        fp: tls.fp,
        onCode: (r) => {
          hub.emit("pair", { ...r, localOnly: true });
          stdout.write(`\n  ${r.device} asks to connect. Code: ${r.code.slice(0, 3)} ${r.code.slice(3)}   Check: ${r.check}\n\n`);
        },
        onDone: (r) => hub.emit("paired", { rid: r.rid, paired: r.paired, device: r.device ?? null, localOnly: true }),
      });
      const remote = {
        cookie: "crowdcode_device",
        identify: (secret) => {
          const d = devices.check(secret);
          return d ? { ...d, local: false } : null;
        },
        signedIn: (ctx) => signedIn.has(ctx.id),
        open: {
          "pair/request": (json, ip) => pairing.request(json, ip),
          "pair/confirm": (json) => pairing.confirm(json),
        },
      };
      let net;
      try {
        net = await startWebServer({ hub, handlers, token: null, host: "0.0.0.0", port, tls, remote, allowedHosts: [...ips, `${os.hostname()}.local`, os.hostname()], log: (t) => stdout.write(`${t}\n`) });
      } catch (err) {
        if (err.code !== "EADDRINUSE") {
          throw err;
        }
        net = await startWebServer({ hub, handlers, token: null, host: "0.0.0.0", port: 0, tls, remote, allowedHosts: [...ips, `${os.hostname()}.local`, os.hostname()], log: (t) => stdout.write(`${t}\n`) });
      }
      const url = `https://${ips[0] ?? `${os.hostname()}.local`}:${net.port}`;
      const announced = advertise({ instance: name, port: net.port, txt: { v: version, n: name, fp: tls.fp, p: net.port }, addresses: ips, log: (t) => stdout.write(`  ${t}\n`) });
      lan = { url, fp: tls.fp, name, devices, unlock, factorName, server: net, announced };
      const link = pairingLink({ url, token: devices.issue("phone (QR code)", { pendingMs: 10 * 60_000 }), fp: tls.fp, name });
      stdout.write(`\n  Phones on this network: open the CrowdCode™ app and tap "Find computers", or scan:\n\n${qrText(link).replace(/^/gm, "  ")}\n\n  ${url}   check: ${checkOf(tls.fp)}\n${ips.length ? "" : "  (no network address found: is this computer on a network?)\n"}\n`);
      return { url, fp: tls.fp, name, link };
    },
    async close() {
      lan?.announced.stop();
      await lan?.server.close();
      procs.stopAll();
      input.close();
      hub.closeAll();
      hub.emit("closed", {});
      await new Promise((r) => setTimeout(r, 200));
      await server.close();
    },
  };
  return front;
}

/** A recording from the page (16 kHz mono WAV, made by the page) into a file of the session's. */
export function saveVoice(dir, buffer) {
  const f = path.join(dir, `voice-${Date.now()}.wav`);
  fs.writeFileSync(f, buffer, { mode: 0o600 });
  return f;
}

/** A file the person added in the page (button, drop or paste): kept in the session's folder. */
export function saveUpload(dir, name, buffer) {
  const d = path.join(dir, "added");
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  let f = path.join(d, name);
  for (let i = 2; fs.existsSync(f); i++) {
    const ext = path.extname(name);
    f = path.join(d, `${path.basename(name, ext)}-${i}${ext}`);
  }
  fs.writeFileSync(f, buffer, { mode: 0o600 });
  return f;
}

export const tmpDir = () => os.tmpdir();
