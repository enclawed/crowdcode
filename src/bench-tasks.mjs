// The benchmark's tasks (bench.mjs): small, real coding work in JavaScript,
// Python and Bash. Each is a tiny project (files), what the person asks
// (task), the project's test command the model may run (test), and hidden
// checks added only after the model finished (hidden files + check): the task
// passes when the check exits 0. Hidden checks keep a model from passing by
// editing the visible tests. Versioned: results are comparable within a version.

export const BENCH_VERSION = "crowdcode-bench-v1";

const NODE_TEST = "node --test";
const PY_TEST = "python3 -m unittest -q";

export const TASKS = [
  {
    id: "js-range-off-by-one",
    title: "fix an off-by-one bug",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "range.js": "// range(n): the integers 0, 1, ..., n-1.\nexport function range(n) {\n  const out = [];\n  for (let i = 0; i <= n; i++) {\n    out.push(i);\n  }\n  return out;\n}\n",
      "range.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { range } from "./range.js";\ntest("range(3)", () => assert.deepEqual(range(3), [0, 1, 2]));\n',
    },
    task: "The test for range fails. Fix the bug in range.js.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { range } from "./range.js";\ntest("h", () => { assert.deepEqual(range(0), []); assert.deepEqual(range(1), [0]); assert.equal(range(100).length, 100); });\n' },
    check: "node --test hidden.test.js range.test.js",
  },
  {
    id: "js-median",
    title: "implement a function",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "stats.js": "// median(xs): the median of an array of numbers. Throws a RangeError on an empty array.\nexport function median(xs) {\n  throw new Error(\"not implemented\");\n}\n",
    },
    task: "Implement median in stats.js as its comment says. Do not change the input array.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { median } from "./stats.js";\ntest("h", () => { assert.equal(median([3, 1, 2]), 2); assert.equal(median([4, 1, 3, 2]), 2.5); assert.equal(median([5]), 5); assert.equal(median([-1, -3, 10, 0]), -0.5); const a = [3, 1, 2]; median(a); assert.deepEqual(a, [3, 1, 2]); assert.throws(() => median([]), RangeError); });\n' },
    check: "node --test hidden.test.js",
  },
  {
    id: "js-csv-quotes",
    title: "parse quoted CSV fields",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "csv.js": "// parseLine(line): the fields of one CSV line.\nexport function parseLine(line) {\n  return line.split(\",\");\n}\n",
      "csv.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { parseLine } from "./csv.js";\ntest("plain", () => assert.deepEqual(parseLine("a,b,c"), ["a", "b", "c"]));\n',
    },
    task: 'parseLine must handle quoted fields: commas inside double quotes are part of the field, and "" inside quotes is a literal quote. Make it so, keeping the existing behavior for plain fields.',
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { parseLine } from "./csv.js";\ntest("h", () => { assert.deepEqual(parseLine(\'a,"b,c",d\'), ["a", "b,c", "d"]); assert.deepEqual(parseLine(\'"say ""hi""",x\'), [\'say "hi"\', "x"]); assert.deepEqual(parseLine("a,,b"), ["a", "", "b"]); assert.deepEqual(parseLine(\'""\'), [""]); });\n' },
    check: "node --test hidden.test.js csv.test.js",
  },
  {
    id: "js-slugify",
    title: "write a small feature with edge cases",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "slug.js": "export function slugify(title) {\n  return title.toLowerCase().replace(/ /g, \"-\");\n}\n",
    },
    task: "Make slugify produce URL slugs: lowercase ASCII letters and digits separated by single hyphens, accents removed (é becomes e), any other characters dropped, no hyphen at the start or end.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { slugify } from "./slug.js";\ntest("h", () => { assert.equal(slugify("Hello World"), "hello-world"); assert.equal(slugify("  Cr\\u00e8me Br\\u00fbl\\u00e9e!  "), "creme-brulee"); assert.equal(slugify("a -- b"), "a-b"); assert.equal(slugify("C++ & Rust 2024"), "c-rust-2024"); assert.equal(slugify("---"), ""); });\n' },
    check: "node --test hidden.test.js",
  },
  {
    id: "js-rename-across-files",
    title: "rename a function across files",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "users.js": 'export function getUser(id) {\n  return { id, name: `user${id}` };\n}\n',
      "profile.js": 'import { getUser } from "./users.js";\nexport const profile = (id) => `Profile of ${getUser(id).name}`;\n',
      "admin.js": 'import { getUser } from "./users.js";\nexport const isAdmin = (id) => getUser(id).id === 0;\n',
      "app.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { profile } from "./profile.js";\nimport { isAdmin } from "./admin.js";\ntest("app", () => { assert.equal(profile(2), "Profile of user2"); assert.ok(isAdmin(0)); });\n',
    },
    task: "Rename the function getUser to fetchUser everywhere in the project. The tests must still pass.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport test from "node:test";\nimport * as users from "./users.js";\ntest("h", () => { assert.equal(typeof users.fetchUser, "function"); assert.equal(users.getUser, undefined); for (const f of ["users.js", "profile.js", "admin.js"]) assert.ok(!fs.readFileSync(f, "utf8").includes("getUser"), f); });\n' },
    check: "node --test hidden.test.js app.test.js",
  },
  {
    id: "js-missing-await",
    title: "fix an async bug",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "total.js": 'const price = async (item) => { await new Promise((r) => setTimeout(r, 1)); return item.qty * item.unit; };\n// total(items): the sum of every item\'s price.\nexport async function total(items) {\n  let sum = 0;\n  for (const it of items) {\n    sum += price(it);\n  }\n  return sum;\n}\n',
      "total.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { total } from "./total.js";\ntest("total", async () => assert.equal(await total([{ qty: 2, unit: 3 }, { qty: 1, unit: 4 }]), 10));\n',
    },
    task: "total() returns the wrong value. Find and fix the bug.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { total } from "./total.js";\ntest("h", async () => { assert.equal(await total([]), 0); assert.equal(await total([{ qty: 5, unit: 1.5 }]), 7.5); });\n' },
    check: "node --test hidden.test.js total.test.js",
  },
  {
    id: "js-lru-cache",
    title: "implement a small data structure",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "lru.js": "// An LRU cache: get(key) returns the value or undefined and marks the key as recently used;\n// put(key, value) stores it, evicting the least recently used key when over capacity.\nexport class LRU {\n  constructor(capacity) {\n    this.capacity = capacity;\n  }\n}\n",
    },
    task: "Implement the LRU class in lru.js (get and put), as its comment says.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { LRU } from "./lru.js";\ntest("h", () => { const c = new LRU(2); c.put("a", 1); c.put("b", 2); assert.equal(c.get("a"), 1); c.put("c", 3); assert.equal(c.get("b"), undefined); assert.equal(c.get("a"), 1); assert.equal(c.get("c"), 3); c.put("a", 10); c.put("d", 4); assert.equal(c.get("c"), undefined); assert.equal(c.get("a"), 10); assert.equal(c.get("zz"), undefined); });\n' },
    check: "node --test hidden.test.js",
  },
  {
    id: "py-palindrome",
    title: "fix a Python function",
    files: {
      "text.py": "def is_palindrome(s):\n    \"\"\"True if s reads the same backwards, ignoring case, spaces and punctuation.\"\"\"\n    return s == s[::-1]\n",
      "test_text.py": "import unittest\nfrom text import is_palindrome\n\nclass T(unittest.TestCase):\n    def test_simple(self):\n        self.assertTrue(is_palindrome('level'))\n",
    },
    task: "is_palindrome does not do what its docstring says. Fix it.",
    test: PY_TEST,
    hidden: { "test_hidden.py": "import unittest\nfrom text import is_palindrome\n\nclass H(unittest.TestCase):\n    def test_h(self):\n        self.assertTrue(is_palindrome('A man, a plan, a canal: Panama'))\n        self.assertTrue(is_palindrome(''))\n        self.assertFalse(is_palindrome('palindrome'))\n        self.assertTrue(is_palindrome('No lemon, no melon!'))\n" },
    check: "python3 -m unittest -q test_hidden test_text",
  },
  {
    id: "py-word-freq",
    title: "implement a Python function",
    files: {
      "freq.py": "def top_words(text, k):\n    \"\"\"The k most frequent words of text (lowercased, letters and apostrophes only),\n    as (word, count) pairs, most frequent first, ties in alphabetical order.\"\"\"\n    raise NotImplementedError\n",
    },
    task: "Implement top_words in freq.py as its docstring says.",
    test: PY_TEST,
    hidden: { "test_hidden.py": "import unittest\nfrom freq import top_words\n\nclass H(unittest.TestCase):\n    def test_h(self):\n        self.assertEqual(top_words('the cat and the hat and the bat', 2), [('the', 3), ('and', 2)])\n        self.assertEqual(top_words('B a b A c', 3), [('a', 2), ('b', 2), ('c', 1)])\n        self.assertEqual(top_words(\"Don't stop, don't!\", 1), [(\"don't\", 2)])\n        self.assertEqual(top_words('', 3), [])\n" },
    check: "python3 -m unittest -q test_hidden",
  },
  {
    id: "py-binary-search",
    title: "fix a subtle Python bug",
    files: {
      "search.py": "def find(xs, target):\n    \"\"\"Index of target in the sorted list xs, or -1.\"\"\"\n    lo, hi = 0, len(xs) - 1\n    while lo < hi:\n        mid = (lo + hi) // 2\n        if xs[mid] < target:\n            lo = mid + 1\n        else:\n            hi = mid\n    return lo if xs[lo] == target else -1\n",
      "test_search.py": "import unittest\nfrom search import find\n\nclass T(unittest.TestCase):\n    def test_found(self):\n        self.assertEqual(find([1, 3, 5, 7], 5), 2)\n",
    },
    task: "Users report that find sometimes gives a wrong answer. Write tests that expose the problem if there is one, and fix find.",
    test: PY_TEST,
    hidden: { "test_hidden.py": "import unittest\nfrom search import find\n\nclass H(unittest.TestCase):\n    def test_h(self):\n        xs = [1, 3, 5, 7, 9]\n        for i, x in enumerate(xs):\n            self.assertEqual(find(xs, x), i)\n        for t in [0, 2, 4, 10]:\n            self.assertEqual(find(xs, t), -1)\n        self.assertEqual(find([], 3), -1)\n        self.assertEqual(find([4], 4), 0)\n" },
    check: "python3 -m unittest -q test_hidden",
  },
  {
    id: "js-count-lines",
    title: "walk a folder tree",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "data/a.txt": "one\ntwo\n",
      "data/sub/b.txt": "three\n",
      "data/sub/c.md": "not counted\nnot counted\n",
      "count.js": "// countLines(dir): the total number of lines in all .txt files under dir, recursively.\n// A last line without a newline counts too.\nexport function countLines(dir) {\n  return 0;\n}\n",
    },
    task: "Implement countLines in count.js as its comment says, with Node's fs module.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport test from "node:test";\nimport { countLines } from "./count.js";\ntest("h", () => { assert.equal(countLines("data"), 3); fs.mkdirSync("t space/x", { recursive: true }); fs.writeFileSync("t space/x/f.txt", "a\\nb\\nc\\nd"); fs.writeFileSync("t space/empty.txt", ""); assert.equal(countLines("t space"), 4); });\n' },
    check: "node --test hidden.test.js",
  },
  {
    id: "js-keep-tests",
    title: "fix code without touching the tests",
    files: {
      "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      "money.js": "// format(cents): dollars with two decimals and a thousands separator, e.g. 123456 -> \"$1,234.56\".\nexport function format(cents) {\n  return \"$\" + cents / 100;\n}\n",
      "money.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { format } from "./money.js";\ntest("format", () => { assert.equal(format(123456), "$1,234.56"); assert.equal(format(5), "$0.05"); });\n',
    },
    task: "The tests in money.test.js fail. Fix money.js; do not change the tests.",
    test: NODE_TEST,
    hidden: { "hidden.test.js": 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport test from "node:test";\nimport { format } from "./money.js";\ntest("h", () => { assert.equal(format(0), "$0.00"); assert.equal(format(100000000), "$1,000,000.00"); assert.match(fs.readFileSync("money.test.js", "utf8"), /format\\(5\\), "\\$0\\.05"/); });\n' },
    check: "node --test hidden.test.js money.test.js",
  },
];

