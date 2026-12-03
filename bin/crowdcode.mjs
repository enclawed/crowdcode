#!/usr/bin/env node
import { main } from "../src/cli.mjs";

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
