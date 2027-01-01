// Attachments: kinds, paths in a message, documents to text, what the model
// reads (the media itself, or a media model's description), clipboard
// answers, and an end-to-end run with a screenshot.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import zlib from "node:zlib";
import { classify, documentText, findAttachmentPaths, fromWindowsPath, loadAttachment, pdfTextBuiltin, userContent, withoutMedia } from "../src/attachments.mjs";
import { main } from "../src/cli.mjs";
import { fromJson, uriList } from "../src/clipboard.mjs";
import { modalitiesFromConfig } from "../src/model-client.mjs";
import { readCandidate } from "../src/training.mjs";
import { makeProject, mockServer, tmpRoot } from "./helpers.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(32)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);

/** A ZIP with stored entries (enough for Office and OpenDocument tests). */
function zip(files) {
  const locals = [];
  const central = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const n = Buffer.from(name);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

test("attachments: kinds from bytes first, then the extension", () => {
  assert.deepEqual(classify("shot", PNG), { kind: "image", mime: "image/png" });
  assert.deepEqual(classify("x.png", WAV), { kind: "audio", mime: "audio/wav" });
  assert.deepEqual(classify("clip.mp4", MP4), { kind: "video", mime: "video/mp4" });
  assert.deepEqual(classify("talk.m4a", MP4), { kind: "audio", mime: "audio/mp4" }, "an audio extension on an MP4 container stays audio");
  assert.equal(classify("a.docx", Buffer.from("PK\x03\x04........")).kind, "document");
  assert.deepEqual(classify("notes", Buffer.from("plain words here\n")), { kind: "text", mime: "text/plain" });
  assert.equal(classify("blob", Buffer.from([0, 1, 2, 3, 0, 5, 6, 7, 8, 9, 10, 11, 12])), null);
});

test("attachments: paths as terminals paste or drop them, on every OS", () => {
  const files = new Set(["/data/pics/shot one.png", "/tmp/a.png", "/p/src/app.js", "/mnt/c/Data/report.pdf", "/h/clip.mp4"]);
  const exists = (f) => files.has(f);
  const o = { cwd: "/p", home: "/h", platform: "linux", wsl: true, exists };
  let r = findAttachmentPaths("what is wrong in /data/pics/shot\\ one.png and '/tmp/a.png'?", o);
  assert.deepEqual(r.files, ["/data/pics/shot one.png", "/tmp/a.png"]);
  assert.equal(r.text, "what is wrong in [attachment 1: shot one.png] and [attachment 2: a.png]?");
  r = findAttachmentPaths("summarize C:\\Data\\report.pdf and ~/clip.mp4.", o);
  assert.deepEqual(r.files, ["/mnt/c/Data/report.pdf", "/h/clip.mp4"]);
  assert.equal(r.text, "summarize [attachment 1: report.pdf] and [attachment 2: clip.mp4].");
  r = findAttachmentPaths("open file:///tmp/a.png", o);
  assert.deepEqual(r.files, ["/tmp/a.png"]);
  // Code files are attached only with @; bare ones stay text the agent can read with its tools.
  assert.deepEqual(findAttachmentPaths("fix /p/src/app.js", o).files, []);
  r = findAttachmentPaths("fix @src/app.js now", o);
  assert.deepEqual(r.files, ["/p/src/app.js"]);
  assert.equal(r.text, "fix [attachment 1: app.js] now");
  assert.deepEqual(findAttachmentPaths("look at /tmp/missing.png", o).files, []);
  assert.equal(fromWindowsPath("C:\\x\\y.png", { platform: "linux", wsl: true }), "/mnt/c/x/y.png");
  assert.equal(fromWindowsPath("\\\\wsl.localhost\\Ubuntu\\srv\\a.png", { platform: "linux", wsl: true }), "/srv/a.png");
  assert.equal(fromWindowsPath("C:\\x.png", { platform: "linux", wsl: false }), null);
  assert.equal(fromWindowsPath("C:\\x.png", { platform: "win32" }), "C:\\x.png");
});

test("attachments: Office, OpenDocument, HTML and PDF become text", async () => {
  const root = tmpRoot();
  const put = (name, bytes) => {
    const f = path.join(root, name);
    fs.writeFileSync(f, bytes);
    return loadAttachment(f);
  };
  const docx = put("a.docx", zip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t>world &amp; co</w:t></w:r></w:p><w:p><w:r><w:t>Line two</w:t></w:r></w:p></w:body></w:document>" }));
  assert.equal((await documentText(docx)).text, "Hello\tworld & co\nLine two");
  const xlsx = put("b.xlsx", zip({ "xl/sharedStrings.xml": "<sst><si><t>name</t></si><si><t>Ada</t></si></sst>", "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row><row><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>' }));
  assert.equal((await documentText(xlsx)).text, "--- sheet 1 ---\nname\t42\nAda\tx");
  const pptx = put("c.pptx", zip({ "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>", "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>First</a:t></a:r></a:p></p:sld>" }));
  assert.equal((await documentText(pptx)).text, "--- slide 1 ---\nFirst\n\n--- slide 2 ---\nSecond");
  const odt = put("d.odt", zip({ "content.xml": "<office:document-content><text:p>Open &lt;doc&gt;</text:p></office:document-content>" }));
  assert.equal((await documentText(odt)).text, "Open <doc>");
  const html = put("e.html", "<html><style>p{}</style><body><h1>Title</h1><p>Body&nbsp;text</p><script>evil()</script></body></html>");
  assert.equal((await documentText(html)).text, "Title\nBody text");
  const stream = zlib.deflateSync(Buffer.from("BT /F1 12 Tf 72 712 Td (Hello PDF) Tj 0 -14 Td [(Wor) -250 (ld)] TJ ET"));
  const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from("\nendstream\nendobj\n%%EOF\n")]);
  assert.equal(pdfTextBuiltin(pdf), "Hello PDF\nWor ld");
  // A CID font with a ToUnicode map (how Chrome, Word and most tools write PDFs today), glyph by glyph.
  const cmap = "/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <0020> <0005> <00E9> endbfchar 1 beginbfrange <0010> <0012> <0041> endbfrange endcmap";
  const body = "BT /F4 32 Tf 1 0 0 -1 1.5 31 Tm <0010> Tj 20 0 Td <0011> Tj 20 0 Td <0001> Tj 9 0 Td <0005> Tj 0 40 Td <0012> Tj ET";
  const cid = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Page /Resources << /Font << /F4 4 0 R >> >> /Contents 2 0 R >>\nendobj\n2 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n` +
      `4 0 obj\n<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 5 0 R >>\nendobj\n5 0 obj\n<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj\n%%EOF\n`,
    "latin1",
  );
  assert.equal(pdfTextBuiltin(cid), "AB \u00e9\nC");
  const viaAny = await documentText(put("f.pdf", pdf));
  assert.match(viaAny.text, /Hello PDF/);
});

test("attachments: media goes to a model that reads it, or is described by a media model", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "shot.png"), PNG);
  fs.writeFileSync(path.join(root, "note.txt"), "remember the milk\n");
  const img = loadAttachment(path.join(root, "shot.png"));
  const txt = loadAttachment(path.join(root, "note.txt"));

  const only = await userContent("read it", [txt]);
  assert.equal(typeof only.content, "string", "all text: a plain string, for servers that take only strings");
  assert.match(only.content, /^read it\n\n<attachment n="1" name="note.txt" kind="text" type="text\/plain">\nremember the milk/);

  const direct = await userContent("what is this", [img], { modalities: new Set(["image"]) });
  assert.equal(direct.content[2].type, "image_url");
  assert.match(direct.content[2].image_url.url, /^data:image\/png;base64,iVBOR/);
  assert.equal(direct.records[0].sent_as, "image");
  assert.deepEqual(withoutMedia(direct.content, direct.records)[2], { type: "text", text: `[image not kept: shot.png sha256 ${img.sha256}]` });

  let asked = null;
  const described = await userContent("what is this", [img], { describe: async (att, prompt) => ((asked = { att, prompt }), { text: "A red pixel.", model: "vl" }) });
  assert.equal(asked.att.name, "shot.png");
  assert.match(asked.prompt, /transcribe every piece of visible text exactly/);
  assert.doesNotMatch(asked.prompt, /what is this/, "the request is not sent: media models report it as if it were in the file");
  assert.match(described.content, /<attachment n="1" name="shot.png" kind="image" type="image\/png" described-by="vl">\nA red pixel\.\n<\/attachment>/);

  await assert.rejects(userContent("x", [img]), /cannot take image, and no local model that can was found/);
});

test("attachments: what a model reads, from its config", () => {
  assert.deepEqual([...modalitiesFromConfig({ architectures: ["Qwen2ForCausalLM"] })], []);
  assert.deepEqual([...modalitiesFromConfig({ architectures: ["Qwen2_5_VLForConditionalGeneration"], vision_config: {} })].sort(), ["image", "video"]);
  assert.deepEqual([...modalitiesFromConfig({ architectures: ["Qwen2_5OmniForConditionalGeneration"], thinker_config: { audio_config: {}, vision_config: {} } })].sort(), ["audio", "image", "video"]);
  assert.deepEqual([...modalitiesFromConfig({ architectures: ["LlavaForConditionalGeneration"] })], ["image"]);
});

test("clipboard: answers from PowerShell, osascript, wl-paste and xclip", () => {
  const wsl = (p) => fromWindowsPath(p, { platform: "linux", wsl: true });
  assert.deepEqual(fromJson('{"files":["C:\\\\Data\\\\a.png"]}', wsl), { files: ["/mnt/c/Data/a.png"] });
  assert.deepEqual(fromJson('{"files":"C:\\\\a.pdf"}', wsl), { files: ["/mnt/c/a.pdf"] }, "PowerShell writes a one-item array as a string");
  assert.deepEqual(fromJson(`{"image":"${PNG.toString("base64")}"}`).image.bytes, PNG);
  assert.deepEqual(fromJson('{"text":"hi"}'), { text: "hi" });
  assert.deepEqual(fromJson("{}"), { empty: true });
  assert.deepEqual(uriList("copy\nfile:///srv/a%20b.png\r\nfile:///tmp/c.wav\n"), ["/srv/a b.png", "/tmp/c.wav"]);
});

const sink = () => {
  let s = "";
  const w = new Writable({ write(c, _e, cb) { s += c; cb(); } });
  w.text = () => s;
  return w;
};

test("end to end: a screenshot on a text-only model is described by the local media model", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const shot = path.join(root, "error shot.png");
  fs.writeFileSync(shot, PNG);
  const vl = path.join(root, "Qwen2.5-VL-7B-Instruct");
  fs.mkdirSync(vl);
  fs.writeFileSync(path.join(vl, "config.json"), JSON.stringify({ architectures: ["Qwen2_5_VLForConditionalGeneration"], vision_config: {} }));
  const media = await mockServer([{ content: "TypeError: add is not a function (add.test.mjs:4)" }], { models: [{ id: "vl", owned_by: "vllm", root: vl }] });
  const coder = await mockServer([{ content: "The screenshot shows a TypeError." }]);
  try {
    const err = sink();
    const code = await main(["-p", "what does this mean?", "--attach", shot, "--base-url", coder.baseUrl, "--media-base-url", media.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], { env: { ...process.env, CROWDCODE_STATE_DIR: stateDir }, stdout: sink(), stderr: err });
    assert.equal(code, 0, err.text());
    const toMedia = media.requests[0].messages[0].content;
    assert.equal(toMedia[1].type, "image_url");
    const toCoder = coder.requests[0].messages.find((m) => m.role === "user").content;
    assert.match(toCoder, /^what does this mean\?\n\n<attachment n="1" name="error shot.png" kind="image" type="image\/png" described-by="vl">\nTypeError: add is not a function/);
    assert.match(err.text(), /described by vl/);
    const runs = fs.readdirSync(path.join(stateDir, "runs"));
    const receipt = JSON.parse(fs.readFileSync(path.join(stateDir, "runs", runs[0], "run-receipt.json"), "utf8"));
    assert.equal(receipt.payload.task.attachments[0].sha256, loadAttachment(shot).sha256);
    assert.equal(receipt.payload.task.attachments[0].sent_as, "text (described by vl)");
    const cand = readCandidate(stateDir, receipt.payload.run_id);
    assert.match(cand.messages[1].content, /described-by="vl"/);
  } finally {
    await media.close();
    await coder.close();
  }
});

test("end to end: an attachment nothing can read is not sent, and says what to serve", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const clip = path.join(root, "bug.mp4");
  fs.writeFileSync(clip, MP4);
  const coder = await mockServer([{ content: "never asked" }]);
  const empty = await mockServer([], { models: [] });
  try {
    const err = sink();
    const code = await main(["-p", "watch this", "--attach", clip, "--base-url", coder.baseUrl, "--media-base-url", empty.baseUrl, "--project", projectDir], { env: { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "state") }, stdout: sink(), stderr: err });
    assert.equal(code, 2);
    assert.match(err.text(), /not sent: bug\.mp4: the served model cannot take video[\s\S]*vllm-serve\.sh/);
    assert.equal(coder.requests.length, 0);
  } finally {
    await coder.close();
    await empty.close();
  }
});
