// Attachments: documents, screenshots, photos, audio and video the person
// pastes, drags in or names, turned into what the model reads.
//
// An attachment is the person's own input, like the task they type: CrowdCode™
// adds no security checks of its own to it (security is Enclawed's, and every
// tool call that follows is decided by Enclawed as always). It only reads the
// file, turns documents into text, and sends images, audio and video to a
// model that can take them: the served model when it can, otherwise a local
// media model that describes or transcribes them as text (DESIGN.md 2.1).
// Node built-ins only; `pdftotext` (poppler) is used for PDFs when present.

import { execFile } from "node:child_process";
import { trackChild } from "./lifecycle.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { readZip } from "./zip.mjs";

/** Largest file accepted per kind, in bytes. */
export const LIMITS = { image: 20 << 20, audio: 25 << 20, video: 100 << 20, document: 50 << 20, text: 2 << 20 };
/** Most characters of text one attachment adds to the conversation (the rest is cut, and the model is told). */
export const MAX_TEXT_CHARS = 60_000;

const EXT = {
  image: { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" },
  audio: { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", weba: "audio/webm" },
  video: { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", avi: "video/x-msvideo" },
  document: {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    odt: "application/vnd.oasis.opendocument.text",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odp: "application/vnd.oasis.opendocument.presentation",
    html: "text/html",
    htm: "text/html",
  },
};
const BY_EXT = new Map(Object.entries(EXT).flatMap(([kind, m]) => Object.entries(m).map(([e, mime]) => [e, { kind, mime }])));
/** Kinds that a bare path in the person's message attaches (code and text files need `@path`). */
export const MEDIA_KINDS = new Set(["image", "audio", "video", "document"]);

/** Kind and media type from the first bytes; null when they say nothing. */
export function sniff(b) {
  const s = (a, z) => b.toString("latin1", a, z);
  if (b.length < 12) {
    return null;
  }
  if (b[0] === 0x89 && s(1, 4) === "PNG") return { kind: "image", mime: "image/png" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "image", mime: "image/jpeg" };
  if (s(0, 4) === "GIF8") return { kind: "image", mime: "image/gif" };
  if (s(0, 2) === "BM") return { kind: "image", mime: "image/bmp" };
  if (s(0, 4) === "RIFF") {
    const t = s(8, 12);
    if (t === "WEBP") return { kind: "image", mime: "image/webp" };
    if (t === "WAVE") return { kind: "audio", mime: "audio/wav" };
    if (t === "AVI ") return { kind: "video", mime: "video/x-msvideo" };
  }
  if (s(0, 5) === "%PDF-") return { kind: "document", mime: "application/pdf" };
  if (s(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return { kind: "audio", mime: "audio/mpeg" };
  if (s(0, 4) === "fLaC") return { kind: "audio", mime: "audio/flac" };
  if (s(0, 4) === "OggS") return { kind: "audio", mime: "audio/ogg" };
  if (s(4, 8) === "ftyp") {
    const brand = s(8, 12);
    if (/^M4A|^M4B/.test(brand)) return { kind: "audio", mime: "audio/mp4" };
    return { kind: "video", mime: brand === "qt  " ? "video/quicktime" : "video/mp4" };
  }
  if (b.readUInt32BE(0) === 0x1a45dfa3) return { kind: "video", mime: "video/webm" };
  return null;
}

const looksText = (b) => !b.subarray(0, 8192).includes(0) && !/\uFFFD/.test(b.subarray(0, 8192).toString("utf8").slice(0, -4));

/** What a file is: { kind, mime } (kind: image, audio, video, document, text) or null. */
export function classify(file, head) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const byExt = BY_EXT.get(ext);
  const bySniff = head ? sniff(head) : null;
  if (bySniff && (!byExt || byExt.kind !== "document" || bySniff.kind === "document")) {
    // An audio-only WebM or MP4 keeps its audio extension.
    return byExt && byExt.kind === "audio" && bySniff.kind === "video" ? byExt : bySniff;
  }
  if (byExt) {
    return byExt;
  }
  return head && looksText(head) ? { kind: "text", mime: "text/plain" } : null;
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Read one attachment from disk: { name, path, kind, mime, size, sha256, bytes }. Throws with a reason. */
export function loadAttachment(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) {
    throw new Error(`${file} is not a file`);
  }
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(Math.min(st.size, 8192));
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  const c = classify(file, head);
  if (!c) {
    throw new Error(`${path.basename(file)}: not a kind CrowdCode™ can attach (images, audio, video, PDF, Office/OpenDocument, HTML or text)`);
  }
  if (st.size > LIMITS[c.kind]) {
    throw new Error(`${path.basename(file)} is ${(st.size / 2 ** 20).toFixed(1)} MB; the limit for ${c.kind} is ${LIMITS[c.kind] >> 20} MB`);
  }
  const bytes = fs.readFileSync(file);
  return { name: path.basename(file), path: file, ...c, size: bytes.length, sha256: sha256(bytes), bytes };
}

// ---------- paths in the person's message ----------

const isWsl = () => process.platform === "linux" && (Boolean(process.env.WSL_DISTRO_NAME) || /microsoft/i.test(safeRead("/proc/version")));
function safeRead(f) {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return "";
  }
}

/** A Windows path as this system sees it (C:\x -> /mnt/c/x under WSL); null when it cannot be one here. */
export function fromWindowsPath(p, { platform = process.platform, wsl = isWsl() } = {}) {
  if (platform === "win32") {
    return p;
  }
  if (!wsl) {
    return null;
  }
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (drive) {
    return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  }
  const unc = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\(.*)$/i.exec(p);
  return unc ? `/${unc[1].replace(/\\/g, "/")}` : null;
}

function resolveCandidate(raw, { cwd, home, platform, wsl }) {
  // The path rules of the system the paths are for (tests give another one than the host's).
  const P = platform === "win32" ? path.win32 : path.posix;
  let p = raw;
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p, { windows: platform === "win32" });
    } catch {
      return null;
    }
  } else if (/^[A-Za-z]:[\\/]|^\\\\/.test(p)) {
    p = fromWindowsPath(p, { platform, wsl });
    if (!p) {
      return null;
    }
  } else if (p === "~" || p.startsWith("~/")) {
    p = P.join(home, p.slice(1));
  }
  return P.resolve(cwd, p);
}

