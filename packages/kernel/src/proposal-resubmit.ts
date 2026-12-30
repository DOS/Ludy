// Asking again for a proposal that expired (#876, plan §8.3: 'expired' is terminal). The expired proposal stays as it
// is; kernel.proposal.resubmit makes a new pending proposal from the same source, which is approved like any other:
// - a proposal a user requested (kernel.proposal.request) runs the module's preparer again on what was sent, so every
//   check of the request (the entry still reversible, no other open reversal of it, the bank line still open, ...)
//   runs anew and the content is built from the database as it is now;
// - a proposal read from a file is proposed again from the same reading, unless the file has a newer proposal or is
//   being read again; the approval checks the invoice again when it posts it.
// An agent's proposal is not asked for again here: its causal chain belongs to the agent's run.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { PROPOSAL_CO_AUTHOR_COMMANDS, actorRef, addAuthor, eligibleApprovers, parseAuthors } from './approval.ts';
import { legalEntityMoveRefused, refuseWhileReextracting } from './extraction.ts';

// Proposals a user may ask for (kernel.proposal.request), and the module command that checks the request and builds
// the proposal from the database; it writes nothing. The title and payload come from it, never from the requester.
// A cash or bank voucher (#327) and a general journal voucher (NVK, #888) are entered by hand this way; a year-end
// closing (#889) is built from the ledger for the year named, and a month's depreciation (#919) from the register.
export const PROPOSAL_PREPARERS = {
  'finance.journal.reverse': 'finance.journal.prepare_reversal',
  'finance.voucher.record': 'finance.voucher.prepare',
  'finance.journal_voucher.record': 'finance.journal_voucher.prepare',
  'finance.closing.record': 'finance.closing.prepare',
  'finance.depreciation.record': 'finance.depreciation.prepare',
  // The close of a month of stock (#2513), built from the stock moves for the month named.
  'finance.stock.close_period': 'finance.stock.prepare_close',
  // The confirmation of a count of stock (#2513), built from the books for the count named.
  'finance.stock.count_confirm': 'finance.stock.prepare_count',
  // The posting of an approved pay run (#2532), built from the frozen run by the HR module's own command: an owner or an admin asks, an owner or an admin approves.
  'finance.payroll_posting.record': 'hr.payroll.posting.prepare',
  // The payment of a pay run's net pay or one of its remittances (#2532), built from the frozen run by the HR module's own command: an owner or an admin asks, an owner or an admin approves.
  'finance.payroll_payment.record': 'hr.payroll.payment.prepare',
  // The posting of a stored marketplace settlement (#2516), built from its lines by finance's own command: a member asks, an owner or an admin approves.
  'finance.marketplace_settlement.record': 'finance.marketplace_settlement.prepare',
  // The posting of a platform's payout (#2516), built from the settlement's lines by finance's own command: a member asks, an owner or an admin approves.
  'finance.marketplace_payout.record': 'finance.marketplace_payout.prepare',
  // The clearing of the waiting fees by the platform's invoice (#2516), built by finance's own command: a member asks, an owner or an admin approves.
  'finance.marketplace_fee_clearing.record': 'finance.marketplace_fee_clearing.prepare',
  // What opens the way to spend on an ad platform (ADR-0043 point 1, #2294): the org switch, an account's flag, a cap set or
  // raised, and launches opened again after a block. An owner asks, an owner or an admin approves.
  'ads.write.enable': 'ads.write.prepare_enable',
  'ads.account.enable_write': 'ads.account.prepare_enable_write',
  'ads.cap.set': 'ads.cap.prepare_set',
  'ads.autoboost.enable': 'ads.autoboost.prepare_enable',
  'ads.autopilot.policy_activate': 'ads.autopilot.policy_propose',
  'ads.launches.unblock': 'ads.launches.prepare_unblock',
  // A drafted campaign submitted for approval (ADR-0043, #2295, W1): the owner or an admin asks, an owner or an admin approves.
  'ads.campaign.launch': 'ads.campaign.prepare_launch',
  // What can start or raise spend on a running ad (ADR-0043, #3835, W4): an owner or an admin asks, an owner or an admin approves.
  'ads.object.resume': 'ads.object.prepare_resume',
  'ads.budget.raise': 'ads.budget.prepare_raise',
  'ads.schedule.extend': 'ads.schedule.prepare_extend',
  // A sales e-invoice draft asked to be issued (ADR-0044 point 3, #2502): a member asks, an owner or an admin approves.
  'finance.einvoice.issue': 'finance.einvoice.prepare_issue',
  // A payment to a supplier approved in Ludy (#3113 S2), built from the invoice and the supplier's active account by finance's own command: an owner or an admin asks, an owner or an admin approves.
  'finance.supplier_payment.record': 'finance.supplier_payment.prepare',
  'finance.disbursement_batch.approve_dispatch': 'finance.disbursement_batch.prepare',
  // The settlement of an approved supplier payment by its bank line (#3700 S3c), built from the payment and the line by finance's own command: an owner or an admin asks, an approver of postings approves.
  'finance.supplier_payment.settle.record': 'finance.supplier_payment.settle.prepare',
  // Standalone TK 141 employee advances, cash refunds (#11438), and expense claims (#10102, Wave 5C-B1): built from the stored draft/claim by finance's own preparer; an owner, admin, or chief accountant approves.
  'finance.advance_request.approve': 'finance.advance_request.prepare',
  'finance.advance_request.refund_approve': 'finance.advance_request.refund_prepare',
  'finance.expense_claim.approve': 'finance.expense_claim.prepare',
} as const;
export type RequestableCommand = keyof typeof PROPOSAL_PREPARERS;
export const REQUESTABLE = Object.keys(PROPOSAL_PREPARERS) as [RequestableCommand, ...RequestableCommand[]];