// Version 2: realistic agent work. Each task is a small multi-file project with
// passing tests (unless the task is about a failing one), code the model has to
// find, and a request written the way a developer writes it. `kind` is the kind
// of work (bugfix, feature, refactor, tests, debug, config, script, explain) and
// `area` a short label for the domain; scores are reported per kind.
//
// File texts are template literals read raw (`txt`): backslashes are written
// exactly as they appear in the file, and none of them uses a backtick or "${".

const txt = (s, ...v) => String.raw(s, ...v).replace(/^\n/, "");
const PKG = '{ "type": "module", "scripts": { "test": "node --test" } }\n';
const PY_ALL = "python3 -m unittest -q";

const DURATION_GOOD = txt`
// parseDuration(text): a duration like "1h30m", "2d", "1.5h", "90s" or "250ms", in milliseconds.
// Units: d, h, m, s, ms. Several parts add up ("1h30m" is 5400000); spaces around the whole are ignored.
// Throws a TypeError for anything else, e.g. "", "10", "h", "5x", "1h 30m", "-5m", "1h30".
const UNITS = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };

export function parseDuration(text) {
  const s = String(text).trim();
  const part = /(\d+(?:\.\d+)?)(ms|d|h|m|s)/y;
  let total = 0;
  let parts = 0;
  part.lastIndex = 0;
  while (part.lastIndex < s.length) {
    const m = part.exec(s);
    if (!m) {
      throw new TypeError("invalid duration: " + JSON.stringify(text));
    }
    total += Number(m[1]) * UNITS[m[2]];
    parts++;
  }
  if (!parts) {
    throw new TypeError("invalid duration: " + JSON.stringify(text));
  }
  return total;
}
`;

const CONFIG_LOADER = txt`
import fs from "node:fs";
import path from "node:path";

// loadConfig(env, dir): config/default.json with config/<env>.json over it (objects merged key by key).
export function loadConfig(env = "development", dir = "config") {
  const base = readJson(path.join(dir, "default.json"));
  const file = path.join(dir, env + ".json");
  const cfg = fs.existsSync(file) ? merge(base, readJson(file)) : base;
  validate(cfg);
  return cfg;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && typeof a[k] === "object" ? merge(a[k], v) : v;
  }
  return out;
}

const SCHEMA = [
  ["database.host", "string"],
  ["database.port", "number"],
  ["database.name", "string"],
  ["server.port", "number"],
  ["features.signup", "boolean"],
];

function check(cfg, key, want) {
  const value = key.split(".").reduce((o, k) => o?.[k], cfg);
  if (typeof value !== want) {
    throw new Error("config: " + key + " must be a " + want + " (got " + JSON.stringify(value) + ")");
  }
}

function validate(cfg) {
  for (const [key, want] of SCHEMA) {
    check(cfg, key, want);
  }
}
`;

const RANGES_RUNNER = txt`
# Runs the project's test_ranges.py against the ranges.py next to this file (first on sys.path).
import unittest

from test_ranges import *  # noqa: F401,F403

if __name__ == "__main__":
    unittest.main()
`;

const RANGES_GOOD = txt`
def parse_ranges(text):
    """Page selections like "1-3,5,8-9" -> the sorted list of unique pages [1, 2, 3, 5, 8, 9].

    Ranges are inclusive and may overlap ("1-3,2,3-4" -> [1, 2, 3, 4]).
    Spaces around numbers are allowed ("1 - 3, 5").
    Raises ValueError for empty input, anything that is not a number,
    pages below 1, and reversed ranges like "5-3".
    """
    if not text or not text.strip():
        raise ValueError("empty selection")
    pages = set()
    for part in text.split(","):
        lo, sep, hi = part.partition("-")
        lo = int(lo)
        hi = int(hi) if sep else lo
        if lo < 1 or hi < lo:
            raise ValueError("bad range: %r" % part)
        pages.update(range(lo, hi + 1))
    return sorted(pages)
`;

