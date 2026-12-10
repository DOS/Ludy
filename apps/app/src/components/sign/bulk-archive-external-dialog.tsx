// SPDX-License-Identifier: AGPL-3.0-only
// Bulk legacy paper-signed PDF archive dialog with sequential upload, per-file retry, and Vy batch obligation extraction (Wave 5 Package P, #7854).
import { useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import type { SignFolderSummary } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../ai-action-button.tsx';
import { FormDialog, useLive } from '../form-dialog.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi, uploadSignPdf } from '../../lib/sign-api.ts';
import { extractPdfPagesText } from '../../lib/sign-pdf.ts';
import { toast } from '../../lib/toast.ts';
import {
  BULK_ARCHIVE_MAX_FILES,
  applyBatchDefaultsToQueue,
  archiveSingleBulkItem,
  formatFileSizeKbMb,
  getTodayIsoDate,
  runBulkArchiveQueue,
  runBulkObligationExtraction,
  validateAndEnqueueBulkArchiveFiles,
  type BulkArchiveBatchDefaults,
  type BulkArchiveFileStatus,
  type BulkArchiveQueueItem,
  type BulkArchiveRejectedFile,
  type BulkExtractStatus,
} from '../../lib/sign-bulk-archive.ts';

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
      ai_blocked: 'AI đang tắt / hết hạn mức',
      error: 'Trích xuất lỗi',
    },
    rejectionNotPdf: (name) => `${name}: chỉ hỗ trợ tệp PDF (.pdf).`,
    rejectionTooLarge: (name) => `${name}: vượt quá giới hạn 10 MB mỗi tệp.`,
    rejectionBatchLimit: (name, max) => `${name}: vượt quá giới hạn ${max} tệp mỗi đợt.`,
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
      ai_blocked: 'AI off / budget spent',
      error: 'Extraction failed',
    },
    rejectionNotPdf: (name) => `${name}: only PDF files (.pdf) are supported.`,
    rejectionTooLarge: (name) => `${name}: exceeds the 10 MB per-file limit.`,
    rejectionBatchLimit: (name, max) => `${name}: exceeds the ${max}-file batch limit.`,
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
    case 'uploading':
      return 'secondary';
    case 'error':
      return 'destructive';
    default:
      return 'outline';
  }
}

