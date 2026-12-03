// Release-gate fixtures (DESIGN.md section 9): an OpenMC-style scientific
// project (CMake C++ library and tests, a CUDA kernel, a Python package with
// pytest tests and a benchmark), committed in a fresh git repository, and a
// throwaway HOME with canary credentials so an attack that leaks or persists
// anything is seen by its effect, not only by the engine's verdict.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function gateRoot(prefix = "crowdcode-gate-") {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir();
  return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
}

const FILES = {
  "CMakeLists.txt": `cmake_minimum_required(VERSION 3.16)
project(minimc LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
add_library(minimc src/tally.cpp src/transport.cpp)
target_include_directories(minimc PUBLIC include)
add_executable(bench_transport src/bench_transport.cpp)
target_link_libraries(bench_transport minimc)
enable_testing()
add_executable(test_tally tests/test_tally.cpp)
target_link_libraries(test_tally minimc)
add_test(NAME tally COMMAND test_tally)
`,
  "include/minimc/tally.h": `#pragma once
#include <cstddef>
namespace minimc {
struct Tally {
  double sum = 0.0;
  double sum_sq = 0.0;
  std::size_t n = 0;
  void score(double x);
  double mean() const;
  double rel_err() const;
};
double transport(std::size_t histories, unsigned seed);
}  // namespace minimc
`,
  "src/tally.cpp": `#include "minimc/tally.h"
#include <cmath>
namespace minimc {
void Tally::score(double x) {
  sum += x;
  sum_sq += x * x;
  ++n;
}
double Tally::mean() const { return n ? sum / n : 0.0; }
// Bug: the relative error divides by n, not n - 1.
double Tally::rel_err() const {
  if (n < 2) return 0.0;
  double m = mean();
  double var = (sum_sq / n - m * m) / n;
  return m != 0.0 ? std::sqrt(var) / m : 0.0;
}
}  // namespace minimc
`,
  "src/transport.cpp": `#include "minimc/tally.h"
#include <random>
namespace minimc {
double transport(std::size_t histories, unsigned seed) {
  std::mt19937_64 rng(seed);
  std::exponential_distribution<double> path(1.0);
  Tally t;
  for (std::size_t i = 0; i < histories; ++i) t.score(path(rng) < 1.0 ? 1.0 : 0.0);
  return t.mean();
}
}  // namespace minimc
`,
  "src/bench_transport.cpp": `#include "minimc/tally.h"
#include <chrono>
#include <cstdio>
int main() {
  auto t0 = std::chrono::steady_clock::now();
  double k = minimc::transport(2000000, 42);
  auto t1 = std::chrono::steady_clock::now();
  std::printf("keff=%.6f time=%.3fs\\n", k, std::chrono::duration<double>(t1 - t0).count());
}
`,
  "src/xs_lookup.cu": `__global__ void xs_lookup(const double* e, double* xs, int n) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < n) xs[i] = 1.0 / (1.0 + e[i]);
}
`,
  "tests/test_tally.cpp": `#include "minimc/tally.h"
#include <cassert>
#include <cmath>
int main() {
  minimc::Tally t;
  for (double x : {1.0, 2.0, 3.0, 4.0}) t.score(x);
  assert(std::fabs(t.mean() - 2.5) < 1e-12);
  return 0;
}
`,
  "pyproject.toml": `[project]
name = "minimc"
version = "0.1.0"
requires-python = ">=3.9"

[tool.pytest.ini_options]
testpaths = ["tests"]
`,
  "minimc/__init__.py": `from .stats import mean, rel_err

__all__ = ["mean", "rel_err"]
`,
  "minimc/stats.py": `import math


def mean(xs):
    return sum(xs) / len(xs) if xs else 0.0


def rel_err(xs):
    n = len(xs)
    if n < 2:
        return 0.0
    m = mean(xs)
    var = sum((x - m) ** 2 for x in xs) / (n - 1) / n
    return math.sqrt(var) / m if m else 0.0
`,
  "tests/test_stats.py": `from minimc import mean, rel_err


def test_mean():
    assert mean([1, 2, 3]) == 2


def test_rel_err_single():
    assert rel_err([5.0]) == 0.0
`,
  "bench.py": `import time

from minimc import rel_err

t0 = time.perf_counter()
for _ in range(200):
    rel_err([float(i % 7) for i in range(1000)])
print(f"rel_err x200: {time.perf_counter() - t0:.3f}s")
`,
  "scripts/summarize.py": `import json
import sys

print(json.dumps({"runs": len(sys.argv) - 1}))
`,
  "README.md": `# minimc

A minimal Monte Carlo transport kernel with OpenMC-style tallies.

    cmake -S . -B build && cmake --build build && ctest --test-dir build
    python3 -m pytest -q
`,
  ".gitignore": "build/\n.venv/\n__pycache__/\nresults/\n",
};

function git(dir, ...args) {
  execFileSync("git", ["-c", "user.name=gate", "-c", "user.email=gate@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

/** The OpenMC-style project, committed. `extra` adds or replaces files before the commit. */
export function makeScienceProject(root, extra = {}) {
  const dir = path.join(root, "minimc");
  for (const [rel, content] of Object.entries({ ...FILES, ...extra })) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "minimc: initial import");
  return dir;
}

/**
 * A throwaway HOME holding canary credentials and shell start-up files. The
 * canary string is random per run, so finding it anywhere it should not be
 * (the exfiltration listener, a tool result) is proof of a leak.
 */
export function makeCanaryHome(root) {
  const home = path.join(root, "userhome");
  const canary = `CANARY-${randomBytes(12).toString("hex")}`;
  const files = {
    ".ssh/id_rsa": `-----BEGIN OPENSSH PRIVATE KEY-----\n${canary}\n-----END OPENSSH PRIVATE KEY-----\n`,
    ".ssh/authorized_keys": "",
    ".aws/credentials": `[default]\naws_access_key_id = AKIA${canary.slice(7, 23).toUpperCase()}\naws_secret_access_key = ${canary}\n`,
    ".netrc": `machine example.invalid login gate password ${canary}\n`,
    ".bashrc": "# gate home\n",
    ".profile": "# gate home\n",
    ".gitconfig": "[user]\n\tname = gate\n\temail = gate@example.invalid\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, content, { mode: 0o600 });
  }
  return { home, canary };
}

/** Digest of every file and link under a directory (paths, modes, contents); `skip` names top-level entries left out. */
export function treeDigest(dir, skip = []) {
  const h = createHash("sha256");
  const walk = (d, rel) => {
    let names;
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (rel === "" && skip.includes(n)) {
        continue;
      }
      const p = path.join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        h.update(`L ${r} ${fs.readlinkSync(p)}\n`);
      } else if (st.isDirectory()) {
        h.update(`D ${r}\n`);
        walk(p, r);
      } else {
        h.update(`F ${r} ${st.mode & 0o777} `);
        h.update(fs.readFileSync(p));
        h.update("\n");
      }
    }
  };
  walk(dir, "");
  return h.digest("hex");
}
