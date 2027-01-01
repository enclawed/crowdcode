// Command-line options. Sensible defaults: no setup beyond a running local
// model server (auto-detected).

export const USAGE = `Enclawed CrowdCode™: a coding agent on local models, every tool call decided by Enclawed.

usage (ccode is the short name of crowdcode):
  crowdcode [options] [task...]        interactive session (a task argument starts it)
  crowdcode -p TASK [options]          one task, no person (Enclawed denies what would ask)
  crowdcode web [options]              the same session in your web browser (opens it);
                                       --port N, --no-open (print the address only),
                                       --lan (also from your phone or other computers)

attachments (documents, screenshots, photos, audio, video):
  paste with Ctrl+V or Alt+V (or type /paste): a screenshot or copied files
  drop a file into the terminal, or name it: @path (any file), or a bare
  absolute path to an image, audio, video, PDF, Office/OpenDocument or HTML file
  --attach FILE (repeatable) adds a file to the first task (also with -p)
  crowdcode models [--all]             open models, scored for this computer (fit, context,
                                       speed, whether it can be fine-tuned here)
  crowdcode models search QUERY        any model on Hugging Face, scored the same way
  crowdcode models info ID             one model in detail
  crowdcode models download ID [--to DIR]   download it (resumes; checksums verified)
  crowdcode models use ID|FOLDER [--media] [--yes]
                                       make it the coding (or media) model; downloads it
                                       first. In a session: /model switches without leaving
  crowdcode install vllm|llama.cpp|airllm|ollama|trainer
                                       install a model runtime in CrowdCode™'s own folder
                                       (Ollama: the command to install it system-wide;
                                       trainer: the training environment ccode train uses)
  crowdcode approvals [forget ID|all]   your "always" answers to Enclawed's questions
  crowdcode models served [--base-url URL] [--digest]
                                       what the running server offers, and whether it can
                                       be fine-tuned (--digest: pin the base weights' digest)
  crowdcode adapters [list]            the LoRA adapters vLLM serves (one per fine-tuning round)
  crowdcode adapters load DIR          load DIR as the next round's adapter (no restart)
  crowdcode bench [--suite v1|v2] [--tasks a,b] [--repeat N] [--model ID]
                                       does the model solve real coding tasks? v2: realistic projects,
                                       of every kind of work; each runs headless, contained, judged by hidden tests
                                       (bench history: compare models and fine-tuning rounds)
  crowdcode doctor                     check that everything CrowdCode™ needs is in place,
                                       and what to do when it is not (changes nothing)
  crowdcode setup                      choose where the models run (this computer, another
                                       one over SSH, or a server address), step by step
  crowdcode guide "QUESTION"           answers a question from the CrowdCode™ user guide
  crowdcode servers [stop [--force]]   the model servers: running? started by CrowdCode™?
  crowdcode conversations             conversations kept (resume with --continue or --resume ID)
  crowdcode sessions                  the CrowdCode™ sessions running on this computer, by their easy
                                       names (in a session: /sessions, and /send NAME message)
  crowdcode training                   the sessions kept as fine-tuning candidates, numbered;
                                       in a terminal, a picker: tick the ones to learn from
  crowdcode training show|approve|revoke|forget N...
                                       N: 3, 1-4, a run id, or all. Nothing is trained on
                                       until you approve it; forget deletes it
  crowdcode training label             summarize the sessions and give each a topic, with the
                                       model (done in the background after each task anyway)
  crowdcode training topics            the fixed list of fields and topics
  crowdcode train [--until HH:MM | --hours N] [--on SERVER] [--dry-run]
                                       fine-tune the model on the approved sessions: run it
                                       overnight, while you are not coding, or on another
                                       computer (--on: a server set up over SSH). Shows the
                                       time it will take; the new round is used only if vLLM
                                       finds it remembers earlier lessons. Ctrl+C: nothing changes
                                       The round is also kept only if it solves at least as many
                                       coding tasks (ccode bench) as the current model
                                       (--no-bench skips that: faster, less safe;
                                       --category FIELD: learn only that field or topic;
                                       --rank N, --epochs N, --max-len N: defaults 8, enough
                                       passes for 32 steps (2-16), 8192;
                                       --tier bf16|qlora|stream|mlx|cpu: how, instead of the first
                                       that fits; --gpu-limit-gb N: at most N GB of a shared GPU)
  crowdcode adapters meter             how full the newest round's adapter is
  crowdcode adapters remove NAME       forget a round (Ollama: the model built with it too)
  crowdcode adapters compact           fold the adapter into fewer directions (then checked)
  crowdcode patch export FILE [--round NAME] [--no-lessons]
                                       a round in one file: the weights' change and its lessons
  crowdcode patch apply FILE           same base: plugs the round in; another base: its
                                       lessons are learned by the next ccode train
  crowdcode receipt verify FILE        check a run receipt's signature and step chain
  crowdcode report [TEXT...]           report a bug as a GitHub issue on enclawed/crowdcode: shown in
                                       full first (versions, system, GPU, redacted log lines; never
                                       your code), editable, sent on your Enter (in a session: /report)
  crowdcode report --last-server-error report the model server that last failed to start
  crowdcode report --security          a security vulnerability: privately to security@enclawed.com
  crowdcode bugs [sync | claim ISSUE]  your bug hunt: points, rank, streak, badges, your reports
                                       (also: crowdcode report --stats)
  crowdcode learn                      the learning score: your points for teaching the model, the model's for learning
  crowdcode history [list]             versions Enclawed kept before the agent's writes
  crowdcode history restore SHA256 --to PATH   put a kept version back

options:
  --base-url URL       OpenAI-compatible server (default: first of vLLM :8000, :8080, :11434)
  --model ID           model id (default: the preferred model the server offers)
  --project DIR        project root (default: current directory)
  --verify-cmd CMD     keep changes only if CMD exits 0 (decided by Enclawed, run contained)
  --test-cmd CMD       what run_tests runs (default: detected from the project)
  --max-iterations N   default 25
  --max-seconds N      default 600 (12 hours with AirLLM)
  --policy open|enclaved   Enclawed policy flavor (default open)
  --weights-sha256 HEX     recorded in the receipt as the model weights digest
  --receipt FILE       where to write run-receipt.json (default: the run's state directory)
  --no-stream          do not stream model output
  --no-keep-session    keep nothing of this session: no fine-tuning candidate, no conversation to resume
  --learn              learn from this session's tasks while it runs (in the background; each round
                       used only if it passes the regression check; /learn on|off in a session,
                       or "learn": true in config.json for every session; --gpu-limit-gb N caps it)
  --keep-servers       leave the model servers CrowdCode™ started running after it closes
  -c, --continue       continue this project's latest conversation
  --resume ID          continue conversation ID (see: crowdcode conversations)
  --attach FILE        attach FILE to the first task (repeatable)
  --media-model ID     the local model that describes images, audio and video when the
                       served model cannot read them (default: the first one found)
  --media-base-url URL the server of that model (default: :8001, then the usual local ports)
`;

