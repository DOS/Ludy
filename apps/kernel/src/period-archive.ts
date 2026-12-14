// SPDX-License-Identifier: AGPL-3.0-only
// Period SHA-256 WORM archive builder and verifier (#8733, BRIEF-2; Refs #8572).
//
// buildPeriodArchive builds a deterministic ludy-period-archive-v1 JSON manifest for a locked month, storing
// generated parts and the manifest create-only under archive/<org_id>/period/<YYYY-MM>/<sha256> (which inherits
// S3 Object Lock WORM retention automatically) and recording metadata via finance.period_archive.build (owner-only, R2).
//
// verifyPeriodArchive reads the recorded manifest and every pinned part, tax filing receipt, and purchase document
// original at its recorded version, recomputing SHA-256 to detect any tampering or missing objects.
import {
  PERIOD_ARCHIVE_FORMAT,
  buildVat01Xml,
  buildVatWorkbook,
  type OwnerTaxBriefPeriodResult,
  type PeriodArchiveSource,
  type RecordedPeriodArchive,
  type VatDeclaration,
  type VatReport,
} from '@ludy/mod-finance';
import type { PeriodArchiveVerification } from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  DomainError,
  periodArchiveKey,
  readVerified,
  sha256Hex,
  type Actor,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface PeriodArchivePart {
  name: string;
  kind: 'tax_brief' | 'vat_working' | 'vat_xml';
  key: string;
  generation: string;
  sha256: string;
  bytes: number;
}

export interface PeriodArchiveTaxFilingReceipt {
  receiptId: string;
  period: string;
  returnKind: string;
  fileId: string;
  filename: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface PeriodArchiveDocument {
  fileId: string;
  filename: string;
  key: string;
  generation: string | null;
  sha256: string;
}

export interface PeriodArchiveManifest {
  format: typeof PERIOD_ARCHIVE_FORMAT;
  orgId: string;
  orgSlug: string;
  legalEntityId: string;
  period: string;
  periodFrom: string;
  periodTo: string;
  lockedThrough: string;
  vatFilingPeriod: 'month' | 'quarter' | null;
  vatPeriod: string | null;
  briefSha256: string;
  ledgerFingerprint: string;
  parts: PeriodArchivePart[];
  taxFilingReceipts: PeriodArchiveTaxFilingReceipt[];
  documents: PeriodArchiveDocument[];
  notes: string[];
}

export class PeriodArchiveManifestFormatError extends Error {
  constructor(key: string) {
    super(`period archive manifest is not ${PERIOD_ARCHIVE_FORMAT}: ${key}`);
    this.name = 'PeriodArchiveManifestFormatError';
  }
}

export async function buildPeriodArchive(
  deps: { runtime: Runtime; store: BlobStore; brand?: string },
  orgId: string,
  actor: Actor,
  input: { period: string; legalEntityId?: string | undefined; idempotencyKey?: string | undefined },
): Promise<RecordedPeriodArchive> {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới tạo được bản lưu trữ kỳ WORM');
  }
  const { runtime, store } = deps;
  const brand = deps.brand ?? DEFAULT_BRAND_NAME;
  const scope = { actor, orgId };

