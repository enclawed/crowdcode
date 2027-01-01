// Labels for fine-tuning candidates: a one-line summary and one topic of the
// fixed taxonomy (taxonomy.mjs), written by the served model through vLLM (the
// same inference CrowdCode™ uses for everything else). They let the person
// choose what the model learns by field (`ccode training`: `c physics`), train
// one field (`ccode train --category`), keep replay balanced across fields so
// none is forgotten, and label each adapter with the topics it learned.

import { chat } from "./model-client.mjs";
import { OTHER, resolveTopics, topic, TAXONOMY_VERSION, taxonomyText, WORK_KINDS } from "./taxonomy.mjs";
import { listCandidates, readCandidate, updateCandidate } from "./training.mjs";


const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("\n") : "");

/** What the labeler reads of a session: the request, the files touched, the last reply (cut short). */
export function sessionDigest(c, max = 3000) {
  const user = c.task ?? text(c.messages?.find((m) => m.role === "user")?.content);
  const last = [...(c.messages ?? [])].reverse().find((m) => m.role === "assistant" && text(m.content).trim());
  const tools = (c.messages ?? []).flatMap((m) => (m.tool_calls ?? []).map((t) => t.function?.name)).filter(Boolean);
  return [
    `Request: ${String(user ?? "").slice(0, max / 2)}`,
    c.files_changed?.length ? `Files changed: ${c.files_changed.slice(0, 20).join(", ")}` : "",
    tools.length ? `Tools used: ${[...new Set(tools)].join(", ")}` : "",
    `Result: ${c.outcome ?? "?"}${c.undone_at ? " (undone by the person)" : ""}`,
    last ? `Final reply: ${text(last.content).slice(0, max / 2)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export const LABEL_SYSTEM = `You label coding-agent sessions for fine-tuning. Reply with JSON only: {"summary": "...", "kind": "...", "topic": "..."}.
summary: one plain sentence, at most 15 words, saying what was done (not how well).
kind: the kind of work, exactly one of: ${Object.entries(WORK_KINDS).map(([k, v]) => `${k} (${v})`).join("; ")}.
topic: the id of exactly one topic from this list, the field of the work itself (a physics simulation is physics.computational or the physics topic it models, even though it is code; software.general for programming with no more specific topic):
${taxonomyText()}`;

/** The label from the model's reply: { summary, topic } (topic always an id of the taxonomy). */
export function parseLabel(reply) {
  const m = /\{[\s\S]*\}/.exec(String(reply ?? ""));
  let j = null;
  try {
    j = m ? JSON.parse(m[0]) : null;
  } catch {
    j = null;
  }
  const summary = String(j?.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  const t = String(j?.topic ?? j?.category ?? "").toLowerCase().trim();
  const id = topic(t) ? t : (resolveTopics(t)?.[0] ?? OTHER);
  const kind = String(j?.kind ?? "").toLowerCase().trim();
  return summary ? { summary, topic: id, ...(Object.hasOwn(WORK_KINDS, kind) ? { kind } : {}) } : null;
}

/** Label one candidate with the model; stores it on the candidate. Returns the label or null. */
export async function labelOne(stateDir, runId, { baseUrl, model, signal = null, fetchImpl = fetch }) {
  const c = readCandidate(stateDir, runId);
  if (c.status === "dropped" || !Array.isArray(c.messages)) {
    return null;
  }
  const r = await chat({ baseUrl, model, fetchImpl, signal, temperature: 0, messages: [{ role: "system", content: LABEL_SYSTEM }, { role: "user", content: sessionDigest(c) }] });
  const label = parseLabel(r.content);
  if (label) {
    updateCandidate(stateDir, runId, (x) => ({ ...x, label: { ...label, taxonomy: TAXONOMY_VERSION, model, at: new Date().toISOString() } }));
  }
  return label;
}

/** Label every candidate that has no label yet (several at once: vLLM batches them). */
export async function labelAll(stateDir, { baseUrl, model, concurrency = 8, onProgress = null, signal = null, fetchImpl = fetch }) {
  const todo = listCandidates(stateDir).filter((c) => c.status !== "dropped" && !isLabeled(c) && Array.isArray(c.messages));
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const c = todo[next++];
      try {
        await labelOne(stateDir, c.run_id, { baseUrl, model, signal, fetchImpl });
      } catch {
        // unlabeled; tried again next time
      }
      onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  return todo.length;
}

/** Labeled with the current taxonomy (older labels are made again). */
export const isLabeled = (c) => c?.label?.taxonomy === TAXONOMY_VERSION && Boolean(topic(c.label.topic));

/** A candidate's topic id, or "unlabeled". */
export const categoryOf = (c) => (isLabeled(c) ? c.label.topic : "unlabeled");
