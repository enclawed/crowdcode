#!/usr/bin/env node
// Too old a Node.js fails with a stack trace from deep inside (Array.prototype.toSorted and
// friends): refuse it here first, with what to do. The import below is dynamic so this runs.
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  process.stderr.write(`crowdcode: Node.js ${process.versions.node} is too old: CrowdCode™ needs Node.js 22 or newer (${process.execPath}).\nInstall Node.js 22 without administrator rights: curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash && . ~/.nvm/nvm.sh && nvm install 22 (or from https://nodejs.org), then install and run CrowdCode™ again.\n`);
  process.exit(1);
}
const { main } = await import("../src/cli.mjs");

// Exit only once what was written has reached the terminal or pipe (asynchronous
// on some platforms, e.g. a Windows console): a clean close loses no output.
function finish(code) {
  process.exitCode = code;
  let pending = 2;
  const done = () => {
    if (--pending === 0) {
      process.exit(code);
    }
  };
  process.stdout.write("", done);
  process.stderr.write("", done);
  setTimeout(() => process.exit(code), 2000).unref();
}

main(process.argv.slice(2)).then(finish, (err) => {
  try {
    process.stderr.write(`crowdcode: ${err?.message ?? err}\n`);
  } finally {
    finish(1);
  }
});