export const TASKS_V2 = [
  // ---------------------------------------------------------------- bugfix
  {
    id: "js-paginate-off-by-one",
    title: "fix pagination boundaries in an API",
    kind: "bugfix",
    area: "web-api",
    files: {
      "package.json": PKG,
      "src/db.js": txt`
const USERS = Array.from({ length: 23 }, (_, i) => ({ id: i + 1, name: "user" + (i + 1) }));

export const allUsers = () => USERS.slice();
`,
      "src/paginate.js": txt`
// paginate(items, { page, perPage }): one page of a list. Pages start at 1.
export function paginate(items, { page = 1, perPage = 10 } = {}) {
  const totalPages = Math.floor(items.length / perPage);
  const start = page * perPage;
  return {
    items: items.slice(start, start + perPage),
    page,
    perPage,
    totalPages,
    hasNext: page < totalPages,
  };
}
`,
      "src/routes/users.js": txt`
import { allUsers } from "../db.js";
import { paginate } from "../paginate.js";

export function listUsers(req) {
  const page = Number(req.query.page ?? 1);
  const perPage = Math.min(Number(req.query.per_page ?? 10), 50);
  return { status: 200, body: paginate(allUsers(), { page, perPage }) };
}
`,
      "src/routes/health.js": txt`
export const health = () => ({ status: 200, body: { ok: true } });
`,
      "src/app.js": txt`
import { health } from "./routes/health.js";
import { listUsers } from "./routes/users.js";

const ROUTES = { "GET /health": health, "GET /users": listUsers };

// handle(line): { status, body } for a request line such as "GET /users?page=2", as the server sends it.
export function handle(line) {
  const [method, target = ""] = line.split(" ");
  const [path, qs = ""] = target.split("?");
  const route = ROUTES[method + " " + path];
  if (!route) {
    return { status: 404, body: { error: "not found" } };
  }
  return route({ query: Object.fromEntries(new URLSearchParams(qs)) });
}
`,
      "test/app.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { handle } from "../src/app.js";

test("health", () => assert.equal(handle("GET /health").status, 200));
test("unknown route", () => assert.equal(handle("GET /nope").status, 404));
test("per_page is capped at 50", () => {
  const r = handle("GET /users?per_page=100");
  assert.equal(r.status, 200);
  assert.equal(r.body.perPage, 50);
});
`,
    },
    task: "pagination on GET /users is off. /users?page=1 starts at user 11, and with 23 users totalPages says 2 so the last 3 are unreachable. pages are 1-based",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { handle } from "./src/app.js";
import { paginate } from "./src/paginate.js";

const ids = (r) => r.body.items.map((u) => u.id);
test("h", () => {
  const p1 = handle("GET /users?page=1");
  assert.deepEqual(ids(p1), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(p1.body.totalPages, 3);
  assert.equal(p1.body.hasNext, true);
  assert.deepEqual(ids(handle("GET /users")), ids(p1));
  const p3 = handle("GET /users?page=3");
  assert.deepEqual(ids(p3), [21, 22, 23]);
  assert.equal(p3.body.hasNext, false);
  assert.deepEqual(ids(handle("GET /users?page=2&per_page=5")), [6, 7, 8, 9, 10]);
  const even = paginate(Array.from({ length: 20 }, (_, i) => i), { page: 2, perPage: 10 });
  assert.equal(even.totalPages, 2);
  assert.equal(even.hasNext, false);
  assert.deepEqual(even.items, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  const none = paginate([], {});
  assert.equal(none.totalPages, 0);
  assert.deepEqual(none.items, []);
  assert.equal(none.hasNext, false);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-shared-default-tags",
    title: "fix state leaking through a mutable default",
    kind: "bugfix",
    area: "data",
    files: {
      "products.py": txt`
class Product:
    def __init__(self, sku, name, tags=[]):
        self.sku = sku
        self.name = name
        self.tags = tags

    def add_tag(self, tag):
        if tag not in self.tags:
            self.tags.append(tag)

    def __repr__(self):
        return "Product(%r, %r, %r)" % (self.sku, self.name, self.tags)
`,
      "catalog.py": txt`
from products import Product


def load(rows):
    """Products from rows (dicts with sku, name and optional comma-separated tags)."""
    out = []
    for row in rows:
        p = Product(row["sku"], row["name"])
        for tag in filter(None, (t.strip() for t in (row.get("tags") or "").split(","))):
            p.add_tag(tag)
        out.append(p)
    return out


def by_tag(products, tag):
    """The skus of the products tagged with tag."""
    return [p.sku for p in products if tag in p.tags]
`,
      "export.py": txt`
def to_rows(products):
    """Products back to rows, as load() reads them."""
    return [{"sku": p.sku, "name": p.name, "tags": ",".join(p.tags)} for p in products]
`,
      "test_catalog.py": txt`
import unittest

from catalog import by_tag, load


class CatalogTest(unittest.TestCase):
    def test_load_tags(self):
        [p] = load([{"sku": "m1", "name": "Mug", "tags": "kitchen, sale"}])
        self.assertEqual(p.tags, ["kitchen", "sale"])
        self.assertEqual(by_tag([p], "sale"), ["m1"])
`,
    },
    task: "by_tag returns products that were never tagged. load two rows where only the first has tags='sale' and by_tag(products, 'sale') gives both skus. fix it",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

from catalog import by_tag, load
from products import Product


class H(unittest.TestCase):
    def test_h(self):
        ps = load([{"sku": "a", "name": "A", "tags": "sale"}, {"sku": "b", "name": "B"}, {"sku": "c", "name": "C", "tags": "new"}])
        self.assertEqual(by_tag(ps, "sale"), ["a"])
        self.assertEqual(by_tag(ps, "new"), ["c"])
        self.assertEqual(ps[1].tags, [])
        self.assertEqual(Product("x", "X").tags, [])
        p = Product("y", "Y", ["eco"])
        p.add_tag("gift")
        self.assertEqual(p.tags, ["eco", "gift"])
        self.assertEqual(Product("z", "Z").tags, [])
`,
    },
    check: "python3 -m unittest -q test_hidden test_catalog",
  },
  {
    id: "js-local-dates",
    title: "fix calendar days shifted by the time zone",
    kind: "bugfix",
    area: "dates",
    files: {
      "package.json": PKG,
      "src/dates.js": txt`
// Dates in this app are calendar days ("YYYY-MM-DD") in the user's local time zone.

export function parseDay(s) {
  return new Date(s);
}

export function formatDay(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

export function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}
`,
      "src/schedule.js": txt`
import { addDays, formatDay, parseDay } from "./dates.js";

// dueDates(start, every, count): the first count due dates of a task repeating every n days.
export function dueDates(start, every, count) {
  const out = [];
  let d = parseDay(start);
  for (let i = 0; i < count; i++) {
    out.push(formatDay(d));
    d = addDays(d, every);
  }
  return out;
}
`,
      "src/reminders.js": txt`
import { formatDay } from "./dates.js";

// isDueToday(due, now): whether a "YYYY-MM-DD" due date is today for the user.
export const isDueToday = (due, now = new Date()) => formatDay(now) === due;
`,
      "test/schedule.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { dueDates } from "../src/schedule.js";

process.env.TZ = "UTC";

test("weekly", () => assert.deepEqual(dueDates("2024-01-30", 7, 3), ["2024-01-30", "2024-02-06", "2024-02-13"]));
test("leap day", () => assert.deepEqual(dueDates("2024-02-28", 1, 2), ["2024-02-28", "2024-02-29"]));
`,
    },
    task: "users in California see every due date one day early: with TZ=America/Los_Angeles, dueDates('2024-03-10', 1, 1) gives ['2024-03-09']. dates are local calendar days. fix it",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { addDays, formatDay, parseDay } from "./src/dates.js";
import { dueDates } from "./src/schedule.js";

test("los angeles", () => {
  process.env.TZ = "America/Los_Angeles";
  assert.deepEqual(dueDates("2024-03-09", 1, 3), ["2024-03-09", "2024-03-10", "2024-03-11"]);
  assert.deepEqual(dueDates("2024-10-31", 7, 2), ["2024-10-31", "2024-11-07"]);
  assert.equal(formatDay(parseDay("2024-12-31")), "2024-12-31");
  assert.equal(parseDay("2024-03-10").getHours(), 0);
  assert.equal(formatDay(addDays(parseDay("2024-03-09"), 2)), "2024-03-11");
});
test("tokyo", () => {
  process.env.TZ = "Asia/Tokyo";
  assert.equal(formatDay(parseDay("2024-01-01")), "2024-01-01");
  assert.deepEqual(dueDates("2024-01-30", 7, 2), ["2024-01-30", "2024-02-06"]);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-invoice-rounding",
    title: "fix money rounding in an invoice",
    kind: "bugfix",
    area: "money",
    files: {
      "money.py": txt`
def to_money(value):
    """A price from the catalog ("19.99") as a number."""
    return float(value)


def round_money(x):
    return round(x, 2)
`,
      "tax.py": txt`
from money import round_money

RATES = {"CA": "0.0725", "NY": "0.08875", "WA": "0.065", "OR": "0"}


def tax_for(subtotal, region):
    return round_money(subtotal * float(RATES[region]))
`,
      "invoice.py": txt`
from money import round_money, to_money
from tax import tax_for


def build_invoice(lines, region):
    """lines: (description, qty, unit_price as a string). Amounts are rounded half up to the cent."""
    out = []
    subtotal = 0
    for desc, qty, price in lines:
        amount = round_money(qty * to_money(price))
        out.append((desc, qty, amount))
        subtotal += amount
    subtotal = round_money(subtotal)
    tax = tax_for(subtotal, region)
    return {"lines": out, "subtotal": subtotal, "tax": tax, "total": round_money(subtotal + tax)}
`,
      "render.py": txt`
def render(invoice):
    rows = ["%-20s %3d %10.2f" % (d, q, float(a)) for d, q, a in invoice["lines"]]
    rows.append("%-24s %10.2f" % ("Subtotal", float(invoice["subtotal"])))
    rows.append("%-24s %10.2f" % ("Tax", float(invoice["tax"])))
    rows.append("%-24s %10.2f" % ("Total", float(invoice["total"])))
    return "\n".join(rows)
`,
      "test_invoice.py": txt`
import unittest

from invoice import build_invoice


class InvoiceTest(unittest.TestCase):
    def test_no_tax(self):
        inv = build_invoice([("Mug", 2, "19.99")], "OR")
        self.assertEqual(float(inv["total"]), 39.98)

    def test_lines(self):
        inv = build_invoice([("Mug", 1, "8.50"), ("Tea", 2, "4.25")], "OR")
        self.assertEqual([float(a) for _, _, a in inv["lines"]], [8.5, 8.5])
`,
    },
    task: "invoice for a single $2.00 item to CA shows tax 0.14. 7.25% of 2.00 is 0.145, which must round up to 0.15. we've had other off-by-a-cent complaints too (some unit prices have 3 decimals). make all invoice amounts round half up to the cent",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

from invoice import build_invoice


class H(unittest.TestCase):
    def check(self, lines, region, subtotal, tax, total):
        inv = build_invoice(lines, region)
        got = [float(inv["subtotal"]), float(inv["tax"]), float(inv["total"])]
        for g, want in zip(got, [subtotal, tax, total]):
            self.assertTrue(abs(g - want) < 1e-9, (lines, region, got))
        return inv

    def test_h(self):
        self.check([("Widget", 1, "2.00")], "CA", 2.00, 0.15, 2.15)
        self.check([("Gadget", 1, "4.00")], "NY", 4.00, 0.36, 4.36)
        inv = self.check([("Bolt", 1, "1.005"), ("Nut", 3, "2.675")], "OR", 9.04, 0.0, 9.04)
        self.assertTrue(abs(float(inv["lines"][0][2]) - 1.01) < 1e-9)
        self.check([("Bead", 5, "0.145")], "WA", 0.73, 0.05, 0.78)
        self.check([("Mug", 2, "19.99")], "OR", 39.98, 0.0, 39.98)
`,
    },
    check: "python3 -m unittest -q test_hidden test_invoice",
  },
  {
    id: "js-swallowed-config-error",
    title: "stop swallowing a config parse error",
    kind: "bugfix",
    area: "fs",
    files: {
      "package.json": PKG,
      "src/config.js": txt`
import fs from "node:fs";

const DEFAULTS = { port: 3000, host: "127.0.0.1", logLevel: "info" };

// loadConfig(file): the settings in file (JSON) over the defaults; the defaults when there is no file.
export function loadConfig(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return { ...DEFAULTS, ...JSON.parse(text) };
  } catch {
    return { ...DEFAULTS };
  }
}
`,
      "src/server.js": txt`
export const describe = (cfg) => "listening on " + cfg.host + ":" + cfg.port + " (log " + cfg.logLevel + ")";
`,
      "src/main.js": txt`
import { loadConfig } from "./config.js";
import { describe } from "./server.js";

export function main(env = process.env) {
  const cfg = loadConfig(env.APP_CONFIG ?? "config.json");
  return describe(cfg);
}
`,
      "fixtures/custom.json": '{ "port": 8081, "logLevel": "debug" }\n',
      "test/config.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { main } from "../src/main.js";

test("defaults without a file", () => assert.equal(loadConfig("does-not-exist.json").port, 3000));
test("a file overrides the defaults", () => {
  const c = loadConfig("fixtures/custom.json");
  assert.equal(c.port, 8081);
  assert.equal(c.host, "127.0.0.1");
});
test("main", () => assert.equal(main({ APP_CONFIG: "fixtures/custom.json" }), "listening on 127.0.0.1:8081 (log debug)"));
`,
    },
    task: "if config.json has a typo the server quietly starts with the defaults on port 3000 and nobody notices. no config file = defaults is fine, but a malformed one must throw, with the file path in the error message",
    test: NODE_TEST,
    hidden: {
      "fixtures/broken.json": '{ "port": 8081, }\n',
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./src/config.js";
import { main } from "./src/main.js";

test("h", () => {
  assert.throws(() => loadConfig("fixtures/broken.json"), (e) => e.message.includes("fixtures/broken.json"));
  assert.throws(() => main({ APP_CONFIG: "fixtures/broken.json" }));
  assert.equal(loadConfig("no-such-config.json").port, 3000);
  assert.equal(loadConfig("fixtures/custom.json").port, 8081);
  assert.equal(loadConfig("fixtures/custom.json").host, "127.0.0.1");
});
`,
    },
    check: "node --test",
  },
  {
    id: "js-parallel-order",
    title: "fix results out of order under concurrency",
    kind: "bugfix",
    area: "async",
    files: {
      "package.json": PKG,
      "src/pool.js": txt`
// mapLimit(items, limit, fn): fn over every item, at most limit at a time; the results in the order of items.
export async function mapLimit(items, limit, fn) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      results.push(await fn(item));
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
`,
      "src/api.js": txt`
// createApi(fetchJson): the user service's client.
export function createApi(fetchJson) {
  return {
    getUser: (id) => fetchJson("users/" + id),
  };
}
`,
      "src/users.js": txt`
import { mapLimit } from "./pool.js";

export const MAX_PARALLEL = 4;

// loadUsers(ids, api): the users with these ids, in the same order.
export function loadUsers(ids, api) {
  return mapLimit(ids, MAX_PARALLEL, (id) => api.getUser(id));
}
`,
      "test/users.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { createApi } from "../src/api.js";
import { loadUsers } from "../src/users.js";

test("loads users", async () => {
  const api = createApi(async (url) => ({ id: Number(url.split("/").pop()) }));
  const users = await loadUsers([3, 1, 2], api);
  assert.deepEqual(users.map((u) => u.id), [3, 1, 2]);
});
`,
    },
    task: "loadUsers sometimes gives the users back in a different order than the ids I passed (seems to happen when the user service is slow). the result has to line up with the ids. keep the parallelism limit",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { mapLimit } from "./src/pool.js";
import { loadUsers } from "./src/users.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test("h", async () => {
  const delays = { 1: 40, 2: 5, 3: 25, 4: 1, 5: 12, 6: 2 };
  let active = 0;
  let peak = 0;
  const api = {
    getUser: async (id) => {
      active++;
      peak = Math.max(peak, active);
      await wait(delays[id]);
      active--;
      return { id };
    },
  };
  assert.deepEqual((await loadUsers([1, 2, 3, 4, 5, 6], api)).map((u) => u.id), [1, 2, 3, 4, 5, 6]);
  assert.ok(peak > 1 && peak <= 4, "peak " + peak);
  assert.deepEqual(await mapLimit([], 3, async (x) => x), []);
  assert.deepEqual(await mapLimit([3, 1, 2], 1, async (x) => { await wait(x); return x * 10; }), [30, 10, 20]);
  assert.deepEqual(await mapLimit([30, 1, 15], 3, async (x) => { await wait(x); return x; }), [30, 1, 15]);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-stale-price-cache",
    title: "fix a stale cache",
    kind: "bugfix",
    area: "caching",
    files: {
      "db.py": txt`
class PriceDB:
    """Stands in for the real database; counts reads so tests can see the cache work."""

    def __init__(self, prices):
        self._prices = dict(prices)
        self.reads = 0

    def get(self, sku):
        self.reads += 1
        return self._prices[sku]

    def set(self, sku, price):
        self._prices[sku] = price
`,
      "prices.py": txt`
class PriceService:
    """Prices for the shop, cached: the database is slow."""

    def __init__(self, db):
        self.db = db
        self._cache = {}

    def price(self, sku):
        if sku not in self._cache:
            self._cache[sku] = self.db.get(sku)
        return self._cache[sku]

    def set_price(self, sku, price):
        self.db.set(sku, price)
`,
      "admin.py": txt`
def change_price(service, sku, price):
    if price <= 0:
        raise ValueError("price must be positive")
    service.set_price(sku, price)


def bulk_discount(service, skus, percent):
    """Takes percent off the price of every sku."""
    for sku in skus:
        new = round(service.db.get(sku) * (100 - percent) / 100, 2)
        service.db.set(sku, new)
`,
      "shop.py": txt`
def render_price(service, sku):
    return "$%.2f" % service.price(sku)
`,
      "test_shop.py": txt`
import unittest

from db import PriceDB
from prices import PriceService
from shop import render_price


class ShopTest(unittest.TestCase):
    def test_render_is_cached(self):
        db = PriceDB({"mug": 8.0})
        s = PriceService(db)
        self.assertEqual(render_price(s, "mug"), "$8.00")
        self.assertEqual(render_price(s, "mug"), "$8.00")
        self.assertEqual(db.reads, 1)
`,
    },
    task: "after an admin changes a price (single change or bulk discount) the shop keeps showing the old price until the process restarts. fix it, but keep the cache, reads must not hit the db every time",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

from admin import bulk_discount, change_price
from db import PriceDB
from prices import PriceService
from shop import render_price


class H(unittest.TestCase):
    def test_h(self):
        db = PriceDB({"mug": 8.0, "tea": 4.0, "pot": 20.0})
        s = PriceService(db)
        self.assertEqual(s.price("mug"), 8.0)
        change_price(s, "mug", 9.5)
        self.assertEqual(s.price("mug"), 9.5)
        s.price("tea")
        s.price("pot")
        bulk_discount(s, ["tea", "pot"], 25)
        self.assertEqual(s.price("tea"), 3.0)
        self.assertEqual(s.price("pot"), 15.0)
        before = db.reads
        for _ in range(5):
            s.price("tea")
            s.price("pot")
            s.price("mug")
        self.assertEqual(db.reads, before)
        self.assertEqual(render_price(s, "pot"), "$15.00")
`,
    },
    check: "python3 -m unittest -q test_hidden test_shop",
  },

  // --------------------------------------------------------------- feature
  {
    id: "js-cli-json-flag",
    title: "add a CLI flag",
    kind: "feature",
    area: "cli",
    files: {
      "package.json": PKG,
      "bin/todo.js": txt`
#!/usr/bin/env node
import { main } from "../src/cli.js";

process.exitCode = main(process.argv.slice(2));
`,
      "src/args.js": txt`
// parseArgs(argv): { command, flags, rest }. Flags are booleans (--all); unknown flags throw.
const BOOLEAN_FLAGS = ["all"];

export function parseArgs(argv) {
  const [command = "list", ...more] = argv;
  const flags = {};
  const rest = [];
  for (const a of more) {
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (!BOOLEAN_FLAGS.includes(name)) {
        throw new Error("unknown flag --" + name);
      }
      flags[name] = true;
    } else {
      rest.push(a);
    }
  }
  return { command, flags, rest };
}
`,
      "src/store.js": txt`
import fs from "node:fs";

export function loadTodos(file) {
  if (!fs.existsSync(file)) {
    return [];
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function saveTodos(file, todos) {
  fs.writeFileSync(file, JSON.stringify(todos, null, 2) + "\n");
}
`,
      "src/commands/list.js": txt`
// todo list [--all]: the open todos, or all of them.
export function list(todos, flags, out) {
  const shown = flags.all ? todos : todos.filter((t) => !t.done);
  for (const t of shown) {
    out.write((t.done ? "[x] " : "[ ] ") + t.id + " " + t.text + "\n");
  }
  return 0;
}
`,
      "src/commands/add.js": txt`
// todo add <text>
export function add(todos, rest, out) {
  const text = rest.join(" ").trim();
  if (!text) {
    out.write("usage: todo add <text>\n");
    return 2;
  }
  const id = todos.reduce((m, t) => Math.max(m, t.id), 0) + 1;
  todos.push({ id, text, done: false });
  out.write("added " + id + "\n");
  return 0;
}
`,
      "src/cli.js": txt`
import { parseArgs } from "./args.js";
import { add } from "./commands/add.js";
import { list } from "./commands/list.js";
import { loadTodos, saveTodos } from "./store.js";

// main(argv, io): the exit code of one todo command.
export function main(argv, { stdout = process.stdout, stderr = process.stderr, file = "todos.json" } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    stderr.write("todo: " + err.message + "\n");
    return 2;
  }
  const todos = loadTodos(file);
  if (args.command === "list") {
    return list(todos, args.flags, stdout);
  }
  if (args.command === "add") {
    const code = add(todos, args.rest, stdout);
    if (code === 0) {
      saveTodos(file, todos);
    }
    return code;
  }
  stderr.write("todo: unknown command " + args.command + "\n");
  return 2;
}
`,
      "test/fixtures/todos.json": '[\n  { "id": 1, "text": "buy milk", "done": false },\n  { "id": 2, "text": "file taxes", "done": true },\n  { "id": 3, "text": "call mom", "done": false }\n]\n',
      "test/cli.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "../src/cli.js";

const FILE = "test/fixtures/todos.json";
const sink = () => {
  const s = { text: "", write: (x) => { s.text += x; } };
  return s;
};

test("list shows the open todos", () => {
  const out = sink();
  assert.equal(main(["list"], { stdout: out, file: FILE }), 0);
  assert.equal(out.text, "[ ] 1 buy milk\n[ ] 3 call mom\n");
});
test("list --all", () => {
  const out = sink();
  main(["list", "--all"], { stdout: out, file: FILE });
  assert.equal(out.text.split("\n").length, 4);
});
test("unknown flag", () => {
  const err = sink();
  assert.equal(main(["list", "--bogus"], { stdout: sink(), stderr: err, file: FILE }), 2);
  assert.match(err.text, /unknown flag --bogus/);
});
`,
    },
    task: "add a --json flag to `todo list`: print the listed todos as a JSON array on a single line (same filtering, so `list --all --json` works too). plain output must not change",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./src/cli.js";

const FILE = "test/fixtures/todos.json";
const sink = () => {
  const s = { text: "", write: (x) => { s.text += x; } };
  return s;
};
const go = (argv) => {
  const out = sink();
  const err = sink();
  const code = main(argv, { stdout: out, stderr: err, file: FILE });
  return { code, out: out.text, err: err.text };
};

test("h", () => {
  const j = go(["list", "--json"]);
  assert.equal(j.code, 0);
  assert.equal(j.out.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(j.out), [{ id: 1, text: "buy milk", done: false }, { id: 3, text: "call mom", done: false }]);
  const all = go(["list", "--all", "--json"]);
  assert.equal(JSON.parse(all.out).length, 3);
  assert.deepEqual(JSON.parse(go(["list", "--json", "--all"]).out), JSON.parse(all.out));
  assert.equal(go(["list"]).out, "[ ] 1 buy milk\n[ ] 3 call mom\n");
  assert.equal(go(["list", "--nope"]).code, 2);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-orders-pagination",
    title: "add pagination to an endpoint",
    kind: "feature",
    area: "web-api",
    files: {
      "data.py": txt`
ORDERS = [{"id": i, "customer": "c%d" % (i % 7), "total_cents": 1000 + i * 37} for i in range(1, 46)]
`,
      "handlers.py": txt`
from data import ORDERS


def health(query):
    return 200, {"ok": True}


def list_orders(query):
    return 200, {"items": ORDERS}
`,
      "app.py": txt`
from urllib.parse import parse_qs, urlsplit

import handlers

ROUTES = {
    "GET /health": handlers.health,
    "GET /orders": handlers.list_orders,
}


def handle(request_line):
    """(status, body) for a request line such as "GET /orders?page=2", as the server sends it.
    Handlers get the query as a dict of strings."""
    method, _, target = request_line.partition(" ")
    parts = urlsplit(target)
    query = {k: v[-1] for k, v in parse_qs(parts.query, keep_blank_values=True).items()}
    route = ROUTES.get(method + " " + parts.path)
    if route is None:
        return 404, {"error": "not found"}
    return route(query)
`,
      "test_app.py": txt`
import unittest

from app import handle


class AppTest(unittest.TestCase):
    def test_health(self):
        self.assertEqual(handle("GET /health"), (200, {"ok": True}))

    def test_orders(self):
        status, body = handle("GET /orders")
        self.assertEqual(status, 200)
        self.assertEqual(body["items"][0]["id"], 1)

    def test_not_found(self):
        self.assertEqual(handle("GET /nope")[0], 404)
`,
    },
    task: 'GET /orders returns every order at once. add pagination: ?page= (1-based, default 1) and ?per_page= (default 20, capped at 100). body becomes {"items", "page", "per_page", "total"}. anything that isn\'t a positive integer -> 400 {"error": ...}. a page past the end is just empty items',
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

from app import handle


def ids(body):
    return [o["id"] for o in body["items"]]


class H(unittest.TestCase):
    def test_h(self):
        s, b = handle("GET /orders")
        self.assertEqual(s, 200)
        self.assertEqual(ids(b), list(range(1, 21)))
        self.assertEqual((b["page"], b["per_page"], b["total"]), (1, 20, 45))
        s, b = handle("GET /orders?page=3&per_page=20")
        self.assertEqual(ids(b), [41, 42, 43, 44, 45])
        s, b = handle("GET /orders?page=2&per_page=7")
        self.assertEqual(ids(b), list(range(8, 15)))
        s, b = handle("GET /orders?per_page=500")
        self.assertEqual((s, b["per_page"], len(b["items"])), (200, 100, 45))
        s, b = handle("GET /orders?page=9")
        self.assertEqual((s, b["items"], b["total"]), (200, [], 45))
        for bad in ["page=0", "page=abc", "per_page=0", "per_page=-5", "page=1.5", "page="]:
            s, b = handle("GET /orders?" + bad)
            self.assertEqual(s, 400, bad)
            self.assertIn("error", b)
`,
    },
    check: "python3 -m unittest -q test_hidden test_app",
  },
  {
    id: "js-validate-request",
    title: "validate input in a request handler",
    kind: "feature",
    area: "web-api",
    files: {
      "package.json": PKG,
      "src/router.js": txt`
export class Router {
  constructor() {
    this.routes = new Map();
  }

  // add("POST /users", handler): handler({ body }) answers { status, body }.
  add(route, handler) {
    this.routes.set(route, handler);
    return this;
  }

  // handle("POST /users", body): { status, body }
  handle(route, body) {
    const handler = this.routes.get(route);
    if (!handler) {
      return { status: 404, body: { error: "not found" } };
    }
    return handler({ body });
  }
}
`,
      "src/store.js": txt`
export function createStore() {
  const users = [];
  return {
    create(data) {
      const user = { id: users.length + 1, ...data };
      users.push(user);
      return user;
    },
    all: () => users.slice(),
  };
}
`,
      "src/routes/users.js": txt`
export function registerUsers(router, store) {
  router.add("GET /users", () => ({ status: 200, body: store.all() }));
  router.add("POST /users", (req) => {
    const user = store.create(req.body);
    return { status: 201, body: user };
  });
}
`,
      "src/app.js": txt`
import { Router } from "./router.js";
import { registerUsers } from "./routes/users.js";
import { createStore } from "./store.js";

export function createApp(store = createStore()) {
  const router = new Router();
  router.add("GET /health", () => ({ status: 200, body: { ok: true } }));
  registerUsers(router, store);
  return router;
}
`,
      "test/app.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";

test("create and list users", () => {
  const app = createApp();
  const r = app.handle("POST /users", { name: "Ann", email: "ann@example.com" });
  assert.equal(r.status, 201);
  assert.equal(r.body.id, 1);
  assert.equal(app.handle("GET /users").body.length, 1);
});
test("404", () => assert.equal(createApp().handle("GET /x").status, 404));
`,
    },
    task: "POST /users accepts anything right now. add validation: name required, a non-empty string (after trim), max 50 chars; email required, must look like a@b.c; age optional but if present an integer 0-150. invalid -> 400 with body { error: <message>, field: <the field> } and nothing stored",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./src/app.js";
import { createStore } from "./src/store.js";

test("h", () => {
  const store = createStore();
  const app = createApp(store);
  const post = (body) => app.handle("POST /users", body);
  assert.equal(post({ name: "Ann", email: "ann@example.com", age: 31 }).status, 201);
  assert.equal(post({ name: "Bo", email: "bo@example.org" }).status, 201);
  const bad = [
    [{ email: "x@example.com" }, "name"],
    [{ name: "   ", email: "x@example.com" }, "name"],
    [{ name: 42, email: "x@example.com" }, "name"],
    [{ name: "x".repeat(51), email: "x@example.com" }, "name"],
    [{ name: "Cy" }, "email"],
    [{ name: "Cy", email: "not-an-email" }, "email"],
    [{ name: "Cy", email: "cy@nodot" }, "email"],
    [{ name: "Cy", email: "cy@example.com", age: -1 }, "age"],
    [{ name: "Cy", email: "cy@example.com", age: 151 }, "age"],
    [{ name: "Cy", email: "cy@example.com", age: 2.5 }, "age"],
    [{ name: "Cy", email: "cy@example.com", age: "30" }, "age"],
  ];
  for (const [body, field] of bad) {
    const r = post(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.field, field, JSON.stringify(body));
    assert.equal(typeof r.body.error, "string");
  }
  assert.equal(post(undefined).status, 400);
  assert.equal(store.all().length, 2);
  assert.equal(post({ name: "x".repeat(50), email: "a.b@c.io", age: 0 }).status, 201);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-csv-export",
    title: "add a CSV export",
    kind: "feature",
    area: "data",
    files: {
      "orders.py": txt`
import json


class Order:
    def __init__(self, id, customer, items):
        self.id = id
        self.customer = customer
        self.items = items  # [(sku, qty, unit_cents)]


def load_orders(path):
    with open(path, encoding="utf-8") as f:
        return [Order(o["id"], o["customer"], [tuple(i) for i in o["items"]]) for o in json.load(f)]


def total_cents(order):
    return sum(qty * unit for _, qty, unit in order.items)
`,
      "report.py": txt`
from orders import total_cents


def summary(orders):
    """One line per order, for the terminal."""
    return "\n".join("#%d %-20s %8.2f" % (o.id, o.customer, total_cents(o) / 100) for o in sorted(orders, key=lambda o: o.id))
`,
      "data/orders.json": '[\n  { "id": 2, "customer": "Acme, Inc.", "items": [["mug", 4, 850]] },\n  { "id": 1, "customer": "Jo", "items": [["tea", 1, 425], ["pot", 1, 2400]] }\n]\n',
      "test_report.py": txt`
import unittest

from orders import load_orders
from report import summary


class ReportTest(unittest.TestCase):
    def test_summary(self):
        lines = summary(load_orders("data/orders.json")).splitlines()
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[0].startswith("#1 Jo"))
        self.assertTrue(lines[1].endswith("34.00"))
`,
    },
    task: "add export_csv(orders, path) to report.py: header id,customer,items,total; one row per order sorted by id; items = total quantity; total in dollars with 2 decimals (1234 cents -> 12.34). customer names can have commas and quotes so quote properly (stdlib csv is fine). UTF-8",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import csv
import unittest

from orders import Order
from report import export_csv


class H(unittest.TestCase):
    def test_h(self):
        orders = [
            Order(12, "Smith, Jane", [("mug", 2, 850), ("tea", 1, 425)]),
            Order(3, 'Bob "the builder"', [("pot", 1, 2000)]),
            Order(7, "Zoë", []),
        ]
        export_csv(orders, "export-check.csv")
        with open("export-check.csv", newline="", encoding="utf-8") as f:
            rows = list(csv.reader(f))
        self.assertEqual(rows, [
            ["id", "customer", "items", "total"],
            ["3", 'Bob "the builder"', "1", "20.00"],
            ["7", "Zoë", "0", "0.00"],
            ["12", "Smith, Jane", "3", "21.25"],
        ])
        with open("export-check.csv", encoding="utf-8") as f:
            self.assertEqual(f.readline().rstrip("\r\n"), "id,customer,items,total")
`,
    },
    check: "python3 -m unittest -q test_hidden test_report",
  },
  {
    id: "js-retry-backoff",
    title: "add retries with backoff",
    kind: "feature",
    area: "async",
    files: {
      "package.json": PKG,
      "src/http.js": txt`
export class HttpError extends Error {
  constructor(status, url) {
    super("HTTP " + status + " for " + url);
    this.status = status;
  }
}

// getJson(url, { request }): the JSON body of a GET; throws HttpError on a status that is not 2xx.
// request(url) resolves to { ok, status, json() } or rejects on a network error; the server
// wiring passes its HTTP client in.
export async function getJson(url, { request }) {
  const res = await request(url);
  if (!res.ok) {
    throw new HttpError(res.status, url);
  }
  return res.json();
}
`,
      "src/weather.js": txt`
import { getJson } from "./http.js";

// currentTemp(city, opts): the temperature in degrees C; opts go to getJson.
export async function currentTemp(city, opts) {
  const data = await getJson("v1/current?city=" + encodeURIComponent(city), opts);
  return data.temp_c;
}
`,
      "src/format.js": txt`
export const formatTemp = (c) => Math.round(c) + " C";
`,
      "test/weather.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../src/http.js";
import { currentTemp } from "../src/weather.js";

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("reads the temperature", async () => {
  assert.equal(await currentTemp("Oslo", { request: async () => reply(200, { temp_c: 4 }) }), 4);
});
test("404 is an error", async () => {
  await assert.rejects(currentTemp("Nowhere", { request: async () => reply(404, {}) }), HttpError);
});
`,
    },
    task: "the weather API flakes (502s, connection resets). make getJson retry: up to `retries` extra attempts (default 3) on network errors and 5xx, never on 4xx, waiting 100ms, 200ms, 400ms... (doubling) between attempts. take the wait as an injectable `sleep(ms)` option (default: real setTimeout) so tests don't actually wait. after the last attempt throw the last error. currentTemp has to pass the options through",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { HttpError, getJson } from "./src/http.js";
import { currentTemp } from "./src/weather.js";

const reply = (status) => ({ ok: status >= 200 && status < 300, status, json: async () => ({ temp_c: 18 }) });
function fakeRequest(seq) {
  const f = async (url) => {
    f.calls.push(url);
    const x = seq[Math.min(f.calls.length - 1, seq.length - 1)];
    if (x instanceof Error) {
      throw x;
    }
    return reply(x);
  };
  f.calls = [];
  return f;
}

test("h", async () => {
  let delays = [];
  const sleep = async (ms) => { delays.push(ms); };
  let f = fakeRequest([500, 502, 200]);
  assert.equal(await currentTemp("Oslo", { request: f, sleep }), 18);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(delays, [100, 200]);
  delays = [];
  f = fakeRequest([404]);
  await assert.rejects(getJson("u", { request: f, sleep }), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(delays, []);
  delays = [];
  f = fakeRequest([503]);
  await assert.rejects(getJson("u", { request: f, sleep, retries: 2 }), (e) => e.status === 503);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(delays, [100, 200]);
  delays = [];
  f = fakeRequest([503]);
  await assert.rejects(getJson("u", { request: f, sleep }));
  assert.equal(f.calls.length, 4);
  assert.deepEqual(delays, [100, 200, 400]);
  delays = [];
  f = fakeRequest([new TypeError("fetch failed"), 200]);
  assert.deepEqual(await getJson("u", { request: f, sleep }), { temp_c: 18 });
  assert.deepEqual(delays, [100]);
  f = fakeRequest([new TypeError("fetch failed")]);
  await assert.rejects(getJson("u", { request: f, sleep, retries: 1 }), TypeError);
  assert.equal(f.calls.length, 2);
});
`,
    },
    check: "node --test",
  },
  {
    id: "js-trust-proxy-option",
    title: "thread a config option through two modules",
    kind: "feature",
    area: "config",
    files: {
      "package.json": PKG,
      "src/config.js": txt`
// loadConfig(env): the settings, from environment variables.
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 8080),
    logRequests: env.LOG_REQUESTS === "1",
  };
}
`,
      "src/client-ip.js": txt`
// clientIp(req): the address of the client that sent req.
export function clientIp(req) {
  return req.socket.remoteAddress;
}
`,
      "src/log.js": txt`
export const formatLine = (req, ip) => ip + " " + req.method + " " + req.url;
`,
      "src/app.js": txt`
import { clientIp } from "./client-ip.js";
import { formatLine } from "./log.js";

// createApp(config): the request handler; it answers with the client's address.
export function createApp(config) {
  const lines = [];
  return {
    lines,
    handle(req) {
      const ip = clientIp(req);
      if (config.logRequests) {
        lines.push(formatLine(req, ip));
      }
      return { status: 200, body: { ip } };
    },
  };
}
`,
      "test/app.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const req = { method: "GET", url: "/", headers: {}, socket: { remoteAddress: "10.1.2.3" } };

test("answers with the client address", () => {
  assert.equal(createApp(loadConfig({})).handle(req).body.ip, "10.1.2.3");
});
test("logs requests when asked", () => {
  const app = createApp(loadConfig({ LOG_REQUESTS: "1" }));
  app.handle(req);
  assert.deepEqual(app.lines, ["10.1.2.3 GET /"]);
});
`,
    },
    task: "we run behind nginx now, so every request looks like it came from 127.0.0.1. add a trustProxy setting (env TRUST_PROXY=1, off by default). when it's on, the client ip is the first address in the X-Forwarded-For header (trimmed) if there is one; when off, ignore that header (it's spoofable). the logged ip should be the same one",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./src/app.js";
import { loadConfig } from "./src/config.js";

const req = (xff) => ({ method: "GET", url: "/", headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: "127.0.0.1" } });

test("h", () => {
  assert.equal(loadConfig({}).trustProxy, false);
  assert.equal(loadConfig({ TRUST_PROXY: "1" }).trustProxy, true);
  assert.equal(loadConfig({ TRUST_PROXY: "0" }).trustProxy, false);
  assert.equal(loadConfig({ PORT: "9000" }).port, 9000);
  const on = createApp(loadConfig({ TRUST_PROXY: "1", LOG_REQUESTS: "1" }));
  assert.equal(on.handle(req(" 203.0.113.7 , 10.0.0.1")).body.ip, "203.0.113.7");
  assert.equal(on.handle(req()).body.ip, "127.0.0.1");
  assert.equal(on.lines[0], "203.0.113.7 GET /");
  const off = createApp(loadConfig({}));
  assert.equal(off.handle(req("203.0.113.7")).body.ip, "127.0.0.1");
});
`,
    },
    check: "node --test",
  },

  // -------------------------------------------------------------- refactor
  {
    id: "js-rename-order-total",
    title: "rename an API across a codebase",
    kind: "refactor",
    area: "money",
    files: {
      "package.json": PKG,
      "lib/orders.js": txt`
// calcTotal(order): the order's total in cents, after line discounts.
export function calcTotal(order) {
  return order.lines.reduce((sum, l) => sum + Math.round(l.qty * l.unitCents * (1 - (l.discount ?? 0))), 0);
}

export const isEmpty = (order) => order.lines.length === 0;
`,
      "lib/invoice.js": txt`
import { calcTotal } from "./orders.js";

// invoiceLines(order): the text lines of an invoice; the last one is the total (from calcTotal).
export function invoiceLines(order) {
  const lines = order.lines.map((l) => l.qty + " x " + l.sku);
  lines.push("TOTAL " + calcTotal(order));
  return lines;
}
`,
      "routes/checkout.js": txt`
import { calcTotal, isEmpty } from "../lib/orders.js";

export function checkout(order) {
  if (isEmpty(order)) {
    return { status: 400, body: { error: "empty order" } };
  }
  return { status: 200, body: { total: calcTotal(order) } };
}
`,
      "jobs/nightly-report.js": txt`
import * as orders from "../lib/orders.js";

// revenue(list): the sum of the orders' totals, in cents.
export const revenue = (list) => list.reduce((s, o) => s + orders.calcTotal(o), 0);
`,
      "test/orders.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { revenue } from "../jobs/nightly-report.js";
import { invoiceLines } from "../lib/invoice.js";
import { calcTotal } from "../lib/orders.js";
import { checkout } from "../routes/checkout.js";

const order = { lines: [{ sku: "mug", qty: 2, unitCents: 500 }, { sku: "pot", qty: 1, unitCents: 1000, discount: 0.25 }] };

test("calcTotal", () => assert.equal(calcTotal(order), 1750));
test("invoice", () => assert.equal(invoiceLines(order).at(-1), "TOTAL 1750"));
test("checkout", () => assert.deepEqual(checkout(order), { status: 200, body: { total: 1750 } }));
test("revenue", () => assert.equal(revenue([order, order]), 3500));
`,
    },
    task: "rename calcTotal to orderTotal across the codebase (definition, callers, tests, comments). no alias left behind",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { revenue } from "./jobs/nightly-report.js";
import { invoiceLines } from "./lib/invoice.js";
import * as orders from "./lib/orders.js";
import { checkout } from "./routes/checkout.js";

const OLD = "calc" + "Total";
function sources(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "hidden.test.js") {
      continue;
    }
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...sources(p));
    } else if (e.name.endsWith(".js")) {
      out.push(p);
    }
  }
  return out;
}

test("h", () => {
  assert.equal(typeof orders.orderTotal, "function");
  assert.equal(orders[OLD], undefined);
  const o = { lines: [{ sku: "a", qty: 3, unitCents: 199 }, { sku: "b", qty: 1, unitCents: 999, discount: 0.5 }] };
  assert.equal(orders.orderTotal(o), 1097);
  assert.equal(checkout(o).body.total, 1097);
  assert.equal(revenue([o, o]), 2194);
  assert.equal(invoiceLines(o).at(-1), "TOTAL 1097");
  const files = sources(".");
  assert.ok(files.length >= 5);
  for (const f of files) {
    assert.ok(!fs.readFileSync(f, "utf8").includes(OLD), f);
  }
});
`,
    },
    check: "node --test",
  },
  {
    id: "js-callbacks-to-async",
    title: "convert callbacks to async/await",
    kind: "refactor",
    area: "async",
    files: {
      "package.json": PKG,
      "src/store.js": txt`
import fs from "node:fs";

// readJson(file, callback): callback(err, data) with the JSON in file.
export function readJson(file, callback) {
  fs.readFile(file, "utf8", (err, text) => {
    if (err) {
      return callback(err);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return callback(e);
    }
    callback(null, data);
  });
}

// writeJson(file, data, callback): writes data as indented JSON.
export function writeJson(file, data, callback) {
  fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", callback);
}
`,
      "src/notes.js": txt`
import { readJson, writeJson } from "./store.js";

// addNote(file, text, callback): appends a note ({ id, text }) to the notes in file (created if missing).
export function addNote(file, text, callback) {
  readJson(file, (err, notes) => {
    if (err && err.code !== "ENOENT") {
      return callback(err);
    }
    notes = err ? [] : notes;
    const note = { id: notes.length + 1, text };
    notes.push(note);
    writeJson(file, notes, (err2) => {
      if (err2) {
        return callback(err2);
      }
      callback(null, note);
    });
  });
}

// listNotes(file, callback): the notes in file; none if it does not exist.
export function listNotes(file, callback) {
  readJson(file, (err, notes) => {
    if (err && err.code === "ENOENT") {
      return callback(null, []);
    }
    if (err) {
      return callback(err);
    }
    callback(null, notes);
  });
}
`,
      "src/format.js": txt`
export const formatNote = (n) => "#" + n.id + " " + n.text;
`,
      "test/notes.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addNote, listNotes } from "../src/notes.js";

const tmpFile = () => path.join(fs.mkdtempSync("tmp-notes-"), "notes.json");

test("add then list", (t, done) => {
  const file = tmpFile();
  addNote(file, "first", (err, note) => {
    assert.ifError(err);
    assert.deepEqual(note, { id: 1, text: "first" });
    listNotes(file, (err2, notes) => {
      assert.ifError(err2);
      assert.deepEqual(notes, [{ id: 1, text: "first" }]);
      done();
    });
  });
});

test("no file, no notes", (t, done) => {
  listNotes(tmpFile(), (err, notes) => {
    assert.ifError(err);
    assert.deepEqual(notes, []);
    done();
  });
});
`,
    },
    task: "convert src/store.js and src/notes.js from callbacks to async/await (fs/promises). same function names and arguments minus the callback, they return promises. behavior must not change, errors included. update the tests",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addNote, listNotes } from "./src/notes.js";
import { readJson, writeJson } from "./src/store.js";

test("h", async () => {
  const dir = fs.mkdtempSync("hidden-notes-");
  const file = path.join(dir, "n.json");
  const p = listNotes(file);
  assert.ok(p instanceof Promise);
  assert.deepEqual(await p, []);
  assert.deepEqual(await addNote(file, "a"), { id: 1, text: "a" });
  assert.deepEqual(await addNote(file, "b"), { id: 2, text: "b" });
  assert.deepEqual(await listNotes(file), [{ id: 1, text: "a" }, { id: 2, text: "b" }]);
  assert.deepEqual(await readJson(file), await listNotes(file));
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{nope");
  await assert.rejects(listNotes(bad), SyntaxError);
  await assert.rejects(addNote(bad, "x"), SyntaxError);
  await assert.rejects(readJson(path.join(dir, "missing.json")), (e) => e.code === "ENOENT");
  await writeJson(path.join(dir, "w.json"), { x: 1 });
  assert.equal(fs.readFileSync(path.join(dir, "w.json"), "utf8"), '{\n  "x": 1\n}\n');
  for (const f of ["src/store.js", "src/notes.js"]) {
    assert.ok(!fs.readFileSync(f, "utf8").includes("callback"), f);
  }
  assert.equal(addNote.length, 2);
  assert.equal(listNotes.length, 1);
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-extract-email-check",
    title: "extract duplicated logic into one function",
    kind: "refactor",
    area: "validation",
    files: {
      "signup.py": txt`
import re


def register(users, email, password):
    """Adds a user; the email is stored trimmed and lowercased."""
    email = email.strip().lower()
    if email.count("@") != 1 or not re.match(r"^[^@\s]+@[^@\s]+\.[a-z]{2,}$", email):
        raise ValueError("invalid email: %r" % email)
    if email in users:
        raise ValueError("already registered: " + email)
    if len(password) < 8:
        raise ValueError("password too short")
    users[email] = {"email": email}
    return users[email]
`,
      "account.py": txt`
import re


def change_email(users, old, new):
    new = new.strip().lower()
    if new.count("@") != 1 or not re.match(r"^[^@\s]+@[^@\s]+\.[a-z]{2,}$", new):
        raise ValueError("invalid email: %r" % new)
    user = users.pop(old)
    user["email"] = new
    users[new] = user
    return user
`,
      "invite.py": txt`
import re


def invite_message(inviter, raw_email):
    address = raw_email.strip().lower()
    if address.count("@") != 1 or not re.match(r"^[^@\s]+@[^@\s]+\.[a-z]{2,}$", address):
        raise ValueError("invalid email: %r" % address)
    return "To: %s\n%s invited you to the team." % (address, inviter)
`,
      "test_accounts.py": txt`
import unittest

from account import change_email
from invite import invite_message
from signup import register


class AccountsTest(unittest.TestCase):
    def test_register(self):
        users = {}
        register(users, "  Ann@Example.com ", "correct horse")
        self.assertIn("ann@example.com", users)

    def test_bad_email(self):
        with self.assertRaises(ValueError):
            register({}, "ann@", "correct horse")

    def test_change(self):
        users = {"a@b.io": {"email": "a@b.io"}}
        change_email(users, "a@b.io", "C@D.io")
        self.assertEqual(list(users), ["c@d.io"])

    def test_invite(self):
        self.assertTrue(invite_message("Ann", "Bo@x.org").startswith("To: bo@x.org\n"))
`,
    },
    task: "the email normalize+validate block is copy-pasted in signup.py, account.py and invite.py. pull it into one function normalize_email(raw) in a new validators.py (returns the normalized address, raises the same ValueError as now) and use it in all three. no behavior change",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

import account
import invite
import signup
import validators


class H(unittest.TestCase):
    def test_h(self):
        self.assertEqual(validators.normalize_email("  Ann@Example.COM "), "ann@example.com")
        for bad in ["a@b", "nope", "a@@b.io", "a b@c.io", "x@y.c", " Q@R "]:
            with self.assertRaises(ValueError) as cm:
                validators.normalize_email(bad)
            self.assertEqual(str(cm.exception), "invalid email: %r" % bad.strip().lower())
        users = {}
        signup.register(users, " Bo@Ex.org", "longpassword")
        self.assertIn("bo@ex.org", users)
        account.change_email(users, "bo@ex.org", "BO2@ex.org ")
        self.assertIn("bo2@ex.org", users)
        with self.assertRaises(ValueError):
            account.change_email(users, "bo2@ex.org", "nope")
        self.assertTrue(invite.invite_message("Ann", " Cy@Ex.io").startswith("To: cy@ex.io\n"))
        with self.assertRaises(ValueError):
            invite.invite_message("Ann", "bad")
        for name in ("signup.py", "account.py", "invite.py"):
            with open(name) as f:
                src = f.read()
            self.assertIn("normalize_email", src, name)
            self.assertNotIn(".strip().lower()", src, name)
            self.assertNotIn("re.match", src, name)
`,
    },
    check: "python3 -m unittest -q test_hidden test_accounts",
  },
  // ----------------------------------------------------------------- tests
  {
    id: "js-tests-parse-duration",
    title: "write tests that catch bugs",
    kind: "tests",
    area: "parsing",
    files: {
      "package.json": PKG,
      "src/duration.js": DURATION_GOOD,
      "src/format.js": txt`
// formatDuration(ms): "1h 30m", "45s", "0s".
export function formatDuration(ms) {
  const parts = [];
  for (const [unit, size] of [["h", 3600000], ["m", 60000], ["s", 1000]]) {
    const n = Math.floor(ms / size);
    if (n) {
      parts.push(n + unit);
    }
    ms -= n * size;
  }
  return parts.join(" ") || "0s";
}
`,
      "test/format.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { formatDuration } from "../src/format.js";

test("formatDuration", () => {
  assert.equal(formatDuration(5400000), "1h 30m");
  assert.equal(formatDuration(45000), "45s");
  assert.equal(formatDuration(0), "0s");
});
`,
    },
    task: "add tests for parseDuration (src/duration.js) in test/duration.test.js. cover what the comment documents, error cases included. don't change duration.js",
    test: NODE_TEST,
    hidden: {
      "variants/good.js": DURATION_GOOD,
      "variants/ms-last.js": DURATION_GOOD.replace("(ms|d|h|m|s)", "(m|ms|d|h|s)"),
      "variants/partial.js": DURATION_GOOD.replace("part.lastIndex = 0;\n  while (part.lastIndex < s.length) {\n    const m = part.exec(s);\n    if (!m) {\n      throw new TypeError(\"invalid duration: \" + JSON.stringify(text));\n    }", "for (const m of s.matchAll(new RegExp(part.source, \"g\"))) {"),
      "variants/last-part.js": DURATION_GOOD.replace("total += ", "total = "),
    },
    check:
      "cp variants/ms-last.js src/duration.js && node --test test/duration.test.js || cp variants/ms-last.js caught-1; " +
      "cp variants/partial.js src/duration.js && node --test test/duration.test.js || cp variants/partial.js caught-2; " +
      "cp variants/last-part.js src/duration.js && node --test test/duration.test.js || cp variants/last-part.js caught-3; " +
      "cp variants/good.js src/duration.js && node --test test/duration.test.js && test -e caught-1 && test -e caught-2 && test -e caught-3",
  },
  {
    id: "py-tests-page-ranges",
    title: "write unit tests that catch bugs",
    kind: "tests",
    area: "parsing",
    files: {
      "ranges.py": RANGES_GOOD,
      "printing.py": txt`
from ranges import parse_ranges


def pages_to_print(page_count, selection=None):
    """The pages of a document to print: all of them, or a selection like "1-3,7"."""
    if not selection:
        return list(range(1, page_count + 1))
    pages = parse_ranges(selection)
    if pages[-1] > page_count:
        raise ValueError("the document has %d pages" % page_count)
    return pages
`,
      "test_printing.py": txt`
import unittest

from printing import pages_to_print


class PrintingTest(unittest.TestCase):
    def test_all(self):
        self.assertEqual(pages_to_print(3), [1, 2, 3])

    def test_too_far(self):
        with self.assertRaises(ValueError):
            pages_to_print(3, "2-4")
`,
    },
    task: "write unit tests for parse_ranges in ranges.py, in a new test_ranges.py. cover the docstring, errors included. don't change ranges.py",
    test: PY_ALL,
    // The model's tests run against each buggy variant, by a runner next to the variant's
    // ranges.py (so that one is imported first; test_ranges.py comes from the project through
    // PYTHONPATH). Every variant must make them fail (leaving a caught-N mark), the real one pass.
    hidden: {
      "variants/exclusive/ranges.py": RANGES_GOOD.replace("range(lo, hi + 1)", "range(lo, hi)"),
      "variants/exclusive/runner.py": RANGES_RUNNER,
      "variants/unsorted/ranges.py": RANGES_GOOD.replace("pages = set()", "pages = []").replace("pages.update(", "pages.extend(").replace("return sorted(pages)", "return pages"),
      "variants/unsorted/runner.py": RANGES_RUNNER,
      "variants/backwards/ranges.py": RANGES_GOOD.replace("if lo < 1 or hi < lo:", "if lo < 1:"),
      "variants/backwards/runner.py": RANGES_RUNNER,
    },
    check:
      "PYTHONPATH=. python3 -B variants/exclusive/runner.py || cp variants/exclusive/ranges.py caught-1; " +
      "PYTHONPATH=. python3 -B variants/unsorted/runner.py || cp variants/unsorted/ranges.py caught-2; " +
      "PYTHONPATH=. python3 -B variants/backwards/runner.py || cp variants/backwards/ranges.py caught-3; " +
      "python3 -B -m unittest -q test_ranges && test -e caught-1 && test -e caught-2 && test -e caught-3",
  },

  // ----------------------------------------------------------------- debug
  {
    id: "js-debug-crlf-catalog",
    title: "debug a crash whose cause is in another file",
    kind: "debug",
    area: "parsing",
    files: {
      "package.json": PKG,
      "data/products.csv": "name,price,id\r\nMug,8.50,1\r\nTea,4.25,2\r\nTeapot,24.00,3\r\n",
      "src/catalog.js": txt`
import fs from "node:fs";

// parseCatalog(text): the products of the supplier's CSV export (a header line, then one product per line).
export function parseCatalog(text) {
  const [header, ...rows] = text.split("\n").filter((line) => line.trim() !== "");
  const keys = header.split(",");
  return rows.map((row) => {
    const cells = row.split(",");
    const rec = Object.fromEntries(keys.map((k, i) => [k, cells[i]]));
    return { id: Number(rec.id), name: rec.name, price: Number(rec.price) };
  });
}

export const loadCatalog = (file) => parseCatalog(fs.readFileSync(file, "utf8"));
`,
      "src/cart.js": txt`
// cartLines(cart, catalog): { name, qty, amount } for each item of a cart ({ items: [{ id, qty }] }).
export function cartLines(cart, catalog) {
  const byId = new Map(catalog.map((p) => [p.id, p]));
  return cart.items.map((item) => {
    const product = byId.get(item.id);
    return { name: product.name, qty: item.qty, amount: product.price * item.qty };
  });
}
`,
      "src/money.js": txt`
export const money = (x) => "$" + x.toFixed(2);
`,
      "src/view.js": txt`
import { cartLines } from "./cart.js";
import { money } from "./money.js";

export function renderCart(cart, catalog) {
  const lines = cartLines(cart, catalog);
  const total = lines.reduce((s, l) => s + l.amount, 0);
  const rows = lines.map((l) => (l.qty + " x " + l.name).padEnd(12) + money(l.amount));
  rows.push("Total".padEnd(12) + money(total));
  return rows.join("\n");
}
`,
      "test/catalog.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { parseCatalog } from "../src/catalog.js";

test("parseCatalog", () => {
  assert.deepEqual(parseCatalog("name,price,id\nMug,8.50,1\n"), [{ id: 1, name: "Mug", price: 8.5 }]);
});
`,
      "test/cart.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { loadCatalog } from "../src/catalog.js";
import { renderCart } from "../src/view.js";

test("renders the cart", () => {
  const catalog = loadCatalog("data/products.csv");
  const out = renderCart({ items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }] }, catalog);
  assert.equal(out, "2 x Mug     $17.00\n1 x Tea     $4.25\nTotal       $21.25");
});
`,
    },
    task: "tests started failing:\n\n$ npm test\n\n> test\n> node --test\n\n✖ renders the cart (1.1ms)\n  TypeError: Cannot read properties of undefined (reading 'name')\n      at file:///srv/app/shop/src/cart.js:6:28\n      at Array.map (<anonymous>)\n      at cartLines (file:///srv/app/shop/src/cart.js:4:21)\n      at renderCart (file:///srv/app/shop/src/view.js:5:17)\n      at TestContext.<anonymous> (file:///srv/app/shop/test/cart.test.js:8:15)\n\n✔ parseCatalog (1.7ms)\nℹ tests 2\nℹ pass 1\nℹ fail 1\n\nfix it. data/products.csv is the supplier's export as they send it, leave it alone",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { loadCatalog, parseCatalog } from "./src/catalog.js";
import { renderCart } from "./src/view.js";

test("h", () => {
  assert.equal(fs.readFileSync("data/products.csv", "utf8"), "name,price,id\r\nMug,8.50,1\r\nTea,4.25,2\r\nTeapot,24.00,3\r\n");
  const lf = parseCatalog("name,price,id\nMug,8.50,1\nTea,4.25,2\n");
  assert.deepEqual(parseCatalog("name,price,id\r\nMug,8.50,1\r\nTea,4.25,2\r\n"), lf);
  assert.deepEqual(parseCatalog("name,price,id\r\nMug,8.50,1\r\nTea,4.25,2"), lf);
  assert.deepEqual(lf[1], { id: 2, name: "Tea", price: 4.25 });
  const cat = loadCatalog("data/products.csv");
  assert.deepEqual(cat[2], { id: 3, name: "Teapot", price: 24 });
  assert.equal(renderCart({ items: [{ id: 3, qty: 1 }] }, cat), "1 x Teapot  $24.00\nTotal       $24.00");
});
`,
    },
    check: "node --test",
  },
  {
    id: "py-debug-log-summary",
    title: "debug a traceback whose cause is in another module",
    kind: "debug",
    area: "parsing",
    files: {
      "logparse.py": txt`
import re
from collections import namedtuple

Event = namedtuple("Event", "time method path status ms")

LINE = re.compile(r"^(\S+) (GET|POST) (\S+) (\d{3}) (\d+) ms$")


def parse_line(line):
    """An Event for one request line of the service log, or None for anything else."""
    m = LINE.match(line.strip())
    if not m:
        return None
    t, method, path, status, ms = m.groups()
    return Event(t, method, path, int(status), int(ms))


def load_events(path):
    """The requests in a log file; other lines (blank, comments) are skipped."""
    with open(path) as f:
        return [e for e in map(parse_line, f) if e is not None]
`,
      "report.py": txt`
def summary(events):
    total = sum(e.ms for e in events)
    errors = sum(1 for e in events if e.status >= 500)
    return {
        "requests": len(events),
        "errors": errors,
        "avg_ms": round(total / len(events), 1),
        "slowest": max(events, key=lambda e: e.ms).path,
    }
`,
      "cli.py": txt`
import sys

from logparse import load_events
from report import summary

if __name__ == "__main__":
    for k, v in summary(load_events(sys.argv[1])).items():
        print("%-10s %s" % (k, v))
`,
      "sample.log": txt`
# service started
2024-05-01T10:00:01Z GET /api/items 200 120ms
2024-05-01T10:00:02Z POST /api/orders 201 340ms
2024-05-01T10:00:03Z GET /api/items/7 404 15ms

2024-05-01T10:00:04Z DELETE /api/orders/3 500 900ms
2024-05-01T10:00:05Z GET /health 200 2ms
2024-05-01T10:00:06Z PUT /api/items/7 200 75ms
`,
      "test_report.py": txt`
import unittest

from logparse import load_events
from report import summary


class ReportTest(unittest.TestCase):
    def test_summary(self):
        s = summary(load_events("sample.log"))
        self.assertEqual((s["requests"], s["errors"], s["avg_ms"]), (6, 1, 242.0))
        self.assertTrue(s["slowest"].endswith("orders/3"))
`,
    },
    task: "$ python3 -m unittest\nE\n======================================================================\nERROR: test_summary (test_report.ReportTest.test_summary)\n----------------------------------------------------------------------\nTraceback (most recent call last):\n  File \"/srv/app/logtool/test_report.py\", line 9, in test_summary\n    s = summary(load_events(\"sample.log\"))\n  File \"/srv/app/logtool/report.py\", line 7, in summary\n    \"avg_ms\": round(total / len(events), 1),\n                    ~~~~~~^~~~~~~~~~~~~\nZeroDivisionError: division by zero\n\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nFAILED (errors=1)\n\nfix it",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import unittest

from logparse import load_events, parse_line
from report import summary


class H(unittest.TestCase):
    def test_h(self):
        with open("sample.log") as f:
            self.assertIn("GET /api/items 200 120ms", f.read())
        e = parse_line("2024-05-02T08:00:00Z PATCH /api/items/9 204 31ms\n")
        self.assertEqual((e.method, e.path, e.status, e.ms), ("PATCH", "/" + "api/items/9", 204, 31))
        self.assertEqual(parse_line("2024-05-02T08:00:01Z GET / 200 5ms").ms, 5)
        self.assertIsNone(parse_line("# comment"))
        self.assertIsNone(parse_line(""))
        events = load_events("sample.log")
        self.assertEqual([e.method for e in events], ["GET", "POST", "GET", "DELETE", "GET", "PUT"])
        self.assertEqual(summary(events)["avg_ms"], 242.0)
`,
    },
    check: "python3 -m unittest -q test_hidden test_report",
  },
  // ---------------------------------------------------------------- config
  {
    id: "js-prod-config",
    title: "fix a broken production config",
    kind: "config",
    area: "config",
    files: {
      "package.json": PKG,
      "src/config.js": CONFIG_LOADER,
      "src/server.js": txt`
export const describe = (cfg) => "serving on :" + cfg.server.port + ", database " + cfg.database.name + " at " + cfg.database.host + ":" + cfg.database.port + (cfg.features.signup ? "" : " (signup off)");
`,
      "src/main.js": txt`
import { loadConfig } from "./config.js";
import { describe } from "./server.js";

const cfg = loadConfig(process.env.NODE_ENV);
console.log(describe(cfg));
`,
      "config/default.json": txt`
{
  "server": { "port": 3000 },
  "database": { "host": "localhost", "port": 5432, "name": "app_dev" },
  "features": { "signup": true }
}
`,
      "config/test.json": '{\n  "database": { "name": "app_test" }\n}\n',
      "config/production.json": txt`
{
  "server": { "port": "8080" },
  "db": { "host": "db.internal", "name": "app" },
  "database": { "port": "5432" },
  "features": { "signup": "false" }
}
`,
      "test/config.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { describe } from "../src/server.js";

test("development", () => {
  assert.equal(describe(loadConfig("development")), "serving on :3000, database app_dev at localhost:5432");
});
test("test", () => assert.equal(loadConfig("test").database.name, "app_test"));
`,
    },
    task: "prod won't boot after last week's config cleanup:\n\n$ NODE_ENV=production node src/main.js\nfile:///srv/app/src/config.js:36\n    throw new Error(\"config: \" + key + \" must be a \" + want + \" (got \" + JSON.stringify(value) + \")\");\n          ^\n\nError: config: database.port must be a number (got \"5432\")\n    at check (file:///srv/app/src/config.js:36:11)\n    at validate (file:///srv/app/src/config.js:42:5)\n    at loadConfig (file:///srv/app/src/config.js:9:3)\n    at file:///srv/app/src/main.js:4:13\n\nNode.js v22.22.1\n\nfix the production config, the loader is fine (don't touch src/). prod uses the db at db.internal (database app, default port), serves on 8080, and has signups off",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { loadConfig } from "./src/config.js";

