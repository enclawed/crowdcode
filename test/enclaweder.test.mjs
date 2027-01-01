import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { applyRequired, describe, enclawederStep, findEnclaweder, linuxNodes, loadRequired, parseUsbipdList } from "../src/enclaweder.mjs";
import { tmpRoot } from "./helpers.mjs";

test("Enclaweder: found on Linux by its hidraw VID:PID, without opening it", () => {
  const files = { "/s/hidraw0/device/uevent": "HID_ID=0003:0000046D:0000C52B\n", "/s/hidraw3/device/uevent": "DRIVER=hid-generic\nHID_ID=0003:00001209:0000E100\n" };
  assert.deepEqual(linuxNodes({ sys: "/s", list: () => ["hidraw0", "hidraw3"], read: (f) => files[f] }), ["/dev/hidraw3"]);
});

test("Enclaweder on WSL: plugged into Windows but not passed in is still found (usbipd list), and said so", async () => {
  const list = "Connected:\nBUSID  VID:PID    DEVICE                                    STATE\n4-9    1532:00ab  Razer Basilisk                            Not shared\n5-3    1209:e100  USB Input Device                          Not shared\n";
  assert.deepEqual(parseUsbipdList(list), { busid: "5-3", state: "Not shared" });
  const f = await findEnclaweder({ platform: "linux", wsl: true, nodes: () => [], exists: (p) => p.endsWith("usbipd.exe"), exec: async () => ({ code: 0, out: list, err: "" }) });
  assert.equal(f.connected, true);
  assert.equal(f.where, "windows");
  assert.equal(f.reachable, false);
  assert.match(describe(f), /plugged into this PC, but Windows keeps it .*needs passing into WSL/);
  // Without usbipd-win, Windows' own device list finds it.
  const g = await findEnclaweder({ platform: "linux", wsl: true, nodes: () => [], exists: (p) => p.endsWith("powershell.exe"), exec: async () => ({ code: 0, out: "USB\\VID_1209&PID_E100\\0001\n", err: "" }) });
  assert.equal(g.how, "install-usbipd");
  // Not on WSL, and none: not connected.
  assert.equal((await findEnclaweder({ platform: "linux", wsl: false, nodes: () => [] })).connected, false);
});

test("Enclaweder setup step: passed into WSL by Enclawed's own wsl-setup on a yes, status shown, 'require it' kept and applied before Enclawed loads", async () => {
  const configDir = path.join(tmpRoot(), "cfg");
  const said = [];
  const asked = [];
  let where = "windows";
  const find = async () => (where === "windows" ? { connected: true, where: "windows", busid: "5-3", state: "Not shared", reachable: false, nodes: [] } : { connected: true, where: "here", nodes: ["/dev/hidraw3"], reachable: true });
  let setupRan = false;
  const fw = {
    wslUsbSetupCli: async ({ confirm, log }) => ((setupRan = true), log("shared"), (where = "here"), 0),
    hardwareRootStatusStandalone: async () => ({ devices: [] }),
    diagnoseHardwareRoot: () => ({}),
    renderHardwareRootDiagnosis: () => "Enclaweder 1: ok",
  };
  const r = await enclawederStep({ fw, find, configDir, say: (t) => said.push(t), yes: async (q) => (asked.push(q), true) });
  assert.ok(setupRan, "Enclawed's wsl-setup does the pass-through");
  assert.ok(asked.some((q) => /Pass it into WSL now\?/.test(q)));
  assert.ok(said.some((t) => /Enclaweder 1: ok/.test(t)), "Enclawed's own status is shown");
  assert.ok(asked.some((q) => /Require the Enclaweder from now on/.test(q)));
  assert.equal(r.required, true);
  assert.equal(loadRequired(configDir), true);
  const env = {};
  applyRequired(env, configDir);
  assert.equal(env.ENCLAWEDER_ROOT, "required");
  const admin = { ENCLAWEDER_ROOT: "auto" };
  applyRequired(admin, configDir);
  assert.equal(admin.ENCLAWEDER_ROOT, "auto", "an administrator's setting is left alone");
});

test("Enclaweder setup step: none connected and none plugged in: nothing is required, setup goes on", async () => {
  const configDir = path.join(tmpRoot(), "cfg");
  const r = await enclawederStep({ fw: {}, find: async () => ({ connected: false }), configDir, say: () => {}, yes: async () => false });
  assert.deepEqual(r, { connected: false, required: false });
  assert.ok(!fs.existsSync(path.join(configDir, "enclaweder.json")));
});

test("Enclaweder on macOS: vendor and product must be the same device (ioreg), or system_profiler's report says so", async () => {
  const { macHas, macProfilerHas } = await import("../src/enclaweder.mjs");
  const two = '+-o Keyboard@1  <class IOUSBHostDevice>\n  |   "idVendor" = 4617\n  |   "idProduct" = 1\n+-o Mouse@2  <class IOUSBHostDevice>\n  |   "idVendor" = 1133\n  |   "idProduct" = 57600\n';
  assert.equal(macHas(two), false, "vendor on one device and product on another is not an Enclaweder");
  const one = '+-o Enclaweder@1  <class IOUSBHostDevice>\n  |   "idProduct" = 57600\n  |   "idVendor" = 4617\n';
  assert.equal(macHas(one), true);
  assert.equal(macProfilerHas(JSON.stringify({ SPUSBDataType: [{ _items: [{ _name: "hub", _items: [{ _name: "Enclaweder", vendor_id: "0x1209", product_id: "0xe100" }] }] }] })), true);
  assert.equal(macProfilerHas(JSON.stringify({ SPUSBDataType: [{ _items: [{ vendor_id: "0x05ac", product_id: "0xe100" }] }] })), false);
  const f = await findEnclaweder({ platform: "darwin", exec: async (cmd) => ({ code: 0, out: cmd === "ioreg" ? "" : JSON.stringify({ SPUSBDataType: [{ _items: [{ vendor_id: "0x1209  (pid.codes)", product_id: "0xe100" }] }] }), err: "" }) });
  assert.equal(f.connected, true);
});

test("Enclaweder on native Linux that only root may open: Enclawed's udev rule and the plugdev group, with sudo on a yes", async () => {
  const { linuxAccess, UDEV_RULE } = await import("../src/enclaweder.mjs");
  const ran = [];
  const ok = await linuxAccess({ yes: async () => true, say: () => {}, user: "alice", run: async (cmd, args) => (ran.push([cmd, ...args]), 0), find: async () => ({ connected: true, where: "here", reachable: true, nodes: ["/dev/hidraw3"] }) });
  assert.equal(ok, true);
  assert.ok(ran.every((r) => r[0] === "sudo"));
  assert.ok(ran.some((r) => r.includes("usermod") && r.includes("alice")));
  assert.ok(ran.some((r) => r.join(" ").includes("99-enclaweder.rules")));
  assert.match(UDEV_RULE, /ATTRS\{idVendor\}=="1209", ATTRS\{idProduct\}=="e100", MODE="0660", GROUP="plugdev"/);
  assert.equal(await linuxAccess({ yes: async () => false, say: () => {}, run: async () => assert.fail("nothing without a yes") }), false);
});
