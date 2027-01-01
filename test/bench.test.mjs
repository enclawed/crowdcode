// The benchmark (bench.mjs, bench-tasks.mjs): every task is solvable (its
// reference solution passes the hidden checks) and not already solved (the
// untouched project fails them), run through the real agent loop and Enclawed
// with a stand-in model that writes the reference solution, or does nothing.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { benchHistory, runBench } from "../src/bench.mjs";
import { TASKS, TASKS_V2 } from "../src/bench-tasks.mjs";
import { mockServer, tmpRoot, toolCall, needsContainment } from "./helpers.mjs";

const SOLUTIONS = {
  "js-range-off-by-one": { "range.js": "export function range(n) {\n  const out = [];\n  for (let i = 0; i < n; i++) {\n    out.push(i);\n  }\n  return out;\n}\n" },
  "js-median": { "stats.js": 'export function median(xs) {\n  if (!xs.length) throw new RangeError("empty");\n  const s = [...xs].sort((a, b) => a - b);\n  const m = s.length >> 1;\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n' },
  "js-csv-quotes": {
    "csv.js": 'export function parseLine(line) {\n  const out = [];\n  let cur = "";\n  let q = false;\n  for (let i = 0; i < line.length; i++) {\n    const c = line[i];\n    if (q) {\n      if (c === \'"\' && line[i + 1] === \'"\') { cur += \'"\'; i++; }\n      else if (c === \'"\') q = false;\n      else cur += c;\n    } else if (c === \'"\') q = true;\n    else if (c === ",") { out.push(cur); cur = ""; }\n    else cur += c;\n  }\n  out.push(cur);\n  return out;\n}\n',
  },
  "js-slugify": {
    "slug.js": 'export function slugify(title) {\n  let s = "";\n  for (const ch of title.normalize("NFD").toLowerCase()) {\n    const c = ch.charCodeAt(0);\n    if (c >= 0x300 && c <= 0x36f) continue;\n    s += (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") ? ch : "-";\n  }\n  return s.split("-").filter(Boolean).join("-");\n}\n',
  },
  "js-rename-across-files": {
    "users.js": "export function fetchUser(id) {\n  return { id, name: `user${id}` };\n}\n",
    "profile.js": 'import { fetchUser } from "./users.js";\nexport const profile = (id) => `Profile of ${fetchUser(id).name}`;\n',
    "admin.js": 'import { fetchUser } from "./users.js";\nexport const isAdmin = (id) => fetchUser(id).id === 0;\n',
  },
  "js-missing-await": { "total.js": "const price = async (item) => { await new Promise((r) => setTimeout(r, 1)); return item.qty * item.unit; };\nexport async function total(items) {\n  let sum = 0;\n  for (const it of items) {\n    sum += await price(it);\n  }\n  return sum;\n}\n" },
  "js-lru-cache": { "lru.js": "export class LRU {\n  constructor(capacity) { this.capacity = capacity; this.m = new Map(); }\n  get(k) { if (!this.m.has(k)) return undefined; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }\n  put(k, v) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.capacity) this.m.delete(this.m.keys().next().value); }\n}\n" },
  "py-palindrome": { "text.py": "def is_palindrome(s):\n    t = [c.lower() for c in s if c.isalnum()]\n    return t == t[::-1]\n" },
  "py-word-freq": { "freq.py": "import re\nfrom collections import Counter\n\ndef top_words(text, k):\n    c = Counter(re.findall(r\"[a-z']+\", text.lower()))\n    return sorted(c.items(), key=lambda kv: (-kv[1], kv[0]))[:k]\n" },
  "py-binary-search": { "search.py": "def find(xs, target):\n    lo, hi = 0, len(xs) - 1\n    while lo <= hi:\n        mid = (lo + hi) // 2\n        if xs[mid] == target:\n            return mid\n        if xs[mid] < target:\n            lo = mid + 1\n        else:\n            hi = mid - 1\n    return -1\n" },
  "js-count-lines": {
    "count.js": 'import fs from "node:fs";\nimport path from "node:path";\nexport function countLines(dir) {\n  let n = 0;\n  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {\n    const p = path.join(dir, e.name);\n    if (e.isDirectory()) n += countLines(p);\n    else if (e.name.endsWith(".txt")) {\n      const t = fs.readFileSync(p, "utf8");\n      if (t) n += t.split("\\n").length - (t.endsWith("\\n") ? 1 : 0);\n    }\n  }\n  return n;\n}\n',
  },
  "js-keep-tests": { "money.js": 'export function format(cents) {\n  const d = Math.floor(cents / 100).toLocaleString("en-US");\n  return `$${d}.${String(cents % 100).padStart(2, "0")}`;\n}\n' },
};