// legalEntityId: the legal entity the proposal belongs to, for a preparer whose payload does not name it (a reversal
// takes its entry's); see preparedEntity.
export const zPreparedProposal = z.object({
  kind: z.string().min(1),
  command: z.string().min(1),
  title: z.string().min(1).max(300),
  payload: z.record(z.string(), z.unknown()),
  legalEntityId: zId.optional(),
  // People whose decision the proposal rests on besides the requester (for example the approver of the pay run it posts): they count as authors in four-eyes (P10), so none of them
  // approves it while another eligible approver exists. Only the commands in PROPOSAL_CO_AUTHOR_COMMANDS may declare them (the database holds the same list).
  coAuthors: z.array(z.uuid()).min(1).max(10).optional(),
  // True when derived from external/customer text or AI output (propagated onto the stored proposal row).
  tainted: z.boolean().optional(),
});

// The co-authors a preparer declared, as the column stores them: refused for a command that is not in the list, one id once, none when it declared none.
export function preparedCoAuthors(draft: { command: string; coAuthors?: readonly string[] | undefined }): string[] | null {
  if (!draft.coAuthors || draft.coAuthors.length === 0) return null;
  if (!PROPOSAL_CO_AUTHOR_COMMANDS.includes(draft.command)) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
  return [...new Set(draft.coAuthors.map((id) => id.toLowerCase()))];
}

// The legal entity of a prepared proposal (#1538): the one its preparer names, else its payload's legalEntityId (the
// entity a voucher posts into, resolved by the preparer as the requester), else none, and the database gives it the
// org's default entity (b_legal_entity). A member or agent limited to other entities is refused that one by le_scope.
// A preparer naming one entity and a payload naming another is refused: the proposal would be read in one entity and
// posted into the other.
export function preparedEntity(draft: { legalEntityId?: string | undefined; payload: Record<string, unknown> }): string | undefined {
  const named = zId.safeParse(draft.payload.legalEntityId);
  const inPayload = named.success ? named.data.toLowerCase() : undefined;
  if (draft.legalEntityId) {
    if (inPayload && inPayload !== draft.legalEntityId.toLowerCase()) {
      throw new DomainError('LEGAL_ENTITY_MISMATCH', 422, 'Đề xuất ghi vào một pháp nhân khác pháp nhân của nó');
    }
    return draft.legalEntityId.toLowerCase();
  }
  return inPayload;
}

const isRequestable = (command: string): command is RequestableCommand => Object.hasOwn(PROPOSAL_PREPARERS, command);

export interface ResubmitFacts {
  status: string;
  command: string;
  authors: unknown;
  requested_by_agent: string | null;
  request_input: unknown;
  source_file_id: string | null;
  extraction_id: string | null;
  payload?: unknown;
  superseded_by?: string | null;
}

export type ResubmitSource = 'request' | 'file';

// Where a new proposal would come from, or null when the proposal cannot be asked for again: an agent's, one superseded
// by a newer proposal (#8317), one whose authors cannot be read (fail closed, as the approval does: four-eyes needs them),
// a requested one made before its request was kept, one whose payload carries an internal deferred fixed-asset end tag
// (#8506), or one with no source at all.
export function resubmitSource(p: ResubmitFacts): ResubmitSource | null {
  if (p.requested_by_agent !== null) return null;
  if (p.superseded_by !== null && p.superseded_by !== undefined) return null;
  if (parseAuthors(p.authors) === null) return null;
  if (p.payload !== null && typeof p.payload === 'object' && 'fixedAssetEnd' in p.payload && (p.payload as { fixedAssetEnd?: unknown }).fixedAssetEnd !== undefined) {
    return null;
  }
  if (
    p.payload !== null &&
    typeof p.payload === 'object' &&
    typeof (p.payload as { description?: unknown }).description === 'string' &&
    (p.payload as { description: string }).description.toUpperCase().includes('[POS-PREVIEW:')
  ) {
    return null;
  }
  if (isRequestable(p.command)) return p.request_input === null || p.request_input === undefined ? null : 'request';
  return p.source_file_id !== null && p.extraction_id !== null ? 'file' : null;
}

