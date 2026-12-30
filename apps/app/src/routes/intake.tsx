// SPDX-License-Identifier: AGPL-3.0-only
// Universal Multi-File Intake Dropzone, 3-Tier Classifier & 1-Click Clean Batch Approval (Wave 66a, #7989).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type IntakeBatchSpotCheckContract,
  type IntakeItemContract,
  type IntakeRuleMatchKindContract,
  type IntakeRuleTargetKindContract,
} from '@ludy/kernel-contract';
import { requiresBatchSpotCheck } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { AiEfficiencyStrip } from '../components/ai-efficiency-strip.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ChecklistInfoPopover } from '../components/finance/checklist-info-popover.tsx';
import {
  PeriodMismatchQueue,
  getMismatchBadgeKind,
} from '../components/finance/period-mismatch-queue.tsx';
import {
  DEFAULT_SHORTCUT_ENTRIES,
  ShortcutLegendDialog,
  SpotCheckConfirmDialog,
  type SpotCheckItem,
} from '../components/finance/spot-check-dialog.tsx';
import { useKeyboardBatchGrid } from '../components/finance/use-keyboard-batch-grid.ts';
import { CodeText, Empty, ErrorText, LoadError, PageHeader, Spinner, TableSkeleton } from '../components/ui.tsx';
import { XmlPreviewDrawer } from '../components/xml-preview-drawer.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient, uploadDocument } from '../lib/api.ts';
import {
  FINANCE_INTAKE_UPLOAD_CONCURRENCY,
  uploadIntakeFilesWithConcurrency,
  type IntakeUploadProgress,
} from '../lib/finance-intake-upload.ts';
import { toast } from '../lib/toast.ts';

const UNIVERSAL_ACCEPT =
  '.xml,.pdf,.zip,.xlsx,.csv,.png,.jpg,.jpeg,.webp,application/xml,text/xml,application/pdf,application/zip,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,image/png,image/jpeg,image/webp';

const MAX_APPROVE_BATCH_ITEMS = 100;
const PERIOD_YM_RE = /^(20\d{2})-(0[1-9]|1[0-2])$/;

const TARGET_KINDS: readonly IntakeRuleTargetKindContract[] = [
  'purchase_invoice',
  'sale_invoice',
  'bank_statement',
  'cash_voucher',
  'portal_list',
  'supporting_doc',
];

function isForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; code?: unknown };
  return e.status === 403 || e.code === 'FORBIDDEN';
}

class DuplicateIntakeUploadError extends Error {
  constructor() {
    super('duplicate_intake_upload');
  }
}

function confidenceBadgeVariant(tier: IntakeItemContract['confidenceTier']): 'success' | 'secondary' | 'outline' {
  if (tier === 'high') return 'success';
  if (tier === 'medium') return 'secondary';
  return 'outline';
}

function toSpotCheckItem(item: IntakeItemContract, targetKindLabel: string): SpotCheckItem {
  const preview = item.extractedPreview;
  const invoiceRef = [preview?.series, preview?.number].filter(Boolean).join(' / ');
  const counterparty =
    item.targetKind === 'sale_invoice'
      ? preview?.buyerName || preview?.sellerName
      : preview?.sellerName || preview?.buyerName;
  return {
    id: item.id,
    reference: invoiceRef || item.filename,
    counterpartyOrDescription: counterparty || item.reason || item.filename,
    amount: preview?.total ?? null,
    currency: preview?.currency ?? 'VND',
    proposedAccountOrTarget: targetKindLabel,
  };
}

