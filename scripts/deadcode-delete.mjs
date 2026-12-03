#!/usr/bin/env node
/**
 * deadcode-delete.mjs — gated, reversible deletion of verified dead files.
 *
 * Reads the fresh plan from reports/deadcode/verify.json (run deadcode-verify.mjs
 * immediately beforehand) and deletes ONE batch (default 1) after copying each file
 * to .ci/deadcode-backup/<timestamp>/files/<repo-relative-path>.
 *
 * Safety:
 *   - only files listed in the requested batch are touched
 *   - refuses paths under src/app/, public/, prisma/, scripts/, tests/, reports/
 *   - refuses files whose sha256 differs from the verified plan
 *   - copies ALL files before deleting ANY (atomic-ish)
 *   - writes reports/deadcode/deleted-manifest.json (append-only per batch)
 *
 * Usage:
 *   node scripts/deadcode-delete.mjs --batch 1 [--dry-run]
 *   node scripts/deadcode-delete.mjs --restore <backup-timestamp> [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERIFY = path.join(ROOT, "reports", "deadcode", "verify.json");
const MANIFEST = path.join(ROOT, "reports", "deadcode", "deleted-manifest.json");
const BACKUP_ROOT = path.join(ROOT, ".ci", "deadcode-backup");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const abs = (p) => path.resolve(ROOT, p);
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const argv = process.argv.slice(2);
const getArg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const DRY = argv.includes("--dry-run");
const batchArg = getArg("--batch");
const restoreArg = getArg("--restore");
const now = new Date();
const ts = now.toISOString().replace(/[:.]/g, "-");
const BACKUP_DIR = path.join(BACKUP_ROOT, ts);

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}
function guardPath(p) {
  if (!p.startsWith("src/components/") && !p.startsWith("src/lib/")) die(`refusing path outside src/components|src/lib: ${p}`);
  if (p.startsWith("src/app/")) die(`refusing framework entrypoint: ${p}`);
}

if (restoreArg) {
  /* ---------------- restore mode ---------------- */
  const dir = path.join(BACKUP_ROOT, restoreArg, "files");
  if (!fs.existsSync(dir)) die(`backup not found: ${rel(dir)}`);
  const walk = (d, out = []) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p, out);
      else out.push(p);
    }
    return out;
  };
  const files = walk(dir);
  console.log(`restoring ${files.length} files from ${rel(dir)}${DRY ? " (dry-run)" : ""}`);
  for (const f of files) {
    const relPath = path.relative(dir, f).split(path.sep).join("/").replace(/\.bak$/, "");
    guardPath(relPath);
    const dest = abs(relPath);
    if (fs.existsSync(dest)) die(`refusing to overwrite existing ${relPath}`);
    if (!DRY) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f, dest);
    }
    console.log(`  restored ${relPath}`);
  }
  // un-record the restored batch in the deletion manifest so cumulative totals stay honest
  if (!DRY && fs.existsSync(MANIFEST)) {
    const m = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
    m.batches = (m.batches || []).filter((b) => b.backupDir !== rel(path.join(BACKUP_ROOT, restoreArg)));
    const all = m.batches.flatMap((b) => b.files);
    m.totals = {
      batches: m.batches.length,
      files: all.length,
      lines: all.reduce((a, f) => a + f.lines, 0),
      pct_of_baseline_48509: Math.round((all.reduce((a, f) => a + f.lines, 0) / 48509) * 10000) / 100,
    };
    fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + "\n");
    console.log(`manifest updated: ${m.totals.files} files / ${m.totals.lines} lines remain deleted`);
  }
  process.exit(0);
}

/* ---------------- delete mode ---------------- */
const USE_NEXT = argv.includes("--next");
let batchNo = USE_NEXT ? 1 : parseInt(batchArg || "", 10);
if (!USE_NEXT && (!Number.isInteger(batchNo) || batchNo < 1)) die("--next or --batch <n> required");
if (!fs.existsSync(VERIFY)) die("missing reports/deadcode/verify.json — run scripts/deadcode-verify.mjs first");
const verify = JSON.parse(fs.readFileSync(VERIFY, "utf8"));
if (USE_NEXT) {
  if (!verify.batches.length) die("plan is empty — nothing left to delete");
  batchNo = verify.batches[0].batch; // always operate on the next dependency-safe set
}
const batch = verify.batches.find((b) => b.batch === batchNo);
if (!batch) die(`batch ${batchNo} not in plan (have ${verify.batches.length})`);

// cross-check hashes from verify results
const byPath = new Map(verify.results.map((r) => [r.path, r]));
const entries = [];
for (const p of batch.files) {
  guardPath(p);
  const r = byPath.get(p);
  if (!r) die(`no verify result for ${p}`);
  if ((r.holds || []).length) die(`refusing held file ${p}: ${r.holds.join("; ")}`);
  const fileAbs = abs(p);
  if (!fs.existsSync(fileAbs)) die(`missing ${p}`);
  const buf = fs.readFileSync(fileAbs);
  const hash = sha(buf);
  if (r.sha256 && hash !== r.sha256) die(`hash changed since verify for ${p} — re-run verify`);
  entries.push({ path: p, lines: r.lines, sha256: hash, buf });
}

const totalLines = entries.reduce((a, e) => a + e.lines, 0);
console.log(`batch ${batchNo}: ${entries.length} files / ${totalLines} lines${DRY ? " (dry-run)" : ""}`);
for (const e of entries) console.log(`  ${String(e.lines).padStart(5)}  ${e.path}`);
if (DRY) process.exit(0);

// 1) back up everything first
for (const e of entries) {
  const dest = path.join(BACKUP_DIR, "files", e.path + ".bak");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, e.buf);
}
// 2) then delete
for (const e of entries) {
  fs.unlinkSync(abs(e.path));
  console.log(`  deleted ${e.path}`);
}
// 3) manifest
const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : { batches: [], totals: {} };
manifest.batches = manifest.batches || [];
const logicalBatchNo = manifest.batches.length + 1;
manifest.batches.push({
  batch: logicalBatchNo,
  deletedAt: now.toISOString(),
  backupDir: rel(BACKUP_DIR),
  count: entries.length,
  lines: totalLines,
  files: entries.map(({ path: p, lines, sha256 }) => ({ path: p, lines, sha256 })),
});
const allFiles = manifest.batches.flatMap((b) => b.files);
manifest.totals = {
  batches: manifest.batches.length,
  files: allFiles.length,
  lines: allFiles.reduce((a, f) => a + f.lines, 0),
  pct_of_baseline_48509: Math.round((allFiles.reduce((a, f) => a + f.lines, 0) / 48509) * 10000) / 100,
};
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
console.log(`backup: ${rel(BACKUP_DIR)}`);
console.log(`cumulative deleted: ${manifest.totals.files} files / ${manifest.totals.lines} lines (${manifest.totals.pct_of_baseline_48509}% of baseline)`);
