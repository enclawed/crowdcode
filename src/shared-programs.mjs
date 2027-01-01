// "Windows sandbox: shared programs": objects other programs on this PC grant to every Windows
// sandbox (an RPC endpoint of a SYSTEM service, a program's shared memory), which Enclawed's
// containment finds by itself. The person decides once per object whether contained commands
// may reach it ("allow") or not ("block"); Enclawed keeps the choice in its own state and
// enforces it (docs/security/windows-appcontainer.md in Enclawed). CrowdCode™ only asks:
// the setup's step, the menu's dialog, the terminal setup's list, and the card a session shows
// when a run meets an object no one decided yet. Nothing here names a program: the list, the
// owner, the publisher, the risk and the words come from Enclawed.
//
// Enclawed's calls: fw.containment.listSharedObjects() -> [{ id, type, name, ownerName,
// publisher, runsAsSystem, elevated, access, risk, canBlockWithoutAdmin, blurb, choice,
// defaultBlock }], and fw.containment.setSharedObjectChoices({ id: "block"|"allow" }, ctx),
// which asks Enclawed's second factor when a recorded choice is changed (but allow to block).

/** What each risk class means, in the badge and the terminal list. */
export const RISK_WORDS = Object.freeze({
  escape: "could act outside the sandbox",
  tamper: "could change that program's data",
  read: "could only read",
});

/** Enclawed's calls, or null when this Enclawed or this computer has none (off Windows: never). */
export function sharedApi(fw, platform = process.platform) {
  const c = fw?.containment;
  if (platform !== "win32" || typeof c?.listSharedObjects !== "function" || typeof c?.setSharedObjectChoices !== "function") {
    return null;
  }
  return { list: () => c.listSharedObjects(), set: (changes, ctx) => c.setSharedObjectChoices(changes, ctx) };
}

/** The checkbox's state for each object: the recorded choice, else its default (block for "escape"). */
export function initialChoices(objects) {
  return Object.fromEntries(objects.map((o) => [o.id, o.choice ?? (o.defaultBlock ? "block" : "allow")]));
}

/** Of `choices`, those that differ from what Enclawed has recorded (an object with nothing recorded always counts). */
export function changesOf(objects, choices) {
  const out = {};
  for (const o of objects) {
    const c = choices?.[o.id];
    if ((c === "block" || c === "allow") && c !== o.choice) {
      out[o.id] = c;
    }
  }
  return out;
}

/** Whether saving `changes` asks Enclawed's second factor (a recorded choice changed, but allow to block). */
export function needsFactor(objects, changes) {
  return objects.some((o) => changes[o.id] && o.choice && o.choice !== changes[o.id] && !(o.choice === "allow" && changes[o.id] === "block"));
}

/** The objects as a page shows them (only what the cards need). */
export function cardsOf(objects) {
  return objects.map((o) => ({
    id: String(o.id),
    type: String(o.type ?? ""),
    name: String(o.name ?? ""),
    ownerName: String(o.ownerName ?? ""),
    publisher: o.publisher ? String(o.publisher) : null,
    runsAsSystem: Boolean(o.runsAsSystem),
    elevated: Boolean(o.elevated),
    access: String(o.access ?? ""),
    risk: ["escape", "tamper", "read"].includes(o.risk) ? o.risk : "escape",
    canBlockWithoutAdmin: Boolean(o.canBlockWithoutAdmin),
    blurb: String(o.blurb ?? ""),
    choice: o.choice === "block" || o.choice === "allow" ? o.choice : null,
    defaultBlock: Boolean(o.defaultBlock),
  }));
}

/** The list from Enclawed: { available, reason, objects }. */
export async function listShared({ fw = null, platform = process.platform } = {}) {
  if (platform !== "win32") {
    return { available: false, reason: "only on Windows", objects: [] };
  }
  const f = fw ?? (await import("./enclawed.mjs").then((m) => m.loadFramework()));
  const api = sharedApi(f, platform);
  if (!api) {
    return { available: false, reason: "this Enclawed does not offer it yet (a newer one does)", objects: [] };
  }
  return { available: true, reason: null, objects: cardsOf(await api.list()) };
}

/**
 * Save the person's choices through Enclawed (only what changed). The second factor, when
 * Enclawed asks it, is asked through `io` (say, readCode: the page's or the terminal's).
 * Returns { changed }.
 */
export async function saveShared(objects, choices, { env = process.env, io = {}, fw = null, platform = process.platform } = {}) {
  const changes = changesOf(objects, choices);
  if (!Object.keys(changes).length) {
    return { changed: 0 };
  }
  const { setupFactorContext } = await import("./second-factor.mjs");
  const { fw: f, ctx } = await setupFactorContext({ env, io, fw });
  const api = sharedApi(f, platform);
  if (!api) {
    throw new Error("this Enclawed does not offer the shared programs' choice");
  }
  await api.set(changes, ctx);
  return { changed: Object.keys(changes).length };
}