export function IntakePage() {
  const t = useTranslations('financeIntake');
  const chosenEntity = useChosenEntity();
  const legalEntityId = chosenEntity.legalEntityId ?? undefined;
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canManageRules = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  // Fail-closed RBAC matching modules/finance/src/intake.ts EDITORS (owner, admin, member).
  const canApproveBatch =
    orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin' || orgQuery.data?.role === 'member';
  const isReadOnlyViewer = !orgQuery.isPending && orgQuery.data !== undefined && !canApproveBatch;
  const ai = useAiAvailability('finance');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const approveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const editTargetSelectRef = useRef<HTMLSelectElement | null>(null);
  const uploadingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [accountingPeriod, setAccountingPeriod] = useState<string>(() => vietnamToday().slice(0, 7));
  const [uploadProgress, setUploadProgress] = useState<IntakeUploadProgress | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [approveSnapshotIds, setApproveSnapshotIds] = useState<string[] | null>(null);
  const [singleApproveOpen, setSingleApproveOpen] = useState(false);
  const [spotCheckSnapshot, setSpotCheckSnapshot] = useState<{
    batchId: string;
    items: SpotCheckItem[];
  } | null>(null);

  // Slide-over XML preview drawer state
  const [previewItem, setPreviewItem] = useState<IntakeItemContract | null>(null);

  // Inline reclassify state
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editTargetKind, setEditTargetKind] = useState<IntakeRuleTargetKindContract>('purchase_invoice');
  const [teachRule, setTeachRule] = useState(true);
  const [teachMatchKind, setTeachMatchKind] = useState<IntakeRuleMatchKindContract>('filename_keyword');
  const [teachMatchText, setTeachMatchText] = useState('');

  const batchesQuery = useQuery(
    orpc.financeIntake.batchList.queryOptions({
      input: { legalEntityId },
    }),
  );

  const selectedBatchId = activeBatchId ?? batchesQuery.data?.[0]?.id ?? null;

  const batchDetailQuery = useQuery({
    ...orpc.financeIntake.batchGet.queryOptions({
      input: { batchId: selectedBatchId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: Boolean(selectedBatchId),
  });

  const rulesQuery = useQuery(
    orpc.financeIntake.ruleList.queryOptions({
      input: { legalEntityId },
    }),
  );

  const periodLockQuery = useQuery({
    ...orpc.periodLock.state.queryOptions({
      input: { legalEntityId },
    }),
    enabled: orgQuery.data !== undefined,
  });
  const lockedThrough = periodLockQuery.data?.lockedThrough ?? null;
  const lockStateLoaded = periodLockQuery.isSuccess;

  const refreshIntake = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.financeIntake.batchList.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.financeIntake.batchGet.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.financeIntake.ruleList.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.financeIntake.efficiencySummary.key() });
  }, []);

  const handleFiles = useCallback(
    async (files: File[]) => {
      if (!canApproveBatch || files.length === 0 || uploadingRef.current) return;
      if (!PERIOD_YM_RE.test(accountingPeriod)) {
        setUploadError(t('accountingPeriodInvalid'));
        return;
      }
      const validAccountingPeriod = accountingPeriod;
      uploadingRef.current = true;
      setUploadError(null);
      setUploadProgress({ completed: 0, total: files.length });
      try {
        let batchId = selectedBatchId;
        if (!batchId) {
          const created = await client.financeIntake.batchCreate({
            legalEntityId,
            label: t('defaultBatchLabel', { count: String(files.length) }),
          });
          batchId = created.id;
          setActiveBatchId(created.id);
        }

        const targetBatchId = batchId;
        const { uploaded, failed } = await uploadIntakeFilesWithConcurrency({
          files,
          concurrency: FINANCE_INTAKE_UPLOAD_CONCURRENCY,
          onProgress: (progress) => setUploadProgress(progress),
          uploadOne: async (file) => {
            const ingested = await uploadDocument(file, legalEntityId);
            try {
              await client.financeIntake.itemAdd({
                batchId: targetBatchId,
                fileId: ingested.fileId,
                accountingPeriod: validAccountingPeriod,
              });
            } catch (err) {
              if (ingested.duplicate && isForbiddenError(err)) {
                throw new DuplicateIntakeUploadError();
              }
              throw err;
            }
          },
          formatError: (file, err) => {
            const msg = err instanceof DuplicateIntakeUploadError ? t('uploadDuplicate') : errorMessage(err);
            return `${file.name}: ${msg}`;
          },
        });
        if (uploaded > 0) {
          toast(t('uploadSuccess', { count: String(uploaded) }), 'success');
        }
        if (failed.length > 0) {
          setUploadError(failed.join('; '));
        }
        await refreshIntake();
      } catch (err) {
        setUploadError(errorMessage(err));
      } finally {
        uploadingRef.current = false;
        setUploadProgress(null);
      }
    },
    [accountingPeriod, canApproveBatch, selectedBatchId, legalEntityId, refreshIntake, t],
  );

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      const dropped = Array.from(e.dataTransfer.files);
      void handleFiles(dropped);
    },
    [handleFiles],
  );

  const createBatchMutation = useMutation({
    mutationFn: async (entityId: string | undefined) => client.financeIntake.batchCreate({ legalEntityId: entityId }),
    onSuccess: async (created) => {
      setActiveBatchId(created.id);
      await refreshIntake();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const approveBatchMutation = useMutation({
    mutationFn: async (input: {
      batchId: string;
      itemIds: string[];
      spotCheck?: IntakeBatchSpotCheckContract | undefined;
    }) =>
      client.financeIntake.approveBatch({
        batchId: input.batchId,
        itemIds: input.itemIds,
        ...(input.spotCheck ? { spotCheck: input.spotCheck } : {}),
      }),
    onSuccess: async (res) => {
      setApproveSnapshotIds(null);
      setSingleApproveOpen(false);
      setSpotCheckSnapshot(null);
      toast(t('approveSuccess', { count: String(res.approvedIds.length) }), 'success');
      await refreshIntake();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const reclassifyMutation = useMutation({
    mutationFn: async (input: {
      itemId: string;
      targetKind: IntakeRuleTargetKindContract;
      teachRule?: { matchKind: IntakeRuleMatchKindContract; matchText: string } | undefined;
    }) => client.financeIntake.reclassify(input),
    onSuccess: async (res) => {
      toast(res.learnedRuleId ? t('reclassifyAndTaught') : t('reclassifySuccess'), 'success');
      setEditingItemId(null);
      await refreshIntake();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const deleteRuleMutation = useMutation({
    mutationFn: async (id: string) => client.financeIntake.ruleDelete({ id }),
    onSuccess: async () => {
      toast(t('ruleDeleted'), 'success');
      await refreshIntake();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const movePeriodMutation = useMutation({
    mutationFn: async (input: { itemId: string; targetPeriod: string; reason?: string }) =>
      client.financeIntake.movePeriod(input),
    onSuccess: async (res) => {
      const mm = `${res.toPeriod.slice(5, 7)}/${res.toPeriod.slice(0, 4)}`;
      const stillMismatched = res.item.warnings.some((w) => w.startsWith('period_mismatch'));
      toast(
        stillMismatched
          ? t('periodMismatch.moveSuccessWithWarning', { period: mm })
          : t('periodMismatch.moveSuccess', { period: mm }),
        'success',
      );
      await queryClient.invalidateQueries({ queryKey: orpc.periodLock.state.key() });
      await refreshIntake();
    },
    onError: async (err) => {
      toast(errorMessage(err), 'error');
      await queryClient.invalidateQueries({ queryKey: orpc.periodLock.state.key() });
      await refreshIntake();
    },
  });

  const items = useMemo(() => batchDetailQuery.data?.items ?? [], [batchDetailQuery.data?.items]);
  const cleanHighCount = batchDetailQuery.data?.cleanHighCount ?? 0;
  const cleanHighItems = useMemo(
    () => items.filter((item) => item.cleanHighConfidence).slice(0, MAX_APPROVE_BATCH_ITEMS),
    [items],
  );
  const cleanHighIds = useMemo(() => cleanHighItems.map((item) => item.id), [cleanHighItems]);
  const needsSpotCheck = requiresBatchSpotCheck(cleanHighItems.length);
  const confirmApproveCount = approveSnapshotIds?.length ?? Math.min(cleanHighCount, MAX_APPROVE_BATCH_ITEMS);

  const startEditingItem = useCallback((item: IntakeItemContract) => {
    setEditingItemId(item.id);
    setEditTargetKind(item.targetKind === 'unknown' ? 'purchase_invoice' : item.targetKind);
    setTeachMatchText(item.filename.replace(/\.[^.]+$/, ''));
  }, []);

  useEffect(() => {
    if (editingItemId) {
      editTargetSelectRef.current?.focus();
    }
  }, [editingItemId]);

  useEffect(() => {
    setActiveBatchId(null);
  }, [legalEntityId]);

  useEffect(() => {
    setSpotCheckSnapshot(null);
    setApproveSnapshotIds(null);
    setSingleApproveOpen(false);
    setEditingItemId(null);
    setPreviewItem(null);
  }, [legalEntityId, selectedBatchId]);

  useEffect(() => {
    if (needsSpotCheck && singleApproveOpen) {
      setSingleApproveOpen(false);
      setApproveSnapshotIds(null);
    }
  }, [needsSpotCheck, singleApproveOpen]);

  const openBatchApprove = useCallback(() => {
    if (!canApproveBatch || !selectedBatchId || approveBatchMutation.isPending || cleanHighItems.length === 0) {
      return;
    }
    if (requiresBatchSpotCheck(cleanHighItems.length)) {
      setSpotCheckSnapshot({
        batchId: selectedBatchId,
        items: cleanHighItems.map((item) => toSpotCheckItem(item, t(`targetKinds.${item.targetKind}`))),
      });
    } else {
      setApproveSnapshotIds(cleanHighIds);
      setSingleApproveOpen(true);
    }
  }, [canApproveBatch, selectedBatchId, approveBatchMutation.isPending, cleanHighItems, cleanHighIds, t]);

  const rowIds = useMemo(() => items.map((item) => item.id), [items]);
  const intakeShortcutEntries = useMemo(
    () =>
      canApproveBatch
        ? DEFAULT_SHORTCUT_ENTRIES
        : DEFAULT_SHORTCUT_ENTRIES.filter((entry) => entry.id !== 'edit' && entry.id !== 'approve'),
    [canApproveBatch],
  );
  const handleEditShortcut = useCallback(
    (rowId: string) => {
      if (!canApproveBatch) return;
      const found = items.find((item) => item.id === rowId);
      if (found && found.status !== 'approved') {
        startEditingItem(found);
      }
    },
    [canApproveBatch, items, startEditingItem],
  );
  const { legendOpen, setLegendOpen, legendTriggerRef, getRowProps } = useKeyboardBatchGrid({
    rowIds,
    onPreview: useCallback(
      (rowId: string) => {
        const found = items.find((item) => item.id === rowId);
        if (found) setPreviewItem(found);
      },
      [items],
    ),
    onEdit: canApproveBatch ? handleEditShortcut : undefined,
    onApproveBatch: canApproveBatch ? openBatchApprove : undefined,
    onEscape: useCallback(() => {
      if (editingItemId) {
        setEditingItemId(null);
        return true;
      }
      return false;
    }, [editingItemId]),
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={ai.status === 'ready' ? 'secondary' : 'outline'}>
              {ai.status === 'ready' ? t('aiStatusReady') : t('aiStatusOffline')}
            </Badge>
            <Button
              ref={legendTriggerRef}
              type="button"
              variant="outline"
              className="min-h-11"
              aria-label={t('shortcuts.buttonAria')}
              data-testid="intake-shortcuts-btn"
              onClick={() => setLegendOpen(true)}
            >
              {t('shortcuts.buttonLabel')}
            </Button>
            {canApproveBatch ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                loading={createBatchMutation.isPending}
                disabled={createBatchMutation.isPending}
                data-testid="new-batch-btn"
                onClick={() => {
                  if (canApproveBatch && !createBatchMutation.isPending) {
                    createBatchMutation.mutate(legalEntityId);
                  }
                }}
              >
                {t('newBatch')}
              </Button>
            ) : null}
          </div>
        }
      />

      <AiEfficiencyStrip legalEntityId={legalEntityId} />

      <Card data-testid="intake-quick-checklist">
        <CardContent className="py-3">
          <p className="mb-2 text-xs font-semibold text-foreground">{t('quickChecklist.title')}</p>
          <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
            {(
              [
                { key: 'xml', label: t('quickChecklist.xmlLabel'), info: t('quickChecklist.xmlInfoLabel'), example: t('quickChecklist.xmlExample') },
                { key: 'pdf', label: t('quickChecklist.pdfLabel'), info: t('quickChecklist.pdfInfoLabel'), example: t('quickChecklist.pdfExample') },
                { key: 'bank', label: t('quickChecklist.bankLabel'), info: t('quickChecklist.bankInfoLabel'), example: t('quickChecklist.bankExample') },
                { key: 'portal', label: t('quickChecklist.portalLabel'), info: t('quickChecklist.portalInfoLabel'), example: t('quickChecklist.portalExample') },
              ] as const
            ).map((tip) => (
              <li
                key={tip.key}
                className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-1.5 text-xs text-foreground"
              >
                <span className="min-w-0 font-medium break-words">{tip.label}</span>
                <ChecklistInfoPopover
                  label={tip.info}
                  title={tip.label}
                  side="bottom"
                  align="end"
                  testId={`intake-checklist-info-${tip.key}`}
                >
                  <p className="text-xs leading-relaxed text-foreground">{tip.example}</p>
                </ChecklistInfoPopover>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      {canApproveBatch ? (
        <Card>
          <CardContent className="space-y-3 pt-6">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
              <label
                htmlFor="intake-accounting-period"
                className="text-xs font-medium text-foreground"
              >
                {t('accountingPeriodLabel')}
              </label>
              <Input
                id="intake-accounting-period"
                type="month"
                value={accountingPeriod}
                onChange={(e) => setAccountingPeriod(e.target.value)}
                className="min-h-11 w-full sm:w-44"
                data-testid="intake-accounting-period-input"
              />
            </div>
            <div
              role="button"
              tabIndex={0}
              aria-label={t('dropzoneAria')}
              data-testid="universal-intake-dropzone"
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.keyCode !== 229 && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={
                dragging
                  ? 'flex min-h-36 cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-primary bg-muted/60 p-6 text-center transition-colors'
                  : 'flex min-h-36 cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-border bg-card p-6 text-center transition-colors hover:border-primary/60'
              }
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={UNIVERSAL_ACCEPT}
                className="hidden"
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  void handleFiles(picked);
                }}
              />
              {uploadProgress ? (
                <div className="flex items-center gap-2 text-sm text-foreground" aria-hidden="true">
                  <Spinner />{' '}
                  <span>
                    {t('uploadingFiles', {
                      completed: String(uploadProgress.completed),
                      total: String(uploadProgress.total),
                    })}
                  </span>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">{t('dropzoneTitle')}</p>
                  <p className="text-xs text-subtle-foreground">{t('dropzoneHint')}</p>
                </div>
              )}
            </div>
            {uploadProgress ? (
              <div role="status" aria-live="polite" className="sr-only">
                {t('uploadingFiles', {
                  completed: String(uploadProgress.completed),
                  total: String(uploadProgress.total),
                })}
              </div>
            ) : null}
            {uploadError ? (
              <div className="mt-3">
                <ErrorText>{uploadError}</ErrorText>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : isReadOnlyViewer ? (
        <Card>
          <CardContent className="py-4">
            <p className="text-xs text-muted-foreground" role="status" data-testid="intake-readonly-notice">
              {t('readOnlyNotice')}
            </p>
          </CardContent>
        </Card>
      ) : null}

      {selectedBatchId && cleanHighCount > 0 && canApproveBatch ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t('cleanGroupTitle', { count: String(cleanHighCount) })}
              </p>
              <p className="text-xs text-subtle-foreground">{t('cleanGroupHint')}</p>
            </div>
            {needsSpotCheck ? (
              <Button
                ref={approveTriggerRef}
                type="button"
                className="min-h-11"
                loading={approveBatchMutation.isPending}
                disabled={approveBatchMutation.isPending || cleanHighIds.length === 0}
                data-testid="approve-clean-batch-btn"
                onClick={openBatchApprove}
              >
                {t('approveCleanGroup', { count: String(Math.min(cleanHighCount, MAX_APPROVE_BATCH_ITEMS)) })}
              </Button>
            ) : (
              <ConfirmDialog
                open={singleApproveOpen}
                disabled={approveBatchMutation.isPending || cleanHighIds.length === 0}
                onOpenChange={(nextOpen) => {
                  setSingleApproveOpen(nextOpen);
                  setApproveSnapshotIds(nextOpen ? cleanHighIds : null);
                }}
                title={t('approveConfirmTitle', { count: String(confirmApproveCount) })}
                description={t('approveConfirmDesc', { count: String(confirmApproveCount) })}
                confirm={t('approveConfirmBtn', { count: String(confirmApproveCount) })}
                render={
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={approveBatchMutation.isPending}
                    disabled={approveBatchMutation.isPending || cleanHighIds.length === 0}
                    data-testid="approve-clean-batch-btn"
                  />
                }
                onConfirm={() => {
                  const ids = approveSnapshotIds ?? cleanHighIds;
                  if (
                    !approveBatchMutation.isPending &&
                    ids.length > 0 &&
                    !requiresBatchSpotCheck(ids.length)
                  ) {
                    approveBatchMutation.mutate({ batchId: selectedBatchId, itemIds: ids });
                  }
                }}
              >
                {t('approveCleanGroup', { count: String(Math.min(cleanHighCount, MAX_APPROVE_BATCH_ITEMS)) })}
              </ConfirmDialog>
            )}
          </CardContent>
        </Card>
      ) : null}

      <PeriodMismatchQueue
        items={items}
        lockedThrough={lockedThrough}
        lockStateLoaded={lockStateLoaded}
        canMove={canApproveBatch}
        pendingItemId={movePeriodMutation.isPending ? (movePeriodMutation.variables?.itemId ?? null) : null}
        batchKey={`${legalEntityId ?? 'default'}:${selectedBatchId ?? 'none'}`}
        onMovePeriod={async (input) => {
          if (!canApproveBatch || movePeriodMutation.isPending) return;
          await movePeriodMutation.mutateAsync(input).catch(() => undefined);
        }}
        onPreviewItem={(item) => setPreviewItem(item)}
      />

      <Card>
        <CardHeader className="space-y-1">
          <CardTitle>{t('queueTitle')}</CardTitle>
          <p className="hidden text-xs text-subtle-foreground sm:block">
            {canApproveBatch ? t('shortcuts.inlineHint') : t('shortcuts.inlineHintReadOnly')}
          </p>
        </CardHeader>
        <CardContent>
          {batchDetailQuery.isError ? (
            <LoadError error={batchDetailQuery.error} refetch={() => void batchDetailQuery.refetch()} />
          ) : batchDetailQuery.isLoading ? (
            <TableSkeleton rows={4} columns={5} />
          ) : items.length === 0 ? (
            <Empty title={t('emptyQueueTitle')} hint={t('emptyQueueHint')} />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('colFilename')}</TableHead>
                    <TableHead>{t('colTargetKind')}</TableHead>
                    <TableHead>{t('colTier')}</TableHead>
                    <TableHead>{t('colConfidence')}</TableHead>
                    <TableHead>{t('colStatus')}</TableHead>
                    <TableHead className="text-right">{t('colActions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => {
                    const isEditing = editingItemId === item.id;
                    const mismatchBadge = getMismatchBadgeKind(item, lockedThrough, lockStateLoaded);
                    return (
                      <TableRow key={item.id} {...getRowProps(item.id)}>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="min-w-0 break-words font-medium text-foreground">{item.filename}</span>
                            {mismatchBadge ? (
                              <Badge
                                variant={
                                  mismatchBadge === 'period_mismatch_locked'
                                    ? 'destructive'
                                    : mismatchBadge === 'period_mismatch_ambiguous'
                                      ? 'warning'
                                      : 'brand'
                                }
                                className="h-auto max-w-full whitespace-normal py-0.5 text-left"
                              >
                                {mismatchBadge === 'period_mismatch_locked'
                                  ? t('periodMismatch.badges.locked')
                                  : mismatchBadge === 'period_mismatch_ambiguous'
                                    ? t('periodMismatch.badges.ambiguous')
                                    : t('periodMismatch.badges.mismatch')}
                              </Badge>
                            ) : null}
                          </div>
                          {item.reason ? <div className="text-xs text-subtle-foreground">{item.reason}</div> : null}
                        </TableCell>
                        <TableCell>
                          {isEditing ? (
                            <div
                              className="space-y-2 py-1"
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.stopPropagation();
                                  setEditingItemId(null);
                                }
                              }}
                            >
                              <NativeSelect
                                ref={editTargetSelectRef}
                                aria-label={t('colTargetKind')}
                                value={editTargetKind}
                                onChange={(e) => setEditTargetKind(e.target.value as IntakeRuleTargetKindContract)}
                                className="min-h-11 w-48"
                              >
                                {TARGET_KINDS.map((kind) => (
                                  <NativeSelectOption key={kind} value={kind}>
                                    {t(`targetKinds.${kind}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                              {canManageRules ? (
                                <>
                                  <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                                    <Checkbox
                                      checked={teachRule}
                                      onCheckedChange={(checked) => setTeachRule(checked === true)}
                                    />
                                    <span>{t('teachRuleLabel')}</span>
                                  </label>
                                  {teachRule ? (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <NativeSelect
                                        aria-label={t('colMatchKind')}
                                        value={teachMatchKind}
                                        onChange={(e) => setTeachMatchKind(e.target.value as IntakeRuleMatchKindContract)}
                                        className="min-h-11 w-40"
                                      >
                                        <NativeSelectOption value="filename_keyword">
                                          {t('matchKinds.filename_keyword')}
                                        </NativeSelectOption>
                                        <NativeSelectOption value="header_keyword">
                                          {t('matchKinds.header_keyword')}
                                        </NativeSelectOption>
                                        <NativeSelectOption value="tax_code">
                                          {t('matchKinds.tax_code')}
                                        </NativeSelectOption>
                                      </NativeSelect>
                                      <Input
                                        aria-label={t('teachMatchPlaceholder')}
                                        value={teachMatchText}
                                        onChange={(e) => setTeachMatchText(e.target.value)}
                                        placeholder={t('teachMatchPlaceholder')}
                                        className="min-h-11 w-44"
                                      />
                                    </div>
                                  ) : null}
                                </>
                              ) : null}
                              <div className="flex gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  className="min-h-11"
                                  disabled={reclassifyMutation.isPending}
                                  onClick={() =>
                                    reclassifyMutation.mutate({
                                      itemId: item.id,
                                      targetKind: editTargetKind,
                                      ...(canManageRules && teachRule && teachMatchText.trim()
                                        ? { teachRule: { matchKind: teachMatchKind, matchText: teachMatchText.trim() } }
                                        : {}),
                                    })
                                  }
                                >
                                  {t('saveReclassify')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="min-h-11"
                                  onClick={() => setEditingItemId(null)}
                                >
                                  {t('cancelReclassify')}
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <Badge variant="outline">{t(`targetKinds.${item.targetKind}`)}</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary">{t(`tiers.${item.classifierTier}`)}</Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={confidenceBadgeVariant(item.confidenceTier)}>
                            {t(`confidence.${item.confidenceTier}`)}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={item.status === 'approved' ? 'success' : 'outline'}>
                            {t(`statuses.${item.status}`)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              onClick={() => setPreviewItem(item)}
                            >
                              {t('previewBtn')}
                            </Button>
                            {canApproveBatch && item.status !== 'approved' && !isEditing ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11"
                                onClick={() => startEditingItem(item)}
                              >
                                {t('reclassifyBtn')}
                              </Button>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('rulesTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {rulesQuery.isLoading ? (
            <TableSkeleton rows={2} columns={4} />
          ) : (rulesQuery.data?.length ?? 0) === 0 ? (
            <Empty title={t('emptyRulesTitle')} hint={t('emptyRulesHint')} />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('colMatchKind')}</TableHead>
                    <TableHead>{t('colMatchText')}</TableHead>
                    <TableHead>{t('colTargetKind')}</TableHead>
                    {canManageRules ? <TableHead className="text-right">{t('colActions')}</TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(rulesQuery.data ?? []).map((rule) => (
                    <TableRow key={rule.id}>
                      <TableCell>{t(`matchKinds.${rule.matchKind}`)}</TableCell>
                      <TableCell>
                        <CodeText>{rule.matchText}</CodeText>
                      </TableCell>
                      <TableCell>{t(`targetKinds.${rule.targetKind}`)}</TableCell>
                      {canManageRules ? (
                        <TableCell className="text-right">
                          <ConfirmDialog
                            destructive
                            disabled={deleteRuleMutation.isPending}
                            title={t('deleteRuleConfirmTitle')}
                            description={t('deleteRuleConfirmDesc', { matchText: rule.matchText })}
                            confirm={t('deleteRuleConfirmBtn')}
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11"
                                loading={deleteRuleMutation.isPending && deleteRuleMutation.variables === rule.id}
                                disabled={deleteRuleMutation.isPending}
                                data-testid={`delete-rule-btn-${rule.id}`}
                              />
                            }
                            onConfirm={() => {
                              if (!deleteRuleMutation.isPending) {
                                deleteRuleMutation.mutate(rule.id);
                              }
                            }}
                          >
                            {t('deleteRuleBtn')}
                          </ConfirmDialog>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <XmlPreviewDrawer
        open={Boolean(previewItem)}
        onClose={() => setPreviewItem(null)}
        fileId={previewItem?.fileId ?? null}
        filename={previewItem?.filename ?? ''}
        contentType={previewItem?.contentType ?? ''}
        extractedPreview={previewItem?.extractedPreview ?? null}
        legalEntityId={legalEntityId}
      />

      <SpotCheckConfirmDialog
        open={spotCheckSnapshot !== null && spotCheckSnapshot.batchId === selectedBatchId}
        onOpenChange={(next) => {
          if (!next) setSpotCheckSnapshot(null);
        }}
        items={spotCheckSnapshot?.items ?? []}
        pending={approveBatchMutation.isPending}
        finalFocus={() => (approveTriggerRef.current?.isConnected ? approveTriggerRef.current : true)}
        onConfirm={({ itemIds, spotCheck }) => {
          if (
            spotCheckSnapshot &&
            spotCheckSnapshot.batchId === selectedBatchId &&
            !approveBatchMutation.isPending &&
            itemIds.length > 0
          ) {
            approveBatchMutation.mutate({ batchId: spotCheckSnapshot.batchId, itemIds, spotCheck });
          }
        }}
      />

      <ShortcutLegendDialog
        open={legendOpen}
        onOpenChange={setLegendOpen}
        shortcuts={intakeShortcutEntries}
        finalFocus={() => (legendTriggerRef.current?.isConnected ? legendTriggerRef.current : true)}
      />
    </div>
  );
}
