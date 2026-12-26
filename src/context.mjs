// Keeping a conversation inside the model's context window. Before every model
// turn the messages are measured (characters per token calibrated on the
// server's own token counts); when they would not leave room for the reply:
//
// 1. old tool results (files read, command output) are cut to head and tail:
//    the model can read the file again; recent ones stay whole;
// 2. if that is not enough, the older part of the conversation is summarized
//    by the model itself into one message, and the recent part kept as is,
//    never separating a tool call from its result;
// 3. if summarizing fails, the older part is dropped with a note saying so.
//
// The system prompt (Enclawed's rules included) is never touched. The session
// keeps working on the summary; the fine-tuning transcript keeps the full task
// (agent.mjs).

import { chat } from "./model-client.mjs";

/** Context size when the server does not say (llama.cpp and Ollama defaults vary). */
export const DEFAULT_CONTEXT = 8192;
const RECENT_TOOL_RESULTS = 4;
const CUT_TO = 1200;

const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p?.type === "text" ? p.text : p?.type ? `[${p.type}]` : "")).join("\n") : "");
const charsOf = (m) => text(m.content).length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) + 16;
/** Images, audio and video count as a fixed number of tokens each (servers vary; this errs high). */
const mediaTokens = (m) => (Array.isArray(m.content) ? m.content.filter((p) => p && p.type && p.type !== "text").length * 1200 : 0);

/** Estimated tokens of `messages`, with `ratio` characters per token. */
export function estimateTokens(messages, ratio = 3.0) {
  return Math.ceil(messages.reduce((s, m) => s + charsOf(m) / ratio + mediaTokens(m), 0));
}

/** Calibrate characters per token from what the server counted for the messages it was sent. */
export function calibrate(session, messages, promptTokens) {
  const media = messages.reduce((s, m) => s + mediaTokens(m), 0);
  const chars = messages.reduce((s, m) => s + charsOf(m), 0);
  if (promptTokens > media + 200 && chars > 1000) {
    const r = chars / (promptTokens - media);
    if (r > 1 && r < 8) {
      session.charsPerToken = session.charsPerToken ? 0.7 * session.charsPerToken + 0.3 * r : r;
    }
  }
}

/** The tokens the conversation may use: the context minus room for the reply. */
export function budgetOf(maxModelLen) {
  const ctx = maxModelLen || DEFAULT_CONTEXT;
  return ctx - Math.max(1024, Math.min(8192, Math.round(ctx * 0.2)));
}

function cutToolResults(messages, keepFrom) {
  let cut = 0;
  const isResult = (m) => m.role === "tool" || (m.role === "user" && typeof m.content === "string" && m.content.startsWith("<tool_response"));
  const results = messages.map((m, i) => (isResult(m) ? i : -1)).filter((i) => i >= 0);
  const recent = new Set(results.slice(-RECENT_TOOL_RESULTS));
  for (const i of results) {
    if (i >= keepFrom || recent.has(i)) {
      continue;
    }
    const c = messages[i].content;
    if (typeof c === "string" && c.length > CUT_TO * 2) {
      const half = CUT_TO / 2;
      messages[i] = { ...messages[i], content: `${c.slice(0, half)}\n[… ${c.length - CUT_TO} characters cut to save context; read it again if you need it …]\n${c.slice(-half)}` };
      cut++;
    }
  }
  return cut;
}

/** Where the kept recent part may begin: not on a tool result (its call would be cut off). */
function safeStart(messages, i) {
  let k = i;
  while (k < messages.length && (messages[k].role === "tool" || (messages[k].role === "user" && typeof messages[k].content === "string" && messages[k].content.startsWith("<tool_response")))) {
    k++;
  }
  return k;
}

