// Fiscal year archive packages (issue #922, plan §7.9), worker and verification side. The commands and queries are
// modules/finance/src/year-archive.ts.
//
// runYearArchive builds the package of one year once finance.archive.build asked for it: the journal workbook, the
// ledger workbook (trial balance, general ledger, receivables and payables), the financial statements (B01 and B02),
// the VAT working of every month or quarter of the year (by the org's filing period) and, when the org has a tax code,
// its 01/GTGT XML. Each part is stored once under archive/<org_id>/<year>/<sha256> (content addressed, create-only;
// on S3 with S3_ARCHIVE_LOCK_DAYS it is locked). The manifest lists every part and the original file of every
// document of the year (by storage key, version and sha256; the originals stay where they are, Ludy never deletes
// them) and names the command that asked for the build; it is stored the same way and recorded by
// finance.archive.record, whose audit row is the build's.
//
// verifyYearArchive reads the recorded manifest and every part and original at its recorded version, and reports each
// one that is missing or whose bytes no longer hash to the manifest's sha256.
import {
  ARCHIVE_FORMAT,
  JOURNAL_EXPORT_LIMIT,
  buildJournalWorkbook,
  buildLedgerWorkbook,
  buildStatementsWorkbook,
  buildVat01Xml,
  buildVatWorkbook,
  type ArchiveSource,
  type FinancialStatements,
  type JournalEntryView,
  type LedgerBook,
  type OwnerTaxBriefPeriodResult,
  type RecordedArchive,
  type VatDeclaration,
  type VatReport,
} from '@ludy/mod-finance';
import { archiveLockEnd, fiscalYearBounds, fiscalYearMonths, type YearArchiveVerification } from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  DomainError,
  archiveKey,
  readVerified,
  sha256Hex,
  type Actor,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';

export const YEAR_ARCHIVE_ACTOR: Actor = { type: 'system', component: 'finance.archive' };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface ArchivePart {
  name: string;
  kind: 'journal' | 'ledger' | 'statements' | 'vat_working' | 'vat_xml' | 'tax_brief';
  key: string;
  generation: string;
  sha256: string;
  bytes: number;
  // The legal entity whose books the part holds (#1280); absent for the default entity's parts and in packages built
  // before #1280.
  legalEntityId?: string;
}

