// Fiscal year archive packages (issue #922, plan §7.9 "Legal retention", Accounting Law 88/2015 Art. 41): once every
// month of a fiscal year is locked, an owner asks for the year's package; the worker builds it once and it is kept for the
// legal retention period (at least 10 years). The fiscal year follows tax_profile.fiscal_year_end_month (12: calendar year).
// - finance.archive.build: owners only, R3 (fresh MFA). Refuses a year with an unlocked month, a year already built and
//   a request still in progress; asks the worker through the finance.archive_requested event.
// - finance.archive.source: the worker's inputs (system only): the org's slug and VAT filing period, the lock, and the
//   original file of every document whose entry falls in the year.
// - finance.archive.record: the worker records the built package (system only): the manifest's key, version and
//   sha256, as the audit row of the build. A second record of the same year is ignored.
// - finance.archive.list and finance.archive.get: owners read the packages, from those audit rows.
// The package's parts are content-addressed blobs under archive/<org_id>/<year>/ (never listed, never deleted by Ludy).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { addCalendarDays, archiveLockEnd, fiscalYearBounds, zArchiveYear, zId, zLocalDate, type YearArchive, type YearArchives } from '@ludy/kernel-contract';
import { DomainError, archiveKey, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { taxFilingPeriodInYearRange } from './domain/period-archive.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  type TaxFilingReturnKind,
} from './domain/tax-filing-receipt.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
// A request the worker has not recorded within this long is shown as failed and may be asked again.
export const ARCHIVE_REQUEST_COOLDOWN_MINUTES = 60;
export const ARCHIVE_FORMAT = 'crove-year-archive-v1';

const zSha256 = z.string().regex(/^[0-9a-f]{64}$/);
const zGeneration = z.string().min(1).max(200);

// The detail of a finance.archive.record audit row.
const zRecorded = z.object({
  format: z.literal(ARCHIVE_FORMAT),
  year: zArchiveYear,
  manifest_key: z.string(),
  manifest_sha256: zSha256,
  manifest_generation: zGeneration,
  parts: z.number().int(),
  documents: z.number().int(),
});

export interface RecordedArchive {
  year: number;
  builtAt: string;
  manifestKey: string;
  manifestSha256: string;
  manifestGeneration: string;
  parts: number;
  documents: number;
}

// The audit rows of one command for the org, newest first (all years, or one, optionally after a timestamp).
async function auditRows(ctx: QueryContext, command: string, year?: number, minOccurredAt?: Date) {
  let query = ctx.trx
    .selectFrom('ludy_kernel.audit_event')
    .select(['occurred_at', 'detail', 'command_id'])
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', command)
    .where('outcome', '=', 'ok')
    // An agent never runs these commands; its audit rows never stand for them (issue #285).
    .where('actor_type', '<>', 'agent');
  if (year !== undefined) query = query.where(sql<string>`detail ->> 'year'`, '=', String(year));
  if (minOccurredAt !== undefined) query = query.where('occurred_at', '>', minOccurredAt);
  return query.orderBy('occurred_at', 'desc').orderBy('id', 'desc').execute();
}

function recorded(row: { occurred_at: Date; detail: unknown }): RecordedArchive | null {
  const detail = zRecorded.safeParse(row.detail);
  if (!detail.success) return null;
  return {
    year: detail.data.year,
    builtAt: row.occurred_at.toISOString(),
    manifestKey: detail.data.manifest_key,
    manifestSha256: detail.data.manifest_sha256,
    manifestGeneration: detail.data.manifest_generation,
    parts: detail.data.parts,
    documents: detail.data.documents,
  };
}

// How far the books are locked. The package holds the documents of every legal entity of the org (#1280), so it is
// the earliest lock of all of them: an entity that has posted and never locked leaves the year open. Owners see every
// entity.
async function lockedThrough(ctx: QueryContext): Promise<string | null> {
  const rows = await ctx.trx.selectFrom('ludy_finance.period_lock').select('locked_through').where('org_id', '=', ctx.orgId).execute();
  if (rows.length === 0 || rows.some((r) => r.locked_through === null)) return null;
  return rows.map((r) => r.locked_through as string).sort()[0] ?? null;
}

