// "?command" at the prompt: the person runs a shell command themselves. It goes
// through Enclawed like any command (decided as a line the person typed word for
// word; contained, asked about or refused as Enclawed says), and Enclawed's audit
// log records it, run or not. Its output is added to the conversation, so the
// model knows what the person ran and saw.

import { randomUUID } from "node:crypto";
import { sha256Hex } from "./jcs.mjs";
import { preActionEventOf, runDecided } from "./tools.mjs";

/** The command of a "?command" line, or null when the line is not one. */
export function personCommandOf(line) {
  const m = /^\?\s*(.*)$/s.exec(String(line ?? "").trim());
  return m ? m[1].trim() : null;
}

/** Decide and run the person's own command; { ran, exitCode, text }. */
export async function personShell(command, { engine, ui, testCmd, timeoutMs = 300_000, signal = undefined, confirm = null }) {
  // The person typed it: the turn's text is the command itself, so Enclawed reads it as theirs.
  engine.personTurn?.(command);
  const callId = `person-${randomUUID()}`;
  const args = { command };
  const event = preActionEventOf({ callId, name: "shell_exec", args, engine, testCmd });
  ui.toolStart("you", args);
  const base = { call_id: callId, command, command_sha256: sha256Hex(command) };
  let d;
  try {
    d = await engine.decide(event);
  } catch (err) {
    const text = `Enclawed: the command could not be decided (${err.message}); it did not run`;
    ui.toolRefused(text);
    await engine.record?.("person.shell", { ...base, ran: false, answer: "deny", codes: ["engine-error"] }).catch(() => {});
    return { ran: false, exitCode: null, text };
  }
  if (d.answer !== "allow") {
    ui.toolRefused(d.answerReason);
    await engine.record?.("person.shell", { ...base, ran: false, outcome: d.outcome, answer: d.answer, codes: [...d.codes] }).catch(() => {});
    return { ran: false, exitCode: null, text: d.answerReason };
  }
  ui.toolAllowed(d);
  if (confirm) {
    // The person chose to protect their own commands with Enclawed's second factor (/factor).
    try {
      await confirm();
    } catch (err) {
      ui.toolRefused(err.message);
      await engine.record?.("person.shell", { ...base, ran: false, outcome: d.outcome, answer: d.answer, codes: [...d.codes, "second-factor-not-given"] }).catch(() => {});
      return { ran: false, exitCode: null, text: err.message };
    }
  }
  let r;
  try {
    r = await runDecided({ name: "shell_exec", args, decision: d, engine, testCmd, timeoutMs, signal });
  } catch (err) {
    r = { ok: false, text: `error: ${err.message}` };
  }
  const cleaned = await engine.post({ type: "post-action", actor: engine.actor, callId, tool: "shell_exec", kind: event.kind, params: d.rewrite?.params ?? args, result: r.text, modelReads: true, failed: !r.ok });
  const text = cleaned.changed && typeof cleaned.output === "string" ? cleaned.output : r.text;
  ui.toolResult(text, r);
  const exitCode = r.exitCode ?? null;
  await engine.record?.("person.shell", { ...base, ran: true, outcome: d.outcome, answer: d.answer, codes: [...d.codes], contained: Boolean(d.rewrite), exit_code: exitCode, output_sha256: sha256Hex(text ?? "") }).catch(() => {});
  return { ran: true, exitCode, text };
}

/** The note the model gets about the person's command (it did not run it itself). */
export function personShellNote(command, result) {
  const out = String(result.text ?? "");
  const cut = out.length > 8000 ? `${out.slice(0, 8000)}\n[... cut ...]` : out;
  return result.ran
    ? `The person ran this shell command themselves (not you): ${command}\nWhat it printed:\n${cut}`
    : `The person tried to run this shell command themselves; Enclawed did not run it: ${command}\n${cut}`;
}
