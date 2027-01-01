// The fixed list of label classes for fine-tuning: fields and topics covering
// every use of the models, not only coding. Sessions are labeled with one topic
// (labels.mjs), so the person can choose what the model learns by field; every
// adapter records the topics it learned (finetune.mjs), so adapters can be
// grouped per base model and per topic (a catalog or marketplace reads the
// patch manifest alone).
//
// Ids are stable: once published, a topic id never changes meaning and is never
// reused. New topics may be added (a new TAXONOMY_VERSION); retired ones stay
// listed as `retired: true` so old adapters keep their labels.

export const TAXONOMY_VERSION = "crowdcode-taxonomy-v1";

const T = (id, name, topics) => ({ id, name, topics: topics.map(([tid, tname]) => ({ id: `${id}.${tid}`, name: tname })) });

export const TAXONOMY = [
  T("software", "Software engineering", [
    ["general", "general programming"],
    ["backend", "backend and APIs"],
    ["frontend", "web frontend and UI"],
    ["mobile", "mobile apps"],
    ["desktop", "desktop apps"],
    ["embedded", "embedded and firmware"],
    ["games", "game development"],
    ["languages", "programming languages and compilers"],
    ["architecture", "architecture and design"],
    ["refactoring", "refactoring and code review"],
    ["scripting", "scripting and automation"],
  ]),
  T("quality", "Testing and debugging", [
    ["testing", "testing"],
    ["debugging", "debugging"],
    ["performance", "performance and profiling"],
    ["analysis", "static analysis and linting"],
  ]),
  T("ops", "Infrastructure and operations", [
    ["devops", "DevOps and CI/CD"],
    ["cloud", "cloud platforms"],
    ["containers", "containers and orchestration"],
    ["networking", "networking"],
    ["os", "operating systems and shell"],
    ["observability", "monitoring and observability"],
  ]),
  T("data", "Data", [
    ["databases", "databases and SQL"],
    ["engineering", "data engineering and pipelines"],
    ["analytics", "analytics and visualization"],
    ["spreadsheets", "spreadsheets"],
  ]),
  T("ai", "Artificial intelligence", [
    ["ml", "machine learning"],
    ["deep", "deep learning"],
    ["llm", "language models and agents"],
    ["vision", "computer vision"],
    ["nlp", "natural language processing"],
    ["rl", "reinforcement learning"],
    ["mlops", "training and serving models"],
  ]),
  T("security", "Security", [
    ["appsec", "application security"],
    ["crypto", "cryptography"],
    ["offensive", "offensive security and CTF"],
    ["defensive", "defensive security and forensics"],
    ["privacy", "privacy and compliance"],
  ]),
  T("math", "Mathematics", [
    ["algebra", "algebra"],
    ["analysis", "analysis and calculus"],
    ["probability", "probability and statistics"],
    ["discrete", "discrete mathematics and combinatorics"],
    ["numerical", "numerical methods"],
    ["optimization", "optimization"],
    ["geometry", "geometry and topology"],
    ["logic", "logic and proofs"],
  ]),
  T("physics", "Physics", [
    ["mechanics", "classical mechanics"],
    ["em", "electromagnetism and optics"],
    ["thermo", "thermodynamics and statistical physics"],
    ["quantum", "quantum physics"],
    ["relativity", "relativity, astrophysics and cosmology"],
    ["condensed", "condensed matter and materials"],
    ["fluids", "fluids and plasma"],
    ["nuclear", "nuclear and particle physics"],
    ["computational", "computational physics and simulation"],
  ]),
  T("chemistry", "Chemistry", [
    ["general", "general and inorganic chemistry"],
    ["organic", "organic chemistry"],
    ["physical", "physical chemistry"],
    ["computational", "computational chemistry"],
    ["biochemistry", "biochemistry"],
  ]),
  T("life", "Life sciences and medicine", [
    ["biology", "biology"],
    ["bioinformatics", "bioinformatics and genomics"],
    ["medicine", "medicine and health"],
    ["neuroscience", "neuroscience"],
    ["ecology", "ecology and environment"],
  ]),
  T("earth", "Earth and space", [
    ["climate", "climate and atmosphere"],
    ["geoscience", "geology and geophysics"],
    ["gis", "geography and GIS"],
    ["space", "space and remote sensing"],
  ]),
  T("engineering", "Engineering", [
    ["electrical", "electrical and electronics"],
    ["hardware", "digital hardware and HDL"],
    ["mechanical", "mechanical"],
    ["civil", "civil and structural"],
    ["aerospace", "aerospace"],
    ["robotics", "robotics and control"],
    ["signal", "signal processing"],
  ]),
  T("business", "Business, finance and law", [
    ["finance", "finance and trading"],
    ["accounting", "accounting"],
    ["economics", "economics"],
    ["product", "business and product"],
    ["legal", "law and contracts"],
  ]),
  T("writing", "Writing and language", [
    ["technical", "technical documentation"],
    ["academic", "academic and scientific writing"],
    ["creative", "creative writing"],
    ["translation", "translation and languages"],
    ["communication", "email and communication"],
  ]),
  T("education", "Education", [
    ["teaching", "teaching and tutoring"],
    ["curriculum", "courses and exercises"],
  ]),
  T("media", "Arts and media", [
    ["design", "graphic and UI design"],
    ["audio", "music and audio"],
    ["video", "video and animation"],
    ["3d", "3D and graphics"],
  ]),
  T("other", "Other", [["other", "other"]]),
];