export interface ArchiveDocument {
  fileId: string;
  filename: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface ArchiveTaxFilingReceipt {
  receiptId: string;
  period: string;
  returnKind: string;
  fileId: string;
  filename: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface YearArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  orgId: string;
  orgSlug: string;
  year: number;
  fiscalYearEndMonth?: number;
  periodFrom?: string;
  periodTo?: string;
  // Every date up to this one was locked when the package was built.
  lockedThrough: string;
  builtAt: string;
  // The finance.archive.build command that asked for this package (its audit row's command_id).
  requestCommandId: string | null;
  parts: ArchivePart[];
  documents: ArchiveDocument[];
  // Tax filing receipt files for periods within [periodFrom, periodTo] (#8733, BRIEF-2).
  taxFilingReceipts?: ArchiveTaxFilingReceipt[];
  // What the package leaves out, and why (a VAT XML for an org without a tax code, for example).
  notes: string[];
}

// The VAT periods of a fiscal year by the org's filing period: calendar quarters covering the fiscal months when it
// files quarterly, else the twelve months of the fiscal year.
export function vatPeriods(year: number, filing: ArchiveSource['vatFilingPeriod'], fiscalYearEndMonth = 12): string[] {
  const months = fiscalYearMonths(year, fiscalYearEndMonth);
  if (filing !== 'quarter') return months;
  const quarters: string[] = [];
  for (const ym of months) {
    const q = `${ym.slice(0, 4)}-Q${Math.ceil(Number(ym.slice(5, 7)) / 3)}`;
    if (quarters.at(-1) !== q) quarters.push(q);
  }
  return quarters;
}

export async function runYearArchive(
  // brand: BRAND_NAME (#1045), the creator the workbooks name; "Ludy" when not given.
  deps: { runtime: Runtime; store: BlobStore; brand?: string },
  orgId: string,
  year: number,
  options: { requestCommandId?: string | null; now?: () => Date } = {},
): Promise<{ manifestKey: string; recorded: boolean }> {
  const { runtime, store } = deps;
  const brand = deps.brand ?? DEFAULT_BRAND_NAME;
  const scope = { actor: YEAR_ARCHIVE_ACTOR, orgId };
  const source = await runtime.query<ArchiveSource>(
    'finance.archive.source',
    { year, ...(options.requestCommandId ? { requestCommandId: options.requestCommandId } : {}) },
    scope,
  );
  // A job retried after its record, or superseded by a newer request, builds nothing.
  if (source.recorded) return { manifestKey: source.recorded.manifestKey, recorded: false };
  if (source.superseded) return { manifestKey: '', recorded: false };
  const fyEndMonth = source.fiscalYearEndMonth ?? 12;
  const { from: yearStart, to: yearEnd } = fiscalYearBounds(year, fyEndMonth);
  if ((source.periodFrom && source.periodFrom !== yearStart) || (source.periodTo && source.periodTo !== yearEnd)) {
    throw new DomainError('ARCHIVE_PERIOD_MISMATCH', 409, `Kỳ đóng gói lưu trữ năm ${year} không nhất quán; hãy yêu cầu lại`);
  }
  const requiredLock = archiveLockEnd(year, fyEndMonth, source.vatFilingPeriod);
  // The lock may have been lifted since the request: build only a year still locked through its fiscal year and final VAT period.
  if (!source.lockedThrough || source.lockedThrough < requiredLock) {
    throw new DomainError('ARCHIVE_YEAR_OPEN', 422, `Năm ${year} không còn khóa sổ đủ kỳ báo cáo; gói lưu trữ chưa được tạo`);
  }

  const parts: ArchivePart[] = [];
  const notes: string[] = [];
  // The books of each legal entity (#1280): the default entity's parts keep their names, another entity's carry the
  // start of its id. A source without the list (a package asked for before #1280) holds the default entity's books.
  const entities: Array<{ id: string; isDefault: boolean; name?: string | undefined; taxCode?: string | null | undefined } | null> = source.legalEntities?.length
    ? source.legalEntities
    : [null];
  for (const entity of entities) {
    const own = entity && !entity.isDefault ? { legalEntityId: entity.id } : {};
    const of = entity ? { legalEntityId: entity.id } : {};
    const suffix = entity && !entity.isDefault ? `-${entity.id.slice(0, 8)}` : '';
    const entityUnit = entity?.name || entity?.taxCode ? { name: entity.name, taxCode: entity.taxCode } : undefined;
    const store1 = async (name: string, kind: ArchivePart['kind'], bytes: Uint8Array, contentType: string) => {
      const sha256 = sha256Hex(bytes);
      const key = archiveKey(orgId, year, sha256);
      const generation = await store.put(key, bytes, contentType);
      parts.push({ name, kind, key, generation, sha256, bytes: bytes.byteLength, ...own });
    };

    const entries = await runtime.query<JournalEntryView[]>('finance.journal.list', { from: yearStart, to: yearEnd, limit: JOURNAL_EXPORT_LIMIT, ...of }, scope);
    if (entries.length >= JOURNAL_EXPORT_LIMIT) {
      throw new DomainError('EXPORT_TOO_LARGE', 422, `Năm ${year} có quá nhiều bút toán để đóng gói một lần`);
    }
    await store1(
      `so-nhat-ky-${year}${suffix}.xlsx`,
      'journal',
      await buildJournalWorkbook([...entries].reverse(), source.orgSlug, brand, { unit: entityUnit, from: yearStart, to: yearEnd }),
      XLSX,
    );
    const book = await runtime.query<LedgerBook>('finance.ledger.book', { period: String(year), fiscalYearEndMonth: fyEndMonth, ...of }, scope);
    await store1(`so-sach-${year}${suffix}.xlsx`, 'ledger', await buildLedgerWorkbook(book, source.orgSlug, brand), XLSX);
    const statements = await runtime.query<FinancialStatements>('finance.statements.period', { period: String(year), fiscalYearEndMonth: fyEndMonth, ...of }, scope);
    await store1(`bao-cao-tai-chinh-${year}${suffix}.xlsx`, 'statements', await buildStatementsWorkbook(statements, source.orgSlug, brand), XLSX);

    for (const period of vatPeriods(year, source.vatFilingPeriod, fyEndMonth)) {
      const report = await runtime.query<VatReport>('finance.vat.period', { period, ...of }, scope);
      await store1(`gtgt-${period}${suffix}.xlsx`, 'vat_working', await buildVatWorkbook(report, source.orgSlug, brand), XLSX);
      if (!source.hasTaxCode) continue;
      const declaration = await runtime.query<VatDeclaration>('finance.vat.declaration', { period, vatFilingPeriod: source.vatFilingPeriod, ...of }, scope);
      // The filing date is the day in Vietnam, not in UTC.
      const xml = buildVat01Xml(declaration, (options.now?.() ?? new Date()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }));
      await store1(`01gtgt-${period}${suffix}.xml`, 'vat_xml', new TextEncoder().encode(xml), 'application/xml');
    }

    // Canonical monthly Owner Tax Briefs for the entity's fiscal year (#8733, BRIEF-2).
    const briefs: OwnerTaxBriefPeriodResult[] = [];
    for (const ym of fiscalYearMonths(year, fyEndMonth)) {
      briefs.push(await runtime.query<OwnerTaxBriefPeriodResult>('finance.tax_brief.period', { period: ym, ...of }, scope));
    }
    const taxBriefsPayload = {
      format: 'ludy-owner-tax-briefs-v1',
      orgId,
      year,
      fiscalYearEndMonth: fyEndMonth,
      periodFrom: yearStart,
      periodTo: yearEnd,
      legalEntityId: entity?.id ?? briefs[0]?.legalEntityId ?? null,
      briefs,
    };
    await store1(
      `owner-tax-briefs-${year}${suffix}.json`,
      'tax_brief',
      new TextEncoder().encode(JSON.stringify(taxBriefsPayload, null, 2)),
      'application/json',
    );
  }
  if (!source.hasTaxCode) notes.push('Tổ chức chưa có mã số thuế nên gói không có tờ khai 01/GTGT dạng XML');