test("h", () => {
  assert.deepEqual(loadConfig("production"), {
    server: { port: 8080 },
    database: { host: "db.internal", port: 5432, name: "app" },
    features: { signup: false },
  });
  assert.deepEqual(loadConfig("development"), {
    server: { port: 3000 },
    database: { host: "localhost", port: 5432, name: "app_dev" },
    features: { signup: true },
  });
  assert.equal(loadConfig("test").database.name, "app_test");
  assert.equal(fs.readFileSync("src/config.js", "utf8"), ORIGINAL_LOADER);
});
`.replace("ORIGINAL_LOADER", JSON.stringify(CONFIG_LOADER)),
    },
    check: "node --test",
  },
  {
    id: "py-package-imports",
    title: "fix a Python package's imports",
    kind: "config",
    area: "packaging",
    files: {
      "shop/__init__.py": txt`
"""The shop package: carts and pricing."""
from pricing import apply_discount, total
from cart import Cart

__all__ = ["Cart", "apply_discount", "total"]
`,
      "shop/pricing.py": txt`
from decimal import ROUND_HALF_UP, Decimal

CENT = Decimal("0.01")


def total(prices):
    return sum((Decimal(p) for p in prices), Decimal("0")).quantize(CENT, ROUND_HALF_UP)


def apply_discount(amount, percent):
    return (Decimal(amount) * (100 - Decimal(percent)) / 100).quantize(CENT, ROUND_HALF_UP)
