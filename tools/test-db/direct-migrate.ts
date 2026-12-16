// SPDX-License-Identifier: AGPL-3.0-only
// The database test files that migrate for real rather than clone the template (#9386, setup.ts): they test what the runner
// or the migrations do to cluster-wide roles and grants, where a database cloned after those effects already happened would
// not exercise them. A file whose own path is unknown migrates for real too.
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const DIRECT_MIGRATE_PREFIXES: readonly string[] = ['packages/db/test/'];
export const DIRECT_MIGRATE_FILES: readonly string[] = [
  'apps/kernel/test/invariant/ads-token-seal.db.test.ts',
  'apps/kernel/test/invariant/ddl-watch.db.test.ts',
  'apps/kernel/test/invariant/invites.db.test.ts',
  'apps/kernel/test/invariant/kernel-invariants.db.test.ts',
  'apps/kernel/test/invariant/legacy-role-contraction.db.test.ts',
  'apps/kernel/test/invariant/member-briefing.db.test.ts',
  'apps/kernel/test/invariant/mfa-required.db.test.ts',
  'apps/kernel/test/invariant/oauth-bound-sessions.db.test.ts',
  'apps/kernel/test/invariant/offboarding.db.test.ts',
  'apps/kernel/test/invariant/refusal-audit-bound.db.test.ts',
  'apps/kernel/test/invariant/tax-code.db.test.ts',
  'apps/kernel/test/meetings-personal-erase.db.test.ts',
];

export function migratesDirectly(testPath: string | undefined): boolean {
  if (!testPath) return true;
  const rel = testPath.startsWith(ROOT) ? testPath.slice(ROOT.length) : testPath;
  const path = rel.split('\\').join('/');
  return DIRECT_MIGRATE_PREFIXES.some((p) => path.startsWith(p)) || DIRECT_MIGRATE_FILES.includes(path);
}

// True when a value of LUDY_SHARED_DATABASE asks for shared-database mode: no template then (it is always built unshared).
export function sharedModeRequested(env: Record<string, string | undefined> = process.env): boolean {
  const v = env['LUDY_SHARED_DATABASE']?.trim().toLowerCase();
  return v !== undefined && v !== '' && v !== 'false' && v !== '0';
}