  const manifest: YearArchiveManifest = {
    format: ARCHIVE_FORMAT,
    orgId,
    orgSlug: source.orgSlug,
    year,
    fiscalYearEndMonth: fyEndMonth,
    periodFrom: yearStart,
    periodTo: yearEnd,
    lockedThrough: source.lockedThrough,
    builtAt: (options.now?.() ?? new Date()).toISOString(),
    requestCommandId: options.requestCommandId ?? null,
    parts,
    documents: source.files.map((f) => ({ fileId: f.id, filename: f.filename, key: f.key, generation: f.generation, sha256: f.sha256 })),
    taxFilingReceipts: (source.taxFilingReceipts ?? []).map((r) => ({
      receiptId: r.receiptId,
      period: r.period,
      returnKind: r.returnKind,
      fileId: r.fileId,
      filename: r.filename,
      key: r.key,
      generation: r.generation,
      sha256: r.sha256,
    })),
    notes,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  const sha256 = sha256Hex(bytes);
  const manifestKey = archiveKey(orgId, year, sha256);
  const manifestGeneration = await store.put(manifestKey, bytes, 'application/json');
  const { recorded } = await runtime.execute<{ recorded: boolean }>(
    'finance.archive.record',
    {
      year,
      manifestKey,
      manifestSha256: sha256,
      manifestGeneration,
      parts: parts.length,
      documents: manifest.documents.length,
      fiscalYearEndMonth: fyEndMonth,
      periodFrom: yearStart,
      periodTo: yearEnd,
      ...(options.requestCommandId ? { requestCommandId: options.requestCommandId } : {}),
    },
    scope,
  );
  return { manifestKey, recorded };
}

// Reads the recorded manifest of a year (at its version, checked against its sha256).
export async function readYearArchiveManifest(store: BlobStore, archive: RecordedArchive): Promise<YearArchiveManifest> {
  const bytes = await readVerified(store, { key: archive.manifestKey, generation: archive.manifestGeneration, sha256: archive.manifestSha256 });
  let manifest: Partial<YearArchiveManifest> | null = null;
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes)) as Partial<YearArchiveManifest> | null;
  } catch {
    // Reported below like any other manifest of another shape.
  }
  // The hash matches the record, so this is what the build wrote; a manifest of another format is not one Ludy reads.
  if (manifest?.format !== ARCHIVE_FORMAT || !Array.isArray(manifest.parts) || !Array.isArray(manifest.documents)) {
    throw new ArchiveManifestFormatError(archive.manifestKey);
  }
  return manifest as YearArchiveManifest;
}

export class ArchiveManifestFormatError extends Error {
  constructor(key: string) {
    super(`archive manifest is not ${ARCHIVE_FORMAT}: ${key}`);
    this.name = 'ArchiveManifestFormatError';
  }
}

export async function verifyYearArchive(store: BlobStore, orgId: string, archive: RecordedArchive): Promise<YearArchiveVerification> {
  const problems: YearArchiveVerification['problems'] = [];
  const outcome = (error: unknown): 'missing' | 'changed' | null => {
    if (error instanceof BlobNotFoundError) return 'missing';
    if (error instanceof BlobIntegrityError || error instanceof ArchiveManifestFormatError) return 'changed';
    return null;
  };
  let manifest: YearArchiveManifest;
  try {
    manifest = await readYearArchiveManifest(store, archive);
  } catch (error) {
    const code = outcome(error);
    if (!code) throw error;
    return { year: archive.year, ok: false, checked: 1, problems: [{ code: code === 'changed' ? 'manifest_changed' : 'missing', name: 'manifest' }] };
  }
  let checked = 1;
  // Only the org's own keys are read: a part outside the package's prefix, or an original outside the org's files, was
  // not written by the build.
  const parts = manifest.parts.filter((p) => p.key === archiveKey(orgId, archive.year, p.sha256));
  const documents = manifest.documents.filter((d) => d.key.startsWith(`org/${orgId}/`));
  const rawReceipts = Array.isArray(manifest.taxFilingReceipts) ? manifest.taxFilingReceipts : [];
  const receipts = rawReceipts.filter((r) => r.key.startsWith(`org/${orgId}/`));
  if (parts.length !== manifest.parts.length || documents.length !== manifest.documents.length || receipts.length !== rawReceipts.length) {
    problems.push({ code: 'manifest_changed', name: 'manifest' });
  }
  const items = [
    ...parts.map((p) => ({ name: p.name, ref: p })),
    ...documents.map((d) => ({ name: d.filename, ref: d })),
    ...receipts.map((r) => ({ name: r.filename, ref: r })),
  ];
  for (const { name, ref } of items) {
    checked += 1;
    try {
      await readVerified(store, { key: ref.key, generation: ref.generation, sha256: ref.sha256 });
    } catch (error) {
      const code = outcome(error);
      if (!code) throw error;
      problems.push({ code, name });
    }
  }
  return { year: archive.year, ok: problems.length === 0, checked, problems };
}
