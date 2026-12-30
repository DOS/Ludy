// SPDX-License-Identifier: AGPL-3.0-only
// Finance customs commands & queries (Wave 39-4a, Refs #13836):
// - finance.customs.parse: read-only VNACCS .xml/.xlsx/.csv/structured declaration parser
// - finance.customs.reconcile: read-only 3-way tie-out against live ledger TK 33312/1331/3333/3332/33381
// - finance.customs.xml_preview: read-only 01/GTGT HTKK XML builder with [23a]/[24a] auto-defaults & overrides
// - finance.customs.stage_proposal: stages an unposted R3 journal voucher proposal via kernel.proposal.request
//   with advisory-lock duplicate guards and shortfall checks (zero auto-posting).
// Strictly respects ADR-0036 O3 (zero GDT password/CAPTCHA handling) and leaves 05/QTT-TNCN out of scope.
import { inflateRawSync } from 'node:zlib';
import { sql } from 'kysely';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  JOURNAL_VOUCHER_COMMAND,
  zCustomsParseAsk,
  zCustomsReconcileAsk,
  zCustomsStageProposalAsk,
  zCustomsXmlPreviewAsk,
  type CustomsDraftKind,
  type CustomsParseOut,
  type CustomsReconcileOut,
  type CustomsStageProposalOut,
  type CustomsXmlPreviewOut,
  type VnaccsDeclaration,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import {
  CustomsTieOutError,
  allocateCustomsPaymentDrafts,
  buildCustomsDraftVouchers,
  collectMatchedGntVatByDate,
  computeCustomsVat01Defaults,
  reconcileCustomsImportVat,
  selectCustomsDraftByKind,
  type CustomsLedgerSnapshot,
} from './domain/customs-vat-tieout.ts';
import { CustomsParseError, parseVnaccsCustomsDeclarations } from './domain/vnaccs-parser.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { latestRevision } from './source-entry.ts';
import { readTt58ProfileView } from './tt58-profile.ts';
import { loadVatReport } from './vat.ts';
import { vatReportDocumentCount } from './vat-export.ts';
import { buildVat01Xml, resolveXmlCustomsIndicators, xmlCarryForward } from './vat-xml.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const BANK_PREFIXES = ['111', '112'] as const;
const INVENTORY_PREFIXES = ['15', '211', '241', '621', '627', '632'] as const;

interface CustomsLedgerRow {
  account_group: string;
  period_debit: string;
  period_credit: string;
  closing_debit: string;
  closing_credit: string;
  period_row_count: string;
}

async function assertVndCustomsSupport(
  ctx: QueryContext,
  legalEntityId: string,
  asOfDate: string,
): Promise<{ regime: string }> {
  const bookCurrency = await orgBookCurrency(ctx);
  if (bookCurrency !== 'VND') {
    throw new DomainError(
      'UNSUPPORTED_CURRENCY',
      422,
      `VNACCS customs import VAT tie-out supports VND books only (current book currency: ${bookCurrency}).`,
    );
  }
  const books = await booksOn(ctx, legalEntityId, asOfDate);
  const regime = regimeOf(books);
  if (regime !== 'tt133' && regime !== 'tt99') {
    throw new DomainError(
      'UNSUPPORTED_REGIME',
      422,
      `Customs import VAT (TK 33312) supports TT133 and TT99 only (current regime: ${regime}).`,
    );
  }
  const tt58 = await readTt58ProfileView(ctx, legalEntityId, { date: asOfDate, today: asOfDate });
  if (tt58.active?.enabled) {
    throw new DomainError(
      'UNSUPPORTED_REGIME',
      422,
      'Customs import VAT (TK 33312) is not supported for entities using the TT58 micro-enterprise profile.',
    );
  }
  return { regime };
}