// Version 2 reference solutions; file texts read raw, as in bench-tasks.mjs.
const txt = (s, ...v) => String.raw(s, ...v).replace(/^\n/, "");

const SOLUTIONS_V2 = {
  "js-paginate-off-by-one": {
    "src/paginate.js": txt`
export function paginate(items, { page = 1, perPage = 10 } = {}) {
  const totalPages = Math.ceil(items.length / perPage);
  const start = (page - 1) * perPage;
  return { items: items.slice(start, start + perPage), page, perPage, totalPages, hasNext: page < totalPages };
}
`,
  },
  "py-shared-default-tags": {
    "products.py": txt`
class Product:
    def __init__(self, sku, name, tags=None):
        self.sku = sku
        self.name = name
        self.tags = list(tags) if tags else []

    def add_tag(self, tag):
        if tag not in self.tags:
            self.tags.append(tag)
`,
  },
  "js-local-dates": {
    "src/dates.js": txt`
export function parseDay(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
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
  },
  "py-invoice-rounding": {
    "money.py": txt`
from decimal import ROUND_HALF_UP, Decimal


def to_money(value):
    return Decimal(str(value))


def round_money(x):
    return Decimal(x).quantize(Decimal("0.01"), ROUND_HALF_UP)
`,
    "tax.py": txt`
from decimal import Decimal

from money import round_money

RATES = {"CA": "0.0725", "NY": "0.08875", "WA": "0.065", "OR": "0"}


def tax_for(subtotal, region):
    return round_money(subtotal * Decimal(RATES[region]))
`,
  },
  "js-swallowed-config-error": {
    "src/config.js": txt`
import fs from "node:fs";

const DEFAULTS = { port: 3000, host: "127.0.0.1", logLevel: "info" };

export function loadConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      return { ...DEFAULTS };
    }
    throw err;
  }
  try {
    return { ...DEFAULTS, ...JSON.parse(text) };
  } catch (err) {
    throw new Error(file + ": " + err.message);
  }
}
`,
  },
  "js-parallel-order": {
    "src/pool.js": txt`
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
`,
  },
  "py-stale-price-cache": {
    "prices.py": txt`
class PriceService:
    def __init__(self, db):
        self.db = db
        self._cache = {}

    def price(self, sku):
        if sku not in self._cache:
            self._cache[sku] = self.db.get(sku)
        return self._cache[sku]

    def set_price(self, sku, price):
        self.db.set(sku, price)
        self._cache.pop(sku, None)
`,
    "admin.py": txt`
def change_price(service, sku, price):
    if price <= 0:
        raise ValueError("price must be positive")
    service.set_price(sku, price)


def bulk_discount(service, skus, percent):
    for sku in skus:
        new = round(service.db.get(sku) * (100 - percent) / 100, 2)
        service.set_price(sku, new)
`,
  },
  "js-cli-json-flag": {
    "src/args.js": txt`
