// SPDX-License-Identifier: AGPL-3.0-only
// The docs-only fast path of ci.yml and e2e.yml (#9454): a pull request whose every changed file is plain prose that no build,
// test or job reads skips the heavy jobs (typecheck, unit and database shards, images, Playwright). `Docs check`, `Secret scan`
// and protected.yml still run on it, and the two required gate jobs pass on `docs_only=true` alone.
//
// Fail closed: a push, a pull request from dev, main or release (its head is a commit a deploy checks), a checkout that is not
// the merge commit GitHub made, a failed or empty diff, or any one path that is not docs gives `docs_only=false`, so the full
// matrix runs. It never fails the job itself: an error means "run everything", not "red".
//
// The workflows run the base branch's copy of this file (git show HEAD^1:tools/ci/docs-only.mjs), never the PR's, so a PR
// cannot widen the fast path for itself; a base without it runs the full matrix.
//
// Usage (in the `changes` job of ci.yml and e2e.yml, on a checkout of the merge commit with fetch-depth 2):
//   node <copy of docs-only.mjs>    writes docs_only=true|false to $GITHUB_OUTPUT (or prints it without one)
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Markdown that code, a test or a CI job reads, so a change to it can turn a check red: these never take the fast path.
// tools/test/docs-only.test.ts finds the Markdown paths the code reads and fails when one of them is missing here.
export const READ_BY_CODE = [
  // Agent policy and authority: read by sessions at run time and the security review, so never "just docs"
  // (docs/product-owner-config.md says so in its header). protected.yml still runs on them; the full matrix does too.
  /^(?:AGENTS|CLAUDE|CLA|GEMINI)\.md$/,
  /(?:^|\/)agent-autonomy\.md$/,
  /(?:^|\/)auth\//, // protected path segment in tools/ci/protected-paths.mjs
  /(?:^|\/)test\/invariant\//, // protected invariant suite path segment
  /(?:^|\/)node_modules\//, // never treat a node_modules path as docs
  /^docs\/product-owner-config\.md$/,
  /^docs\/security\//, // security docs (including invariant-suite.md) never skip full CI
  /^DESIGN\.md$/, // tools/test/design-tokens.test.ts checks every token rule against its text
  /^docs\/generated\//, // generated files, checked against their generator (apps/kernel/test/agent-autonomy.test.ts)
  /^docs\/adr\//, // the migration lint's contract header names an ADR file of this directory (tools/ci/migration-lint.mjs)
  /^docs\/runbooks\/meetings-eval-scripts\//, // the meeting Q&A gold set (packages/agent/test/meeting-ask-gold-lines.ts)
  /^docs\/runbooks\/mcp-wake-webhook\.md$/, // tools/test/mcp-conformance.test.ts
  /^docs\/research\/vietqr-bin-[\w.-]+\.md$/, // packages/l10n-vn/test/vietqr.test.ts
];

// A docs path: a Markdown file at the root or under docs/, and nothing a check reads. Only plain path characters: a name with
// a space, a quote, a control character or `..` is not docs, so it can never be mistaken for one.
export function isDocPath(path) {
  if (typeof path !== 'string' || !/^[\w./-]+$/.test(path) || path.split('/').some((p) => p === '' || p === '.' || p === '..')) return false;
  if (!/^(?:[\w.-]+|docs\/[\w./-]+)\.md$/.test(path)) return false;
  return !READ_BY_CODE.some((re) => re.test(path));
}

// True only for a non-empty list in which every path is docs.
export function isDocsOnly(paths) {
  return Array.isArray(paths) && paths.length > 0 && paths.every(isDocPath);
}

