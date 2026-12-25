// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers and sequential execution runners for bulk legacy paper-signed PDF archive (Wave 5 Package P, #7854; Wave 52C, #12962; Wave 52B, #12961).
import type { SignObligationCitationContract, SignObligationVisionPageInput } from '@ludy/kernel-contract';
import type { SignInspectStatus } from './sign-fields.ts';
import { isPhotoFilenameOrMimeCandidate } from './sign-photo-pdf.ts';

export const BULK_ARCHIVE_MAX_FILES = 20;
export const BULK_ARCHIVE_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const BULK_ARCHIVE_SCAN_TEXT_MIN_CHARS = 80;
const BULK_ARCHIVE_INSPECT_MAX_ATTEMPTS = 6;
const BULK_ARCHIVE_INSPECT_INTERVAL_MS = 1000;
const BULK_ARCHIVE_INSPECT_TIMEOUT_MS = 8000;

export type BulkArchiveFileStatus = 'queued' | 'importing_drive' | 'uploading' | 'archived' | 'error';

export type BulkArchiveItemSource = 'local' | 'drive';

export type BulkExtractStatus =
  | 'idle'
  | 'inspecting'
  | 'extracting'
  | 'extracted'
  | 'no_obligations'
  | 'scan_manual'
  | 'ai_blocked'
  | 'error';

type BulkArchiveRejectionReason = 'not_pdf' | 'too_large' | 'batch_limit' | 'duplicate_drive' | 'invalid_photo';

export interface BulkArchiveScanThumbnail {
  page: number;
  dataUrl: string;
}

export interface BulkArchiveRejectedFile {
  fileName: string;
  reason: BulkArchiveRejectionReason;
}

export interface DriveImportCandidate {
  fileId: string;
  name?: string | undefined;
  sizeBytes?: number | undefined;
}

export interface BulkArchiveQueueItem {
  id: string;
  source?: BulkArchiveItemSource | undefined;
  file: File | null;
  driveFileId?: string | null | undefined;
  importedFileId?: string | null | undefined;
  fileName: string;
  sizeBytes: number;
  title: string;
  signedDate: string;
  status: BulkArchiveFileStatus;
  errorMessage: string | null;
  envelopeId: string | null;
  inspectStatus: SignInspectStatus | null;
  extractStatus: BulkExtractStatus;
  extractCount: number;
  extractedExpiryDate: string | null;
  extractNote: string | null;
  extractedProposal?: BulkObligationProposalFields | null | undefined;
  extractedPages?: ReadonlyArray<{ page: number; text: string }> | undefined;
  bundledPhotoCount?: number | undefined;
  isImageOnlyScan?: boolean | undefined;
  scanThumbnails?: readonly BulkArchiveScanThumbnail[] | undefined;
  visionFallbackUsed?: boolean | undefined;
  manualCounterparty?: string | undefined;
  manualExpiryDate?: string | undefined;
  manualSaved?: boolean | undefined;
  confirmedOnServer?: boolean | undefined;
}

export interface BulkArchiveBatchDefaults {
  signedDate: string;
  folderId: string;
  notes: string;
}

interface BulkArchiveExternalPayload {
  title: string;
  sourceFileId: string;
  signedAt: string | null;
  folderId: string | null;
  notes: string | null;
}

interface BulkArchiveExternalResponse {
  envelopeId: string;
  inspectStatus: SignInspectStatus;
}

export interface BulkObligationProposalFields {
  counterpartyName?: string | null | undefined;
  counterpartyTaxCode?: string | null | undefined;
  effectiveDate?: string | null | undefined;
  expiryDate: string | null;
  renewalNoticeDays?: number | null | undefined;
  autoRenew?: boolean | undefined;
  contractValue?: string | null | undefined;
  currency?: string | undefined;
  depositProposal?: unknown | null | undefined;
  citations?: readonly SignObligationCitationContract[] | undefined;
  obligations: ReadonlyArray<unknown>;
}