  const source = await runtime.query<PeriodArchiveSource>(
    'finance.period_archive.source',
    { period: input.period, ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}) },
    scope,
  );

  const entityScope = { legalEntityId: source.legalEntityId };
  const suffix = source.legalEntityIsDefault ? '' : `-${source.legalEntityId.slice(0, 8)}`;
  const parts: PeriodArchivePart[] = [];
  const notes: string[] = [];

  const storePart = async (name: string, kind: PeriodArchivePart['kind'], bytes: Uint8Array, contentType: string) => {
    const sha256 = sha256Hex(bytes);
    const key = periodArchiveKey(orgId, source.period, sha256);
    const generation = await store.put(key, bytes, contentType);
    parts.push({ name, kind, key, generation, sha256, bytes: bytes.byteLength });
  };

  // 1. Canonical Owner Tax Brief JSON for the locked month.
  const brief = await runtime.query<OwnerTaxBriefPeriodResult>(
    'finance.tax_brief.period',
    { period: source.period, ...entityScope },
    scope,
  );
  const briefBytes = new TextEncoder().encode(JSON.stringify(brief, null, 2));
  await storePart(`owner-tax-brief-${source.period}${suffix}.json`, 'tax_brief', briefBytes, 'application/json');

  // 2. VAT 01/GTGT working workbook and XML when the month ends a VAT cycle.
  if (source.vatPeriod) {
    const report = await runtime.query<VatReport>(
      'finance.vat.period',
      { period: source.vatPeriod, ...entityScope },
      scope,
    );
    await storePart(
      `gtgt-${source.vatPeriod}${suffix}.xlsx`,
      'vat_working',
      await buildVatWorkbook(report, source.orgSlug, brand),
      XLSX,
    );
    if (source.hasTaxCode) {
      const declaration = await runtime.query<VatDeclaration>(
        'finance.vat.declaration',
        { period: source.vatPeriod, vatFilingPeriod: source.vatFilingPeriod, ...entityScope },
        scope,
      );
      const xml = buildVat01Xml(declaration, source.periodTo);
      await storePart(
        `01gtgt-${source.vatPeriod}${suffix}.xml`,
        'vat_xml',
        new TextEncoder().encode(xml),
        'application/xml',
      );
    } else {
      notes.push('Tổ chức chưa có mã số thuế nên gói kỳ không có tờ khai 01/GTGT dạng XML');
    }
  } else {
    notes.push(`Tháng ${source.period} không phải tháng cuối quý kê khai GTGT nên không đính kèm tờ khai 01/GTGT`);
  }

  const manifest: PeriodArchiveManifest = {
    format: PERIOD_ARCHIVE_FORMAT,
    orgId,
    orgSlug: source.orgSlug,
    legalEntityId: source.legalEntityId,
    period: source.period,
    periodFrom: source.periodFrom,
    periodTo: source.periodTo,
    lockedThrough: source.lockedThrough,
    vatFilingPeriod: source.vatFilingPeriod,
    vatPeriod: source.vatPeriod,
    briefSha256: brief.briefSha256,
    ledgerFingerprint: brief.ledgerFingerprint,
    parts,
    taxFilingReceipts: source.taxFilingReceipts.map((r) => ({
      receiptId: r.receiptId,
      period: r.period,
      returnKind: r.returnKind,
      fileId: r.fileId,
      filename: r.filename,
      key: r.key,
      generation: r.generation,
      sha256: r.sha256,
    })),
    documents: source.files.map((f) => ({
      fileId: f.id,
      filename: f.filename,
      key: f.key,
      generation: f.generation,
      sha256: f.sha256,
    })),
    notes,
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  const manifestSha256 = sha256Hex(manifestBytes);
  const manifestKey = periodArchiveKey(orgId, source.period, manifestSha256);
  const manifestGeneration = await store.put(manifestKey, manifestBytes, 'application/json');

  return runtime.execute<RecordedPeriodArchive>(
    'finance.period_archive.build',
    {
      period: source.period,
      legalEntityId: source.legalEntityId,
      manifestKey,
      manifestSha256,
      manifestGeneration,
      briefSha256: brief.briefSha256,
      ledgerFingerprint: brief.ledgerFingerprint,
      parts: parts.length,
      taxFilingReceipts: manifest.taxFilingReceipts.length,
      documents: manifest.documents.length,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function readPeriodArchiveManifest(
  store: BlobStore,
  archive: RecordedPeriodArchive,
): Promise<PeriodArchiveManifest> {
  const bytes = await readVerified(store, {
    key: archive.manifestKey,
    generation: archive.manifestGeneration,
    sha256: archive.manifestSha256,
  });
  let manifest: Partial<PeriodArchiveManifest> | null = null;
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes)) as Partial<PeriodArchiveManifest> | null;
  } catch {
    // Reported below as a format error.
  }
  if (
    manifest?.format !== PERIOD_ARCHIVE_FORMAT ||
    manifest.period !== archive.period ||
    manifest.legalEntityId !== archive.legalEntityId ||
    !Array.isArray(manifest.parts) ||
    !Array.isArray(manifest.taxFilingReceipts) ||
    !Array.isArray(manifest.documents)
  ) {
    throw new PeriodArchiveManifestFormatError(archive.manifestKey);
  }
  return manifest as PeriodArchiveManifest;
}

export async function verifyPeriodArchive(
  store: BlobStore,
  orgId: string,
  archive: RecordedPeriodArchive,
): Promise<PeriodArchiveVerification> {
  const problems: PeriodArchiveVerification['problems'] = [];
  const outcome = (error: unknown): 'missing' | 'changed' | null => {
    if (error instanceof BlobNotFoundError) return 'missing';
    if (error instanceof BlobIntegrityError || error instanceof PeriodArchiveManifestFormatError) return 'changed';
    return null;
  };

  let manifest: PeriodArchiveManifest;
  try {
    manifest = await readPeriodArchiveManifest(store, archive);
  } catch (error) {
    const code = outcome(error);
    if (!code) throw error;
    return {
      period: archive.period,
      legalEntityId: archive.legalEntityId,
      ok: false,
      checked: 1,
      problems: [{ code: code === 'changed' ? 'manifest_changed' : 'missing', name: 'manifest' }],
    };
  }

  let checked = 1;
  const parts = manifest.parts.filter((p) => p.key === periodArchiveKey(orgId, archive.period, p.sha256));
  const receipts = manifest.taxFilingReceipts.filter((r) => r.key.startsWith(`org/${orgId}/`));
  const documents = manifest.documents.filter((d) => d.key.startsWith(`org/${orgId}/`));
  if (
    manifest.orgId !== orgId ||
    parts.length !== manifest.parts.length ||
    receipts.length !== manifest.taxFilingReceipts.length ||
    documents.length !== manifest.documents.length
  ) {
    problems.push({ code: 'manifest_changed', name: 'manifest' });
  }

  const items = [
    ...parts.map((p) => ({ name: p.name, ref: p })),
    ...receipts.map((r) => ({ name: r.filename, ref: r })),
    ...documents.map((d) => ({ name: d.filename, ref: d })),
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

  return {
    period: archive.period,
    legalEntityId: archive.legalEntityId,
    ok: problems.length === 0,
    checked,
    problems,
  };
}
