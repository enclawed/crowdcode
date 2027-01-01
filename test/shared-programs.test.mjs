// The Windows sandbox's shared programs (src/shared-programs.mjs): the setup's step (a card per
// object, on Windows only), the menu's job, the terminal's numbered list, the choices saved
// through Enclawed's call (only what changed), and the cards in the page (setup-view.js).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import vm from "node:vm";
import { runSetupEvents } from "../src/setup-events.mjs";
import { changesOf, groupChoice, groupLines, groupsOf, initialChoices, listShared, needsFactor, objectLines, sharedApi, sharedProgramsTerminal } from "../src/shared-programs.mjs";

// As Enclawed's listSharedObjects describes them (an RPC endpoint of a SYSTEM service; shared
// memory of an elevated program; a signal of a program of the person's own).
const OBJECTS = [
  { id: "reachable-object:ALPC Port \\RPC Control\\EEUSrv_1", type: "ALPC Port", name: "\\RPC Control\\EEUSrv_1", ownerName: "AMD External Events Client Module", publisher: "AMD", runsAsSystem: true, elevated: false, access: "connect", risk: "escape", canBlockWithoutAdmin: false, blurb: "AMD External Events Client Module (AMD), started by the Windows service \"AMD External Events Utility\", runs as SYSTEM.", choice: null, defaultBlock: true },
  { id: "reachable-object:Section \\BaseNamedObjects\\FSyncSharedMemoryV1", type: "Section", name: "\\BaseNamedObjects\\FSyncSharedMemoryV1", ownerName: "An unnamed program with administrator rights", publisher: null, runsAsSystem: false, elevated: true, access: "read, write, run as code and change its permissions", risk: "escape", canBlockWithoutAdmin: true, blurb: "It shares a block of memory (FSyncSharedMemoryV1) that every Windows sandbox may read and write.", choice: null, defaultBlock: true },
  { id: "reachable-object:Event \\Sessions\\1\\BaseNamedObjects\\SyncNow", type: "Event", name: "\\Sessions\\1\\BaseNamedObjects\\SyncNow", ownerName: "An unnamed program of yours", publisher: null, runsAsSystem: false, elevated: false, access: "read and write", risk: "tamper", canBlockWithoutAdmin: true, blurb: "It shares a signal (SyncNow) that every Windows sandbox may set and clear.", choice: null, defaultBlock: false },
];

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ccode-shared-"));
const END = Symbol("the page goes away");

async function drive({ env, deps, answer, fix = null }) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const events = [];
  let buf = "";
  stdout.on("data", (c) => {
    buf += c;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const l of lines) {
      const ev = JSON.parse(l);
      events.push(ev);
      if (ev.type === "question") {
        Promise.resolve(answer(ev, events)).then((value) => (value === END ? stdin.end() : stdin.write(`${JSON.stringify({ id: ev.id, value })}\n`)));
      }
    }
  });
  const code = await runSetupEvents({ env, stdin, stdout, deps, fix });
  return { code, events };
}

function env() {
  const root = tmp();
  return { ...process.env, HOME: root, CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_NO_OLLAMA_PROBE: "1" };
}

test("the choices: the recorded one, else the default from the risk; only what changed is saved; a changed one asks the factor", () => {
  const recorded = OBJECTS.map((o, i) => (i === 2 ? { ...o, choice: "allow" } : o));
  assert.deepEqual(Object.values(initialChoices(recorded)), ["block", "block", "allow"]);
  const all = initialChoices(recorded);
  // Nothing recorded for the first two: both saved; the third as recorded: not.
  assert.deepEqual(Object.keys(changesOf(recorded, all)), [OBJECTS[0].id, OBJECTS[1].id]);
  assert.equal(needsFactor(recorded, changesOf(recorded, all)), false);
  // allow -> block tightens (no factor); block -> allow loosens (the factor).
  const blocked = recorded.map((o) => ({ ...o, choice: "block" }));
  assert.equal(needsFactor(recorded, { [OBJECTS[2].id]: "block" }), false);
  assert.equal(needsFactor(blocked, { [OBJECTS[0].id]: "allow" }), true);
  assert.equal(changesOf(blocked, { [OBJECTS[0].id]: "maybe" })[OBJECTS[0].id], undefined);
});

