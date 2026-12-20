// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Task Execution Detail Sheet & Field Photo Capture UI (Wave 35C Slice 1, issue #10804).
// Supports checklist 1-tap toggle and inline add (1..300 chars, max 50) with HTTP 409 conflict reload,
// quick due-date chips + status chips, offline fallback, field photo capture & offline queue controls,
// and server attachments list with confirmed delete. Works 100% with AI off.

import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  deviceReceiptMedia,
  type CapturedReceiptAsset,
  type PickReceiptResult,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { formatFileSize } from '../capture/validation.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { CachedTaskStatus } from './projects-cache.ts';
import {
  SELECTABLE_TASK_STATUSES,
  taskStatusLabelKey,
  taskStatusTone,
} from './projects-model.ts';
import {
  MAX_QUEUED_TASK_PHOTOS,
  MAX_TASK_PHOTO_AUTO_RETRIES,
  type QueuedTaskPhotoItem,
} from './photo-queue.ts';
import type { EnqueueTaskPhotoControllerResult } from './task-photo-uploader.ts';
import {
  TASK_DETAIL_CHECKLIST_MAX_STEPS,
  TASK_DETAIL_CHECKLIST_STEP_MAX_LEN,
  computeQuickDueDates,
  countChecklistProgress,
  extractDueYmd,
  validateChecklistStepText,
  validateDueDateYmd,
  type TaskAttachmentItem,
  type TaskDetailData,
} from './task-detail-model.ts';

export interface TaskDetailSheetProps {
  locale: Locale;
  todayIso: string;
  timeZone: string;
  projectName: string;
  detail: TaskDetailData | null;
  loading: boolean;
  refreshing: boolean;
  errorText: string | null;
  needsMfa?: boolean | undefined;
  verifyingMfa?: boolean | undefined;
  mfaFeedback?: string | null | undefined;
  onVerifyMfa?: (() => void) | undefined;
  isOfflineOrReadOnly: boolean;
  canWrite: boolean;
  canQueueOfflinePhotos: boolean;
  revisionConflict: boolean;
  savingChecklist: boolean;
  savingDue: boolean;
  savingStatus: boolean;
  deletingAttachmentId: string | null;
  syncingPhotos: boolean;
  queuedPhotos: readonly QueuedTaskPhotoItem[];
  feedback: TeamworkFeedbackBanner | null;
  mediaPort?: ReceiptMediaPort | undefined;
  onBack: () => void;
  onReload: () => void;
  onToggleChecklistStep: (index: number) => void;
  onAddChecklistStep: (text: string) => Promise<boolean>;
  onChangeDueYmd: (ymd: string | null) => Promise<boolean>;
  onChangeStatus: (status: CachedTaskStatus) => void;
  onCapturePhoto: (asset: CapturedReceiptAsset) => Promise<EnqueueTaskPhotoControllerResult>;
  onRetryQueuedPhoto: (itemId: string) => void;
  onRemoveQueuedPhoto: (itemId: string) => void;
  onSyncPhotosNow: () => void;
  onDeleteAttachment: (attachment: TaskAttachmentItem) => void;
}

function photoStatusLabel(status: QueuedTaskPhotoItem['status']): string {
  if (status === 'uploading') return t('teamwork.photoQueue.statusUploading');
  if (status === 'failed') return t('teamwork.photoQueue.statusFailed');
  return t('teamwork.photoQueue.statusQueued');
}

function photoStatusTone(status: QueuedTaskPhotoItem['status']): 'info' | 'warn' | 'danger' {
  if (status === 'uploading') return 'info';
  if (status === 'failed') return 'danger';
  return 'warn';
}

function photoErrorReasonText(
  reason: Extract<EnqueueTaskPhotoControllerResult, { ok: false }>['reason'],
): string {
  switch (reason) {
    case 'empty':
      return t('teamwork.photoQueue.errorEmpty');
    case 'too_large':
      return t('teamwork.photoQueue.errorTooLarge');
    case 'unsupported_type':
      return t('teamwork.photoQueue.errorUnsupportedType');
    case 'queue_full':
      return t('teamwork.photoQueue.errorQueueFull', { max: String(MAX_QUEUED_TASK_PHOTOS) });
    case 'invalid_scope':
      return t('teamwork.photoQueue.feedbackSyncScopeRequired');
    case 'invalid_source':
      return t('teamwork.photoQueue.errorInvalidSource');
    default:
      return t('teamwork.photoQueue.errorStorageFailed');
  }
}

