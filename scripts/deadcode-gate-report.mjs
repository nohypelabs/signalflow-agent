#!/usr/bin/env node
/**
 * deadcode-gate-report.mjs — parse a gate.sh log into a per-batch attribution report.
 *
 * Usage: node scripts/deadcode-gate-report.mjs .ci/logs/deadcode-gate-batchN.log
 *
 * Reports: overall result, tsc errors grouped by area (src/ vs tests/ vs scripts/),
 * lint errors grouped by file, failing test files, and any mention of a deleted
 * module basename anywhere in the log (should be zero).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const logPath = argv[0];
if (!logPath || !fs.existsSync(logPath)) {
  console.error("usage: node scripts/deadcode-gate-report.mjs <gate-log>");
  process.exit(2);
}
const text = fs.readFileSync(logPath, "utf8");
const lines = text.split("\n");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

/* ---- overall ---- */
const pass = /GATE PASSED/.test(text);
const stage = [];
for (const l of lines) {
  if (/^✔ /.test(l) || /^✖ .* failed/.test(l)) stage.push(l.trim());
}

/* ---- tsc ---- */
const tscByArea = {};
const tscSrc = [];
for (const l of lines) {
  const m = l.match(/^([^\s(]+)\((\d+),(\d+)\): error (TS\d+)/);
  if (!m) continue;
  const f = m[1];
  const area = f.startsWith("src/") ? "src/" : f.startsWith("tests/") ? "tests/" : f.startsWith("scripts/") ? "scripts/" : f.startsWith("reports/") || f.startsWith("benchmarks/") ? "reports|benchmarks/" : "other";
  tscByArea[area] = (tscByArea[area] || 0) + 1;
  if (area === "src/") tscSrc.push(l);
}

/* ---- eslint: file path lines followed by `line:col  error  msg` ---- */
const lintErrorsByFile = {};
let curFile = null;
for (const l of lines) {
  if (l.startsWith("/mnt/") || l.startsWith(ROOT + path.sep)) curFile = rel(l.trim());
  const m = l.match(/^\s+(\d+):(\d+)\s+error\s+/);
  if (m && curFile) lintErrorsByFile[curFile] = (lintErrorsByFile[curFile] || 0) + 1;
  if (/^✖ \d+ problems/.test(l)) curFile = null;
}
const lintSrcErrors = Object.entries(lintErrorsByFile).filter(([f]) => f.startsWith("src/"));
const lintTotal = Object.values(lintErrorsByFile).reduce((a, n) => a + n, 0);
const lintProblemLine = lines.find((l) => /^✖ \d+ problems/.test(l));

/* ---- failing tests ---- */
const failedTests = [...new Set(lines.filter((l) => /^ FAIL /.test(l)).map((l) => l.replace(/^ FAIL\s+/, "").split(" ")[0]))];

/* ---- deleted-path references ---- */
let deleted = [];
const manifestPath = path.join(ROOT, "reports", "deadcode", "deleted-manifest.json");
const upToArg = argv.indexOf("--up-to");
const upTo = upToArg >= 0 ? parseInt(argv[upToArg + 1], 10) : Infinity;
if (fs.existsSync(manifestPath)) {
  const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  deleted = m.batches
    .filter((b) => b.batch <= upTo)
    .flatMap((b) => b.files.map((f) => f.path));
}
const deletedHits = [];
for (const p of deleted) {
  const baseExt = path.basename(p);
  const srcRelNoExt = p.replace(/^src\//, "").replace(/\.(tsx?|mts)$/, "");
  // Strong needles only: exact filename with extension, or source-relative path without extension.
  // (Bare lowercase basenames like "correlation" produce false positives inside test filenames.)
  const needles = [baseExt, srcRelNoExt];
  for (const n of needles) {
    const re = new RegExp(`(?<![A-Za-z0-9_$.-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$.])`);
    const m = re.exec(text);
    if (m) {
      const line = text.slice(0, m.index).split("\n").length;
      const lineText = text.split("\n")[line - 1] || "";
      // lint output also lists our backup copies under .ci/deadcode-backup — not a runtime reference
      const inBackup = /\.ci\/deadcode-backup|deadcode-backup/.test(lineText);
      if (!inBackup) deletedHits.push({ path: p, needle: n, logLine: line, lineText });
      break;
    }
  }
}

const report = {
  log: rel(logPath),
  gatePassed: pass,
  stages: stage,
  tsc: { total: Object.values(tscByArea).reduce((a, n) => a + n, 0), byArea: tscByArea, srcErrors: tscSrc },
  lint: { errorCount: lintTotal, problemLine: lintProblemLine || null, srcErrorFiles: lintSrcErrors, allErrorFiles: lintErrorsByFile },
  tests: { failingFiles: failedTests },
  deletedPathMentions: deletedHits,
  scopedVerdict: tscSrc.length === 0 && lintSrcErrors.length === 0 && deletedHits.length === 0 ? "SRC-CLEAN" : "SRC-DIRTY",
};
console.log(JSON.stringify(report, null, 2));