// The legal entities whose books go in a year's package (#1280): the default entity, then every other entity with an
// entry dated up to the fiscal year's end, as the caller reads them.
async function archiveEntities(
  ctx: QueryContext,
  yearEndDate: string,
): Promise<Array<{ id: string; isDefault: boolean; name: string; taxCode: string | null }>> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity as e')
    .select(['e.id', 'e.is_default', 'e.name', 'e.tax_code'])
    .where('e.org_id', '=', ctx.orgId)
    .where((eb) =>
      eb.or([
        eb('e.is_default', '=', true),
        eb.exists(
          eb
            .selectFrom('ludy_finance.journal_entry as j')
            .select('j.id')
            .whereRef('j.org_id', '=', 'e.org_id')
            .whereRef('j.legal_entity_id', '=', 'e.id')
            .where('j.entry_date', '<=', yearEndDate),
        ),
      ]),
    )
    .orderBy('e.is_default', 'desc')
    .orderBy('e.id')
    .execute();
  return rows.map((e) => ({ id: e.id, isDefault: e.is_default, name: e.name, taxCode: e.tax_code }));
}

// A package holds the books of several legal entities, so its timeline rows go one per entity, each read only where
// that entity is (#1725): a member limited to one entity sees that its year was archived and nothing of another's.
// detail is shown only when the package is one entity's (a count over every entity would tell of the others).
async function archiveActivity(ctx: CommandContext, yearEndDate: string, kind: string, summary: string, detail: string): Promise<void> {
  const entities = await archiveEntities(ctx, yearEndDate);
  for (const entity of entities) {
    await ctx.activity('finance.archive', ctx.orgId, kind, entities.length === 1 ? `${summary}${detail}` : summary, { legalEntityId: entity.id });
  }
}

async function archiveOf(ctx: QueryContext, year: number): Promise<YearArchive | null> {
  const built = (await auditRows(ctx, 'finance.archive.record', year)).map(recorded).find((r) => r !== null);
  if (built) {
    return { year, state: 'built', requestedAt: null, builtAt: built.builtAt, manifestSha256: built.manifestSha256, parts: built.parts, documents: built.documents };
  }
  const requested = (await auditRows(ctx, 'finance.archive.build', year))[0];
  if (!requested) return null;
  return { year, state: 'requested', requestedAt: requested.occurred_at.toISOString(), builtAt: null, manifestSha256: null, parts: null, documents: null };
}

const zRequestedPeriod = z.object({
  year: zArchiveYear,
  fiscal_year_end_month: z.number().int().min(1).max(12).optional(),
  vat_filing_period: z.enum(['month', 'quarter']).nullable().optional(),
  period_from: zLocalDate.optional(),
  period_to: zLocalDate.optional(),
});

const zRecordedPeriod = z.object({
  period_from: zLocalDate.optional(),
  period_to: zLocalDate.optional(),
});

const monthsBetweenStarts = (from: string, to: string): number =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + (Number(to.slice(5, 7)) - Number(from.slice(5, 7)));

type FrozenRequest =
  | { superseded: true }
  | { superseded: false; fiscalYearEndMonth: number; vatFilingPeriod: 'month' | 'quarter' | null | undefined; from: string; to: string };

async function resolveFrozenRequestPeriod(
  ctx: QueryContext,
  year: number,
  requestCommandId?: string | null,
): Promise<FrozenRequest | null> {
  const rows = await auditRows(ctx, 'finance.archive.build', year);
  const latest = rows[0];
  if (!latest) return null;
  if (requestCommandId && latest.command_id !== requestCommandId) {
    return { superseded: true };
  }
  const parsed = zRequestedPeriod.safeParse(latest.detail);
  // Pre-upgrade build rows omitted fiscal_year_end_month and always meant a calendar year (month 12).
  const fyEndMonth = parsed.success && parsed.data.fiscal_year_end_month !== undefined ? parsed.data.fiscal_year_end_month : 12;
  const vatFilingPeriod = parsed.success && parsed.data.vat_filing_period !== undefined ? parsed.data.vat_filing_period : undefined;
  const bounds = fiscalYearBounds(year, fyEndMonth);
  if (
    (parsed.success && parsed.data.period_from !== undefined && parsed.data.period_from !== bounds.from) ||
    (parsed.success && parsed.data.period_to !== undefined && parsed.data.period_to !== bounds.to)
  ) {
    throw new DomainError('ARCHIVE_PERIOD_MISMATCH', 409, `Kỳ đóng gói lưu trữ năm ${year} không nhất quán; hãy yêu cầu lại`);
  }
  return { superseded: false, fiscalYearEndMonth: fyEndMonth, vatFilingPeriod, from: bounds.from, to: bounds.to };
}

