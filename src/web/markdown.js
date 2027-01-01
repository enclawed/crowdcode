// Markdown for the model's replies, built as DOM nodes: text is always a text
// node, never HTML, so a reply cannot put markup or scripts into the page.
// Covers what models write: paragraphs, headings, lists, code blocks (with a
// copy button), inline code, bold, italics, links (http and https only), quotes.
"use strict";

(function () {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /** Inline marks in one line of text, appended to `parent`. */
  function inline(parent, text) {
    const re = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*]+)\*\*|__([^_]+)__|(?<![\w*])\*([^*\s][^*]*?)\*(?!\w)|(?<![\w_])_([^_\s][^_]*?)_(?![\w])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      if (m[2] !== undefined) parent.append(el("code", null, m[2]));
      else if (m[3] !== undefined || m[4] !== undefined) {
        const b = el("strong");
        inline(b, m[3] ?? m[4]);
        parent.append(b);
      } else if (m[5] !== undefined || m[6] !== undefined) {
        const i = el("em");
        inline(i, m[5] ?? m[6]);
        parent.append(i);
      } else if (m[7] !== undefined || m[9] !== undefined) {
        const a = el("a", null, m[7] ?? m[9]);
        a.href = m[8] ?? m[9];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        parent.append(a);
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  function codeBlock(lang, lines) {
    const pre = el("pre");
    const code = el("code", lang ? `lang-${lang.replace(/[^\w-]/g, "")}` : null, lines.join("\n"));
    pre.append(code);
    const copy = el("button", "copy", "copy");
    copy.type = "button";
    copy.addEventListener("click", () => {
      navigator.clipboard?.writeText(code.textContent).then(() => {
        copy.textContent = "copied";
        setTimeout(() => (copy.textContent = "copy"), 1200);
      });
    });
    pre.append(copy);
    return pre;
  }

  /** The whole text as a fragment of block elements. */
  function render(src) {
    const out = document.createDocumentFragment();
    const lines = String(src).replace(/\r\n/g, "\n").split("\n");
    let para = [];
    let list = null;
    const flushPara = () => {
      if (para.length) {
        const p = el("p");
        para.forEach((l, i) => {
          if (i) p.append(el("br"));
          inline(p, l);
        });
        out.append(p);
        para = [];
      }
    };
    const flushList = () => {
      list = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
      if (fence) {
        flushPara();
        flushList();
        const body = [];
        i++;
        while (i < lines.length && !new RegExp(`^\\s*${fence[1][0] === "`" ? "```" : "~~~"}`).test(lines[i])) body.push(lines[i++]);
        out.append(codeBlock(fence[2], body));
        continue;
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h) {
        flushPara();
        flushList();
        const e = el(`h${h[1].length}`);
        inline(e, h[2]);
        out.append(e);
        continue;
      }
      const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        flushPara();
        const ordered = /\d/.test(li[2]);
        if (!list || list.ordered !== ordered) {
          list = { ordered, node: el(ordered ? "ol" : "ul") };
          if (ordered) list.node.start = parseInt(li[2], 10) || 1;
          out.append(list.node);
        }
        const item = el("li");
        inline(item, li[3]);
        list.node.append(item);
        continue;
      }
      const q = /^>\s?(.*)$/.exec(line);
      if (q) {
        flushPara();
        flushList();
        const b = el("blockquote");
        inline(b, q[1]);
        out.append(b);
        continue;
      }
      if (!line.trim()) {
        flushPara();
        flushList();
        continue;
      }
      if (list && /^\s{2,}\S/.test(line)) {
        list.node.lastChild.append(" ");
        inline(list.node.lastChild, line.trim());
        continue;
      }
      flushList();
      para.push(line);
    }
    flushPara();
    return out;
  }

  window.CCMarkdown = { render };
})();