function git(args, cwd) {
  // git's own messages never reach the log (stderr ignored): only the counts this file prints do.
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
// A line that names a file of the checkout: it reads the repository root or the file's own directory.
const REPO_RELATIVE = /import\.meta\.(?:url|dirname)|__dirname|\bROOT\b|\brepoRoot\b|process\.cwd\(\)/;
const LITERAL = /'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g;

// The repository paths (a Markdown file, or a prefix of the files read: a directory or a name's start) that source code reads (for tools/test/docs-only.test.ts): on a line
// that resolves from the checkout, the string literals joined with `/` (join(ROOT, 'docs', 'adr') and `${ROOT}docs/adr` alike),
// cut from the first `docs/`; and a root `NAME.md` passed straight to a `read(...)` helper. A heuristic, so READ_BY_CODE also
// lists each file a reviewer found by hand. decide() also applies the scan at run time, so a new Markdown file under a path the
// code reads takes the full matrix even before READ_BY_CODE names it.
export function markdownReadsByCode(root) {
  const files = git(['ls-files', '-z', '--', 'apps', 'modules', 'packages', 'tools', 'e2e', 'test'], root)
    .split('\0')
    .filter((f) => SOURCE.test(f) && !f.includes('node_modules/'));
  const hits = new Map();
  const add = (path, file) => {
    if (!hits.has(path)) hits.set(path, file);
  };
  for (const file of files) {
    const text = readFileSync(`${root}/${file}`, 'utf8');
    for (const line of text.split('\n')) {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
      for (const m of line.matchAll(/\bread\(\s*['"`]([A-Z][\w-]*\.md)['"`]/g)) add(m[1], file);
      if (!REPO_RELATIVE.test(line)) continue;
      const parts = [...line.matchAll(LITERAL)].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, ''));
      const joined = parts.join('/').replace(/\/{2,}/g, '/');
      for (const m of joined.matchAll(/(?:^|\/)(docs\/[\w./-]*[\w-])/g)) {
        const md = m[1].indexOf('.md');
        add(md === -1 ? m[1].replace(/\/+$/, '') : m[1].slice(0, md + 3), file);
      }
    }
  }
  return hits;
}

// A protected branch as a pull request's head: its commits are the ones deploy.yml checks the required gates on.
const PROTECTED_HEADS = new Set(['dev', 'main', 'release']);
const DISALLOWED_GIT_MODES = new Set(['120000', '160000']);

// The paths a pull request changes: its merge commit against the first parent (the base it merges into). --raw --no-renames
// lists both sides of a rename and rejects symlinks (120000) and submodules (160000), staying in parity with ci-scope.mjs.
export function changedPaths() {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
  if (parents.length !== 3) throw new Error(`HEAD is not a two-parent merge commit (${parents.length - 1} parents)`);
  const raw = git(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--raw', '--no-renames', '-z', 'HEAD^1', 'HEAD']);
  if (raw === '') return [];
  const fields = raw.split('\0');
  if (fields[fields.length - 1] !== '') throw new Error('unterminated raw diff output');
  fields.pop();
  if (fields.length % 2 !== 0) throw new Error('odd field count in raw diff output');
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i] ?? '';
    const filePath = fields[i + 1] ?? '';
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta);
    if (!match) throw new Error('unexpected raw diff metadata record');
    if (match[3] === 'R' || match[3] === 'C') throw new Error('unexpected rename/copy in --no-renames diff');
    if (DISALLOWED_GIT_MODES.has(match[1] ?? '') || DISALLOWED_GIT_MODES.has(match[2] ?? '')) {
      throw new Error('symlink or gitlink change requires full CI');
    }
    if (!filePath) throw new Error('empty path in raw diff output');
    paths.push(filePath);
  }
  return paths;
}

// `reads` is a function giving the path prefixes the checkout's code reads (markdownReadsByCode): a file under one is not docs,
// whether or not READ_BY_CODE lists it yet.
export function decide(eventName, headRef, list = changedPaths, reads = () => [...markdownReadsByCode(process.cwd()).keys()]) {
  if (eventName !== 'pull_request') return { docsOnly: false, reason: `event ${eventName || '<none>'} always runs the full matrix` };
  if (typeof headRef !== 'string' || headRef === '' || PROTECTED_HEADS.has(headRef) || headRef.startsWith('release/')) {
    return { docsOnly: false, reason: 'a pull request from a protected branch (or with no head branch) always runs the full matrix' };
  }
  let paths;
  let prefixes;
  try {
    paths = list();
    prefixes = [...reads()];
  } catch (error) {
    return { docsOnly: false, reason: `could not list the changed files (${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'})` };
  }
  const read = (p) => prefixes.some((prefix) => p === prefix || p.startsWith(prefix));
  const other = paths.filter((p) => !isDocPath(p) || read(p)).length;
  if (paths.length === 0) return { docsOnly: false, reason: 'no changed files found' };
  if (other > 0) return { docsOnly: false, reason: `${other} of ${paths.length} changed file(s) are not docs` };
  return { docsOnly: true, reason: `all ${paths.length} changed file(s) are docs` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let result;
  try {
    result = decide(process.env.GITHUB_EVENT_NAME ?? '', process.env.HEAD_REF ?? '');
  } catch {
    result = { docsOnly: false, reason: 'unexpected error' };
  }
  // Counts only, never a path: a file name is PR-controlled text and must not reach the log as a workflow command (#1786).
  console.log(`docs_only=${result.docsOnly}: ${result.reason}`);
  const line = `docs_only=${result.docsOnly}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
}
