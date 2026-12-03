// "r" at Enclawed's prompt: approve, and report the question to Enclawed as a
// bug (a question it should not have asked). The report is saved in the state
// folder and the person's own mail program opens a draft to Enclawed's security
// address; nothing is sent without the person pressing Send there.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./state.mjs";
import { mobileOf } from "./platform.mjs";

export const REPORT_TO = "security@enclawed.com";

/** The report of one question: what Enclawed asked and why, and where (no file contents). */
export function reportOf(req, { crowdcode = null, enclawed = null, platform = process.platform, now = new Date() } = {}) {
  return {
    kind: "enclawed-question-reported-as-bug",
    at: now.toISOString(),
    crowdcode,
    enclawed,
    platform,
    tool: req.tool ?? null,
    summary: req.effect?.summary ?? null,
    reason: req.reason ?? null,
    codes: req.codes ?? [],
    remember: req.remember ?? null,
    remember_not: req.rememberNot ?? null,
    binding_digest: req.bindingDigest ?? null,
  };
}

/** Save the report (0600) under <state>/reports; returns its path. */
export function saveReport(stateDir, report) {
  const dir = path.join(stateDir, "reports");
  ensurePrivateDir(dir);
  const file = path.join(dir, `${report.at.replace(/[:.]/g, "-")}-question.json`);
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** A mailto: link with the report in the body (cut to what mail programs take). */
export function mailtoOf(report, file) {
  const subject = `CrowdCode: Enclawed asked when it should not have (${report.tool ?? "?"})`;
  const body = [
    "Enclawed asked about this, and I think it should not have:",
    "",
    `What: ${report.summary ?? ""}`,
    `Why Enclawed asked: ${report.reason ?? ""}`,
    `Codes: ${(report.codes ?? []).join(", ") || "none"}`,
    `Enclawed ${report.enclawed ?? "?"}, CrowdCode ${report.crowdcode ?? "?"}, ${report.platform}`,
    "",
    `The full report is saved at ${file}`,
  ]
    .join("\n")
    .slice(0, 700); // encoded, it stays under the ~2000 characters Windows passes on
  return `mailto:${REPORT_TO}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Open a mailto: link with this system's opener; resolves true when one started. */
export function openLink(url, { platform = process.platform, env = process.env } = {}) {
  const wsl = platform === "linux" && (Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(safeRead("/proc/version")));
  const mobile = mobileOf({ platform, env });
  const [cmd, args] =
    platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : wsl
        ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${url.replace(/'/g, "''")}'`]]
        : platform === "darwin"
          ? ["open", [url]]
          : mobile === "android"
            ? ["termux-open-url", [url]]
            : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}

function safeRead(f) {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return "";
  }
}

/** Save, open the draft, and say what happened (one line for the person). */
export async function reportQuestion(req, { stateDir, crowdcode, enclawed, open = openLink }) {
  const report = reportOf(req, { crowdcode, enclawed });
  const file = saveReport(stateDir, report);
  const opened = await open(mailtoOf(report, file));
  return opened
    ? `report saved at ${file}; your mail program has a draft to ${REPORT_TO}: check it and press Send`
    : `report saved at ${file}; please send it to ${REPORT_TO} (no mail program could be opened here)`;
}