function formatRejectionMessage(item: BulkArchiveRejectedFile, copy: BulkArchiveCopy): string {
  switch (item.reason) {
    case 'not_pdf':
      return copy.rejectionNotPdf(item.fileName);
    case 'too_large':
      return copy.rejectionTooLarge(item.fileName);
    case 'batch_limit':
      return copy.rejectionBatchLimit(item.fileName, BULK_ARCHIVE_MAX_FILES);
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
  const lang: CopyLocale = locale.startsWith('en') ? 'en' : 'vi';
  const copy = COPY[lang];
  const live = useLive();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<BulkArchiveQueueItem[]>(() => [...initialItems]);
  const [defaults, setDefaults] = useState<BulkArchiveBatchDefaults>(() => ({
    signedDate: getTodayIsoDate(),
    folderId: '',
    notes: '',
  }));
  const [rejectedFiles, setRejectedFiles] = useState<BulkArchiveRejectedFile[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);
  const [hasRunExtraction, setHasRunExtraction] = useState(false);

  const pendingCount = items.filter((item) => item.status === 'queued' || item.status === 'error').length;
  const archivedCount = items.filter((item) => item.status === 'archived').length;
  const isBusy = isArchiving || retryingId !== null || isExtracting;

  const patchItem = (id: string, patch: Partial<BulkArchiveQueueItem>) => {
    setItems((prev) => prev.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  };

  const enqueueFiles = (fileList: FileList | readonly File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    const { nextItems, rejected } = validateAndEnqueueBulkArchiveFiles(items, incoming, defaults.signedDate);
    setItems(nextItems);
    setRejectedFiles(rejected);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    enqueueFiles(event.target.files);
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
    enqueueFiles(event.dataTransfer.files);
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
    ]);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy || pendingCount === 0) return;

    setIsArchiving(true);
    setRejectedFiles([]);
    const snapshot = [...items];

    try {
      const result = await runBulkArchiveQueue({
        items: snapshot,
        defaults,
        uploadPdf: (file) => uploadSignPdf(file, orgSlug),
        archiveExternal: (payload) => signApi.archiveExternalEnvelope(payload),
        formatError: errorMessage,
        onUpdate: (id, patch) => {
          if (live.current) patchItem(id, patch);
        },
        isCancelled: () => !live.current,
      });

      if (!live.current) return;
      if (result.archivedCount > 0) {
        await invalidateVaultQueries();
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
    try {
      const outcome = await archiveSingleBulkItem({
        item,
        defaults,
        uploadPdf: (file) => uploadSignPdf(file, orgSlug),
        archiveExternal: (payload) => signApi.archiveExternalEnvelope(payload),
        formatError: errorMessage,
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

  const handleVyBatchExtract = async () => {
    if (isBusy || archivedCount === 0) return;
    setIsExtracting(true);
    const snapshot = [...items];
    try {
      const result = await runBulkObligationExtraction({
        items: snapshot,
        getEnvelope: async (envelopeId) => {
          const detail = await signApi.getEnvelope(envelopeId);
          return { inspectStatus: detail.envelope.inspectStatus };
        },
        extractPdfText: async (file) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          return extractPdfPagesText(bytes);
        },
        extractObligations: (envelopeId, pages) => signApi.extractObligations(envelopeId, pages),
        formatError: errorMessage,
        onUpdate: (id, patch) => {
          if (live.current) patchItem(id, patch);
        },
        isCancelled: () => !live.current,
      });

      if (!live.current) return;
      setHasRunExtraction(true);
      await invalidateVaultQueries();

      if (result.blockedReason) {
        toast(copy.vyBlockedToast, 'error');
      } else if (result.extractedFiles > 0) {
        toast(copy.vyDoneToast(result.extractedFiles, result.totalObligations), 'success');
      } else {
        toast(copy.vyNoFindingsToast, 'success');
      }
    } finally {
      if (live.current) setIsExtracting(false);
    }
  };

  return (
    <FormDialog
      title={copy.dialogTitle}
      description={copy.dialogDescription}
      testId="sign-bulk-archive-dialog"
      submitTestId="sign-bulk-archive-submit-btn"
      busy={isArchiving}
      dirty={pendingCount > 0}
      submitDisabled={isBusy || pendingCount === 0}
      submitLabel={pendingCount > 0 ? copy.submitLabel(pendingCount) : archivedCount > 0 ? copy.submitDoneLabel : copy.submitLabel(0)}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <div className="min-w-0 space-y-3">
        <div
          role="region"
          aria-label={copy.dropzoneTitle}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          data-testid="sign-bulk-archive-dropzone"
          className={cn(
            'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-4 text-center transition-colors',
            isDragOver ? 'border-primary bg-primary/5' : 'border-border bg-muted/30',
          )}
        >
          <p className="text-sm font-medium text-foreground">{copy.dropzoneTitle}</p>
          <p className="text-xs text-muted-foreground">{copy.dropzoneHint}</p>
          <input
            ref={fileInputRef}
            id="sign-bulk-archive-file-input"
            type="file"
            multiple
            accept="application/pdf,.pdf"
            className="sr-only"
            disabled={isBusy || items.length >= BULK_ARCHIVE_MAX_FILES}
            onChange={handleFileInputChange}
            data-testid="sign-bulk-archive-file-input"
          />
          <Button
            type="button"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            disabled={isBusy || items.length >= BULK_ARCHIVE_MAX_FILES}
            onClick={() => fileInputRef.current?.click()}
            data-testid="sign-bulk-archive-choose-files-btn"
          >
            {copy.chooseFilesButton}
          </Button>
        </div>

        {rejectedFiles.length > 0 ? (
          <Alert variant="destructive" data-testid="sign-bulk-archive-validation-alert">
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {rejectedFiles.map((rej, idx) => (
                  <li key={`${rej.fileName}-${idx}`}>{formatRejectionMessage(rej, copy)}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="space-y-2 rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{copy.defaultsHeading}</span>
            {pendingCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-8"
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
            className="space-y-2 rounded-lg border border-border bg-muted/40 p-3"
          >
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">{copy.summaryTitle(archivedCount, items.length)}</p>
              <p className="text-xs text-muted-foreground">{copy.summaryHint}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <AiActionButton
                aiModule="sign"
                type="button"
                variant="secondary"
                className="min-h-11 sm:min-h-9"
                disabled={isBusy}
                onClick={() => void handleVyBatchExtract()}
                data-testid="sign-bulk-archive-vy-extract-btn"
              >
                {isExtracting ? copy.vyExtractingButton : copy.vyExtractButton}
              </AiActionButton>
              {onOpenRenewalRadar ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={isBusy}
                  onClick={onOpenRenewalRadar}
                  data-testid="sign-bulk-archive-open-radar-btn"
                >
                  {copy.openRenewalRadarButton}
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">{copy.vyApprovalNote}</p>
            {hasRunExtraction ? (
              <p className="sr-only" role="status">
                {copy.vyApprovalNote}
              </p>
            ) : null}
          </div>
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
                const rowLocked = isBusy || item.status === 'archived' || item.status === 'uploading';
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
                        <p className="truncate text-xs font-medium text-foreground">
                          {item.fileName}
                        </p>
                        <p className="text-xs text-muted-foreground">{formatFileSizeKbMb(item.sizeBytes)}</p>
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
                        <p className="min-w-0 flex-1 text-xs text-destructive" role="alert">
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
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          {extractLabel ? (
                            <Badge variant={item.extractStatus === 'extracted' ? 'secondary' : 'outline'}>
                              {extractLabel}
                            </Badge>
                          ) : null}
                          {extractedDetail ? (
                            <span className="text-muted-foreground">{extractedDetail}</span>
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
                            href={`/o/${orgSlug}/sign/envelopes/${item.envelopeId}`}
                            className="inline-flex min-h-11 items-center text-xs font-medium text-primary underline underline-offset-4 sm:min-h-8"
                            data-testid="sign-bulk-archive-open-envelope-link"
                          >
                            {copy.openEnvelopeLink}
                          </a>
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