// Whether the user may ask for it again: a person among its authors. A file forwarded by email has no person among its
// authors; then any member who may edit it may, as they may read the file again (kernel.file.reextract).
export function mayResubmit(p: ResubmitFacts, userId: string): boolean {
  const authors = parseAuthors(p.authors);
  if (authors === null) return false;
  const people = authors.flatMap((a) => (a.type === 'user' ? [a.id] : []));
  if (people.includes(userId)) return true;
  return resubmitSource(p) === 'file' && people.length === 0;
}

export const resubmitProposal = defineCommand({
  name: 'kernel.proposal.resubmit',
  input: z.object({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  // The roles that may ask for a proposal (kernel.proposal.request) or read a file again.
  access: ['owner', 'admin', 'member'],
  target: (input) => ({ type: 'kernel.proposal', id: input.id }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới gửi lại được đề xuất');
    // Locked, so two requests to ask for it again serialize and the second finds the first's proposal.
    // A proposal read from a file: the file row first, as kernel.file.reextract locks it before the file's proposal, so
    // asking again and reading again in another entity (#1764) serialize instead of one waiting on the other's reading.
    const fileOf = await ctx.trx.selectFrom('ludy_kernel.proposal').select('source_file_id').where('org_id', '=', ctx.orgId).where('id', '=', input.id).executeTakeFirst();
    if (fileOf?.source_file_id) {
      await ctx.trx.selectFrom('ludy_kernel.file').select('id').where('org_id', '=', ctx.orgId).where('id', '=', fileOf.source_file_id).forUpdate().execute();
    }
    const old = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!old) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    if (old.status !== 'expired') throw new DomainError('PROPOSAL_NOT_EXPIRED', 409, 'Chỉ gửi lại được đề xuất đã hết hạn');
    const again = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('resubmitted_from', '=', old.id)
      .executeTakeFirst();
    if (again) throw new DomainError('PROPOSAL_RESUBMITTED', 409, 'Đề xuất này đã được gửi lại rồi', { proposalId: again.id });
    const source = resubmitSource(old);
    if (!source) {
      throw new DomainError(
        'NOT_RESUBMITTABLE',
        422,
        old.superseded_by !== null
          ? 'Đề xuất này đã được thay bằng đề xuất mới hơn nên không gửi lại được'
          : old.requested_by_agent !== null
            ? 'Đề xuất này do tác tử AI lập; nếu vẫn cần, hãy giao việc lại cho tác tử'
            : 'Đề xuất này không gửi lại được; hãy lập một đề xuất mới',
      );
    }
    if (!mayResubmit(old, ctx.actor.userId)) throw new DomainError('FORBIDDEN', 403, 'Chỉ người soạn đề xuất mới gửi lại được');
    const authors = parseAuthors(old.authors);
    if (authors === null) throw new DomainError('NOT_RESUBMITTABLE', 422, 'Đề xuất này không gửi lại được; hãy lập một đề xuất mới');

    // Recurring fixed-expense voucher drafts (#8255): share the per-(org, entity, period_ym) advisory lock and
    // duplicate guard with finance.recurring_expense.generate_drafts so resubmitting an expired draft and
    // regenerating from the recurring expenses screen can never produce two active/posted vouchers for the same period.
    const recurringGen =
      old.command === 'finance.voucher.record'
        ? await ctx.trx
            .selectFrom('ludy_finance.recurring_expense_generation')
            .select(['legal_entity_id', 'template_id', 'period_ym'])
            .where('org_id', '=', ctx.orgId)
            .where('proposal_id', '=', old.id)
            .executeTakeFirst()
        : undefined;
    if (recurringGen && recurringGen.template_id !== null) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_expense_generation:${ctx.orgId}:${recurringGen.legal_entity_id}:${recurringGen.period_ym}`}, 0))`.execute(
        ctx.trx,
      );
      const activeRecurring = await sql<{ proposal_id: string }>`
        SELECT g.proposal_id
        FROM ludy_finance.recurring_expense_generation g
        INNER JOIN ludy_kernel.proposal pr
          ON pr.org_id = g.org_id AND pr.id = g.proposal_id
        WHERE g.org_id = ${ctx.orgId}::uuid
          AND g.legal_entity_id = ${recurringGen.legal_entity_id}::uuid
          AND g.template_id = ${recurringGen.template_id}::uuid
          AND g.period_ym = ${recurringGen.period_ym}
          AND pr.status IN ('pending', 'approved', 'executed')
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT 1`.execute(ctx.trx);
      if (activeRecurring.rows[0]) {
        throw new DomainError(
          'PROPOSAL_SUPERSEDED',
          409,
          'Mẫu chi phí định kỳ này đã có đề xuất mới hơn cho cùng kỳ; hãy mở đề xuất đó',
          { proposalId: activeRecurring.rows[0].proposal_id },
        );
      }
    }

    let content: {
      kind: string;
      command: string;
      title: string;
      payload: string;
      request_input?: string;
      legal_entity_id?: string;
      source_file_id?: string | null;
      extraction_id?: string | null;
      duplicate_of?: string | null;
      tainted?: boolean;
    };
    let coAuthors: string[] | null = null;
    if (source === 'request') {
      const preparer = PROPOSAL_PREPARERS[old.command as RequestableCommand];
      const draft = zPreparedProposal.parse(await ctx.run(preparer, old.request_input));
      if (draft.command !== old.command) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      // The preparer ran again: the people it declares now, as for a new request.
      coAuthors = preparedCoAuthors(draft);
      content = {
        kind: draft.kind,
        command: draft.command,
        title: draft.title,
        payload: JSON.stringify(draft.payload),
        request_input: JSON.stringify(old.request_input),
        // The entity the preparer names now, else the expired proposal's (#1538).
        legal_entity_id: preparedEntity(draft) ?? old.legal_entity_id,
      };
    } else {
      // Only the file's newest proposal is asked for again, as kernel.file.reextract acts on it alone.
      const newest = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('source_file_id', '=', old.source_file_id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (newest?.id !== old.id) {
        throw new DomainError('PROPOSAL_SUPERSEDED', 409, 'Chứng từ này đã có đề xuất mới hơn; hãy mở đề xuất đó', { proposalId: newest?.id ?? null });
      }
      await refuseWhileReextracting(ctx, old.source_file_id, old.extraction_id);
      // A proposal moved to another entity before #1764 (its payload naming another entity than its own) is not asked
      // for again as it is: read the document again in the entity to book it in.
      const named = zId.safeParse((old.payload as { legalEntityId?: unknown } | null)?.legalEntityId);
      if (named.success && named.data.toLowerCase() !== old.legal_entity_id) throw legalEntityMoveRefused();
      content = {
        kind: old.kind,
        command: old.command,
        title: old.title,
        payload: JSON.stringify(old.payload),
        source_file_id: old.source_file_id,
        extraction_id: old.extraction_id,
        // The reading's entity, as the expired proposal had (b_legal_entity checks it against the extraction).
        legal_entity_id: old.legal_entity_id,
        // The duplicate found when the file was read; posting it checks the invoice against the books again
        // (DUPLICATE_INVOICE), so a duplicate recorded since cannot be posted twice.
        duplicate_of: old.duplicate_of,
        // The reading stays tainted; the insert trigger derives it from the extraction too.
        tainted: old.tainted,
      };
    }
    const created = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        ...content,
        // P12: who may approve it now; P10: whoever wrote the content stays an author, and so does the user asking.
        eligible_approvers: await eligibleApprovers(ctx.trx, ctx.orgId, content.command),
        authors: JSON.stringify(addAuthor(authors, actorRef(ctx.actor))),
        ...(coAuthors ? { co_authors: coAuthors } : {}),
        resubmitted_from: old.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (recurringGen) {
      await ctx.trx
        .insertInto('ludy_finance.recurring_expense_generation')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: recurringGen.legal_entity_id,
          template_id: recurringGen.template_id,
          period_ym: recurringGen.period_ym,
          proposal_id: created.id,
          created_by: ctx.actor.userId,
        })
        .execute();
    }
    ctx.audit({ proposal_id: created.id, resubmitted_from: old.id, source, proposal_command: content.command, ...(coAuthors ? { co_authors: coAuthors } : {}) });
    await ctx.activity('kernel.proposal', old.id, 'proposal.resubmitted', 'Gửi lại thành đề xuất mới');
    await ctx.activity('kernel.proposal', created.id, 'proposal.created', 'Tạo đề xuất (gửi lại)');
    await ctx.emit('kernel.proposal.created', { proposalId: created.id, kind: content.kind });
    return { proposalId: created.id };
  },
});