export const TOPICS = TAXONOMY.flatMap((d) => d.topics.map((t) => ({ ...t, domain: d.id, domainName: d.name })));
const BY_ID = new Map(TOPICS.map((t) => [t.id, t]));
export const OTHER = "other.other";

/**
 * The kinds of coding work (what a session did, beside its topic): sessions are
 * labeled with one, and the benchmark's tasks are of these kinds, so its score
 * can be weighted the way the person actually works (bench.mjs WORK_WEIGHTS).
 */
export const WORK_KINDS = Object.freeze({
  bugfix: "fix a bug in existing code",
  feature: "add or extend functionality",
  refactor: "restructure code without changing what it does",
  tests: "write or improve tests",
  debug: "find the cause of an error, crash or failing test and fix it",
  config: "build, packaging, configuration or dependency work",
  script: "write a one-off script or data processing",
  explain: "understand or explain existing code, answer questions about it",
});

export const topic = (id) => BY_ID.get(id) ?? null;
export const domainOf = (id) => (BY_ID.get(id)?.domain ?? (TAXONOMY.some((d) => d.id === id) ? id : null));
/** "Physics › quantum physics" */
export const topicLabel = (id) => (BY_ID.has(id) ? `${BY_ID.get(id).domainName} › ${BY_ID.get(id).name}` : id);

/**
 * A field or topic named by the person ("physics", "physics.quantum", "quantum",
 * a prefix): the topic ids it covers, or null.
 */
export function resolveTopics(name) {
  const q = String(name).trim().toLowerCase();
  if (!q) {
    return null;
  }
  if (BY_ID.has(q)) {
    return [q];
  }
  const d = TAXONOMY.find((x) => x.id === q || x.name.toLowerCase() === q) ?? TAXONOMY.find((x) => x.id.startsWith(q) || x.name.toLowerCase().startsWith(q));
  if (d) {
    return d.topics.map((t) => t.id);
  }
  const t = TOPICS.filter((x) => x.name.toLowerCase().includes(q) || x.id.split(".")[1].startsWith(q));
  return t.length ? t.map((x) => x.id) : null;
}

/** The list as the labeler reads it: one "id: domain › topic" per line. */
export function taxonomyText() {
  return TOPICS.map((t) => `${t.id}: ${t.domainName} › ${t.name}`).join("\n");
}

/** What an adapter learned, by topic and field, from its lessons' topics: for its manifest and patch. */
export function adapterLabels(topicIds) {
  const n = topicIds.length || 1;
  const count = (ids) => [...ids.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]);
  const topics = count(topicIds.map((x) => (BY_ID.has(x) ? x : OTHER))).map(([id, k]) => ({ id, name: BY_ID.get(id).name, domain: BY_ID.get(id).domain, lessons: k, share: Math.round((1000 * k) / n) / 1000 }));
  const domains = count(topicIds.map((x) => domainOf(x) ?? "other")).map(([id, k]) => ({ id, name: TAXONOMY.find((d) => d.id === id)?.name ?? id, lessons: k, share: Math.round((1000 * k) / n) / 1000 }));
  return { taxonomy: TAXONOMY_VERSION, topics, domains };
}