interface ArchiveSpanEntry {
  year: number;
  state: 'built' | 'active_request';
  from: string;
  to: string;
}

async function collectArchiveSpans(ctx: QueryContext, includeActiveRequests: boolean, excludeYear?: number): Promise<Map<number, ArchiveSpanEntry>> {
  const spans = new Map<number, ArchiveSpanEntry>();
  for (const row of await auditRows(ctx, 'finance.archive.record')) {
    if (!zRecorded.safeParse(row.detail).success) continue;
    const yr = zArchiveYear.safeParse((row.detail as { year?: unknown } | null)?.year);
    if (!yr.success || yr.data === excludeYear || spans.has(yr.data)) continue;
    const period = zRecordedPeriod.safeParse(row.detail);
    const fallback = fiscalYearBounds(yr.data, 12);
    spans.set(yr.data, {
      year: yr.data,
      state: 'built',
      from: period.success && period.data.period_from ? period.data.period_from : fallback.from,
      to: period.success && period.data.period_to ? period.data.period_to : fallback.to,
    });
  }
  if (!includeActiveRequests) return spans;
  const cutoff = new Date(Date.now() - ARCHIVE_REQUEST_COOLDOWN_MINUTES * 60_000);
  for (const row of await auditRows(ctx, 'finance.archive.build', undefined, cutoff)) {
    const yr = zArchiveYear.safeParse((row.detail as { year?: unknown } | null)?.year);
    if (!yr.success || yr.data === excludeYear || spans.has(yr.data)) continue;
    const parsed = zRequestedPeriod.safeParse(row.detail);
    const fyEndMonth = parsed.success && parsed.data.fiscal_year_end_month !== undefined ? parsed.data.fiscal_year_end_month : 12;
    const bounds = fiscalYearBounds(yr.data, fyEndMonth);
    spans.set(yr.data, {
      year: yr.data,
      state: 'active_request',
      from: parsed.success && parsed.data.period_from ? parsed.data.period_from : bounds.from,
      to: parsed.success && parsed.data.period_to ? parsed.data.period_to : bounds.to,
    });
  }
  return spans;
}

function continuityError(
  spans: Map<number, ArchiveSpanEntry>,
  year: number,
  from: string,
  to: string,
): { kind: 'pending_prev'; prevYear: number } | { kind: 'gap_or_overlap' } | null {
  let prev: ArchiveSpanEntry | null = null;
  let next: ArchiveSpanEntry | null = null;
  for (const entry of spans.values()) {
    if (entry.year < year && (!prev || entry.year > prev.year)) prev = entry;
    if (entry.year > year && (!next || entry.year < next.year)) next = entry;
  }
  if (prev && prev.year === year - 1 && prev.state === 'active_request') {
    return { kind: 'pending_prev', prevYear: prev.year };
  }
  if (prev) {
    const afterPrev = addCalendarDays(prev.to, 1);
    if (!afterPrev.endsWith('-01') || !from.endsWith('-01') || monthsBetweenStarts(afterPrev, from) !== (year - prev.year - 1) * 12) {
      return { kind: 'gap_or_overlap' };
    }
  }
  if (next) {
    const afterCurrent = addCalendarDays(to, 1);
    if (!afterCurrent.endsWith('-01') || !next.from.endsWith('-01') || monthsBetweenStarts(afterCurrent, next.from) !== (next.year - year - 1) * 12) {
      return { kind: 'gap_or_overlap' };
    }
  }
  return null;
}