async function resolveEntityTaxCode(ctx: QueryContext, legalEntityId: string): Promise<string | null> {
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['tax_code', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (entity?.tax_code) return entity.tax_code;
  if (entity?.is_default) {
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    return org?.tax_code ?? null;
  }
  return null;
}

function assertDeclarationsMatchEntityTaxCode(
  declarations: readonly VnaccsDeclaration[],
  entityTaxCode: string | null,
): void {
  if (!entityTaxCode) return;
  const expected = entityTaxCode.replace(/[\s.]/g, '').trim();
  for (const decl of declarations) {
    if (!decl.importerTaxCode) continue;
    const actual = decl.importerTaxCode.replace(/[\s.]/g, '').trim();
    if (expected && actual && expected !== actual) {
      throw new DomainError(
        'TENANT_TAX_CODE_MISMATCH',
        403,
        `Declaration ${decl.declarationNo} importer MST ${actual} does not match legal entity MST ${expected}.`,
      );
    }
  }
}

async function loadCustomsLedgerSnapshot(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
): Promise<{ ledger: CustomsLedgerSnapshot; hasLedgerActivity: boolean }> {
  const col = sql.ref('l.account_code');
  const { rows } = await sql<CustomsLedgerRow>`
    SELECT
      CASE
        WHEN ${prefixConditionSql(col, '33312')} THEN '33312'
        WHEN ${prefixConditionSql(col, '1331')} THEN '1331'
        WHEN ${prefixConditionSql(col, '3333')} THEN '3333'
        WHEN ${prefixConditionSql(col, '3332')} THEN '3332'
        WHEN ${prefixConditionSql(col, '33381')} THEN '33381'
      END AS account_group,
      COALESCE(pg_catalog.sum(l.debit) FILTER (WHERE e.entry_date >= ${from}::date), 0)::text AS period_debit,
      COALESCE(pg_catalog.sum(l.credit) FILTER (WHERE e.entry_date >= ${from}::date), 0)::text AS period_credit,
      COALESCE(pg_catalog.sum(l.debit), 0)::text AS closing_debit,
      COALESCE(pg_catalog.sum(l.credit), 0)::text AS closing_credit,
      pg_catalog.count(*) FILTER (WHERE e.entry_date >= ${from}::date)::text AS period_row_count
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${to}::date
      AND (
        ${prefixConditionSql(col, '33312')}
        OR ${prefixConditionSql(col, '1331')}
        OR ${prefixConditionSql(col, '3333')}
        OR ${prefixConditionSql(col, '3332')}
        OR ${prefixConditionSql(col, '33381')}
      )
      AND e.reverses_entry_id IS NULL
      AND ${latestRevision('e')}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id
          AND r.reverses_entry_id = e.id
          AND r.entry_date <= ${to}::date
      )
    GROUP BY account_group`.execute(ctx.trx);

  const byDateRows = await sql<{ entry_date: string; tag_date: string | null; debit: string }>`
    SELECT
      e.entry_date::text AS entry_date,
      CASE
        WHEN e.source_type = ${JOURNAL_VOUCHER_SOURCE} THEN
          pg_catalog.substring(
            COALESCE(e.description, ''),
            '\\[CUSTOMS:GNT1702:(?:20[0-9]{2}|2100)-(?:0[1-9]|1[0-2]|Q[1-4]):([0-9]{4}-[0-9]{2}-[0-9]{2})\\]'::text
          )
        ELSE NULL::text
      END AS tag_date,
      COALESCE(pg_catalog.sum(l.debit), 0)::text AS debit
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date >= ${from}::date
      AND e.entry_date <= ${to}::date
      AND ${prefixConditionSql(col, '33312')}
      AND l.debit > 0
      AND e.reverses_entry_id IS NULL
      AND ${latestRevision('e')}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id
          AND r.reverses_entry_id = e.id
          AND r.entry_date <= ${to}::date
      )
    GROUP BY e.entry_date, tag_date`.execute(ctx.trx);

  const tb33312DebitByDate: Record<string, string> = {};
  const tb33312TaggedDebitByDate: Record<string, string> = {};
  const tb33312UntaggedDebitByDate: Record<string, string> = {};
  let untaggedTotal = new Decimal(0);
  for (const r of byDateRows.rows) {
    tb33312DebitByDate[r.entry_date] = new Decimal(tb33312DebitByDate[r.entry_date] ?? '0').plus(r.debit).toFixed();
    if (r.tag_date) {
      tb33312TaggedDebitByDate[r.tag_date] = new Decimal(tb33312TaggedDebitByDate[r.tag_date] ?? '0').plus(r.debit).toFixed();
    } else {
      tb33312UntaggedDebitByDate[r.entry_date] = new Decimal(tb33312UntaggedDebitByDate[r.entry_date] ?? '0').plus(r.debit).toFixed();
      untaggedTotal = untaggedTotal.plus(r.debit);
    }
  }

  const byGroup = new Map(rows.map((r) => [r.account_group, r]));
  const r33312 = byGroup.get('33312');
  const r1331 = byGroup.get('1331');
  const r3333 = byGroup.get('3333');
  const r3332 = byGroup.get('3332');
  const r33381 = byGroup.get('33381');

  const net = new Decimal(r33312?.closing_credit ?? '0').minus(r33312?.closing_debit ?? '0');
  // Respect #13707 no_data: never treat domestic 1331 postings or prior-period rows alone as import activity.
  const hasLedgerActivity =
    Number(r33312?.period_row_count ?? '0') > 0 ||
    Number(r3333?.period_row_count ?? '0') > 0 ||
    Number(r3332?.period_row_count ?? '0') > 0 ||
    Number(r33381?.period_row_count ?? '0') > 0 ||
    !net.isZero();

  return {
    ledger: {
      tb33312PeriodCredit: r33312?.period_credit ?? '0',
      tb33312PeriodDebit: r33312?.period_debit ?? '0',
      tb33312ClosingNet: net.isZero() ? '0' : net.toFixed(),
      tb1331PeriodDebit: r1331?.period_debit ?? '0',
      tb3333PeriodCredit: r3333?.period_credit ?? '0',
      tb3332PeriodCredit: r3332?.period_credit ?? '0',
      tb33381PeriodCredit: r33381?.period_credit ?? '0',
      tb33312DebitByDate,
      tb33312TaggedDebitByDate,
      tb33312UntaggedDebitByDate,
      tb33312UntaggedDebit: untaggedTotal.isZero() ? '0' : untaggedTotal.toFixed(),
    },
    hasLedgerActivity,
  };
}

function draftTag(kind: CustomsDraftKind, period: string, paymentDate?: string): string {
  if (kind === 'import_vat_accrual') return `[CUSTOMS:33312:${period}]`;
  if (kind === 'import_vat_payment') {
    return paymentDate ? `[CUSTOMS:GNT1702:${period}:${paymentDate}]` : `[CUSTOMS:GNT1702:${period}]`;
  }
  return `[CUSTOMS:3333:${period}]`;
}

const CUSTOMS_TAG_RE = /\[CUSTOMS:(33312|GNT1702|3333):((?:20\d{2}|2100)-(?:0[1-9]|1[0-2]|Q[1-4]))(?::(\d{4}-\d{2}-\d{2}))?\]/;

function overlappingCustomsPeriods(periodText: string): string[] {
  const p = vatPeriod(periodText);
  if (p.kind === 'month') {
    const [year, month] = p.period.split('-').map(Number) as [number, number];
    const q = Math.ceil(month / 3);
    return [p.period, `${year}-Q${q}`];
  }
  const [year, qPart] = p.period.split('-Q') as [string, string];
  const firstMonth = (Number(qPart) - 1) * 3 + 1;
  return [
    p.period,
    `${year}-${String(firstMonth).padStart(2, '0')}`,
    `${year}-${String(firstMonth + 1).padStart(2, '0')}`,
    `${year}-${String(firstMonth + 2).padStart(2, '0')}`,
  ];
}

async function assertVatFilingPeriodMatch(ctx: QueryContext, period: ReturnType<typeof vatPeriod>): Promise<void> {
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['vat_filing_period'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (org?.vat_filing_period && org.vat_filing_period !== period.kind) {
    throw new DomainError(
      'PERIOD_KIND_MISMATCH',
      422,
      org.vat_filing_period === 'month'
        ? 'Organization files VAT monthly; select a month period.'
        : 'Organization files VAT quarterly; select a quarter period.',
    );
  }
}

/**
 * Serializes and guards `[CUSTOMS:<kind>:<period>]` journal vouchers at prepare, stage, and record time.
 * Locks per (org, entity, kind) and blocks overlapping month/quarter entries or pending proposals, plus
 * rejects approval if an untagged manual entry touched the target tax account after proposal creation.
 */
export async function refuseSecondCustomsEntry(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  description: string,
  ownProposalId?: string,
): Promise<void> {
  const match = CUSTOMS_TAG_RE.exec(description);
  if (!match?.[1] || !match[2]) return;
  const tagPrefix = match[1];
  const periodText = match[2];
  const paymentDate = tagPrefix === 'GNT1702' ? match[3] : undefined;
  const overlaps = overlappingCustomsPeriods(periodText);
  const overlapTags = overlaps.flatMap((p) =>
    paymentDate
      ? [`[CUSTOMS:${tagPrefix}:${p}:${paymentDate}]`, `[CUSTOMS:${tagPrefix}:${p}]`]
      : [`[CUSTOMS:${tagPrefix}:${p}]`],
  );
  const kind: CustomsDraftKind =
    tagPrefix === '33312'
      ? 'import_vat_accrual'
      : tagPrefix === 'GNT1702'
        ? 'import_vat_payment'
        : 'import_duty_accrual';
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_customs:${ctx.orgId}:${legalEntityId}:${kind}`}, 0))`.execute(
    ctx.trx,
  );

  for (const tag of overlapTags) {
    const existingEntry = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as e')
      .select(['e.id'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', legalEntityId)
      .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
      .where('e.reverses_entry_id', 'is', null)
      .where(sql<boolean>`pg_catalog.strpos(COALESCE(e.description, ''), ${tag}) > 0`)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
      .executeTakeFirst();
    if (existingEntry) {
      throw new DomainError(
        'DUPLICATE_CUSTOMS_PROPOSAL',
        409,
        `A posted customs entry for ${tag} already exists (overlapping ${periodText}); reverse it before staging or posting.`,
      );
    }

    let pendingQuery = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('command', '=', JOURNAL_VOUCHER_COMMAND)
      .where('status', 'in', ['pending', 'approved'])
      .where(sql<boolean>`pg_catalog.strpos(COALESCE(payload ->> 'description', ''), ${tag}) > 0`);
    if (ownProposalId) pendingQuery = pendingQuery.where('id', '<>', ownProposalId);
    const pendingProposal = await pendingQuery.executeTakeFirst();
    if (pendingProposal) {
      throw new DomainError(
        'DUPLICATE_CUSTOMS_PROPOSAL',
        409,
        `A pending customs journal proposal for ${tag} already awaits approval (overlapping ${periodText}).`,
      );
    }
  }

  // At approval time, reject if a posting or reversal touched the target tax account in this period
  // after proposal creation (fail closed on post-proposal mutations so stale amounts are never booked).
  if (ownProposalId) {
    const own = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', ownProposalId)
      .executeTakeFirst();
    if (own?.created_at) {
      const p = vatPeriod(periodText);
      const acctPrefix = tagPrefix === '3333' ? '3333' : '33312';
      // Filter by the exact side each draft's shortfall uses across the whole period.
      // For dated GNT 1702 drafts, exclude sibling [CUSTOMS:GNT1702:...] entries for other
      // payment dates so multi-date drafts never falsely block each other while manual entries
      // (and reversals of pre-existing entries) on any date in the period still trigger staleness.
      const sideCondition = tagPrefix === 'GNT1702' ? sql`l.debit > 0` : sql`l.credit > 0`;
      const ownDatedTag = paymentDate ? `[CUSTOMS:GNT1702:${periodText}:${paymentDate}]` : null;
      const siblingExclusion = ownDatedTag
        ? sql`AND (e.source_type <> ${JOURNAL_VOUCHER_SOURCE} OR COALESCE(e.description, '') !~ '\\[CUSTOMS:GNT1702:(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4]):[0-9]{4}-[0-9]{2}-[0-9]{2}\\]' OR pg_catalog.strpos(COALESCE(e.description, ''), ${ownDatedTag}) > 0)`
        : sql``;
      const origSiblingExclusion = ownDatedTag
        ? sql`AND (orig.source_type <> ${JOURNAL_VOUCHER_SOURCE} OR COALESCE(orig.description, '') !~ '\\[CUSTOMS:GNT1702:(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4]):[0-9]{4}-[0-9]{2}-[0-9]{2}\\]' OR pg_catalog.strpos(COALESCE(orig.description, ''), ${ownDatedTag}) > 0)`
        : sql``;
      const { rows } = await sql<{ stale: boolean }>`
        SELECT (
          EXISTS (
            SELECT 1
            FROM ludy_finance.journal_line l
            JOIN ludy_finance.journal_entry e
              ON e.org_id = l.org_id AND e.id = l.entry_id
            WHERE l.org_id = ${ctx.orgId}::uuid
              AND l.legal_entity_id = ${legalEntityId}::uuid
              AND e.entry_date >= ${p.from}::date
              AND e.entry_date <= ${p.to}::date
              AND e.created_at > ${own.created_at}
              AND e.reverses_entry_id IS NULL
              AND ${prefixConditionSql(sql.ref('l.account_code'), acctPrefix)}
              AND ${sideCondition}
              ${siblingExclusion}
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_finance.journal_line l
            JOIN ludy_finance.journal_entry orig
              ON orig.org_id = l.org_id AND orig.id = l.entry_id
            JOIN ludy_finance.journal_entry r
              ON r.org_id = orig.org_id AND r.reverses_entry_id = orig.id
            WHERE l.org_id = ${ctx.orgId}::uuid
              AND l.legal_entity_id = ${legalEntityId}::uuid
              AND orig.entry_date >= ${p.from}::date
              AND orig.entry_date <= ${p.to}::date
              AND r.created_at > ${own.created_at}
              AND ${prefixConditionSql(sql.ref('l.account_code'), acctPrefix)}
              AND ${sideCondition}
              ${origSiblingExclusion}
          )
        ) AS stale`.execute(ctx.trx);
      if (rows[0]?.stale) {
        throw new DomainError(
          'STALE_CUSTOMS_PROPOSAL',
          409,
          `Ledger account ${acctPrefix} changed in ${periodText} after this proposal was staged; reject this stale proposal before restaging from reconciled figures.`,
        );
      }
    }
  }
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
    const status = error.code === 'TENANT_SCOPE_MISMATCH' ? 403 : error.code === 'DUPLICATE_RECORD' ? 409 : 422;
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
    const entityTaxCode = await resolveEntityTaxCode(ctx, legalEntityId);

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
        ...(entityTaxCode ? { clientTaxCode: entityTaxCode } : {}),
        numberLocale: input.numberLocale,
        outOfPeriodPolicy: input.outOfPeriodPolicy,
        ...(input.sheetName ? { sheetName: input.sheetName } : {}),
        ...(input.sheetIndex !== undefined ? { sheetIndex: input.sheetIndex } : {}),
        inflateRaw: inflateRawSync,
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
    const { regime } = await assertVndCustomsSupport(ctx, legalEntityId, period.to);
    const entityTaxCode = await resolveEntityTaxCode(ctx, legalEntityId);
    assertDeclarationsMatchEntityTaxCode(input.declarations, entityTaxCode);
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

export function customsKeyReserved(): DomainError {
  return new DomainError(
    'CUSTOMS_KEY_RESERVED',
    403,
    'The [CUSTOMS:...] journal voucher tag is reserved for finance.customs.stage_proposal.',
  );
}

/**
 * Verifies and consumes a transaction-local grant issued by `finance.customs.stage_proposal`
 * so plain user journal voucher requests cannot spoof `[CUSTOMS:...]` tags.
 */
export async function consumeCustomsGrant(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  description: string,
): Promise<void> {
  const match = CUSTOMS_TAG_RE.exec(description);
  if (!match?.[1] || !match[2]) {
    if (description.includes('[CUSTOMS:')) throw customsKeyReserved();
    return;
  }
  const dateSuffix = match[3] ? `:${match[3]}` : '';
  const expected = `${ctx.orgId}:${legalEntityId}:[CUSTOMS:${match[1]}:${match[2]}${dateSuffix}]`;
  const { rows } = await sql<{ val: string | null }>`SELECT pg_catalog.current_setting('ludy.customs_grant', true) AS val`.execute(ctx.trx);
  if (rows[0]?.val !== expected) {
    throw customsKeyReserved();
  }
  await sql`SELECT pg_catalog.set_config('ludy.customs_grant', '', true)`.execute(ctx.trx);
}

const CUSTOMS_MARKER_RE = /hai quan|to khai|customs|thue nhap khau/i;

function foldMarker(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd');
}

export const customsXmlPreviewQuery = defineQuery({
  name: 'finance.customs.xml_preview',
  input: zCustomsXmlPreviewAsk,
  access: ALL,
  handler: async (ctx, input): Promise<CustomsXmlPreviewOut> => {
    const period = vatPeriod(input.period);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertVndCustomsSupport(ctx, legalEntityId, period.to);
    const entityTaxCode = await resolveEntityTaxCode(ctx, legalEntityId);
    assertDeclarationsMatchEntityTaxCode(input.declarations, entityTaxCode);

    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['tax_code', 'name', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst();
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_code', 'name', 'address', 'slug', 'vat_filing_period'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    // Enforce filing-period parity with /api/export/vat-01gtgt.xml (PERIOD_KIND_MISMATCH).
    if (org?.vat_filing_period && org.vat_filing_period !== period.kind) {
      throw new DomainError(
        'PERIOD_KIND_MISMATCH',
        422,
        org.vat_filing_period === 'month'
          ? 'Organization files VAT monthly; select a month period for 01/GTGT XML.'
          : 'Organization files VAT quarterly; select a quarter period for 01/GTGT XML.',
      );
    }

    // Never mix a non-default legal entity's figures with the parent org's tax code or name.
    const useTenantFallback = entity?.is_default === true;
    const taxpayerTaxCode = entity?.tax_code ?? (useTenantFallback ? (org?.tax_code ?? null) : null);
    const taxpayerName = entity?.tax_code
      ? (entity.name ?? org?.name ?? '')
      : useTenantFallback
        ? (org?.name ?? entity?.name ?? '')
        : (entity?.name ?? '');
    const taxpayerAddress = useTenantFallback ? (org?.address ?? null) : null;
    if (!taxpayerTaxCode) {
      throw new DomainError('TAX_CODE_REQUIRED', 422, 'Selected legal entity has no tax code. Configure its MST before exporting 01/GTGT XML.');
    }

    let computed;
    try {
      computed = computeCustomsVat01Defaults({
        orgId: ctx.orgId,
        legalEntityId,
        period: input.period,
        declarations: input.declarations,
        ...(input.gntReceipts !== undefined ? { gntReceipts: input.gntReceipts } : {}),
      });
    } catch (error) {
      mapTieOutError(error);
    }

    const customsDefaults = computed
      ? {
          importedGoodsValue: computed.importedGoodsValue,
          importedGoodsVat: computed.importedGoodsVat,
          basis: computed.basis,
        }
      : undefined;

    const resolved = resolveXmlCustomsIndicators(customsDefaults, {
      ...(input.importedGoodsValue !== undefined ? { importedGoodsValue: input.importedGoodsValue } : {}),
      ...(input.importedGoodsVat !== undefined ? { importedGoodsVat: input.importedGoodsVat } : {}),
    });

    const report = await loadVatReport(ctx, input.period, legalEntityId);
    const hasCustomsValues =
      Number(resolved.importedGoodsValue) > 0 || Number(resolved.importedGoodsVat) > 0;
    let customsIncludedInInput = input.customsMode === 'included';
    if (hasCustomsValues && input.customsMode === undefined && report.input.documents.length > 0) {
      // Check if any recorded purchase document in the period is foreign-currency or customs-related;
      // if so, refuse silent double-counting and require explicit accountant mode ('add' | 'included').
      const docIds = report.input.documents.map((d) => d.id);
      const foreignDoc = await ctx.trx
        .selectFrom('ludy_finance.purchase_document')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', docIds)
        .where('currency', '<>', 'VND')
        .limit(1)
        .executeTakeFirst();
      const suspectImportDoc =
        Boolean(foreignDoc) ||
        report.input.documents.some(
          (d) => !d.partyTaxCode || CUSTOMS_MARKER_RE.test(foldMarker(d.partyName)),
        );
      if (suspectImportDoc) {
        throw new DomainError(
          'CUSTOMS_INPUT_OVERLAP',
          422,
          'This period contains foreign-currency or import-suspect purchase documents. Explicitly set customsMode to "add" or "included" before exporting 01/GTGT XML.',
        );
      }
    }

    const effectiveCustomsDefaults = customsDefaults
      ? { ...customsDefaults, customsIncludedInInput }
      : hasCustomsValues
        ? {
            importedGoodsValue: resolved.importedGoodsValue,
            importedGoodsVat: resolved.importedGoodsVat,
            customsIncludedInInput,
          }
        : undefined;

    const carried = xmlCarryForward(report, input.carriedForward);
    // In additive mode with GNT-verified import VAT, include verified [24a] in suggested [25] to match deductInput.
    const suggestedDeductible =
      !customsIncludedInInput && computed?.basis === 'gnt_verified_min'
        ? new Decimal(report.paymentChecks.suggested25)
            .plus(Decimal.min(resolved.importedGoodsVat, computed.importedGoodsVat))
            .toFixed(0)
        : report.paymentChecks.suggested25;
    const xml = buildVat01Xml(
      {
        report,
        taxpayer: {
          taxCode: taxpayerTaxCode,
          name: taxpayerName,
          address: taxpayerAddress,
        },
      },
      undefined,
      {
        carriedForward: carried.amount,
        ...(input.deductSuggested ? { deductible: suggestedDeductible } : { deductInput: Boolean(input.deductInput) }),
        ...(effectiveCustomsDefaults ? { customsDefaults: effectiveCustomsDefaults } : {}),
        ...(input.importedGoodsValue !== undefined ? { importedGoodsValue: resolved.importedGoodsValue } : {}),
        ...(input.importedGoodsVat !== undefined ? { importedGoodsVat: resolved.importedGoodsVat } : {}),
      },
    );

    return {
      period: input.period,
      legalEntityId,
      filename: `ludy-01gtgt-${input.period}-${org?.slug ?? 'org'}.xml`,
      xml,
      ct23a: resolved.importedGoodsValue,
      ct24a: resolved.importedGoodsVat,
      ct23aSource: resolved.ct23aSource,
      ct24aSource: resolved.ct24aSource,
      ct24aBasis: computed?.basis ?? 'none',
      carryForwardSource: carried.source,
      documentCount: vatReportDocumentCount(report) + input.declarations.length,
    };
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
    if (input.bankAccountCode && !BANK_PREFIXES.some((p) => input.bankAccountCode!.startsWith(p))) {
      throw new DomainError('INVALID_ACCOUNT', 422, 'bankAccountCode must be a cash or bank account (prefix 111 or 112)');
    }
    if (input.inventoryAccountCode && !INVENTORY_PREFIXES.some((p) => input.inventoryAccountCode!.startsWith(p))) {
      throw new DomainError(
        'INVALID_ACCOUNT',
        422,
        'inventoryAccountCode must be an inventory, asset, or cost account (prefix 15, 211, 241, 621, 627, or 632)',
      );
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertVatFilingPeriodMatch(ctx, period);
    const { regime } = await assertVndCustomsSupport(ctx, legalEntityId, input.entryDate);
    const entityTaxCode = await resolveEntityTaxCode(ctx, legalEntityId);
    assertDeclarationsMatchEntityTaxCode(input.declarations, entityTaxCode);

    // Serialize and enforce duplicate guard per (org, entity, period, draftKind[, paymentDate]).
    const tagPaymentDate = input.draftKind === 'import_vat_payment' ? input.entryDate : undefined;
    await refuseSecondCustomsEntry(ctx, legalEntityId, draftTag(input.draftKind, input.period, tagPaymentDate));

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

    // Subtract already-posted period turnover (or per-date posted 33312 debit for GNT 1702 payments)
    // so partially booked accounts and multi-date treasury payments never double-post or under-stage.
    const remImportVat = Decimal.max(0, new Decimal(reconciled.totals.vnaccsImportVatVnd).minus(ledger.tb33312PeriodCredit));
    const remImportDuty = Decimal.max(0, new Decimal(reconciled.totals.vnaccsImportDutyVnd).minus(ledger.tb3333PeriodCredit));
    let remPaidVat = new Decimal(0);
    let paymentDrafts: Array<{ date: string; amount: string }> | undefined;

    if (input.draftKind === 'import_vat_payment' && input.gntReceipts && input.gntReceipts.length > 0) {
      const matchedVatByDate = collectMatchedGntVatByDate({
        periodFrom: period.from,
        periodTo: period.to,
        declarations: input.declarations,
        gntReceipts: input.gntReceipts,
      });
      if (matchedVatByDate.size > 0) {
        if (!matchedVatByDate.has(input.entryDate)) {
          const available = [...matchedVatByDate.keys()].sort().join(', ');
          throw new DomainError(
            'PAYMENT_DATE_MISMATCH',
            422,
            `GNT 1702 payment draft entryDate (${input.entryDate}) must match a verified receipt paymentDate (${available}).`,
          );
        }
        const allocated = allocateCustomsPaymentDrafts({
          matchedVatByDate,
          tb33312PeriodDebit: ledger.tb33312PeriodDebit,
          ...(ledger.tb33312DebitByDate ? { tb33312DebitByDate: ledger.tb33312DebitByDate } : {}),
          ...(ledger.tb33312TaggedDebitByDate ? { tb33312TaggedDebitByDate: ledger.tb33312TaggedDebitByDate } : {}),
          ...(ledger.tb33312UntaggedDebitByDate ? { tb33312UntaggedDebitByDate: ledger.tb33312UntaggedDebitByDate } : {}),
          ...(ledger.tb33312UntaggedDebit !== undefined ? { tb33312UntaggedDebit: ledger.tb33312UntaggedDebit } : {}),
        });
        const dayDraft = allocated.find((d) => d.date === input.entryDate);
        if (dayDraft) {
          remPaidVat = new Decimal(dayDraft.amount);
          paymentDrafts = [dayDraft];
        } else {
          paymentDrafts = [{ date: input.entryDate, amount: '0' }];
        }
      }
    }

    const drafts = buildCustomsDraftVouchers({
      period: input.period,
      entryDate: input.entryDate,
      ...(tagPaymentDate ? { paymentEntryDate: tagPaymentDate } : {}),
      ...(paymentDrafts ? { paymentDrafts } : {}),
      regime,
      vnaccsImportVatVnd: remImportVat.isZero() ? '0' : remImportVat.toFixed(),
      vnaccsImportDutyVnd: remImportDuty.isZero() ? '0' : remImportDuty.toFixed(),
      gntImportVatPaidVnd: remPaidVat.isZero() ? '0' : remPaidVat.toFixed(),
      ...(input.bankAccountCode ? { bankAccountCode: input.bankAccountCode } : {}),
      ...(input.inventoryAccountCode ? { inventoryAccountCode: input.inventoryAccountCode } : {}),
    });
    const draft = selectCustomsDraftByKind(drafts, input.draftKind);
    if (!draft) {
      throw new DomainError(
        'ALREADY_BOOKED',
        409,
        `No unposted shortfall remains for customs draft kind "${input.draftKind}" in ${input.period}.`,
      );
    }

    // Issue one-shot transaction-local grant so journal-voucher.ts accepts [CUSTOMS:...] only from this command.
    const grantMatch = CUSTOMS_TAG_RE.exec(draft.description);
    if (grantMatch?.[1] && grantMatch[2]) {
      const dateSuffix = grantMatch[3] ? `:${grantMatch[3]}` : '';
      const grantVal = `${ctx.orgId}:${legalEntityId}:[CUSTOMS:${grantMatch[1]}:${grantMatch[2]}${dateSuffix}]`;
      await sql`SELECT pg_catalog.set_config('ludy.customs_grant', ${grantVal}, true)`.execute(ctx.trx);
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

export const customsQueries = [customsParseQuery, customsReconcileQuery, customsXmlPreviewQuery] as const;
export const customsCommands = [customsStageProposalCommand] as const;