const BOOLEAN_FLAGS = ["all", "json"];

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
    "src/commands/list.js": txt`
export function list(todos, flags, out) {
  const shown = flags.all ? todos : todos.filter((t) => !t.done);
  if (flags.json) {
    out.write(JSON.stringify(shown) + "\n");
    return 0;
  }
  for (const t of shown) {
    out.write((t.done ? "[x] " : "[ ] ") + t.id + " " + t.text + "\n");
  }
  return 0;
}
`,
  },
  "py-orders-pagination": {
    "handlers.py": txt`
from data import ORDERS


def health(query):
    return 200, {"ok": True}


def _positive(query, name, default):
    raw = query.get(name)
    if raw is None:
        return default
    if not raw.isdigit() or int(raw) < 1:
        raise ValueError("%s must be a positive integer" % name)
    return int(raw)


def list_orders(query):
    try:
        page = _positive(query, "page", 1)
        per_page = min(_positive(query, "per_page", 20), 100)
    except ValueError as e:
        return 400, {"error": str(e)}
    start = (page - 1) * per_page
    return 200, {"items": ORDERS[start:start + per_page], "page": page, "per_page": per_page, "total": len(ORDERS)}
`,
  },
  "js-validate-request": {
    "src/routes/users.js": txt`
function invalid(body) {
  if (!body || typeof body !== "object") {
    return ["name", "a JSON object is required"];
  }
  if (typeof body.name !== "string" || !body.name.trim()) {
    return ["name", "name is required"];
  }
  if (body.name.trim().length > 50) {
    return ["name", "name is too long"];
  }
  if (typeof body.email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email)) {
    return ["email", "email is invalid"];
  }
  if (body.age !== undefined && !(Number.isInteger(body.age) && body.age >= 0 && body.age <= 150)) {
    return ["age", "age must be an integer from 0 to 150"];
  }
  return null;
}

export function registerUsers(router, store) {
  router.add("GET /users", () => ({ status: 200, body: store.all() }));
  router.add("POST /users", (req) => {
    const bad = invalid(req.body);
    if (bad) {
      return { status: 400, body: { error: bad[1], field: bad[0] } };
    }
    return { status: 201, body: store.create(req.body) };
  });
}
`,
  },
  "py-csv-export": {
    "report.py": txt`
import csv

from orders import total_cents


def summary(orders):
    return "\n".join("#%d %-20s %8.2f" % (o.id, o.customer, total_cents(o) / 100) for o in sorted(orders, key=lambda o: o.id))


def export_csv(orders, path):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id", "customer", "items", "total"])
        for o in sorted(orders, key=lambda o: o.id):
            cents = total_cents(o)
            w.writerow([o.id, o.customer, sum(q for _, q, _ in o.items), "%d.%02d" % (cents // 100, cents % 100)])
`,
  },
  "js-retry-backoff": {
    "src/http.js": txt`
export class HttpError extends Error {
  constructor(status, url) {
    super("HTTP " + status + " for " + url);
    this.status = status;
  }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getJson(url, { request, retries = 3, sleep = realSleep }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await request(url);
    } catch (err) {
      if (attempt >= retries) {
        throw err;
      }
      await sleep(100 * 2 ** attempt);
      continue;
    }
    if (res.ok) {
      return res.json();
    }
    const err = new HttpError(res.status, url);
    if (res.status < 500 || attempt >= retries) {
      throw err;
    }
    await sleep(100 * 2 ** attempt);
  }
}
`,
  },
  "js-trust-proxy-option": {
    "src/config.js": txt`
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 8080),
    logRequests: env.LOG_REQUESTS === "1",
    trustProxy: env.TRUST_PROXY === "1",
  };
}
`,
    "src/client-ip.js": txt`
export function clientIp(req, { trustProxy = false } = {}) {
  const xff = req.headers?.["x-forwarded-for"];
  if (trustProxy && xff) {
    return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress;
}
`,
    "src/app.js": txt`
import { clientIp } from "./client-ip.js";
import { formatLine } from "./log.js";

export function createApp(config) {
  const lines = [];
  return {
    lines,
    handle(req) {
      const ip = clientIp(req, { trustProxy: config.trustProxy });
      if (config.logRequests) {
        lines.push(formatLine(req, ip));
      }
      return { status: 200, body: { ip } };
    },
  };
}
`,
  },
  "js-rename-order-total": {
    "lib/orders.js": txt`
// orderTotal(order): the order's total in cents, after line discounts.
export function orderTotal(order) {
  return order.lines.reduce((sum, l) => sum + Math.round(l.qty * l.unitCents * (1 - (l.discount ?? 0))), 0);
}

export const isEmpty = (order) => order.lines.length === 0;
`,
    "lib/invoice.js": txt`
import { orderTotal } from "./orders.js";

export function invoiceLines(order) {
  const lines = order.lines.map((l) => l.qty + " x " + l.sku);
  lines.push("TOTAL " + orderTotal(order));
  return lines;
}
`,
    "routes/checkout.js": txt`
import { isEmpty, orderTotal } from "../lib/orders.js";

export function checkout(order) {
  if (isEmpty(order)) {
    return { status: 400, body: { error: "empty order" } };
  }
  return { status: 200, body: { total: orderTotal(order) } };
}
`,
    "jobs/nightly-report.js": txt`
import * as orders from "../lib/orders.js";

export const revenue = (list) => list.reduce((s, o) => s + orders.orderTotal(o), 0);
`,
    "test/orders.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { revenue } from "../jobs/nightly-report.js";
import { invoiceLines } from "../lib/invoice.js";
import { orderTotal } from "../lib/orders.js";
import { checkout } from "../routes/checkout.js";

const order = { lines: [{ sku: "mug", qty: 2, unitCents: 500 }, { sku: "pot", qty: 1, unitCents: 1000, discount: 0.25 }] };

test("orderTotal", () => assert.equal(orderTotal(order), 1750));
test("invoice", () => assert.equal(invoiceLines(order).at(-1), "TOTAL 1750"));
test("checkout", () => assert.deepEqual(checkout(order), { status: 200, body: { total: 1750 } }));
test("revenue", () => assert.equal(revenue([order, order]), 3500));
`,
  },
  "js-callbacks-to-async": {
    "src/store.js": txt`
import fs from "node:fs/promises";

export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

export async function writeJson(file, data) {
  await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n");
}
`,
    "src/notes.js": txt`
import { readJson, writeJson } from "./store.js";

async function readOrNone(file) {
  try {
    return await readJson(file);
  } catch (err) {
    if (err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

export async function addNote(file, text) {
  const notes = await readOrNone(file);
  const note = { id: notes.length + 1, text };
  notes.push(note);
  await writeJson(file, notes);
  return note;
}

export async function listNotes(file) {
  return readOrNone(file);
}
`,
    "test/notes.test.js": txt`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addNote, listNotes } from "../src/notes.js";

const tmpFile = () => path.join(fs.mkdtempSync("tmp-notes-"), "notes.json");

test("add then list", async () => {
  const file = tmpFile();
  assert.deepEqual(await addNote(file, "first"), { id: 1, text: "first" });
  assert.deepEqual(await listNotes(file), [{ id: 1, text: "first" }]);
});

test("no file, no notes", async () => assert.deepEqual(await listNotes(tmpFile()), []));
`,
  },
  "py-extract-email-check": {
    "validators.py": txt`
import re

EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[a-z]{2,}$")


def normalize_email(raw):
    email = raw.strip().lower()
    if email.count("@") != 1 or not EMAIL.match(email):
        raise ValueError("invalid email: %r" % email)
    return email
`,
    "signup.py": txt`
from validators import normalize_email


def register(users, email, password):
    email = normalize_email(email)
    if email in users:
        raise ValueError("already registered: " + email)
    if len(password) < 8:
        raise ValueError("password too short")
    users[email] = {"email": email}
    return users[email]
`,
    "account.py": txt`
from validators import normalize_email


def change_email(users, old, new):
    new = normalize_email(new)
    user = users.pop(old)
    user["email"] = new
    users[new] = user
    return user
`,
    "invite.py": txt`
from validators import normalize_email


def invite_message(inviter, raw_email):
    address = normalize_email(raw_email)
    return "To: %s\n%s invited you to the team." % (address, inviter)
`,
  },
  "js-tests-parse-duration": {
    "test/duration.test.js": txt`
import assert from "node:assert/strict";
import test from "node:test";
import { parseDuration } from "../src/duration.js";

test("single units", () => {
  assert.equal(parseDuration("2d"), 172800000);
  assert.equal(parseDuration("2h"), 7200000);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("1.5h"), 5400000);
});
test("parts add up", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration(" 1m30s "), 90000);
});
test("errors", () => {
  for (const bad of ["", "10", "h", "5x", "1h 30m", "-5m", "1h30"]) {
    assert.throws(() => parseDuration(bad), TypeError, bad);
  }
});
`,
  },
  "py-tests-page-ranges": {
    "test_ranges.py": txt`
