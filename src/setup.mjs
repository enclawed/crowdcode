// `ccode setup`: where the models run, asked in plain words, written to
// <config>/crowdcode/config.json (the servers) and policy.json (the hosts
// Enclawed lets CrowdCode™ reach). Nothing to hand-edit; run it again to change
// anything. Each answer is checked as it is given (a model directory has a
// config.json, an SSH login works without a password, an address answers).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { writeFileAtomic } from "./lifecycle.mjs";
import { configDirOf, loadServers } from "./servers.mjs";

const LOOPBACK = ["127.0.0.1", "::1", "localhost"];
/** Hosts most coding work needs (package indexes, source hosting), offered as one choice. */
export const COMMON_HOSTS = ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com", "crates.io", "static.crates.io", "proxy.golang.org"];

/** Model directories found in the usual places (a directory with a config.json). */
export function findModels(home = os.homedir()) {
  const roots = [path.join(home, "crowdcode-vllm", "models"), path.join(home, "models"), path.join(home, ".local", "share", "crowdcode", "models")];
  const out = [];
  for (const r of roots) {
    let names = [];
    try {
      names = fs.readdirSync(r);
    } catch {
      continue;
    }
    for (const n of names) {
      if (fs.existsSync(path.join(r, n, "config.json"))) {
        out.push(path.join(r, n));
      }
    }
  }
  return out;
}

/** vLLM programs found in the usual places. */
export function findVllm(home = os.homedir(), env = process.env) {
  const found = [path.join(home, "crowdcode-vllm", ".venv", "bin", "vllm"), path.join(home, ".local", "bin", "vllm")].filter((p) => fs.existsSync(p));
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, "vllm");
    if (dir && fs.existsSync(p) && !found.includes(p)) {
      found.push(p);
    }
  }
  return found;
}

/** A URL as people type it, as an OpenAI-compatible base URL: gpu.lan:8000 -> http://gpu.lan:8000/v1. */
export function normalizeUrl(text) {
  let t = String(text).trim();
  if (!/^https?:\/\//i.test(t)) {
    t = `http://${t}`;
  }
  const u = new URL(t);
  if (!u.pathname.replace(/\/+$/, "")) {
    u.pathname = "/v1";
  }
  return u.href.replace(/\/+$/, "");
}

const sshTest = (target, command = "true") => spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", target, command], { encoding: "utf8", timeout: 20_000 });

/** Merge hosts into the person's Enclawed policy document, keeping everything else in it. */
export function allowHosts(configDir, hosts) {
  const file = path.join(configDir, "policy.json");
  let doc = {};
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    doc = {};
  }
  doc.enclawed ??= {};
  doc.enclawed.policy ??= {};
  const have = new Set(doc.enclawed.policy.allowedHosts ?? []);
  for (const h of hosts) {
    have.add(String(h).toLowerCase());
  }
  doc.enclawed.policy.allowedHosts = [...have];
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  return { file, hosts: doc.enclawed.policy.allowedHosts };
}

