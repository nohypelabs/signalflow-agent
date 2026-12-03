#!/usr/bin/env node
/**
 * deadcode-analyze.mjs — static reachability analyzer for the SignalFlow dashboard.
 *
 * Builds a TypeScript compiler-API module graph from the Next.js App Router surface
 * (src/app/** are framework entrypoints) and reports:
 *   - files unreachable from the app surface (and whether tests/benchmarks reach them)
 *   - files reachable only through type-only imports (not deletable without edits)
 *   - exported symbols with zero references outside their own file (compiler findReferences)
 *   - exact / near-duplicate modules (token shingles)
 *   - dynamic-import / require / import-type edges (so nothing is missed)
 *
 * Output: reports/deadcode/inventory.json
 * Usage:  node scripts/deadcode-analyze.mjs [--no-refs] [--quiet]
 *
 * Read-only. Never edits or deletes anything.
 */
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");
const OUT_DIR = path.join(ROOT, "reports", "deadcode");
const OUT_FILE = path.join(OUT_DIR, "inventory.json");
const ARGS = new Set(process.argv.slice(2));
const SKIP_REFS = ARGS.has("--no-refs");
const QUIET = ARGS.has("--quiet");

const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const abs = (p) => path.resolve(ROOT, p);
const now = () => new Date().toISOString();
function log(...a) {
  if (!QUIET) console.log(...a);
}

/* ------------------------------------------------------------------ *
 * 1. File inventory
 * ------------------------------------------------------------------ */
function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".next") continue;
        stack.push(p);
      } else if (exts.some((e) => ent.name.endsWith(e))) {
        out.push(p);
      }
    }
  }
  return out.sort();
}

const srcTs = walk(SRC, [".ts", ".tsx", ".mts"]);
const srcCss = walk(SRC, [".css"]);
const testTs = [...walk(path.join(ROOT, "tests"), [".ts", ".mts"]), ...srcTs.filter((f) => /\.test\.tsx?$/.test(f))];
const benchTs = walk(path.join(ROOT, "benchmarks"), [".ts", ".mts"]);
const rootTs = ["next.config.ts", "prisma.config.ts", "eslint.config.mjs", "vitest.config.mts"]
  .map((f) => path.join(ROOT, f))
  .filter((f) => fs.existsSync(f) && f.endsWith(".ts"));
const programRoots = [...new Set([...srcTs, ...testTs, ...benchTs, ...rootTs])];

const fileInfo = new Map(); // absPath -> {lines, sha, content}
for (const f of [...srcTs, ...srcCss]) {
  const content = fs.readFileSync(f, "utf8");
  fileInfo.set(f, {
    lines: (content.match(/\n/g) || []).length,
    sha: crypto.createHash("sha256").update(content).digest("hex"),
    content,
  });
}

/* ------------------------------------------------------------------ *
 * 2. Program + module resolution
 * ------------------------------------------------------------------ */
const cfgPath = ts.findConfigFile(ROOT, ts.sys.fileExists, "tsconfig.json");
const cfgFile = ts.readConfigFile(cfgPath, ts.sys.readFile);
const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, ROOT, undefined, cfgPath);
const options = parsedCfg.options;

const resolveHost = {
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
  realpath: ts.sys.realpath,
  getCurrentDirectory: () => ROOT,
};

function resolveSpecifier(spec, fromFile) {
  if (!spec) return null;
  // CSS / JSON / asset imports: resolve relative to the importer
  if (/\.(css|json|svg|png|ico)$/.test(spec)) {
    if (spec.startsWith(".")) {
      const p = path.resolve(path.dirname(fromFile), spec);
      return fs.existsSync(p) ? p : null;
    }
    return null;
  }
  if (!spec.startsWith(".") && !spec.startsWith("@/")) return null; // bare package
  const res = ts.resolveModuleName(spec, fromFile, options, resolveHost).resolvedModule;
  if (!res) return null;
  const f = path.resolve(res.resolvedFileName);
  return f.includes(`${path.sep}node_modules${path.sep}`) ? null : f;
}

/* ------------------------------------------------------------------ *
 * 3. AST scan: dependency edges + imported names
 * ------------------------------------------------------------------ */