/**
 * Find the files a message attaches, as a terminal pastes or drops them:
 * `@path` (any file, quoted with "..." or '...' when it has spaces), and bare
 * absolute, `~/`, `file://` or Windows paths (quoted, or with backslash-escaped
 * spaces) to images, audio, video or documents. Each found path is replaced in
 * the text by `[attachment N: name]`. Returns { text, files }.
 */
export function findAttachmentPaths(line, { cwd = process.cwd(), home = os.homedir(), platform = process.platform, wsl = isWsl(), exists = defaultExists } = {}) {
  const files = [];
  const ctx = { cwd, home, platform, wsl };
  // One alternation, scanned left to right: @"q" | @'q' | @bare | "q" | 'q' | bare path.
  const re = /(^|\s)(@?)(?:"([^"]+)"|'([^']+)'|((?:\\ |[^\s])+))/g;
  const text = line.replace(re, (m, lead, at, dq, sq, bare) => {
    let raw = dq ?? sq ?? bare;
    let tail = "";
    if (bare !== undefined) {
      if (!at && !/^(?:file:\/\/|~\/|\/|[A-Za-z]:\\|\\\\)/.test(raw)) {
        return m;
      }
      // Backslash-escaped spaces (macOS and Linux terminals); Windows paths keep their backslashes.
      if (!/^[A-Za-z]:\\|^\\\\/.test(raw)) {
        raw = raw.replace(/\\(.)/g, "$1");
      }
    }
    let file = resolveCandidate(raw, ctx);
    if ((!file || !exists(file)) && bare !== undefined) {
      // A path at the end of a sentence: "look at /tmp/shot.png."
      tail = /[),.;:!?]+$/.exec(raw)?.[0] ?? "";
      file = tail ? resolveCandidate(raw.slice(0, -tail.length), ctx) : null;
    }
    if (!file || !exists(file)) {
      return m;
    }
    const kind = BY_EXT.get(path.extname(file).slice(1).toLowerCase())?.kind;
    if (!at && !MEDIA_KINDS.has(kind)) {
      return m;
    }
    let n = files.indexOf(file);
    if (n < 0) {
      files.push(file);
      n = files.length - 1;
    }
    return `${lead}[attachment ${n + 1}: ${path.basename(file)}]${tail}`;
  });
  return { text, files };
}

function defaultExists(f) {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
}

