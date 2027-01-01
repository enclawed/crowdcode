// Reading the clipboard on every OS, for pasting screenshots, photos and
// copied files into a CrowdCode™ message (Ctrl+V, Alt+V or /paste).
//
//   Windows        PowerShell (System.Windows.Forms.Clipboard)
//   WSL            the Windows clipboard, through powershell.exe; paths mapped to /mnt/...
//   macOS          osascript (JavaScript for Automation, NSPasteboard)
//   Linux Wayland  wl-paste (wl-clipboard)
//   Linux X11      xclip
//   Android        termux-clipboard-get (Termux:API app and package), text
//   iOS/iPadOS     iSH's /dev/clipboard (the iOS pasteboard), text
//
// Returns { files: [paths] } (copied files), { image: { bytes, mime } }
// (a screenshot or copied image), { text } or { empty: true }; throws with
// what to install when no clipboard tool is found. Fixed argument lists, no
// shell. Node built-ins only.

import { execFile } from "node:child_process";
import { trackChild } from "./lifecycle.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { fromWindowsPath } from "./attachments.mjs";
import { mobileOf } from "./platform.mjs";

function run(cmd, args, { encoding = "utf8", timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    trackChild(execFile(cmd, args, { encoding, timeout: timeoutMs, maxBuffer: 256 << 20, windowsHide: true }, (err, stdout) => resolve({ ok: !err, missing: err?.code === "ENOENT", stdout })));
  });
}