const nodes = new Map(); // absPath -> {runtime:Set, typeOnly:Set, importers:Map<abs,{kind,names}>}
function node(p) {
  if (!nodes.has(p)) nodes.set(p, { runtime: new Set(), typeOnly: new Set(), importers: new Map() });
  return nodes.get(p);
}
function edge(from, to, kind, names) {
  if (!to) return;
  const n = node(from);
  (kind === "runtime" ? n.runtime : n.typeOnly).add(to);
  const tn = node(to);
  if (!tn.importers.has(from)) tn.importers.set(from, { kinds: new Set(), names: new Set() });
  const imp = tn.importers.get(from);
  imp.kinds.add(kind);
  for (const nm of names || []) imp.names.add(nm);
}

function literalText(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function scanFile(sf) {
  const file = path.resolve(sf.fileName);
  const visit = (node) => {
    // static imports
    if (ts.isImportDeclaration(node)) {
      const spec = literalText(node.moduleSpecifier);
      const target = resolveSpecifier(spec, file);
      const clause = node.importClause;
      let typeOnly = false;
      const names = [];
      if (clause) {
        if (clause.isTypeOnly) typeOnly = true;
        if (clause.name) names.push("default");
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          names.push("*");
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) names.push((el.propertyName || el.name).text);
        }
      }
      edge(file, target, typeOnly ? "type" : "runtime", names);
    }
    // re-exports
    else if (ts.isExportDeclaration(node)) {
      const spec = literalText(node.moduleSpecifier);
      if (spec) {
        const target = resolveSpecifier(spec, file);
        const names = [];
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) names.push((el.propertyName || el.name).text);
        } else names.push("*");
        const typeOnly = node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.every((e) => e.isTypeOnly));
        edge(file, target, typeOnly ? "type" : "runtime", names);
      }
    }
    // import("...") dynamic import and import("...") type
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literalText(node.arguments[0]);
      if (spec) edge(file, resolveSpecifier(spec, file), "runtime", ["*"]);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      const spec = literalText(node.arguments[0]);
      if (spec) edge(file, resolveSpecifier(spec, file), "runtime", ["*"]);
    }
    if (ts.isImportTypeNode(node)) {
      const spec = literalText(node.argument);
      if (spec) edge(file, resolveSpecifier(spec, file), "type", ["*"]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/* Language service (used for checker + findReferences) */
const scriptSnapshots = new Map();
const lsHost = {
  getScriptFileNames: () => programRoots,
  getScriptVersion: () => "0",
  getScriptSnapshot: (fileName) => {
    if (!scriptSnapshots.has(fileName)) {
      const text = ts.sys.readFile(fileName);
      if (text === undefined) return undefined;
      scriptSnapshots.set(fileName, ts.ScriptSnapshot.fromString(text));
    }
    return scriptSnapshots.get(fileName);
  },
  getCurrentDirectory: () => ROOT,
  getCompilationSettings: () => options,
  getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
  useCaseSensitiveFileNames: () => true,
};
const t0 = Date.now();
const ls = ts.createLanguageService(lsHost);
const program = ls.getProgram();
log(`[analyze] program loaded: ${program.getSourceFiles().length} source files in ${Date.now() - t0}ms`);

for (const sf of program.getSourceFiles()) {
  const file = path.resolve(sf.fileName);
  if (file.includes(`${path.sep}node_modules${path.sep}`)) continue;
  if (sf.isDeclarationFile) continue;
  scanFile(sf);
}

/* ------------------------------------------------------------------ *
 * 4. Reachability
 * ------------------------------------------------------------------ */
function bfs(seeds, { runtimeOnly = false } = {}) {
  const seen = new Set();
  const q = [];
  for (const s of seeds) {
    const p = path.resolve(s);
    if (!seen.has(p)) {
      seen.add(p);
      q.push(p);
    }
  }
  while (q.length) {
    const cur = q.shift();
    const n = nodes.get(cur);
    if (!n) continue;
    const next = new Set(n.runtime);
    if (!runtimeOnly) for (const t of n.typeOnly) next.add(t);
    for (const t of next) {
      if (!seen.has(t)) {
        seen.add(t);
        q.push(t);
      }
    }
  }
  return seen;
}

const appSeeds = srcTs.filter((f) => f.startsWith(path.join(SRC, "app") + path.sep));
const testSeeds = [...testTs, ...benchTs, ...rootTs];

const appReachable = bfs(appSeeds); // full (runtime + type) — what tsc/build needs
const appRuntime = bfs(appSeeds, { runtimeOnly: true });
const testReachable = bfs(testSeeds);

/* ------------------------------------------------------------------ *
 * 5. Per-file classification
 * ------------------------------------------------------------------ */
const srcSet = new Set(srcTs.map((f) => path.resolve(f)));
const allFilePaths = new Set();
for (const n of nodes.values()) {
  for (const t of n.runtime) allFilePaths.add(t);
  for (const t of n.typeOnly) allFilePaths.add(t);
}
for (const f of srcSet) allFilePaths.add(f);

const appSurface = new Set([...appSeeds].map((f) => path.resolve(f)));
const files = [];
for (const f of [...srcSet].sort()) {
  const info = fileInfo.get(f) || { lines: 0, sha: "" };
  const n = nodes.get(f) || { runtime: new Set(), typeOnly: new Set(), importers: new Map() };
  const importerList = [...n.importers.entries()].map(([imp, meta]) => ({
    file: rel(imp),
    kinds: [...meta.kinds].sort(),
    names: [...meta.names].sort(),
  }));
  const isAppSeed = appSurface.has(f);
  const appFull = appReachable.has(f);
  const appRun = appRuntime.has(f);
  const testReach = testReachable.has(f);
  let category;
  if (isAppSeed) category = "entrypoint";
  else if (appRun) category = "app-reachable";
  else if (appFull) category = "type-only-reachable"; // needs edits to delete
  else if (testReach) category = "test-only-reachable";
  else if (importerList.length > 0) category = "dead-in-cluster"; // importers are themselves dead
  else category = "dead-no-importer";
  files.push({
    path: rel(f),
    lines: info.lines,
    sha256: info.sha,
    category,
    importers: importerList,
    imports: {
      runtime: [...n.runtime].map(rel).sort(),
      typeOnly: [...n.typeOnly].map(rel).sort(),
    },
  });
}

const byCat = {};
for (const f of files) byCat[f.category] = (byCat[f.category] || 0) + 1;

/* ------------------------------------------------------------------ *
 * 6. Unused exports via compiler findReferences (live files only)
 * ------------------------------------------------------------------ */
const unusedExports = [];
const exportStats = { filesScanned: 0, exports: 0, unused: 0, errors: 0, skipped: 0 };
const checker = program.getTypeChecker();
const refsIndex = new Map(); // "file::name" -> {name, externalRefs, totalRefs, declKind}

function positionOfSymbol(symbol, sf) {
  for (const d of symbol.declarations || []) {
    if (path.resolve(d.getSourceFile().fileName) !== path.resolve(sf.fileName)) continue;
    if (d.name && ts.isIdentifier(d.name)) return d.name.getStart(sf);
    if (ts.isExportSpecifier(d)) return d.name.getStart(sf);
    if (ts.isExportAssignment(d)) return d.expression.getStart(sf);
  }
  // fall back to any declaration name in any file
  for (const d of symbol.declarations || []) {
    if (d.name && ts.isIdentifier(d.name)) return d.name.getStart(d.getSourceFile());
  }
  return -1;
}

if (!SKIP_REFS) {
  const tRefs = Date.now();
  const liveFiles = files
    .filter((f) => f.category === "app-reachable" || f.category === "entrypoint" || f.category === "test-only-reachable")
    .map((f) => abs(f.path));
  let done = 0;
  for (const f of liveFiles) {
    const sf = program.getSourceFile(f);
    if (!sf || sf.isDeclarationFile) continue;
    const modSymbol = checker.getSymbolAtLocation(sf);
    if (!modSymbol) continue;
    exportStats.filesScanned++;
    let exports = [];
    try {
      exports = checker.getExportsOfModule(modSymbol);
    } catch {
      continue;
    }
    for (const sym of exports) {
      exportStats.exports++;
      const name = sym.getName();
      const pos = positionOfSymbol(sym, sf);
      if (pos < 0) {
        exportStats.skipped++;
        continue;
      }
      let refs;
      try {
        refs = ls.findReferences(sf.fileName, pos);
      } catch {
        exportStats.errors++;
        continue;
      }
      if (!refs) {
        exportStats.errors++;
        continue;
      }
      let external = 0;
      let total = 0;
      for (const rs of refs) {
        for (const r of rs.references || []) {
          total++;
          if (path.resolve(r.fileName) !== path.resolve(sf.fileName)) external++;
        }
      }
      refsIndex.set(`${rel(f)}::${name}`, { external, total });
      if (external === 0) {
        unusedExports.push({ file: rel(f), name, totalRefsInFile: total });
        exportStats.unused++;
      }
    }
    done++;
    if (done % 40 === 0) log(`[analyze] findReferences: ${done}/${liveFiles.length} files (${((Date.now() - tRefs) / 1000).toFixed(1)}s)`);
  }
  log(`[analyze] findReferences done in ${((Date.now() - tRefs) / 1000).toFixed(1)}s: ${exportStats.exports} exports scanned, ${exportStats.unused} with zero external refs`);
}

/* ------------------------------------------------------------------ *
 * 7. Exact + near duplicate modules (dead/live, all src)
 * ------------------------------------------------------------------ */
function tokensOf(content) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, content);
  const out = [];
  let tok;
  while ((tok = scanner.scan()) !== ts.SyntaxKind.EndOfFileToken) {
    const text = scanner.getTokenText();
    if (!text || /^\s+$/.test(text)) continue;
    if (tok === ts.SyntaxKind.Identifier || tok === ts.SyntaxKind.StringLiteral || tok === ts.SyntaxKind.NumericLiteral) {
      out.push(text.length > 40 ? text.slice(0, 40) : text);
    } else {
      out.push(ts.SyntaxKind[tok]);
    }
  }
  return out;
}
const shingles = new Map();
for (const f of srcTs) {
  const content = fileInfo.get(f)?.content || "";
  if (content.length > 400_000) continue;
  const toks = tokensOf(content);
  const set = new Set();
  for (let i = 0; i + 4 <= toks.length; i++) set.add(toks.slice(i, i + 4).join(" "));
  if (set.size) shingles.set(f, { set, tokens: toks.length });
}
const exactGroups = new Map();
for (const f of srcTs) {
  const sha = fileInfo.get(f)?.sha;
  if (!sha) continue;
  if (!exactGroups.has(sha)) exactGroups.set(sha, []);
  exactGroups.get(sha).push(f);
}
const exactDuplicates = [...exactGroups.values()].filter((g) => g.length > 1).map((g) => g.map(rel));
const nearDuplicates = [];
const shingleList = [...shingles.entries()];
for (let i = 0; i < shingleList.length; i++) {
  const [fa, a] = shingleList[i];
  for (let j = i + 1; j < shingleList.length; j++) {
    const [fb, b] = shingleList[j];
    if (Math.max(a.tokens, b.tokens) > 3 * Math.min(a.tokens, b.tokens)) continue;
    if (a.set.size < 30 || b.set.size < 30) continue;
    let inter = 0;
    const [small, large] = a.set.size <= b.set.size ? [a.set, b.set] : [b.set, a.set];
    for (const s of small) if (large.has(s)) inter++;
    const jac = inter / (a.set.size + b.set.size - inter);
    if (jac >= 0.75) nearDuplicates.push({ a: rel(fa), b: rel(fb), jaccard: Math.round(jac * 1000) / 1000 });
  }
}

