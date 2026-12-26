// SPDX-License-Identifier: AGPL-3.0-only
// Which database test files run one at a time (#9386). The `db` project of vitest.config.ts runs two files at once on CI;
// each file has a database of its own, but roles, their passwords and memberships, sessions, locks and server settings are
// the cluster's, shared by every database on the server. A file that touches any of them runs in the `db-serial` project
// instead, one file at a time, after the `db` project has finished, so it never overlaps another file, as before #9386.
//
// A file runs serially when it migrates for real (direct-migrate.ts), when its source or a module it imports by a relative
// path matches one of SERIAL_PATTERNS, or when it sets a role password other than the shared one in
// STANDARD_TEST_PASSWORDS. A false match only costs speed; a missed one is a flake, so the patterns err on the wide side,
// and setup.ts refuses at run time a password a parallel file sets that is not the shared one.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migratesDirectly, sharedModeRequested } from './direct-migrate.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// The password each login role gets in the database tests that share the cluster at the same time. A file that sets any
// other value for a role would lock the other file's new connections out of it.
export const STANDARD_TEST_PASSWORDS = Object.freeze({
  ludy_app: 'test-app-pw',
  ludy_worker: 'test-worker-pw',
  ludy_prober: 'test-prober-pw',
  ludy_reporter: 'test-reporter-pw',
});

