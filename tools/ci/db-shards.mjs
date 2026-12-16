// SPDX-License-Identifier: AGPL-3.0-only
// Splits the database test files into shards of about the same run time (#2769). vitest's own `--shard=i/n` splits by file
// name, not by time, and the two halves of the old split ran 13 and 19 minutes against a 20-minute timeout. This script
// assigns each file to a shard by its measured time (longest first, always to the lightest shard), from
// tools/ci/db-test-times.json. A file with no measured time counts as the mean of the measured files (new files tend to be
// heavier than the median, #5833), so a new file lands somewhere sensible until the times are refreshed. Every file goes to
// exactly one shard; nothing is skipped.
//
// What a file costs is its measured test time plus PER_FILE_OVERHEAD_S: vitest does not count the time to import a file's
// modules in the `NNNms` of its line, but the shard pays it (about 18% of a shard's run, #5833).
//
// Usage: node tools/ci/db-shards.mjs <index> [count]      prints the shard's files, one per line (index from 1)
//        node tools/ci/db-shards.mjs --plan [count]        prints each shard's file count and planned seconds (markdown)
//        node tools/ci/db-shards.mjs --check [count]       prints warnings (GitHub annotations) when the times are stale
//        node tools/ci/db-shards.mjs --refresh <log>...    rewrites db-test-times.json from the vitest output of green jobs
// `count` defaults to DB_SHARD_COUNT, the one number ci.yml's matrix has to follow (tools/test/db-shards.test.ts checks it).
//
// Refreshing the times: take the vitest output of the database jobs of one green run (`gh run view <run> --log`, or
// `gh api repos/<owner>/<repo>/actions/jobs/<id>/logs` per job, which is safer; the log lists `<file> (N tests) NNNms`) and pass the
// files to `--refresh`. Files the logs do not time (skipped or failed ones) keep their old entry if they still exist; entries of files that are gone
// are dropped. The plan stays valid if the times are stale, only less even, and `--check` says when to refresh.
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serialDbFiles } from '../test-db/serial-files.mjs';
import { CI_UNIT_MAX_WORKERS } from './unit-workers.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// The same patterns as the `db` project of vitest.config.ts (a test checks they still match).
export const DB_TEST_GLOBS = ['packages/*/test/**/*.db.test.ts', 'modules/*/test/**/*.db.test.ts', 'apps/kernel/test/**/*.db.test.ts'];
// The two files the "heavy files" job runs on their own (see ci.yml); they are not part of the shards.
export const HEAVY_FILES = ['apps/kernel/test/finance-search.db.test.ts', 'apps/kernel/test/archive.db.test.ts'];
// Eighteen shards (#7352, #9059): fourteen shards reached 1320 s planned (over the 1260 s budget) and hit the 30-minute
// job limit on slower runners as M3 tests landed, cancelling a shard at 30 minutes even when tests passed. Setup is about
// a minute per job, so four extra jobs add about 4 minutes of runner setup per CI run; the test time itself is the same in
// all, spread over more runners at once.
export const DB_SHARD_COUNT = 18;
// Seconds a file spends importing its modules, beyond the time vitest reports for it (measured on run 46803538551: 224 to
// 289 s of import and transform over 109 to 113 files per shard, about 2.3 s each).
export const PER_FILE_OVERHEAD_S = 2.3;
// `--check` warns when more than this share of the files has no measured time, or when the busiest shard is planned past this
// many seconds (the job limit is 1800 s and a shard is about 1 minute of setup plus its planned time, on a runner that may be
// 30% slower than the plan when many runs share the pool).
export const STALE_UNTIMED_SHARE = 0.05;
export const PLANNED_BUDGET_S = 1260;

export function dbTestFiles(root = ROOT) {
  const files = new Set();
  for (const pattern of DB_TEST_GLOBS) for (const f of globSync(pattern, { cwd: root, exclude: (name) => name === 'node_modules' })) files.add(f.split('\\').join('/'));
  return [...files].sort();
}

export function loadTimes(root = ROOT) {
  return JSON.parse(readFileSync(new URL('tools/ci/db-test-times.json', pathToFileURL(root.endsWith('/') ? root : `${root}/`)), 'utf8'));
}

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length === 0 ? 1 : s[Math.floor(s.length / 2)];
};

const mean = (values) => (values.length === 0 ? 1 : values.reduce((a, b) => a + b, 0) / values.length);

// Longest-processing-time-first: the classic greedy for balancing, within 4/3 of the best possible split.
// `fallback` is the weight of a file with no time (default: the median of the times); `overhead` is added to every file;
// `share(f)` is the part of the file's time its shard pays (default 1): a file of the `db` project runs beside another one
// (#9386), so its shard pays about half its time, while a `db-serial` file runs alone.
/**
 * @param {string[]} files
 * @param {Record<string, number>} times
 * @param {number} count
 * @param {{ fallback?: number; overhead?: number; share?: (file: string) => number }} [options]
 * @returns {{ files: string[]; seconds: number }[]}
 */
export function assignShards(files, times, count, { fallback = median(Object.values(times)), overhead = 0, share = (_file) => 1 } = {}) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`bad shard count ${count}`);
  const weight = (f) => ((times[f] ?? fallback) + overhead) * share(f);
  const shards = Array.from({ length: count }, () => ({ files: [], seconds: 0 }));
  for (const f of [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1))) {
    const lightest = shards.reduce((best, s) => (s.seconds < best.seconds ? s : best));
    lightest.files.push(f);
    lightest.seconds += weight(f);
  }
  for (const s of shards) s.files.sort();
  return shards;
}