const WINDOWS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$c = [System.Windows.Forms.Clipboard]
$o = @{}
if ($c::ContainsFileDropList()) { $o.files = @($c::GetFileDropList()) }
elseif ($c::ContainsImage()) {
  $ms = New-Object System.IO.MemoryStream
  $c::GetImage().Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $o.image = [Convert]::ToBase64String($ms.ToArray())
}
elseif ($c::ContainsText()) { $o.text = $c::GetText() }
[Console]::Out.Write((ConvertTo-Json $o -Compress))
`;

const MAC_SCRIPT = `
ObjC.import('AppKit');
const pb = $.NSPasteboard.generalPasteboard;
const o = {};
const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
if (urls && urls.count > 0) {
  o.files = [];
  for (let i = 0; i < urls.count; i++) o.files.push(urls.objectAtIndex(i).path.js);
} else {
  let png = pb.dataForType('public.png');
  if (!(png && png.length > 0)) {
    const tiff = pb.dataForType('public.tiff');
    if (tiff && tiff.length > 0) png = $.NSBitmapImageRep.imageRepWithData(tiff).representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  }
  if (png && png.length > 0) o.image = png.base64EncodedStringWithOptions(0).js;
  else {
    const t = pb.stringForType('public.utf8-plain-text');
    if (t && !t.isNil()) o.text = t.js;
  }
}
JSON.stringify(o);
`;

const isWsl = () => process.platform === "linux" && (Boolean(process.env.WSL_DISTRO_NAME) || /microsoft/i.test(safeRead("/proc/version")));
function safeRead(f) {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return "";
  }
}

/** A PowerShell or osascript answer (JSON) as a clipboard read; `mapPath` maps each file path. */
export function fromJson(stdout, mapPath = (p) => p) {
  let o;
  try {
    o = JSON.parse(String(stdout).trim() || "{}");
  } catch {
    return { empty: true };
  }
  if (Array.isArray(o.files) && o.files.length) {
    return { files: o.files.map(mapPath).filter(Boolean) };
  }
  if (typeof o.files === "string" && o.files) {
    const p = mapPath(o.files);
    return p ? { files: [p] } : { empty: true };
  }
  if (typeof o.image === "string" && o.image) {
    return { image: { bytes: Buffer.from(o.image, "base64"), mime: "image/png" } };
  }
  return typeof o.text === "string" && o.text ? { text: o.text } : { empty: true };
}

export const uriList = (s) =>
  String(s)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^file:\/\//i.test(l))
    .map((l) => {
      try {
        return fileURLToPath(l, { windows: false }); // the X11/Wayland clipboard: POSIX paths
      } catch {
        return null;
      }
    })
    .filter(Boolean);

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"];

async function unixClipboard({ list, get, name }) {
  const types = await run(list[0], list.slice(1));
  if (types.missing) {
    return null;
  }
  const offered = String(types.stdout ?? "").split(/\r?\n/).map((t) => t.trim());
  for (const t of ["text/uri-list", "x-special/gnome-copied-files"]) {
    if (offered.includes(t)) {
      const r = await run(get[0], [...get.slice(1), t]);
      const files = uriList(r.stdout);
      if (files.length) {
        return { files };
      }
    }
  }
  const img = IMAGE_TYPES.find((t) => offered.includes(t));
  if (img) {
    const r = await run(get[0], [...get.slice(1), img], { encoding: "buffer" });
    if (r.ok && r.stdout.length) {
      return { image: { bytes: r.stdout, mime: img } };
    }
  }
  const textType = ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "STRING"].find((t) => offered.includes(t));
  if (textType) {
    const r = await run(get[0], [...get.slice(1), textType]);
    if (r.ok && r.stdout) {
      return { text: r.stdout };
    }
  }
  return { empty: true, via: name };
}

/** What the clipboard holds now (see the top of this file). */
/** Whether this terminal session comes in over SSH (the clipboard here is then another computer's). */
export const overSsh = (env = process.env) => Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);

/** The escape code that puts `text` on the clipboard of the computer at the terminal, over SSH too (OSC 52; tmux passes it on). */
export function osc52(text, env = process.env) {
  const seq = `\x1b]52;c;${Buffer.from(String(text), "utf8").toString("base64")}\x07`;
  return env.TMUX ? `\x1bPtmux;\x1b${seq}\x1b\\` : seq;
}

export async function readClipboard({ platform = process.platform, env = process.env, wsl = isWsl(), mobile = mobileOf({ platform, env }), readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  // Over SSH the clipboard here belongs to the computer CrowdCode™ runs on, not to the person's:
  // reading it would paste the wrong thing (or nothing). Said plainly, with what works.
  if (overSsh(env) && !mobile) {
    throw new Error("this session runs over SSH, so the clipboard here is the other computer's, not yours. Paste text with your terminal's own paste (Cmd+V on a Mac, Ctrl+Shift+V on Linux, right-click or Ctrl+V in Windows Terminal). Pictures and files: open the project in your browser (ccode web --lan, then the address on your computer), where pasting works, or copy the file over and attach it with @path");
  }
  // Phones and tablets: their pasteboards give text; a screenshot is attached by its path (@path).
  if (mobile === "android") {
    const r = await run("termux-clipboard-get", []);
    if (r.missing) {
      throw new Error("no clipboard tool: install the Termux:API app and run `pkg install termux-api`; attach screenshots with @path (~/storage/shared/Pictures/Screenshots after `termux-setup-storage`)");
    }
    return r.stdout ? { text: String(r.stdout) } : { empty: true };
  }
  if (mobile === "ish") {
    let t = "";
    try {
      t = readFile("/dev/clipboard");
    } catch {
      throw new Error("iSH's /dev/clipboard cannot be read here; attach files with @path");
    }
    return t ? { text: t } : { empty: true };
  }
  if (platform === "win32" || wsl) {
    const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
    const exe = platform === "win32" ? "powershell" : "powershell.exe";
    const r = await run(exe, ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], { timeoutMs: 30_000 });
    if (r.missing) {
      throw new Error(platform === "win32" ? "PowerShell was not found" : "powershell.exe is not reachable from WSL (is Windows interop on?)");
    }
    return fromJson(r.stdout, platform === "win32" ? (p) => p : (p) => fromWindowsPath(p, { platform, wsl: true }));
  }
  if (platform === "darwin") {
    const r = await run("osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT]);
    if (r.missing) {
      throw new Error("osascript was not found");
    }
    return fromJson(r.stdout);
  }
  if (env.WAYLAND_DISPLAY) {
    const r = await unixClipboard({ list: ["wl-paste", "--list-types"], get: ["wl-paste", "--no-newline", "--type"], name: "wl-paste" });
    if (r) {
      return r;
    }
  }
  if (env.DISPLAY) {
    const r = await unixClipboard({ list: ["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"], get: ["xclip", "-selection", "clipboard", "-o", "-t"], name: "xclip" });
    if (r) {
      return r;
    }
  }
  throw new Error(
    env.WAYLAND_DISPLAY || env.DISPLAY
      ? `no clipboard tool found: install ${env.WAYLAND_DISPLAY ? "wl-clipboard (wl-paste)" : "xclip"}`
      : "no graphical clipboard in this session (no Wayland or X11 display); attach files with @path or by dropping them into the terminal",
  );
}