// ---------- documents to text ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** Text of an XML part: paragraph-like elements become lines, tabs and breaks kept. */
function xmlText(xml, { para = /<\/(?:w:p|a:p|text:p|text:h)>/g } = {}) {
  return decodeEntities(
    xml
      .replace(para, "\n")
      .replace(/<(?:w:tab|text:tab)\b[^>]*\/>/g, "\t")
      .replace(/<(?:w:br|a:br|text:line-break)\b[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const byNumber = (a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);

function officeText(bytes, ext) {
  const z = readZip(bytes);
  const part = (n) => (z.has(n) ? z.get(n)().toString("utf8") : null);
  if (ext === "docx") {
    return xmlText(part("word/document.xml") ?? "");
  }
  if (ext === "pptx") {
    const slides = [...z.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
    return slides.map((n, i) => `--- slide ${i + 1} ---\n${xmlText(part(n))}`).join("\n\n");
  }
  if (ext === "xlsx") {
    const shared = [...(part("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1]));
    const sheets = [...z.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber);
    return sheets
      .map((n, i) => {
        const rows = [...part(n).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
          [...r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
            .map((c) => {
              const t = /\bt="([^"]+)"/.exec(c[1])?.[1];
              const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? "")?.[1];
              if (t === "s") return shared[Number(v)] ?? "";
              if (t === "inlineStr") return xmlText(c[2] ?? "");
              return v !== undefined ? decodeEntities(v) : "";
            })
            .join("\t"),
        );
        return `--- sheet ${i + 1} ---\n${rows.join("\n")}`;
      })
      .join("\n\n");
  }
  // OpenDocument: everything is in content.xml.
  return xmlText(part("content.xml") ?? "", { para: /<\/(?:text:p|text:h|table:table-row)>/g });
}

function htmlText(html) {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|pre|section|article|header|footer|table)>/gi, "\n")
      .replace(/<\/t[dh]>/gi, "\t")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function run(cmd, args, { input = null, timeoutMs = 60_000, encoding = "utf8" } = {}) {
  return new Promise((resolve) => {
    const child = trackChild(execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 256 << 20, encoding, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, stdout, stderr: String(stderr ?? "") })));
    if (input !== null) {
      child.stdin.end(input);
    }
  });
}

/** PDF text with poppler's pdftotext when it is installed (all OSes); null otherwise. */
async function pdftotext(file) {
  const r = await run("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"]);
  return r.ok ? r.stdout.replace(/\f/g, "\n--- page break ---\n").trim() : r.code === "ENOENT" ? null : "";
}

/**
 * A built-in PDF text reader for when pdftotext is missing (common on Windows
 * and macOS): reads every object (also inside object streams), inflates
 * content streams, follows the fonts' ToUnicode maps (how most PDFs written
 * today store their text) and collects what Tj, TJ, ' and " show. It does not
 * lay out columns or tables; its output is checked for sense before use.
 */
export function pdfTextBuiltin(bytes) {
  const src = bytes.toString("latin1");
  const objects = pdfObjects(bytes, src);
  const body = (n) => objects.get(n)?.dict ?? "";
  const fonts = new Map();
  const cmaps = new Map();
  const cmapOf = (n) => {
    if (!cmaps.has(n)) {
      const o = objects.get(n);
      cmaps.set(n, o?.stream ? parseCMap(o.stream().toString("latin1")) : null);
    }
    return cmaps.get(n);
  };
  // Font resources: /Font << /F1 4 0 R ... >>, or /Font 12 0 R pointing at such a dictionary.
  for (const o of objects.values()) {
    for (const m of o.dict.matchAll(/\/Font\s*(?:<<([\s\S]*?)>>|(\d+)\s+\d+\s+R)/g)) {
      const entries = m[1] ?? body(Number(m[2])).replace(/^\s*<<|>>\s*$/g, "");
      for (const f of entries.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
        const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(body(Number(f[2])));
        const cmap = tu ? cmapOf(Number(tu[1])) : null;
        if (cmap && !fonts.has(f[1])) {
          fonts.set(f[1], cmap);
        }
      }
    }
  }
  const out = [];
  for (const o of objects.values()) {
    if (!o.stream || /\/Subtype\s*\/(Image|XML|Type1C|CIDFontType0C|OpenType)|\/Type\s*\/(XRef|ObjStm|Metadata|EmbeddedFile)|\/Length[123]\b|\/CMapName|\/FunctionType/.test(o.dict)) {
      continue;
    }
    let data;
    try {
      data = o.stream();
    } catch {
      continue;
    }
    const cs = data.toString("latin1");
    if (/begincmap/.test(cs)) {
      continue;
    }
    const text = contentStreamText(cs, fonts);
    if (text.trim()) {
      out.push(text);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Every object: Map number -> { dict, stream?: () => Buffer (decoded) }. */
function pdfObjects(bytes, src) {
  const objects = new Map();
  const re = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    const end = src.indexOf("endobj", start);
    if (end < 0) {
      break;
    }
    const text = src.slice(start, end);
    const si = /\bstream\r?\n/.exec(text);
    const dict = si ? text.slice(0, si.index) : text;
    const o = { dict };
    if (si) {
      const from = start + si.index + si[0].length;
      const to = src.lastIndexOf("endstream", end);
      o.stream = () => decodeStream(dict, bytes.subarray(from, to > from ? to : end));
    }
    objects.set(Number(m[1]), o);
    re.lastIndex = end;
  }
  // Objects packed in object streams (PDF 1.5+).
  for (const o of [...objects.values()]) {
    if (!o.stream || !/\/Type\s*\/ObjStm/.test(o.dict)) {
      continue;
    }
    try {
      const data = o.stream().toString("latin1");
      const first = Number(/\/First\s+(\d+)/.exec(o.dict)?.[1]);
      const nums = data.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < nums.length; i += 2) {
        const end = i + 3 < nums.length ? first + nums[i + 3] : data.length;
        if (!objects.has(nums[i])) {
          objects.set(nums[i], { dict: data.slice(first + nums[i + 1], end) });
        }
      }
    } catch {
      // a damaged object stream: skip it
    }
  }
  return objects;
}

function decodeStream(dict, raw) {
  if (/\/FlateDecode/.test(dict)) {
    return zlib.inflateSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  }
  if (/\/Filter/.test(dict)) {
    throw new Error("unsupported filter");
  }
  return raw;
}

/** A ToUnicode CMap: { bytes: code length, map: Map code -> text }. */
function parseCMap(cm) {
  const map = new Map();
  const u16 = (hex) => {
    const b = Buffer.from(hex.length % 4 ? hex.padStart(Math.ceil(hex.length / 4) * 4, "0") : hex, "hex");
    return b.swap16().toString("utf16le");
  };
  const space = /begincodespacerange\s*<([0-9A-Fa-f]+)>/.exec(cm);
  const bytes = space ? space[1].length / 2 : 2;
  for (const blk of cm.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) {
      map.set(parseInt(p[1], 16), u16(p[2]));
    }
  }
  for (const blk of cm.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(r[1], 16);
      const hi = Math.min(parseInt(r[2], 16), lo + 65535);
      if (r[3] !== undefined) {
        const base = Buffer.from(r[3].length % 4 ? r[3].padStart(Math.ceil(r[3].length / 4) * 4, "0") : r[3], "hex");
        for (let c = lo; c <= hi; c++) {
          const b = Buffer.from(base);
          b.writeUInt16BE((b.readUInt16BE(b.length - 2) + (c - lo)) & 0xffff, b.length - 2);
          map.set(c, b.swap16().toString("utf16le"));
        }
      } else {
        [...r[4].matchAll(/<([0-9A-Fa-f]+)>/g)].forEach((d, i) => map.set(lo + i, u16(d[1])));
      }
    }
  }
  return { bytes, map };
}

