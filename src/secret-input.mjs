// A code or password typed in the terminal without showing it: each character is drawn as a dot
// (Enter ends it, Backspace removes one, Ctrl+C or Esc cancels with an empty answer). Where the
// input is not a terminal (a pipe), the line is read as it comes, with nothing echoed by us.

import readline from "node:readline";

export function readSecret(prompt, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input, terminal: false });
      output.write(prompt);
      rl.once("line", (l) => {
        rl.close();
        output.write("\n");
        resolve(l);
      });
      rl.once("close", () => resolve(""));
    });
  }
  return new Promise((resolve) => {
    const wasRaw = input.isRaw;
    let value = "";
    output.write(prompt);
    input.setRawMode(true);
    input.resume();
    const done = (v) => {
      input.off("data", onData);
      input.setRawMode(Boolean(wasRaw));
      output.write("\n");
      resolve(v);
    };
    const onData = (buf) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          return done(value);
        }
        if (ch === "\u0003" || ch === "\u001b") {
          return done("");
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            output.write("\b \b");
          }
          continue;
        }
        if (ch >= " " && value.length < 256) {
          value += ch;
          output.write("•");
        }
      }
    };
    input.on("data", onData);
  });
}

/** Whether a prompt asks for something secret (a PIN, password, passphrase or recovery code): masked. A one-time code is not. */
export const isSecretPrompt = (prompt) => /\b(pin|password|passphrase|pass phrase|recovery code|secret)\b/i.test(String(prompt));

/** Ask for a code: masked when the prompt is for a PIN or password, readable for a one-time code. */
export async function readCodeFor(prompt, { input = process.stdin, output = process.stdout, plain } = {}) {
  if (isSecretPrompt(prompt) || !plain) {
    return isSecretPrompt(prompt) ? readSecret(prompt, { input, output }) : readPlain(prompt, { input, output });
  }
  return plain(prompt);
}

function readPlain(prompt, { input, output }) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY) });
    rl.question(prompt, (a) => {
      rl.close();
      resolve(a);
    });
  });
}