export const yearArchiveBuild = defineCommand({
  name: 'finance.archive.build',
  input: z.object({ year: zArchiveYear }),
  risk: 'R3',
  // Asks for the year's legal retention package (Accounting Law Art. 41), built once and never deleted by Ludy.
  sideEffect: 'legal',
  access: OWNERS,
  handler: async (ctx, input): Promise<YearArchive> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới đóng gói lưu trữ được');
    // Serialize with tax_profile edits and all archive requests/records for this org.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_kernel.tax_profile:${ctx.orgId}`}))`.execute(ctx.trx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.archive:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const fyEndMonth = await readFiscalYearEndMonth(ctx);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('vat_filing_period')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const { from: yearStart, to: yearEnd } = fiscalYearBounds(input.year, fyEndMonth);
    if (yearStart < '2000-01-01') {
      throw new DomainError('ARCHIVE_YEAR_UNSUPPORTED', 422, `Năm ${input.year} có kỳ lưu trữ ngoài phạm vi hợp lệ nên chưa đóng gói được`);
    }
    const continuity = continuityError(await collectArchiveSpans(ctx, true), input.year, yearStart, yearEnd);
    if (continuity?.kind === 'pending_prev') {
      throw new DomainError('ARCHIVE_PENDING', 409, `Gói lưu trữ năm ${continuity.prevYear} đang được tạo; hãy đợi xong rồi yêu cầu năm ${input.year}`);
    }
    if (continuity?.kind === 'gap_or_overlap') {
      throw new DomainError('ARCHIVE_YEAR_UNSUPPORTED', 422, `Năm ${input.year} có kỳ lưu trữ ngoài phạm vi hợp lệ nên chưa đóng gói được`);
    }
    const requiredLock = archiveLockEnd(input.year, fyEndMonth, tenant.vat_filing_period);
    const through = await lockedThrough(ctx);
    if (!through || through < requiredLock) {
      throw new DomainError(
        'ARCHIVE_YEAR_OPEN',
        422,
        `Năm ${input.year} còn tháng chưa khóa sổ; hãy khóa sổ đến tháng ${requiredLock.slice(5, 7)}/${input.year} rồi đóng gói lưu trữ`,
      );
    }
    const current = await archiveOf(ctx, input.year);
    if (current?.state === 'built') {
      throw new DomainError('ARCHIVE_EXISTS', 409, `Năm ${input.year} đã được đóng gói lưu trữ; gói lưu trữ chỉ tạo một lần`);
    }
    if (current?.requestedAt && Date.parse(current.requestedAt) > Date.now() - ARCHIVE_REQUEST_COOLDOWN_MINUTES * 60_000) {
      throw new DomainError('ARCHIVE_PENDING', 409, `Gói lưu trữ năm ${input.year} đang được tạo; hãy đợi xong rồi xem lại`);
    }
    ctx.audit({
      year: input.year,
      fiscal_year_end_month: fyEndMonth,
      vat_filing_period: tenant.vat_filing_period,
      period_from: yearStart,
      period_to: yearEnd,
      locked_through: through,
    });
    await archiveActivity(ctx, yearEnd, 'archive.requested', `Yêu cầu đóng gói lưu trữ năm ${input.year}`, '');
    await ctx.emit('finance.archive_requested', { year: input.year, requestCommandId: ctx.commandId });
    return { year: input.year, state: 'requested', requestedAt: ctx.now.toISOString(), builtAt: null, manifestSha256: null, parts: null, documents: null };
  },
});

