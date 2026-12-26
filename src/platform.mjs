// The kind of system CrowdCode™ runs on, beyond process.platform: Android
// (Termux, where Node reports "android") and iOS/iPadOS (iSH, an Alpine Linux
// that iSH emulates on an x86 processor, where Node reports "linux"). Neither
// has Linux namespaces, so Enclawed asks about or refuses the commands it would
// run contained elsewhere (DESIGN.md 2.4).

import fs from "node:fs";
import os from "node:os";

/** "android" (Termux), "ish" (iOS/iPadOS), or null for a computer. */
export function mobileOf({ platform = process.platform, env = process.env, release = os.release(), exists = fs.existsSync } = {}) {
  if (platform === "android" || env.TERMUX_VERSION || /\/com\.termux\//.test(env.PREFIX ?? "")) {
    return "android";
  }
  if (platform === "linux" && (/-ish$/i.test(release) || exists("/proc/ish"))) {
    return "ish";
  }
  return null;
}

/** Linux and Android have /proc with each process's command line. */
export const hasProc = (platform = process.platform) => platform === "linux" || platform === "android";

/** The words a person reads for this system. */
export function systemName(mobile = mobileOf()) {
  return mobile === "android" ? "Android (Termux)" : mobile === "ish" ? "iOS/iPadOS (iSH)" : { darwin: "macOS", win32: "Windows", linux: "Linux" }[process.platform] ?? process.platform;
}

/** What Enclawed does about contained commands here, and what helps (for doctor and startup). */
export function containmentHint({ platform = process.platform, mobile = mobileOf() } = {}) {
  if (mobile === "android") {
    return "Android has no unprivileged namespaces: Enclawed asks about or refuses those commands. For contained tests and builds, run CrowdCode™ on a Linux computer and log in to it from the phone (ssh)";
  }
  if (mobile === "ish") {
    return "iSH has no namespaces: Enclawed asks about or refuses those commands. For contained tests and builds, run CrowdCode™ on a Linux computer and log in to it from the iPhone or iPad (ssh)";
  }
  if (platform === "linux") {
    return "install what it names (bubblewrap, util-linux, iproute2)";
  }
  if (platform === "win32") {
    return "WSL runs them contained today; otherwise Enclawed asks about or refuses them";
  }
  return "Enclawed asks about or refuses them until its macOS backend exists";
}