function pdfStringBytes(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_, e) => {
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 0xff);
    return { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" }[e] ?? "";
  });
}

/** One shown string (literal or hex, as a latin1 byte string) in the current font. */
function showText(raw, cmap) {
  if (!cmap) {
    return raw;
  }
  let out = "";
  for (let i = 0; i + cmap.bytes <= raw.length; i += cmap.bytes) {
    let code = 0;
    for (let k = 0; k < cmap.bytes; k++) {
      code = code * 256 + raw.charCodeAt(i + k);
    }
    out += cmap.map.get(code) ?? "";
  }
  return out;
}

const hexBytes = (h) => {
  const hex = h.replace(/\s/g, "");
  return Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex").toString("latin1");
};

function contentStreamText(cs, fonts = new Map()) {
  if (!/\bBT\b/.test(cs)) {
    return "";
  }
  let out = "";
  let cmap = null;
  // A new line only when the text moves up or down (many PDFs place every glyph on its own).
  let y = null;
  const moveTo = (ny) => {
    if (y !== null && Math.abs(ny - y) > 0.5 && !out.endsWith("\n")) {
      out += "\n";
    }
    y = ny;
  };
  const N = String.raw`(-?\d*\.?\d+)`;
  const tok = new RegExp(
    String.raw`\((?:\\[\s\S]|[^\\)])*\)|\[(?:\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]*>|[^\]])*\]|<[0-9A-Fa-f\s]*>|\/([^\s/[\]()<>]+)\s+-?[\d.]+\s+Tf\b|` +
      `${N}\\s+${N}\\s+(?:Td|TD)\\b|-?[\\d.]+\\s+-?[\\d.]+\\s+-?[\\d.]+\\s+-?[\\d.]+\\s+-?[\\d.]+\\s+${N}\\s+Tm\\b|\\b(?:Tj|TJ|T\\*|BT)\\b|'|"`,
    "g",
  );
  let pending = [];
  let t;
  while ((t = tok.exec(cs))) {
    const v = t[0];
    if (t[1] !== undefined) {
      cmap = fonts.get(t[1]) ?? null;
    } else if (t[3] !== undefined) {
      moveTo((y ?? 0) + Number(t[3]));
    } else if (t[4] !== undefined) {
      moveTo(Number(t[4]));
    } else if (v === "BT") {
      // the text matrix starts again at the origin; the next Tm or Td places it
    } else if (v === "T*") {
      moveTo((y ?? 0) - 1000);
    } else if (v[0] === "(" || v[0] === "[" || v[0] === "<") {
      pending.push(v);
      continue;
    } else if (v === "Tj" || v === "'" || v === '"' || v === "TJ") {
      const last = pending.pop() ?? "";
      if (v === "'" || v === '"') moveTo((y ?? 0) - 1000);
      if (last[0] === "(") {
        out += showText(pdfStringBytes(last.slice(1, -1)), cmap);
      } else if (last[0] === "<") {
        out += showText(hexBytes(last.slice(1, -1)), cmap);
      } else if (last[0] === "[") {
        for (const p of last.slice(1, -1).matchAll(/\((?:\\[\s\S]|[^\\)])*\)|<([0-9A-Fa-f\s]*)>|(-?\d*\.?\d+)/g)) {
          if (p[2] !== undefined) {
            if (Number(p[2]) < -200 && !/\s$/.test(out)) out += " ";
          } else if (p[1] !== undefined) {
            out += showText(hexBytes(p[1]), cmap);
          } else {
            out += showText(pdfStringBytes(p[0].slice(1, -1)), cmap);
          }
        }
      }
    }
    pending = [];
  }
  return out.replace(/[ \t]*\n[ \t\n]*/g, "\n");
}