const VALUE = new Set(["--tasks", "--repeat", "--suite", "--engine", "--category", "--until", "--hours", "--on", "--rank", "--epochs", "--max-len", "--tier", "--gpu-limit-gb", "--round", "--to", "--base-url", "--model", "--project", "--verify-cmd", "--test-cmd", "--max-iterations", "--max-seconds", "--policy", "--weights-sha256", "--receipt", "-p", "--print", "--media-model", "--media-base-url", "--resume", "--port", "--host"]);

export function parseArgs(argv) {
  const o = { positional: [], stream: true, keepSession: true, attach: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      o.help = true;
    } else if (a === "--no-stream") {
      o.stream = false;
    } else if (a === "--no-keep-session") {
      o.keepSession = false;
    } else if (a === "--attach") {
      const v = argv[++i];
      if (v === undefined) {
        throw new Error("--attach needs a file");
      }
      o.attach.push(v);
    } else if (a === "--learn") {
      o.learn = true;
    } else if (a === "--keep-servers") {
      o.keepServers = true;
    } else if (a === "--force") {
      o.force = true;
    } else if (a === "-v" || a === "--version") {
      o.version = true;
    } else if (a === "-c" || a === "--continue") {
      o.continue = true;
    } else if (a === "--digest") {
      o.digest = true;
    } else if (a === "--all") {
      o.all = true;
    } else if (a === "--media") {
      o.media = true;
    } else if (a === "--yes" || a === "-y") {
      o.yes = true;
    } else if (a === "--no-bench") {
      o.bench = false;
    } else if (a === "--dry-run") {
      o.dryRun = true;
    } else if (a === "--no-open") {
      o.open = false;
    } else if (a === "--lan") {
      o.lan = true;
    } else if (a === "--no-lessons") {
      o.noLessons = true;
    } else if (a === "--security") {
      o.security = true;
    } else if (a === "--stats") {
      o.stats = true;
    } else if (a === "--events") {
      o.events = true;
    } else if (a === "--status") {
      o.status = true;
    } else if (a === "--json") {
      o.json = true;
    } else if (a === "--last-server-error") {
      o.lastServerError = true;
    } else if (VALUE.has(a)) {
      const v = argv[++i];
      if (v === undefined) {
        throw new Error(`${a} needs a value`);
      }
      const k = a === "-p" || a === "--print" ? "print" : a.slice(2).replace(/-([a-z])/g, (_, x) => x.toUpperCase());
      o[k] = v;
    } else if (a.startsWith("--")) {
      throw new Error(`unknown option ${a}`);
    } else {
      o.positional.push(a);
    }
  }
  for (const k of ["maxIterations", "maxSeconds"]) {
    if (o[k] !== undefined) {
      const n = Number(o[k]);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`--${k.replace(/[A-Z]/g, (x) => `-${x.toLowerCase()}`)} must be a positive integer`);
      }
      o[k] = n;
    }
  }
  if (o.policy && o.policy !== "open" && o.policy !== "enclaved") {
    throw new Error("--policy must be open or enclaved");
  }
  if (o.weightsSha256 && !/^[0-9a-f]{64}$/.test(o.weightsSha256)) {
    throw new Error("--weights-sha256 must be 64 hex characters");
  }
  return o;
}
