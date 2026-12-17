// SPDX-License-Identifier: AGPL-3.0-only
// What setup.ts wraps around the writes a database test file shares the whole cluster for (#9386): the `db` project runs
// two files at once, so every migrate() call (which creates and grants roles, builds the template and clones it) and every
// role password runs under the cluster lock (template.ts, withClusterLock), and a file of that project may only set the
// shared test passwords (serial-files.mjs, STANDARD_TEST_PASSWORDS; the files that set others run in `db-serial`).
import { expect, inject } from 'vitest';
import { parallelPasswordRefusal, STANDARD_TEST_PASSWORDS } from './serial-files.mjs';
import { withClusterLock } from './template.ts';

// The server the tests run on, the legacy variable as the tests themselves still accept it, so the lock is never skipped
// while the tests run.
export const testRootUrl = (): string | undefined =>
  process.env['LUDY_TEST_ADMIN_URL']?.trim() || process.env['CROVE_TEST_ADMIN_URL']?.trim() || undefined;

// True in the `db` project when it runs files at once (vitest.config.ts provides it).
const runsBesideOthers = (): boolean => inject('ludyDbParallel') === true;

export function underClusterLock<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => withClusterLock(testRootUrl(), () => fn(...args));
}

// A role-password setter that refuses a password other than the shared one in a file running beside others, then sets it
// under the cluster lock. `passwordsOf` picks the role-to-password map out of the call's arguments; `roleNameOf` maps a
// name the call uses to the role it sets.
export function lockedPasswordSetter<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  passwordsOf: (args: A) => Record<string, string | undefined>,
  roleNameOf: (args: A) => (role: string) => string = () => (r) => r,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    if (runsBesideOthers()) {
      const refusal = parallelPasswordRefusal(passwordsOf(args), STANDARD_TEST_PASSWORDS, roleNameOf(args));
      if (refusal !== null) throw new Error(`${refusal} (in ${expect.getState().testPath ?? 'an unknown file'})`);
    }
    return withClusterLock(testRootUrl(), () => fn(...args));
  };
}
