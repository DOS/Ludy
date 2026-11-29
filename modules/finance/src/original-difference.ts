// SPDX-License-Identifier: AGPL-3.0-only
// The originals (XML) that arrived after an invoice was posted, with what each says differently from the posted document (#2376, part B
// of #2335). Code reads the STORED proposal in the caller's own context (the proposal table's row security gives the Inbox's visibility:
// another org, or an entity outside the caller's scope, is not found, the same as kernel.inbox.get), then the posted document and its
// lines and each original's own reading, and compares them in `domain/original-difference.ts`. Nothing comes from the caller but the
// id, nothing is written, and no model is asked for a figure: the API process words the result afterwards (apps/kernel
// finance-original-difference-ai.ts) from closed codes only.
import { sql } from 'kysely';
import { z } from 'zod';
import { zOriginalDifference, zProposalSignature, type OriginalDifferenceView, type OriginalExplain } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { originalDifference } from './domain/original-difference.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// As many originals as the posted proposal's own list shows (kernel.inbox.get).
const ORIGINALS_LIMIT = 20;

// What the original's stored reading must hold to be compared; read defensively, as kernel.inbox.get reads the seal result.
const zReading = z.object({
  currency: z.string(),
  subtotal: z.string(),
  vatTotal: z.string(),
  total: z.string(),
  lines: z.array(z.object({ lineNo: z.number().int(), nature: z.enum(['goods', 'promotion', 'discount', 'note']), amount: z.string() })),
});

export type OriginalsFacts = Pick<OriginalExplain, 'originals'>;

export const originalDifferenceQuery = defineQuery({
  name: 'finance.original.difference',
  input: z.strictObject({ proposalId: z.uuid() }),
  access: ALL,
  handler: async (ctx, input): Promise<OriginalsFacts | null> => {
    const { rows: proposals } = await sql<{ status: string }>`
      SELECT status FROM ludy_kernel.proposal WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.proposalId}::uuid`.execute(ctx.trx);
    const proposal = proposals[0];
    if (!proposal) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    // Only a posted invoice has an original attached to it as evidence.
    if (proposal.status !== 'executed') return null;
    const runs = await ctx.trx
      .selectFrom('ludy_kernel.extraction as x')
      .innerJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'x.org_id').onRef('f.id', '=', 'x.file_id'))
      .select(['f.id as file_id', 'f.filename', 'x.created_at', 'x.original_differs', 'x.result'])
      .where('x.org_id', '=', ctx.orgId)
      .where('x.original_of_proposal_id', '=', input.proposalId)
      // The ones that differ first, so a flood of matching files cannot push the warning off the screen (as kernel.inbox.get).
      .orderBy('x.original_differs', 'desc')
      .orderBy('x.created_at', 'desc')
      .orderBy('x.id', 'desc')
      .limit(ORIGINALS_LIMIT)
      .execute();
    if (runs.length === 0) return null;
    const document = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .select(['d.id', 'd.currency', 'd.subtotal', 'd.vat_amount', 'd.total', 'd.foreign_subtotal', 'd.foreign_vat_amount', 'd.foreign_total'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.proposal_id', '=', input.proposalId)
      .executeTakeFirst();
    // The posting was reversed (the document is voided): there is nothing posted left to compare with.
    if (document) {
      const voided = await ctx.trx
        .selectFrom('ludy_finance.purchase_document_void as v')
        .select('v.document_id')
        .where('v.org_id', '=', ctx.orgId)
        .where('v.document_id', '=', document.id)
        .executeTakeFirst();
      if (voided) return null;
    }
    const lines = document
      ? await ctx.trx
          .selectFrom('ludy_finance.purchase_line as l')
          .select(['l.line_no', 'l.amount'])
          .where('l.org_id', '=', ctx.orgId)
          .where('l.document_id', '=', document.id)
          .orderBy('l.line_no')
          .execute()
      : [];
    return {
      originals: runs.map((run) => {
        const reading = zReading.safeParse(run.result);
        const signature = zProposalSignature.safeParse((run.result as { signature?: unknown } | null)?.signature);
        return {
          fileId: run.file_id,
          filename: run.filename,
          receivedAt: new Date(run.created_at).toISOString(),
          differs: run.original_differs === true,
          signature: signature.success ? signature.data : null,
          difference: document && reading.success ? differenceOf(document, lines, reading.data) : null,
        };
      }),
    };
  },
});

// The comparison, or null when a stored amount is not a decimal or does not fit the contract's shape: a reading this version cannot compare shows no difference rather than an error.
function differenceOf(
  document: Parameters<typeof originalDifference>[0],
  lines: ReadonlyArray<{ line_no: number; amount: string }>,
  reading: z.infer<typeof zReading>,
): OriginalDifferenceView | null {
  try {
    const found = originalDifference(
      document,
      lines.map((l) => ({ lineNo: l.line_no, amount: l.amount })),
      reading,
    );
    const checked = zOriginalDifference.safeParse(found);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

export const originalDifferenceQueries = [originalDifferenceQuery];
