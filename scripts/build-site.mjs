#!/usr/bin/env node
// Build CrowdCode™'s section of the Enclawed website: everything about it in
// one folder, in the site's own look.
//
//   node scripts/build-site.mjs --deploy ~/enclawed-enclaved/website [--no-pdf] [--listed]
//
// Writes <website>/crowdcode/ (generated: do not edit it there, edit here):
//   index.html      the overview: what it is, features, install, platforms, safety, FAQ
//   guide/          the user guide: one page per chapter, the whole guide on one page,
//                   and the PDF (scripts/build-guide.mjs)
//   install.sh      the installer
//   bug-hunters.html the bug hunters board, from dist/leaderboard/leaderboard.json when
//                   scripts/build-leaderboard.mjs made it (--leaderboard FILE: another one);
//                   without it, a "be the first" page
// The site's header, footer, stylesheets and scripts are taken from its own
// pages (omcp.html) at build time, so the section stays in step with the site.
// Unlisted unless --listed: noindex, and linked from nowhere on the site.
// Then publish the site as usual: python3 website/build-public.py

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGuide, toHtml } from "./build-guide.mjs";
import { COPY_CSS, copyJs } from "./copy-button.mjs";
import { leaderboardHtml } from "./build-leaderboard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const SITE = args.includes("--deploy") ? path.resolve(args[args.indexOf("--deploy") + 1].replace(/^~(?=\/)/, process.env.HOME)) : null;
const LISTED = args.includes("--listed");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const SLOGAN = "We the People AI";
const URL_BASE = "https://enclawed.com/crowdcode";
// The release date: when npm says the first release was published (null before there is one).
function releaseDate() {
  try {
    const t = JSON.parse(execFileSync("npm", ["view", "enclawed-crowdcode", "time", "--json"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] }));
    // The first release (downloads count from it), not this version's date: npm's own entries
    // ("created", "modified") and staging placeholders (0.0.0-...) are not releases.
    const dates = Object.entries(t ?? {})
      .filter(([v, d]) => /^[1-9]\d*\.\d+\.\d+$/.test(v) && typeof d === "string")
      .map(([, d]) => d.slice(0, 10))
      .sort();
    return dates[0] ?? null;
  } catch {
    return null;
  }
}
const RELEASED = releaseDate();
const longDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

if (!SITE || !fs.existsSync(path.join(SITE, "omcp.html"))) {
  console.error("usage: node scripts/build-site.mjs --deploy PATH/TO/enclawed-enclaved/website [--no-pdf] [--listed]");
  process.exit(2);
}
const OUT = path.join(SITE, "crowdcode");

// The desktop and Android downloads, attached to this version's public GitHub release.
const RELEASE_URL = `https://github.com/enclawed/crowdcode/releases/download/v${VERSION}`;
// The Android app is built only when it changes (scripts/build-android.sh): the release that
// carries its newest build. 1.0.6 changed nothing in it.
const ANDROID_VERSION = process.env.CC_ANDROID_VERSION ?? "1.0.5";
const DOWNLOADS = [
  ["Windows", `CrowdCode-Setup-${VERSION}-windows-x64.exe`, "10 or 11, Intel or AMD"],
  ["Windows on ARM", `CrowdCode-Setup-${VERSION}-windows-arm64.exe`, "10 or 11, ARM PCs"],
  ["macOS", `CrowdCode-${VERSION}-macos.dmg`, "12 or newer, Apple silicon and Intel"],
  ["Linux (.deb)", `crowdcode_${VERSION}_amd64.deb`, "Ubuntu, Debian, Mint &middot; x86-64"],
  ["Linux ARM (.deb)", `crowdcode_${VERSION}_arm64.deb`, "Ubuntu, Debian &middot; ARM64"],
  ["Android", `https://github.com/enclawed/crowdcode/releases/download/v${ANDROID_VERSION}/CrowdCode-${ANDROID_VERSION}.apk`, "uses CrowdCode&trade; on your computer"],
];

/** CrowdCode™ in the site's Products menu and footer, as its own pages carry them. */
const MENU_ITEM = `<li><a href="/crowdcode/"><span class="dd-text"><strong>CrowdCode&trade;</strong><small>Free coding agent on your own models</small></span></a></li>`;
const FOOTER_ITEM = `<a href="/crowdcode/" class="footer-line">CrowdCode&trade;, the free coding agent</a>`;

