// Terminal rendering, close to Claude Code's interactive feel: streamed model
// text, one line per tool call with Enclawed's verdict under it, and the
// Enclawed Code approval prompt (the call's effect first, Enclawed's reason,
// then the typed confirmation the engine derives from the effect).
// Untrusted text (model output, tool output) is shown with control
// characters removed so it cannot drive the terminal.

import { diffRows } from "./diff.mjs";
import { markdownStream } from "./markdown.mjs";

const ESC = /[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-ORZcf-nqry=><~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
export const clean = (s) => String(s).replace(ESC, "");

/**
 * Where the held part of a streamed reply starts: the first `<tool_call>`,
 * code fence or `{` (or a leading `[` when nothing was shown yet); -1: none.
 */
export function holdPoint(t, lead) {
  const marks = [t.indexOf("{"), t.indexOf("<tool_call>"), t.indexOf("```")];
  const i = t.search(/\S/);
  if (lead && i !== -1 && t[i] === "[") {
    marks.push(i);
  }
  const hits = marks.filter((m) => m !== -1);
  return hits.length ? Math.min(...hits) : -1;
}

/** Where a `<tool_call>` or fence that may still be arriving starts at the end of `t`; -1: none. */
export function partialTail(t) {
  for (let k = Math.min(10, t.length); k > 0; k--) {
    const tail = t.slice(-k);
    if ("<tool_call>".startsWith(tail) || "```".startsWith(tail)) {
      return t.length - k;
    }
  }
  return -1;
}

export function createUi({ out = process.stdout, color = out.isTTY && !process.env.NO_COLOR, quiet = false, ask = null, report = null } = {}) {
  const c = (code, s) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const dim = (s) => c("2", s);
  const write = (s) => {
    if (!quiet) {
      out.write(s);
    }
  };
  let streaming = false;
  let stream = null;
  let md = null;
  let interruptHandler = null;
  const brief = (v) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    const one = clean(s).replace(/\s+/g, " ");
    return one.length > 100 ? `${one.slice(0, 97)}...` : one;
  };
  return {
    onInterrupt(fn) {
      interruptHandler = fn;
    },
    interrupt() {
      interruptHandler?.();
    },
    /**
     * A token sink for one streamed reply. Prose is echoed as it arrives;
     * from the first point where a text tool call could begin (`{`, `[` at the
     * start, `<tool_call>`, a code fence) the rest is held, and endStream
     * prints only what is left once the calls are parsed out of the reply.
     */
    streamFilter() {
      const s = { raw: "", shown: "", holding: false };
      stream = s;
      md = markdownStream({ color });
      return (tok) => {
        s.raw += tok;
        if (s.holding) {
          return;
        }
        const t = s.raw.slice(s.shown.length);
        const lead = s.shown.trim() === "";
        const at = holdPoint(t, lead);
        const wait = at === -1 ? partialTail(t) : -1;
        // Trailing blanks wait for the text after them (or are dropped before a call).
        const safe = (at !== -1 ? t.slice(0, at) : wait !== -1 ? t.slice(0, wait) : t).replace(/\s+$/, "");
        s.holding = at !== -1;
        if (safe === "" || (lead && safe.trim() === "")) {
          return;
        }
        if (lead && !streaming) {
          write(`\n${c("1", "●")} `);
          write(md.push(clean(safe.trimStart())));
        } else {
          write(md.push(clean(safe)));
        }
        streaming = true;
        s.shown += safe;
      };
    },
    /** End a streamed reply. `text`: the reply without its tool calls (the parser's text). */
    endStream(text = null) {
      const s = stream;
      stream = null;
      if (s) {
        const shown = s.shown.trim();
        const final = (text ?? s.raw).trim();
        // What follows the shown prose keeps its line break (a code block starts on its own line).
        const rest = final.startsWith(shown) ? final.slice(shown.length).replace(/^\s+/, (ws) => (ws.includes("\n") ? "\n" : shown ? " " : "")) : "";
        md ??= markdownStream({ color });
        if (rest.trim() !== "") {
          if (!streaming) {
            write(`\n${c("1", "●")} `);
            write(md.push(clean(rest.trimStart())));
          } else {
            write(md.push(clean(rest)));
          }
          streaming = true;
        }
      }
      if (streaming) {
        write(`${md?.flush() ?? ""}\n`);
        streaming = false;
      }
      md = null;
    },
    /** A streamed reply cut short (the person sent a message with Ctrl+S): what was shown stays, marked. */
    cutStream() {
      stream = null;
      if (streaming) {
        write(`${md?.flush() ?? ""} ${dim("[cut: your message goes to the model]")}\n`);
        streaming = false;
      }
      md = null;
    },
    assistant(text) {
      const m = markdownStream({ color });
      write(`\n${c("1", "●")} ${m.push(clean(text))}${m.flush()}\n`);
    },
    info(text) {
      write(`${dim(`  ${clean(text)}`)}\n`);
    },
    toolStart(name, args) {
      const a = args && typeof args === "object" ? (args.path ?? args.command ?? args.url ?? args.query ?? (typeof args.task === "string" ? `${args.name ? `${args.name}: ` : ""}${args.task}` : null) ?? (Object.keys(args).length ? args : "")) : args;
      write(`\n${c("36", "●")} ${c("1", name)}${a !== "" ? `(${brief(a)})` : "()"}\n`);
    },
    toolAllowed(d) {
      write(`  ${dim(`⎿  ${clean(d.reason.replace(/^Enclawed: /, "Enclawed: "))}`)}\n`.replace(/(.{160}).+\n$/, "$1...\n"));
    },
    toolRefused(reason) {
      write(`  ${c("31", "⎿  refused")} ${clean(reason)}\n`);
    },
    toolResult(text, r) {
      const lines = clean(text).split("\n");
      const shown = lines.slice(0, 6).map((l) => `     ${l.slice(0, 160)}`);
      if (lines.length > 6) {
        shown.push(`     ${dim(`... ${lines.length - 6} more lines`)}`);
      }
      write(`${(r?.ok === false ? shown.map((l) => c("33", l)) : shown.map(dim)).join("\n")}\n`);
    },
    /** One edit, as a diff with line numbers (the person's view; never sent to the model). */
    edit({ path: file, before, after }) {
      if (before === undefined) {
        write(`  ${dim(`⎿  wrote ${clean(file)} (a large or binary file: no diff shown)`)}\n`);
        return;
      }
      const { rows, added, removed } = diffRows(before ?? "", after);
      const what = before === null ? `Created ${clean(file)}` : `Updated ${clean(file)}`;
      const counts = before === null ? `${added} line(s)` : `${added} addition(s), ${removed} removal(s)`;
      write(`  ${dim("⎿")}  ${what} ${dim(`with ${counts}`)}\n`);
      const width = String(Math.max(0, ...rows.map((r) => r.b ?? r.a ?? 0))).length;
      for (const r of rows) {
        if (r.kind === "hunk") {
          write(`     ${dim(r.text)}\n`);
          continue;
        }
        const n = String((r.kind === "-" ? r.a : r.b) ?? "").padStart(width);
        const body = clean(r.text).replace(/\t/g, "  ").slice(0, 200);
        const row = `${n} ${r.kind} ${body}`;
        write(`     ${r.kind === "+" ? c("48;2;20;60;30", row) : r.kind === "-" ? c("48;2;70;20;25", row) : dim(row)}\n`);
      }
    },
    /**
     * The engine's ApprovalPrompt: show the request, return the answer for the
     * engine to check, or null. One key, then Enter:
     *   Enter  approve (CrowdCode™ answers with the request's own code)
     *   d      deny
     *   a      approve from now on in this project, when Enclawed says the call
     *          can be remembered (`req.remember`): { typed, always }
     *   r      approve, and report the question to Enclawed as a bug (`report`)
     * Typing Enclawed's word and code still works. Lines typed before the question
     * appeared are dropped (a terminal only), so only an answer to it counts.
     */
    approve: ask
      ? async (req) => {
          write(`\n${c("33", "  Enclawed asks before this runs")}\n`);
          write(`  ${c("1", clean(req.effect?.summary ?? req.tool))}\n`);
          write(`  ${clean(req.reason)}\n`);
          const key = (t) => (color ? c("1;7", ` ${t} `) : `[${t}]`);
          const always = req.remember ? `${key("a")} always approve in this project  ` : "";
          write(`\n  ${key("Enter")} approve  ${key("d")} deny  ${always}${key("r")} approve and report a bug to Enclawed\n`);
          if (req.remember) {
            write(`  ${dim(`"always" covers: ${clean(req.remember)}`)}\n`);
          } else if (req.rememberNot) {
            write(`  ${dim(`always is not possible here: ${clean(req.rememberNot)}`)}\n`);
          }
          const typed = await ask("  > ", { fresh: true });
          if (typeof typed !== "string") {
            return null;
          }
          const t = typed.trim().toLowerCase();
          if (t === "" || t === "y" || t === "yes") {
            return req.code;
          }
          if (t === "d" || t === "n" || t === "no") {
            return "";
          }
          if (t === "a") {
            if (!req.remember) {
              write(`  ${dim("approved this once: Enclawed does not let this one be remembered")}\n`);
              return req.code;
            }
            return { typed: req.code, always: true };
          }
          if (t === "r") {
            if (report) {
              try {
                write(`  ${dim(await report(req))}\n`);
              } catch (err) {
                write(`  ${dim(`the report could not be saved: ${clean(err.message)}`)}\n`);
              }
            }
            return req.code;
          }
          // Enclawed's own word and code, with "always" after it, as before.
          const m = /^(.*?)\s+always\s*$/i.exec(typed);
          return m && req.remember ? { typed: m[1], always: true } : typed;
        }
      : null,
  };
}
