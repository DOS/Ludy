// SPDX-License-Identifier: AGPL-3.0-only
// The one check a coworker's note makes on the way when there is no model to ask (#8226): finance.explain.access answers whether the caller may read the books of the legal entity the note is for, by the same
// rule as the reports (resolveLegalEntity: the entity named or the org's default, LEGAL_ENTITY_NOT_ALLOWED or LEGAL_ENTITY_REQUIRED otherwise). The `explain` handlers skip the report when no model is configured
// and make this check instead, so a member who may not read an entity is refused as before and no report is read for a note that cannot come. Read only, nothing is returned but `ok`.
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const explainAccess = defineQuery({
  name: 'finance.explain.access',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    await resolveLegalEntity(ctx, input.legalEntityId);
    return { ok: true };
  },
});

export const explainAccessQueries = [explainAccess];
