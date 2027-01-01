// Fixes as actions, not commands to type. A message that tells the person what to do
// next carries a structured fix ({ action, args }): in a terminal it prints the command
// as before ("ccode install llama.cpp"); in the desktop app (CROWDCODE_GUI=1) the page
// shows a button that runs the fix there, with its progress and a check that it worked.
//
// Actions are fixed ids with checked arguments, never shell strings.

/** The runtimes a fix may install (Ollama installs system-wide, with administrator rights: never from here). */
export const INSTALLABLE = ["llama.cpp", "vllm", "airllm", "trainer"];
const NAMES = { "llama.cpp": "llama.cpp", vllm: "vLLM", airllm: "AirLLM", trainer: "the training environment" };
/** A model as the page may name one: a Hugging Face id (ORG/NAME), a catalog name, or an Ollama tag. */
const MODEL_ID = /^[\w.-]+(\/[\w.-]+)?(:[\w.-]+)?$/;
const ENGINES = ["vllm", "llama.cpp", "ollama", "airllm"];
const ROLES = ["coder", "media"];
/** second-factor.mjs SCOPES (kept here so this module needs nothing else). */
export const FACTOR_SCOPES = ["launch", "commands", "always", "undo"];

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
  // The menu's dialogs (src/web/dialogs.js, installer/page): each runs as events in the page.
  "use-model": { label: () => "Use this model", words: (a) => ["models", "use", a.id, ...(a.engine ? ["--engine", a.engine] : []), ...(a.role === "media" ? ["--media"] : [])], args: { id: (v) => typeof v === "string" && MODEL_ID.test(v) && !v.includes(".."), engine: (v) => v === undefined || ENGINES.includes(v), role: (v) => v === undefined || ROLES.includes(v) } },
  "choose-model": { label: (a) => (a.role === "media" ? "Choose the media model" : "Choose a model"), words: (a) => (a.search ? ["models", "search", a.search] : ["models", ...(a.role === "media" ? ["--media"] : [])]), args: { role: (v) => v === undefined || ROLES.includes(v), search: (v) => v === undefined || (typeof v === "string" && v.trim().length > 0 && v.length <= 100 && !/[\u0000-\u001f\u007f]/.test(v)) } },
  enclaweder: { label: () => "Set up the Enclaweder", words: () => null, args: {} },
  "factor-add": { label: (a) => (a.kind === "key" ? "Add a security key" : "Add a passkey"), words: () => null, args: { kind: (v) => v === "passkey" || v === "key", label: (v) => v === undefined || (typeof v === "string" && v.length <= 60 && !/[\u0000-\u001f\u007f]/.test(v)) } },
  "factor-scope": { label: (a) => `${a.on ? "Ask" : "Stop asking"} the second factor`, words: () => null, args: { scope: (v) => FACTOR_SCOPES.includes(v), on: (v) => typeof v === "boolean" } },
  "factor-remove": { label: () => "Remove this factor", words: () => null, args: { id: (v) => typeof v === "string" && v.length > 0 && v.length <= 200 && !/[\u0000-\u001f\u007f]/.test(v) } },
  voice: { label: () => "Set up dictation", words: () => null, args: {} },
  "shared-objects": { label: () => "Windows sandbox: shared programs", words: () => null, args: {} },
  bench: { label: () => "Benchmark the model", words: () => ["bench"], args: {} },
  train: { label: (a) => (a.dryRun ? "Plan a fine-tuning round" : "Fine-tune now"), words: (a) => ["train", ...(a.dryRun ? ["--dry-run"] : [])], args: { dryRun: (v) => v === undefined || typeof v === "boolean" } },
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

// The session's /commands a message may name, as the menu item (or button) that does the same in the page.
const MENU = [
  [/\/learn(?: on| off)?/g, "Live learning in the menu"],
  [/\/factor(?: (?:on|off|enroll|remove|store)\b[^;).]*)?/g, "Second factor in the menu"],
  [/\/undo\b/g, "Undo the last task in the menu"],
  [/\/model(?: search NAME| N| ORG\/NAME| reload)?/g, "Models in the menu"],
  [/\/approvals(?: forget(?: ID\|all| ID)?)?/g, '"Always" answers in the menu'],
  [/\/report(?: --security)?/g, "Report a bug in the menu"],
  [/\/bugs\b/g, "Your bug hunt in the menu"],
  [/\/help\b/g, "Help in the menu"],
  [/\/guide\b/g, "Help in the menu"],
  [/\/compact\b/g, "Compact the conversation in the menu"],
  [/\/clear\b/g, "New conversation in the menu"],
  [/\/receipt\b/g, "Last run receipt in the menu"],
  [/\/status\b/g, "Status in the menu"],
  [/\/lock(?: after N\|off| after N| after off)?/g, "the lock button"],
  [/\/(?:voice|mic(?: N| default)?)\b/g, "the microphone button"],
  [/\/paste\b/g, "pasting into the message box"],
  [/\/sessions(?: lists them| shows it)?/g, "the session's status"],
  [/\/exit\b/g, "Close the session in the menu"],
];
const SLASH_RE = /(^|[\s(`"'])\/(learn|factor|undo|model|approvals|report|bugs|help|guide|compact|clear|receipt|status|lock|voice|mic|paste|sessions|exit)\b/;

/** The /commands a message names, as the page's menu items (the page never asks to type one). */
export function menuWords(text) {
  let t = String(text);
  if (!SLASH_RE.test(t)) {
    return t;
  }
  for (const [re, words] of MENU) {
    t = t.replace(new RegExp(`(^|[\\s(\`"'])${re.source}`, "g"), (all, pre) => `${pre}${words}`);
  }
  return t.replace(/`(?=[A-Z"t])|(?<=menu|button)`/g, "");
}

/** Whether text tells the person to type one of the session's /commands. */
export const namesSlash = (text) => SLASH_RE.test(String(text));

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
  return { text: menuWords(out.replace(/\b(run|with|type|use|try):? the "/gi, 'use the "').replace(/use use/g, "use")), fixes };
}

/**
 * For the page: pageMessage, then any CrowdCode™ command still named (one with no button, such as
 * "compare with: ccode bench history") taken out; null when nothing is left to say.
 */
export function pageText(text) {
  const t = pageMessage(text).text;
  if (!namesCommand(t)) {
    return t;
  }
  const out = t
    .replace(/[\s(]*(?:\b(?:with|run|use|try|see|type)\b:?\s*)?`?\b(?:ccode|crowdcode) (?:setup|models|install|servers|doctor|report|train|training|adapters|bench|guide|web|history|patch|approvals)\b[^`);,\n]*`?\)?/gi, "")
    .replace(/\s*[:;,(]\s*$/, "")
    .replace(/,?\s*\b(then|and|or)\s*$/i, "")
    .trim();
  return out && !/^(compare|usage|see|run|try)$/i.test(out) ? out : null;
}

/** Whether text tells the person to run a CrowdCode™ command (what the app's page must never show). */
export const namesCommand = (text) => /(^|[\s(`"'])(ccode|crowdcode) (setup|models|install|servers|doctor|report|train|training|adapters|bench|guide|web|history|patch|approvals)\b/.test(String(text));