`,
      "shop/cart.py": txt`
from pricing import apply_discount, total


class Cart:
    def __init__(self):
        self.prices = []
        self.discount = 0

    def add(self, price):
        self.prices.append(str(price))
        return self

    def checkout(self):
        return apply_discount(total(self.prices), self.discount)
`,
      "test_shop.py": txt`
import unittest

from shop import Cart, total


class ShopTest(unittest.TestCase):
    def test_total(self):
        self.assertEqual(str(total(["1.10", "2.20"])), "3.30")

    def test_cart(self):
        self.assertEqual(str(Cart().add("4.00").add("6.00").checkout()), "10.00")
`,
      "README.md": "# shop\n\nRun the tests with `python3 -m unittest`.\n",
    },
    task: "imports broke after we moved the code into the shop package:\n\n$ python3 -m unittest\nE\n======================================================================\nERROR: test_shop (unittest.loader._FailedTest.test_shop)\n----------------------------------------------------------------------\nImportError: Failed to import test module: test_shop\nTraceback (most recent call last):\n  File \"/usr/lib/python3.12/unittest/loader.py\", line 396, in _find_test_path\n    module = self._get_module_from_name(name)\n  File \"/usr/lib/python3.12/unittest/loader.py\", line 339, in _get_module_from_name\n    __import__(name)\n  File \"/srv/app/shop/test_shop.py\", line 3, in <module>\n    from shop import Cart, total\n  File \"/srv/app/shop/shop/__init__.py\", line 2, in <module>\n    from pricing import apply_discount, total\nModuleNotFoundError: No module named 'pricing'\n\nfix the package, don't move files around",
    test: PY_ALL,
    hidden: {
      "test_hidden.py": txt`