export function TaskDetailSheet(props: TaskDetailSheetProps) {
  const {
    locale,
    todayIso,
    timeZone,
    projectName,
    detail,
    loading,
    refreshing,
    errorText,
    needsMfa = false,
    verifyingMfa = false,
    mfaFeedback = null,
    onVerifyMfa,
    isOfflineOrReadOnly,
    canWrite,
    canQueueOfflinePhotos,
    revisionConflict,
    savingChecklist,
    savingDue,
    savingStatus,
    deletingAttachmentId,
    syncingPhotos,
    queuedPhotos,
    feedback,
    mediaPort = deviceReceiptMedia,
    onBack,
    onReload,
    onToggleChecklistStep,
    onAddChecklistStep,
    onChangeDueYmd,
    onChangeStatus,
    onCapturePhoto,
    onRetryQueuedPhoto,
    onRemoveQueuedPhoto,
    onSyncPhotosNow,
    onDeleteAttachment,
  } = props;

  const palette = usePalette();
  const [newStepDraft, setNewStepDraft] = useState('');
  const [stepValidationError, setStepValidationError] = useState<string | null>(null);
  const [customDueDraft, setCustomDueDraft] = useState('');
  const [dueValidationError, setDueValidationError] = useState<string | null>(null);
  const [capturingPhoto, setCapturingPhoto] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);

  const currentDueYmd = useMemo(
    () => extractDueYmd(detail?.due ?? null, timeZone),
    [detail?.due, timeZone],
  );
  const quickDueDates = useMemo(() => computeQuickDueDates(todayIso), [todayIso]);

  useEffect(() => {
    setCustomDueDraft(currentDueYmd ?? '');
    setDueValidationError(null);
  }, [detail?.taskId, currentDueYmd]);

  useEffect(() => {
    setNewStepDraft('');
    setStepValidationError(null);
    setCaptureError(null);
  }, [detail?.taskId]);

  const checklist = detail?.checklist ?? [];
  const checklistProgress = useMemo(() => countChecklistProgress(checklist), [checklist]);
  const checklistAtLimit = checklist.length >= TASK_DETAIL_CHECKLIST_MAX_STEPS;
  const writesDisabled =
    isOfflineOrReadOnly ||
    !canWrite ||
    revisionConflict ||
    loading ||
    refreshing ||
    savingStatus ||
    Boolean(detail?.fromOfflineCache);
  const heading = detail
    ? detail.taskKey
      ? `[${detail.taskKey}] ${detail.title}`
      : detail.title
    : '';

  async function handleAddStepSubmit() {
    if (writesDisabled || savingChecklist || !detail) return;
    const validated = validateChecklistStepText(newStepDraft, checklist.length);
    if (!validated.ok) {
      const text =
        validated.reason === 'too_long'
          ? t('teamwork.taskDetail.checklistValidationTooLong', {
              max: String(validated.max ?? TASK_DETAIL_CHECKLIST_STEP_MAX_LEN),
            })
          : validated.reason === 'control_chars'
            ? t('teamwork.taskDetail.checklistValidationControlChars')
            : validated.reason === 'max_steps'
              ? t('teamwork.taskDetail.checklistValidationMaxSteps', {
                  max: String(validated.max ?? TASK_DETAIL_CHECKLIST_MAX_STEPS),
                })
              : t('teamwork.taskDetail.checklistValidationEmpty');
      setStepValidationError(text);
      return;
    }
    setStepValidationError(null);
    const saved = await onAddChecklistStep(validated.text);
    if (saved) {
      setNewStepDraft('');
    }
  }

  async function handleApplyCustomDue() {
    if (writesDisabled || savingDue || !detail) return;
    const validated = validateDueDateYmd(customDueDraft);
    if (!validated.ok) {
      setDueValidationError(t('teamwork.taskDetail.dueInvalidDate'));
      return;
    }
    setDueValidationError(null);
    await onChangeDueYmd(validated.ymd);
  }

  async function handlePickMedia(mode: 'camera' | 'library') {
    if (capturingPhoto || !canWrite) return;
    if (!canQueueOfflinePhotos) {
      setCaptureError(t('teamwork.photoQueue.feedbackSyncScopeRequired'));
      return;
    }
    setCapturingPhoto(true);
    setCaptureError(null);
    try {
      const picked: PickReceiptResult =
        mode === 'camera'
          ? await mediaPort.capturePhoto()
          : await mediaPort.pickImage();
      if (picked.status === 'cancelled') return;
      if (picked.status === 'permission-denied') {
        setCaptureError(t('teamwork.photoQueue.errorPermissionDenied'));
        return;
      }
      if (picked.status === 'unavailable') {
        setCaptureError(t('teamwork.photoQueue.errorUnavailable'));
        return;
      }
      if (picked.status === 'error') {
        setCaptureError(t('teamwork.photoQueue.errorCaptureFailed'));
        return;
      }
      const res = await onCapturePhoto(picked.asset);
      if (!res.ok) {
        setCaptureError(photoErrorReasonText(res.reason));
      }
    } catch {
      setCaptureError(t('teamwork.photoQueue.errorCaptureFailed'));
    } finally {
      setCapturingPhoto(false);
    }
  }

  function confirmDeleteAttachment(attachment: TaskAttachmentItem) {
    if (isOfflineOrReadOnly || !canWrite || deletingAttachmentId !== null) return;
    Alert.alert(
      t('teamwork.taskDetail.attachmentDeleteConfirmTitle'),
      t('teamwork.taskDetail.attachmentDeleteConfirmBody', { filename: attachment.filename }),
      [
        { text: t('teamwork.taskDetail.attachmentDeleteCancel'), style: 'cancel' },
        {
          text: t('teamwork.taskDetail.attachmentDeleteConfirmAction'),
          style: 'destructive',
          onPress: () => onDeleteAttachment(attachment),
        },
      ],
    );
  }

  const hasSyncableQueuedPhotos = queuedPhotos.some((item) => item.status === 'queued');

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onReload}
          tintColor={palette.primary}
        />
      }
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('teamwork.taskDetail.back')}
          accessibilityLabel={t('teamwork.taskDetail.back')}
          onPress={onBack}
        />
        {!isOfflineOrReadOnly ? (
          <SecondaryButton
            label={t('teamwork.refresh')}
            disabled={loading || refreshing}
            onPress={onReload}
          />
        ) : null}
      </View>

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body
            tone={
              feedback.tone === 'danger'
                ? 'danger'
                : feedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {feedback.text}
          </Body>
        </Banner>
      ) : null}

      {revisionConflict ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.taskDetail.conflictBanner')}</Body>
          <PrimaryButton
            label={t('teamwork.taskDetail.conflictReload')}
            disabled={isOfflineOrReadOnly || loading || refreshing}
            onPress={onReload}
          />
        </Banner>
      ) : null}

      {isOfflineOrReadOnly || (!loading && Boolean(detail?.fromOfflineCache)) ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.taskDetail.offlineBanner')}</Body>
        </Banner>
      ) : null}

      {loading && !detail ? (
        <View style={{ alignItems: 'center', paddingVertical: 28, gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('teamwork.taskDetail.loading')} />
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.taskDetail.loading')}
          </Text>
        </View>
      ) : errorText && !detail ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
          {needsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
          {needsMfa && onVerifyMfa ? (
            <PrimaryButton
              label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
              busy={verifyingMfa}
              onPress={onVerifyMfa}
            />
          ) : !isOfflineOrReadOnly ? (
            <PrimaryButton label={t('teamwork.refresh')} onPress={onReload} />
          ) : null}
        </Banner>
      ) : detail ? (
        <>
          {errorText ? (
            <Banner tone={needsMfa ? 'danger' : 'warn'}>
              <Body tone={needsMfa ? 'danger' : 'warning'}>{errorText}</Body>
              {needsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              {needsMfa && onVerifyMfa ? (
                <PrimaryButton
                  label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                  busy={verifyingMfa}
                  onPress={onVerifyMfa}
                />
              ) : null}
            </Banner>
          ) : null}

          {detail.checkedOut ? (
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.taskDetail.checkedOutBanner')}</Body>
            </Banner>
          ) : null}

          {/* Task overview card */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            {projectName ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{projectName}</Text>
            ) : null}
            <SectionHeading>{heading}</SectionHeading>

            <View style={styles.actionsRow}>
              <Badge
                label={t(taskStatusLabelKey(detail.status))}
                tone={taskStatusTone(detail.status)}
              />
              {checklistProgress.total > 0 ? (
                <Badge
                  label={t('teamwork.item.stepsProgress', {
                    done: String(checklistProgress.done),
                    total: String(checklistProgress.total),
                  })}
                  tone="info"
                />
              ) : null}
              {detail.tainted ? (
                <Badge label={t('teamwork.taskDetail.taintedBadge')} tone="warn" />
              ) : null}
            </View>

            <View style={styles.row}>
              {detail.assigneeName ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.projects.taskAssignee', { name: detail.assigneeName })}
                </Text>
              ) : null}
              <Text style={[styles.meta, { color: palette.muted }]}>
                {detail.due
                  ? t('teamwork.item.dueOn', { date: formatDateShort(detail.due, locale) })
                  : t('teamwork.taskDetail.dueNone')}
              </Text>
            </View>

            <View style={{ gap: 4, paddingTop: 4 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('teamwork.taskDetail.descriptionHeading')}
              </Text>
              {detail.description ? (
                <Body>{detail.description}</Body>
              ) : (
                <Body tone="muted">
                  {detail.fromOfflineCache
                    ? t('teamwork.taskDetail.offlineNoDetailsHint')
                    : t('teamwork.taskDetail.noDescription')}
                </Body>
              )}
            </View>
          </View>

          {/* Status chips */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.taskDetail.statusHeading')}</SectionHeading>
            <View style={styles.actionsRow}>
              {SELECTABLE_TASK_STATUSES.map((statusOption) => (
                <ChoiceChip
                  key={statusOption}
                  label={t(taskStatusLabelKey(statusOption))}
                  selected={detail.status === statusOption}
                  disabled={writesDisabled || savingChecklist || savingDue}
                  onPress={() => {
                    if (detail.status !== statusOption) {
                      onChangeStatus(statusOption);
                    }
                  }}
                />
              ))}
            </View>
            {isOfflineOrReadOnly && canWrite ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.taskDetail.offlineWriteHint')}
              </Text>
            ) : null}
          </View>

          {/* Quick due-date chips + custom YYYY-MM-DD */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.taskDetail.dueHeading')}</SectionHeading>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.taskDetail.dueToday')}
                selected={currentDueYmd === quickDueDates.today}
                disabled={writesDisabled || savingDue}
                onPress={() => void onChangeDueYmd(quickDueDates.today)}
              />
              <ChoiceChip
                label={t('teamwork.taskDetail.dueTomorrow')}
                selected={currentDueYmd === quickDueDates.tomorrow}
                disabled={writesDisabled || savingDue}
                onPress={() => void onChangeDueYmd(quickDueDates.tomorrow)}
              />
              <ChoiceChip
                label={t('teamwork.taskDetail.duePlus7')}
                selected={currentDueYmd === quickDueDates.plus7}
                disabled={writesDisabled || savingDue}
                onPress={() => void onChangeDueYmd(quickDueDates.plus7)}
              />
              <ChoiceChip
                label={t('teamwork.taskDetail.dueClear')}
                selected={currentDueYmd === null}
                disabled={writesDisabled || savingDue || currentDueYmd === null}
                onPress={() => void onChangeDueYmd(null)}
              />
            </View>

            {canWrite ? (
              <View style={{ gap: 8 }}>
                <View style={styles.row}>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        flex: 1,
                        minHeight: 48,
                        color: palette.text,
                        borderColor: dueValidationError ? palette.danger : palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                    value={customDueDraft}
                    onChangeText={(text) => {
                      setCustomDueDraft(text);
                      if (dueValidationError) setDueValidationError(null);
                    }}
                    placeholder={t('teamwork.taskDetail.dueCustomPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('teamwork.taskDetail.dueCustomA11y')}
                    autoCapitalize="none"
                    autoCorrect={false}
                    maxLength={10}
                    editable={!writesDisabled && !savingDue}
                  />
                  <SecondaryButton
                    label={t('teamwork.taskDetail.dueApply')}
                    busy={savingDue}
                    disabled={writesDisabled || savingDue || customDueDraft.trim().length === 0}
                    onPress={() => void handleApplyCustomDue()}
                  />
                </View>
                {dueValidationError ? <Body tone="danger">{dueValidationError}</Body> : null}
              </View>
            ) : null}
          </View>

          {/* Checklist 1-tap toggle & inline add */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>
              {t('teamwork.taskDetail.checklistHeading', {
                done: String(checklistProgress.done),
                total: String(checklistProgress.total),
              })}
            </SectionHeading>

            {checklist.length === 0 ? (
              <Body tone="muted">
                {detail.fromOfflineCache
                  ? t('teamwork.taskDetail.offlineNoDetailsHint')
                  : t('teamwork.taskDetail.checklistEmpty')}
              </Body>
            ) : (
              <View style={{ gap: 6 }}>
                {checklist.map((step, index) => {
                  const rowDisabled = writesDisabled || savingChecklist;
                  return (
                    <Pressable
                      key={String(index)}
                      accessibilityRole="checkbox"
                      accessibilityLabel={t('teamwork.taskDetail.checklistStepToggleA11y', {
                        text: step.text,
                      })}
                      accessibilityState={{ checked: step.done, disabled: rowDisabled }}
                      disabled={rowDisabled}
                      onPress={() => onToggleChecklistStep(index)}
                      style={{
                        minHeight: 48,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 12,
                        paddingVertical: 8,
                        paddingHorizontal: 10,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        opacity: rowDisabled ? 0.6 : 1,
                      }}
                    >
                      <View
                        style={[
                          styles.checkboxBox,
                          {
                            borderColor: step.done ? palette.primary : palette.border,
                            backgroundColor: step.done ? palette.primary : palette.surface,
                          },
                        ]}
                      >
                        {step.done ? (
                          <Text style={{ color: palette.primaryText, fontWeight: '700' }}>✓</Text>
                        ) : null}
                      </View>
                      <Text
                        style={[
                          styles.body,
                          {
                            flex: 1,
                            color: step.done ? palette.muted : palette.text,
                            textDecorationLine: step.done ? 'line-through' : 'none',
                          },
                        ]}
                      >
                        {step.text}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            {canWrite ? (
              checklistAtLimit ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.taskDetail.checklistMaxReachedHint', {
                    max: String(TASK_DETAIL_CHECKLIST_MAX_STEPS),
                  })}
                </Text>
              ) : (
                <View style={{ gap: 8, paddingTop: 4 }}>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        minHeight: 48,
                        color: palette.text,
                        borderColor: stepValidationError ? palette.danger : palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                    value={newStepDraft}
                    onChangeText={(text) => {
                      setNewStepDraft(text);
                      if (stepValidationError) setStepValidationError(null);
                    }}
                    placeholder={t('teamwork.taskDetail.checklistAddPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('teamwork.taskDetail.checklistAddA11y')}
                    maxLength={TASK_DETAIL_CHECKLIST_STEP_MAX_LEN}
                    editable={!writesDisabled && !savingChecklist}
                  />
                  {stepValidationError ? <Body tone="danger">{stepValidationError}</Body> : null}
                  <PrimaryButton
                    label={
                      savingChecklist
                        ? t('teamwork.taskDetail.checklistSaving')
                        : t('teamwork.taskDetail.checklistAddButton')
                    }
                    busy={savingChecklist}
                    disabled={
                      writesDisabled || savingChecklist || newStepDraft.trim().length === 0
                    }
                    onPress={() => void handleAddStepSubmit()}
                  />
                </View>
              )
            ) : null}
          </View>

          {/* Field photo capture & offline upload queue */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.photoQueue.heading')}</SectionHeading>
            <Body tone="muted">{t('teamwork.photoQueue.subtitle')}</Body>

            {canWrite ? (
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('teamwork.photoQueue.takePhoto')}
                  accessibilityLabel={t('teamwork.photoQueue.takePhotoA11y')}
                  busy={capturingPhoto}
                  disabled={capturingPhoto || !canQueueOfflinePhotos}
                  onPress={() => void handlePickMedia('camera')}
                />
                <SecondaryButton
                  label={t('teamwork.photoQueue.chooseFile')}
                  accessibilityLabel={t('teamwork.photoQueue.chooseFileA11y')}
                  disabled={capturingPhoto || !canQueueOfflinePhotos}
                  onPress={() => void handlePickMedia('library')}
                />
              </View>
            ) : null}

            {captureError ? (
              <Banner tone="danger">
                <Body tone="danger">{captureError}</Body>
              </Banner>
            ) : null}

            {queuedPhotos.length > 0 ? (
              <View style={{ gap: 8, paddingTop: 4 }}>
                <Banner tone="info">
                  <Body>
                    {t('teamwork.photoQueue.queuedBanner', { count: String(queuedPhotos.length) })}
                  </Body>
                  {!isOfflineOrReadOnly && hasSyncableQueuedPhotos ? (
                    <SecondaryButton
                      label={
                        syncingPhotos
                          ? t('teamwork.photoQueue.syncing')
                          : t('teamwork.photoQueue.syncNow')
                      }
                      busy={syncingPhotos}
                      disabled={syncingPhotos}
                      onPress={onSyncPhotosNow}
                    />
                  ) : null}
                </Banner>

                {queuedPhotos.map((item) => (
                  <View
                    key={item.id}
                    style={{
                      borderWidth: 1,
                      borderColor:
                        item.status === 'failed' ? palette.danger : palette.border,
                      borderRadius: 10,
                      padding: 12,
                      gap: 8,
                      backgroundColor: palette.background,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.text }]}>{item.filename}</Text>
                    <View style={styles.actionsRow}>
                      <Badge
                        label={photoStatusLabel(item.status)}
                        tone={photoStatusTone(item.status)}
                      />
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {formatFileSize(item.sizeBytes)}
                      </Text>
                      {item.attempts > 0 ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.photoQueue.attemptsHint', {
                            attempts: String(item.attempts),
                            max: String(MAX_TASK_PHOTO_AUTO_RETRIES),
                          })}
                        </Text>
                      ) : null}
                    </View>

                    {item.lastErrorCode === 'LOCAL_FILE_MISSING' ||
                    item.lastErrorCode === 'LOCAL_FILE_UNREADABLE' ? (
                      <Body tone="danger">{t('teamwork.photoQueue.errorLocalFileMissing')}</Body>
                    ) : item.lastErrorMessage ? (
                      <Body tone="danger">{item.lastErrorMessage}</Body>
                    ) : null}

                    <View style={styles.actionsRow}>
                      {item.status !== 'uploading' ? (
                        <SecondaryButton
                          label={t('teamwork.photoQueue.retry')}
                          accessibilityLabel={t('teamwork.photoQueue.retryA11y', {
                            filename: item.filename,
                          })}
                          disabled={
                            isOfflineOrReadOnly ||
                            item.lastErrorCode === 'LOCAL_FILE_MISSING' ||
                            item.lastErrorCode === 'LOCAL_FILE_UNREADABLE'
                          }
                          onPress={() => onRetryQueuedPhoto(item.id)}
                        />
                      ) : null}
                      {item.status !== 'uploading' ? (
                        <DangerButton
                          label={t('teamwork.photoQueue.remove')}
                          accessibilityLabel={t('teamwork.photoQueue.removeA11y', {
                            filename: item.filename,
                          })}
                          onPress={() => onRemoveQueuedPhoto(item.id)}
                        />
                      ) : null}
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Uploaded server attachments */}
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 12,
                gap: 8,
              }}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.taskDetail.attachmentsHeading', {
                  count: String(detail.attachments.length),
                })}
              </Text>

              {detail.attachmentsLoadFailed ? (
                <Banner tone="warn">
                  <Body tone="warning">{t('teamwork.taskDetail.attachmentsLoadFailed')}</Body>
                </Banner>
              ) : null}

              {detail.fromOfflineCache && detail.attachments.length === 0 ? (
                <Body tone="muted">{t('teamwork.taskDetail.attachmentsOfflineHint')}</Body>
              ) : detail.attachments.length === 0 ? (
                <Body tone="muted">{t('teamwork.taskDetail.attachmentsEmpty')}</Body>
              ) : (
                <View style={{ gap: 8 }}>
                  {detail.attachments.map((att) => {
                    const isDeleting = deletingAttachmentId === att.id;
                    return (
                      <View
                        key={att.id}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 12,
                          gap: 6,
                          backgroundColor: palette.background,
                        }}
                      >
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                          {att.filename}
                        </Text>
                        <View style={styles.row}>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {formatFileSize(att.sizeBytes)}
                          </Text>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {formatDateTimeShort(att.createdAt, locale)}
                          </Text>
                        </View>
                        {canWrite ? (
                          <View style={styles.actionsRow}>
                            <SecondaryButton
                              label={t('teamwork.taskDetail.attachmentDelete')}
                              accessibilityLabel={t('teamwork.taskDetail.attachmentDeleteA11y', {
                                filename: att.filename,
                              })}
                              busy={isDeleting}
                              disabled={isOfflineOrReadOnly || deletingAttachmentId !== null}
                              onPress={() => confirmDeleteAttachment(att)}
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          </View>
        </>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('teamwork.taskDetail.aiOffHint')}
      </Text>
    </ScrollView>
  );
}