/** The sentences of a blurb (Enclawed's words end each with a period). */
function sentences(text) {
  return String(text ?? "").split(/(?<=\.)\s+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * The objects grouped by program: one card and one choice per program (same owner, publisher,
 * account, risk and blockability), not one per object. A group's `blurb` is the sentences every
 * member's blurb shares, in order; each item keeps what is particular to it (`own`).
 * -> [{ key, ownerName, publisher, runsAsSystem, elevated, risk, canBlockWithoutAdmin, blurb,
 *       ids, items: [{ id, type, name, access, own }], choice ("block"|"allow"|"mixed"|null), defaultBlock }]
 */
export function groupsOf(objects) {
  const groups = new Map();
  for (const o of objects) {
    const key = JSON.stringify([o.ownerName ?? "", o.publisher ?? "", Boolean(o.runsAsSystem), Boolean(o.elevated), o.risk ?? "", Boolean(o.canBlockWithoutAdmin)]);
    if (!groups.has(key)) {
      groups.set(key, { key, ownerName: o.ownerName, publisher: o.publisher ?? null, runsAsSystem: Boolean(o.runsAsSystem), elevated: Boolean(o.elevated), risk: o.risk, canBlockWithoutAdmin: Boolean(o.canBlockWithoutAdmin), members: [] });
    }
    groups.get(key).members.push(o);
  }
  return [...groups.values()].map((g) => {
    const lists = g.members.map((o) => sentences(o.blurb));
    const common = lists[0].filter((s) => lists.every((l) => l.includes(s)));
    const choices = new Set(g.members.map((o) => o.choice ?? null));
    const { members, ...rest } = g;
    return {
      ...rest,
      blurb: (members.length === 1 ? lists[0] : common).join(" "),
      ids: members.map((o) => o.id),
      items: members.map((o, i) => ({ id: o.id, type: o.type, name: o.name, access: o.access, own: members.length === 1 ? "" : lists[i].filter((s) => !common.includes(s)).join(" ") })),
      choice: choices.size === 1 ? [...choices][0] : "mixed",
      defaultBlock: members.some((o) => o.defaultBlock),
    };
  });
}

/** A group's checkbox state: its recorded choice; mixed or none: block if any member defaults to block. */
export function groupChoice(g, choices = {}) {
  const now = g.ids.map((id) => choices[id]).filter(Boolean);
  if (now.length && now.every((c) => c === now[0])) {
    return now[0];
  }
  if (g.choice === "block" || g.choice === "allow") {
    return g.choice;
  }
  return g.defaultBlock || g.choice === "mixed" ? "block" : "allow";
}

/** One program (a group) in a few plain lines (the terminal's list). */
export function groupLines(g, n) {
  const who = `${g.ownerName}${g.publisher ? ` (${g.publisher})` : ""}`;
  const what = g.items.map((it) => `${it.type} ${String(it.name ?? "").split("\\").filter(Boolean).pop() ?? it.name}`);
  return [
    `${n}. ${who}: a contained command ${RISK_WORDS[g.risk] ?? RISK_WORDS.escape} (${g.risk})`,
    `   shares with every sandbox: ${what.join(", ")}`,
    ...wrap(g.blurb, 92).map((l) => `   ${l}`),
  ];
}

/** One object in a few plain lines (the terminal's list). */
export function objectLines(o, n) {
  const who = `${o.ownerName}${o.publisher ? ` (${o.publisher})` : ""}`;
  return [`${n}. ${who}`, `   ${o.type} ${o.name}: a contained command ${RISK_WORDS[o.risk] ?? RISK_WORDS.escape} (${o.risk})`, ...wrap(o.blurb, 92).map((l) => `   ${l}`)];
}

function wrap(text, width) {
  const out = [];
  let line = "";
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + w.length > width) {
      out.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) {
    out.push(line);
  }
  return out;
}

/**
 * The terminal setup's step: a numbered list, a y/n per program ("Block it?" / "Block all N?", the default from
 * its risk or its recorded choice), saved through Enclawed. Off Windows, or with an Enclawed
 * that does not offer it: nothing.
 */
export async function sharedProgramsTerminal({ env = process.env, yes, say, io = {}, fw = null, platform = process.platform } = {}) {
  const r = await listShared({ fw, platform });
  if (!r.available) {
    return { asked: 0 };
  }
  if (!r.objects.length) {
    say("Windows sandbox: no other program shares its objects with every sandbox here.");
    return { asked: 0 };
  }
  say("");
  say("Windows sandbox: shared programs");
  say("These programs on this PC let every Windows sandbox reach one of their objects. Enclawed runs");
  say("the agent's commands in a sandbox; choose for each whether those commands may reach it.");
  const choices = initialChoices(r.objects);
  let n = 0;
  for (const g of groupsOf(r.objects)) {
    n++;
    say("");
    for (const l of groupLines(g, n)) {
      say(l);
    }
    const c = (await yes(g.items.length > 1 ? `   Block all ${g.items.length}?` : `   Block it?`, groupChoice(g, choices) === "block")) ? "block" : "allow";
    for (const id of g.ids) {
      choices[id] = c;
    }
  }
  const saved = await saveShared(r.objects, choices, { env, io: { say, ...io }, fw, platform });
  say(saved.changed ? `Saved in Enclawed: ${Object.values(choices).filter((c) => c === "block").length} blocked, ${Object.values(choices).filter((c) => c === "allow").length} allowed.` : "Nothing changed.");
  return { asked: r.objects.length, choices };
}
