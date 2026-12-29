// SPDX-License-Identifier: AGPL-3.0-only
// Finance customs commands & queries (Wave 39-4a, Refs #13836):
// - finance.customs.parse: read-only VNACCS .xml/.xlsx/.csv/structured declaration parser
// - finance.customs.reconcile: read-only 3-way tie-out against live ledger TK 33312/1331/3333/3332/33381
// - finance.customs.stage_proposal: stages an unposted R3 journal voucher proposal via kernel.proposal.request
//   (zero auto-posting; every posting still requires human approval under P10/P11/P12).
// Strictly respects ADR-0036 O3 (zero GDT password/CAPTCHA handling) and leaves 05/QTT-TNCN out of scope.
import { sql } from 'kysely';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  JOURNAL_VOUCHER_COMMAND,
  zCustomsParseAsk,
  zCustomsReconcileAsk,
  zCustomsStageProposalAsk,
  type CustomsParseOut,
  type CustomsReconcileOut,
  type CustomsStageProposalOut,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { booksOn, regimeOf } from './books.ts';
import {
  CustomsTieOutError,
  buildCustomsDraftVouchers,
  reconcileCustomsImportVat,
  selectCustomsDraftByKind,
  type CustomsLedgerSnapshot,
} from './domain/customs-vat-tieout.ts';
import { CustomsParseError, parseVnaccsCustomsDeclarations } from './domain/vnaccs-parser.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface CustomsLedgerRow {
  account_group: string;
  period_debit: string;
  period_credit: string;
  closing_debit: string;
  closing_credit: string;
  row_count: string;
}

async function loadCustomsLedgerSnapshot(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
): Promise<{ ledger: CustomsLedgerSnapshot; hasLedgerActivity: boolean }> {
  // Single read-only snapshot matching vat-ledger-tie.ts rules:
  // exclude reversals and reversed entries, keep only latest revision of each source entry.
  const { rows } = await sql<CustomsLedgerRow>`
    SELECT
      CASE
        WHEN l.account_code LIKE '33312%' THEN '33312'
        WHEN l.account_code LIKE '1331%' THEN '1331'
        WHEN l.account_code LIKE '3333%' THEN '3333'
        WHEN l.account_code LIKE '3332%' THEN '3332'
        WHEN l.account_code LIKE '33381%' THEN '33381'
      END AS account_group,
      COALESCE(pg_catalog.sum(l.debit) FILTER (WHERE e.entry_date >= ${from}::date), 0)::text AS period_debit,
      COALESCE(pg_catalog.sum(l.credit) FILTER (WHERE e.entry_date >= ${from}::date), 0)::text AS period_credit,
      COALESCE(pg_catalog.sum(l.debit), 0)::text AS closing_debit,
      COALESCE(pg_catalog.sum(l.credit), 0)::text AS closing_credit,
      pg_catalog.count(*)::text AS row_count
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${to}::date
      AND (
        l.account_code LIKE '33312%'
        OR l.account_code LIKE '1331%'
        OR l.account_code LIKE '3333%'
        OR l.account_code LIKE '3332%'
        OR l.account_code LIKE '33381%'
      )
      AND e.reverses_entry_id IS NULL
      AND ${latestRevision('e')}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
    GROUP BY account_group`.execute(ctx.trx);

  const byGroup = new Map(rows.map((r) => [r.account_group, r]));
  const r33312 = byGroup.get('33312');
  const r1331 = byGroup.get('1331');
  const r3333 = byGroup.get('3333');
  const r3332 = byGroup.get('3332');
  const r33381 = byGroup.get('33381');

  const closingDebit = r33312?.closing_debit ?? '0';
  const closingCredit = r33312?.closing_credit ?? '0';
  // Compute closing net (credit minus debit) using SQL decimal text via JS string or Decimal in domain.
  const hasLedgerActivity =
    Number(r33312?.row_count ?? '0') > 0 ||
    Number(r1331?.row_count ?? '0') > 0 ||
    Number(r3333?.row_count ?? '0') > 0 ||
    Number(r3332?.row_count ?? '0') > 0 ||
    Number(r33381?.row_count ?? '0') > 0;

  const net = new Decimal(closingCredit).minus(closingDebit);
  return {
    ledger: {
      tb33312PeriodCredit: r33312?.period_credit ?? '0',
      tb33312PeriodDebit: r33312?.period_debit ?? '0',
      tb33312ClosingNet: net.isZero() ? '0' : net.toFixed(),
      tb1331PeriodDebit: r1331?.period_debit ?? '0',
      tb3333PeriodCredit: r3333?.period_credit ?? '0',
      tb3332PeriodCredit: r3332?.period_credit ?? '0',
      tb33381PeriodCredit: r33381?.period_credit ?? '0',
    },
    hasLedgerActivity,
  };
}

function mapParseError(error: unknown): never {
  if (error instanceof CustomsParseError) {
    const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : error.code === 'TENANT_TAX_CODE_MISMATCH' ? 403 : 422;
    throw new DomainError(error.code, status, error.message);
  }
  throw error;
}

function mapTieOutError(error: unknown): never {
  if (error instanceof CustomsTieOutError) {
    const status = error.code === 'TENANT_SCOPE_MISMATCH' ? 403 : 422;
    throw new DomainError(error.code, status, error.message);
  }
  throw error;
}