export async function runSetup({ env = process.env, stdin = process.stdin, stdout = process.stdout, answers = null, hardware = null, runtimes = null, detect = null } = {}) {
  const rl = answers ? null : readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
  const queue = answers ? [...answers] : null;
  const ask = (q) =>
    queue
      ? queue.length
        ? (stdout.write(`${q}${queue[0]}\n`), Promise.resolve(queue.shift()))
        : Promise.reject(new Error(`setup asked more than it was given answers for: ${q}`))
      : new Promise((res) => rl.question(q, (a) => res(a)));
  const yes = async (q, dflt) => {
    const a = (await ask(`${q} [${dflt ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
    return a === "" ? dflt : a.startsWith("y");
  };
  const choose = async (q, options, dflt = 1) => {
    stdout.write(`\n${q}\n`);
    options.forEach((o, i) => stdout.write(`  ${i + 1}) ${o}\n`));
    for (;;) {
      const a = (await ask(`Choose [${dflt}]: `)).trim();
      const n = a === "" ? dflt : Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        return n;
      }
      stdout.write(`  Please type a number from 1 to ${options.length}.\n`);
    }
  };
  const say = (t = "") => stdout.write(`${t}\n`);
  const configDir = configDirOf(env);
  const hosts = new Set();
  try {
    say("Enclawed CrowdCode™ setup");
    say("");
    say("CrowdCode™ talks to a model server: the program that runs the AI model.");
    say("This setup writes where it runs; run `ccode setup` again any time to change it.");
    let existing = [];
    try {
      existing = loadServers(env);
    } catch {
      existing = [];
    }
    if (existing.length) {
      say(`\nNow configured: ${existing.map((s) => `${s.name} (${s.kind === "url" ? s.baseUrl : s.kind === "ssh" ? `${s.ssh}` : "this computer"})`).join(", ")}.`);
    }

    const servers = [];
    const shortNameOf = (id) => String(id).split("/").pop();
    let wantMedia = false;
    /** What the chosen coding model reads besides text (catalog `reads`), when it is known. */
    let coderReads = null;
    // GPU memory the coding model takes on this computer: the media model must fit next to it.
    let coderGb = 0;
    const one = async (role, forced = null) => {
      const coder = role === "coder";
      const port = coder ? 8000 : 8001;
      const pick = forced ?? await choose(
        coder ? "Where should the coding model run?" : "Where should the image, audio and video model run?",
        [
          "On this computer (CrowdCode™ shows the models that fit it, and downloads the one you pick)",
          "On another computer I can log in to with SSH (in my network, or on the internet)",
          "On a server that is already running, at an address I know",
          coder ? "Nowhere special: CrowdCode™ finds Ollama, llama.cpp or vLLM already running here" : "No such model for now",
        ],
      );
      if (pick === 4) {
        return null;
      }
      const tune = async (s) => {
        const shared = await yes("Do other programs use this GPU too?", true);
        s.env = coder ? { GPU_UTIL: shared ? "0.55" : "0.90" } : { LORA: "0", KV_CACHE: "4G", MAX_MODEL_LEN: "12288" };
        if (coder && (await yes("Save GPU memory with FP8 (recommended for 32B models on GPUs under 80 GB)?", true))) {
          s.env.QUANTIZE = "fp8";
        }
        if (!coder) {
          s.args = ["--enforce-eager"];
        }
      };
      if (pick === 1) {
        // The models that fit this computer, scored; the person picks one, CrowdCode™ gets it.
        const mc = await import("./models-command.mjs");
        const { describeHardware, detectHardware } = await import("./hardware.mjs");
        const { ENGINE_NAMES } = await import("./catalog.mjs");
        const detectHw = detect ?? (() => detectHardware());
        let hw = hardware ?? (await detectHw());
        // No NVIDIA GPU seen where one may be (Linux, WSL, Windows): ask for nvidia-smi instead
        // of assuming there is none (it may live outside PATH).
        if (!hardware && process.platform !== "darwin" && !["nvidia", "amd", "apple"].includes(hw.accelerator)) {
          const { trySmiPath } = await import("./setup-core.mjs");
          for (;;) {
            const given = (await ask("\nNo NVIDIA GPU was found. If this computer has one, type the path to nvidia-smi (Enter: continue without a GPU): ")).trim();
            if (!given) {
              break;
            }
            const r = await trySmiPath(given, { env });
            if (!r.ok) {
              say(`  ${r.reason}. Try again, or press Enter to continue without.`);
              continue;
            }
            say(`  Found: ${r.names.join(", ")}. CrowdCode™ uses this nvidia-smi from now on.`);
            hw = await detectHw();
            break;
          }
        }
        say(`\nThis computer: ${describeHardware(hw)}`);
        const used = hw.gpus.reduce((a, g) => a + g.usedGb, 0);
        // Unified memory (DGX Spark): what is in use is the system's own, not another program's GPU share.
        if (hw.gpus.length && !hw.unified && used > 1 && (await yes(`${used.toFixed(0)} GB of GPU memory is in use now. Do other programs use this GPU too (keep room for them)?`, true))) {
          hw = { ...hw, gpus: hw.gpus.map((g) => ({ ...g, totalGb: Math.max(0, g.totalGb - g.usedGb - 1) })) };
        }
        if (!coder && coderGb > 0 && hw.gpus.length) {
          // The coding model runs on the same GPU: the media model gets what it leaves.
          const gpus = hw.gpus.map((g) => ({ ...g }));
          const big = gpus.reduce((a, b) => (b.totalGb > a.totalGb ? b : a));
          big.totalGb = Math.max(0, big.totalGb - coderGb);
          hw = { ...hw, gpus };
        }
        const engines = runtimes ?? (await mc.detectEngines(env));
        say(`Runtimes here: ${Object.entries(engines).map(([k, v]) => `${ENGINE_NAMES[k]} ${v ? "yes" : "no"}`).join(", ")}`);
        const { list } = await mc.rankedModels({ env, hw, engines });
        let mine = list.filter((x) => (coder ? x.m.role !== "media" : x.m.role === "media") && ((x.have && (x.s.score ?? 0) > 0) || (x.s.score ?? 0) >= 40)).slice(0, 9);
        if (!mine.length) {
          // Nothing runs well here: the ones that run at all, said plainly, or a way out.
          const slow = list.filter((x) => (coder ? x.m.role !== "media" : x.m.role === "media") && (x.s.score ?? 0) > 0).slice(0, 3);
          const free = hw.gpus.length ? `${Math.max(0, ...hw.gpus.map((g) => g.totalGb)).toFixed(0)} GB of GPU memory${!coder && coderGb ? " left next to the coding model" : ""}` : `${Math.round(hw.ramGb ?? 0)} GB of memory and no GPU`;
          say(`\nNo ${coder ? "coding" : "image, audio and video"} model runs well on this computer (${free}).`);
          const options = [
            ...(slow.length ? [`Show the ${slow.length === 1 ? "one" : `${slow.length}`} that run${slow.length === 1 ? "s" : ""} here, slowly`] : []),
            "Run it on another computer instead (SSH, or a server address)",
            coder ? "Stop here; set up the models later" : "No such model: CrowdCode™ will not read pasted pictures, sound or video",
          ];
          const c = await choose("What now?", options);
          if (slow.length && c === 1) {
            mine = slow;
          } else if (c === options.length) {
            return null;
          } else {
            const where = await choose(coder ? "Where should the coding model run?" : "Where should the image, audio and video model run?", ["On another computer I can log in to with SSH", "On a server that is already running, at an address I know"]);
            return one(role, where + 1);
          }
        }
        say(`\n${mc.HEADER(true)}`);
        mine.forEach((x, i) => say(mc.row(x.m, x.s, { have: x.have, n: i + 1 })));
        say("  (✓ already downloaded. Score: how well it runs here. Any other model: type its Hugging Face id, like Qwen/Qwen3-8B)");
        if (coder && wantMedia) {
          const seeing = mine.filter((x) => x.m.reads?.length).map((x) => shortNameOf(x.m.id));
          say(seeing.length ? `  Models marked "reads image" see pasted pictures themselves (${seeing.join(", ")}); with any other, a second model reads them.` : "  None of these reads pictures itself: a second model reads what you paste.");
        }
        for (let tries = 0; ; tries++) {
          if (tries >= 5) {
            say("  No model was chosen; leaving this step (run setup again any time).");
            return null;
          }
          const a = (await ask(`Which model? [1]${coder ? "" : ", or 0 for none"}: `)).trim() || "1";
          if (!coder && a === "0") {
            return null;
          }
          try {
            const r = await mc.getAndUse(a, { env, stdout, ask: (q) => yes(q.replace(/ \[y\/N\] $/, ""), false), list: mine, media: !coder, apply: false, hardware: hw, runtimes: engines });
            if (!r) {
              continue;
            }
            if (coder) {
              coderReads = r.m?.reads ?? [];
              coderGb = r.s?.where === "gpu" ? (r.s.weightsGb ?? 0) + Math.min(4, (r.s.ctx ?? 0) / 8192) + 1 : 0;
            }
            const s = { name: role, ...(coder ? {} : { role: "media" }) };
            mc.configureServer(s, r.model, { role: coder ? "coder" : "media", score: r.s, entry: r.m, engine: r.engine, hw, bin: typeof engines[r.engine] === "string" ? engines[r.engine] : null });
            if (!coder && r.engine === "vllm") {
              s.args = ["--enforce-eager"];
            }
            say(`OK: ${r.m.id} on this computer with ${ENGINE_NAMES[r.engine]}${mc.planDetail(r.s)}. CrowdCode™ starts it when it opens and stops it when it closes.`);
            if (r.engine === "ollama") {
              hosts.add("registry.ollama.ai");
            }
            return s;
          } catch (err) {
            say(`  ${err.message}`);
          }
        }
      }
      if (pick === 2) {
        let target = "";
        for (;;) {
          target = (await ask("Its SSH address (user@computer, e.g. me@gpu-box.lan): ")).trim();
          if (!/^[\w.@-]+$/.test(target) || target.startsWith("-")) {
            say("  That doesn't look like user@computer. Try again.");
            continue;
          }
          say(`  Checking that ${target} lets CrowdCode™ in with an SSH key...`);
          const r = sshTest(target);
          if (r.status === 0) {
            say("  It does.");
            break;
          }
          say("  It doesn't yet. CrowdCode™ logs in with an SSH key, never a password. To set one up:");
          say("    ssh-keygen -t ed25519        (only if you have no key yet; press Enter at each question)");
          say(`    ssh-copy-id ${target}`);
          if (await yes("Continue anyway (and fix it later)?", false)) {
            break;
          }
        }
        const vllm = (await ask("Path to vllm on that computer (Enter for vllm): ")).trim() || "vllm";
        const model = (await ask("Model folder on that computer (e.g. ~/models/Qwen2.5-Coder-32B-Instruct): ")).trim();
        const check = sshTest(target, `test -f ${model.replace(/[^\w./~-]/g, "")}/config.json && echo ok`);
        if (!String(check.stdout).includes("ok")) {
          say("  (Couldn't find a config.json there; check the folder before the first start.)");
        }
        const s = { name: role, ...(coder ? {} : { role: "media" }), ssh: target, model, vllm, port };
        await tune(s);
        hosts.add(target.split("@").pop());
        say(`OK: CrowdCode™ will start it on ${target} and reach it through an encrypted SSH tunnel; nothing is opened on the network.`);
        return s;
      }
      // pick === 3: an address
      for (;;) {
        let url;
        try {
          url = normalizeUrl(await ask("Its address (e.g. http://gpu-box.lan:8000/v1): "));
        } catch {
          say("  That isn't an address. Try again.");
          continue;
        }
        const s = { name: role, ...(coder ? {} : { role: "media" }), url };
        if (await yes("Does it need an API key?", false)) {
          const name = (await ask("Name of the environment variable that will hold it (Enter for CROWDCODE_API_KEY): ")).trim() || "CROWDCODE_API_KEY";
          s.apiKeyEnv = name;
          say(`  Put the key in your shell's start file, not in CrowdCode™'s: export ${name}=...`);
        }
        let reached = false;
        try {
          const r = await fetch(`${url}/models`, { signal: AbortSignal.timeout(5000), headers: s.apiKeyEnv && env[s.apiKeyEnv] ? { authorization: `Bearer ${env[s.apiKeyEnv]}` } : {} });
          reached = r.ok;
        } catch {
          reached = false;
        }
        say(reached ? "  It answers." : "  It doesn't answer right now (it may be off).");
        if (url.startsWith("http://") && !LOOPBACK.includes(new URL(url).hostname)) {
          say("  Note: http:// is not encrypted. Inside a trusted network that may be fine; over the internet prefer https:// or option 2 (SSH).");
        }
        if (reached || (await yes("Keep this address anyway?", true))) {
          hosts.add(new URL(url).hostname);
          return s;
        }
      }
    };

    // Enclawed's hardware key: found (on WSL too, when only Windows has it), passed into WSL with
    // the person's yes, its status shown, and whether to require it asked.
    let enclawederFound = false;
    // CROWDCODE_NO_HARDWARE_ROOT (tests): sessions never bind the device, so setup does not look for it either.
    if (!answers) {
      if (!env.CROWDCODE_NO_HARDWARE_ROOT) {
        try {
          const { enclawederStep } = await import("./enclaweder.mjs");
          const { loadFramework } = await import("./enclawed.mjs");
          enclawederFound = (await enclawederStep({ fw: await loadFramework(), yes, say, configDir: configDirOf(env) })).connected;
        } catch (err) {
          say(`Enclaweder: not checked (${err.message})`);
        }
      }
      // The second factor: a passkey (recommended) and optionally a FIDO2 security key.
      try {
        const { factorStep } = await import("./second-factor.mjs");
        const { readCodeFor } = await import("./secret-input.mjs");
        await factorStep({ env, yes, say, readCode: (p) => readCodeFor(`  ${p.trim()} `, { input: stdin, output: stdout, plain: (q) => ask(q) }), enclaweder: enclawederFound });
      } catch (err) {
        say(`Second factor: not set up (${err.message})`);
      }
      // Windows: the programs that share an object with every sandbox, a y/n each (shared-programs.mjs).
      try {
        const { sharedProgramsTerminal } = await import("./shared-programs.mjs");
        const { readCodeFor } = await import("./secret-input.mjs");
        await sharedProgramsTerminal({ env, yes, say, io: { readCode: (p) => readCodeFor(`  ${p.trim()} `, { input: stdin, output: stdout, plain: (q) => ask(q) }) } });
      } catch (err) {
        say(`Windows sandbox: shared programs not decided (${err.message}); a contained command asks when it meets one.`);
      }
    }

    // Asked before any model is listed: the answer decides which coding models suit, and whether
    // a second model (for what the coding model cannot read) is set up after it.
    say("");
    wantMedia = await yes("Should CrowdCode™ understand screenshots, photos, voice notes and videos you paste?", false);
    const coder = await one("coder");
    if (coder) {
      servers.push(coder);
    }
    if (wantMedia) {
      const { mediaMissing } = await import("./setup-core.mjs");
      const missing = mediaMissing(coderReads);
      if (missing.length) {
        say("");
        say(coderReads?.length ? `The coding model reads ${coderReads.join(" and ")} itself. A second model reads the rest (${missing.join(", ")}):` : "A second model reads what you paste (images, sound and video) for the coding model:");
        const media = await one("media");
        if (media) {
          servers.push(media);
        }
      } else {
        say("The coding model reads images, sound and video itself: no second model needed.");
      }
    }

    // Enclawed decides which computers CrowdCode™ may reach.
    let policyNote = null;
    if (hosts.size) {
      say("");
      say("Enclawed decides which computers CrowdCode™ may connect to.");
      say(`CrowdCode™ needs: ${[...hosts].join(", ")} (and this computer).`);
      if (await yes("Allow those?", true)) {
        const list = [...LOOPBACK, ...hosts];
        say("Once a list exists, Enclawed lets the agent's own downloads reach only listed hosts too.");
        if (await yes("Also allow the usual code and package hosts (npm, PyPI, GitHub, crates.io, Go modules)?", true)) {
          list.push(...COMMON_HOSTS);
        }
        policyNote = allowHosts(configDir, list);
      } else {
        say("Not allowed: CrowdCode™ will be refused when it tries to reach them.");
      }
    }

    // Written, then read back as a session reads it (setup-core.mjs).
    const { writeServersConfig } = await import("./setup-core.mjs");
    const { file } = writeServersConfig(configDir, servers, { env });
    say("");
    say(`Saved ${file}${policyNote ? ` and ${policyNote.file}` : ""}.`);
    // Dictation and voice notes: a small speech model of its own, when pasted sound was asked for.
    if (wantMedia && !answers && servers.some((s) => s.kind === "local")) {
      try {
        const { voiceStep } = await import("./voice-setup.mjs");
        const v = await voiceStep({ env, yes, say });
        say(v.text);
      } catch (err) {
        say(`dictation: not set up (${err.message})`);
      }
    }
    if (env.CROWDCODE_FROM_PAGE) {
      say(servers.length ? "Done. The model servers are listed under Model servers in the menu." : "Done: CrowdCode™ uses a model server it finds running here.");
    } else {
      say(servers.length ? "Start CrowdCode™ with: ccode   (`ccode servers` shows the model servers)" : "Start CrowdCode™ with: ccode   (it finds a running model server by itself)");
    }
    return 0;
  } finally {
    rl?.close();
  }
}
