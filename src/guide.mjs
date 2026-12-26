// The user guide (docs/guide/*.md), shipped with CrowdCode™, as something the
// model can answer from: the guide is split into sections, a question is
// matched against them (BM25 over words, headings weighted), and the best
// sections go to the model with the question (retrieval-augmented answers,
// Node built-ins only). Used by `/guide QUESTION`, `ccode guide QUESTION`,
// and, quietly, for tasks that ask about CrowdCode™ itself.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GUIDE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "guide");

const STOP = new Set("a an and are as at be but by can do does for from how i if in is it its me my of on or so that the this to was what when where which who why will with you your yours it's i'm doesn't don't".split(" "));

/** Words of a text, lower-cased, light stemming, stop words out. */
export function words(text) {
  return String(text)
    .toLowerCase()
    .replace(/[`*_#>|[\]()]/g, " ")
    .split(/[^a-z0-9™.+-]+/)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((w) => w && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ies|es|s|ing|ed)$/, (m) => (m === "ies" ? "y" : "")) : w));
}

/** The guide as sections: [{ page, title, heading, text, file }]. */
export function loadGuide(dir = GUIDE_DIR) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.md$/.test(f)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const md = fs.readFileSync(path.join(dir, f), "utf8");
    const page = (/^#\s+(.+)$/m.exec(md)?.[1] ?? f).trim();
    let heading = page;
    let buf = [];
    // Paragraph-sized chunks (code blocks and tables kept whole), each labeled with its section.
    const flush = () => {
      const text = buf.join("\n").trim();
      buf = [];
      if (!text) {
        return;
      }
      const paras = text.split(/\n{2,}(?=[^\s`|])/);
      let chunk = "";
      for (const p of paras) {
        if (chunk && chunk.length + p.length > 700) {
          out.push({ page, heading, text: chunk.trim(), file: f });
          chunk = "";
        }
        chunk += `${p}\n\n`;
      }
      if (chunk.trim()) {
        out.push({ page, heading, text: chunk.trim(), file: f });
      }
    };
    let inCode = false;
    for (const line of md.split("\n")) {
      if (/^```/.test(line)) {
        inCode = !inCode;
      }
      const h = !inCode && /^(#{1,3})\s+(.+)$/.exec(line);
      if (h) {
        flush();
        heading = h[1].length === 1 ? page : h[2].trim();
        continue;
      }
      buf.push(line);
    }
    flush();
  }
  return out;
}

/** The `k` sections that best match `question` (BM25; heading and page words count twice). */
export function retrieve(question, sections = loadGuide(), k = 4) {
  const q = [...new Set(words(question))];
  if (!q.length || !sections.length) {
    return [];
  }
  const docs = sections.map((s) => {
    const w = [...words(s.text), ...words(s.heading), ...words(s.heading), ...words(s.page)];
    const tf = new Map();
    for (const x of w) {
      tf.set(x, (tf.get(x) ?? 0) + 1);
    }
    return { s, tf, len: w.length };
  });
  const avg = docs.reduce((a, d) => a + d.len, 0) / docs.length;
  const df = new Map(q.map((t) => [t, docs.filter((d) => d.tf.has(t)).length]));
  const k1 = 1.4;
  const b = 0.75;
  return docs
    .map((d) => {
      let score = 0;
      for (const t of q) {
        const f = d.tf.get(t) ?? 0;
        if (!f) {
          continue;
        }
        const idf = Math.log(1 + (docs.length - df.get(t) + 0.5) / (df.get(t) + 0.5));
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg));
      }
      return { ...d.s, score };
    })
    .filter((r) => r.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, k);
}

/** Guide excerpts as text for the model, each labeled "Page › Section". */
export function excerpts(found) {
  return found.map((s) => `### ${s.page} › ${s.heading}\n${s.text}`).join("\n\n");
}

export const GUIDE_SYSTEM =
  "You answer questions about Enclawed CrowdCode™ (the coding agent this person is using) from the excerpts of its user guide given below, and nothing else. " +
  "Be brief and practical: give the exact command when there is one. Name the sections you used as [Page › Section]. " +
  "If the excerpts don't answer the question, say the guide doesn't cover it and suggest `/help` or `ccode --help`. Always write the product name as CrowdCode™.";

/** Messages for a guide question, or null when the guide has nothing on it. */
export function guideMessages(question, sections = loadGuide()) {
  const found = retrieve(question, sections);
  if (!found.length) {
    return null;
  }
  return {
    found,
    messages: [
      { role: "system", content: GUIDE_SYSTEM },
      { role: "user", content: `User guide excerpts:\n\n${excerpts(found)}\n\nQuestion: ${question}` },
    ],
  };
}

/** Whether a task asks about CrowdCode™ itself (then guide excerpts are added to it). */
export const ABOUT_CROWDCODE = /\b(crowd\s?code|ccode|enclawed|\/guide|\/undo|\/paste|ccode setup|model servers?|run receipt)\b/i;

/**
 * Whether a message is about CrowdCode™ itself (its user guide answers it). Enclawed, Inc. the company,
 * or "Enclawed" next to a company or a business, is not: the guide does not describe the company.
 */
export function aboutCrowdCode(text) {
  const t = String(text ?? "");
  if (!ABOUT_CROWDCODE.test(t)) {
    return false;
  }
  const company = /\benclawed,?\s+inc\b|\b(company|companies|business|startup|founder|founded|ceo|investors?|revenue|vitatech)\b/i.test(t);
  return !company || /\b(crowd\s?code|ccode|\/guide|\/undo|\/paste)\b/i.test(t);
}
