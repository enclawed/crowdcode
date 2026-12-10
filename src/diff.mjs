// Line diffs for showing each edit to the person (never sent to the model):
// Myers' O(ND) algorithm over lines, grouped into hunks with context.

/** The edit script between two line arrays: [{ op: " " | "-" | "+", line, a, b }] (a, b: 1-based line numbers). */
export function diffLines(a, b, { maxCost = 4000 } = {}) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Map([[1, 0]]);
  const trace = [];
  let found = false;
  for (let d = 0; d <= Math.min(max, maxCost); d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? v.get(k + 1) ?? 0 : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    if (found) {
      break;
    }
  }
  if (!found) {
    // Too different to align cheaply: everything old out, everything new in.
    return [...a.map((line, i) => ({ op: "-", line, a: i + 1, b: null })), ...b.map((line, i) => ({ op: "+", line, a: null, b: i + 1 }))];
  }
  const out = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && (vd.get(k - 1) ?? -1) < (vd.get(k + 1) ?? -1)) ? k + 1 : k - 1;
    const prevX = vd.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ op: " ", line: a[x - 1], a: x, b: y });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) {
        out.push({ op: "+", line: b[y - 1], a: null, b: y });
      } else {
        out.push({ op: "-", line: a[x - 1], a: x, b: null });
      }
    }
    x = prevX;
    y = prevY;
  }
  return out.reverse();
}

const split = (s) => {
  const lines = String(s).split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
};

/**
 * Hunks of a change, as display rows: { kind: "hunk" | " " | "-" | "+", text, a, b }.
 * `context`: unchanged lines kept around each change; `maxRows`: cut after that
 * many rows (the last row then says how many were left out).
 */
export function diffRows(before, after, { context = 2, maxRows = 40 } = {}) {
  const script = diffLines(split(before ?? ""), split(after ?? ""));
  const changed = script.map((e, i) => (e.op !== " " ? i : -1)).filter((i) => i >= 0);
  if (!changed.length) {
    return { rows: [], added: 0, removed: 0 };
  }
  const keep = new Set();
  for (const i of changed) {
    for (let j = Math.max(0, i - context); j <= Math.min(script.length - 1, i + context); j++) {
      keep.add(j);
    }
  }
  const rows = [];
  let last = -2;
  for (let i = 0; i < script.length; i++) {
    if (!keep.has(i)) {
      continue;
    }
    if (i !== last + 1 && rows.length) {
      rows.push({ kind: "hunk", text: "⋮" });
    }
    const e = script[i];
    rows.push({ kind: e.op, text: e.line, a: e.a, b: e.b });
    last = i;
  }
  const added = script.filter((e) => e.op === "+").length;
  const removed = script.filter((e) => e.op === "-").length;
  if (rows.length > maxRows) {
    const left = rows.length - maxRows;
    rows.length = maxRows;
    rows.push({ kind: "hunk", text: `… ${left} more line(s)` });
  }
  return { rows, added, removed };
}