import unittest

from ranges import parse_ranges


class RangesTest(unittest.TestCase):
    def test_examples(self):
        self.assertEqual(parse_ranges("1-3,5,8-9"), [1, 2, 3, 5, 8, 9])
        self.assertEqual(parse_ranges("7"), [7])
        self.assertEqual(parse_ranges("1 - 3, 5"), [1, 2, 3, 5])

    def test_overlap_and_order(self):
        self.assertEqual(parse_ranges("1-3,2,3-4"), [1, 2, 3, 4])
        self.assertEqual(parse_ranges("9,1-2"), [1, 2, 9])

    def test_errors(self):
        for bad in ["", "  ", "a", "1-", "0", "5-3"]:
            with self.assertRaises(ValueError, msg=bad):
                parse_ranges(bad)
`,
  },
  "js-debug-crlf-catalog": {
    "src/catalog.js": txt`
import fs from "node:fs";

export function parseCatalog(text) {
  const [header, ...rows] = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const keys = header.split(",").map((k) => k.trim());
  return rows.map((row) => {
    const cells = row.split(",").map((c) => c.trim());
    const rec = Object.fromEntries(keys.map((k, i) => [k, cells[i]]));
    return { id: Number(rec.id), name: rec.name, price: Number(rec.price) };
  });
}