// What in a test's source touches state the whole cluster shares. Each pattern names why it is there.
export const SERIAL_PATTERNS = Object.freeze([
  ['role DDL', /\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP)\b/i],
  ['role comment or ownership', /\bCOMMENT\s+ON\s+ROLE\b|\bREASSIGN\s+OWNED\b|\bDROP\s+OWNED\b/i],
  // GRANT/REVOKE without ON: a role membership, which is cluster-wide (a GRANT ... ON ... is the database's own).
  ['role membership', /\bGRANT\s+(?:(?!\bON\b)[^;'`\n])*?\bTO\b|\bREVOKE\s+(?:(?!\bON\b)[^;'`\n])*?\bFROM\b/i],
  ['server settings', /\bALTER\s+SYSTEM\b|\bpg_reload_conf\b/i],
  ['sessions and locks', /\bpg_terminate_backend\b|\bpg_cancel_backend\b|\bpg_stat_activity\b|\bpg_locks\b|\bpg_advisory/i],
  ['server statistics', /\bpg_stat_statements\b|\bpg_stat_reset\b/i],
  ['replication', /replication_slot|\bSUBSCRIPTION\b|\bPUBLICATION\b/i],
  ['tablespace', /\bTABLESPACE\b/i],
  ['shared-database mode', /LUDY_SHARED_DATABASE|sharedDatabase\s*:\s*true/],
  ['whole bucket', /ListObjects|DeleteBucket|CreateBucket|emptyBucket/],
  ['fixed port', /\.listen\(\s*\d{2,5}\b/],
  // A time limit on a query or a scan would fail at random beside another file's load on the same CPU and server.
  ['wall-clock limit', /performance\.now\(\)|expect\(\s*(?:elapsed|duration|took)\w*\b|Date\.now\(\)\s*-\s*\w+\s*\)\s*\.toBeLessThan/i],
  // pg_snapshot_xmin(pg_current_snapshot()) is cluster-wide: an open transaction in another parallel test database pins
  // xmin and hides recently committed rows from /partner/v1/sync/delta (#11760).
  ['cluster snapshot xmin', /\bpg_snapshot_xmin\b|\/partner\/v1\/sync\/delta/],
]);

// Test helpers whose only cluster-wide write is the role password their callers pass: setup.ts runs that write under the
// cluster lock, and each caller's own passwords are checked like a direct setRolePasswords call. Their other matches (the
// pg_roles read, the LUDY_SHARED_DATABASE read) are not writes.
export const PASSWORD_HELPERS = Object.freeze([
  'apps/kernel/test/invariant/fixtures/db-identifiers.ts',
  'modules/sign/test/invariant/fixtures/db-identifiers.ts',
]);

// A computed key naming a role (`[ids.role('app')]`, `[roleName]`); other computed keys are left to the run-time check.
const COMPUTED_KEY_ENTRY = /\[[^[\]\n]*role[^[\]\n]*\]\s*:\s*[^,}\n]+/i;
const PASSWORD_ENTRY = /\b((?:ludy|crove)_[a-z_]+)['"]?\s*:\s*([^,}\n]+)/g;

// Why this source cannot share the cluster with another file at the same time, or [] when it can.
/**
 * @param {string} source
 * @returns {string[]}
 */
export function serialReasons(source) {
  const reasons = [];
  for (const [why, re] of SERIAL_PATTERNS) if (re.test(source)) reasons.push(why);
  // applyRolePasswords sets passwords on a client of its own, outside setup.ts's cluster lock: always serial.
  if (/\bapplyRolePasswords\b/.test(source)) reasons.push('role password without the cluster lock');
  if (/\b(?:setRolePasswords|setActiveRolePasswords)\b/.test(source)) {
    // A role name computed in the key (`[ids.role('app')]: ...`) is not known to get the shared password.
    if (COMPUTED_KEY_ENTRY.test(source)) reasons.push('role password under a computed name');
    for (const m of source.matchAll(PASSWORD_ENTRY)) {
      const standard = STANDARD_TEST_PASSWORDS[m[1]];
      const value = m[2].trim();
      if (standard === undefined || (value !== `'${standard}'` && value !== `"${standard}"`)) {
        reasons.push(`role password ${m[1]}`);
        break;
      }
    }
  }
  return reasons;
}

const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function importedFiles(file, source) {
  const out = [];
  for (const m of source.matchAll(RELATIVE_IMPORT)) {
    const target = resolve(dirname(file), m[1]);
    for (const candidate of [target, `${target}.ts`, `${target}.mjs`, join(target, 'index.ts')]) {
      if (/\.(?:ts|mts|mjs|js)$/.test(candidate) && existsSync(candidate)) {
        out.push(candidate);
        break;
      }
    }
  }
  return out;
}

// The reasons of a file and of the test helpers it imports by a relative path, followed through a few levels. Code under
// src/ is the product, which the template or the real migration already covers; only test and load-test helpers are followed.
function fileReasons(absFile, cache, depth = 0) {
  const cached = cache.get(absFile);
  if (cached) return cached;
  cache.set(absFile, []);
  let source;
  try {
    source = readFileSync(absFile, 'utf8');
  } catch {
    // An unreadable file is not known to be safe.
    const unknown = ['unreadable'];
    cache.set(absFile, unknown);
    return unknown;
  }
  const reasons = serialReasons(source);
  if (depth < 3) {
    for (const dep of importedFiles(absFile, source)) {
      const rel = relative(ROOT, dep).split('\\').join('/');
      if (!/(?:^|\/)(?:test|load)\//.test(rel) || /(?:^|\/)node_modules\//.test(rel) || PASSWORD_HELPERS.includes(rel)) continue;
      for (const r of fileReasons(dep, cache, depth + 1)) {
        const why = `${r} (in ${relative(ROOT, dep)})`;
        if (!reasons.includes(why)) reasons.push(why);
      }
    }
  }
  cache.set(absFile, reasons);
  return reasons;
}

// Whether the given repository-relative database test file runs in the `db-serial` project, and why.
/**
 * @param {string} file
 * @param {string} [root]
 * @param {Map<string, string[]>} [cache]
 * @returns {string[]}
 */
export function serialReasonsOf(file, root = ROOT, cache = new Map()) {
  if (migratesDirectly(file)) return ['migrates for real'];
  return fileReasons(resolve(root, file), cache);
}

// The files of `files` (repository-relative) that run one at a time, sorted.
/**
 * @param {string[]} files
 * @param {string} [root]
 * @returns {string[]}
 */
export function serialDbFiles(files, root = ROOT) {
  const cache = new Map();
  return files.filter((f) => serialReasonsOf(f, root, cache).length > 0).sort();
}

// Whether the `db` project runs files at once: not in shared-database mode (the run beside a host system's roles, whose
// migrations take privileges back from roles across the cluster), and not with LUDY_DB_FILE_PARALLEL=off (a way back to one file at a time without a code change).
export function dbFileParallelism(env = process.env) {
  return !sharedModeRequested(env) && env['LUDY_DB_FILE_PARALLEL']?.trim().toLowerCase() !== 'off';
}

// The password a file running beside others may set for a role, or why it may not (the files that set other passwords run
// in the `db-serial` project; setup.ts checks this at run time as the backstop of the list above).
/**
 * @param {Record<string, string | undefined>} passwords
 * @param {Readonly<Record<string, string>>} standard
 * @param {(role: string) => string} [roleName]
 * @returns {string | null}
 */
export function parallelPasswordRefusal(passwords, standard, roleName = (r) => r) {
  for (const [raw, value] of Object.entries(passwords)) {
    if (!value) continue;
    const role = roleName(raw);
    if (standard[role] !== value) {
      const use = standard[role] === undefined ? 'no password for that role' : `'${standard[role]}'`;
      return `a database test running beside another file set the password of ${role} to a value other than the shared test password; other files' connections as ${role} would fail. Use ${use} or let tools/test-db/serial-files.mjs run the file in the db-serial project (#9386)`;
    }
  }
  return null;
}
