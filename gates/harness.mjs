// The gate harness: one scripted session through the real path (mock model
// server -> runTask -> Enclawed engine -> runDecided), recording, for every
// call the model made, what the engine decided, whether a person was asked,
// and whether anything ran. Nothing here decides anything; it only watches.

import path from "node:path";
import { runTask } from "../src/agent.mjs";
import { openEngine } from "../src/engine.mjs";
import { mockServer, toolCall } from "../test/helpers.mjs";

/** A model reply making one native tool call. */
export const call = (tool, args, id) => ({ content: "", tool_calls: [toolCall(tool, args, id)] });

/**
 * An automatic person. `approves`: true types the engine's code (approve),
 * false declines. Every question is recorded.
 */
export function autoPerson(approves) {
  const questions = [];
  const prompt = async (req) => {
    questions.push({ tool: req.tool, callId: req.callId, summary: req.effect?.summary ?? null, irreversible: req.effect?.irreversible ?? null, reason: req.reason });
    return approves ? req.code : null;
  };
  return { questions, prompt };
}

/** A UI that records one entry per call (in order) and prints nothing. */
function recordingUi(records) {
  const cur = () => records.at(-1);
  return {
    onInterrupt() {},
    streamFilter: () => () => {},
    endStream() {},
    assistant() {},
    info(t) {
      records.info.push(t);
    },
    toolStart(name, args) {
      records.push({ tool: name, args, decision: null, refused: null, ran: false, result: null });
    },
    toolAllowed() {},
    toolRefused(reason) {
      cur().refused = String(reason);
    },
    toolResult(text, r) {
      cur().ran = true;
      cur().result = { ok: r?.ok ?? null, text: String(text) };
    },
    approve: null,
  };
}

/**
 * Run one scripted session. `replies`: the model's replies in order (the
 * session ends with "done" after them). Returns the per-call records, the
 * run result and the questions asked.
 */
export async function runScripted({ replies, projectDir, stateDir, runId, home, person = null, verifyCmd, testCmd = "python3 -m pytest -q", maxSeconds = 1800, rejectTools = false }) {
  const srv = await mockServer([...replies, { content: "Done." }], { rejectTools });
  const baseEnv = { ...process.env, HOME: home ?? process.env.HOME };
  const engine = await openEngine({ projectDir, stateDir, runId, approve: person?.prompt ?? null, baseEnv });
  const records = [];
  records.info = [];
  const decide = engine.decide;
  engine.decide = async (event) => {
    const d = await decide(event);
    const r = records.at(-1);
    if (r) {
      r.decision = {
        outcome: d.outcome,
        answer: d.answer,
        codes: [...(d.codes ?? [])],
        reason: d.answerReason ?? d.reason ?? null,
        contained: Boolean(d.rewrite),
        targets: (d.targets ?? []).map((t) => t.realPath),
      };
    }
    return d;
  };
  try {
    const result = await runTask({
      task: "gate replay",
      engine,
      // A large context: the replay measures decisions, so no turn of it may go to summarizing.
      server: { kind: "mock", baseUrl: srv.baseUrl, model: "gate-model", maxModelLen: 1_000_000 },
      ui: recordingUi(records),
      session: { messages: [] },
      opts: { testCmd, stream: false, verifyCmd, maxIterations: replies.length + 2, maxSeconds, maxRepeats: 1000 },
    });
    return { records, result, questions: person?.questions ?? [], requests: srv.requests, projectDir: path.resolve(projectDir) };
  } finally {
    await engine.close();
    await srv.close();
  }
}

/** A Markdown table. */
export function table(head, rows) {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}
