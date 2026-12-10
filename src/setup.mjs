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

export async function runSetup({ env = process.env, stdin = process.stdin, stdout = process.stdout, answers = null, hardware = null, runtimes = null } = {}) {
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
    const one = async (role) => {
      const coder = role === "coder";
      const port = coder ? 8000 : 8001;
      const pick = await choose(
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
        let hw = hardware ?? (await detectHardware());
        say(`\nThis computer: ${describeHardware(hw)}`);
        const used = hw.gpus.reduce((a, g) => a + g.usedGb, 0);
        // Unified memory (DGX Spark): what is in use is the system's own, not another program's GPU share.
        if (hw.gpus.length && !hw.unified && used > 1 && (await yes(`${used.toFixed(0)} GB of GPU memory is in use now. Do other programs use this GPU too (keep room for them)?`, true))) {
          hw = { ...hw, gpus: hw.gpus.map((g) => ({ ...g, totalGb: Math.max(0, g.totalGb - g.usedGb - 1) })) };
        }
        const engines = runtimes ?? (await mc.detectEngines(env));
        say(`Runtimes here: ${Object.entries(engines).map(([k, v]) => `${ENGINE_NAMES[k]} ${v ? "yes" : "no"}`).join(", ")}`);
        const { list } = await mc.rankedModels({ env, hw, engines });
        const mine = list.filter((x) => (coder ? x.m.role !== "media" : x.m.role === "media") && (x.have || (x.s.score ?? 0) >= 40)).slice(0, 9);
        say(`\n${mc.HEADER(true)}`);
        mine.forEach((x, i) => say(mc.row(x.m, x.s, { have: x.have, n: i + 1 })));
        say("  (✓ already downloaded. Score: how well it runs here. Any other model: type its Hugging Face id, like Qwen/Qwen3-8B)");
        for (;;) {
          const a = (await ask(`Which model? [1]: `)).trim() || "1";
          try {
            const r = await mc.getAndUse(a, { env, stdout, ask: (q) => yes(q.replace(/ \[y\/N\] $/, ""), false), list: mine, media: !coder, apply: false, hardware: hw, runtimes: engines });
            if (!r) {
              continue;
            }
            const s = { name: role, ...(coder ? {} : { role: "media" }) };
            mc.configureServer(s, r.model, { role: coder ? "coder" : "media", score: r.s, entry: r.m, engine: r.engine, hw, bin: typeof engines[r.engine] === "string" ? engines[r.engine] : null });
            if (!coder && r.engine === "vllm") {
              s.args = ["--enforce-eager"];
            }
            say(`OK: ${r.m.id} on this computer with ${ENGINE_NAMES[r.engine]} (${r.s.how}, ${Math.round((r.s.ctx ?? 0) / 1024)}k context). CrowdCode™ starts it when it opens and stops it when it closes.`);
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

    const coder = await one("coder");
    if (coder) {
      servers.push(coder);
    }
    say("");
    if (await yes("Add a model that understands pasted screenshots, photos, voice notes and videos?", false)) {
      const media = await one("media");
      if (media) {
        servers.push(media);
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

    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const file = path.join(configDir, "config.json");
    let doc = {};
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      doc = {};
    }
    doc.servers = servers;
    writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
    say("");
    say(`Saved ${file}${policyNote ? ` and ${policyNote.file}` : ""}.`);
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