export const loadCatalog = (file) => parseCatalog(fs.readFileSync(file, "utf8"));
`,
  },
  "py-debug-log-summary": {
    "logparse.py": txt`
import re
from collections import namedtuple

Event = namedtuple("Event", "time method path status ms")

LINE = re.compile(r"^(\S+) ([A-Z]+) (\S+) (\d{3}) (\d+) ?ms$")


def parse_line(line):
    m = LINE.match(line.strip())
    if not m:
        return None
    t, method, path, status, ms = m.groups()
    return Event(t, method, path, int(status), int(ms))


def load_events(path):
    with open(path) as f:
        return [e for e in map(parse_line, f) if e is not None]
`,
  },
  "js-prod-config": {
    "config/production.json": '{\n  "server": { "port": 8080 },\n  "database": { "host": "db.internal", "name": "app" },\n  "features": { "signup": false }\n}\n',
  },
  "py-package-imports": {
    "shop/__init__.py": txt`
"""The shop package: carts and pricing."""
from .pricing import apply_discount, total
from .cart import Cart

__all__ = ["Cart", "apply_discount", "total"]
`,
    "shop/cart.py": txt`
from .pricing import apply_discount, total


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
  },
  "py-script-log-report": {
    "summarize.py": txt`
"""Usage: python3 summarize.py <access.log> <out.csv>: requests, errors and mean time per path."""
import csv
import re
import sys

LINE = re.compile(r'^\S+ \S+ \S+ \[[^\]]+\] "\S+ (\S+) [^"]*" (\d{3}) \d+ rt=([\d.]+)$')


def summarize(lines):
    stats = {}
    for line in lines:
        m = LINE.match(line.strip())
        if not m:
            continue
        path = m.group(1).split("?")[0]
        s = stats.setdefault(path, [0, 0, 0.0])
        s[0] += 1
        s[1] += int(m.group(2)) >= 500
        s[2] += float(m.group(3)) * 1000
    return sorted(((p, n, e, t / n) for p, (n, e, t) in stats.items()), key=lambda r: (-r[1], r[0]))


if __name__ == "__main__":
    with open(sys.argv[1]) as f:
        rows = summarize(f)
    with open(sys.argv[2], "w", newline="") as out:
        w = csv.writer(out)
        w.writerow(["path", "requests", "errors", "avg_ms"])
        for p, n, e, avg in rows:
            w.writerow([p, n, e, "%.1f" % avg])
`,
  },
  "js-explain-session-writer": { "ANSWER.txt": "stashTokens\n" },
};

