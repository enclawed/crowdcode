// Tool calls from models without native tool calling: <tool_call>{json}</tool_call>
// blocks (Qwen/Hermes style), or a reply that is nothing but one JSON object
// {"name": ..., "arguments"|"parameters": {...}} (Llama 3.x style). The
// result is still only a request: every call is decided by the engine.

const BLOCK = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;

function callOf(obj, i) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.name !== "string" || !obj.name) {
    return null;
  }
  const args = obj.arguments ?? obj.parameters ?? {};
  return { id: `text_call_${i}`, name: obj.name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

function parseJson(text) {
  const t = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/**
 * The JSON objects embedded in text, as [start, end) spans: balanced braces,
 * with braces inside JSON strings ignored. Only spans that parse are kept.
 */
function embeddedObjects(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") {
      continue;
    }
    let depth = 0;
    let inStr = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (ch === "\\") {
          j++;
        } else if (ch === '"') {
          inStr = false;
        }
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}" && --depth === 0) {
        try {
          spans.push({ start: i, end: j + 1, value: JSON.parse(text.slice(i, j + 1)) });
          i = j;
        } catch {
          /* not JSON: keep scanning from the next brace */
        }
        break;
      }
    }
  }
  return spans;
}

/**
 * { calls, text }: the calls found in a reply's text, and the text without
 * them. `knownTools`: a call embedded in prose (Qwen2.5-Coder writes "Let's
 * run the tests. {"name": "run_tests", ...}") counts only when it names one
 * of these, so a JSON example in prose is not taken for a call.
 */
export function parseTextToolCalls(content, knownTools = null) {
  const calls = [];
  if (typeof content !== "string" || content === "") {
    return { calls, text: "" };
  }
  let found = false;
  const text = content.replace(BLOCK, (_, inner) => {
    found = true;
    const c = callOf(parseJson(inner), calls.length);
    if (c) {
      calls.push(c);
    }
    return "";
  });
  if (found) {
    return { calls, text: text.trim() };
  }
  const whole = parseJson(content);
  const list = Array.isArray(whole) ? whole : [whole];
  const parsed = list.map((o, i) => callOf(o, i));
  if (whole !== undefined && parsed.length > 0 && parsed.every(Boolean)) {
    return { calls: parsed, text: "" };
  }
  if (knownTools) {
    const hits = embeddedObjects(content).filter((o) => o.value && typeof o.value === "object" && !Array.isArray(o.value) && knownTools.has(o.value.name));
    if (hits.length > 0) {
      let rest = "";
      let at = 0;
      for (const h of hits) {
        rest += content.slice(at, h.start);
        at = h.end;
        calls.push(callOf(h.value, calls.length));
      }
      rest += content.slice(at);
      return { calls: calls.filter(Boolean), text: rest.replace(/```(?:json)?\s*```/g, "").trim() };
    }
  }
  return { calls: [], text: content };
}

/** Parse a call's argument string; null when it is not a JSON object. */
export function parseArguments(s) {
  try {
    const v = typeof s === "string" ? JSON.parse(s || "{}") : s;
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
