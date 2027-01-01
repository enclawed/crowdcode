#!/usr/bin/env node
// Build the CrowdCode™ user guide (docs/guide/*.md) as web pages and a PDF.
//
//   node scripts/build-guide.mjs [--out DIR] [--no-pdf]
//
// Writes DIR (default build/guide): index.html, one page per chapter, the
// whole guide on one page (all.html), and crowdcode-user-guide.pdf, printed by
// a headless Chrome or Chromium when one is found ($CHROME, PATH, Playwright's
// cache, or Chrome/Edge on Windows from WSL). Node built-ins only; the
// Markdown subset is the one the guide uses (headings, paragraphs, lists,
// tables, code, links, bold, italics).

import { COPY_CSS, copyJs } from "./copy-button.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "docs", "guide");
const args = process.argv.slice(2);
const DEFAULT_OUT = path.resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(ROOT, "build", "guide"));
// Set by buildGuide: where pages go, a link back to a home page (the website), and noindex.
let OUT = DEFAULT_OUT;
let HOME = null;
let NOINDEX = false;
const SLOGAN = "We the People AI";
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slug = (s) => s.toLowerCase().replace(/™/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function inline(s) {
  const codes = [];
  let t = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(`<code>${esc(c)}</code>`) - 1}\u0000`);
  t = esc(t)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => `<a href="${href.replace(/^(\d\d-[\w-]+)\.md/, "$1.html")}">${text}</a>`);
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

/** Markdown (the guide's subset) to HTML. */
export function toHtml(md) {
  const lines = md.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const body = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) {
        body.push(lines[i]);
      }
      i++;
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.+)$/.exec(l);
    if (h) {
      out.push(`<h${h[1].length} id="${slug(h[2])}">${inline(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (/^\|/.test(l)) {
      const rows = [];
      for (; i < lines.length && /^\|/.test(lines[i]); i++) {
        rows.push(lines[i]);
      }
      const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(l);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items = [];
      for (; i < lines.length; i++) {
        const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (m) {
          items.push(m[3]);
        } else if (!lines[i].trim() && items.length && /^\s{2,}\S/.test(lines[i + 1] ?? "")) {
          // a blank line inside an item (before its indented code block or paragraph)
        } else if (/^\s{2,}```/.test(lines[i]) && items.length) {
          // A code block inside an item: kept as a block, escaped now, marked off by \u0001.
          const indent = /^\s*/.exec(lines[i])[0].length;
          const body = [];
          for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) {
            body.push(lines[i].slice(Math.min(indent, /^\s*/.exec(lines[i])[0].length)));
          }
          items[items.length - 1] += `\u0001${esc(body.join("\n"))}\u0001`;
        } else if (/^\s{2,}\S/.test(lines[i]) && items.length) {
          items[items.length - 1] += ` ${lines[i].trim()}`;
        } else {
          break;
        }
      }
      const tag = ordered ? "ol" : "ul";
      const item = (x) =>
        x
          .split("\u0001")
          .map((part, k) => (k % 2 ? `<pre><code>${part}</code></pre>` : inline(part)))
          .join("");
      out.push(`<${tag}>${items.map((x) => `<li>${item(x)}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (!l.trim()) {
      i++;
      continue;
    }
    const para = [];
    for (; i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\||\s*([-*]|\d+\.)\s)/.test(lines[i]); i++) {
      para.push(lines[i]);
    }
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

const CSS = `
:root{--bg:#f7f9fc;--fg:#18202b;--muted:#5b6778;--accent:#4a6b96;--crowd:#8fb3e0;--card:#ffffff;--line:#d9e1ec;--code:#eef3f9}
@media (prefers-color-scheme:dark){:root{--bg:#0f1520;--fg:#e8eef7;--muted:#9aa8bb;--accent:#8fb3e0;--crowd:#8fb3e0;--card:#161e2c;--line:#2a3547;--code:#1c2638}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{background:#1b2a40;color:#f7f9fc;padding:18px 24px;display:flex;gap:16px;align-items:center}
header .mark{font:700 20px/1 ui-monospace,monospace;color:#8fb3e0}header a{color:#f7f9fc;text-decoration:none;font-weight:700;font-size:18px}
header span{color:#9fb4d4;font-size:14px}
.wrap{display:grid;grid-template-columns:240px minmax(0,1fr);gap:32px;max-width:1100px;margin:0 auto;padding:24px}
nav ol{list-style:none;padding:0;margin:0}nav li{margin:2px 0}nav a{display:block;padding:6px 10px;border-radius:8px;color:var(--fg);text-decoration:none}
nav a:hover,nav a.on{background:var(--code);color:var(--accent)}nav .pdf{margin-top:16px;padding:0 10px;font-size:14px}nav .pdf a{display:inline;padding:0}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 36px;min-width:0}
h1{margin-top:0;color:var(--accent)}h2{margin-top:2em;border-bottom:1px solid var(--line);padding-bottom:4px}
a{color:var(--accent)}code{background:var(--code);padding:1px 5px;border-radius:5px;font:14px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
pre{background:var(--code);padding:14px 16px;border-radius:10px;overflow-x:auto}pre code{padding:0;background:none}
table{border-collapse:collapse;width:100%;margin:1em 0;font-size:15px}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{background:var(--code)}
footer{color:var(--muted);font-size:13px;text-align:center;padding:24px}
@media (max-width:760px){.wrap{grid-template-columns:1fr;padding:16px}main{padding:20px 16px}header{flex-wrap:wrap;gap:8px 12px;padding:14px 16px}header .slogan{display:none}main table{display:block;max-width:100%;overflow-x:auto}main pre{max-width:100%;overflow-x:auto}main :not(pre)>code{overflow-wrap:anywhere}}
.print{display:inline-block;margin:10px 10px 0;padding:6px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--accent);font:inherit;font-size:14px;cursor:pointer}
.slogan{font-style:italic;color:var(--muted)}header .slogan{color:#9fb4d4;margin-left:auto}
.cover,.runner{display:none}
@page{size:auto;margin:16mm 15mm 18mm;@bottom-left{content:"Enclawed CrowdCode™ user guide";font:9pt system-ui,sans-serif;color:#667}@bottom-right{content:counter(page);font:9pt system-ui,sans-serif;color:#667}@bottom-center{content:"We the People AI";font:italic 9pt system-ui,sans-serif;color:#667}}
@media print{
:root{--bg:#fff;--fg:#000;--muted:#444;--accent:#2b4a73;--card:#fff;--line:#bbb;--code:#f1f4f8}
body{background:#fff;color:#000;font-size:11pt;line-height:1.45}
header,nav,footer,.print{display:none}.wrap{display:block;padding:0;max-width:none}main{border:0;padding:0;border-radius:0}
.runner{display:block;font-size:9pt;color:#555;border-bottom:1px solid #ccc;padding-bottom:4px;margin-bottom:14px}
.chapter{break-before:page}.chapter:first-of-type{break-before:auto}.cover+.toc{break-before:page}
.cover{display:flex;flex-direction:column;justify-content:center;min-height:230mm;text-align:center;break-after:page}
.cover .mark{font:700 40pt/1 ui-monospace,monospace;color:#4a6b96}.cover h1{font-size:30pt;margin:18px 0 6px;color:#1b2a40}.cover .slogan{font-size:15pt}.cover .ver{margin-top:30px;color:#555}
h1,h2,h3,h4{break-after:avoid}pre,table,tr,li,img{break-inside:avoid}p{orphans:3;widows:3}
pre{white-space:pre-wrap;word-break:break-word;border:1px solid #ddd}code{font-size:9.5pt}table{font-size:10pt}
main a[href^="http"]::after{content:" (" attr(href) ")";font-size:9pt;color:#555;word-break:break-all}
a{color:#2b4a73;text-decoration:none}
}
${COPY_CSS}`;

function page({ title, nav, body, all = false }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · CrowdCode™ user guide</title>${NOINDEX ? '<meta name="robots" content="noindex, nofollow">' : ""}<style>${CSS}</style></head><body>
<header><span class="mark">●●●</span>${HOME ? `<a href="${HOME}" class="home">CrowdCode™</a><span>›</span>` : ""}<a href="index.html">${HOME ? "User guide" : "Enclawed CrowdCode™ user guide"}</a><span>version ${VERSION}</span><span class="slogan">${esc(SLOGAN)}</span></header>
<div class="wrap"><nav><ol>${nav}</ol><div class="pdf"><a href="crowdcode-user-guide.pdf">PDF</a> · <a href="all.html">one page</a></div><button class="print" type="button">${all ? "Print or save the whole guide as PDF" : "Print or save this page as PDF"}</button></nav>
<main>${all ? body : `<div class="runner">Enclawed CrowdCode™ user guide · ${esc(title)} · version ${VERSION}</div><div class="chapter">${body}</div>`}</main></div>
<footer>Enclawed CrowdCode™ ${VERSION} · ${esc(SLOGAN)} · MIT License with an attribution requirement (<a href="09-reference.html#license-and-credit">License and credit</a>) · Copyright © 2026 Enclawed, Inc.</footer><script src="print.js"></script></body></html>`;
}

function findChrome() {
  const c = [process.env.CHROME, "chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].filter(Boolean);
  for (const x of c) {
    const r = spawnSync("sh", ["-c", `command -v "${x}"`], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) {
      return { bin: r.stdout.trim(), windows: false };
    }
  }
  const pw = path.join(os.homedir(), ".cache", "ms-playwright");
  try {
    for (const d of fs.readdirSync(pw).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
      for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        if (fs.existsSync(path.join(pw, d, sub))) {
          return { bin: path.join(pw, d, sub), windows: false };
        }
      }
    }
  } catch {
    // no Playwright browsers
  }
  for (const w of ["/mnt/c/Program Files/Google/Chrome/Application/chrome.exe", "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"]) {
    if (fs.existsSync(w)) {
      return { bin: w, windows: true };
    }
  }
  return null;
}

/** The print button (a file, not an inline handler: websites with a CSP refuse those). */
const PRINT_JS = `for (const b of document.querySelectorAll("button.print")) b.addEventListener("click", () => window.print());\n${copyJs("main pre")}`;

/** Build the guide into `out`: chapters, the whole guide on one page, and the PDF. */
export function buildGuide({ out = DEFAULT_OUT, pdf = true, home = null, noindex = false } = {}) {
  OUT = path.resolve(out);
  HOME = home;
  NOINDEX = noindex;
  return build({ pdf });
}

function build({ pdf: wantPdf }) {
  const files = fs.readdirSync(SRC).filter((f) => /^\d\d-.*\.md$/.test(f)).sort();
  const chapters = files.map((f) => {
    const md = fs.readFileSync(path.join(SRC, f), "utf8");
    return { file: f.replace(/\.md$/, ".html"), title: /^#\s+(.+)$/m.exec(md)[1], html: toHtml(md) };
  });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "print.js"), PRINT_JS);
  const nav = (on) => chapters.map((c) => `<li><a href="${c.file}"${c.file === on ? ' class="on"' : ""}>${esc(c.title)}</a></li>`).join("");
  for (const c of chapters) {
    fs.writeFileSync(path.join(OUT, c.file), page({ title: c.title, nav: nav(c.file), body: c.html }));
  }
  const toc = (link) => `<div class="toc"><h1>Enclawed CrowdCode™ user guide</h1><p class="slogan">${esc(SLOGAN)}</p><p>A coding agent on your own models, with every action decided by Enclawed. Version ${VERSION}.</p><ol>${chapters.map((c) => `<li><a href="${link(c)}">${esc(c.title)}</a></li>`).join("")}</ol><p>Each page prints on its own (the button beside the chapters, or your browser's Print, then "Save as PDF"). <a href="all.html">The whole guide on one page</a> prints as one document, and <a href="crowdcode-user-guide.pdf">the PDF</a> is ready made.</p></div>`;
  fs.writeFileSync(path.join(OUT, "index.html"), page({ title: "Contents", nav: nav(null), body: toc((c) => c.file) }));
  // The whole guide on one page: a cover and contents for print, links within the page.
  const cover = `<div class="cover"><div class="mark">●●●</div><h1>Enclawed CrowdCode™</h1><p>User guide</p><p class="slogan">${esc(SLOGAN)}</p><p class="ver">Version ${VERSION} · ${new Date().toISOString().slice(0, 10)}</p></div>`;
  const local = (html) => html.replace(/href="(\d\d-[\w-]+)\.html(#[\w-]+)?"/g, (_, f, h) => `href="#${h ? h.slice(1) : `chapter-${f}`}"`);
  const all = chapters.map((c) => `<section class="chapter" id="chapter-${c.file.replace(/\.html$/, "")}">${local(c.html)}</section>`).join("\n");
  fs.writeFileSync(path.join(OUT, "all.html"), page({ title: "The whole guide", nav: nav(null), body: `${cover}\n${toc((c) => `#chapter-${c.file.replace(/\.html$/, "")}`)}\n${all}`, all: true }));
  console.log(`web pages: ${OUT}/index.html (${chapters.length} chapters)`);

  if (!wantPdf) {
    return;
  }
  const chrome = findChrome();
  if (!chrome) {
    console.log("PDF: skipped (no Chrome or Chromium found; set CHROME=/path/to/chrome)");
    return;
  }
  const pdf = path.join(OUT, "crowdcode-user-guide.pdf");
  const toWin = (p) => execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim();
  const src = chrome.windows ? `file:///${toWin(path.join(OUT, "all.html")).replace(/\\/g, "/")}` : `file://${path.join(OUT, "all.html")}`;
  const dest = chrome.windows ? toWin(pdf) : pdf;
  const r = spawnSync(chrome.bin, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-pdf-header-footer", `--print-to-pdf=${dest}`, src], { encoding: "utf8", timeout: 120_000 });
  if (fs.existsSync(pdf) && fs.statSync(pdf).size > 1000) {
    console.log(`PDF: ${pdf} (${Math.round(fs.statSync(pdf).size / 1024)} KB)`);
  } else {
    console.log(`PDF: failed (${(r.stderr || r.error?.message || "").split("\n").slice(-3).join(" ")})`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildGuide({ pdf: !args.includes("--no-pdf") });
}