export const customsParseQuery = defineQuery({
  name: 'finance.customs.parse',
  input: zCustomsParseAsk,
  access: ALL,
  handler: async (ctx, input): Promise<CustomsParseOut> => {
    if (!input.file && (!input.declarations || input.declarations.length === 0)) {
      throw new DomainError('EMPTY_DECLARATION', 422, 'Provide either a VNACCS file (.xml, .xlsx, .csv) or structured declarations');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    try {
      const source = input.file
        ? {
            kind: 'file' as const,
            filename: input.file.filename,
            content: new Uint8Array(Buffer.from(input.file.contentBase64, 'base64')),
            ...(input.file.mimeType ? { mimeType: input.file.mimeType } : {}),
          }
        : {
            kind: 'structured' as const,
            declarations: input.declarations ?? [],
          };

      const result = parseVnaccsCustomsDeclarations(source, {
        orgId: ctx.orgId,
        legalEntityId,
        period: input.period,
        ...(org?.tax_code ? { clientTaxCode: org.tax_code } : {}),
        numberLocale: input.numberLocale,
        outOfPeriodPolicy: input.outOfPeriodPolicy,
        ...(input.sheetName ? { sheetName: input.sheetName } : {}),
        ...(input.sheetIndex !== undefined ? { sheetIndex: input.sheetIndex } : {}),
      });
      return {
        period: input.period,
        legalEntityId,
        declarations: [...result.declarations],
        skippedOutOfPeriodCount: result.skippedOutOfPeriodCount,
        totals: result.totals,
        warnings: [...result.warnings],
      };
    } catch (error) {
      mapParseError(error);
    }
  },
});

export const customsReconcileQuery = defineQuery({
  name: 'finance.customs.reconcile',
  input: zCustomsReconcileAsk,
  access: ALL,
  handler: async (ctx, input): Promise<CustomsReconcileOut> => {
    const period = vatPeriod(input.period);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const books = await booksOn(ctx, legalEntityId, period.to);
    const regime = regimeOf(books);
    const { ledger, hasLedgerActivity } = await loadCustomsLedgerSnapshot(ctx, legalEntityId, period.from, period.to);

    try {
      return reconcileCustomsImportVat({
        orgId: ctx.orgId,
        legalEntityId,
        period: input.period,
        regime,
        declarations: input.declarations,
        ...(input.gntReceipts !== undefined ? { gntReceipts: input.gntReceipts } : {}),
        ledger,
        hasLedgerActivity,
        ...(input.htkkCt23a !== undefined ? { htkkCt23a: input.htkkCt23a } : {}),
        ...(input.htkkCt24a !== undefined ? { htkkCt24a: input.htkkCt24a } : {}),
        ...(input.toleranceVnd !== undefined ? { toleranceVnd: input.toleranceVnd } : {}),
      });
    } catch (error) {
      mapTieOutError(error);
    }
  },
});

export const customsStageProposalCommand = defineCommand({
  name: 'finance.customs.stage_proposal',
  input: zCustomsStageProposalAsk,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<CustomsStageProposalOut> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in users can stage customs journal proposals');
    }
    const period = vatPeriod(input.period);
    if (input.entryDate < period.from || input.entryDate > period.to) {
      throw new DomainError('OUT_OF_PERIOD', 422, `Entry date ${input.entryDate} must fall within period ${input.period}`);
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const books = await booksOn(ctx, legalEntityId, input.entryDate);
    const regime = regimeOf(books);
    const { ledger, hasLedgerActivity } = await loadCustomsLedgerSnapshot(ctx, legalEntityId, period.from, period.to);

    let reconciled: CustomsReconcileOut;
    try {
      reconciled = reconcileCustomsImportVat({
        orgId: ctx.orgId,
        legalEntityId,
        period: input.period,
        regime,
        declarations: input.declarations,
        ...(input.gntReceipts !== undefined ? { gntReceipts: input.gntReceipts } : {}),
        ledger,
        hasLedgerActivity,
      });
    } catch (error) {
      mapTieOutError(error);
    }

    const drafts = buildCustomsDraftVouchers({
      period: input.period,
      entryDate: input.entryDate,
      vnaccsImportVatVnd: reconciled.totals.vnaccsImportVatVnd,
      vnaccsImportDutyVnd: reconciled.totals.vnaccsImportDutyVnd,
      gntImportVatPaidVnd: reconciled.totals.gntImportVatPaidVnd,
      ...(input.bankAccountCode ? { bankAccountCode: input.bankAccountCode } : {}),
      ...(input.inventoryAccountCode ? { inventoryAccountCode: input.inventoryAccountCode } : {}),
    });
    const draft = selectCustomsDraftByKind(drafts, input.draftKind);
    if (!draft) {
      throw new DomainError('EMPTY_DRAFT', 422, `No non-zero amount available for customs draft kind "${input.draftKind}"`);
    }

    // Stage through existing Runtime.execute() approval workflow (zero auto-posting).
    const proposal = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: JOURNAL_VOUCHER_COMMAND,
      input: {
        date: draft.date,
        description: draft.description,
        legalEntityId,
        lines: draft.lines.map((l) => ({
          account: l.account,
          partyId: null,
          debit: l.debit,
          credit: l.credit,
          ...(l.memo ? { memo: l.memo } : {}),
        })),
      },
    });

    ctx.audit({
      period: input.period,
      legal_entity_id: legalEntityId,
      draft_kind: draft.kind,
      proposal_id: proposal.proposalId,
    });

    return {
      proposalId: proposal.proposalId,
      draftKind: draft.kind,
      total: draft.total,
      entryDate: draft.date,
      description: draft.description,
      status: 'pending',
    };
  },
});

export const customsQueries = [customsParseQuery, customsReconcileQuery] as const;
export const customsCommands = [customsStageProposalCommand] as const;
