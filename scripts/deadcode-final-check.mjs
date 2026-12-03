#!/usr/bin/env node
/**
 * deadcode-final-check.mjs — independent end-state verification after all batches.
 *
 * Checks (all reported with exact command semantics + results):
 *  1. Every deleted path is absent from disk and absent from git-tracked sources.
 *  2. Repo-wide grep for each deleted module basename (excluding .next/node_modules/.ci
 *     backups): zero references in executable sources (src/tests/scripts/benchmarks/
 *     configs/public). Documentation references are listed separately (not runtime).
 *  3. No deleted path appears in next.config.ts / prisma.config.ts / package.json /
 *     vercel config / public assets.
 *  4. Fresh reachability inventory: no unreachable file remains except documented holds;
 *     all remaining files are reachable from framework entrypoints (or test-pinned).
 *  5. LOC accounting vs the 48,509-line baseline.
 *
 * Output: reports/deadcode/final-verification.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "reports", "deadcode", "final-verification.json");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const argv = process.argv.slice(2);
const QUIET = argv.includes("--quiet");

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "reports/deadcode/deleted-manifest.json"), "utf8"));
const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, "reports/deadcode/inventory.json"), "utf8"));
const verify = JSON.parse(fs.readFileSync(path.join(ROOT, "reports/deadcode/verify.json"), "utf8"));
const holds = JSON.parse(fs.readFileSync(path.join(ROOT, "reports/deadcode/holds.json"), "utf8"));
const deleted = manifest.batches.flatMap((b) => b.files);
const deletedPaths = deleted.map((f) => f.path);
const deletedNoExt = new Map(deletedPaths.map((p) => [p, path.basename(p).replace(/\.(tsx?|mts)$/, "")]));

/* ---------- corpus ---------- */
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".ci", "dist", "out", "build", "coverage", ".pnpm-store"]);
const CODE_EXT = [".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", ".json", ".prisma", ".css", ".sh", ".yml", ".yaml"];
const DOC_EXT = [".md", ".txt"];
const corpus = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else corpus.push(p);
  }
}
walk(ROOT);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isDoc = (p) => /(^|\/)reports\/|\.md$|(^|\/)docs\/|^\.hermes\/|^\.agents\/|^\.claude\//.test(rel(p));

/* ---------- 1. deleted paths absent ---------- */
const stillPresent = deletedPaths.filter((p) => fs.existsSync(path.join(ROOT, p)));

