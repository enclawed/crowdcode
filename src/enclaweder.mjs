// Whether an Enclaweder (Enclawed's hardware root, USB 1209:E100) is physically connected to this
// computer, and on WSL whether Linux can reach it. Enclawed binds a device it can see and enforces
// it (hardware-root/index.ts); this module only finds where the device is so that setup can say so
// and, on WSL, pass it from Windows into Linux with the person's consent. CrowdCode™ makes no
// security decision here: what the device checks is Enclawed's.
//
// - Linux (WSL included): /sys/class/hidraw/*/device/uevent names each HID device's VID:PID.
// - WSL: a USB device plugged into the PC belongs to Windows until usbipd-win passes it to WSL.
//   Windows is asked (usbipd list, else PnP), so a device plugged in but not passed through is
//   still found: { where: "windows" }.
// - macOS: the USB registry (ioreg). Windows: PnP.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const VID = "1209";
export const PID = "e100";
const ID_RE = new RegExp(`\\b${VID}:${PID}\\b`, "i");

const WIN_PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const USBIPD_WSL = "/mnt/c/Program Files/usbipd-win/usbipd.exe";

function run(file, args, { timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, encoding: "utf8" }, (err, out, errOut) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: String(out ?? "").replace(/\r/g, ""), err: String(errOut ?? "") }));
  });
}

export function isWsl({ read = (f) => fs.readFileSync(f, "utf8") } = {}) {
  try {
    return /microsoft/i.test(read("/proc/version"));
  } catch {
    return false;
  }
}

/** hidraw nodes that report the Enclaweder's VID:PID: ["/dev/hidraw3"], or []. */
export function linuxNodes({ sys = "/sys/class/hidraw", read = (f) => fs.readFileSync(f, "utf8"), list = (d) => fs.readdirSync(d) } = {}) {
  let names = [];
  try {
    names = list(sys);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      try {
        // HID_ID=0003:00001209:0000E100 (bus, vendor, product)
        const m = /HID_ID=([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)/i.exec(read(path.join(sys, n, "device", "uevent")));
        return m && parseInt(m[2], 16) === parseInt(VID, 16) && parseInt(m[3], 16) === parseInt(PID, 16);
      } catch {
        return false;
      }
    })
    .map((n) => `/dev/${n}`);
}

/** usbipd's list: { busid, state } of the Enclaweder ("Not shared", "Shared", "Attached"), or null. */
export function parseUsbipdList(out) {
  for (const line of String(out).split("\n")) {
    const m = /^\s*(\d+-[\d.]+)\s+([0-9a-f]{4}:[0-9a-f]{4})\s+(.*?)\s{2,}(Not shared|Shared|Attached)\s*$/i.exec(line);
    if (m && ID_RE.test(m[2])) {
      return { busid: m[1], state: m[4] };
    }
  }
  return null;
}

/** In ioreg's USB tree: one device ("+-o …" block) with the Enclaweder's vendor (0x1209 = 4617) and product (0xE100 = 57600). */
export function macHas(ioreg) {
  return String(ioreg).split(/\n(?=[ |]*\+-o )/).some((b) => /"idVendor" = 4617\b/.test(b) && /"idProduct" = 57600\b/.test(b));
}

/** In system_profiler's USB report (JSON): a device with vendor_id 0x1209 and product_id 0xe100. */
export function macProfilerHas(json) {
  let found = false;
  const walk = (x) => {
    if (Array.isArray(x)) {
      x.forEach(walk);
    } else if (x && typeof x === "object") {
      if (/0x1209\b/i.test(String(x.vendor_id ?? "")) && /0xe100\b/i.test(String(x.product_id ?? ""))) {
        found = true;
      }
      Object.values(x).forEach(walk);
    }
  };
  try {
    walk(JSON.parse(json));
  } catch {
    return false;
  }
  return found;
}

/**
 * Where the Enclaweder is: { connected, where: "here" | "windows" | null, nodes, busid, state,
 * usbipd, reachable, how }. reachable: Enclawed in this system can talk to it (Linux: a hidraw
 * node it may open). On WSL a device only Windows has is connected but not reachable.
 */