const sensible = (s) => {
  const sample = s.slice(0, 5000);
  const good = (sample.match(/[\p{L}\p{N}\s.,;:'"()\-]/gu) ?? []).length;
  return sample.length > 0 && good / sample.length > 0.8;
};

/** A document's text: { text, via } or throws with what to do. */
export async function documentText(att) {
  const ext = path.extname(att.name).slice(1).toLowerCase();
  if (att.mime === "application/pdf") {
    const viaTool = await pdftotext(att.path);
    if (viaTool) {
      return { text: viaTool, via: "pdftotext" };
    }
    const built = pdfTextBuiltin(att.bytes);
    if (built && sensible(built)) {
      return { text: built, via: "built-in PDF reader (install poppler's pdftotext for better text)" };
    }
    throw new Error(
      viaTool === null
        ? `${att.name}: no readable text found by the built-in PDF reader; install poppler's pdftotext (Linux: poppler-utils, macOS: brew install poppler, Windows: poppler from conda-forge or MSYS2), or attach screenshots of its pages`
        : `${att.name}: the PDF has no text layer (a scan?); attach screenshots of its pages instead`,
    );
  }
  if (att.mime === "text/html") {
    return { text: htmlText(att.bytes.toString("utf8")), via: "html" };
  }
  return { text: officeText(att.bytes, ext), via: ext };
}

// ---------- what the model reads ----------

const dataUri = (att) => `data:${att.mime};base64,${att.bytes.toString("base64")}`;

/** The chat content part for one image, audio or video attachment. */
export function mediaPart(att) {
  if (att.kind === "image") {
    return { type: "image_url", image_url: { url: dataUri(att) } };
  }
  if (att.kind === "audio") {
    const format = { "audio/wav": "wav", "audio/mpeg": "mp3" }[att.mime];
    return format ? { type: "input_audio", input_audio: { data: att.bytes.toString("base64"), format } } : { type: "audio_url", audio_url: { url: dataUri(att) } };
  }
  return { type: "video_url", video_url: { url: dataUri(att) } };
}

const clip = (text) => (text.length > MAX_TEXT_CHARS ? { text: text.slice(0, MAX_TEXT_CHARS), cut: text.length - MAX_TEXT_CHARS } : { text, cut: 0 });

const framed = (n, att, body, note = "") => `<attachment n="${n}" name="${att.name}" kind="${att.kind}" type="${att.mime}"${note}>\n${body}\n</attachment>`;

export const DESCRIBE_PROMPT = {
  image:
    "Describe this image for a coding assistant that cannot see it. First transcribe every piece of visible text exactly (code, error messages, stack traces, terminal output, labels, numbers), keeping line breaks and indentation. Then describe the layout, UI elements, diagrams, charts or photo content precisely. Report only what is in the image; do not guess at what is not visible.",
  audio: "Transcribe this audio for a coding assistant that cannot hear it: every word verbatim, with speaker changes and timestamps where they help. Then note any other sounds that matter. Report only what is in the audio.",
  video:
    "Describe this video for a coding assistant that cannot watch it: what happens, step by step, with timestamps; transcribe all on-screen text and code exactly, and any speech verbatim. Report only what is in the video; if there is no speech, say so.",
};

/**
 * The person's message as chat content: their text, then each attachment.
 * Text and documents become text; images, audio and video go to the model as
 * themselves when it takes that kind (`modalities`), otherwise to
 * `describe(att, prompt)` -> { text, model } | null (a media model), whose
 * text is sent instead.
 * Returns { content, records } where records are the attachment digests
 * (for the receipt and the training candidate).
 */
export async function userContent(task, atts, { modalities = new Set(), describe = null, onInfo = () => {} } = {}) {
  if (!atts.length) {
    return { content: task, records: [] };
  }
  const parts = [{ type: "text", text: task }];
  const records = [];
  for (const [i, att] of atts.entries()) {
    const n = i + 1;
    const rec = { n, name: att.name, kind: att.kind, mime: att.mime, size: att.size, sha256: att.sha256, sent_as: null };
    if (att.kind === "text" || att.kind === "document") {
      const { text, via } = att.kind === "text" ? { text: att.bytes.toString("utf8"), via: "text" } : await documentText(att);
      const c = clip(text);
      parts.push({ type: "text", text: framed(n, att, c.text, c.cut ? ` truncated="${c.cut} characters left out"` : "") });
      rec.sent_as = att.kind === "text" ? "text" : `text (${via})`;
      onInfo(`attached ${att.name}: ${text.length.toLocaleString("en-US")} characters of text${c.cut ? `, cut to ${MAX_TEXT_CHARS.toLocaleString("en-US")}` : ""}`);
    } else if (modalities.has(att.kind)) {
      parts.push({ type: "text", text: `[attachment ${n}: ${att.name}, ${att.kind}, ${att.mime}]` }, mediaPart(att));
      rec.sent_as = att.kind;
      onInfo(`attached ${att.name} (${att.kind}, ${(att.size / 1024).toFixed(0)} KB)`);
    } else {
      // The person's request is not sent with it: media models then report it as if it were in the file.
      const d = describe ? await describe(att, DESCRIBE_PROMPT[att.kind]) : null;
      if (!d) {
        throw new Error(
          `${att.name}: the served model cannot take ${att.kind}, and no local model that can was found. Serve one (for example \`PORT=8001 LORA=0 scripts/vllm-serve.sh ~/models/Qwen2.5-Omni-7B\` for images, audio and video, or a vision model in Ollama) and CrowdCode™ will use it to describe ${att.kind} for the coding model; --media-model and --media-base-url pick it explicitly.`,
        );
      }
      const verb = att.kind === "audio" ? "transcribed" : "described";
      onInfo(`${att.name}: ${verb} by ${d.model} (the served model cannot take ${att.kind})`);
      const c = clip(d.text);
      parts.push({ type: "text", text: framed(n, att, c.text, ` ${verb}-by="${d.model}"`) });
      rec.sent_as = `text (${verb} by ${d.model})`;
    }
    records.push(rec);
  }
  // Servers that only take plain strings still work when everything became text.
  const content = parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n\n") : parts;
  return { content, records };
}

/** A message's content without media bytes (for training candidates): media parts become a digest note. */
export function withoutMedia(content, records = []) {
  if (!Array.isArray(content)) {
    return content;
  }
  let m = 0;
  const media = records.filter((r) => ["image", "audio", "video"].includes(r.sent_as));
  return content.map((p) => {
    if (p.type === "text") {
      return p;
    }
    const r = media[m++];
    return { type: "text", text: `[${r?.kind ?? "media"} not kept: ${r?.name ?? ""} sha256 ${r?.sha256 ?? ""}]` };
  });
}
