// Fixes as actions, not commands to type. A message that tells the person what to do
// next carries a structured fix ({ action, args }): in a terminal it prints the command
// as before ("ccode install llama.cpp"); in the desktop app (CROWDCODE_GUI=1) the page
// shows a button that runs the fix there, with its progress and a check that it worked.
//
// Actions are fixed ids with checked arguments, never shell strings.

/** The runtimes a fix may install (Ollama installs system-wide, with administrator rights: never from here). */
export const INSTALLABLE = ["llama.cpp", "vllm", "airllm", "trainer"];
const NAMES = { "llama.cpp": "llama.cpp", vllm: "vLLM", airllm: "AirLLM", trainer: "the training environment" };

/**
 * The actions: label (the button), words (the `ccode` command a terminal shows), args (each
 * argument's allowed values, or a check).
 */
export const ACTIONS = {
  setup: { label: () => "Set up a model", words: () => ["setup"], args: {} },
  "change-model": { label: (a) => (a.media ? "Choose the media model" : "Choose a model"), words: (a) => ["models", "use", "NAME", ...(a.media ? ["--media"] : [])], args: { media: (v) => v === undefined || typeof v === "boolean" } },
  "install-runtime": { label: (a) => `Install ${NAMES[a.engine]}`, words: (a) => ["install", a.engine], args: { engine: (v) => INSTALLABLE.includes(v) } },
  "servers-stop": { label: () => "Stop the model servers left running", words: () => ["servers", "stop"], args: {} },
  "state-private": { label: () => "Make the state folder private", words: () => null, args: {} },
  doctor: { label: () => "Check this computer", words: () => ["doctor"], args: {} },
};

/** A fix, checked: { action, args } with only known arguments of allowed values. Throws otherwise. */
export function checkFix(fix) {
  const a = ACTIONS[fix?.action];
  if (!a || !Object.hasOwn(ACTIONS, fix.action)) {
    throw Object.assign(new Error(`no such fix: ${String(fix?.action).slice(0, 40)}`), { status: 400 });
  }
  const args = fix.args ?? {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw Object.assign(new Error("a fix's arguments are a set of names and values"), { status: 400 });
  }
  for (const k of Object.keys(args)) {
    if (!Object.hasOwn(a.args, k)) {
      throw Object.assign(new Error(`${fix.action} takes no argument ${k.slice(0, 40)}`), { status: 400 });
    }
  }
  for (const [k, ok] of Object.entries(a.args)) {
    if (!ok(args[k])) {
      throw Object.assign(new Error(`${fix.action}: ${k} is not allowed here`), { status: 400 });
    }
  }
  return { action: fix.action, args };
}

/** The fix as a terminal command ("ccode install llama.cpp"), or null when it has none. */
export function fixCommand(fix) {
  const w = ACTIONS[fix.action]?.words(fix.args ?? {});
  return w ? `ccode ${w.join(" ")}` : null;
}

export const fixLabel = (fix) => ACTIONS[fix.action]?.label(fix.args ?? {}) ?? fix.action;

/** Whether this process runs for the desktop app (its page shows buttons, never commands). */
export const guiMode = (env = process.env) => env.CROWDCODE_GUI === "1";

/** How a message names the fix: the command in a terminal, the button in the app. */
export function fixHint(fix, env = process.env) {
  return guiMode(env) ? `the "${fixLabel(fix)}" button` : fixCommand(fix);
}

/** An Error with a structured fix (its message names it the way this process shows it). */
export function fixError(message, fix) {
  return Object.assign(new Error(message), { fix: checkFix(fix) });
}

// The commands a message may name, as actions (for text written before fixes were structured).
const COMMANDS = [
  [/^setup$/, () => ({ action: "setup" })],
  [/^install (llama\.cpp|vllm|airllm|trainer)$/, (m) => ({ action: "install-runtime", args: { engine: m[1] } })],
  [/^servers stop$/, () => ({ action: "servers-stop" })],
  [/^models(?: use \S+)?( --media)?$/, (m) => ({ action: "change-model", args: m[1] ? { media: true } : {} })],
  [/^models search \S+(?: GGUF)?$/, () => ({ action: "change-model", args: {} })],
  [/^doctor$/, () => ({ action: "doctor" })],
];
const CMD_RE = /`?\b(?:ccode|crowdcode) ((?:models (?:use|search) \S+(?: --media| GGUF)?)|models|setup|install (?:llama\.cpp|vllm|airllm)|servers stop|doctor)\b`?/g;

/**
 * A message for the app's page: each `ccode …` it names becomes a fix (a button), and the
 * text says to use the button. Returns { text, fixes }. Text naming a command with no
 * action stays as it is (the caller decides).
 */
export function pageMessage(text, given = []) {
  const fixes = [...given];
  const out = String(text).replace(CMD_RE, (all, cmd) => {
    for (const [re, make] of COMMANDS) {
      const m = re.exec(cmd);
      if (m) {
        const f = checkFix(make(m));
        if (!fixes.some((x) => x.action === f.action && JSON.stringify(x.args) === JSON.stringify(f.args))) {
          fixes.push(f);
        }
        return `the "${fixLabel(f)}" button`;
      }
    }
    return all;
  });
  return { text: out.replace(/\b(run|with|type|use|try):? the "/gi, 'use the "').replace(/use use/g, "use"), fixes };
}

/** Whether text tells the person to run a CrowdCode™ command (what the app's page must never show). */
export const namesCommand = (text) => /(^|[\s(`"'])(ccode|crowdcode) (setup|models|install|servers|doctor|report|train|training|adapters|bench|guide|web|history|patch|approvals)\b/.test(String(text));
