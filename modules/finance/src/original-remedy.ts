// SPDX-License-Identifier: AGPL-3.0-only
// What a person may do about an original (XML) that differs from its posted invoice or is not verified (#2376 B2): reverse the posting, then read the original again. Both steps are commands that already exist
// (finance.journal.reverse through kernel.proposal.request and its approval, which also voids the purchase document; kernel.file.reextract, which makes a new pending proposal from the original once the document
// is voided), so this file only reads: it says which step is open and, where none is, why, as a code the screen words. Code reads the STORED proposal in the caller's own context (the Inbox's visibility: another
// org, or an entity outside the caller's scope, is not found), the posted document, its entry and the originals' own rows. Nothing comes from the caller but the id, nothing is written, and no model is involved.
// The invoice's date in a locked period means no button: the books of that period are closed, so how to correct it (a supplementary declaration included) is the accountant's call. Every other refusal (a reversal date
// inside a lock, a supplier payment that is settled, a second request) stays with the commands themselves, which answer it when the button is pressed.
import { sql } from 'kysely';
import { z } from 'zod';
import type { OriginalRemedy } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { periodLockedThrough } from './period-lock.ts';
import { OPEN_REVERSAL_STATUSES, REVERSAL_KIND } from './reversal.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PURCHASE_SOURCE = 'finance.purchase_document';
// As many originals as the posted proposal's own list shows (kernel.inbox.get).
const ORIGINALS_LIMIT = 20;

export const originalRemedyQuery = defineQuery({
  name: 'finance.original.remedy',
  input: z.strictObject({ proposalId: z.uuid() }),
  access: ALL,
  handler: async (ctx, input): Promise<OriginalRemedy | null> => {
    const { rows: proposals } = await sql<{ status: string }>`
      SELECT status FROM ludy_kernel.proposal WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.proposalId}::uuid`.execute(ctx.trx);
    const proposal = proposals[0];
    if (!proposal) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    if (proposal.status !== 'executed') return null;
    // The originals that need a look: their figures differ or their signature is not verified (the same rule as the notification, #2335).
    const runs = await ctx.trx
      .selectFrom('ludy_kernel.extraction as x')
      .innerJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'x.org_id').onRef('f.id', '=', 'x.file_id'))
      .select(['f.id as file_id', 'f.filename', 'x.original_differs', sql<string | null>`x.result -> 'signature' ->> 'status'`.as('signature')])
      .where('x.org_id', '=', ctx.orgId)
      .where('x.original_of_proposal_id', '=', input.proposalId)
      .orderBy('x.original_differs', 'desc')
      .orderBy('x.created_at', 'desc')
      .orderBy('x.id', 'desc')
      .limit(ORIGINALS_LIMIT)
      .execute();
    const needing = runs.filter((r) => r.original_differs === true || r.signature !== 'verified');
    if (needing.length === 0) return null;
    const document = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .select(['d.id', 'd.invoice_date'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.proposal_id', '=', input.proposalId)
      .executeTakeFirst();
    if (!document) return null;
    const voided = await ctx.trx
      .selectFrom('ludy_finance.purchase_document_void as v')
      .select('v.document_id')
      .where('v.org_id', '=', ctx.orgId)
      .where('v.document_id', '=', document.id)
      .executeTakeFirst();
    if (voided) {
      // The proposal each original's new reading made (a reading other than the one that attached it), newest first.
      const made = await ctx.trx
        .selectFrom('ludy_kernel.proposal as p')
        .innerJoin('ludy_kernel.extraction as x', (join) => join.onRef('x.org_id', '=', 'p.org_id').onRef('x.id', '=', 'p.extraction_id'))
        .select(['p.id', 'x.file_id'])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.id', '!=', input.proposalId)
        .where('x.file_id', 'in', needing.map((r) => r.file_id))
        .where('x.original_of_proposal_id', 'is', null)
        .orderBy('p.created_at', 'desc')
        .orderBy('p.id', 'desc')
        .execute();
      const newest = new Map<string, string>();
      for (const row of made) if (!newest.has(row.file_id)) newest.set(row.file_id, row.id);
      return { state: 'voided', originals: needing.map((r) => ({ fileId: r.file_id, filename: r.filename, rereadProposalId: newest.get(r.file_id) ?? null })) };
    }
    const entry = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as e')
      .select(['e.id', 'e.entry_date', 'e.legal_entity_id'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.source_type', '=', PURCHASE_SOURCE)
      .where('e.source_id', '=', document.id)
      .where('e.reverses_entry_id', 'is', null)
      .executeTakeFirst();
    if (!entry) return { state: 'cannot' };
    const open = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', REVERSAL_KIND)
      .where('status', 'in', OPEN_REVERSAL_STATUSES)
      .where(sql<string>`pg_catalog.lower(payload->>'entryId')`, '=', entry.id)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    if (open) return { state: 'reversal_pending', reversalProposalId: open.id };
    // Both are YYYY-MM-DD, so string order is date order.
    const lockedThrough = await periodLockedThrough(ctx, entry.legal_entity_id);
    if (lockedThrough !== null && document.invoice_date <= lockedThrough) return { state: 'locked', lockedThrough };
    return { state: 'can_reverse', entryId: entry.id, entryDate: entry.entry_date };
  },
});

export const originalRemedyQueries = [originalRemedyQuery];
