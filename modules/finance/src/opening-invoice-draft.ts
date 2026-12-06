// SPDX-License-Identifier: AGPL-3.0-only
// AI-drafted opening invoice breakdown from a pasted debt statement (#6907, Refs #6898).
// finance.opening_invoice.draft_from_statement (R1, owners and admins, human actor only):
// - Resolves (org_id, legal_entity_id) and loads the target party's in-force opening line (131 debit or 331 credit).
// - Calls @ludy/agent's draftOpeningInvoicesFromStatement(...) through the AI budget meter.
// - When AI is off, over budget, or fails, returns cleanly with aiStatus ('off' | 'budget_exceeded' | 'failed') and
//   empty draftRows instead of throwing an unhandled 500.
// - Treats every model row as tainted and runs deterministic validation via decimal.js + opening-invoice rules.
// - NEVER writes to ludy_finance.opening_invoice: the human reviews, edits, and saves via finance.opening_invoice.replace.
import { sql } from 'kysely';
import { draftOpeningInvoicesFromStatement, validateOpeningInvoiceDraftCandidates } from '@ludy/agent';
import type { MemberRole } from '@ludy/db';
import {
  zOpeningInvoiceDraftFromStatement,
  zOpeningInvoiceDraftFromStatementResult,
  type OpeningInvoiceDraftFromStatement,
  type OpeningInvoiceDraftFromStatementResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const noOpeningEntry = () =>
  new DomainError('OPENING_INVOICE_NO_OPENING_ENTRY', 409, 'Pháp nhân này chưa có bút toán số dư đầu kỳ; hãy ghi sổ số dư đầu kỳ trước khi chia theo hóa đơn');

const noOpeningLine = () =>
  new DomainError(
    'OPENING_INVOICE_NO_OPENING_LINE',
    404,
    'Không có dòng số dư đầu kỳ phải thu (131, bên Nợ) hoặc phải trả (331, bên Có) của đối tượng này trên tài khoản đã chọn; chỉ chia được các dòng đó theo hóa đơn',
  );

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo bản nháp hóa đơn đầu kỳ');

const sideOfAccount = (accountCode: string): 'receivable' | 'payable' | null =>
  accountCode.startsWith('131') ? 'receivable' : accountCode.startsWith('331') ? 'payable' : null;

export const openingInvoiceDraftFromStatement = defineCommand({
  name: 'finance.opening_invoice.draft_from_statement',
  input: zOpeningInvoiceDraftFromStatement,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: OpeningInvoiceDraftFromStatement): Promise<OpeningInvoiceDraftFromStatementResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const opening = await openingEntryInForce(ctx, entity);
    if (!opening) throw noOpeningEntry();
    const side = sideOfAccount(input.accountCode);
    if (side === null) throw noOpeningLine();

    const line = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'l.org_id').onRef('p.id', '=', 'l.party_id'))
      .select(['l.line_no', 'l.debit', 'l.credit', 'p.name as party_name'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.entry_id', '=', opening.id)
      .where('l.account_code', '=', input.accountCode)
      .where('l.party_id', '=', input.partyId)
      .where(side === 'receivable' ? sql<boolean>`l.debit > 0` : sql<boolean>`l.credit > 0`)
      .executeTakeFirst();
    if (!line) throw noOpeningLine();

    const lineAmount = canonical(new Decimal(side === 'receivable' ? line.debit : line.credit));
    const base = {
      legalEntityId: entity,
      entryId: opening.id,
      lineNo: line.line_no,
      partyId: input.partyId,
      partyName: line.party_name,
      accountCode: input.accountCode,
      openingDate: opening.entryDate,
      lineAmount,
    };

    const raw = await draftOpeningInvoicesFromStatement({
      statementText: input.statementText,
      accountCode: input.accountCode,
      partyName: line.party_name,
      openingDate: opening.entryDate,
      lineAmount,
    });

    if (raw.aiStatus === 'off') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...base,
        aiStatus: 'off',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: 'ai_off' }],
      });
    }

    if (raw.aiStatus === 'budget_exceeded') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...base,
        aiStatus: 'budget_exceeded',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: 'budget_exceeded' }],
      });
    }

    if (raw.aiStatus === 'failed') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...base,
        aiStatus: 'failed',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: raw.parseError ? 'parse_failed' : 'ai_failed' }],
      });
    }

    const validated = validateOpeningInvoiceDraftCandidates(raw.candidates, opening.entryDate, lineAmount);
    return zOpeningInvoiceDraftFromStatementResult.parse({
      ...base,
      aiStatus: 'ok',
      draftRows: validated.draftRows,
      draftTotal: validated.draftTotal,
      warnings: validated.warnings,
    });
  },
});

export const openingInvoiceDraftCommands = [openingInvoiceDraftFromStatement];
