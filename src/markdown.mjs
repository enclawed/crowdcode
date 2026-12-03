// Markdown for the terminal: the model's prose rendered line by line as it
// streams (headings, bold, italics, inline code, fenced code blocks, lists,
// quotes, links, rules). Only on color terminals; elsewhere text passes
// through unchanged. Input is already cleaned of control characters.

const SGR = (code) => (s) => `\u001b[${code}m${s}\u001b[0m`;
const bold = SGR("1");
const italic = SGR("3");
const dim = SGR("2");
const codeInk = SGR("38;2;143;179;224"); // the crowd's blue
const headInk = (s) => `\u001b[1m\u001b[38;2;247;249;252m${s}\u001b[0m`;

function inline(s) {
  // Inline code first, kept away from the other rules.
  const spans = [];
  let t = s.replace(/`([^`]+)`/g, (_, code) => {
    spans.push(codeInk(code));
    return `\u0000${spans.length - 1}\u0000`;
  });
  t = t
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => bold(a ?? b))
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, (_, pre, x) => `${pre}${italic(x)}`)
    .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?![_\w])/g, (_, pre, x) => `${pre}${italic(x)}`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, text, url) => `${SGR("4")(text)} ${dim(`(${url})`)}`);
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]);
}

/** Render one complete line; `state` carries whether we are inside a fenced block. */
export function renderLine(line, state) {
  const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
  if (fence) {
    state.inCode = !state.inCode;
    return state.inCode ? dim(`╭─ ${fence[2] || "code"}`) : dim("╰─");
  }
  if (state.inCode) {
    return `${dim("│")} ${codeInk(line)}`;
  }
  const h = /^(#{1,6})\s+(.*)$/.exec(line);
  if (h) {
    return headInk(h[1].length <= 2 ? h[2].toUpperCase() : h[2]);
  }
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
    return dim("─".repeat(40));
  }
  const q = /^\s*>\s?(.*)$/.exec(line);
  if (q) {
    return `${dim("│")} ${italic(inline(q[1]))}`;
  }
  const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (li) {
    return `${li[1]}${codeInk("•")} ${inline(li[2])}`;
  }
  const ol = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
  if (ol) {
    return `${ol[1]}${codeInk(`${ol[2]}.`)} ${inline(ol[3])}`;
  }
  return inline(line);
}

/**
 * A streaming renderer: push(text) returns the complete lines rendered so
 * far; flush() returns the rest. With color off, both return the text as is.
 */
export function markdownStream({ color = false } = {}) {
  const state = { inCode: false };
  let buf = "";
  return {
    push(text) {
      if (!color) {
        return text;
      }
      buf += text;
      const cut = buf.lastIndexOf("\n");
      if (cut < 0) {
        return "";
      }
      const done = buf.slice(0, cut).split("\n").map((l) => renderLine(l, state));
      buf = buf.slice(cut + 1);
      return `${done.join("\n")}\n`;
    },
    flush() {
      if (!color) {
        return "";
      }
      const rest = buf ? renderLine(buf, state) : "";
      buf = "";
      return rest;
    },
  };
}