test("off Windows, or with an Enclawed without the call: nothing to ask", async () => {
  const fw = { containment: { listSharedObjects: async () => OBJECTS, setSharedObjectChoices: async () => ({}) } };
  assert.equal(sharedApi(fw, "linux"), null);
  assert.equal(sharedApi({ containment: {} }, "win32"), null);
  assert.ok(sharedApi(fw, "win32"));
  assert.deepEqual(await listShared({ fw, platform: "darwin" }), { available: false, reason: "only on Windows", objects: [] });
  const old = await listShared({ fw: { containment: {} }, platform: "win32" });
  assert.equal(old.available, false);
  assert.match(old.reason, /newer/);
});

test("app setup on Windows: a card per object, asked right after Enclawed's own protection and before any model; the choices saved", async () => {
  const saved = [];
  const order = [];
  const deps = {
    platform: "win32",
    detect: async () => ({ gpus: [{ name: "NVIDIA RTX 4090", totalGb: 24, usedGb: 0 }], ramGb: 64, accelerator: "nvidia", cpu: "x", unified: false }),
    runtimes: { vllm: null, "llama.cpp": null, ollama: null, airllm: null },
    enclaweder: false,
    sharedList: async () => ({ available: true, reason: null, objects: OBJECTS }),
    sharedSave: async (objects, choices) => saved.push(choices),
  };
  const { events } = await drive({
    env: env(),
    deps,
    answer: (q) => {
      order.push(q.kind);
      if (q.kind === "shared-objects") {
        assert.equal(q.text, "Windows sandbox: shared programs");
        assert.equal(q.objects.length, 3);
        assert.deepEqual(q.choices, { [OBJECTS[0].id]: "block", [OBJECTS[1].id]: "block", [OBJECTS[2].id]: "allow" });
        assert.equal(q.factor, false);
        return { choices: { ...q.choices, [OBJECTS[2].id]: "block" } };
      }
      return END; // the media question: the rest of the setup is another test's
    },
  });
  assert.deepEqual(order.slice(0, 2), ["shared-objects", "yesno"]);
  assert.deepEqual(saved, [{ [OBJECTS[0].id]: "block", [OBJECTS[1].id]: "block", [OBJECTS[2].id]: "block" }]);
  const st = events.find((e) => e.type === "step" && e.state === "ok" && /saving the choices/.test(e.title));
  assert.match(st.detail, /3 saved: 3 blocked, 0 allowed/);
});

test("app setup off Windows: the step does not appear", async () => {
  const kinds = [];
  await drive({
    env: env(),
    deps: { platform: "linux", detect: async () => ({ gpus: [{ name: "NVIDIA RTX 4090", totalGb: 24, usedGb: 0 }], ramGb: 64, accelerator: "nvidia", cpu: "x", unified: false }), runtimes: { vllm: null, "llama.cpp": null, ollama: null, airllm: null }, enclaweder: false, sharedList: async () => assert.fail("listed off Windows") },
    answer: (q) => (kinds.push(q.kind), END),
  });
  assert.deepEqual(kinds, ["yesno"]);
});

test("the menu's job: a factor not given is said and asked again; Decide later changes nothing; off Windows it is refused plainly", async () => {
  const recorded = OBJECTS.map((o) => ({ ...o, choice: "block" }));
  let tries = 0;
  const asked = [];
  const r = await drive({
    env: env(),
    fix: { action: "shared-objects", args: {} },
    deps: {
      platform: "win32",
      sharedList: async () => ({ available: true, reason: null, objects: recorded }),
      sharedSave: async () => {
        tries++;
        throw new Error("Enclawed's second factor was not given");
      },
    },
    answer: (q) => {
      asked.push(q);
      return asked.length === 1 ? { choices: { [OBJECTS[0].id]: "allow" } } : { skip: true };
    },
  });
  assert.equal(r.code, 0);
  assert.equal(tries, 1);
  assert.equal(asked[0].factor, true, "the page says a changed choice asks the second factor");
  assert.ok(r.events.some((e) => e.type === "notice" && e.level === "bad" && /second factor was not given/.test(e.text)));
  assert.equal(r.events.find((e) => e.type === "done").text, "Nothing was changed.");
  const off = await drive({ env: env(), fix: { action: "shared-objects", args: {} }, deps: { platform: "linux" }, answer: () => END });
  assert.equal(off.code, 1);
  assert.match(off.events.find((e) => e.type === "done").text, /only on Windows/);
});

