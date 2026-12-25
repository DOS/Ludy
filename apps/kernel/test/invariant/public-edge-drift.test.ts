// SPDX-License-Identifier: AGPL-3.0-only
// Ensures orgless resolvers are audited as protected paths.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: no types for this CI script
import { classify } from '../../../../tools/ci/protected-paths.mjs';

describe('orgless public resolvers drift guard', () => {
  it('ensures every orgless resolver is protected', () => {
    const out = execFileSync('git', ['grep', '-l', 'runtime.orgless(', 'apps/kernel/src/'], { encoding: 'utf8' });
    const files = out.split('\n').filter(Boolean);
    const hits = classify(files);
    for (const file of files) {
      if (
        [
          'apps/kernel/src/inbound.ts',
          'apps/kernel/src/http.ts',
          'apps/kernel/src/rpc.ts',
          'apps/kernel/src/kernel.ts',
          'apps/kernel/src/mail-events.ts',
          'apps/kernel/src/user-disable.ts',
          'apps/kernel/src/ads-deletion.ts',
          'apps/kernel/src/bank-feed-hook.ts',
          'apps/kernel/src/payment-collection-hook.ts',
          'apps/kernel/src/marketplace-push-hook.ts',
          'apps/kernel/src/meeting-hook.ts',
          'apps/kernel/src/sign-hook.ts',
          'apps/kernel/src/meta-deletion.ts',
          'apps/kernel/src/meta-previous-signatures.ts',
          'apps/kernel/src/org-purge.ts'
        ].includes(file) ||
        file.endsWith('-worker.ts')
      ) {
        continue;
      }
      expect(hits.some((h: any) => h.path === file), `${file} with orgless must be a protected path`).toBe(true);
    }
  });
});