const ALL_TASKS = [...TASKS, ...TASKS_V2];
const ALL_SOLUTIONS = { ...SOLUTIONS, ...SOLUTIONS_V2 };

// No web search in tests (CrowdCode™ searches for errors itself; nothing may leave this machine).
const NO_SEARCH = { error: "no web search in this test" };

/** A stand-in model: for each task, write the reference solution, then finish. */
function solver(enabled) {
  return (body) => {
    const msgs = body.messages;
    if (msgs.at(-1).role === "tool" || !enabled) {
      return { content: "Done." };
    }
    const task = ALL_TASKS.find((t) => msgs.some((m) => m.role === "user" && m.content === t.task));
    const calls = Object.entries(ALL_SOLUTIONS[task.id]).map(([p, content]) => toolCall("write_file", { path: p, content }));
    return { content: "", tool_calls: calls };
  };
}

const KINDS = ["bugfix", "feature", "refactor", "tests", "debug", "config", "script", "explain"];

test("bench v2: every task has a kind and an area, every kind is there, ids and requests are unique", () => {
  for (const t of TASKS_V2) {
    assert.ok(KINDS.includes(t.kind), `${t.id}: kind ${t.kind}`);
    assert.ok(typeof t.area === "string" && t.area, `${t.id}: area`);
    assert.match(t.id, /^(js|py)-[a-z0-9]+(-[a-z0-9]+)*$/);
  }
  assert.deepEqual([...new Set(TASKS_V2.map((t) => t.kind))].sort(), [...KINDS].sort());
  assert.equal(new Set(ALL_TASKS.map((t) => t.id)).size, ALL_TASKS.length, "unique ids");
  assert.equal(new Set(ALL_TASKS.map((t) => t.task)).size, ALL_TASKS.length, "unique requests (the stand-in model finds its task by them)");
});

test("bench: every task is solvable and none is solved already; results are kept per model", needsContainment, async () => {
  const root = tmpRoot();
  const stateDir = path.join(root, "state");
  for (const [suite, tasks, solutions] of [
    ["v1", TASKS, SOLUTIONS],
    ["v2", TASKS_V2, SOLUTIONS_V2],
  ]) {
    assert.deepEqual(Object.keys(solutions).sort(), tasks.map((t) => t.id).sort(), `a reference solution for every ${suite} task`);
    for (const [enabled, expect] of [
      [true, tasks.length],
      [false, 0],
    ]) {
      const srv = await mockServer([solver(enabled)], { models: ["mock-coder"] });
      try {
        const server = { baseUrl: srv.baseUrl, model: "mock-coder", kind: "openai-compatible", maxModelLen: 32768, info: [], modalities: new Set() };
        const r = await runBench({ server, stateDir, suite, webSearch: NO_SEARCH });
        assert.equal(r.results.length, tasks.length, suite);
        const failed = r.results.filter((x) => x.pass !== enabled).map((x) => `${x.id}${x.error ? ` (${x.error})` : ""}`);
        assert.equal(r.passed, expect, `${suite} ${enabled ? "reference solutions" : "untouched projects"}: ${failed.join(", ")}`);
        assert.ok(r.results.every((x) => x.refused === 0), `${suite}: Enclawed allowed the work`);
      } finally {
        await srv.close();
      }
    }
  }
  const h = benchHistory(stateDir);
  assert.deepEqual(h.map((x) => x.pass_rate), [1, 0, 1, 0]);
  assert.equal(h[0].model, "mock-coder");
});

test("the bench's silent UI works at every depth: a helper agent's UI (forAgent) and its tool lines never throw", async () => {
  const { quietUi } = await import("../src/bench.mjs");
  const ui = quietUi();
  assert.doesNotThrow(() => ui.toolStart("read_file", { path: "a" }));
  const helper = ui.forAgent("helper-1");
  assert.doesNotThrow(() => helper.toolStart("write_file", { path: "b" }));
  assert.doesNotThrow(() => helper.info("x"));
  assert.equal(await ui.info("x") === undefined || typeof (await ui.info("x")) === "function", true, "awaiting a method's result does not hang or throw");
});
