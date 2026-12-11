// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the server-side externally synced org slug read-only guard (ADR-0068 Step 3, #8039).
import { describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import { DomainError } from '@ludy/kernel-runtime';
import {
  EXTERNAL_ORG_SLUG_LOCKED_CODE,
  assertOrgSlugMutable,
  isOrgExternallySynced,
} from '../src/external-org-sync.ts';
import { kernelCommands } from '../src/commands.ts';

function fakeDb(linked: boolean): Db {
  const chain = {
    select: () => chain,
    where: () => chain,
    executeTakeFirst: async () => (linked ? { id: '00000000-0000-4000-8000-000000000099' } : undefined),
  };
  return {
    selectFrom: () => chain,
  } as unknown as Db;
}

describe('external org slug read-only guard (ADR-0068 Step 3, #8039)', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';

  it('returns true and refuses slug mutation with 403 EXTERNAL_ORG_SLUG_LOCKED for externally synced orgs', async () => {
    const db = fakeDb(true);
    expect(await isOrgExternallySynced(db, orgId)).toBe(true);
    await expect(assertOrgSlugMutable(db, orgId)).rejects.toMatchObject({
      code: EXTERNAL_ORG_SLUG_LOCKED_CODE,
      status: 403,
    });
    try {
      await assertOrgSlugMutable(db, orgId);
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
    }
  });

  it('returns false and allows slug mutation for local self-host orgs', async () => {
    const db = fakeDb(false);
    expect(await isOrgExternallySynced(db, orgId)).toBe(false);
    await expect(assertOrgSlugMutable(db, orgId)).resolves.toBeUndefined();
  });

  it('exposes no unguarded kernel.org.update or slug mutation command in kernelCommands', () => {
    const names = kernelCommands.map((cmd) => cmd.name);
    expect(names).not.toContain('kernel.org.update');
    expect(names).not.toContain('kernel.org.set_slug');
  });
});