export async function findEnclaweder({ platform = process.platform, wsl = platform === "linux" && isWsl(), exec = run, nodes = linuxNodes, exists = fs.existsSync, access = (f) => fs.accessSync(f, fs.constants.R_OK | fs.constants.W_OK) } = {}) {
  if (platform === "linux") {
    const here = nodes();
    if (here.length) {
      let reachable = true;
      try {
        access(here[0]);
      } catch {
        reachable = false;
      }
      return { connected: true, where: "here", nodes: here, reachable, how: reachable ? null : "permission" };
    }
    if (!wsl) {
      return { connected: false, where: null, nodes: [] };
    }
    // WSL: ask Windows.
    const usbipd = exists(USBIPD_WSL) ? USBIPD_WSL : null;
    if (usbipd) {
      const r = await exec(usbipd, ["list"]);
      const dev = parseUsbipdList(r.out);
      if (dev) {
        return { connected: true, where: "windows", nodes: [], busid: dev.busid, state: dev.state, usbipd, reachable: false, how: dev.state === "Attached" ? "attached-elsewhere" : "attach" };
      }
      return { connected: false, where: null, nodes: [], usbipd };
    }
    if (exists(WIN_PS)) {
      const r = await exec(WIN_PS, ["-NoProfile", "-Command", `Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match 'VID_${VID}&PID_${PID}' } | Select-Object -First 1 -ExpandProperty InstanceId`]);
      if (r.out.trim()) {
        return { connected: true, where: "windows", nodes: [], usbipd: null, reachable: false, how: "install-usbipd" };
      }
    }
    return { connected: false, where: null, nodes: [] };
  }
  if (platform === "darwin") {
    const found = macHas((await exec("ioreg", ["-p", "IOUSB", "-l", "-w", "0"])).out) || macProfilerHas((await exec("system_profiler", ["SPUSBDataType", "-json"], { timeout: 30_000 })).out);
    return { connected: found, where: found ? "here" : null, nodes: [], reachable: found };
  }
  if (platform === "win32") {
    const r = await exec("powershell.exe", ["-NoProfile", "-Command", `Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match 'VID_${VID}&PID_${PID}' } | Select-Object -First 1 -ExpandProperty InstanceId`]);
    const found = Boolean(r.out.trim());
    return { connected: found, where: found ? "here" : null, nodes: [], reachable: found };
  }
  return { connected: false, where: null, nodes: [] };
}

/** In words for the person. */
export function describe(f) {
  if (!f?.connected) {
    return "no Enclaweder is connected";
  }
  if (f.where === "here") {
    return f.reachable === false ? `an Enclaweder is connected (${f.nodes[0]}), but this user may not open it yet` : "an Enclaweder is connected";
  }
  if (f.how === "install-usbipd") {
    return "an Enclaweder is plugged into this PC, but Windows keeps it: WSL needs usbipd-win to reach it";
  }
  if (f.how === "attached-elsewhere") {
    return `an Enclaweder is plugged into this PC and passed to another WSL or virtual machine (usbipd bus ${f.busid})`;
  }
  return `an Enclaweder is plugged into this PC, but Windows keeps it (usbipd bus ${f.busid}, ${f.state.toLowerCase()}): it needs passing into WSL`;
}

/**
 * Linux (not WSL, where Enclawed's own wsl-setup does this): the Enclaweder's hidraw node is root's
 * until a udev rule gives it to the plugdev group, with this user in it. Enclawed's own rule
 * (platform/wsl-usb.ts UDEV_RULE) and steps, run with sudo on the person's yes. Returns true when
 * the device is reachable afterwards (a new login may be needed for the group).
 */
export const UDEV_RULE = [
  "# Enclaweder (USB 1209:e100): non-root access for members of plugdev.",
  "# Written by CrowdCode™'s setup (the same rule as `enclawed hardware-root wsl-setup`).",
  'SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1209", ATTRS{idProduct}=="e100", MODE="0660", GROUP="plugdev", TAG+="uaccess"',
  'SUBSYSTEM=="usb", ATTRS{idVendor}=="1209", ATTRS{idProduct}=="e100", MODE="0660", GROUP="plugdev", TAG+="uaccess"',
  "",
].join("\n");

export async function linuxAccess({ yes, say, run = runInherit, user = process.env.USER ?? "", find = findEnclaweder } = {}) {
  if (!(await yes("Let you use the Enclaweder without administrator rights? (a udev rule and the plugdev group; sudo asks for your password)", true))) {
    return false;
  }
  const rule = "/etc/udev/rules.d/99-enclaweder.rules";
  const steps = [
    ["sh", "-c", `getent group plugdev >/dev/null || groupadd plugdev`],
    ...(user ? [["usermod", "-aG", "plugdev", user.replace(/[^\w.-]/g, "")]] : []),
    ["sh", "-c", `printf '%s' '${UDEV_RULE.replace(/'/g, "'\\''")}' > ${rule}`],
    ["udevadm", "control", "--reload-rules"],
    ["udevadm", "trigger", "--subsystem-match=hidraw"],
  ];
  for (const st of steps) {
    const code = await run("sudo", st);
    if (code !== 0) {
      say(`  ${st[0]} stopped with code ${code}`);
      return false;
    }
  }
  const f = await find({ platform: "linux", wsl: false });
  say(f.reachable ? "  The Enclaweder can be used now." : "  Set up: log out and in again (or run newgrp plugdev) so the plugdev group applies, then CrowdCode™ uses the Enclaweder.");
  return Boolean(f.reachable);
}