function shardFiles(root = ROOT) {
  const heavy = new Set(HEAVY_FILES);
  return dbTestFiles(root).filter((f) => !heavy.has(f));
}

// The files of the `db` project run CI_UNIT_MAX_WORKERS at a time on CI (vitest.config.ts); the `db-serial` ones alone.
export const DB_PARALLEL_WORKERS = CI_UNIT_MAX_WORKERS;

export function plan(count = DB_SHARD_COUNT, root = ROOT) {
  const times = loadTimes(root);
  const files = shardFiles(root);
  const serial = new Set(serialDbFiles(files, root));
  const share = (f) => (serial.has(f) ? 1 : 1 / DB_PARALLEL_WORKERS);
  return assignShards(files, times, count, { fallback: mean(Object.values(times)), overhead: PER_FILE_OVERHEAD_S, share });
}

// What is stale about the times: the shard files with no entry, and the busiest shard's planned seconds against the budget.
export function staleness(count = DB_SHARD_COUNT, root = ROOT) {
  const times = loadTimes(root);
  const files = shardFiles(root);
  const untimed = files.filter((f) => times[f] === undefined);
  const shards = plan(count, root);
  const busiest = Math.max(...shards.map((s) => s.seconds));
  return { files: files.length, untimed, untimedShare: untimed.length / Math.max(files.length, 1), busiest, shards: shards.length };
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

// The per-file times in the text of vitest's output: `✓  db  <file> (N tests) NNNms` (or `db-serial`), with any log prefix or ANSI colours
// around it. A skipped file (`↓`) and a line with no time are not timed. A file listed twice keeps its last time. A line of
// `gh run view --log` starts with its job name and a tab: only the lines of the "Database tests" jobs count, because other jobs
// run the same files filtered (shared-mode-invariants) or in another setting (supabase-stack), so their times are not a full run.
export function parseVitestTimes(text) {
  const times = {};
  for (const line of text.replace(ANSI, '').split('\n')) {
    const job = line.includes('\t') ? line.slice(0, line.indexOf('\t')) : '';
    if (job !== '' && !job.startsWith('Database tests')) continue;
    const m = /\s✓\s+db(?:-serial)?\s+(\S+\.db\.test\.ts)\b.*?\s(\d+)ms\s*$/.exec(line);
    if (m) times[m[1]] = Math.round(Number(m[2]) / 100) / 10;
  }
  return times;
}

// Fresh times over the old ones: the logs' time for every file they have, the old entry for a file they do not time (a skipped
// file) that still exists, nothing for a file that is gone. Keys sorted, as the file is kept.
export function mergeTimes(old, fresh, existing) {
  const keep = new Set(existing);
  const out = {};
  for (const f of [...new Set([...Object.keys(old), ...Object.keys(fresh)])].sort()) {
    if (!keep.has(f)) continue;
    out[f] = fresh[f] ?? old[f];
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [a, ...rest] = process.argv.slice(2);
  if (a === '--plan') {
    const shards = plan(rest[0] === undefined ? DB_SHARD_COUNT : Number(rest[0]));
    console.log('| shard | files | planned seconds |\n| --- | --- | --- |');
    shards.forEach((s, i) => console.log(`| ${i + 1} of ${shards.length} | ${s.files.length} | ${Math.round(s.seconds)} |`));
  } else if (a === '--check') {
    const s = staleness(rest[0] === undefined ? DB_SHARD_COUNT : Number(rest[0]));
    console.log(`Shard timing: ${s.files - s.untimed.length} of ${s.files} files timed, busiest of ${s.shards} shards planned ${Math.round(s.busiest)}s (budget ${PLANNED_BUDGET_S}s).`);
    if (s.untimedShare > STALE_UNTIMED_SHARE) {
      console.log(`::warning title=Database shard timings are stale::${s.untimed.length} of ${s.files} database test files (${Math.round(s.untimedShare * 100)}%) have no entry in tools/ci/db-test-times.json. Refresh it from a green run: node tools/ci/db-shards.mjs --refresh <job logs> (#5833).`);
    }
    if (s.busiest > PLANNED_BUDGET_S) {
      console.log(`::warning title=Database shards are too full::the busiest shard is planned ${Math.round(s.busiest)}s, over the ${PLANNED_BUDGET_S}s budget for the 30-minute job limit. Raise DB_SHARD_COUNT in tools/ci/db-shards.mjs and the matrix in ci.yml (#5833).`);
    }
  } else if (a === '--refresh') {
    if (rest.length === 0) {
      console.error('usage: node tools/ci/db-shards.mjs --refresh <vitest log file>...');
      process.exit(2);
    }
    const fresh = {};
    for (const file of rest) Object.assign(fresh, parseVitestTimes(readFileSync(file, 'utf8')));
    if (Object.keys(fresh).length === 0) {
      console.error('no timed database test file found in the logs');
      process.exit(1);
    }
    const merged = mergeTimes(loadTimes(), fresh, dbTestFiles());
    writeFileSync(new URL('db-test-times.json', import.meta.url), `${JSON.stringify(merged, null, 1)}\n`);
    console.log(`${Object.keys(fresh).length} files timed from the logs, ${Object.keys(merged).length} in db-test-times.json`);
  } else {
    const index = Number(a);
    const count = rest[0] === undefined ? DB_SHARD_COUNT : Number(rest[0]);
    if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) {
      console.error('usage: node tools/ci/db-shards.mjs <index> [count] | --plan [count] | --check [count] | --refresh <log>...');
      process.exit(2);
    }
    const files = plan(count)[index - 1]?.files ?? [];
    if (files.length === 0) {
      console.error(`shard ${index} of ${count} has no files`);
      process.exit(1);
    }
    console.log(files.join('\n'));
  }
}
