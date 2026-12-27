// SPDX-License-Identifier: AGPL-3.0-only
// Sticky/inline multi-select bulk action bar and human confirmation modal for Deals List View (#11030).
// Viewers can select deals and export formula-safe CSV; editors (owner/admin/member) can confirm bulk
// Move Stage (with optional Lost reason), Reassign Owner, or Set Close Date through crm.deal.bulk_update.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  DEAL_BULK_MAX,
  DEAL_LOST_REASON_MAX,
  type Deal,
  type DealBulkUpdate,
  type DealBulkUpdateResult,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { activePipelinesOf, activeStagesOf } from '../lib/pipelines.ts';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { buildDealsCsv, dealsCsvFilename, downloadDealsCsv } from '../lib/deal-csv-export.ts';
import { formatDate } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { DateInput } from './date-input.tsx';
import { refreshDeals, type Member } from './deal-form.tsx';
import { ErrorText, Field } from './ui.tsx';

type BulkActionKind = DealBulkUpdate['action'];

const UNASSIGNED_SENTINEL = '__unassigned__';
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface DealBulkBarProps {
  selectedDeals: readonly Deal[];
  cappedAtMax: boolean;
  canEdit: boolean;
  stages: readonly PipelineStage[];
  pipelines?: readonly SalesPipeline[] | undefined;
  members: readonly Member[];
  orgSlug?: string | undefined;
  hasCustomFields?: boolean | undefined;
  onClearSelection: () => void;
  onBulkSuccess?: ((result: DealBulkUpdateResult, action: BulkActionKind) => void) | undefined;
}