test("the terminal setup: a numbered list, a y/n per object, saved through Enclawed's call with only what changed", async () => {
  const sets = [];
  const fw = { containment: { listSharedObjects: async () => OBJECTS, setSharedObjectChoices: async (changes, ctx) => sets.push({ changes, interactive: ctx.interactive }) } };
  const lines = [];
  const qs = [];
  const r = await sharedProgramsTerminal({ env: env(), fw, platform: "win32", say: (t = "") => lines.push(t), yes: async (q, d) => (qs.push(d), qs.length !== 1) });
  assert.equal(r.asked, 3);
  assert.deepEqual(qs, [true, true, false], "defaults: block for escape, allow for tamper");
  assert.ok(lines.includes("1. AMD External Events Client Module (AMD): a contained command could act outside the sandbox (escape)"));
  assert.ok(lines.includes("   shares with every sandbox: ALPC Port EEUSrv_1"));
  assert.deepEqual(sets, [{ changes: { [OBJECTS[0].id]: "allow", [OBJECTS[1].id]: "block", [OBJECTS[2].id]: "block" }, interactive: true }]);
  assert.match(objectLines(OBJECTS[2], 3)[1], /could change that program's data \(tamper\)/);
});

test("the page's cards: a Block box per object, checked from the choice or the default, the risk badge, the blurb as text", () => {
  // setup-view.js in a minimal DOM: the cards it builds and what they answer.
  const make = (tag) => {
    const e = { tagName: tag, children: [], className: "", textContent: "", attrs: {}, checked: false, hidden: false, listeners: {}, type: "" };
    e.append = (...c) => e.children.push(...c);
    e.replaceChildren = (...c) => (e.children = [...c]);
    e.setAttribute = (k, v) => (e.attrs[k] = v);
    e.addEventListener = (k, f) => (e.listeners[k] = f);
    e.classList = { add: (c) => (e.className += ` ${c}`), toggle: (c, on) => (e.className = on ? `${e.className} ${c}` : e.className.replace(` ${c}`, "")) };
    e.querySelector = () => null;
    return e;
  };
  const window = {};
  const document = { createElement: make, createTextNode: (t) => ({ textContent: t }) };
  const code = fs.readFileSync(new URL("../src/web/setup-view.js", import.meta.url), "utf8");
  vm.runInNewContext(code, { window, document, requestAnimationFrame: () => {}, setTimeout: () => {} });
  const { root, values } = window.CrowdSetup.sharedCards(OBJECTS, {});
  assert.equal(root.children.length, 3);
  const flat = (e) => [e, ...(e.children ?? []).flatMap(flat)];
  const texts = flat(root).map((e) => e.textContent).filter(Boolean);
  for (const t of ["Block", "AMD External Events Client Module", "can escape the sandbox", "can tamper", OBJECTS[0].blurb]) {
    assert.ok(texts.includes(t), `the cards show "${t}"`);
  }
  assert.ok(texts.includes("by AMD · runs as SYSTEM"));
  assert.ok(texts.includes("RPC endpoint EEUSrv_1 · sandboxes may connect"));
  assert.ok(texts.some((t) => /Only this program \(or an administrator\)/.test(t)), "an object that cannot be blocked without an administrator says what blocking means");
  assert.deepEqual(JSON.parse(JSON.stringify(values())), { [OBJECTS[0].id]: "block", [OBJECTS[1].id]: "block", [OBJECTS[2].id]: "allow" });
  // Unchecking one answers allow for it.
  const box = flat(root.children[0]).find((e) => e.tagName === "input");
  box.checked = false;
  assert.equal(values()[OBJECTS[0].id], "allow");
});

test("a session: a run meeting objects no one decided on shows the same cards; Save and run saves, then approves; Don't run saves nothing", async () => {
  const { createHub, createWebUi } = await import("../src/web-ui.mjs");
  const hub = createHub();
  const saves = [];
  let fail = false;
  const shared = {
    pending: async () => OBJECTS,
    save: async (objects, choices) => {
      if (fail) {
        throw new Error("Enclawed's audit log is not open");
      }
      saves.push(choices);
    },
  };
  const ui = createWebUi({ hub, shared });
  const seen = [];
  hub.subscribe((e) => seen.push(e));
  const req = { tool: "shell_exec", effect: { summary: "npm test" }, reason: "npm test runs only contained, and this machine's containment cannot carry everything it would: every app container on this machine reaches 3 object(s) of other programs", codes: ["containment-needs-approval"], code: "APPROVE-1" };
  const lastQ = () => seen.filter((e) => e.type === "question").at(-1);
  const until = async () => {
    for (let i = 0; i < 50 && !lastQ(); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  let p = ui.approve(req);
  await until();
  assert.equal(lastQ().shared.length, 3, "the cards ride on Enclawed's question");
  hub.answer(lastQ().qid, JSON.stringify({ value: "approve", shared: { [OBJECTS[0].id]: "block", [OBJECTS[1].id]: "block", [OBJECTS[2].id]: "allow" } }));
  assert.equal(await p, "APPROVE-1");
  assert.equal(saves.length, 1);
  const n = seen.filter((e) => e.type === "question").length;
  p = ui.approve(req);
  for (let i = 0; i < 50 && seen.filter((e) => e.type === "question").length === n; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  hub.answer(lastQ().qid, JSON.stringify({ value: "deny" }));
  assert.equal(await p, "");
  assert.equal(saves.length, 1, "Don't run saves nothing");
  // Choices that cannot be saved: the command does not run.
  fail = true;
  const m = seen.filter((e) => e.type === "question").length;
  p = ui.approve(req);
  for (let i = 0; i < 50 && seen.filter((e) => e.type === "question").length === m; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  hub.answer(lastQ().qid, JSON.stringify({ value: "approve", shared: { [OBJECTS[0].id]: "allow" } }));
  assert.equal(await p, "");
  assert.ok(seen.some((e) => e.type === "info" && /not saved/.test(e.text)));
  // Any other question carries no cards.
  const plain = ui.approve({ ...req, codes: ["exec"], reason: "curl uploads a file" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lastQ().shared, undefined);
  hub.answer(lastQ().qid, "approve");
  assert.equal(await plain, "APPROVE-1");
});

test("the menus: the session page's item and the app home's button exist, Windows-only; the job is a checked, local-only action", async () => {
  const { checkFix } = await import("../src/fixes.mjs");
  assert.deepEqual(checkFix({ action: "shared-objects", args: {} }).action, "shared-objects");
  assert.throws(() => checkFix({ action: "shared-objects", args: { all: true } }), /takes no argument/);
  const html = fs.readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");
  assert.match(html, /<button data-dialog="shared" class="win-only" hidden>Windows sandbox: shared programs<\/button>/);
  const dialogs = fs.readFileSync(new URL("../src/web/dialogs.js", import.meta.url), "utf8");
  assert.match(dialogs, /D\.shared = async \(\) => \{[\s\S]*?job\(work, "shared-objects", \{\}\)/);
  const app = fs.readFileSync(new URL("../src/web/app.js", import.meta.url), "utf8");
  assert.match(app, /\.win-only"\)\.forEach\(\(b\) => \(b\.hidden = ev\.platform !== "win32"\)\)/);
  const home = fs.readFileSync(new URL("../installer/page/index.html", import.meta.url), "utf8");
  assert.match(home, /<button id="openShared" hidden>Windows sandbox: shared programs<\/button>/);
  const homeJs = fs.readFileSync(new URL("../installer/page/app.js", import.meta.url), "utf8");
  assert.match(homeJs, /\$\("openShared"\)\.hidden = s\.platform !== "win32"/);
  const { JOBS } = await import("../installer/launcher.mjs");
  assert.ok(Object.hasOwn(JOBS, "shared-objects"));
  const session = fs.readFileSync(new URL("../src/web-session.mjs", import.meta.url), "utf8");
  assert.match(session, /const LOCAL_JOBS = \[[^\]]*"shared-objects"/);
});

// One program sharing several objects: one card, one checkbox, one question; the shared
// sentences once, what differs per object.
const FSYNC = ["SharedMemoryV1", "ClientUpdateEventV1", "SHMMutexV1"].map((n, i) => ({
  id: `reachable-object:${i ? "Event" : "Section"} \\BaseNamedObjects\\FSync${n}`,
  type: i ? "Event" : "Section",
  name: `\\BaseNamedObjects\\FSync${n}`,
  ownerName: "An unnamed program with administrator rights",
  publisher: null,
  runsAsSystem: false,
  elevated: true,
  access: "read and write",
  risk: "escape",
  canBlockWithoutAdmin: true,
  blurb: `Windows does not tell a standard user which program made this object. It shares FSync${n} with every sandbox. A contained command could change what that program reads there.`,
  choice: null,
  defaultBlock: true,
}));

test("objects of one program are one group: shared sentences once, the rest per object, one choice for all", () => {
  const gs = groupsOf([OBJECTS[0], ...FSYNC]);
  assert.equal(gs.length, 2);
  const g = gs[1];
  assert.deepEqual(g.ids, FSYNC.map((o) => o.id));
  assert.equal(g.blurb, "Windows does not tell a standard user which program made this object. A contained command could change what that program reads there.");
  assert.deepEqual(g.items.map((it) => it.own), FSYNC.map((o, i) => `It shares FSync${["SharedMemoryV1", "ClientUpdateEventV1", "SHMMutexV1"][i]} with every sandbox.`));
  assert.equal(gs[0].items[0].own, "", "a program with one object keeps its whole blurb in the card");
  assert.equal(gs[0].blurb, OBJECTS[0].blurb);
  assert.equal(groupChoice(g), "block", "escape defaults to block");
  const mixed = groupsOf(FSYNC.map((o, i) => ({ ...o, choice: i ? "allow" : "block" })))[0];
  assert.equal(mixed.choice, "mixed");
  assert.equal(groupChoice(mixed), "block", "differing recorded choices start blocked");
  assert.match(groupLines(g, 2).join("\n"), /shares with every sandbox: Section FSyncSharedMemoryV1, Event FSyncClientUpdateEventV1, Event FSyncSHMMutexV1/);
});

test("the terminal asks once per program and applies the answer to all its objects", async () => {
  const sets = [];
  const fw = { containment: { listSharedObjects: async () => [OBJECTS[0], ...FSYNC], setSharedObjectChoices: async (changes) => sets.push(changes) } };
  const qs = [];
  await sharedProgramsTerminal({ env: env(), fw, platform: "win32", say: () => {}, yes: async (q, d) => (qs.push(q), qs.length === 1) });
  assert.deepEqual(qs, ["   Block it?", "   Block all 3?"]);
  assert.deepEqual(sets, [{ [OBJECTS[0].id]: "block", ...Object.fromEntries(FSYNC.map((o) => [o.id, "allow"])) }]);
});

test("the page: one card per program, \"Block all 3\", the objects listed, one box setting all of them", () => {
  const make = (tag) => {
    const e = { tagName: tag, children: [], className: "", textContent: "", attrs: {}, checked: false, hidden: false, listeners: {}, type: "" };
    e.append = (...c) => e.children.push(...c);
    e.replaceChildren = (...c) => (e.children = [...c]);
    e.setAttribute = (k, v) => (e.attrs[k] = v);
    e.addEventListener = (k, f) => (e.listeners[k] = f);
    e.classList = { add: (c) => (e.className += ` ${c}`), toggle: (c, on) => (e.className = on ? `${e.className} ${c}` : e.className.replace(` ${c}`, "")) };
    e.querySelector = () => null;
    return e;
  };
  const window = {};
  const document = { createElement: make, createTextNode: (t) => ({ textContent: t }) };
  vm.runInNewContext(fs.readFileSync(new URL("../src/web/setup-view.js", import.meta.url), "utf8"), { window, document, requestAnimationFrame: () => {}, setTimeout: () => {} });
  const { root, values } = window.CrowdSetup.sharedCards([OBJECTS[0], ...FSYNC], {});
  assert.equal(root.children.length, 2, "AMD's endpoint and the one program's three objects: two cards");
  const flat = (e) => [e, ...(e.children ?? []).flatMap(flat)];
  const texts = flat(root.children[1]).map((e) => e.textContent).filter(Boolean);
  for (const t of ["Block all 3", "It shares 3 objects with every sandbox:", "shared memory FSyncSharedMemoryV1 · sandboxes may read and write", "signal FSyncSHMMutexV1 · sandboxes may read and write", "It shares FSyncClientUpdateEventV1 with every sandbox."]) {
    assert.ok(texts.includes(t), `the card shows "${t}"`);
  }
  assert.equal(texts.filter((t) => t.includes("A contained command could change what that program reads there.")).length, 1, "the shared sentences once");
  const box = flat(root.children[1]).find((e) => e.tagName === "input");
  assert.ok(box.checked, "escape: checked");
  box.checked = false;
  const v = values();
  assert.deepEqual(FSYNC.map((o) => v[o.id]), ["allow", "allow", "allow"]);
  assert.equal(v[OBJECTS[0].id], "block");
});