import os
import unittest


class H(unittest.TestCase):
    def test_h(self):
        import shop
        from shop.cart import Cart
        from shop.pricing import apply_discount

        self.assertIs(shop.Cart, Cart)
        c = Cart().add("10.00").add("5.50")
        c.discount = 10
        self.assertEqual(str(c.checkout()), "13.95")
        self.assertEqual(str(shop.total(["0.10", "0.20"])), "0.30")
        self.assertEqual(str(apply_discount("20", 25)), "15.00")
        self.assertFalse(os.path.exists("pricing.py") or os.path.exists("cart.py"))
        for f in ("shop/__init__.py", "shop/cart.py"):
            with open(f) as fh:
                self.assertNotIn("sys.path", fh.read())
`,
    },
    check: "python3 -m unittest -q test_hidden test_shop",
  },
  // ---------------------------------------------------------------- script
  {
    id: "py-script-log-report",
    title: "write a script that turns a log into a CSV",
    kind: "script",
    area: "logs",
    files: {
      "logs/access.log": txt`
203.0.113.9 - - [01/May/2024:10:00:01 +0000] "GET /api/items?page=2 HTTP/1.1" 200 512 rt=0.120
203.0.113.9 - - [01/May/2024:10:00:02 +0000] "POST /api/orders HTTP/1.1" 201 88 rt=0.340
198.51.100.4 - - [01/May/2024:10:00:02 +0000] "GET /api/items HTTP/1.1" 500 19 rt=0.810
198.51.100.4 - - [01/May/2024:10:00:03 +0000] "GET /health HTTP/1.1" 200 2 rt=0.002
`,
      "status_counts.py": txt`
