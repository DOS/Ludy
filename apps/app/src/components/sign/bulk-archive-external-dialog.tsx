// SPDX-License-Identifier: AGPL-3.0-only
// Bulk legacy paper-signed PDF, photo-to-PDF & Google Drive archive dialog with sequential upload/import, per-file retry, Vy folder suggestion, and Vy batch obligation/Vision extraction (Wave 5 Package P #7854, Wave 52C #12962, Wave 52D #12963).
import { useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { SIGN_OBLIGATION_BATCH_CONFIRM_MAX, type SignFolderSummary } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../ai-action-button.tsx';
import { FormDialog, useLive } from '../form-dialog.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, queryClient } from '../../lib/api.ts';
import type { GooglePickedDriveFile } from '../../lib/google-picker.ts';
import {
  downloadSignPdfBytes,
  importSignFromGoogleDrive,
  signApi,
  uploadSignPdf,
  type SignFolderSuggestResult,
} from '../../lib/sign-api.ts';
import { extractPdfPagesText, rasterizePdfScanPages } from '../../lib/sign-pdf.ts';
import { SignPhotoBundleError, bundlePhotosToA4PdfFile } from '../../lib/sign-photo-pdf.ts';
import { toast } from '../../lib/toast.ts';
import {
  BULK_ARCHIVE_MAX_FILES,
  applyBatchDefaultsToQueue,
  archiveSingleBulkItem,
  formatFileSizeKbMb,
  getTodayIsoDate,
  partitionBulkArchiveIncomingFiles,
  runBulkArchiveQueue,
  runBulkObligationExtraction,
  saveManualScanObligation,
  validateAndEnqueueBulkArchiveFiles,
  validateAndEnqueueDriveArchiveFiles,
  type BulkArchiveBatchDefaults,
  type BulkArchiveFileStatus,
  type BulkArchiveQueueItem,
  type BulkArchiveRejectedFile,
  type BulkExtractStatus,
  type ManualScanSavedRecord,
} from '../../lib/sign-bulk-archive.ts';
import {
  GoogleDriveMultiPickButton,
  isGoogleNotConnectedError,
} from './google-drive-import-button.tsx';
import { buildClientDeterministicFolderSuggestion } from './move-to-folder-dialog.tsx';
import { BulkArchiveReviewTable } from './bulk-archive-review-table.tsx';
import {
  buildBulkReviewRowFromArchiveItem,
  mergeReviewRowWithIncoming,
  prescanPdfPagesDeterministic,
  type BatchConfirmPayloadItem,
  type BulkReviewEditableField,
  type BulkReviewRow,
} from '../../features/sign/bulk-archive-review.ts';

type CopyLocale = 'vi' | 'en';

interface BulkArchiveCopy {
  dialogTitle: string;
  dialogDescription: string;
  dropzoneTitle: string;
  dropzoneHint: string;
  chooseFilesButton: string;
  defaultsHeading: string;
  defaultDateLabel: string;
  folderLabel: string;
  folderNoneOption: string;
  notesLabel: string;
  notesPlaceholder: string;
  applyDefaultsButton: string;
  applyDefaultsToast: string;
  queueHeading: (count: number, max: number) => string;
  titleLabel: string;
  signedDateLabel: string;
  removeButton: string;
  retryButton: string;
  openEnvelopeLink: string;
  submitLabel: (pendingCount: number) => string;
  submitDoneLabel: string;
  statusLabels: Record<BulkArchiveFileStatus, string>;
  extractLabels: Record<BulkExtractStatus, string>;
  rejectionNotPdf: (name: string) => string;
  rejectionTooLarge: (name: string) => string;
  rejectionBatchLimit: (name: string, max: number) => string;
  rejectionDuplicateDrive: (name: string) => string;
  progressStatus: (done: number, total: number, currentName: string | null) => string;
  deterministicFolderPrompt: (folderName: string) => string;
  deterministicFolderApplyButton: string;
  vyFolderButton: string;
  vyFolderSuggestingButton: string;
  vyFolderBadge: string;
  vyFolderFallbackBadge: string;
  vyFolderApplyButton: string;
  vyFolderApplyingButton: string;
  vyFolderScopeNote: (count: number, sourceTitle: string) => string;
  vyFolderAppliedToast: (folderName: string) => string;
  vyFolderBlockedToast: string;
  summaryTitle: (archived: number, total: number) => string;
  summaryHint: string;
  vyExtractButton: string;
  vyExtractingButton: string;
  vyApprovalNote: string;
  openRenewalRadarButton: string;
  extractedSummary: (count: number, expiryDate: string | null) => string;
  archiveSuccessToast: (archived: number) => string;
  archivePartialToast: (archived: number, failed: number) => string;
  retrySuccessToast: (title: string) => string;
  vyDoneToast: (extractedFiles: number, totalObligations: number) => string;
  vyBlockedToast: string;
  vyNoFindingsToast: string;
}

const COPY: Record<CopyLocale, BulkArchiveCopy> = {
  vi: {
    dialogTitle: 'Lưu hàng loạt hợp đồng giấy đã ký',
    dialogDescription: 'Tải tối đa 20 tệp PDF đã ký (mỗi tệp <= 10 MB) vào Kho hợp đồng, sau đó nhờ Vy trích xuất hạn gia hạn và nghĩa vụ.',
    dropzoneTitle: 'Kéo thả tệp PDF vào đây hoặc chọn từ máy',
    dropzoneHint: 'Hỗ trợ tối đa 20 tệp PDF mỗi đợt, dung lượng tối đa 10 MB mỗi tệp.',
    chooseFilesButton: 'Chọn tệp PDF',
    defaultsHeading: 'Mặc định cho cả đợt',
    defaultDateLabel: 'Ngày ký mặc định',
    folderLabel: 'Thư mục lưu (tùy chọn)',
    folderNoneOption: 'Không chọn thư mục',
    notesLabel: 'Đối tác / ghi chú nội bộ (tùy chọn)',
    notesPlaceholder: 'Ví dụ: Tủ hồ sơ Q1 2026 hoặc tên đối tác...',
    applyDefaultsButton: 'Áp dụng cho tất cả',
    applyDefaultsToast: 'Đã áp dụng ngày ký mặc định cho các tệp chờ lưu.',
    queueHeading: (count, max) => `Danh sách tệp (${count}/${max})`,
    titleLabel: 'Tên hợp đồng',
    signedDateLabel: 'Ngày ký',
    removeButton: 'Xóa',
    retryButton: 'Thử lại',
    openEnvelopeLink: 'Mở hồ sơ',
    submitLabel: (pendingCount) => (pendingCount > 0 ? `Lưu ${pendingCount} hợp đồng` : 'Lưu vào Kho hợp đồng'),
    submitDoneLabel: 'Đã lưu xong',
    statusLabels: {
      queued: 'Chờ lưu',
      importing_drive: 'Đang nhập từ Drive',
      uploading: 'Đang tải',
      archived: 'Đã lưu',
      error: 'Lỗi',
    },
    extractLabels: {
      idle: '',
      inspecting: 'Đang kiểm tra PDF...',
      extracting: 'Vy đang trích xuất...',
      extracted: 'Vy đã đề xuất',
      no_obligations: 'Chưa thấy nghĩa vụ',
      scan_manual: 'Tệp scan ảnh - nhập nhanh bên dưới',
      ai_blocked: 'AI đang tắt / hết hạn mức',
      error: 'Trích xuất lỗi',
    },
    rejectionNotPdf: (name) => `${name}: chỉ hỗ trợ tệp PDF (.pdf) hoặc ảnh chụp (.jpg, .png, .webp).`,
    rejectionTooLarge: (name) => `${name}: vượt quá giới hạn 10 MB mỗi tệp.`,
    rejectionBatchLimit: (name, max) => `${name}: vượt quá giới hạn ${max} tệp mỗi đợt.`,
    rejectionDuplicateDrive: (name) => `${name}: tệp Google Drive này đã có trong danh sách.`,
    progressStatus: (done, total, currentName) =>
      currentName
        ? `Đang xử lý ${done}/${total} tệp (${currentName})...`
        : `Đang xử lý ${done}/${total} tệp...`,
    deterministicFolderPrompt: (folderName) => `Gợi ý thư mục phù hợp: "${folderName}"`,
    deterministicFolderApplyButton: 'Chọn thư mục này',
    vyFolderButton: 'Nhờ Vy gợi ý thư mục',
    vyFolderSuggestingButton: 'Vy đang gợi ý...',
    vyFolderBadge: 'Vy đề xuất',
    vyFolderFallbackBadge: 'Gợi ý nhanh',
    vyFolderApplyButton: 'Áp dụng thư mục',
    vyFolderApplyingButton: 'Đang chuyển...',
    vyFolderScopeNote: (count, sourceTitle) =>
      `Áp dụng cho toàn bộ ${count} hợp đồng đã lưu (dựa trên "${sourceTitle}").`,
    vyFolderAppliedToast: (folderName) => `Đã chuyển các hợp đồng đã lưu vào thư mục "${folderName}".`,
    vyFolderBlockedToast: 'AI đang tắt hoặc hết hạn mức. Bạn vẫn có thể chọn thư mục trực tiếp ở trên.',
    summaryTitle: (archived, total) => `Đã lưu ${archived}/${total} hợp đồng vào Kho hợp đồng`,
    summaryHint: 'Hợp đồng đã sẵn sàng để tìm kiếm và theo dõi gia hạn.',
    vyExtractButton: 'Nhờ Vy trích xuất ngày hết hạn & nghĩa vụ',
    vyExtractingButton: 'Vy đang trích xuất...',
    vyApprovalNote: 'Vy chỉ đề xuất; bạn mở từng hồ sơ hoặc Radar gia hạn để duyệt và lưu chính thức.',
    openRenewalRadarButton: 'Mở Radar gia hạn',
    extractedSummary: (count, expiryDate) => {
      const parts: string[] = [];
      if (count > 0) parts.push(`${count} nghĩa vụ`);
      if (expiryDate) parts.push(`Hết hạn ${expiryDate}`);
      return parts.join(' · ');
    },
    archiveSuccessToast: (archived) => `Đã lưu ${archived} hợp đồng vào Kho hợp đồng.`,
    archivePartialToast: (archived, failed) => `Đã lưu ${archived} hợp đồng, ${failed} tệp bị lỗi. Bạn có thể bấm Thử lại từng tệp.`,
    retrySuccessToast: (title) => `Đã lưu lại hợp đồng "${title}".`,
    vyDoneToast: (extractedFiles, totalObligations) =>
      `Vy đã đề xuất nghĩa vụ cho ${extractedFiles} hợp đồng (${totalObligations} mục). Hãy kiểm tra và duyệt.`,
    vyBlockedToast: 'AI đang tắt hoặc đã hết hạn mức tháng. Hợp đồng vẫn đã được lưu đầy đủ.',
    vyNoFindingsToast: 'Vy chưa tìm thấy ngày hết hạn hay nghĩa vụ rõ ràng trong đợt này.',
  },
  en: {
    dialogTitle: 'Bulk archive paper-signed contracts',
    dialogDescription: 'Upload up to 20 signed PDFs (<= 10 MB each) into Contract Vault, then let Vy extract expiry dates and obligations.',
    dropzoneTitle: 'Drop signed PDFs here or pick from your device',
    dropzoneHint: 'Up to 20 PDF files per batch, maximum 10 MB per file.',
    chooseFilesButton: 'Choose PDF files',
    defaultsHeading: 'Shared batch defaults',
    defaultDateLabel: 'Default signed date',
    folderLabel: 'Folder (optional)',
    folderNoneOption: 'No folder',
    notesLabel: 'Counterparty / internal note (optional)',
    notesPlaceholder: 'e.g. Filing cabinet Q1 2026 or counterparty name...',
    applyDefaultsButton: 'Apply to all',
    applyDefaultsToast: 'Applied default signed date to queued files.',
    queueHeading: (count, max) => `Queued files (${count}/${max})`,
    titleLabel: 'Contract title',
    signedDateLabel: 'Signed date',
    removeButton: 'Remove',
    retryButton: 'Retry',
    openEnvelopeLink: 'Open contract',
    submitLabel: (pendingCount) => (pendingCount > 0 ? `Archive ${pendingCount} contracts` : 'Archive to Contract Vault'),
    submitDoneLabel: 'All archived',
    statusLabels: {
      queued: 'Queued',
      importing_drive: 'Importing from Drive',
      uploading: 'Uploading',
      archived: 'Archived',
      error: 'Error',
    },
    extractLabels: {
      idle: '',
      inspecting: 'Checking PDF...',
      extracting: 'Vy extracting...',
      extracted: 'Vy proposed',
      no_obligations: 'No obligations found',
      scan_manual: 'Image scan - quick entry below',
      ai_blocked: 'AI off / budget spent',
      error: 'Extraction failed',
    },
    rejectionNotPdf: (name) => `${name}: only PDF (.pdf) or photo (.jpg, .png, .webp) files are supported.`,
    rejectionTooLarge: (name) => `${name}: exceeds the 10 MB per-file limit.`,
    rejectionBatchLimit: (name, max) => `${name}: exceeds the ${max}-file batch limit.`,
    rejectionDuplicateDrive: (name) => `${name}: this Google Drive file is already in the queue.`,
    progressStatus: (done, total, currentName) =>
      currentName
        ? `Processing ${done}/${total} files (${currentName})...`
        : `Processing ${done}/${total} files...`,
    deterministicFolderPrompt: (folderName) => `Suggested folder match: "${folderName}"`,
    deterministicFolderApplyButton: 'Select folder',
    vyFolderButton: 'Suggest folder with Vy',
    vyFolderSuggestingButton: 'Vy suggesting...',
    vyFolderBadge: 'Vy suggestion',
    vyFolderFallbackBadge: 'Quick match',
    vyFolderApplyButton: 'Apply folder',
    vyFolderApplyingButton: 'Moving...',
    vyFolderScopeNote: (count, sourceTitle) =>
      `Applies to all ${count} archived contracts (based on "${sourceTitle}").`,
    vyFolderAppliedToast: (folderName) => `Moved archived contracts into "${folderName}".`,
    vyFolderBlockedToast: 'AI is off or budget is spent. You can still pick a folder directly above.',
    summaryTitle: (archived, total) => `Archived ${archived}/${total} contracts into Contract Vault`,
    summaryHint: 'Your contracts are searchable and ready for renewal tracking.',
    vyExtractButton: 'Extract expiry & obligations with Vy',
    vyExtractingButton: 'Vy is extracting...',
    vyApprovalNote: 'Vy proposes only; open each contract or Renewal Radar to review and approve.',
    openRenewalRadarButton: 'Open Renewal Radar',
    extractedSummary: (count, expiryDate) => {
      const parts: string[] = [];
      if (count > 0) parts.push(`${count} obligations`);
      if (expiryDate) parts.push(`Expires ${expiryDate}`);
      return parts.join(' · ');
    },
    archiveSuccessToast: (archived) => `Archived ${archived} contracts into Contract Vault.`,
    archivePartialToast: (archived, failed) => `Archived ${archived} contracts, ${failed} failed. Use Retry on failed rows.`,
    retrySuccessToast: (title) => `Archived "${title}".`,
    vyDoneToast: (extractedFiles, totalObligations) =>
      `Vy proposed obligations for ${extractedFiles} contracts (${totalObligations} items). Review and approve.`,
    vyBlockedToast: 'AI is off or monthly budget is spent. Your archived contracts are saved.',
    vyNoFindingsToast: 'Vy did not detect clear expiry dates or obligations in this batch.',
  },
};

function statusBadgeVariant(status: BulkArchiveFileStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  switch (status) {
    case 'archived':
      return 'default';
    case 'importing_drive':
    case 'uploading':
      return 'secondary';
    case 'error':
      return 'destructive';
    default:
      return 'outline';
  }
}

function formatRejectionMessage(
  item: BulkArchiveRejectedFile,
  copy: BulkArchiveCopy,
  invalidPhotoMessage: (name: string) => string,
): string {
  switch (item.reason) {
    case 'not_pdf':
      return copy.rejectionNotPdf(item.fileName);
    case 'too_large':
      return copy.rejectionTooLarge(item.fileName);
    case 'batch_limit':
      return copy.rejectionBatchLimit(item.fileName, BULK_ARCHIVE_MAX_FILES);
    case 'duplicate_drive':
      return copy.rejectionDuplicateDrive(item.fileName);
    case 'invalid_photo':
      return invalidPhotoMessage(item.fileName);
  }
}

export interface BulkArchiveExternalDialogProps {
  orgSlug?: string | undefined;
  folders?: readonly SignFolderSummary[] | undefined;
  initialItems?: readonly BulkArchiveQueueItem[] | undefined;
  onClose: () => void;
  onOpenRenewalRadar?: (() => void) | undefined;
  onOpenEnvelope?: ((envelopeId: string) => void) | undefined;
}

export function BulkArchiveExternalDialog({
  orgSlug,
  folders = [],
  initialItems = [],
  onClose,
  onOpenRenewalRadar,
  onOpenEnvelope,
}: BulkArchiveExternalDialogProps) {
  const locale = useLocale();
  const tSign = useTranslations('sign');
  const tScan = useTranslations('sign.bulkArchiveScan');
  const tReview = useTranslations('sign.bulkArchiveReview');
  const lang: CopyLocale = locale.startsWith('en') ? 'en' : 'vi';
  const copy = COPY[lang];
  const live = useLive();
  const aiAvailability = useAiAvailability('sign');
  const aiIsBlocked = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';
  const aiIsReady = !aiIsBlocked;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<BulkArchiveQueueItem[]>(() => [...initialItems]);
  const [defaults, setDefaults] = useState<BulkArchiveBatchDefaults>(() => ({
    signedDate: getTodayIsoDate(),
    folderId: '',
    notes: '',
  }));
  const [rejectedFiles, setRejectedFiles] = useState<BulkArchiveRejectedFile[]>([]);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isPickingDrive, setIsPickingDrive] = useState(false);
  const [isBundlingPhotos, setIsBundlingPhotos] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [savingManualId, setSavingManualId] = useState<string | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);
  const [hasRunExtraction, setHasRunExtraction] = useState(false);
  const [isSuggestingFolder, setIsSuggestingFolder] = useState(false);
  const [isApplyingFolder, setIsApplyingFolder] = useState(false);
  const [vyFolderSuggestion, setVyFolderSuggestion] = useState<
    (SignFolderSuggestResult & { sourceTitle: string }) | null
  >(null);
  const [reviewRows, setReviewRows] = useState<BulkReviewRow[]>([]);
  const [isPreparingReview, setIsPreparingReview] = useState(false);
  const [isConfirmingBatch, setIsConfirmingBatch] = useState(false);
  const [batchConfirmError, setBatchConfirmError] = useState<string | null>(null);

  const itemsRef = useRef<BulkArchiveQueueItem[]>(items);
  itemsRef.current = items;
  const defaultsRef = useRef<BulkArchiveBatchDefaults>(defaults);
  defaultsRef.current = defaults;

  const pendingCount = items.filter((item) => item.status === 'queued' || item.status === 'error').length;
  const archivedItems = items.filter((item) => item.status === 'archived' && item.envelopeId);
  const archivedCount = archivedItems.length;
  const processedCount = items.filter((item) => item.status === 'archived' || item.status === 'error').length;
  const activeItem = items.find((item) => item.status === 'importing_drive' || item.status === 'uploading') ?? null;
  const isBusy =
    isPickingDrive ||
    isBundlingPhotos ||
    isArchiving ||
    retryingId !== null ||
    savingManualId !== null ||
    isExtracting ||
    isPreparingReview ||
    isConfirmingBatch ||
    isSuggestingFolder ||
    isApplyingFolder;

  const deterministicFolderSuggestion = useMemo(() => {
    if (items.length === 0 || folders.length === 0 || defaults.folderId) return null;
    const first = items[0];
    if (!first) return null;
    const suggestion = buildClientDeterministicFolderSuggestion(
      { title: first.title || first.fileName, sourceKind: 'external_archived' },
      folders,
      lang,
    );
    return suggestion.folderId ? suggestion : null;
  }, [items, folders, defaults.folderId, lang]);

  const formatBulkError = (err: unknown): string =>
    isGoogleNotConnectedError(err) ? tSign('driveImportNotConnected') : errorMessage(err);

  const patchItem = (id: string, patch: Partial<BulkArchiveQueueItem>) => {
    const next = itemsRef.current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
    itemsRef.current = next;
    setItems(next);
  };

  const enqueueFiles = async (fileList: FileList | readonly File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    const { pdfAndOtherFiles, photoFiles } = partitionBulkArchiveIncomingFiles(incoming);
    const { nextItems, rejected } = validateAndEnqueueBulkArchiveFiles(
      itemsRef.current,
      pdfAndOtherFiles,
      defaultsRef.current.signedDate,
    );

    if (photoFiles.length === 0) {
      itemsRef.current = nextItems;
      setItems(nextItems);
      setRejectedFiles(rejected);
      setDriveError(null);
      return;
    }

    setIsBundlingPhotos(true);
    setDriveError(null);
    try {
      const bundled = await bundlePhotosToA4PdfFile(photoFiles);
      if (!live.current) return;
      const withBundled = validateAndEnqueueBulkArchiveFiles(
        nextItems,
        [bundled.file],
        defaultsRef.current.signedDate,
      );
      const taggedItems = withBundled.nextItems.map((entry, idx) =>
        idx === withBundled.nextItems.length - 1 && entry.file === bundled.file
          ? { ...entry, bundledPhotoCount: bundled.sourcePhotoCount, isImageOnlyScan: true }
          : entry,
      );
      itemsRef.current = taggedItems;
      setItems(taggedItems);
      setRejectedFiles([...rejected, ...withBundled.rejected]);
      if (withBundled.rejected.length === 0) {
        toast(tScan('photoBundledToast', { count: String(bundled.sourcePhotoCount) }), 'success');
      }
    } catch (err) {
      if (!live.current) return;
      itemsRef.current = nextItems;
      setItems(nextItems);
      if (err instanceof SignPhotoBundleError) {
        const reason: BulkArchiveRejectedFile['reason'] =
          err.code === 'FILE_TOO_LARGE' || err.code === 'PDF_TOO_LARGE'
            ? 'too_large'
            : err.code === 'TOO_MANY_PHOTOS'
              ? 'batch_limit'
              : 'invalid_photo';
        setRejectedFiles([
          ...rejected,
          { fileName: err.fileName ?? photoFiles[0]?.name ?? 'photo', reason },
        ]);
      } else {
        setRejectedFiles([
          ...rejected,
          { fileName: photoFiles[0]?.name ?? 'photo', reason: 'invalid_photo' },
        ]);
      }
    } finally {
      if (live.current) setIsBundlingPhotos(false);
    }
  };

  const handleDrivePicked = (pickedFiles: GooglePickedDriveFile[]) => {
    if (pickedFiles.length === 0) return;
    const { nextItems, rejected } = validateAndEnqueueDriveArchiveFiles(
      itemsRef.current,
      pickedFiles,
      defaultsRef.current.signedDate,
    );
    itemsRef.current = nextItems;
    setItems(nextItems);
    setRejectedFiles(rejected);
    setDriveError(null);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    void enqueueFiles(event.target.files);
    event.target.value = '';
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isBusy) setIsDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    if (isBusy) return;
    void enqueueFiles(event.dataTransfer.files);
  };

  const handleApplyDefaults = () => {
    setItems((prev) => applyBatchDefaultsToQueue(prev, defaults.signedDate));
    toast(copy.applyDefaultsToast, 'success');
  };

  const invalidateVaultQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'folders'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'renewals'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'pending-proposals'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'obligation'] }),
    ]);
  };

  const buildReviewRowsForArchivedItems = async (sourceItems: readonly BulkArchiveQueueItem[]) => {
    const archived = sourceItems.filter((entry) => entry.status === 'archived' && entry.envelopeId);
    if (archived.length === 0) return;

    setIsPreparingReview(true);
    setBatchConfirmError(null);
    try {
      const nextRows: BulkReviewRow[] = [];
      for (let i = 0; i < archived.length; i += 1) {
        if (!live.current) return;
        const entry = archived[i];
        if (!entry) continue;
        let prescan = null;
        const hasAiProposal = Boolean(entry.extractedProposal && entry.extractStatus === 'extracted');
        if (!hasAiProposal) {
          let pages = entry.extractedPages;
          if (!pages && entry.file) {
            try {
              const bytes = new Uint8Array(await entry.file.arrayBuffer());
              pages = await extractPdfPagesText(bytes);
            } catch {
              // Deterministic pre-scan is best-effort; filename and batch signedDate still pre-fill the row.
            }
          } else if (!pages && entry.importedFileId) {
            try {
              const bytes = await downloadSignPdfBytes(entry.importedFileId);
              pages = await extractPdfPagesText(bytes);
            } catch {
              // Best-effort Drive PDF text pre-scan.
            }
          }
          prescan = prescanPdfPagesDeterministic(pages);
        }
        const row = buildBulkReviewRowFromArchiveItem({
          item: entry,
          defaultSignedDate: defaultsRef.current.signedDate,
          prescan,
          index: i,
        });
        if (row) nextRows.push(row);
      }
      if (!live.current) return;
      setReviewRows((prev) => {
        const prevById = new Map(prev.map((r) => [r.envelopeId, r]));
        return nextRows.map((row) => {
          const existing = prevById.get(row.envelopeId);
          return existing ? mergeReviewRowWithIncoming(existing, row) : row;
        });
      });
    } finally {
      if (live.current) setIsPreparingReview(false);
    }
  };

  const EDITABLE_REVIEW_KEYS: ReadonlySet<string> = new Set<BulkReviewEditableField>([
    'counterpartyName',
    'counterpartyTaxCode',
    'contractValue',
    'currency',
    'effectiveDate',
    'expiryDate',
    'renewalNoticeDays',
    'autoRenew',
    'obligations',
  ]);

  const handleChangeReviewRow = (envelopeId: string, patch: Partial<BulkReviewRow>) => {
    setBatchConfirmError(null);
    const touchedKeys = (Object.keys(patch) as string[]).filter((k) =>
      EDITABLE_REVIEW_KEYS.has(k),
    ) as BulkReviewEditableField[];
    setReviewRows((prev) =>
      prev.map((r) => {
        if (r.envelopeId !== envelopeId) return r;
        const nextEdited =
          touchedKeys.length > 0
            ? Array.from(new Set([...(r.editedFields ?? []), ...touchedKeys]))
            : r.editedFields;
        return { ...r, ...patch, ...(nextEdited ? { editedFields: nextEdited } : {}) };
      }),
    );
  };

  const handleToggleAllReviewRows = (selected: boolean) => {
    setBatchConfirmError(null);
    let count = 0;
    setReviewRows((prev) =>
      prev.map((r) => {
        if (r.confirmed) return r;
        if (!selected) return { ...r, selected: false };
        if (count >= SIGN_OBLIGATION_BATCH_CONFIRM_MAX) return { ...r, selected: false };
        count += 1;
        return { ...r, selected: true };
      }),
    );
  };

  const handleBatchConfirmReviewRows = async (payload: BatchConfirmPayloadItem[]) => {
    if (isBusy || payload.length === 0) return;
    setIsConfirmingBatch(true);
    setBatchConfirmError(null);
    try {
      const res = await signApi.batchConfirmObligations({ items: payload });
      if (!live.current) return;
      const confirmedIds = new Set(payload.map((p) => p.envelopeId));
      setReviewRows((prev) =>
        prev.map((r) =>
          confirmedIds.has(r.envelopeId) ? { ...r, confirmed: true, selected: false, editedFields: [] } : r,
        ),
      );
      setItems((prev) => {
        const next = prev.map((entry) =>
          entry.envelopeId && confirmedIds.has(entry.envelopeId)
            ? { ...entry, manualSaved: true, confirmedOnServer: true }
            : entry,
        );
        itemsRef.current = next;
        return next;
      });
      await invalidateVaultQueries();
      toast(tReview('confirmSuccessToast', { count: String(res.confirmedCount) }), 'success');
    } catch (err) {
      if (!live.current) return;
      const msg = errorMessage(err);
      setBatchConfirmError(msg);
      toast(msg, 'error');
    } finally {
      if (live.current) setIsConfirmingBatch(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy || pendingCount === 0) return;

    setIsArchiving(true);
    setRejectedFiles([]);
    setDriveError(null);
    const snapshot = [...items];

    try {
      const result = await runBulkArchiveQueue({
        items: snapshot,
        defaults,
        uploadPdf: (file) => uploadSignPdf(file, orgSlug),
        importFromDrive: (driveFileId) => importSignFromGoogleDrive(driveFileId),
        archiveExternal: (payload) => signApi.archiveExternalEnvelope(payload),
        formatError: formatBulkError,
        onUpdate: (id, patch) => {
          if (live.current) patchItem(id, patch);
        },
        isCancelled: () => !live.current,
      });

      if (!live.current) return;
      if (result.archivedCount > 0) {
        await invalidateVaultQueries();
        if (aiIsBlocked) {
          await buildReviewRowsForArchivedItems(itemsRef.current);
        }
        if (result.failedCount > 0) {
          toast(copy.archivePartialToast(result.archivedCount, result.failedCount), 'error');
        } else {
          toast(copy.archiveSuccessToast(result.archivedCount), 'success');
        }
      }
    } finally {
      if (live.current) setIsArchiving(false);
    }
  };

  const handleRetryItem = async (item: BulkArchiveQueueItem) => {
    if (isBusy || item.status !== 'error') return;
    setRetryingId(item.id);
    setDriveError(null);
    try {
      const outcome = await archiveSingleBulkItem({
        item,
        defaults,
        uploadPdf: (file) => uploadSignPdf(file, orgSlug),
        importFromDrive: (driveFileId) => importSignFromGoogleDrive(driveFileId),
        archiveExternal: (payload) => signApi.archiveExternalEnvelope(payload),
        formatError: formatBulkError,
        onUpdate: (id, patch) => {
          if (live.current) patchItem(id, patch);
        },
      });
      if (!live.current) return;
      if (outcome.ok) {
        await invalidateVaultQueries();
        toast(copy.retrySuccessToast(item.title.trim() || item.fileName), 'success');
      }
    } finally {
      if (live.current) setRetryingId(null);
    }
  };

  const handleVyFolderSuggest = async () => {
    const firstArchived = archivedItems[0];
    if (isBusy || !firstArchived?.envelopeId) return;
    const sourceTitle = firstArchived.title.trim() || firstArchived.fileName;
    setIsSuggestingFolder(true);
    try {
      const result = await signApi.suggestFolder({
        envelopeId: firstArchived.envelopeId,
        language: lang,
      });
      if (!live.current) return;
      setVyFolderSuggestion({ ...result, sourceTitle });
      if (result.ai === 'off' || result.ai === 'budget') {
        toast(copy.vyFolderBlockedToast, 'error');
      }
    } catch (err) {
      if (live.current) toast(errorMessage(err), 'error');
    } finally {
      if (live.current) setIsSuggestingFolder(false);
    }
  };

  const handleApplyVyFolderSuggestion = async () => {
    if (isBusy || !vyFolderSuggestion) return;
    setIsApplyingFolder(true);
    let anyChanged = false;
    try {
      let targetFolderId = vyFolderSuggestion.folderId;
      let targetFolderName = vyFolderSuggestion.suggestedName.trim();
      if (!targetFolderId) {
        if (!targetFolderName) return;
        const created = await signApi.createFolder({ name: targetFolderName });
        anyChanged = true;
        targetFolderId = created.id;
        targetFolderName = created.name;
        if (live.current) {
          setVyFolderSuggestion((prev) =>
            prev ? { ...prev, folderId: created.id, suggestedName: created.name } : prev,
          );
          setDefaults((prev) => ({ ...prev, folderId: created.id }));
        }
      } else {
        const matched = folders.find((f) => f.id === targetFolderId);
        if (matched) targetFolderName = matched.name;
        if (live.current) {
          setDefaults((prev) => ({ ...prev, folderId: targetFolderId ?? '' }));
        }
      }
      for (const item of archivedItems) {
        if (!live.current || !item.envelopeId) break;
        await signApi.setEnvelopeFolder({ envelopeId: item.envelopeId, folderId: targetFolderId });
        anyChanged = true;
      }
      if (!live.current) return;
      setVyFolderSuggestion(null);
      toast(copy.vyFolderAppliedToast(targetFolderName), 'success');
    } catch (err) {
      if (live.current) toast(errorMessage(err), 'error');
    } finally {
      if (anyChanged) {
        await invalidateVaultQueries();
      }
      if (live.current) setIsApplyingFolder(false);
    }
  };

  const handleVyBatchExtract = async (forceManualPreview = false) => {
    if (isBusy || archivedCount === 0) return;
    setIsExtracting(true);
    const snapshot = [...items];
    try {
      const result = await runBulkObligationExtraction({
        items: snapshot,
        aiAvailable: forceManualPreview ? false : aiIsReady,
        getEnvelope: async (envelopeId) => {
          const detail = await signApi.getEnvelope(envelopeId);
          return { inspectStatus: detail.envelope.inspectStatus };
        },
        extractPdfText: async (file) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          return extractPdfPagesText(bytes);
        },
        extractDrivePdfText: async (importedFileId) => {
          const bytes = await downloadSignPdfBytes(importedFileId);
          return extractPdfPagesText(bytes);
        },
        rasterizeScanPages: async (file, opts) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const rasterized = await rasterizePdfScanPages(bytes, opts);
          return {
            pageCount: rasterized.pageCount,
            visionPages: rasterized.visionPages.map((p) => ({
              page: p.page,
              mediaType: p.mediaType,
              dataBase64: p.dataBase64,
              widthPx: p.widthPx,
              heightPx: p.heightPx,
            })),
            thumbnails: rasterized.thumbnails,
          };
        },
        extractObligations: (envelopeId, pages, visionPages) =>
          signApi.extractObligations(envelopeId, pages, visionPages),
        formatError: errorMessage,
        onUpdate: (id, patch) => {
          if (live.current) patchItem(id, patch);
        },
        isCancelled: () => !live.current,
      });

      if (!live.current) return;
      setHasRunExtraction(true);
      await invalidateVaultQueries();
      await buildReviewRowsForArchivedItems(itemsRef.current);

      if (result.blockedReason) {
        toast(copy.vyBlockedToast, 'error');
      } else if (result.extractedFiles > 0) {
        toast(copy.vyDoneToast(result.extractedFiles, result.totalObligations), 'success');
      } else if (forceManualPreview || !aiIsReady) {
        if (result.scanManualFiles === 0) {
          toast(copy.vyBlockedToast, 'error');
        }
      } else if (result.scanManualFiles === 0) {
        toast(copy.vyNoFindingsToast, 'success');
      }
    } finally {
      if (live.current) setIsExtracting(false);
    }
  };

  const handleSaveManualScanEntry = async (item: BulkArchiveQueueItem) => {
    if (isBusy || !item.envelopeId) return;
    const counterparty = (item.manualCounterparty ?? '').trim() || null;
    const expiryDate = (item.manualExpiryDate ?? '').trim() || null;
    if (!counterparty && !expiryDate) return;
    setSavingManualId(item.id);
    let savedRecord: ManualScanSavedRecord | null = null;
    try {
      const saveResult = await saveManualScanObligation({
        envelopeId: item.envelopeId,
        counterpartyName: counterparty,
        expiryDate,
        getObligation: (id) => signApi.getObligation(id),
        upsertObligation: (payload) => signApi.upsertObligation(payload),
        onSaved: (saved) => {
          savedRecord = saved;
        },
      });
      if (!live.current) return;
      if (saveResult.outcome === 'has_pending_proposal') {
        patchItem(item.id, { extractStatus: 'extracted' });
        toast(tScan('manualPendingProposalToast'), 'error');
        return;
      }
      const synced = savedRecord as ManualScanSavedRecord | null;
      patchItem(item.id, {
        manualSaved: true,
        confirmedOnServer: true,
        extractedExpiryDate: synced?.expiryDate ?? expiryDate ?? item.extractedExpiryDate,
      });
      setReviewRows((prev) =>
        prev.map((r) =>
          r.envelopeId === item.envelopeId
            ? {
                ...r,
                counterpartyName: synced?.counterpartyName ?? counterparty ?? '',
                counterpartyTaxCode: synced?.counterpartyTaxCode ?? '',
                effectiveDate: synced?.effectiveDate ?? '',
                expiryDate: synced?.expiryDate ?? expiryDate ?? '',
                renewalNoticeDays:
                  synced && synced.renewalNoticeDays !== null ? String(synced.renewalNoticeDays) : '',
                autoRenew: synced?.autoRenew ?? false,
                contractValue: synced?.contractValue ?? '',
                currency: synced?.currency ?? 'VND',
                confirmed: true,
                selected: false,
                editedFields: [],
              }
            : r,
        ),
      );
      await invalidateVaultQueries();
      toast(tScan('manualSavedToast'), 'success');
    } catch (err) {
      if (live.current) {
        toast(errorMessage(err), 'error');
      }
    } finally {
      if (live.current) setSavingManualId(null);
    }
  };

  return (
    <FormDialog
      title={copy.dialogTitle}
      description={copy.dialogDescription}
      testId="sign-bulk-archive-dialog"
      submitTestId="sign-bulk-archive-submit-btn"
      wide={reviewRows.length > 0}
      busy={isArchiving}
      dirty={pendingCount > 0 || reviewRows.some((r) => (r.editedFields?.length ?? 0) > 0 && !r.confirmed)}
      submitDisabled={isBusy || pendingCount === 0}
      submitLabel={pendingCount > 0 ? copy.submitLabel(pendingCount) : archivedCount > 0 ? copy.submitDoneLabel : copy.submitLabel(0)}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <div className="min-w-0 space-y-3">
        <div
          role="region"
          aria-label={tScan('dropzoneTitle')}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          data-testid="sign-bulk-archive-dropzone"
          className={cn(
            'flex min-w-0 flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-4 text-center transition-colors',
            isDragOver ? 'border-primary bg-primary/5' : 'border-border bg-muted/30',
          )}
        >
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{tScan('dropzoneTitle')}</p>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {isBundlingPhotos ? tScan('bundlingPhotos') : tScan('dropzoneHint')}
          </p>
          <input
            ref={fileInputRef}
            id="sign-bulk-archive-file-input"
            type="file"
            multiple
            accept="application/pdf,.pdf,image/jpeg,.jpg,.jpeg,image/png,.png,image/webp,.webp"
            className="sr-only"
            disabled={isBusy || items.length >= BULK_ARCHIVE_MAX_FILES}
            onChange={handleFileInputChange}
            data-testid="sign-bulk-archive-file-input"
          />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
              disabled={isBusy || items.length >= BULK_ARCHIVE_MAX_FILES}
              onClick={() => fileInputRef.current?.click()}
              data-testid="sign-bulk-archive-choose-files-btn"
            >
              {tScan('chooseFilesButton')}
            </Button>
            <GoogleDriveMultiPickButton
              disabled={isBusy || items.length >= BULK_ARCHIVE_MAX_FILES}
              onPicked={handleDrivePicked}
              onError={(message) => setDriveError(message)}
              onBusyChange={setIsPickingDrive}
            />
          </div>
        </div>

        {driveError ? (
          <Alert variant="destructive" data-testid="sign-bulk-archive-drive-alert">
            <AlertDescription className="text-xs [overflow-wrap:anywhere]">{driveError}</AlertDescription>
          </Alert>
        ) : null}

        {rejectedFiles.length > 0 ? (
          <Alert variant="destructive" data-testid="sign-bulk-archive-validation-alert">
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4 text-xs [overflow-wrap:anywhere]">
                {rejectedFiles.map((rej, idx) => (
                  <li key={`${rej.fileName}-${idx}`}>
                    {formatRejectionMessage(rej, copy, (name) => tScan('photoInvalidError', { name }))}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}

        {isArchiving && items.length > 0 ? (
          <div
            role="status"
            data-testid="sign-bulk-archive-progress"
            className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {copy.progressStatus(processedCount, items.length, activeItem?.fileName ?? null)}
          </div>
        ) : null}

        <div className="space-y-2 rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{copy.defaultsHeading}</span>
            {pendingCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-8"
                disabled={isBusy}
                onClick={handleApplyDefaults}
                data-testid="sign-bulk-archive-apply-defaults-btn"
              >
                {copy.applyDefaultsButton}
              </Button>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="sign-bulk-archive-default-date" className="text-xs">
                {copy.defaultDateLabel}
              </Label>
              <Input
                id="sign-bulk-archive-default-date"
                type="date"
                value={defaults.signedDate}
                onChange={(e) => setDefaults((prev) => ({ ...prev, signedDate: e.target.value }))}
                className="min-h-11 sm:min-h-9"
                data-testid="sign-bulk-archive-default-date"
              />
            </div>

            {folders.length > 0 ? (
              <div className="min-w-0 space-y-1">
                <Label htmlFor="sign-bulk-archive-folder" className="text-xs">
                  {copy.folderLabel}
                </Label>
                <NativeSelect
                  id="sign-bulk-archive-folder"
                  value={defaults.folderId}
                  onChange={(e) => setDefaults((prev) => ({ ...prev, folderId: e.target.value }))}
                  className="min-h-11 w-full sm:min-h-9"
                  data-testid="sign-bulk-archive-folder-select"
                >
                  <NativeSelectOption value="">{copy.folderNoneOption}</NativeSelectOption>
                  {folders.map((folder) => (
                    <NativeSelectOption key={folder.id} value={folder.id}>
                      {folder.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {deterministicFolderSuggestion?.folderId ? (
                  <div
                    data-testid="sign-bulk-archive-deterministic-folder-chip"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
                      {copy.deterministicFolderPrompt(deterministicFolderSuggestion.suggestedName)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto min-h-11 shrink-0 whitespace-normal [overflow-wrap:anywhere] sm:min-h-8"
                      disabled={isBusy}
                      onClick={() =>
                        setDefaults((prev) => ({
                          ...prev,
                          folderId: deterministicFolderSuggestion.folderId ?? '',
                        }))
                      }
                      data-testid="sign-bulk-archive-apply-deterministic-folder-btn"
                    >
                      {copy.deterministicFolderApplyButton}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="min-w-0 space-y-1">
            <Label htmlFor="sign-bulk-archive-notes" className="text-xs">
              {copy.notesLabel}
            </Label>
            <Input
              id="sign-bulk-archive-notes"
              value={defaults.notes}
              placeholder={copy.notesPlaceholder}
              onChange={(e) => setDefaults((prev) => ({ ...prev, notes: e.target.value }))}
              className="min-h-11 sm:min-h-9"
              data-testid="sign-bulk-archive-notes-input"
            />
          </div>
        </div>

        {!isArchiving && archivedCount > 0 ? (
          <div
            data-testid="sign-bulk-archive-summary-banner"
            className="min-w-0 space-y-2 rounded-lg border border-border bg-muted/40 p-3"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{copy.summaryTitle(archivedCount, items.length)}</p>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{copy.summaryHint}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <AiActionButton
                aiModule="sign"
                type="button"
                variant="secondary"
                className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                disabled={isBusy}
                onClick={() => void handleVyBatchExtract(false)}
                data-testid="sign-bulk-archive-vy-extract-btn"
              >
                {isExtracting ? copy.vyExtractingButton : copy.vyExtractButton}
              </AiActionButton>
              <AiActionButton
                aiModule="sign"
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                loading={isSuggestingFolder}
                disabled={isBusy}
                onClick={() => void handleVyFolderSuggest()}
                data-testid="sign-bulk-archive-vy-folder-btn"
              >
                {isSuggestingFolder ? copy.vyFolderSuggestingButton : copy.vyFolderButton}
              </AiActionButton>
              {!aiIsReady ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                  disabled={isBusy}
                  onClick={() => void handleVyBatchExtract(true)}
                  data-testid="sign-bulk-archive-scan-preview-btn"
                >
                  {tScan('scanPreviewButton')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                disabled={isBusy}
                loading={isPreparingReview}
                onClick={() => void buildReviewRowsForArchivedItems(itemsRef.current)}
                data-testid="sign-bulk-archive-open-review-table-btn"
              >
                {tReview('openReviewTableButton', { count: String(archivedCount) })}
              </Button>
              {onOpenRenewalRadar ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                  disabled={isBusy}
                  onClick={onOpenRenewalRadar}
                  data-testid="sign-bulk-archive-open-radar-btn"
                >
                  {copy.openRenewalRadarButton}
                </Button>
              ) : null}
            </div>
            {vyFolderSuggestion ? (
              <div
                data-testid="sign-bulk-archive-vy-folder-card"
                className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge variant={vyFolderSuggestion.proposedByAi ? 'outline' : 'secondary'}>
                      {vyFolderSuggestion.proposedByAi ? copy.vyFolderBadge : copy.vyFolderFallbackBadge}
                    </Badge>
                    <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                      {vyFolderSuggestion.suggestedName}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={isApplyingFolder}
                    disabled={isBusy}
                    className="h-auto min-h-11 shrink-0 whitespace-normal [overflow-wrap:anywhere] sm:min-h-8"
                    onClick={() => void handleApplyVyFolderSuggestion()}
                    data-testid="sign-bulk-archive-apply-vy-folder-btn"
                  >
                    {isApplyingFolder ? copy.vyFolderApplyingButton : copy.vyFolderApplyButton}
                  </Button>
                </div>
                {vyFolderSuggestion.reason ? (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">{vyFolderSuggestion.reason}</p>
                ) : null}
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {copy.vyFolderScopeNote(archivedCount, vyFolderSuggestion.sourceTitle)}
                </p>
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{copy.vyApprovalNote}</p>
            {hasRunExtraction ? (
              <p className="sr-only" role="status">
                {copy.vyApprovalNote}
              </p>
            ) : null}
          </div>
        ) : null}

        {!isArchiving && reviewRows.length > 0 ? (
          <BulkArchiveReviewTable
            rows={reviewRows}
            onChangeRow={handleChangeReviewRow}
            onToggleAll={handleToggleAllReviewRows}
            onConfirmSelected={(payload) => void handleBatchConfirmReviewRows(payload)}
            confirming={isConfirmingBatch}
            errorText={batchConfirmError}
            aiOffFallback={aiIsBlocked}
            onOpenEnvelope={onOpenEnvelope}
          />
        ) : null}

        {items.length > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {copy.queueHeading(items.length, BULK_ARCHIVE_MAX_FILES)}
              </span>
            </div>
            <div className="max-h-[40vh] space-y-2 overflow-y-auto pr-0.5" data-testid="sign-bulk-archive-queue">
              {items.map((item) => {
                const rowLocked =
                  isBusy || item.status === 'archived' || item.status === 'uploading' || item.status === 'importing_drive';
                const isDriveItem = item.source === 'drive' || (item.file === null && Boolean(item.driveFileId));
                const extractLabel = copy.extractLabels[item.extractStatus];
                const extractedDetail =
                  item.extractStatus === 'extracted'
                    ? copy.extractedSummary(item.extractCount, item.extractedExpiryDate)
                    : '';

                return (
                  <div
                    key={item.id}
                    data-testid="sign-bulk-archive-row"
                    className="min-w-0 space-y-2 rounded-lg border border-border bg-card p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <p className="min-w-0 text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                            {item.fileName}
                          </p>
                          {isDriveItem ? (
                            <Badge variant="outline" data-testid="sign-bulk-archive-drive-badge">
                              {tSign('driveImportBadge')}
                            </Badge>
                          ) : null}
                          {item.bundledPhotoCount && item.bundledPhotoCount > 0 ? (
                            <Badge variant="secondary" data-testid="sign-bulk-archive-photo-bundle-badge">
                              {tScan('photoBundledBadge', { count: String(item.bundledPhotoCount) })}
                            </Badge>
                          ) : null}
                        </div>
                        {item.sizeBytes > 0 ? (
                          <p className="text-xs text-muted-foreground">{formatFileSizeKbMb(item.sizeBytes)}</p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Badge variant={statusBadgeVariant(item.status)} data-testid="sign-bulk-archive-status-badge">
                          {copy.statusLabels[item.status]}
                        </Badge>
                        {item.status !== 'archived' ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 sm:min-h-8"
                            disabled={isBusy}
                            aria-label={`${copy.removeButton} ${item.fileName}`}
                            onClick={() => setItems((prev) => prev.filter((entry) => entry.id !== item.id))}
                            data-testid="sign-bulk-archive-remove-btn"
                          >
                            {copy.removeButton}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_9.5rem]">
                      <div className="min-w-0">
                        <Label htmlFor={`bulk-title-${item.id}`} className="sr-only">
                          {copy.titleLabel}
                        </Label>
                        <Input
                          id={`bulk-title-${item.id}`}
                          value={item.title}
                          disabled={rowLocked}
                          onChange={(e) => patchItem(item.id, { title: e.target.value })}
                          className="min-h-11 sm:min-h-9"
                          data-testid="sign-bulk-archive-title-input"
                        />
                      </div>
                      <div className="min-w-0">
                        <Label htmlFor={`bulk-date-${item.id}`} className="sr-only">
                          {copy.signedDateLabel}
                        </Label>
                        <Input
                          id={`bulk-date-${item.id}`}
                          type="date"
                          value={item.signedDate}
                          disabled={rowLocked}
                          onChange={(e) => patchItem(item.id, { signedDate: e.target.value })}
                          className="min-h-11 sm:min-h-9"
                          data-testid="sign-bulk-archive-date-input"
                        />
                      </div>
                    </div>

                    {item.status === 'error' ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="min-w-0 flex-1 text-xs text-destructive [overflow-wrap:anywhere]" role="alert">
                          {item.errorMessage}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-8"
                          disabled={isBusy}
                          onClick={() => void handleRetryItem(item)}
                          data-testid="sign-bulk-archive-retry-btn"
                        >
                          {copy.retryButton}
                        </Button>
                      </div>
                    ) : null}

                    {item.status === 'archived' && item.envelopeId ? (
                      <div className="space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {item.extractStatus === 'scan_manual' ||
                            (item.isImageOnlyScan && aiIsBlocked && item.extractStatus !== 'extracted') ? (
                              <Badge variant="outline" data-testid="sign-bulk-archive-scan-manual-badge">
                                {tScan('scanManualBadge')}
                              </Badge>
                            ) : extractLabel ? (
                              <Badge variant={item.extractStatus === 'extracted' ? 'secondary' : 'outline'}>
                                {extractLabel}
                              </Badge>
                            ) : null}
                            {item.visionFallbackUsed && item.extractStatus === 'extracted' ? (
                              <Badge variant="outline" data-testid="sign-bulk-archive-vision-badge">
                                {tScan('visionExtractedBadge')}
                              </Badge>
                            ) : null}
                            {extractedDetail ? (
                              <span className="text-muted-foreground [overflow-wrap:anywhere]">{extractedDetail}</span>
                            ) : null}
                            {item.manualSaved ? (
                              <Badge variant="secondary" data-testid="sign-bulk-archive-manual-saved-badge">
                                {tScan('manualSavedBadge')}
                              </Badge>
                            ) : null}
                          </div>
                          {onOpenEnvelope ? (
                            <Button
                              type="button"
                              variant="link"
                              size="sm"
                              className="h-auto min-h-11 px-1 py-0 text-xs sm:min-h-8"
                              onClick={() => onOpenEnvelope(item.envelopeId!)}
                              data-testid="sign-bulk-archive-open-envelope-btn"
                            >
                              {copy.openEnvelopeLink}
                            </Button>
                          ) : orgSlug ? (
                            <a
                              href={`/${orgSlug}/sign/envelopes/${item.envelopeId}`}
                              className="inline-flex min-h-11 items-center text-xs font-medium text-primary underline underline-offset-4 sm:min-h-8"
                              data-testid="sign-bulk-archive-open-envelope-link"
                            >
                              {copy.openEnvelopeLink}
                            </a>
                          ) : null}
                        </div>

                        {item.extractStatus === 'scan_manual' ||
                        (item.isImageOnlyScan && item.extractStatus === 'error') ||
                        (item.isImageOnlyScan && aiIsBlocked && item.extractStatus !== 'extracted') ? (
                          <div
                            data-testid="sign-bulk-archive-scan-manual-panel"
                            className="grid min-w-0 grid-cols-1 gap-2 rounded-md border border-border bg-muted/30 p-2 sm:grid-cols-[auto_minmax(0,1fr)]"
                          >
                            {item.scanThumbnails && item.scanThumbnails.length > 0 ? (
                              <div
                                className="flex flex-wrap items-start gap-2"
                                data-testid="sign-bulk-archive-scan-thumbnails"
                              >
                                {item.scanThumbnails.slice(0, 2).map((thumb) => (
                                  <figure
                                    key={thumb.page}
                                    className="flex flex-col items-center gap-1 rounded border border-border bg-card p-1"
                                  >
                                    <img
                                      src={thumb.dataUrl}
                                      alt={tScan('scanPageThumbLabel', { page: String(thumb.page) })}
                                      className="h-20 w-14 rounded-sm object-cover"
                                    />
                                    <figcaption className="text-xs text-muted-foreground">
                                      {tScan('scanPageThumbLabel', { page: String(thumb.page) })}
                                    </figcaption>
                                  </figure>
                                ))}
                              </div>
                            ) : null}
                            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-end">
                              <div className="min-w-0">
                                <Label htmlFor={`bulk-manual-cp-${item.id}`} className="sr-only">
                                  {tScan('manualCounterpartyPlaceholder')}
                                </Label>
                                <Input
                                  id={`bulk-manual-cp-${item.id}`}
                                  value={item.manualCounterparty ?? ''}
                                  placeholder={tScan('manualCounterpartyPlaceholder')}
                                  disabled={isBusy}
                                  onChange={(e) => patchItem(item.id, { manualCounterparty: e.target.value, manualSaved: false })}
                                  className="min-h-11 sm:min-h-9"
                                  data-testid="sign-bulk-archive-manual-counterparty-input"
                                />
                              </div>
                              <div className="min-w-0">
                                <Label htmlFor={`bulk-manual-exp-${item.id}`} className="sr-only">
                                  {tScan('manualExpiryLabel')}
                                </Label>
                                <Input
                                  id={`bulk-manual-exp-${item.id}`}
                                  type="date"
                                  value={item.manualExpiryDate ?? ''}
                                  disabled={isBusy}
                                  onChange={(e) => patchItem(item.id, { manualExpiryDate: e.target.value, manualSaved: false })}
                                  className="min-h-11 sm:min-h-9"
                                  data-testid="sign-bulk-archive-manual-expiry-input"
                                />
                              </div>
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                className="h-auto min-h-11 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
                                disabled={
                                  isBusy ||
                                  (!(item.manualCounterparty ?? '').trim() && !(item.manualExpiryDate ?? '').trim())
                                }
                                onClick={() => void handleSaveManualScanEntry(item)}
                                data-testid="sign-bulk-archive-manual-save-btn"
                              >
                                {tScan('manualSaveButton')}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </FormDialog>
  );
}