/* ------------------------------------------------------------------ *
 * 8. String-reference scan for dead candidates (repo text, outside node_modules)
 * ------------------------------------------------------------------ */
function repoTextFiles() {
  const exts = [".ts", ".tsx", ".mjs", ".cjs", ".js", ".json", ".md", ".css", ".prisma", ".yml", ".yaml", ".sh", ".txt"];
  const skipDirs = new Set(["node_modules", ".next", ".git", ".ci", "dist", "out", "build", "coverage", ".pnpm-store"]);
  const out = [];
  const walkRepo = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") && skipDirs.has(ent.name)) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (skipDirs.has(ent.name)) continue;
        walkRepo(p);
      } else if (exts.some((e) => ent.name.endsWith(e))) out.push(p);
    }
  };
  walkRepo(ROOT);
  return out;
}
const textFiles = repoTextFiles();
const textCache = new Map();
function readTextCached(f) {
  if (!textCache.has(f)) {
    try {
      textCache.set(f, fs.readFileSync(f, "utf8"));
    } catch {
      textCache.set(f, "");
    }
  }
  return textCache.get(f);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function stringRefsFor(candidateAbs) {
  const base = path.basename(candidateAbs);
  const noExt = base.replace(/\.(tsx?|mts)$/, "");
  const relPath = rel(candidateAbs); // e.g. src/components/ui/Foo.tsx
  const srcRel = relPath.replace(/^src\//, ""); // components/ui/Foo.tsx
  // strong: exact filename with extension, or path fragment with a slash
  const strongNeedles = [base, srcRel.replace(/\.(tsx?|mts)$/, ""), noExt + ".tsx", noExt + ".ts"];
  // weak: bare identifier with word boundaries (only for distinctive names)
  const weakNeedles = [];
  if (noExt.length >= 8 || /[A-Z]{2,}/.test(noExt)) weakNeedles.push(noExt);
  const hits = [];
  for (const tf of textFiles) {
    if (path.resolve(tf) === path.resolve(candidateAbs)) continue;
    const txt = readTextCached(tf);
    let best = null;
    for (const needle of strongNeedles) {
      if (needle.length < 4) continue;
      const idx = txt.indexOf(needle);
      if (idx >= 0) {
        best = { line: txt.slice(0, idx).split("\n").length, needle, strength: "strong" };
        break;
      }
    }
    if (!best) {
      for (const needle of weakNeedles) {
        const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(needle)}(?![A-Za-z0-9_$])`);
        const m = re.exec(txt);
        if (m) {
          best = { line: txt.slice(0, m.index).split("\n").length, needle, strength: "weak" };
          break;
        }
      }
    }
    if (best) hits.push({ file: rel(tf), ...best });
    if (hits.length >= 40) break;
  }
  return hits;
}

const DOC_RE = /(^reports\/|\.md$|^docs\/|^\.hermes\/|^\.agents\/|^\.claude\/)/;
const candidates = files.filter((f) => f.category === "dead-no-importer" || f.category === "dead-in-cluster" || f.category === "test-only-reachable");
const candidatePaths = new Set(candidates.map((c) => c.path));
for (const c of candidates) {
  const hits = stringRefsFor(abs(c.path));
  const refs = hits.map((h) => ({
    ...h,
    // who is referencing?
    fromCandidate: candidatePaths.has(h.file),
    doc: DOC_RE.test(h.file),
    liveSource: !candidatePaths.has(h.file) && !DOC_RE.test(h.file) && /\.(tsx?|mts|mjs|cjs|js)$/.test(h.file),
  }));
  c.refs = refs;
  // Blocking: a strong reference from a live (non-candidate, non-doc) source/script/config file
  c.blockingRefs = refs.filter((r) => r.liveSource && r.strength === "strong");
  c.liveWeakRefs = refs.filter((r) => r.liveSource && r.strength === "weak");
  c.deadRefs = refs.filter((r) => r.fromCandidate);
  c.docRefs = refs.filter((r) => r.doc);
}

/* ------------------------------------------------------------------ *
 * 9. Write inventory
 * ------------------------------------------------------------------ */
function sumLinesList(list) {
  return list.reduce((a, f) => a + (fileInfo.get(abs(f.path || f))?.lines || 0), 0);
}

const deadCandidates = candidates.filter((f) => f.category === "dead-no-importer" || f.category === "dead-in-cluster");
const testOnly = candidates.filter((f) => f.category === "test-only-reachable");
const deletable = deadCandidates.filter((f) => f.blockingRefs.length === 0 && f.liveWeakRefs.length === 0);
const reviewWeak = deadCandidates.filter((f) => f.blockingRefs.length === 0 && f.liveWeakRefs.length > 0);
const heldBlocking = deadCandidates.filter((f) => f.blockingRefs.length > 0);

const inventory = {
  generatedAt: now(),
  tool: "scripts/deadcode-analyze.mjs (TypeScript compiler API)",
  baseline: { files_src_ts: 310, lines_src_ts: 48509, note: "reports/README.md baseline" },
  counts: {
    src_ts_files: srcTs.length,
    src_css_files: srcCss.length,
    src_ts_lines: srcTs.reduce((a, f) => a + (fileInfo.get(f)?.lines || 0), 0),
    src_css_lines: srcCss.reduce((a, f) => a + (fileInfo.get(f)?.lines || 0), 0),
    app_entrypoints: appSeeds.length,
    app_reachable: byCat["app-reachable"] || 0,
    type_only_reachable: byCat["type-only-reachable"] || 0,
    test_only_reachable: byCat["test-only-reachable"] || 0,
    dead_no_importer: byCat["dead-no-importer"] || 0,
    dead_in_cluster: byCat["dead-in-cluster"] || 0,
    dead_total: deadCandidates.length,
    dead_total_lines: sumLinesList(deadCandidates),
    deletable_candidates: deletable.length,
    deletable_lines: sumLinesList(deletable),
    review_weak_refs: reviewWeak.length,
    held_blocking_refs: heldBlocking.length,
    held_test_only: testOnly.length,
    held_test_only_lines: sumLinesList(testOnly),
  },
  categories: byCat,
  unusedExports: {
    stats: exportStats,
    entries: unusedExports.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name)),
  },
  duplicates: { exact: exactDuplicates, near: nearDuplicates.sort((a, b) => b.jaccard - a.jaccard).slice(0, 100) },
  deletions: {
    deletable: deletable.map((f) => ({ path: f.path, lines: f.lines, category: f.category })),
    reviewWeak: reviewWeak.map((f) => ({ path: f.path, lines: f.lines, weakRefs: f.liveWeakRefs })),
    heldBlocking: heldBlocking.map((f) => ({ path: f.path, lines: f.lines, blockingRefs: f.blockingRefs })),
    heldTestOnly: testOnly.map((f) => ({ path: f.path, lines: f.lines })),
  },
  files,
};
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, JSON.stringify(inventory, null, 2) + "\n");

/* ------------------------------------------------------------------ *
 * 10. Console summary
 * ------------------------------------------------------------------ */
log("");
log("=== DEAD-CODE INVENTORY ===");
log(`src ts/tsx: ${inventory.counts.src_ts_files} files, ${inventory.counts.src_ts_lines} lines (baseline 310 / 48509)`);
log(`entrypoints (src/app): ${inventory.counts.app_entrypoints}`);
log(`app-reachable:        ${inventory.counts.app_reachable}`);
log(`type-only-reachable:  ${inventory.counts.type_only_reachable}  (HOLD: needs edits)`);
log(`test-only-reachable:  ${inventory.counts.test_only_reachable}  (HOLD while tests exist)`);
log(`dead-no-importer:     ${inventory.counts.dead_no_importer}`);
log(`dead-in-cluster:      ${inventory.counts.dead_in_cluster}`);
log(`deletable candidates: ${inventory.counts.deletable_candidates} files, ${inventory.counts.deletable_lines} lines`);
log(`review weak refs:     ${inventory.counts.review_weak_refs}`);
log(`held strong refs:     ${inventory.counts.held_blocking_refs}`);
log(`held test-only:       ${inventory.counts.held_test_only} files, ${inventory.counts.held_test_only_lines} lines`);
log("");
log("-- deletable candidates (no live/string refs) --");
for (const f of [...deletable].sort((a, b) => b.lines - a.lines)) log(`  ${String(f.lines).padStart(5)}  ${f.path}  [${f.category}]`);
if (reviewWeak.length) {
  log("");
  log("-- REVIEW: dead, only weak live-source refs (comment/word mentions) --");
  for (const f of reviewWeak) {
    const refs = f.liveWeakRefs.slice(0, 3).map((h) => `${h.file}:${h.line}`);
    log(`  ${String(f.lines).padStart(5)}  ${f.path}  refs: ${refs.join(", ")}`);
  }
}
if (heldBlocking.length) {
  log("");
  log("-- HELD: dead but strong live-source string refs --");
  for (const f of heldBlocking) {
    const refs = f.blockingRefs.slice(0, 3).map((h) => `${h.file}:${h.line}`);
    log(`  ${String(f.lines).padStart(5)}  ${f.path}  refs: ${refs.join(", ")}`);
  }
}
if (testOnly.length) {
  log("");
  log("-- HELD: reachable only from tests --");
  for (const f of testOnly) log(`  ${String(f.lines).padStart(5)}  ${f.path}`);
}
log("");
log(`wrote ${rel(OUT_FILE)}`);