export function DealBulkBar({
  selectedDeals,
  cappedAtMax,
  canEdit,
  stages,
  pipelines = [],
  members,
  orgSlug,
  hasCustomFields = false,
  onClearSelection,
  onBulkSuccess,
}: DealBulkBarProps) {
  const t = useTranslations('deals');
  const tCf = useTranslations('crmCustomFields');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [modalAction, setModalAction] = useState<BulkActionKind | null>(null);
  const [targetStageId, setTargetStageId] = useState('');
  const [lostReason, setLostReason] = useState('');
  const [targetOwnerChoice, setTargetOwnerChoice] = useState('');
  const [targetCloseDate, setTargetCloseDate] = useState('');
  const [clearCloseDate, setClearCloseDate] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const currentOrgRef = useRef(orgSlug ?? '');
  const startedOrgRef = useRef(orgSlug ?? '');
  const activeActionRef = useRef<BulkActionKind | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const shouldFocusNoticeRef = useRef(false);

  const bulkMutation = useMutation(
    orpc.crm.deals.bulkUpdate.mutationOptions({
      onSuccess: (result) => {
        if (startedOrgRef.current !== currentOrgRef.current) return;
        const completedAction = activeActionRef.current;
        setModalAction(null);
        setLostReason('');
        onClearSelection();
        refreshDeals();
        const updated = result.updatedIds.length;
        const skipped = result.skippedIds.length;
        shouldFocusNoticeRef.current = true;
        if (updated === 0 && skipped > 0) {
          setNotice(t('bulk.resultAllSkipped', { skipped }));
        } else if (skipped > 0) {
          setNotice(t('bulk.resultWithSkipped', { updated, skipped }));
        } else {
          setNotice(t('bulk.resultUpdated', { updated }));
        }
        if (completedAction) {
          onBulkSuccess?.(result, completedAction);
        }
      },
    }),
  );

  const { reset: resetBulkMutation } = bulkMutation;
  useEffect(() => {
    const nextOrg = orgSlug ?? '';
    if (currentOrgRef.current !== nextOrg) {
      currentOrgRef.current = nextOrg;
      shouldFocusNoticeRef.current = false;
      resetBulkMutation();
      setModalAction(null);
      setNotice(null);
    }
  }, [orgSlug, resetBulkMutation]);

  useEffect(() => {
    if (shouldFocusNoticeRef.current && notice !== null && modalAction === null) {
      shouldFocusNoticeRef.current = false;
      noticeRef.current?.focus();
    }
  }, [notice, modalAction]);

  const openModal = (action: BulkActionKind) => {
    bulkMutation.reset();
    setNotice(null);
    setTargetStageId('');
    setLostReason('');
    setTargetOwnerChoice('');
    setTargetCloseDate('');
    setClearCloseDate(false);
    setModalAction(action);
  };

  const closeModal = () => {
    if (bulkMutation.isPending) return;
    bulkMutation.reset();
    setModalAction(null);
  };

  const count = selectedDeals.length;
  const activePipelines = activePipelinesOf(pipelines);
  const selectableStages = activeStagesOf(stages, pipelines);
  const selectedStage = selectableStages.find((s) => s.id === targetStageId) ?? null;
  const selectedStagePipeline =
    activePipelines.length >= 2 && selectedStage?.pipelineId
      ? (activePipelines.find((p) => p.id === selectedStage.pipelineId) ?? null)
      : null;
  const selectedStageTarget = selectedStage
    ? selectedStagePipeline
      ? `${selectedStagePipeline.name} · ${selectedStage.name}`
      : selectedStage.name
    : '';
  const selectedMember =
    targetOwnerChoice && targetOwnerChoice !== UNASSIGNED_SENTINEL
      ? (members.find((m) => m.userId === targetOwnerChoice) ?? null)
      : null;

  const targetOwnerLabel =
    targetOwnerChoice === UNASSIGNED_SENTINEL
      ? t('bulk.unassignedOwner')
      : selectedMember
        ? (selectedMember.displayName ?? selectedMember.email)
        : '';

  const canConfirm =
    count > 0 &&
    ((modalAction === 'move_stage' && selectedStage !== null) ||
      (modalAction === 'reassign_owner' && (targetOwnerChoice === UNASSIGNED_SENTINEL || selectedMember !== null)) ||
      (modalAction === 'set_close_date' && (clearCloseDate || ISO_DAY.test(targetCloseDate))));

  const handleConfirm = (e: FormEvent) => {
    e.preventDefault();
    if (!modalAction || !canConfirm || bulkMutation.isPending) return;
    const dealIds = selectedDeals.slice(0, DEAL_BULK_MAX).map((d) => d.id);
    startedOrgRef.current = currentOrgRef.current;
    activeActionRef.current = modalAction;

    if (modalAction === 'move_stage' && selectedStage) {
      const trimmedReason = lostReason.trim();
      bulkMutation.mutate({
        action: 'move_stage',
        dealIds,
        stageId: selectedStage.id,
        ...(selectedStage.kind === 'lost' && trimmedReason ? { lostReason: trimmedReason } : {}),
      });
      return;
    }

    if (modalAction === 'reassign_owner') {
      bulkMutation.mutate({
        action: 'reassign_owner',
        dealIds,
        ownerUserId: targetOwnerChoice === UNASSIGNED_SENTINEL ? null : targetOwnerChoice,
      });
      return;
    }

    if (modalAction === 'set_close_date') {
      bulkMutation.mutate({
        action: 'set_close_date',
        dealIds,
        expectedClose: clearCloseDate ? null : targetCloseDate,
      });
    }
  };

  const finishExportCsv = (
    customFieldsExport?: {
      definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'];
      byEntityId: Record<string, Record<string, string | boolean | null>>;
      yesLabel: string;
      noLabel: string;
    },
  ) => {
    const csv = buildDealsCsv(
      selectedDeals,
      stages,
      members,
      {
        headers: {
          title: t('bulk.csvHeaders.title'),
          party: t('bulk.csvHeaders.party'),
          stage: t('bulk.csvHeaders.stage'),
          status: t('bulk.csvHeaders.status'),
          amount: t('bulk.csvHeaders.amount'),
          currency: t('bulk.csvHeaders.currency'),
          expectedClose: t('bulk.csvHeaders.expectedClose'),
          owner: t('bulk.csvHeaders.owner'),
          lostReason: t('bulk.csvHeaders.lostReason'),
          closedAt: t('bulk.csvHeaders.closedAt'),
          createdAt: t('bulk.csvHeaders.createdAt'),
        },
        statusLabels: {
          open: t('bulk.csvStatus.open'),
          won: t('bulk.csvStatus.won'),
          lost: t('bulk.csvStatus.lost'),
        },
      },
      customFieldsExport,
    );
    downloadDealsCsv(dealsCsvFilename(orgSlug), csv);
    setNotice(t('bulk.exportedCsv', { count }));
  };

  const handleExportCsv = () => {
    if (count === 0) return;
    if (!hasCustomFields) {
      finishExportCsv();
      return;
    }
    void (async () => {
      let customFieldsExport:
        | {
            definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'];
            byEntityId: Record<string, Record<string, string | boolean | null>>;
            yesLabel: string;
            noLabel: string;
          }
        | undefined;
      try {
        const entityIds = selectedDeals.map((d) => d.id);
        const CHUNK = 500;
        let definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'] = [];
        const byEntityId: Record<string, Record<string, string | boolean | null>> = {};
        for (let i = 0; i < entityIds.length; i += CHUNK) {
          const batch = await client.crm.crmCustomFields.valuesBatch({
            entityType: 'deal',
            entityIds: entityIds.slice(i, i + CHUNK),
          });
          if (i === 0 && Array.isArray(batch?.definitions)) definitions = batch.definitions;
          if (definitions.length === 0) break;
          if (batch?.byEntityId && typeof batch.byEntityId === 'object') {
            Object.assign(byEntityId, batch.byEntityId);
          }
        }
        if (definitions.length > 0) {
          customFieldsExport = {
            definitions,
            byEntityId,
            yesLabel: tCf('detail.yes'),
            noLabel: tCf('detail.no'),
          };
        }
      } catch (err) {
        shouldFocusNoticeRef.current = true;
        setNotice(errorMessage(err));
        return;
      }
      finishExportCsv(customFieldsExport);
    })();
  };

  if (count === 0 && notice === null) return null;

  return (
    <>
      {notice !== null && (
        <div
          ref={noticeRef}
          tabIndex={-1}
          role="status"
          aria-live="polite"
          data-testid="deal-bulk-notice"
          className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground outline-none"
        >
          <span>{notice}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            aria-label={t('bulk.dismissNotice')}
            onClick={() => setNotice(null)}
          >
            {common('close')}
          </Button>
        </div>
      )}

      {count > 0 && (
        <div
          role="region"
          aria-label={t('bulk.barAria')}
          data-testid="deal-bulk-bar"
          className="sticky top-2 z-20 mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/95 px-3 py-2 shadow-sm backdrop-blur"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="secondary" data-testid="deal-bulk-selected-count">
              {t('bulk.selectedCount', { count })}
            </Badge>
            {cappedAtMax && (
              <span className="text-xs text-muted-foreground" data-testid="deal-bulk-cap-indicator">
                {t('bulk.cappedAtMax', { max: DEAL_BULK_MAX })}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {canEdit && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="deal-bulk-move-stage-btn"
                  disabled={bulkMutation.isPending}
                  onClick={() => openModal('move_stage')}
                >
                  {t('bulk.moveStage')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="deal-bulk-reassign-owner-btn"
                  disabled={bulkMutation.isPending}
                  onClick={() => openModal('reassign_owner')}
                >
                  {t('bulk.reassignOwner')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="deal-bulk-set-close-date-btn"
                  disabled={bulkMutation.isPending}
                  onClick={() => openModal('set_close_date')}
                >
                  {t('bulk.setCloseDate')}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              data-testid="deal-bulk-export-csv-btn"
              disabled={bulkMutation.isPending}
              onClick={handleExportCsv}
            >
              {t('bulk.exportCsv')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              data-testid="deal-bulk-clear-btn"
              disabled={bulkMutation.isPending}
              onClick={() => {
                setNotice(null);
                onClearSelection();
              }}
            >
              {t('bulk.clearSelection')}
            </Button>
          </div>
        </div>
      )}

      <Dialog
        open={modalAction !== null}
        onOpenChange={(open) => {
          if (!open) closeModal();
        }}
      >
        {modalAction !== null && (
          <DialogContent closeLabel={common('close')} data-testid="deal-bulk-confirm-dialog">
            <DialogHeader>
              <DialogTitle>{t(`bulk.modalTitle.${modalAction}`)}</DialogTitle>
              <DialogDescription>{t(`bulk.modalDescription.${modalAction}`)}</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleConfirm} className="space-y-4">
              {modalAction === 'move_stage' && (
                <div className="space-y-3">
                  <Field label={t('bulk.stageLabel')}>
                    {(control) => (
                      <NativeSelect
                        {...control}
                        value={targetStageId}
                        disabled={bulkMutation.isPending}
                        data-testid="deal-bulk-stage-select"
                        onChange={(e) => {
                          setTargetStageId(e.target.value);
                          setLostReason('');
                        }}
                      >
                        <option value="">{t('bulk.stagePlaceholder')}</option>
                        {(() => {
                          const hasTagged = selectableStages.some((s) => Boolean(s.pipelineId));
                          if (activePipelines.length >= 2 && hasTagged) {
                            return activePipelines.map((pipeline) => {
                              const groupStages = selectableStages.filter((s) => s.pipelineId === pipeline.id);
                              if (groupStages.length === 0) return null;
                              return (
                                <optgroup key={pipeline.id} label={pipeline.name}>
                                  {groupStages.map((stage) => (
                                    <option key={stage.id} value={stage.id}>
                                      {stage.name}
                                    </option>
                                  ))}
                                </optgroup>
                              );
                            });
                          }
                          return selectableStages.map((stage) => (
                            <option key={stage.id} value={stage.id}>
                              {stage.name}
                            </option>
                          ));
                        })()}
                      </NativeSelect>
                    )}
                  </Field>
                  {selectedStage?.kind === 'lost' && (
                    <Field label={t('lostReasonLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          maxLength={DEAL_LOST_REASON_MAX}
                          value={lostReason}
                          disabled={bulkMutation.isPending}
                          data-testid="deal-bulk-lost-reason-input"
                          onChange={(e) => setLostReason(e.target.value)}
                        />
                      )}
                    </Field>
                  )}
                </div>
              )}

              {modalAction === 'reassign_owner' && (
                <Field label={t('bulk.ownerLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={targetOwnerChoice}
                      disabled={bulkMutation.isPending}
                      data-testid="deal-bulk-owner-select"
                      onChange={(e) => setTargetOwnerChoice(e.target.value)}
                    >
                      <option value="">{t('bulk.ownerPlaceholder')}</option>
                      <option value={UNASSIGNED_SENTINEL}>{t('bulk.unassignedOwner')}</option>
                      {members.map((member) => (
                        <option key={member.userId} value={member.userId}>
                          {member.displayName ?? member.email}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              )}

              {modalAction === 'set_close_date' && (
                <div className="space-y-3">
                  <Field label={t('bulk.closeDateLabel')}>
                    {(control) => (
                      <DateInput
                        {...control}
                        value={targetCloseDate}
                        disabled={clearCloseDate || bulkMutation.isPending}
                        data-testid="deal-bulk-close-date-input"
                        onChange={(next) => setTargetCloseDate(next)}
                      />
                    )}
                  </Field>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={clearCloseDate}
                      disabled={bulkMutation.isPending}
                      data-testid="deal-bulk-clear-date-checkbox"
                      onCheckedChange={(checked) => {
                        const isClear = checked === true;
                        setClearCloseDate(isClear);
                        if (isClear) setTargetCloseDate('');
                      }}
                    />
                    <span>{t('bulk.clearCloseDate')}</span>
                  </label>
                </div>
              )}

              {canConfirm && (
                <div
                  data-testid="deal-bulk-confirm-summary"
                  className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
                >
                  {modalAction === 'move_stage' && selectedStage
                    ? t('bulk.confirmSummary.move_stage', { count, target: selectedStageTarget })
                    : modalAction === 'reassign_owner'
                      ? t('bulk.confirmSummary.reassign_owner', { count, target: targetOwnerLabel })
                      : clearCloseDate
                        ? t('bulk.confirmSummary.clear_close_date', { count })
                        : t('bulk.confirmSummary.set_close_date', {
                            count,
                            target: formatDate(targetCloseDate, locale),
                          })}
                </div>
              )}

              {bulkMutation.error !== null && <ErrorText>{errorMessage(bulkMutation.error)}</ErrorText>}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={bulkMutation.isPending}
                  onClick={closeModal}
                >
                  {common('cancel')}
                </Button>
                <Button
                  type="submit"
                  className={PHONE_TARGET}
                  data-testid="deal-bulk-confirm-btn"
                  loading={bulkMutation.isPending}
                  disabled={!canConfirm || bulkMutation.isPending}
                >
                  {bulkMutation.isPending ? t('bulk.updating') : t('bulk.confirmButton', { count })}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