interface BulkObligationExtractResponse {
  ai: string;
  status: string;
  obligation: (BulkObligationProposalFields & {
    proposal?: BulkObligationProposalFields | null | undefined;
  }) | null;
}

export function getTodayIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function deriveContractTitleFromFilename(filename: string): string {
  const stripped = filename.replace(/\.pdf$/i, '').trim();
  return stripped || 'Untitled contract';
}

export function formatFileSizeKbMb(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isPdfCandidate(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export function partitionBulkArchiveIncomingFiles(incoming: readonly File[]): {
  pdfAndOtherFiles: File[];
  photoFiles: File[];
} {
  const pdfAndOtherFiles: File[] = [];
  const photoFiles: File[] = [];
  for (const file of incoming) {
    if (!isPdfCandidate(file) && isPhotoFilenameOrMimeCandidate(file)) {
      photoFiles.push(file);
    } else {
      pdfAndOtherFiles.push(file);
    }
  }
  return { pdfAndOtherFiles, photoFiles };
}

export function isSparseScannedPdfPages(
  pages: ReadonlyArray<{ page: number; text: string }> | undefined,
): boolean {
  if (!pages || pages.length === 0) return true;
  let total = 0;
  const uniqueTexts = new Set<string>();
  let uniqueChars = 0;
  for (const p of pages) {
    const trimmed = p.text.trim();
    if (!trimmed) continue;
    total += trimmed.length;
    const norm = trimmed.replace(/\s+/g, ' ').toLowerCase();
    if (!uniqueTexts.has(norm)) {
      uniqueTexts.add(norm);
      uniqueChars += trimmed.length;
    }
  }
  return total < BULK_ARCHIVE_SCAN_TEXT_MIN_CHARS || uniqueChars < BULK_ARCHIVE_SCAN_TEXT_MIN_CHARS;
}

function toSignedAtIso(signedDate: string): string | null {
  const trimmed = signedDate.trim();
  if (!trimmed) return null;
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function validateAndEnqueueBulkArchiveFiles(
  existing: readonly BulkArchiveQueueItem[],
  incoming: readonly File[],
  defaultSignedDate: string,
  createId: () => string = () => crypto.randomUUID(),
): {
  nextItems: BulkArchiveQueueItem[];
  rejected: BulkArchiveRejectedFile[];
} {
  const nextItems: BulkArchiveQueueItem[] = [...existing];
  const rejected: BulkArchiveRejectedFile[] = [];

  for (const file of incoming) {
    if (!isPdfCandidate(file)) {
      rejected.push({ fileName: file.name, reason: 'not_pdf' });
      continue;
    }
    if (file.size > BULK_ARCHIVE_MAX_FILE_BYTES) {
      rejected.push({ fileName: file.name, reason: 'too_large' });
      continue;
    }
    if (nextItems.length >= BULK_ARCHIVE_MAX_FILES) {
      rejected.push({ fileName: file.name, reason: 'batch_limit' });
      continue;
    }
    nextItems.push({
      id: createId(),
      source: 'local',
      file,
      driveFileId: null,
      importedFileId: null,
      fileName: file.name,
      sizeBytes: file.size,
      title: deriveContractTitleFromFilename(file.name),
      signedDate: defaultSignedDate,
      status: 'queued',
      errorMessage: null,
      envelopeId: null,
      inspectStatus: null,
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    });
  }

  return { nextItems, rejected };
}

export function validateAndEnqueueDriveArchiveFiles(
  existing: readonly BulkArchiveQueueItem[],
  incoming: readonly DriveImportCandidate[],
  defaultSignedDate: string,
  createId: () => string = () => crypto.randomUUID(),
): {
  nextItems: BulkArchiveQueueItem[];
  rejected: BulkArchiveRejectedFile[];
} {
  const nextItems: BulkArchiveQueueItem[] = [...existing];
  const rejected: BulkArchiveRejectedFile[] = [];
  const seenDriveIds = new Set<string>(
    existing
      .map((item) => item.driveFileId?.trim())
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );

  for (const candidate of incoming) {
    const driveFileId = candidate.fileId.trim();
    if (!driveFileId) continue;
    const displayName = candidate.name?.trim() || `drive-${driveFileId.slice(0, 8)}.pdf`;
    if (seenDriveIds.has(driveFileId)) {
      rejected.push({ fileName: displayName, reason: 'duplicate_drive' });
      continue;
    }
    if (candidate.sizeBytes !== undefined && candidate.sizeBytes > BULK_ARCHIVE_MAX_FILE_BYTES) {
      rejected.push({ fileName: displayName, reason: 'too_large' });
      continue;
    }
    if (nextItems.length >= BULK_ARCHIVE_MAX_FILES) {
      rejected.push({ fileName: displayName, reason: 'batch_limit' });
      continue;
    }
    seenDriveIds.add(driveFileId);
    nextItems.push({
      id: createId(),
      source: 'drive',
      file: null,
      driveFileId,
      importedFileId: null,
      fileName: displayName,
      sizeBytes: candidate.sizeBytes ?? 0,
      title: deriveContractTitleFromFilename(displayName),
      signedDate: defaultSignedDate,
      status: 'queued',
      errorMessage: null,
      envelopeId: null,
      inspectStatus: null,
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    });
  }

  return { nextItems, rejected };
}

export function applyBatchDefaultsToQueue(
  items: readonly BulkArchiveQueueItem[],
  defaultSignedDate: string,
): BulkArchiveQueueItem[] {
  return items.map((item) =>
    item.status === 'archived'
      ? item
      : {
          ...item,
          signedDate: defaultSignedDate,
        },
  );
}

export async function archiveSingleBulkItem(params: {
  item: BulkArchiveQueueItem;
  defaults: BulkArchiveBatchDefaults;
  uploadPdf: (file: File) => Promise<{ fileId: string }>;
  importFromDrive?: ((driveFileId: string) => Promise<{ fileId: string; filename?: string; pageCount?: number }>) | undefined;
  archiveExternal: (payload: BulkArchiveExternalPayload) => Promise<BulkArchiveExternalResponse>;
  formatError: (err: unknown) => string;
  onUpdate: (id: string, patch: Partial<BulkArchiveQueueItem>) => void;
}): Promise<{ ok: boolean; envelopeId: string | null }> {
  const { item, defaults, uploadPdf, importFromDrive, archiveExternal, formatError, onUpdate } = params;

  const isDriveItem = item.source === 'drive' || (item.file === null && Boolean(item.driveFileId));
  let resolvedFileName = item.fileName;
  let resolvedTitle = item.title.trim() || deriveContractTitleFromFilename(resolvedFileName);
  try {
    let sourceFileId: string;
    if (isDriveItem) {
      if (item.importedFileId) {
        sourceFileId = item.importedFileId;
        onUpdate(item.id, { status: 'uploading', errorMessage: null });
      } else {
        if (!importFromDrive || !item.driveFileId) {
          throw new Error('Google Drive import is unavailable');
        }
        onUpdate(item.id, { status: 'importing_drive', errorMessage: null });
        const imported = await importFromDrive(item.driveFileId);
        sourceFileId = imported.fileId;
        if (imported.filename?.trim()) {
          resolvedFileName = imported.filename.trim();
          if (!item.title.trim() || item.title.trim() === deriveContractTitleFromFilename(item.fileName)) {
            resolvedTitle = deriveContractTitleFromFilename(resolvedFileName);
          }
        }
        onUpdate(item.id, {
          importedFileId: imported.fileId,
          fileName: resolvedFileName,
          title: resolvedTitle,
          status: 'uploading',
          errorMessage: null,
        });
      }
    } else {
      if (!item.file) {
        throw new Error('Missing local PDF file');
      }
      onUpdate(item.id, { status: 'uploading', errorMessage: null });
      const uploaded = await uploadPdf(item.file);
      sourceFileId = uploaded.fileId;
    }

    const archived = await archiveExternal({
      title: resolvedTitle,
      sourceFileId,
      signedAt: toSignedAtIso(item.signedDate),
      folderId: defaults.folderId || null,
      notes: defaults.notes.trim() || null,
    });
    onUpdate(item.id, {
      title: resolvedTitle,
      fileName: resolvedFileName,
      status: 'archived',
      errorMessage: null,
      envelopeId: archived.envelopeId,
      inspectStatus: archived.inspectStatus,
    });
    return { ok: true, envelopeId: archived.envelopeId };
  } catch (err) {
    onUpdate(item.id, {
      status: 'error',
      errorMessage: formatError(err),
    });
    return { ok: false, envelopeId: null };
  }
}

export async function runBulkArchiveQueue(params: {
  items: readonly BulkArchiveQueueItem[];
  defaults: BulkArchiveBatchDefaults;
  uploadPdf: (file: File) => Promise<{ fileId: string }>;
  importFromDrive?: ((driveFileId: string) => Promise<{ fileId: string; filename?: string; pageCount?: number }>) | undefined;
  archiveExternal: (payload: BulkArchiveExternalPayload) => Promise<BulkArchiveExternalResponse>;
  formatError: (err: unknown) => string;
  onUpdate: (id: string, patch: Partial<BulkArchiveQueueItem>) => void;
  isCancelled?: () => boolean;
}): Promise<{ archivedCount: number; failedCount: number }> {
  const { items, defaults, uploadPdf, importFromDrive, archiveExternal, formatError, onUpdate, isCancelled } = params;
  let archivedCount = 0;
  let failedCount = 0;

  for (const item of items) {
    if (isCancelled?.()) break;
    if (item.status === 'archived') continue;
    const outcome = await archiveSingleBulkItem({
      item,
      defaults,
      uploadPdf,
      importFromDrive,
      archiveExternal,
      formatError,
      onUpdate,
    });
    if (outcome.ok) archivedCount += 1;
    else failedCount += 1;
  }

  return { archivedCount, failedCount };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function pollInspectReadiness(params: {
  envelopeId: string;
  initialInspectStatus: SignInspectStatus | null;
  getEnvelope: (envelopeId: string) => Promise<{ inspectStatus: SignInspectStatus }>;
  maxAttempts?: number;
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  isCancelled?: () => boolean;
}): Promise<SignInspectStatus> {
  const {
    envelopeId,
    initialInspectStatus,
    getEnvelope,
    maxAttempts = BULK_ARCHIVE_INSPECT_MAX_ATTEMPTS,
    intervalMs = BULK_ARCHIVE_INSPECT_INTERVAL_MS,
    timeoutMs = BULK_ARCHIVE_INSPECT_TIMEOUT_MS,
    sleep = defaultSleep,
    now = () => Date.now(),
    isCancelled,
  } = params;

  if (initialInspectStatus === 'passed' || initialInspectStatus === 'failed') {
    return initialInspectStatus;
  }

  const startedAt = now();
  let lastStatus: SignInspectStatus = initialInspectStatus ?? 'pending';

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isCancelled?.()) break;
    if (attempt > 0) {
      if (now() - startedAt >= timeoutMs) break;
      await sleep(intervalMs);
      if (isCancelled?.()) break;
    }
    if (now() - startedAt >= timeoutMs && attempt > 0) break;
    try {
      const detail = await getEnvelope(envelopeId);
      lastStatus = detail.inspectStatus;
      if (lastStatus === 'passed' || lastStatus === 'failed') {
        return lastStatus;
      }
    } catch {
      // Transient poll failure stays bounded by maxAttempts/timeoutMs.
    }
  }

  return lastStatus;
}

export async function runBulkObligationExtraction(params: {
  items: readonly BulkArchiveQueueItem[];
  getEnvelope: (envelopeId: string) => Promise<{ inspectStatus: SignInspectStatus }>;
  extractPdfText: (file: File) => Promise<Array<{ page: number; text: string }> | undefined>;
  extractDrivePdfText?: ((importedFileId: string) => Promise<Array<{ page: number; text: string }> | undefined>) | undefined;
  rasterizeScanPages?: (
    file: File,
    options?: { thumbnailOnly?: boolean },
  ) => Promise<{
    pageCount: number;
    visionPages: SignObligationVisionPageInput[];
    thumbnails: BulkArchiveScanThumbnail[];
  }>;
  aiAvailable?: boolean | undefined;
  extractObligations: (
    envelopeId: string,
    pages?: ReadonlyArray<{ page: number; text: string }>,
    visionPages?: ReadonlyArray<SignObligationVisionPageInput>,
  ) => Promise<BulkObligationExtractResponse>;
  formatError: (err: unknown) => string;
  onUpdate: (id: string, patch: Partial<BulkArchiveQueueItem>) => void;
  isCancelled?: () => boolean;
  pollOptions?: {
    maxAttempts?: number;
    intervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  };
}): Promise<{
  extractedFiles: number;
  totalObligations: number;
  failedFiles: number;
  scanManualFiles: number;
  blockedReason: 'off' | 'budget' | null;
}> {
  const {
    items,
    getEnvelope,
    extractPdfText,
    extractDrivePdfText,
    rasterizeScanPages,
    aiAvailable = true,
    extractObligations,
    formatError,
    onUpdate,
    isCancelled,
    pollOptions,
  } = params;

  let extractedFiles = 0;
  let totalObligations = 0;
  let failedFiles = 0;
  let scanManualFiles = 0;
  let blockedReason: 'off' | 'budget' | null = null;
  let effectiveAiAvailable = aiAvailable;

  for (const item of items) {
    if (isCancelled?.()) break;
    if (item.status !== 'archived' || !item.envelopeId) continue;
    if (item.extractStatus === 'extracted') {
      extractedFiles += 1;
      totalObligations += item.extractCount;
      continue;
    }

    onUpdate(item.id, { extractStatus: 'inspecting', extractNote: null });
    const finalInspect = await pollInspectReadiness({
      envelopeId: item.envelopeId,
      initialInspectStatus: item.inspectStatus,
      getEnvelope,
      ...pollOptions,
      ...(isCancelled ? { isCancelled } : {}),
    });
    if (isCancelled?.()) break;

    onUpdate(item.id, { inspectStatus: finalInspect, extractStatus: 'extracting' });

    let pages: Array<{ page: number; text: string }> | undefined;
    if (item.file) {
      try {
        const parsed = await extractPdfText(item.file);
        if (parsed && parsed.length > 0) pages = parsed;
      } catch {
        // Client-side PDF text extraction is best-effort; server handles fallback cleanly.
      }
    } else if (item.importedFileId && extractDrivePdfText) {
      try {
        const parsed = await extractDrivePdfText(item.importedFileId);
        if (parsed && parsed.length > 0) pages = parsed;
      } catch {
        // Client-side PDF text extraction is best-effort; server handles fallback cleanly.
      }
    }

    const isImageOnlyScan = isSparseScannedPdfPages(pages);
    let visionPages: SignObligationVisionPageInput[] | undefined;
    let scanThumbnails: BulkArchiveScanThumbnail[] | undefined = item.scanThumbnails
      ? [...item.scanThumbnails]
      : undefined;

      if (!effectiveAiAvailable) {
        if (isImageOnlyScan) {
          if (rasterizeScanPages && item.file) {
            try {
              const rasterized = await rasterizeScanPages(item.file, { thumbnailOnly: true });
              if (rasterized.thumbnails.length > 0) {
                scanThumbnails = rasterized.thumbnails;
              }
            } catch {
              // Thumbnail generation is best-effort; manual entry remains usable even without canvas.
            }
          }
          scanManualFiles += 1;
          onUpdate(item.id, {
            isImageOnlyScan: true,
            ...(scanThumbnails ? { scanThumbnails } : {}),
            ...(pages ? { extractedPages: pages } : {}),
            visionFallbackUsed: false,
            extractStatus: 'scan_manual',
            extractNote: blockedReason ?? 'ai_off_scan',
          });
        } else {
          onUpdate(item.id, {
            ...(pages ? { extractedPages: pages } : {}),
            extractStatus: 'ai_blocked',
            extractNote: blockedReason ?? 'off',
          });
        }
        continue;
      }

    if (isImageOnlyScan && rasterizeScanPages && item.file) {
      try {
        const rasterized = await rasterizeScanPages(item.file, { thumbnailOnly: false });
        if (rasterized.thumbnails.length > 0) {
          scanThumbnails = rasterized.thumbnails;
        }
        if (rasterized.visionPages.length > 0) {
          visionPages = rasterized.visionPages.slice(0, 3);
        }
      } catch {
        // Rasterization failure falls back gracefully to server response / manual entry.
      }
    }

    try {
      const res =
        visionPages && visionPages.length > 0
          ? await extractObligations(item.envelopeId, pages, visionPages)
          : await extractObligations(item.envelopeId, pages);
      if (res.ai === 'off' || res.ai === 'budget') {
        blockedReason = res.ai;
        effectiveAiAvailable = false;
        if (isImageOnlyScan) {
          scanManualFiles += 1;
          onUpdate(item.id, {
            isImageOnlyScan: true,
            ...(scanThumbnails ? { scanThumbnails } : {}),
            ...(pages ? { extractedPages: pages } : {}),
            visionFallbackUsed: false,
            extractStatus: 'scan_manual',
            extractNote: res.ai,
          });
        } else {
          onUpdate(item.id, {
            ...(pages ? { extractedPages: pages } : {}),
            extractStatus: 'ai_blocked',
            extractNote: res.ai,
          });
        }
        continue;
      }

      if (res.status === 'proposed' || res.status === 'confirmed') {
        const isAlreadyConfirmed = res.status === 'confirmed';
        const source = isAlreadyConfirmed ? res.obligation : (res.obligation?.proposal ?? res.obligation);
        const count = source?.obligations.length ?? 0;
        const expiryDate = source?.expiryDate ?? null;
        const hasAny =
          count > 0 ||
          expiryDate !== null ||
          Boolean(source?.counterpartyName?.trim()) ||
          Boolean(source?.counterpartyTaxCode?.trim()) ||
          Boolean(source?.effectiveDate) ||
          (source?.renewalNoticeDays !== null && source?.renewalNoticeDays !== undefined) ||
          source?.autoRenew === true ||
          Boolean(source?.contractValue) ||
          Boolean(source?.depositProposal);
        onUpdate(item.id, {
          isImageOnlyScan,
          ...(scanThumbnails ? { scanThumbnails } : {}),
          ...(pages ? { extractedPages: pages } : {}),
          ...(source ? { extractedProposal: source } : {}),
          ...(isAlreadyConfirmed ? { confirmedOnServer: true } : {}),
          visionFallbackUsed: Boolean(visionPages && visionPages.length > 0),
          extractStatus: hasAny ? 'extracted' : isImageOnlyScan ? 'scan_manual' : 'no_obligations',
          extractCount: count,
          extractedExpiryDate: expiryDate,
          extractNote: hasAny ? null : 'empty',
        });
        if (hasAny) {
          extractedFiles += 1;
          totalObligations += count;
        } else if (isImageOnlyScan) {
          scanManualFiles += 1;
        }
        continue;
      }

      if (res.ai === 'empty' || res.ai === 'no_text') {
        if (isImageOnlyScan) {
          scanManualFiles += 1;
          onUpdate(item.id, {
            isImageOnlyScan: true,
            ...(scanThumbnails ? { scanThumbnails } : {}),
            ...(pages ? { extractedPages: pages } : {}),
            visionFallbackUsed: Boolean(visionPages && visionPages.length > 0),
            extractStatus: 'scan_manual',
            extractCount: 0,
            extractedExpiryDate: null,
            extractNote: res.ai,
          });
        } else {
          onUpdate(item.id, {
            ...(pages ? { extractedPages: pages } : {}),
            extractStatus: 'no_obligations',
            extractCount: 0,
            extractedExpiryDate: null,
            extractNote: res.ai,
          });
        }
        continue;
      }

      failedFiles += 1;
      onUpdate(item.id, {
        isImageOnlyScan,
        ...(scanThumbnails ? { scanThumbnails } : {}),
        extractStatus: 'error',
        extractNote: res.ai || res.status || 'failed',
      });
    } catch (err) {
      failedFiles += 1;
      onUpdate(item.id, {
        isImageOnlyScan,
        ...(scanThumbnails ? { scanThumbnails } : {}),
        extractStatus: 'error',
        extractNote: formatError(err),
      });
    }
  }

  return { extractedFiles, totalObligations, failedFiles, scanManualFiles, blockedReason };
}

export interface ManualScanExistingObligation {
  status: string;
  counterpartyName: string | null;
  counterpartyTaxCode?: string | null | undefined;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  obligations: ReadonlyArray<{
    id: string;
    title: string;
    dueDate: string | null;
    status: 'pending' | 'completed';
    pageNumber: number | null;
    quoteExcerpt: string | null;
    proposedByAi: boolean;
  }>;
  proposal?: unknown | null;
}

export interface ManualScanSavedRecord {
  counterpartyName: string | null;
  counterpartyTaxCode: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
}

export async function saveManualScanObligation(params: {
  envelopeId: string;
  counterpartyName: string | null;
  expiryDate: string | null;
  getObligation: (envelopeId: string) => Promise<{ obligation: ManualScanExistingObligation | null }>;
  upsertObligation: (input: {
    envelopeId: string;
    counterpartyName?: string | null;
    effectiveDate?: string | null;
    expiryDate?: string | null;
    renewalNoticeDays?: number | null;
    autoRenew: boolean;
    contractValue?: string | null;
    currency: string;
    obligations: Array<{
      id?: string;
      title: string;
      dueDate?: string | null;
      status?: 'pending' | 'completed';
      pageNumber?: number | null;
      quoteExcerpt?: string | null;
      proposedByAi?: boolean;
    }>;
  }) => Promise<unknown>;
  onSaved?: ((saved: ManualScanSavedRecord) => void) | undefined;
}): Promise<{ outcome: 'saved' | 'has_pending_proposal' }> {
  const { envelopeId, counterpartyName, expiryDate, getObligation, upsertObligation, onSaved } = params;
  // Never swallow read errors: failing closed avoids wiping confirmed terms on transient failures.
  const fetched = await getObligation(envelopeId);
  const existing = fetched.obligation;

  // Never auto-confirm or overwrite a pending AI proposal; require explicit review on the envelope card.
  if (existing?.proposal) {
    return { outcome: 'has_pending_proposal' };
  }

  const confirmedBase = existing?.status === 'confirmed' ? existing : null;
  const savedPayload = {
    counterpartyName: counterpartyName ?? confirmedBase?.counterpartyName ?? null,
    effectiveDate: confirmedBase?.effectiveDate ?? null,
    expiryDate: expiryDate ?? confirmedBase?.expiryDate ?? null,
    renewalNoticeDays: confirmedBase?.renewalNoticeDays ?? null,
    autoRenew: confirmedBase?.autoRenew ?? false,
    contractValue: confirmedBase?.contractValue ?? null,
    currency: confirmedBase?.currency ?? 'VND',
  };
  const response = await upsertObligation({
    envelopeId,
    ...savedPayload,
    obligations: (confirmedBase?.obligations ?? []).map((o) => ({
      id: o.id,
      title: o.title,
      dueDate: o.dueDate,
      status: o.status,
      pageNumber: o.pageNumber,
      quoteExcerpt: o.quoteExcerpt,
      proposedByAi: o.proposedByAi,
    })),
  });
  const serverTaxCode =
    response && typeof response === 'object' && 'counterpartyTaxCode' in response
      ? ((response as { counterpartyTaxCode?: string | null }).counterpartyTaxCode ?? null)
      : (confirmedBase?.counterpartyTaxCode ?? null);
  onSaved?.({
    ...savedPayload,
    counterpartyTaxCode: serverTaxCode,
  });
  return { outcome: 'saved' };
}