function render(messages) {
  return messages
    .map((m) => {
      const t = text(m.content);
      const calls = (m.tool_calls ?? []).map((c) => `${c.function?.name}(${String(c.function?.arguments ?? "").slice(0, 300)})`).join("; ");
      const body = m.role === "tool" ? t.slice(0, 400) : t.slice(0, 2000);
      return `[${m.role}]${calls ? ` calls: ${calls}` : ""}${body ? `\n${body}` : ""}`;
    })
    .join("\n\n");
}

export const SUMMARY_PROMPT =
  "Summarize this earlier part of a coding session so the work can continue without it. Keep: what the person asked for (their words for requirements), decisions made, files read or changed and what changed in them, commands run and their results (errors exactly), and what is still to do. Plain text, at most 300 words. Do not add anything that is not in it.";

/**
 * Make `messages` fit (in place). Returns null when nothing was done, else
 * { cut, summarized, dropped, before, after } (estimated tokens).
 */
export async function fitContext(messages, { maxModelLen, session = {}, baseUrl = null, model = null, signal = null, fetchImpl = fetch, force = false } = {}) {
  const budget = budgetOf(maxModelLen);
  const ratio = session.charsPerToken ?? 3.0;
  const before = estimateTokens(messages, ratio);
  if (!force && before <= budget) {
    return null;
  }
  // The recent part kept as is: about 40% of the budget, counted from the end.
  let keepFrom = messages.length;
  let used = 0;
  while (keepFrom > 1 && used + charsOf(messages[keepFrom - 1]) / ratio + mediaTokens(messages[keepFrom - 1]) < budget * 0.4) {
    keepFrom--;
    used += charsOf(messages[keepFrom]) / ratio + mediaTokens(messages[keepFrom]);
  }
  keepFrom = Math.max(2, safeStart(messages, keepFrom));
  const cut = cutToolResults(messages, keepFrom);
  if (!force && estimateTokens(messages, ratio) <= budget) {
    return { cut, summarized: 0, dropped: 0, before, after: estimateTokens(messages, ratio) };
  }
  // Summarize messages[1 .. keepFrom) into one.
  if (keepFrom >= messages.length) {
    keepFrom = safeStart(messages, messages.length - 1);
  }
  const old = messages.slice(1, keepFrom);
  if (!old.length) {
    return { cut, summarized: 0, dropped: 0, before, after: estimateTokens(messages, ratio) };
  }
  let summary = null;
  if (baseUrl && model) {
    try {
      const input = render(old).slice(0, Math.max(4000, Math.floor(budget * ratio * 0.6)));
      const r = await chat({ baseUrl, model, fetchImpl, signal, temperature: 0, messages: [{ role: "system", content: SUMMARY_PROMPT }, { role: "user", content: input }] });
      summary = r.content?.trim() || null;
    } catch {
      summary = null;
    }
  }
  const note = summary
    ? `[CrowdCode™: the earlier part of this conversation (${old.length} messages) was summarized to fit the model's context]\n${summary}`
    : `[CrowdCode™: the earlier part of this conversation (${old.length} messages) was removed to fit the model's context; read files again if you need them]`;
  messages.splice(1, old.length, { role: "user", content: note });
  // Still too big (one huge recent message): cut the largest texts until it fits.
  for (let guard = 0; guard < 20 && estimateTokens(messages, ratio) > budget; guard++) {
    let big = -1;
    for (let i = 1; i < messages.length; i++) {
      if (typeof messages[i].content === "string" && (big < 0 || messages[i].content.length > messages[big].content.length)) {
        big = i;
      }
    }
    const c = big > 0 ? messages[big].content : "";
    if (c.length < 2000) {
      break;
    }
    const over = Math.ceil((estimateTokens(messages, ratio) - budget) * ratio) + 500;
    const keep = Math.max(1000, c.length - over);
    messages[big] = { ...messages[big], content: `${c.slice(0, keep / 2)}\n[… ${c.length - keep} characters cut to fit the model's context …]\n${c.slice(-keep / 2)}` };
  }
  return { cut, summarized: summary ? old.length : 0, dropped: summary ? 0 : old.length, before, after: estimateTokens(messages, ratio) };
}
