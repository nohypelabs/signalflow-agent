#!/usr/bin/env node
/**
 * Extract the historical bug-fix corpus from git history.
 *
 * Output: reports/history/fix-commits.json
 *   [{ hash, date, subject, body, files: [{ status, path, added, deleted }] }]
 *
 * Selection: commits whose subject matches /\b(fix|bug|hotfix|perf|regression)\b/i,
 * plus commits whose body mentions "root cause", "bug", "fix", "regression".
 * The JSON is an index only; inspect a commit diff with `git show <hash>`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'reports', 'history');

const SEP = '@@COMMIT@@';
const log = execFileSync(
  'git',
  [
    'log', '--all', '--reverse',
    `--pretty=format:${SEP}%H%x1f%ad%x1f%s%x1f%b%x1e`,
    '--date=short', '--numstat', '--no-renames',
  ],
  { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
);

const commits = [];
for (const chunk of log.split(SEP)) {
  if (!chunk.trim()) continue;
  const [meta, numstat] = chunk.split('\x1e');
  const [hash, date, subject, body] = meta.split('\x1f');
  if (!hash) continue;
  commits.push({ hash: hash.trim(), date: date?.trim(), subject: (subject ?? '').trim(), body: (body ?? '').trim(), numstat: numstat ?? '' });
}

const selected = commits.filter((c) => {
  const text = `${c.subject}\n${c.body}`;
  return /\b(fix|bug|hotfix|perf|regression|correct)\b/i.test(c.subject) ||
    /root cause|bug|regression|fix(e[sd])?\b/i.test(c.body);
}).map((c) => {
  const files = c.numstat
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [added, deleted, path] = line.split('\t');
      return {
        path,
        added: added === '-' ? null : Number(added),
        deleted: deleted === '-' ? null : Number(deleted),
      };
    })
    .filter((f) => f.path);
  return {
    hash: c.hash,
    date: c.date,
    subject: c.subject,
    body: c.body,
    files,
    changedLines: files.reduce((s, f) => s + (f.added ?? 0) + (f.deleted ?? 0), 0),
  };
});

mkdirSync(outDir, { recursive: true });
const out = join(outDir, 'fix-commits.json');
writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), totalCommits: commits.length, selectedCommits: selected.length, commits: selected }, null, 2));

const byFile = new Map();
for (const c of selected) for (const f of c.files) byFile.set(f.path, (byFile.get(f.path) ?? 0) + 1);
writeFileSync(
  join(outDir, 'fix-commits-by-file.md'),
  ['# Fix/perf commits touching each file', '', `Total commits scanned: ${commits.length}; selected: ${selected.length}`, '', ...[...byFile.entries()].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${n}\t${f}`), ''].join('\n'),
);

console.log(`scanned ${commits.length} commits, selected ${selected.length} bug/perf commits`);
console.log(`wrote ${out}`);
