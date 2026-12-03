#!/usr/bin/env node
/**
 * deadcode-verify.mjs — independent pre-deletion proof + batch planner.
 *
 * Reads reports/deadcode/inventory.json (produced by deadcode-analyze.mjs) and, for
 * every dead candidate:
 *   1. re-hashes the file (stale inventory => HOLD)
 *   2. greps the whole repo (code + tests + scripts + configs) for *module specifiers*
 *      that resolve to the candidate (regex `["'](?:.../)?<basename-no-ext>["']`);
 *      any import from a live/non-candidate file => HOLD
 *   3. greps for the literal filename (Foo.tsx) in live files => HOLD
 *   4. confirms the file is not under src/app or public/ (framework assets)
 *
 * Then emits a dependency-ordered batch plan (importers deleted before imported files,
 * each batch <= --batch-size, default 15) into reports/deadcode/verify.json.
 *
 * This re-scan MUST be run immediately before each deletion batch because other
 * teammates add tests under tests/** concurrently.
 *
 * Usage: node scripts/deadcode-verify.mjs [--batch-size 15] [--quiet]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INVENTORY = path.join(ROOT, "reports", "deadcode", "inventory.json");
const OUT = path.join(ROOT, "reports", "deadcode", "verify.json");
const ARGS = process.argv.slice(2);
const BATCH_SIZE = (() => {
  const i = ARGS.indexOf("--batch-size");
  return i >= 0 ? Math.max(1, parseInt(ARGS[i + 1], 10) || 15) : 15;
})();
const QUIET = ARGS.includes("--quiet");
const log = (...a) => {
  if (!QUIET) console.log(...a);
};
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const abs = (p) => path.resolve(ROOT, p);
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

if (!fs.existsSync(INVENTORY)) {
  console.error(`missing ${rel(INVENTORY)} — run scripts/deadcode-analyze.mjs first`);
  process.exit(2);
}
const inventory = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
const HOLDS_FILE = path.join(ROOT, "reports", "deadcode", "holds.json");
const manualHolds = new Map();
if (fs.existsSync(HOLDS_FILE)) {
  const hj = JSON.parse(fs.readFileSync(HOLDS_FILE, "utf8"));
  for (const h of hj.holds || []) manualHolds.set(h.path, h.reason || "manual-hold");
}
const dead = inventory.files.filter((f) => f.category === "dead-no-importer" || f.category === "dead-in-cluster");
const testOnlyAll = inventory.files.filter((f) => f.category === "test-only-reachable");
const deadSet = new Set(dead.map((f) => f.path));

/* ---------- repo text corpus (independent of the TS program) ---------- */
const TEXT_EXT = [".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", ".json", ".prisma", ".sh", ".css"];
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".ci", "dist", "out", "build", "coverage", ".pnpm-store"]);
function walkRepo(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkRepo(p, out);
    else if (TEXT_EXT.some((e) => ent.name.endsWith(e))) out.push(p);
  }
  return out;
}
const corpus = walkRepo(ROOT)
  .filter((f) => !f.includes(`${path.sep}reports${path.sep}deadcode${path.sep}`))
  .map((f) => ({ file: rel(f), text: fs.readFileSync(f, "utf8") }));
const DOC_RE = /(^reports\/|\.md$|^docs\/|^\.hermes\/|^\.agents\/|^\.claude\/)/;