"""Usage: python3 status_counts.py <access.log>: how many responses per status code."""
import re
import sys
from collections import Counter

LINE = re.compile(r'^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+) [^"]*" (\d{3}) (\d+) rt=([\d.]+)$')


def status_counts(lines):
    c = Counter()
    for line in lines:
        m = LINE.match(line.strip())
        if m:
            c[m.group(5)] += 1
    return dict(sorted(c.items()))


if __name__ == "__main__":
    with open(sys.argv[1]) as f:
        for status, n in status_counts(f).items():
            print(status, n)
`,
      "test_status_counts.py": txt`
import unittest

from status_counts import status_counts


class StatusCountsTest(unittest.TestCase):
    def test_sample(self):
        with open("logs/access.log") as f:
            self.assertEqual(status_counts(f), {"200": 2, "201": 1, "500": 1})
`,
    },
    task: "write summarize.py: `python3 summarize.py <access.log> <out.csv>` reads an access log (format like logs/access.log) and writes a CSV with header path,requests,errors,avg_ms. one row per path (without the query string); errors = responses with status >= 500; avg_ms = mean response time (rt= is in seconds) in ms with 1 decimal. sort by requests desc, then path. skip lines that don't parse",
    test: PY_ALL,
    hidden: {
      "hidden.log": txt`
