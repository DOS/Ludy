// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting labels card: inspect plain-text labels and allow recorders to add/remove labels
// with contract-aligned validation, org quick-pick chips, and list cache sync (issue #9610, Refs #4889).

import { type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  addMeetingLabel,
  loadMeetingLabels,
  removeMeetingLabel,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canManageMeetingLabels,
  canViewMeetingLabels,
  cleanMeetingLabelText,
  collectKnownOrgLabels,
  hasDuplicateMeetingLabel,
  MEETING_LABEL_LENGTH_MAX,
  MEETING_LABELS_MAX,
  meetingLabelProblemKey,
  safeMeetingErrorKey,
  updateMeetingLabelsInCaches,
  validateMeetingLabel,
  type MeetingLabelItem,
  type MeetingListItem,
} from './model.ts';

export interface MeetingLabelsCardProps {
  meetingId: string;
  initialLabels?: readonly string[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onRefreshMeeting: () => Promise<boolean>;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

interface LatestMeetingLabelsContext {
  isReadOnly: boolean;
  canManage: boolean;
  actionsDisabled: boolean;
  hasLiveLabels: boolean;
  isSameTenantEpoch: (activeScope: string, startEpoch: number) => boolean;
  handleExecuteRemoveLabel: (
    item: MeetingLabelItem,
    activeScope: string,
    startEpoch: number,
  ) => Promise<void>;
}

export function MeetingLabelsCard(props: MeetingLabelsCardProps) {
  const {
    meetingId,
    initialLabels = [],
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onRefreshMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [draftText, setDraftText] = useState('');
  const [addingLabel, setAddingLabel] = useState(false);
  const [removingLabelId, setRemovingLabelId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const alertOpenRef = useRef(false);
  const alertSeqRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const staleRefetchErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const latestRef = useRef<LatestMeetingLabelsContext | null>(null);

  const canView = canViewMeetingLabels({ role });
  const canManage = canManageMeetingLabels({ isRecorder, role, isReadOnly: false });

  function resetTransientState() {
    requestSeqRef.current += 1;
    alertSeqRef.current += 1;
    actingRef.current = false;
    alertOpenRef.current = false;
    if (!mountedRef.current) return;
    setDraftText('');
    setAddingLabel(false);
    setRemovingLabelId(null);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      alertSeqRef.current += 1;
      actingRef.current = false;
      alertOpenRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleRefetchErrRef.current = null;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    if (isReadOnly || !canManage) {
      resetTransientState();
    }
  }, [isReadOnly, canManage]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid) {
        resetTransientState();
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null | undefined;
  }): string {
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const labelsQueryKey = useMemo(
    () => ['meetings', 'labels', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const labelsQuery = useQuery<MeetingLabelItem[], QueryReasonError>({
    queryKey: labelsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingLabels(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, role },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!labelsQuery.isError) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      staleRefetchErrRef.current = null;
      return;
    }
    const err = labelsQuery.error;
    if (!err || isReadOnly) return;
    if (err.message === 'stale-session') {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillActiveForScope =
        canView &&
        hasLiveDetail &&
        !labelsQuery.isFetching &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (stillActiveForScope && err !== staleRefetchErrRef.current) {
        staleRefetchErrRef.current = err;
        void labelsQuery.refetch();
      }
      return;
    }
    if ((err.reason === 'module-disabled' || err.reason === 'auth') && err !== revokedErrRef.current) {
      revokedErrRef.current = err;
      onScopeRevoked();
    } else if (err.reason === 'not-found' && err !== notFoundErrRef.current) {
      notFoundErrRef.current = err;
      onMeetingNotFound();
    }
  }, [
    labelsQuery.isError,
    labelsQuery.error,
    labelsQuery.isFetching,
    labelsQuery.refetch,
    canView,
    hasLiveDetail,
    isReadOnly,
    serverUrl,
    orgSlug,
    userId,
    onScopeRevoked,
    onMeetingNotFound,
  ]);

  const liveLabels = labelsQuery.data;
  const displayLabels = useMemo<MeetingLabelItem[]>(() => {
    if (liveLabels) return liveLabels;
    return initialLabels
      .map((label, idx) => ({ id: `cached-${idx}`, label: cleanMeetingLabelText(label) }))
      .filter((entry) => entry.label.length > 0)
      .slice(0, MEETING_LABELS_MAX);
  }, [liveLabels, initialLabels]);

  const orgQuickPickLabels = useMemo(() => {
    if (!canManage || isReadOnly) return [];
    const listQueries = qc.getQueriesData<InfiniteData<MeetingListItem[]>>({
      queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''],
    });
    const meetings: MeetingListItem[] = [];
    const seenMeetingIds = new Set<string>();
    for (const [, data] of listQueries) {
      if (!data || !Array.isArray(data.pages)) continue;
      for (const page of data.pages) {
        if (!Array.isArray(page)) continue;
        for (const item of page) {
          if (!item || seenMeetingIds.has(item.id)) continue;
          seenMeetingIds.add(item.id);
          meetings.push(item);
        }
      }
    }
    return collectKnownOrgLabels({
      meetings,
      currentLabels: displayLabels,
    });
  }, [canManage, isReadOnly, qc, serverUrl, orgSlug, userId, displayLabels]);

  const atLimit = displayLabels.length >= MEETING_LABELS_MAX;
  const trimmedDraft = draftText.trim();
  const validationProblem = trimmedDraft.length === 0 ? null : validateMeetingLabel(draftText);
  const isDuplicateDraft =
    trimmedDraft.length > 0 &&
    validationProblem === null &&
    hasDuplicateMeetingLabel(displayLabels, draftText);

  const anyBusy = addingLabel || removingLabelId !== null;
  const actionsDisabled =
    isReadOnly ||
    isDetailPending ||
    !hasLiveDetail ||
    (canView && (labelsQuery.isPending || !liveLabels));

  async function syncCachesAfterLabelMutation(
    startEpoch: number,
    nextLabels: readonly MeetingLabelItem[],
  ): Promise<void> {
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    qc.setQueryData<MeetingLabelItem[]>(labelsQueryKey, [...nextLabels]);
    updateMeetingLabelsInCaches(qc, {
      serverUrl,
      orgSlug,
      userId,
      meetingId,
      labels: nextLabels.map((item) => item.label),
    });
    await Promise.allSettled([
      qc.invalidateQueries({ queryKey: labelsQueryKey, exact: true }),
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] }),
      Promise.resolve().then(() => onRefreshMeeting()),
    ]);
  }

  async function handleAddLabel(rawLabel: string, options?: { clearDraft?: boolean }) {
    const clearDraft = options?.clearDraft ?? false;
    if (!mountedRef.current || actingRef.current || anyBusy || actionsDisabled || !canManage) return;
    const problem = validateMeetingLabel(rawLabel);
    if (problem !== null) {
      setFeedback({
        tone: 'danger',
        text: t(meetingLabelProblemKey(problem), { max: String(MEETING_LABEL_LENGTH_MAX) }),
      });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++requestSeqRef.current;
    const existing = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? liveLabels ?? [];
    actingRef.current = true;
    setAddingLabel(true);
    setFeedback(null);

    try {
      const outcome = await addMeetingLabel(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          label: rawLabel,
          existingLabels: existing,
          isRecorder,
          role,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
      const nextLabels: MeetingLabelItem[] = latest.some(
        (item) => item.id === outcome.value.labelId,
      )
        ? latest
        : [...latest, { id: outcome.value.labelId, label: outcome.value.label }].slice(
            0,
            MEETING_LABELS_MAX,
          );

      await syncCachesAfterLabelMutation(startEpoch, nextLabels);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (clearDraft) {
        setDraftText((prev) => (prev === rawLabel ? '' : prev));
      }
      setFeedback({
        tone: 'info',
        text: outcome.value.created
          ? t('meetings.detail.labels.addedSuccess', { label: outcome.value.label })
          : t('meetings.detail.labels.duplicateNotice', { label: outcome.value.label }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAddingLabel(false);
        }
      }
    }
  }

  async function handleExecuteRemoveLabel(
    item: MeetingLabelItem,
    activeScope: string,
    startEpoch: number,
  ) {
    if (
      !mountedRef.current ||
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canManage
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    const existing = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? liveLabels ?? [];
    actingRef.current = true;
    setRemovingLabelId(item.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingLabel(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          labelId: item.id,
          isRecorder,
          role,
          confirmed: true,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'label-not-found') {
          const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
          const nextLabels = latest.filter((entry) => entry.id !== item.id);
          await syncCachesAfterLabelMutation(startEpoch, nextLabels);
          if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
      const nextLabels = latest.filter((entry) => entry.id !== item.id);
      await syncCachesAfterLabelMutation(startEpoch, nextLabels);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      setFeedback({
        tone: 'info',
        text: t('meetings.detail.labels.removedSuccess', { label: item.label }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingLabelId(null);
        }
      }
    }
  }

  latestRef.current = {
    isReadOnly,
    canManage,
    actionsDisabled,
    hasLiveLabels: Boolean(liveLabels),
    isSameTenantEpoch,
    handleExecuteRemoveLabel,
  };

  function handleConfirmRemoveLabel(item: MeetingLabelItem) {
    const current = latestRef.current;
    if (
      !mountedRef.current ||
      !current ||
      !current.canManage ||
      !current.hasLiveLabels ||
      current.actionsDisabled ||
      current.isReadOnly ||
      anyBusy ||
      actingRef.current ||
      alertOpenRef.current
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    if (!current.isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
    const alertSeq = ++alertSeqRef.current;
    alertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (alertSeqRef.current === alertSeq) {
        alertOpenRef.current = false;
      }
    };
    try {
      Alert.alert(
        t('meetings.detail.labels.removeConfirmTitle'),
        t('meetings.detail.labels.removeConfirmBody', { label: item.label }),
        [
          {
            text: t('meetings.detail.labels.removeCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.labels.removeConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = alertSeqRef.current === alertSeq;
              releaseAlertGuard();
              const latest = latestRef.current;
              if (
                !stillCurrentAlert ||
                !latest ||
                !latest.canManage ||
                !latest.hasLiveLabels ||
                latest.actionsDisabled ||
                latest.isReadOnly ||
                !latest.isSameTenantEpoch(targetScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteRemoveLabel(item, targetScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.labels.heading')}</SectionHeading>
        {canView ? (
          <Badge
            label={t('meetings.detail.labels.count', {
              count: String(displayLabels.length),
              max: String(MEETING_LABELS_MAX),
            })}
            tone={atLimit ? 'warn' : 'info'}
          />
        ) : null}
      </View>

      {!canView ? (
        <Body tone="muted">{t('meetings.detail.labels.viewerRestricted')}</Body>
      ) : (
        <>
          {isReadOnly ? (
            <Body tone="muted">{t('meetings.detail.labels.offlineNote')}</Body>
          ) : null}

          {labelsQuery.isPending && !isReadOnly && hasLiveDetail && displayLabels.length === 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.detail.labels.loading')} />
              <Body tone="muted">{t('meetings.detail.labels.loading')}</Body>
            </View>
          ) : null}

          {labelsQuery.isError &&
          !isReadOnly &&
          labelsQuery.error?.message !== 'stale-session' &&
          labelsQuery.error?.reason !== 'module-disabled' &&
          labelsQuery.error?.reason !== 'auth' &&
          labelsQuery.error?.reason !== 'not-found' ? (
            <View style={{ gap: 8 }}>
              <Banner tone="danger">
                <Body tone="danger">
                  {labelsQuery.error?.reason
                    ? formatOutcomeError({
                        reason: labelsQuery.error.reason,
                        retryAfterSeconds: labelsQuery.error.retryAfterSeconds,
                      })
                    : t('meetings.detail.labels.loadError')}
                </Body>
              </Banner>
              <SecondaryButton
                label={t('meetings.detail.labels.retry')}
                busy={labelsQuery.isFetching}
                disabled={labelsQuery.isFetching}
                onPress={() => {
                  if (labelsQuery.isFetching) return;
                  void labelsQuery.refetch();
                }}
              />
            </View>
          ) : null}

          {!labelsQuery.isPending && !labelsQuery.isError && displayLabels.length === 0 ? (
            <Body tone="muted">{t('meetings.detail.labels.empty')}</Body>
          ) : null}

          {displayLabels.length > 0 ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {displayLabels.map((item) => {
                const isRemoving = removingLabelId === item.id;
                const canRemoveThis = canManage && Boolean(liveLabels) && !isReadOnly;
                if (!canRemoveThis) {
                  return <Badge key={item.id} label={item.label} tone="info" />;
                }
                return (
                  <View
                    key={item.id}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 10,
                      backgroundColor: palette.badgeBg,
                      paddingLeft: 10,
                      paddingRight: 2,
                      minHeight: 48,
                      gap: 4,
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: palette.badgeText }}>
                      {item.label}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.labels.removeA11y', {
                        label: item.label,
                      })}
                      accessibilityState={{
                        disabled: actionsDisabled || anyBusy,
                        busy: isRemoving,
                      }}
                      disabled={actionsDisabled || anyBusy}
                      onPress={() => handleConfirmRemoveLabel(item)}
                      style={{
                        minHeight: 44,
                        minWidth: 44,
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                      }}
                    >
                      {isRemoving ? (
                        <ActivityIndicator color={palette.badgeText} />
                      ) : (
                        <Text
                          style={{
                            fontSize: 18,
                            fontWeight: '700',
                            color: palette.badgeText,
                          }}
                        >
                          {'×'}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ) : null}

          {canManage && !isReadOnly ? (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('meetings.detail.labels.inputLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('meetings.detail.labels.inputLabel')}
                value={draftText}
                onChangeText={(next) => {
                  setDraftText(next);
                  if (feedback) setFeedback(null);
                }}
                maxLength={MEETING_LABEL_LENGTH_MAX + 20}
                editable={!atLimit && !actionsDisabled && !anyBusy}
                returnKeyType="done"
                onSubmitEditing={() => {
                  if (!atLimit && trimmedDraft.length > 0 && validationProblem === null && !isDuplicateDraft) {
                    void handleAddLabel(draftText, { clearDraft: true });
                  }
                }}
                placeholder={t('meetings.detail.labels.inputPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  {
                    borderColor: validationProblem !== null ? palette.danger : palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                    opacity: atLimit ? 0.6 : 1,
                  },
                ]}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {atLimit
                  ? t('meetings.detail.labels.fullHint', { max: String(MEETING_LABELS_MAX) })
                  : t('meetings.detail.labels.hint', { max: String(MEETING_LABEL_LENGTH_MAX) })}
              </Text>

              {validationProblem !== null ? (
                <Banner tone="danger">
                  <Body tone="danger">
                    {t(meetingLabelProblemKey(validationProblem), {
                      max: String(MEETING_LABEL_LENGTH_MAX),
                    })}
                  </Body>
                </Banner>
              ) : isDuplicateDraft ? (
                <Body tone="muted">
                  {t('meetings.detail.labels.duplicateNotice', {
                    label: cleanMeetingLabelText(draftText),
                  })}
                </Body>
              ) : null}

              <PrimaryButton
                label={
                  addingLabel
                    ? t('meetings.detail.labels.adding')
                    : t('meetings.detail.labels.addButton')
                }
                accessibilityLabel={t('meetings.detail.labels.addA11y')}
                busy={addingLabel}
                disabled={
                  atLimit ||
                  actionsDisabled ||
                  anyBusy ||
                  trimmedDraft.length === 0 ||
                  validationProblem !== null ||
                  isDuplicateDraft
                }
                onPress={() => void handleAddLabel(draftText, { clearDraft: true })}
              />

              {!atLimit && orgQuickPickLabels.length > 0 ? (
                <View style={{ gap: 6, marginTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.labels.quickPickHeading')}
                  </Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {orgQuickPickLabels.map((label) => (
                      <Pressable
                        key={label}
                        accessibilityRole="button"
                        accessibilityLabel={t('meetings.detail.labels.quickPickA11y', { label })}
                        accessibilityState={{ disabled: actionsDisabled || anyBusy }}
                        disabled={actionsDisabled || anyBusy}
                        onPress={() => void handleAddLabel(label, { clearDraft: false })}
                        style={{
                          minHeight: 48,
                          paddingHorizontal: 14,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
                          {`+ ${label}`}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {feedback ? (
            <Banner tone={feedback.tone}>
              <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
            </Banner>
          ) : null}
        </>
      )}
    </View>
  );
}