function runInherit(cmd, args) {
  return new Promise((resolve) => {
    import("node:child_process").then(({ spawn }) => {
      const c = spawn(cmd, args, { stdio: process.stdin.isTTY ? "inherit" : "ignore" });
      c.on("error", () => resolve(127));
      c.on("close", (code) => resolve(code ?? 1));
    });
  });
}

/** Where CrowdCode™ keeps "require the Enclaweder" (its config folder): Enclawed reads only ENCLAWEDER_ROOT, set from it at launch. */
export function requiredFile(configDir) {
  return path.join(configDir, "enclaweder.json");
}

export function loadRequired(configDir) {
  try {
    return JSON.parse(fs.readFileSync(requiredFile(configDir), "utf8")).required === true;
  } catch {
    return false;
  }
}

export function saveRequired(configDir, required) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(requiredFile(configDir), `${JSON.stringify({ required: Boolean(required) })}\n`, { mode: 0o600 });
}

/**
 * Before Enclawed loads: "required" chosen in setup becomes ENCLAWEDER_ROOT=required for this
 * process (Enclawed then refuses to start without the device). An ENCLAWEDER_ROOT already set
 * (by an administrator) is left as it is.
 */
export function applyRequired(env, configDir) {
  if (!env.ENCLAWEDER_ROOT && loadRequired(configDir)) {
    env.ENCLAWEDER_ROOT = "required";
  }
}

/**
 * Setup's Enclaweder step. Enclawed binds and enforces a device it sees; this finds it, passes it
 * into WSL with the person's yes (Enclawed's own wsl-setup), shows Enclawed's status of it, and
 * asks whether to require it from now on. fw: Enclawed's framework. Returns { connected, required }.
 */
export async function enclawederStep({ fw, yes, say, configDir, find = findEnclaweder, platform = process.platform, deps = {} }) {
  say("");
  let f = await find({ platform });
  if (!f.connected) {
    if (await yes("Do you have an Enclaweder (Enclawed's hardware key)? Plug it in now, then answer yes", false)) {
      for (let i = 0; i < 10 && !f.connected; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        f = await find({ platform });
      }
    }
    if (!f.connected) {
      say("No Enclaweder found: Enclawed runs with software keys. Setup asks again next time.");
      return { connected: false, required: loadRequired(configDir) };
    }
  }
  say(`Enclaweder: ${describe(f)}.`);
  if (f.where === "windows") {
    if (await yes("Pass it into WSL now? Enclawed sets this up once (usbipd-win; Windows asks you to allow it), and it reaches WSL by itself after every replug and restart", true)) {
      const code = await fw.wslUsbSetupCli({ confirm: (q) => yes(q, true), log: (t) => say(`  ${t}`) });
      f = await find({ platform });
      say(f.where === "here" ? "  The Enclaweder now reaches WSL." : `  Not passed into WSL yet (${code === 0 ? "it may need a new WSL terminal" : "see the lines above"}).`);
    }
  }
  if (f.where === "here" && f.reachable === false && platform === "linux") {
    say(`Enclaweder: connected (${f.nodes[0]}), but only the administrator may open it on this Linux.`);
    await (deps.linuxAccess ?? linuxAccess)({ yes, say });
    f = await find({ platform });
  }
  if (f.where === "here") {
    try {
      const status = await fw.hardwareRootStatusStandalone();
      say(fw.renderHardwareRootDiagnosis(fw.diagnoseHardwareRoot(status)).split("\n").map((l) => `  ${l}`).join("\n"));
    } catch (err) {
      say(`  Enclawed could not read it yet: ${err.message}`);
    }
    say("  Enclawed uses a connected Enclaweder for every session: it checks each gated action, sessions start with the code it checks, and unplugging it during a session stops CrowdCode™ until it is recovered with the device.");
  }
  const required = await yes("Require the Enclaweder from now on (CrowdCode™ will not start without it)?", loadRequired(configDir));
  saveRequired(configDir, required);
  say(required ? "  Required: CrowdCode™ starts only with the Enclaweder connected." : "  Not required: without it, Enclawed uses software keys.");
  return { connected: true, required };
}