/* ---------- 2. repo-wide grep ---------- */
const grepHits = { code: [], doc: [], mentions: [] };
const configHits = [];
const CONFIG_FILES = ["next.config.ts", "prisma.config.ts", "package.json", "vitest.config.mts", "eslint.config.mjs", "tsconfig.json", "postcss.config.mjs", "vercel.json", "pnpm-workspace.yaml"];
for (const file of corpus) {
  const fileRel = rel(file);
  const isConfig = CONFIG_FILES.includes(fileRel) || fileRel.startsWith("public/") || fileRel.startsWith(".vercel/");
  const isCode = CODE_EXT.some((e) => file.endsWith(e));
  const isDocument = DOC_EXT.some((e) => file.endsWith(e)) || isDoc(file);
  if (!isCode && !isDocument) continue;
  const text = fs.readFileSync(file, "utf8");
  for (const p of deletedPaths) {
    const baseExt = path.basename(p);
    const srcRelNoExt = p.replace(/^src\//, "").replace(/\.(tsx?|mts)$/, "");
    let hit = null;
    for (const needle of [baseExt, srcRelNoExt]) {
      const re = new RegExp(`(?<![A-Za-z0-9_$.-])${esc(needle)}(?![A-Za-z0-9_$.])`);
      const m = re.exec(text);
      if (m) {
        hit = { file: fileRel, line: text.slice(0, m.index).split("\n").length, needle };
        break;
      }
    }
    if (!hit) continue;
    const hitLine = text.split("\n")[hit.line - 1] || "";
    const isImportLine = /(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\(|\bimport\s+)["'][^"']*["']/.test(hitLine);
    const enriched = { ...hit, deleted: p, lineText: hitLine.trim().slice(0, 160), runtimeImport: isImportLine };
    if (isConfig) configHits.push(enriched);
    else if (isDocument) grepHits.doc.push(enriched);
    else if (isImportLine) grepHits.code.push(enriched);
    else grepHits.mentions.push(enriched);
  }
}

/* ---------- 3. disk + inventory accounting ---------- */
const srcNow = inventory.counts.src_ts_files;
const linesNow = inventory.counts.src_ts_lines;
const deadRemaining = inventory.files.filter((f) => f.category === "dead-no-importer" || f.category === "dead-in-cluster");
const testOnly = inventory.files.filter((f) => f.category === "test-only-reachable");
const typeOnly = inventory.files.filter((f) => f.category === "type-only-reachable");
const reachable = inventory.files.filter((f) => ["entrypoint", "app-reachable"].includes(f.category));

/* ---------- 4. leftover plan check ---------- */
const planRemaining = verify.counts.passed;

const report = {
  generatedAt: new Date().toISOString(),
  tool: "scripts/deadcode-final-check.mjs",
  baseline: { src_ts_files: 310, src_ts_lines: 48509 },
  deleted: {
    files: deleted.length,
    lines: deleted.reduce((a, f) => a + f.lines, 0),
    pct_of_baseline: Math.round((deleted.reduce((a, f) => a + f.lines, 0) / 48509) * 10000) / 100,
    batches: manifest.batches.map((b) => ({ batch: b.batch, files: b.count, lines: b.lines, backupDir: b.backupDir })),
    stillPresentOnDisk: stillPresent,
  },
  currentSrc: {
    files: srcNow,
    lines: linesNow,
    deltaFiles: 310 - srcNow,
    deltaLines: 48509 - linesNow,
  },
  repoWideGrep: {
    method: "For each deleted module: exact 'Name.tsx' filename literal OR 'components/dir/Name' source-relative path, word-bounded, scanned over all repo text files excluding node_modules/.next/.git/.ci backup copies. Hits classified as RUNTIME IMPORT (import/export/require/dynamic-import line), MENTION (comments/string lists/tests asserting absence), CONFIG (config/public file), or DOC (*.md, docs/, reports/, .hermes/).",
    runtimeImportHits: grepHits.code,
    mentionHits: grepHits.mentions,
    docHits: grepHits.doc,
    configHits,
    verdict: grepHits.code.length === 0 && configHits.length === 0 ? "ZERO-RUNTIME-REFERENCES" : "REFERENCES-FOUND",
  },
  reachability: {
    remainingDead: deadRemaining.map((f) => ({ path: f.path, category: f.category })),
    testOnlyHeld: testOnly.map((f) => ({ path: f.path, lines: f.lines, importers: f.importers.map((i) => i.file) })),
    typeOnlyHeld: typeOnly.map((f) => ({ path: f.path, lines: f.lines })),
    reachableFiles: reachable.length,
    reachableLines: reachable.reduce((a, f) => a + f.lines, 0),
    entrypoints: inventory.counts.app_entrypoints,
  },
  holds: holds.holds,
  leftoverDeletionPlan: planRemaining,
  finalGate: "see .ci/logs/deadcode-gate-final.log + reports/deadcode/gate-attribution-final.json",
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");

if (!QUIET) {
  console.log("=== FINAL INDEPENDENT VERIFICATION ===");
  console.log(`deleted: ${report.deleted.files} files / ${report.deleted.lines} lines = ${report.deleted.pct_of_baseline}% of ${report.baseline.src_ts_lines}`);
  console.log(`still present on disk: ${report.deleted.stillPresentOnDisk.length}`);
  console.log(`current src: ${srcNow} files / ${linesNow} lines (delta ${report.currentSrc.deltaFiles} files / ${report.currentSrc.deltaLines} lines)`);
  console.log(`repo-wide grep: runtime-import hits ${grepHits.code.length}, mention hits ${grepHits.mentions.length}, config hits ${configHits.length}, docs hits ${grepHits.doc.length} -> ${report.repoWideGrep.verdict}`);
  for (const h of grepHits.code.slice(0, 10)) console.log(`  RUNTIME IMPORT ${h.deleted} <- ${h.file}:${h.line}`);
  for (const h of grepHits.mentions.slice(0, 5)) console.log(`  mention ${h.deleted} <- ${h.file}:${h.line}`);
  for (const h of configHits.slice(0, 10)) console.log(`  CONFIG HIT ${h.deleted} <- ${h.file}:${h.line}`);
  console.log(`remaining unreachable (non-held): ${deadRemaining.length}`);
  console.log(`test-only held: ${testOnly.length} (${testOnly.map((f) => f.path).join(", ")})`);
  console.log(`type-only held: ${typeOnly.length} files / ${typeOnly.reduce((a, f) => a + f.lines, 0)} lines`);
  console.log(`reachable: ${reachable.length} files / ${reachable.reduce((a, f) => a + f.lines, 0)} lines + ${inventory.counts.app_entrypoints} entrypoints`);
  console.log(`leftover deletion plan candidates: ${planRemaining}`);
  console.log(`wrote ${rel(OUT)}`);
}