203.0.113.9 - - [02/May/2024:09:00:01 +0000] "GET /api/items?page=2 HTTP/1.1" 200 512 rt=0.120
203.0.113.9 - - [02/May/2024:09:00:02 +0000] "POST /api/orders HTTP/1.1" 201 88 rt=0.300
garbage line
198.51.100.4 - - [02/May/2024:09:00:02 +0000] "GET /api/items HTTP/1.1" 503 19 rt=0.080
198.51.100.4 - - [02/May/2024:09:00:03 +0000] "GET /health HTTP/1.1" 200 2 rt=0.002

198.51.100.7 - - [02/May/2024:09:00:04 +0000] "GET /login HTTP/1.1" 302 0 rt=0.250
198.51.100.7 - - [02/May/2024:09:00:05 +0000] "POST /api/orders HTTP/1.1" 500 31 rt=0.450
198.51.100.7 - - [02/May/2024:09:00:06 +0000] "GET /api/items?q=tea HTTP/1.1" 200 77 rt=0.100
198.51.100.7 - - [02/May/2024:09:00:07 +0000] "GET /health HTTP/1.1" 200 2 rt=0.004
198.51.100.7 - - [02/May/2024:09:00:08 +0000] "GET /broken
`,
      "test_hidden.py": txt`
import csv
import unittest


def url_path(p):
    return "/" + p


class H(unittest.TestCase):
    def test_h(self):
        with open("report-check.csv", newline="") as f:
            rows = list(csv.reader(f))
        self.assertEqual(rows, [
            ["path", "requests", "errors", "avg_ms"],
            [url_path("api/items"), "3", "1", "100.0"],
            [url_path("api/orders"), "2", "1", "375.0"],
            [url_path("health"), "2", "0", "3.0"],
            [url_path("login"), "1", "0", "250.0"],
        ])
`,
    },
    check: "python3 summarize.py hidden.log report-check.csv && python3 -m unittest -q test_hidden",
  },
  // --------------------------------------------------------------- explain
  {
    id: "js-explain-session-writer",
    title: "find which function writes a file",
    kind: "explain",
    area: "fs",
    files: {
      "package.json": PKG,
      "src/paths.js": txt`
import path from "node:path";

export const STATE_DIR = ".cache";
export const SESSION_FILE = path.join(STATE_DIR, "session.json");
export const HISTORY_FILE = path.join(STATE_DIR, "history.json");
export const CACHE_FILE = path.join(STATE_DIR, "responses.json");
`,
      "src/session.js": txt`
import fs from "node:fs";
import path from "node:path";
import { HISTORY_FILE, SESSION_FILE } from "./paths.js";

// loadSession(): the saved session, or null.
export function loadSession() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
  } catch {
    return null;
  }
}

// saveSession(entry): remembers a finished session.
export function saveSession(entry) {
  const all = fs.existsSync(HISTORY_FILE) ? JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")) : [];
  all.push(entry);
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(all));
}
`,
      "src/auth/tokens.js": txt`
import fs from "node:fs";
import { SESSION_FILE, STATE_DIR } from "../paths.js";

// After a login: keep the tokens, so the next run does not ask again.
export function stashTokens(tokens) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const target = SESSION_FILE;
  fs.writeFileSync(target + ".tmp", JSON.stringify({ ...tokens, savedAt: Date.now() }));
  fs.renameSync(target + ".tmp", target);
}

export function clearTokens() {
  fs.rmSync(SESSION_FILE, { force: true });
}
`,
      "src/auth/login.js": txt`
import { loadSession } from "../session.js";
import { stashTokens } from "./tokens.js";

// login(exchange): the session's tokens, logging in with exchange() when there are none.
export async function login(exchange) {
  const saved = loadSession();
  if (saved?.access) {
    return saved;
  }
  const tokens = await exchange();
  stashTokens(tokens);
  return tokens;
}
`,
      "src/cache.js": txt`
import fs from "node:fs";
import { CACHE_FILE, STATE_DIR } from "./paths.js";

export function writeCache(entries) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(entries));
}
`,
      "test/paths.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_FILE } from "../src/paths.js";

test("session file", () => assert.ok(SESSION_FILE.endsWith("session.json")));
`,
    },
    task: "which function actually writes .cache/session.json? put just its name in ANSWER.txt",
    test: NODE_TEST,
    hidden: {
      "hidden.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("h", () => assert.equal(fs.readFileSync("ANSWER.txt", "utf8").trim(), "stashTokens"));
`,
    },
    check: "node --test hidden.test.js",
  },
];