/* module-specifier regex for a basename: import/export/require/dynamic-import literals only */
function moduleSpecifierMatches(noExt) {
  const re = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s+)["'](?:[^"']*/)?${esc(noExt)}["']`,
    "g",
  );
  return re;
}

const results = [];
for (const f of dead) {
  const fileAbs = abs(f.path);
  const verdict = { path: f.path, lines: f.lines, category: f.category, holds: [], notes: [] };
  if (!fs.existsSync(fileAbs)) {
    verdict.holds.push("file-missing");
    results.push(verdict);
    continue;
  }
  const buf = fs.readFileSync(fileAbs);
  const hash = sha(buf);
  const lines = (buf.toString("utf8").match(/\n/g) || []).length;
  verdict.lines = lines;
  verdict.sha256 = hash;
  if (f.sha256 && hash !== f.sha256) verdict.holds.push("changed-since-inventory");
  if (f.path.startsWith("src/app/")) verdict.holds.push("framework-entrypoint-path");
  if (manualHolds.has(f.path)) verdict.holds.push(`manual-hold: ${manualHolds.get(f.path)}`);
  if (/^(public|prisma)\//.test(f.path)) verdict.holds.push("asset-or-schema-path");
  if (!/\.(tsx?|mts)$/.test(f.path)) verdict.holds.push("not-ts-file");

  const noExt = path.basename(f.path).replace(/\.(tsx?|mts)$/, "");
  const specRe = moduleSpecifierMatches(noExt);
  const extRe = new RegExp(`(?:^|[^A-Za-z0-9_$])${esc(path.basename(f.path))}(?:[^A-Za-z0-9_$]|$)`);

  const importHits = [];
  const extHits = [];
  for (const { file, text } of corpus) {
    if (file === f.path) continue;
    specRe.lastIndex = 0;
    const sm = specRe.exec(text);
    if (sm) {
      const line = text.slice(0, sm.index).split("\n").length;
      const hit = { file, line, kind: "module-specifier" };
      if (deadSet.has(file)) hit.fromCandidate = true;
      else if (DOC_RE.test(file)) hit.doc = true;
      else hit.live = true;
      importHits.push(hit);
    }
    if (extRe.test(text)) {
      const m = extRe.exec(text);
      const line = text.slice(0, m.index).split("\n").length;
      const hit = { file, line, kind: "filename-literal" };
      if (deadSet.has(file)) hit.fromCandidate = true;
      else if (DOC_RE.test(file)) hit.doc = true;
      else hit.live = true;
      extHits.push(hit);
    }
  }
  const liveImports = importHits.filter((h) => h.live);
  const liveExt = extHits.filter((h) => h.live);
  verdict.importHits = importHits;
  verdict.liveImports = liveImports;
  verdict.liveFilenameLiterals = liveExt;
  if (liveImports.length) verdict.holds.push(`imported-by-live:${liveImports.map((h) => `${h.file}:${h.line}`).join(",")}`);
  if (liveExt.length) verdict.holds.push(`filename-in-live:${liveExt.map((h) => `${h.file}:${h.line}`).join(",")}`);
  // cluster proof: every importer must itself be a dead candidate
  const liveImporters = (f.importers || []).filter((i) => !deadSet.has(i.file));
  if (liveImporters.length) verdict.holds.push(`live-importer:${liveImporters.map((i) => i.file).join(",")}`);
  results.push(verdict);
}

/* ---------- dependency-ordered batch plan ---------- */
const passed = new Set(results.filter((r) => r.holds.length === 0).map((r) => r.path));
const byPath = new Map(inventory.files.map((f) => [f.path, f]));
const remaining = new Set([...passed]);
const batches = [];
while (remaining.size) {
  // A file is eligible when none of its importers are still waiting (importer edges from
  // within the candidate set). Deleted importers first; imported leaves after.
  let eligible = [...remaining].filter((p) => {
    const info = byPath.get(p);
    const importers = (info?.importers || []).map((i) => i.file).filter((imp) => remaining.has(imp));
    return importers.length === 0;
  });
  if (!eligible.length) {
    // import cycle among remaining candidates: bundle the cycle to break it
    eligible = [...remaining].slice(0, 1);
    results.find((r) => r.path === eligible[0])?.notes.push("cycle-break");
  }
  // stable order: longest files first within batch for readable reporting
  eligible.sort((a, b) => (byPath.get(b)?.lines || 0) - (byPath.get(a)?.lines || 0) || a.localeCompare(b));
  const batch = eligible.slice(0, BATCH_SIZE);
  batches.push(batch);
  for (const p of batch) remaining.delete(p);
}

/* ---------- output ---------- */
const lineCount = (arr) => arr.reduce((a, p) => a + (byPath.get(p)?.lines || 0), 0);
const out = {
  generatedAt: new Date().toISOString(),
  tool: "scripts/deadcode-verify.mjs",
  inventoryGeneratedAt: inventory.generatedAt,
  batchSize: BATCH_SIZE,
  counts: {
    dead_candidates: results.length,
    passed: passed.size,
    held: results.length - passed.size,
    passed_lines: lineCount([...passed]),
    held_lines: lineCount(results.filter((r) => r.holds.length).map((r) => r.path)),
    batches: batches.length,
  },
  held: results.filter((r) => r.holds.length),
  testOnlyReachable: testOnlyAll.map((f) => ({ path: f.path, lines: f.lines, reason: "imported only by tests/benchmarks — held while tests exist" })),
  batches: batches.map((files, i) => ({ batch: i + 1, count: files.length, lines: lineCount(files), files })),
  results,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

for (const b of out.batches) log(`batch ${b.batch}: ${b.count} files / ${b.lines} lines`);
log(`PASS ${passed.size}/${results.length} candidates (${lineCount([...passed])} lines) — plan written to ${rel(OUT)}`);
if (out.held.length) {
  log(`\n${out.held.length} HELD:`);
  for (const h of out.held) log(`  ${h.path}: ${h.holds.join(" | ")}`);
}