export interface ArchiveSourceFile {
  id: string;
  filename: string;
  contentType: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface ArchiveSourceTaxFilingReceipt {
  receiptId: string;
  legalEntityId: string;
  period: string;
  returnKind: TaxFilingReturnKind;
  fileId: string;
  filename: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface ArchiveSource {
  orgSlug: string;
  vatFilingPeriod: 'month' | 'quarter' | null;
  fiscalYearEndMonth: number;
  periodFrom: string;
  periodTo: string;
  superseded?: boolean;
  hasTaxCode: boolean;
  lockedThrough: string | null;
  // The package already recorded for the year, if any: the worker builds nothing more (a job retried after its record).
  recorded: RecordedArchive | null;
  // The original file (plus any attached original e-invoice XML) of every document (purchase or sale) whose entry is dated in the fiscal year, once each.
  files: ArchiveSourceFile[];
  // Tax filing receipt files (PDF/XML) whose filing period falls within [periodFrom, periodTo] (#8733, BRIEF-2).
  taxFilingReceipts?: ArchiveSourceTaxFilingReceipt[];
  // The legal entities whose books go in the package (#1280): the default entity, then every other entity with an entry
  // dated up to the fiscal year's end. Each gets its own journal, ledger, statements and VAT working.
  legalEntities: Array<{ id: string; isDefault: boolean; name?: string | undefined; taxCode?: string | null | undefined }>;
}

export const yearArchiveSource = defineQuery({
  name: 'finance.archive.source',
  input: z.object({ year: zArchiveYear, requestCommandId: zId.optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<ArchiveSource> => {
    const frozen = await resolveFrozenRequestPeriod(ctx, input.year, input.requestCommandId);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'vat_filing_period', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const recordedArchive = (await auditRows(ctx, 'finance.archive.record', input.year)).map(recorded).find((r) => r !== null) ?? null;
    if (frozen?.superseded) {
      const fallbackBounds = fiscalYearBounds(input.year, 12);
      return {
        orgSlug: tenant.slug,
        vatFilingPeriod: tenant.vat_filing_period,
        fiscalYearEndMonth: 12,
        periodFrom: fallbackBounds.from,
        periodTo: fallbackBounds.to,
        superseded: true,
        hasTaxCode: tenant.tax_code !== null,
        lockedThrough: await lockedThrough(ctx),
        recorded: recordedArchive,
        files: [],
        taxFilingReceipts: [],
        legalEntities: [],
      };
    }
    const fyEndMonth = frozen?.fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx));
    const { from: yearStart, to: yearEnd } = frozen ?? fiscalYearBounds(input.year, fyEndMonth);
    const vatFilingPeriod = frozen?.vatFilingPeriod !== undefined ? frozen.vatFilingPeriod : tenant.vat_filing_period;
    const files = await ctx.trx
      .with('docs', (db) =>
        db
          .selectFrom('ludy_finance.journal_entry as j')
          .innerJoin('ludy_finance.purchase_document as d', (join) => join.onRef('d.org_id', '=', 'j.org_id').onRef('d.id', '=', 'j.source_id'))
          .select(['d.org_id', 'd.source_file_id', 'd.proposal_id'])
          .where('j.org_id', '=', ctx.orgId)
          .where('j.source_type', '=', 'finance.purchase_document')
          .where('j.entry_date', '>=', yearStart)
          .where('j.entry_date', '<=', yearEnd),
      )
      .selectFrom('docs')
      .innerJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'docs.org_id').onRef('f.id', '=', 'docs.source_file_id'))
      .select(['f.id', 'f.filename', 'f.content_type', 'f.storage_key', 'f.generation', 'f.sha256'])
      .where('docs.source_file_id', 'is not', null)
      .union((eb) =>
        eb
          .selectFrom('docs')
          .innerJoin('ludy_kernel.extraction as x', (join) =>
            join.onRef('x.org_id', '=', 'docs.org_id').onRef('x.original_of_proposal_id', '=', 'docs.proposal_id'),
          )
          .innerJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'x.org_id').onRef('f.id', '=', 'x.file_id'))
          .select(['f.id', 'f.filename', 'f.content_type', 'f.storage_key', 'f.generation', 'f.sha256'])
          .where('docs.proposal_id', 'is not', null),
      )
      .orderBy('id')
      .execute();
    const legalEntities = await archiveEntities(ctx, yearEnd);
    const receiptRows = await ctx.trx
      .selectFrom('ludy_finance.tax_filing_receipt as r')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
      )
      .select([
        'r.id',
        'r.legal_entity_id',
        'r.period',
        'r.return_kind',
        'r.file_id',
        'r.file_name',
        'f.storage_key',
        'f.generation',
        'f.sha256',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
      .where('f.created_by', 'is not', null)
      .where((eb) => eb('f.created_by', '=', eb.ref('r.recorded_by')))
      .where('f.original_deleted_at', 'is', null)
      .where(sql<boolean>`lower(f.sha256) = lower(r.file_sha256)`)
      .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${TAX_FILING_RECEIPT_MAX_BYTES}`)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('r.content_type', '=', 'application/pdf'),
            eb('f.content_type', '=', 'application/pdf'),
          ]),
          eb.and([
            eb('r.content_type', 'in', ['application/xml', 'text/xml']),
            eb('f.content_type', 'in', ['application/xml', 'text/xml']),
          ]),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb('f.upload_entity_id', 'is', null),
          eb('f.upload_entity_id', '=', eb.ref('r.legal_entity_id')),
        ]),
      )
      .orderBy('r.period', 'asc')
      .orderBy('r.return_kind', 'asc')
      .orderBy('r.created_at', 'asc')
      .orderBy('r.id', 'asc')
      .execute();

    const taxFilingReceipts: ArchiveSourceTaxFilingReceipt[] = receiptRows
      .filter((r) => taxFilingPeriodInYearRange(r.period, input.year, yearStart, yearEnd))
      .map((r) => ({
        receiptId: r.id,
        legalEntityId: r.legal_entity_id,
        period: r.period,
        returnKind: r.return_kind as TaxFilingReturnKind,
        fileId: r.file_id,
        filename: r.file_name,
        key: r.storage_key,
        generation: r.generation,
        sha256: r.sha256.toLowerCase(),
      }));

    return {
      orgSlug: tenant.slug,
      vatFilingPeriod,
      fiscalYearEndMonth: fyEndMonth,
      periodFrom: yearStart,
      periodTo: yearEnd,
      hasTaxCode: tenant.tax_code !== null,
      lockedThrough: await lockedThrough(ctx),
      recorded: (await auditRows(ctx, 'finance.archive.record', input.year)).map(recorded).find((r) => r !== null) ?? null,
      files: files.map((f) => ({ id: f.id, filename: f.filename, contentType: f.content_type, key: f.storage_key, generation: f.generation, sha256: f.sha256 })),
      taxFilingReceipts,
      legalEntities,
    };
  },
});

export const zArchiveRecord = z.object({
  year: zArchiveYear,
  manifestKey: z.string().max(200),
  manifestSha256: zSha256,
  manifestGeneration: zGeneration,
  parts: z.number().int().min(0),
  documents: z.number().int().min(0),
  requestCommandId: zId.nullable().optional(),
  fiscalYearEndMonth: z.number().int().min(1).max(12).optional(),
  periodFrom: zLocalDate.optional(),
  periodTo: zLocalDate.optional(),
});

export const yearArchiveRecord = defineCommand({
  name: 'finance.archive.record',
  input: zArchiveRecord,
  risk: 'R1',
  // Records, as its audit row, the package the worker already wrote; the package itself is build's effect. R3 here
  // would put the worker under P13 (a system R3 needs an approved proposal), which the plan does not call for.
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    if (input.manifestKey !== archiveKey(ctx.orgId, input.year, input.manifestSha256)) {
      throw new DomainError('INVALID_STORAGE_KEY', 422, 'Khóa lưu trữ của gói không hợp lệ');
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.archive:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    // Written once: a second build of the same year (two workers at once) keeps the first record.
    if ((await archiveOf(ctx, input.year))?.state === 'built') {
      ctx.audit({ year: input.year, duplicate: true, manifest_key: input.manifestKey });
      return { recorded: false };
    }
    const frozen = await resolveFrozenRequestPeriod(ctx, input.year, input.requestCommandId);
    if (frozen?.superseded) {
      ctx.audit({ year: input.year, superseded: true, manifest_key: input.manifestKey });
      return { recorded: false };
    }
    const fyEndMonth = frozen?.fiscalYearEndMonth ?? input.fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx));
    const bounds = fiscalYearBounds(input.year, fyEndMonth);
    const yearStart = frozen?.from ?? bounds.from;
    const yearEnd = frozen?.to ?? bounds.to;
    if (
      (input.fiscalYearEndMonth !== undefined && input.fiscalYearEndMonth !== fyEndMonth) ||
      (input.periodFrom !== undefined && input.periodFrom !== yearStart) ||
      (input.periodTo !== undefined && input.periodTo !== yearEnd) ||
      yearStart > yearEnd
    ) {
      throw new DomainError('ARCHIVE_PERIOD_MISMATCH', 409, `Kỳ đóng gói lưu trữ năm ${input.year} không khớp với yêu cầu ban đầu; hãy tạo lại gói`);
    }
    if (continuityError(await collectArchiveSpans(ctx, true, input.year), input.year, yearStart, yearEnd) !== null) {
      ctx.audit({ year: input.year, superseded: true, manifest_key: input.manifestKey });
      return { recorded: false };
    }
    ctx.audit({
      format: ARCHIVE_FORMAT,
      year: input.year,
      fiscal_year_end_month: fyEndMonth,
      period_from: yearStart,
      period_to: yearEnd,
      manifest_key: input.manifestKey,
      manifest_sha256: input.manifestSha256,
      manifest_generation: input.manifestGeneration,
      parts: input.parts,
      documents: input.documents,
    });
    await archiveActivity(ctx, yearEnd, 'archive.built', `Đã đóng gói lưu trữ năm ${input.year}`, ` (${input.documents} chứng từ gốc)`);
    return { recorded: true };
  },
});

export const yearArchiveList = defineQuery({
  name: 'finance.archive.list',
  input: z.object({}),
  access: OWNERS,
  handler: async (ctx): Promise<YearArchives> => {
    const buildRows = await auditRows(ctx, 'finance.archive.build');
    const recordRows = await auditRows(ctx, 'finance.archive.record');
    const builtByYear = new Map<number, RecordedArchive>();
    for (const row of recordRows) {
      const rec = recorded(row);
      if (rec && !builtByYear.has(rec.year)) {
        builtByYear.set(rec.year, rec);
      }
    }
    const requestedByYear = new Map<number, Date>();
    for (const row of buildRows) {
      const year = zArchiveYear.safeParse((row.detail as { year?: unknown } | null)?.year);
      if (year.success && !requestedByYear.has(year.data)) {
        requestedByYear.set(year.data, row.occurred_at);
      }
    }
    const years = new Set<number>([...builtByYear.keys(), ...requestedByYear.keys()]);
    const archives: YearArchive[] = [];
    for (const year of [...years].sort((a, b) => b - a)) {
      const built = builtByYear.get(year);
      if (built) {
        archives.push({
          year,
          state: 'built',
          requestedAt: null,
          builtAt: built.builtAt,
          manifestSha256: built.manifestSha256,
          parts: built.parts,
          documents: built.documents,
        });
        continue;
      }
      const requestedAt = requestedByYear.get(year);
      if (requestedAt) {
        archives.push({
          year,
          state: 'requested',
          requestedAt: requestedAt.toISOString(),
          builtAt: null,
          manifestSha256: null,
          parts: null,
          documents: null,
        });
      }
    }
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('vat_filing_period').where('org_id', '=', ctx.orgId).executeTakeFirst();
    return {
      lockedThrough: await lockedThrough(ctx),
      fiscalYearEndMonth: await readFiscalYearEndMonth(ctx),
      vatFilingPeriod: tenant?.vat_filing_period ?? null,
      archives,
    };
  },
});

// The recorded package of a year, for the download route and the verification (owners, and the system).
export const yearArchiveGet = defineQuery({
  name: 'finance.archive.get',
  input: z.object({ year: zArchiveYear }),
  access: OWNERS,
  handler: async (ctx, input): Promise<RecordedArchive | null> =>
    (await auditRows(ctx, 'finance.archive.record', input.year)).map(recorded).find((r) => r !== null) ?? null,
});

export const yearArchiveCommands = [yearArchiveBuild, yearArchiveRecord];
export const yearArchiveQueries = [yearArchiveSource, yearArchiveList, yearArchiveGet];
