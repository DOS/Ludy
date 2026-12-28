// SPDX-License-Identifier: AGPL-3.0-only
// The stall limit of git over HTTP in the workflows that gate a merge and the beta deploy (#13592). Git waits without end on a connection that stops sending, so a hung fetch in actions/checkout
// ran jobs into their time limit and turned dev-ci red with no failed test. With the limit the fetch fails after a minute and actions/checkout tries again (3 attempts).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// The lines of the workflow's own `env:` block (two spaces deep), not a job's or a step's.
function workflowEnv(file: string): Record<string, string> {
  const lines = readFileSync(`${ROOT}.github/workflows/${file}`, 'utf8').split('\n');
  const start = lines.indexOf('env:');
  expect(start, `${file} has a workflow-level env`).toBeGreaterThan(-1);
  const env: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {2}([A-Z_]+): '([^']*)'$/.exec(line);
    if (!entry) break;
    env[entry[1]!] = entry[2]!;
  }
  return env;
}

describe('a stalled git fetch fails and is retried (#13592)', () => {
  // dev-ci.yml calls ci.yml and e2e.yml; a called workflow does not inherit the caller's env, so each file sets its own.
  for (const file of ['ci.yml', 'e2e.yml', 'protected.yml']) {
    it(`${file} sets git's low-speed limit for every job`, () => {
      expect(workflowEnv(file)).toMatchObject({ GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '60' });
      // Set once: no job or step overrides it.
      expect(readFileSync(`${ROOT}.github/workflows/${file}`, 'utf8').match(/GIT_HTTP_LOW_SPEED_/g)).toHaveLength(2);
    });
  }
});