/** The site's chrome, from one of its pages, with asset paths made to work one folder down. */
function chrome() {
  const src = fs.readFileSync(path.join(SITE, "omcp.html"), "utf8");
  const cut = (re, what) => {
    const m = re.exec(src);
    if (!m) {
      throw new Error(`omcp.html: could not find the ${what}; the site's layout changed, update build-site.mjs`);
    }
    return m[0];
  };
  const down = (html) => html.replace(/((?:href|src)=")(?!\/|#|https?:|mailto:|data:)([^"]+)"/g, "$1../$2\"");
  const links = cut(/<link rel="icon"[\s\S]*?<link rel="stylesheet" href="landing\.css">/, "stylesheet links");
  const theme = cut(/<script>\s*\(function \(\) \{\s*try \{\s*var stored = localStorage[\s\S]*?<\/script>/, "theme script");
  let header = cut(/<header class="site-header">[\s\S]*?<\/header>\s*<div class="fx-top"[\s\S]*?<\/div><\/div><\/div>/, "header");
  header = header.replace(/ aria-current="page"/g, "");
  // CrowdCode™ in the Products menu of its own pages.
  // The site's menu lists CrowdCode™ (once the site's pages carry it); else it is added here.
  header = header.includes('href="/crowdcode/"')
    ? header.replace(/<a href="\/crowdcode\/"/, '<a href="/crowdcode/" aria-current="page"')
    : header.replace(/(<li><a href="\/omcp">[\s\S]*?<\/li>)/, `$1\n          ${MENU_ITEM.replace('href="/crowdcode/"', 'href="/crowdcode/" aria-current="page"')}`);
  let footer = cut(/<footer class="site-footer">[\s\S]*?<\/footer>/, "footer");
  if (!footer.includes('href="/crowdcode/"')) {
    footer = footer.replace(/(<a href="\/omcp" class="footer-line">[^<]*<\/a>)/, `$1\n        ${FOOTER_ITEM}`);
  }
  if (!footer.includes("<strong>CrowdCode</strong>")) {
    footer = footer.replace(/(<strong>omcp<\/strong>)/, "$1, <strong>CrowdCode</strong>");
  }
  const scripts = cut(/<script src="fx\.js"><\/script>[\s\S]*?<script src="home\.js"><\/script>/, "scripts");
  return { links: down(links), theme, header: down(header), footer: down(footer), scripts: down(scripts) };
}

function page(c, { title, description, canonical, body }) {
  return `<!DOCTYPE html>
<!-- Generated by CrowdCode™'s scripts/build-site.mjs: do not edit here; edit the CrowdCode™ repository and rebuild. -->
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="author" content="Enclawed, Inc.">
  <meta name="robots" content="${LISTED ? "index, follow" : "noindex, nofollow"}">
  <meta name="theme-color" content="#0284C7">
  <meta name="color-scheme" content="dark light">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="enclawed-enclaved">
  <meta property="og:url" content="${canonical}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:image" content="https://enclawed.com/og-image.png">
  ${c.links}
  <link rel="stylesheet" href="crowdcode.css">
  ${c.theme}
</head>
<body>

${c.header}

<main>
${body}
</main>

${c.footer}

${c.scripts}
${body.includes('id="cc-downloads"') ? '<script src="downloads.js" defer></script>' : ""}
${body.includes('class="cc-term"') ? '<script src="copy.js" defer></script>' : ""}
</body>
</html>
`;
}

const CSS = `/* CrowdCode™ section: a few additions to the site's own styles. Generated: see scripts/build-site.mjs. */
.cc-slogan{font-style:italic;font-weight:600;font-size:clamp(1.6rem,3.6vw,2.6rem);line-height:1.2;letter-spacing:-.01em;margin:.1em 0 .5em;opacity:.95}
.cc-secured{margin:.2em 0 .6em;font-weight:600;letter-spacing:.02em}.cc-secured a{text-decoration:none}
.cc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:18px;margin-top:24px}
.cc-card{border:1px solid var(--border,rgba(127,127,127,.25));border-radius:14px;padding:18px 20px;background:var(--surface,transparent)}
.cc-card h3{margin:0 0 6px;font-size:1.05rem}.cc-card p{margin:0;font-size:.95rem;line-height:1.55}
.cc-card code,.cc-prose code{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:.88em;padding:1px 5px;border-radius:5px;background:rgba(127,127,127,.15)}
.cc-term{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:.9rem;line-height:1.5;background:#0b1220;color:#d7e3f4;border-radius:12px;padding:16px 18px;overflow-x:auto;white-space:pre;margin:16px 0}
.cc-prose{max-width:860px;margin:0 auto}.cc-prose a{text-decoration:underline;text-underline-offset:3px}.cc-prose table{border-collapse:collapse;width:100%;margin:1em 0;font-size:.95rem}
.cc-prose th,.cc-prose td{border:1px solid rgba(127,127,127,.3);padding:6px 10px;text-align:left;vertical-align:top}
.cc-prose pre{background:rgba(127,127,127,.12);padding:12px 14px;border-radius:10px;overflow-x:auto}
.cc-table{border-collapse:collapse;width:100%;max-width:860px;margin:18px auto 0;font-size:.95rem}
.cc-table th,.cc-table td{border:1px solid rgba(127,127,127,.3);padding:8px 12px;text-align:left;vertical-align:top}
.cc-dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:16px 0}
.cc-dl-item{display:flex;flex-direction:column;gap:2px;border:1px solid var(--border,rgba(127,127,127,.3));border-radius:12px;padding:12px 16px;text-decoration:none!important;background:var(--surface,transparent)}
.cc-dl-item:hover{border-color:currentColor}.cc-dl-item small{opacity:.75;font-size:.85rem}
.cc-dl-note{font-size:.9rem;opacity:.9}
.cc-board td:nth-child(1),.cc-board td:nth-child(n+4){text-align:right;font-variant-numeric:tabular-nums}
.cc-docs{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-top:20px}
@media print{.site-header,.site-footer,.fx-top,.hero-actions,.cc-docs{display:none!important}.cc-term{white-space:pre-wrap;background:#f3f5f8;color:#000;border:1px solid #ccc}body{background:#fff;color:#000}}
${COPY_CSS}`;

// The download counter, read like the rest of the site's (website/adoption-tracker.js): GitHub
// clones from the public CSV the private adoption tracker updates daily (column crowdcode_clones,
// once the tracker counts CrowdCode™), plus npm downloads live from npm (the installer installs
// from npm, so it counts too). Shown only once there is a number.
const DOWNLOADS_JS = `// CrowdCode™ downloads: GitHub clones (enclawed/download-stats) plus npm, live.
// Generated: see scripts/build-site.mjs.
(function () {
  var box = document.getElementById("cc-downloads");
  var since = box && box.getAttribute("data-since");
  if (!box || !since || !window.fetch) return;
  var num = box.querySelector(".lp-dl-num");
  var today = new Date().toISOString().slice(0, 10);
  var STATS = "https://raw.githubusercontent.com/enclawed/download-stats/main/downloads.csv";
  var NPM = "https://api.npmjs.org/downloads/point/" + since + ":" + today + "/enclawed-crowdcode";
  var parts = { clones: 0, npm: 0 };
  function show() {
    var n = parts.clones + parts.npm;
    if (!(n >= 0)) return;
    num.textContent = n.toLocaleString("en-US");
  }
  function get(url) {
    return fetch(url, { credentials: "omit", cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(String(r.status));
      return r;
    });
  }
  get(STATS)
    .then(function (r) { return r.text(); })
    .then(function (text) {
      var lines = text.trim().split(/\\r?\\n/);
      if (lines.length < 2) return;
      var head = lines[0].split(",");
      var cells = lines[lines.length - 1].split(",");
      var i = head.indexOf("crowdcode_clones");
      var n = i < 0 ? NaN : Number(cells[i]);
      if (isFinite(n) && n >= 0) { parts.clones = n; show(); }
    })
    .catch(function () {});
  get(NPM)
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && typeof d.downloads === "number") { parts.npm = d.downloads; show(); }
    })
    .catch(function () {});
})();
`;

const card = (h, p) => `<div class="cc-card"><h3>${h}</h3><p>${p}</p></div>`;
const section = (alt, eyebrow, h2, inner, id = "") => `<section${id ? ` id="${id}"` : ""} class="section${alt ? " section-alt" : ""}">
  <div class="container">
    <div class="section-head section-head-center reveal">
      <div class="section-eyebrow">${eyebrow}</div>
      <h2>${h2}</h2>
    </div>
    ${inner}
  </div>
</section>`;

function indexBody() {
  const features = [
    ["Your models, your computer", "Any open model, scored for your hardware, on vLLM, llama.cpp, Ollama or AirLLM. Started and stopped for you; switch with <code>/model</code> mid-conversation. Or run them on another computer over SSH."],
    ["Every action checked by Enclawed", "Each read, write and command goes to the Enclawed engine before it runs: allowed, contained, asked about, or refused. CrowdCode&trade; adds no rules of its own."],
    ["Nothing is final until it's kept", "Changes are kept only when the task finishes, nothing was refused and your check passes. <code>/undo</code>, crash recovery, and every earlier version kept by Enclawed."],
    ["Talk to it while it works", "The input line stays. Enter queues your next message; <code>Ctrl+S</code> sends it now, cutting the reply being written."],
    ["Speak instead of typing", "<code>Ctrl+R</code> records from the microphone you pick with <code>/mic</code>; a model on your computer turns it into text in the input line. Nothing goes online."],
    ["Helper agents", "For work with separate parts, the model starts helpers on the same model, side by side. Enclawed decides each helper and every action it takes."],
    ["Your own commands, through Enclawed", "<code>?git log</code> runs a command yourself: decided by Enclawed, recorded in its audit log, and seen by the model."],
    ["A second factor, when you want it", "<code>/factor on commands</code>: your own commands wait for Enclawed's second factor (security key, passkey, or the Enclaweder's code)."],
    ["Screenshots, documents, audio, video", "Paste or drop them in. Documents become text; pictures and sound go to the model, or to a local media model that can see and hear."],
    ["Signed run receipts", "Every task ends with a receipt: the project before and after, every action and Enclawed's decision, the model used. Anyone can verify it."],
    ["Learns from you, overnight", "<code>ccode train</code> fine-tunes the model on the sessions you approve, as LoRA adapters, checked so it never forgets what it knew."],
    ["Free, and open", "MIT License with an attribution requirement. No account, no telemetry, no cloud: your code and prompts go only to the model servers you choose."],
  ];
  const platforms = [
    ["Linux, WSL", "Everything, with commands contained by Enclawed"],
    ["macOS, Windows", "Runs; Enclawed decides every action, and asks about or refuses what it would contain on Linux"],
    ["Android (Termux)", "Runs; models on the phone (small) or on another computer"],
    ["iPhone, iPad (iSH, or SSH)", "Runs in iSH, or from the phone to a computer over SSH"],
  ];
  const faq = [
    ["What is CrowdCode™?", "A free coding agent for the terminal that works on AI models you host yourself. It reads, edits and tests your code, and the Enclawed engine checks every action before it runs."],
    ["Do I need a GPU?", "For the best results, yes: a 32-billion-parameter coding model needs about 40 GB of GPU memory in FP8. Smaller models run on smaller GPUs or on the CPU, and models can run on another computer you own."],
    ["Does my code leave my computer?", "Only to the model servers you choose, which can all be your own. CrowdCode™ has no account, no telemetry and no cloud service."],
    ["How is it different from Enclawed Code?", "Enclawed Code puts Enclawed's checks around Claude Code. CrowdCode™ is a coding agent of its own, on open models you run yourself, with the same engine deciding every action."],
    ["Can it run commands without asking?", "Enclawed decides: reads, edits that keep history, and tests and builds it can run contained go ahead; what can neither be undone nor checked is asked about; what its policy forbids is refused."],
    ["What does it cost?", "Nothing. CrowdCode™ is free, under the MIT License with an attribution requirement."],
    ["What do I owe in return?", "Credit. Every work that includes, changes or is derived from CrowdCode™, and every work created with it, carries the line \"Created with CrowdCode™. CrowdCode is copyright 2026 Enclawed, Inc., released under MIT license.\" and a complete copy of CrowdCode™'s license."],
  ];
  return `<section class="lp-hero">
  <div class="container">
    <nav class="lp-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / CrowdCode&trade;</nav>
    <div class="section-eyebrow">Free coding agent &middot; <a href="license.html">MIT License with attribution</a> &middot; version ${esc(VERSION)}</div>
    <h1>Enclawed CrowdCode&trade;</h1>
    <p class="lead cc-slogan">${esc(SLOGAN)}</p>
    <p class="lead">The future of sovereign AI coding. For the crowd, by the crowd.</p>
    <p class="cc-secured"><a href="/">Secured by Enclawed&trade;</a></p>
    <p class="lp-downloads" id="cc-downloads"${RELEASED ? ` data-since="${RELEASED}"` : ""}><span class="lp-dl-num">${RELEASED ? "0" : "&mdash;"}</span><span class="lp-dl-label">downloads<br><small>${RELEASED ? `released ${esc(longDate(RELEASED))} &middot; npm installs and GitHub clones` : "release: coming soon"}</small></span></p>
    <div class="hero-actions">
      <a href="#install" class="btn btn-primary">Install &nbsp;&rarr;</a>
      <a href="guide/index.html" class="btn btn-secondary">Read the user guide</a>
      <a href="https://github.com/enclawed/crowdcode" class="btn btn-secondary" target="_blank" rel="noopener noreferrer">Source on GitHub</a>
    </div>
  </div>
</section>
${section(true, "What it does", "Your models. Your code. Every action checked.", `<div class="cc-grid reveal">${features.map(([h, p]) => card(h, p)).join("\n")}</div>`)}
${section(
  false,
  "Install",
  "One line, then <code>ccode</code>.",
  `<div class="cc-prose reveal">
<p><strong>Download the app</strong> (no terminal needed) &mdash; version ${esc(VERSION)}:</p>
<div class="cc-dl">${DOWNLOADS.map(([os, file, note]) => `<a class="cc-dl-item" href="${file.startsWith("https://") ? file : `${RELEASE_URL}/${file}`}" download><strong>${os}</strong><small>${note}</small></a>`).join("")}</div>
<p class="cc-dl-note">The desktop apps are not signed by Apple or Microsoft, so the first launch shows a warning once. <strong>Windows:</strong> click <em>More info</em>, then <em>Run anyway</em>. <strong>macOS:</strong> open <em>System Settings &rsaquo; Privacy &amp; Security</em> and click <em>Open Anyway</em>. <strong>Android:</strong> allow installing from your browser once. Checksums: <a href="${RELEASE_URL}/SHA256SUMS">SHA256SUMS</a>; all files on the <a href="https://github.com/enclawed/crowdcode/releases/tag/v${esc(VERSION)}">release page</a>. Details in <a href="guide/01-install.html">Installing CrowdCode&trade;</a>.</p>
<p>Or from a terminal. <strong>With npm</strong> (any version of Node.js, no <code>sudo</code>; Linux, a DGX Spark or a GPU server through SSH, WSL, macOS, Windows):</p>
<div class="cc-term">npx -y enclawed-crowdcode@latest</div>
<p>It installs CrowdCode&trade; in your home folder (the <code>ccode</code> command, added to your PATH), brings its own Node.js 22 when yours is older, removes any earlier copy, and then runs the setup: it looks at this computer and installs what your models need. <strong>Without Node.js or npm</strong> (Linux, WSL, macOS, Android in Termux, iSH):</p>
<div class="cc-term">curl -fsSL https://enclawed.com/crowdcode/install.sh | bash</div>
<p><strong>Windows, in PowerShell</strong> (no administrator rights; needs Node.js 22 or newer from nodejs.org):</p>
<div class="cc-term">irm https://enclawed.com/crowdcode/install.ps1 | iex</div>
<p>Then, in your project folder, open a new terminal and start working:</p>
<div class="cc-term">ccode            # start working
ccode setup      # change where your models run, and which
ccode doctor     # checks everything, and says how to fix what isn't right</div>
<p><code>npm install -g enclawed-crowdcode</code> works too where npm may write its global folder; on Ubuntu's packaged Node.js it may not (<code>EACCES</code>): use <code>npx -y enclawed-crowdcode@latest</code> there.</p>
<p>The installers (<a href="install.sh">install.sh</a>, <a href="install.ps1">install.ps1</a>) are plain text: read them before you run them. Details for every system are in <a href="guide/01-install.html">Installing CrowdCode&trade;</a>.</p>
<p><strong>Source code on GitHub:</strong> <a href="https://github.com/enclawed/crowdcode" target="_blank" rel="noopener noreferrer">CrowdCode&trade;</a> &middot; <a href="https://github.com/enclawed/enclawed-oss" target="_blank" rel="noopener noreferrer">Enclawed&trade;</a>, the engine that decides every action &middot; <a href="https://github.com/enclawed/enclawed-code" target="_blank" rel="noopener noreferrer">Enclawed Code&trade;</a>, Claude Code under Enclawed.</p>
</div>`,
  "install",
)}
${section(
  true,
  "Platforms",
  "Wherever Node.js runs.",
  `<table class="cc-table reveal"><thead><tr><th>System</th><th>What you get</th></tr></thead><tbody>${platforms.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join("")}</tbody></table>`,
)}
${section(
  false,
  "Secured by Enclawed&trade;",
  "Everything goes through Enclawed.",
  `<div class="cc-prose reveal">
<p>The model's actions, its helpers' actions, and yours: every command, file and recording is decided by the <a href="/">Enclawed</a> engine and recorded in its audit log. CrowdCode&trade; adds no security rules of its own, so one set of rules protects every tool that uses Enclawed.</p>
<div class="cc-term">● shell_exec(rm -rf build)
  Enclawed asks before this runs
  runs code Enclawed can't check: removes build/

   Enter  approve   d  deny   a  always approve in this project   r  approve and report</div>
<p>Read more in <a href="guide/07-safety.html">Safety and undo</a>.</p>
</div>`,
)}
${section(
  true,
  "Documentation",
  "Everything, in one place.",
  `<div class="cc-prose reveal"><p>The user guide covers installing, setting up models, everyday work, talking to CrowdCode&trade; while it works, attachments, model servers, safety, fine-tuning, and a full reference. Every page prints on its own, or as one document.</p></div>
<div class="cc-docs reveal">
  <a class="btn btn-primary" href="guide/index.html">User guide</a>
  <a class="btn btn-secondary" href="guide/all.html">The whole guide on one page</a>
  <a class="btn btn-secondary" href="guide/crowdcode-user-guide.pdf">PDF</a>
  <a class="btn btn-secondary" href="license.html">License and credit</a>
  <a class="btn btn-secondary" href="bug-hunters.html">Bug hunters</a>
</div>`,
  "docs",
)}
<section id="faq" class="section">
  <div class="container">
    <div class="section-head section-head-center reveal">
      <div class="section-eyebrow">FAQ</div>
      <h2>CrowdCode&trade;, answered.</h2>
    </div>
    <div class="h-faq reveal">
${faq.map(([q, a]) => `      <details class="h-faq-item"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n")}
    </div>
  </div>
</section>
<section id="contact" class="section section-cta">
  <div class="container">
    <h2>We the People AI</h2>
    <p class="cta-lead">A free coding agent on your own models, with every action checked.</p>
    <div class="hero-actions h-cta-actions">
      <a href="#install" class="btn btn-primary btn-large">Install CrowdCode&trade;</a>
    </div>
  </div>
</section>`;
}

function licenseBody() {
  const license = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
  return `<section class="lp-hero">
  <div class="container">
    <nav class="lp-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / <a href="index.html">CrowdCode&trade;</a> / License</nav>
    <h1>License and credit</h1>
    <p class="lead">Free to use, copy, change and share, under the MIT License with an attribution requirement.</p>
  </div>
</section>
<section class="section">
  <div class="container"><div class="cc-prose">
    <p>Every work that includes, changes or is derived from CrowdCode&trade;, <strong>and every work created with it</strong> (code, text or other material you produce by using it), carries both:</p>
    <ol>
      <li>this credit:<div class="cc-term">Created with CrowdCode&trade;. CrowdCode is copyright 2026 Enclawed, Inc., released under MIT license.</div></li>
      <li>a complete, unmodified copy of CrowdCode&trade;'s license, below (also <a href="LICENSE.txt">as a file</a>).</li>
    </ol>
    <p>Put both where your work's credits or license information go: its README, a NOTICE or LICENSE file, its documentation, or an &ldquo;about&rdquo; screen. A single source file shared on its own carries the credit in a comment at its top, followed by the license.</p>
    <h2>The license</h2>
    <pre>${esc(license)}</pre>
  </div></div>
</section>`;
}

/** The bug hunters board (scripts/build-leaderboard.mjs's JSON), or null when there is none. */
function loadBoard() {
  const file = args.includes("--leaderboard") ? path.resolve(args[args.indexOf("--leaderboard") + 1]) : path.join(ROOT, "dist", "leaderboard", "leaderboard.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function bugHuntersBody(board) {
  return `<section class="lp-hero">
  <div class="container">
    <nav class="lp-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / <a href="index.html">CrowdCode&trade;</a> / Bug hunters</nav>
    <h1>Bug hunters</h1>
    <p class="lead">The people who find CrowdCode&trade;'s bugs, by their GitHub name, with their say-so.</p>
  </div>
</section>
<section class="section">
  <div class="container"><div class="cc-prose">
    ${leaderboardHtml(board)}
    <h2>Join the hunt</h2>
    <p>Found something that does not work? Run <code>ccode report</code> (or type <code>/report</code> in a session). CrowdCode&trade; shows you the whole report first (versions, system, GPU, the error and redacted log lines; never your code), and files it as an issue on <a href="https://github.com/enclawed/crowdcode/issues">github.com/enclawed/crowdcode</a>. Say yes to the board, and you appear here.</p>
    <p>Ranks: Scout, Tracker (50 points), Hunter (150), Ranger (400), Sentinel (1000), Legend (2500). <code>ccode bugs</code> shows your points, streak and badges. Security vulnerabilities go privately to security@enclawed.com instead, never to a public issue. Read more in <a href="guide/11-bug-reports.html">Reporting bugs</a>.</p>
  </div></div>
</section>`;
}

function main() {
  const c = chrome();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "crowdcode.css"), CSS);
  fs.writeFileSync(path.join(OUT, "downloads.js"), DOWNLOADS_JS);
  fs.writeFileSync(path.join(OUT, "copy.js"), copyJs(".cc-term"));
  fs.writeFileSync(
    path.join(OUT, "index.html"),
    page(c, { title: "CrowdCode™: free coding agent on your own models | enclawed", description: "Enclawed CrowdCode™: a free coding agent on open models you run yourself, with every action checked by Enclawed before it runs. We the People AI.", canonical: `${URL_BASE}/`, body: indexBody() }),
  );
  fs.copyFileSync(path.join(ROOT, "scripts", "install.sh"), path.join(OUT, "install.sh"));
  // The PowerShell installer, for: irm https://enclawed.com/crowdcode/install.ps1 | iex
  fs.copyFileSync(path.join(ROOT, "scripts", "install.ps1"), path.join(OUT, "install.ps1"));
  fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(OUT, "LICENSE.txt"));
  fs.writeFileSync(path.join(OUT, "license.html"), page(c, { title: "CrowdCode™ license and credit | enclawed", description: "CrowdCode™ is free under the MIT License with an attribution requirement: the credit line and the license to include.", canonical: `${URL_BASE}/license`, body: licenseBody() }));
  const board = loadBoard();
  fs.writeFileSync(path.join(OUT, "bug-hunters.html"), page(c, { title: "CrowdCode™ bug hunters | enclawed", description: "The people who find CrowdCode™'s bugs: points, ranks and fixes, by GitHub name, for those who opted in.", canonical: `${URL_BASE}/bug-hunters`, body: bugHuntersBody(board) }));
  console.log(`bug hunters: ${board ? `${board.hunters.length} on the board` : "no leaderboard.json (node scripts/build-leaderboard.mjs makes it): the be-the-first page"}`);
  buildGuide({ out: path.join(OUT, "guide"), pdf: !args.includes("--no-pdf"), home: "../", noindex: !LISTED });
  console.log(`release date: ${RELEASED ?? "not on npm yet (the hero says: coming soon; rebuild after publishing)"}`);
  console.log(`CrowdCode™ section: ${OUT} (${LISTED ? "listed" : "unlisted: noindex, linked from nowhere"})`);
  console.log("publish the site as usual: python3 build-public.py (in the website folder)");
}

main();
