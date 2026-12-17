// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Recurring Series Follow-Through card & Series Picker modal (issue #9709, Refs #4889, Slice 3r):
// displays current recurring series status, carried-over open items from the previous meeting in the
// series (`meetings.series.openItems`), tap-to-open source meeting, recorder 1-tap carry into rough notes,
// and a client-side Series Picker backed by `meetings.list({ limit: 100 })` + `meetings.series.set`.
// 100% deterministic (zero AI calls).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  appendContextHistoryItemToNotes,
  loadEligibleSeriesPreviousMeetings,
  loadMeetingSeriesOpenItems,
  setMeetingSeries,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canAppendContextHistoryToNotes,
  canManageMeetingSeries,
  canViewMeetingSeries,
  contextHistoryTaskStatusLabelKey,
  filterEligibleSeriesPreviousMeetings,
  formatContextHistoryNoteLine,
  formatMeetingDateTime,
  formatSeriesOpenItemDueLabel,
  invalidateMeetingQueriesAfterSeriesSet,
  resolveContextHistoryAssignee,
  safeMeetingErrorKey,
  SERIES_ITEMS_MAX,
  SERIES_PICKER_LIST_LIMIT,
  type MeetingListItem,
  type MeetingNotes,
  type MeetingSeriesOpenItems,
  type OrgMemberSummary,
} from './model.ts';

interface SeriesFollowThroughCardProps {
  meetingId: string;
  startedAt: string | null;
  createdAt: string;
  recorderUserId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isRecorder: boolean;
  orgMembers: readonly OrgMemberSummary[];
  isReadOnly: boolean;
  accessRevoked: boolean;
  hasLiveDetail: boolean;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

type InlineFeedback = {
  tone: 'info' | 'danger';
  text: string;
};

function formatSeriesOutcomeError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  if (outcome.reason === 'stale' || outcome.reason === 'notes-stale') {
    return t('meetings.detail.notes.error.stale');
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function SeriesFollowThroughCard(props: SeriesFollowThroughCardProps) {
  const {
    meetingId,
    startedAt,
    createdAt,
    recorderUserId,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isRecorder,
    orgMembers,
    isReadOnly,
    accessRevoked,
    hasLiveDetail,
    onOpenMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerLoadError, setPickerLoadError] = useState<string | null>(null);
  const [pickerSaveError, setPickerSaveError] = useState<string | null>(null);
  const [pickerCandidates, setPickerCandidates] = useState<MeetingListItem[]>([]);
  const [pickerTruncated, setPickerTruncated] = useState(false);
  const [selectedPreviousId, setSelectedPreviousId] = useState<string | null>(null);
  const [savingSeries, setSavingSeries] = useState(false);
  const [seriesFeedback, setSeriesFeedback] = useState<InlineFeedback | null>(null);
  const [appendingKey, setAppendingKey] = useState<string | null>(null);
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});
  const [itemFeedback, setItemFeedback] = useState<Record<string, InlineFeedback>>({});

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const pickerSeqRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    actingRef.current = false;
    pickerSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setPickerOpen(false);
    setPickerSearch('');
    setPickerLoading(false);
    setPickerLoadError(null);
    setPickerSaveError(null);
    setPickerCandidates([]);
    setPickerTruncated(false);
    setSelectedPreviousId(null);
    setSavingSeries(false);
    setSeriesFeedback(null);
    setAppendingKey(null);
    setAddedKeys({});
    setItemFeedback({});
  }, [currentScope]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid && mountedRef.current) {
        actingRef.current = false;
        pickerSeqRef.current += 1;
        setPickerOpen(false);
        setPickerLoading(false);
        setSavingSeries(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const canView = canViewMeetingSeries({ role });
  const canManage = canManageMeetingSeries({
    role,
    isRecorder,
    isReadOnly,
    accessRevoked,
  });
  const canAppend = canAppendContextHistoryToNotes({ isRecorder, role, isReadOnly });

  useEffect(() => {
    if (!canManage) {
      setPickerOpen(false);
    }
  }, [canManage]);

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

  const seriesQueryKey = useMemo(
    () => ['meetings', 'series-open-items', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.series.openItems` is an audited sensitive read: disable focus refetch.
  const seriesQuery = useQuery<MeetingSeriesOpenItems, QueryReasonError>({
    queryKey: seriesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingSeriesOpenItems(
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
    enabled: canView && !isReadOnly && !accessRevoked && hasLiveDetail,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = seriesQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevoked();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFound();
      }
    }
  }, [seriesQuery.error, onScopeRevoked, onMeetingNotFound]);

  const filteredCandidates = useMemo(
    () =>
      filterEligibleSeriesPreviousMeetings({
        meetings: pickerCandidates,
        currentMeetingId: meetingId,
        currentStartedAt: startedAt,
        currentCreatedAt: createdAt,
        recorderUserId: userId ?? recorderUserId,
        searchQuery: pickerSearch,
      }),
    [pickerCandidates, meetingId, startedAt, createdAt, userId, recorderUserId, pickerSearch],
  );

  async function loadPickerOptions() {
    if (!canManage || !mountedRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++pickerSeqRef.current;
    setPickerLoading(true);
    setPickerLoadError(null);
    setPickerSaveError(null);

    const outcome = await loadEligibleSeriesPreviousMeetings(
      {
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      },
      {
        currentMeetingId: meetingId,
        currentStartedAt: startedAt,
        currentCreatedAt: createdAt,
        recorderUserId: userId ?? recorderUserId,
        role,
        isRecorder,
      },
    );

    if (!isSameTenantEpoch(activeScope, startEpoch) || pickerSeqRef.current !== seq) {
      return;
    }
    setPickerLoading(false);

    if (!outcome.ok) {
      if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
        setPickerOpen(false);
        onScopeRevoked();
        return;
      }
      if (outcome.reason === 'not-found') {
        setPickerOpen(false);
        onMeetingNotFound();
        return;
      }
      setPickerLoadError(formatSeriesOutcomeError(outcome));
      return;
    }

    setPickerCandidates(outcome.value.items);
    setPickerTruncated(outcome.value.truncated);
  }

  function handleOpenPicker() {
    if (!canManage || savingSeries) return;
    setSeriesFeedback(null);
    setPickerSearch('');
    setSelectedPreviousId(seriesQuery.data?.previous?.meetingId ?? null);
    setPickerLoadError(null);
    setPickerSaveError(null);
    setPickerOpen(true);
    void loadPickerOptions();
  }

  function handleClosePicker() {
    if (savingSeries) return;
    pickerSeqRef.current += 1;
    setPickerOpen(false);
    setPickerLoadError(null);
    setPickerSaveError(null);
  }

  async function handleApplySeries(previousMeetingId: string | null) {
    if (!canManage || actingRef.current || !mountedRef.current) return;
    const currentData = seriesQuery.data;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    actingRef.current = true;
    setSavingSeries(true);
    setPickerSaveError(null);
    setSeriesFeedback(null);

    try {
      const outcome = await setMeetingSeries(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          previousMeetingId,
          currentInSeries: currentData?.inSeries === true,
          currentPreviousMeetingId: currentData?.previous?.meetingId ?? null,
          role,
          isRecorder,
        },
      );

      if (!outcome.ok) {
        // If switching failed after step 1 unlinked, refresh series query so UI stays honest.
        if (
          previousMeetingId !== null &&
          currentData?.inSeries === true &&
          isSameTenantSessionEpoch(startEpoch)
        ) {
          void invalidateMeetingQueriesAfterSeriesSet(qc, {
            serverUrl,
            orgSlug,
            userId,
            meetingId,
          });
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          setPickerOpen(false);
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          setPickerOpen(false);
          onMeetingNotFound();
          return;
        }
        const message = formatSeriesOutcomeError(outcome);
        if (pickerOpen) {
          setPickerSaveError(message);
        } else {
          setSeriesFeedback({ tone: 'danger', text: message });
        }
        return;
      }

      if (isSameTenantSessionEpoch(startEpoch)) {
        await invalidateMeetingQueriesAfterSeriesSet(qc, {
          serverUrl,
          orgSlug,
          userId,
          meetingId,
        });
      }

      if (isSameTenantEpoch(activeScope, startEpoch)) {
        setPickerOpen(false);
        setPickerLoadError(null);
        setPickerSaveError(null);
        setSeriesFeedback({
          tone: 'info',
          text:
            previousMeetingId === null
              ? t('meetings.detail.series.unlinkedSuccess')
              : t('meetings.detail.series.linkedSuccess'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSavingSeries(false);
        }
      }
    }
  }

  async function handleCarryToNotes(itemKey: string, line: string) {
    if (!canAppend || actingRef.current || !mountedRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    actingRef.current = true;
    setAppendingKey(itemKey);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });

    try {
      const outcome = await appendContextHistoryItemToNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          line,
          isRecorder,
          role,
        },
      );

      if (!outcome.ok) {
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
          return;
        }
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: { tone: 'danger', text: formatSeriesOutcomeError(outcome) },
        }));
        return;
      }

      if (isSameTenantSessionEpoch(startEpoch)) {
        qc.setQueryData<MeetingNotes>(notesQueryKey, {
          meetingId: outcome.value.meetingId,
          body: outcome.value.body,
          updatedAt: outcome.value.updatedAt,
        });
        void qc.invalidateQueries({ queryKey: notesQueryKey, exact: true });
      }

      if (isSameTenantEpoch(activeScope, startEpoch)) {
        setAddedKeys((prev) => ({ ...prev, [itemKey]: true }));
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: {
            tone: 'info',
            text: outcome.value.alreadyPresent
              ? t('meetings.detail.contextHistory.alreadyInNotes')
              : t('meetings.detail.contextHistory.addedToNotes'),
          },
        }));
      }
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAppendingKey(null);
        }
      }
    }
  }

  if (!canView || isReadOnly || accessRevoked || !hasLiveDetail) {
    return null;
  }

  const data = seriesQuery.data ?? null;
  const errorReason = seriesQuery.error?.reason ?? null;

  // For non-recorders, hide completely when standalone or when no readable previous meeting exists (no leak).
  if (!isRecorder) {
    if (seriesQuery.isPending || seriesQuery.isError || !data || !data.inSeries || !data.previous) {
      return null;
    }
  }

  const previous = data?.previous ?? null;
  const previousDate = previous ? formatDateShort(previous.startedAt, locale) : '';
  const items = data?.items ?? [];
  const currentPreviousId = previous?.meetingId ?? null;
  const isUnchangedSelection =
    selectedPreviousId !== null &&
    currentPreviousId !== null &&
    selectedPreviousId.toLowerCase() === currentPreviousId.toLowerCase();

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.series.heading')}</SectionHeading>
        {data ? (
          <Badge
            label={
              data.inSeries
                ? t('meetings.detail.series.inSeriesBadge')
                : t('meetings.detail.series.standaloneBadge')
            }
            tone={data.inSeries ? 'info' : 'warn'}
          />
        ) : null}
      </View>

      {seriesQuery.isPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.series.loading')} />
          <Body tone="muted">{t('meetings.detail.series.loading')}</Body>
        </View>
      ) : seriesQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {errorReason === 'rate-limited' && seriesQuery.error.retryAfterSeconds
                ? t('meetings.detail.error.rateLimitedWait', {
                    seconds: String(seriesQuery.error.retryAfterSeconds),
                  })
                : errorReason
                  ? t(safeMeetingErrorKey(errorReason))
                  : t('meetings.detail.series.loadError')}
            </Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.detail.series.retry')}
              onPress={() => void seriesQuery.refetch()}
            />
          </View>
        </View>
      ) : data ? (
        <View style={{ gap: 10 }}>
          {seriesFeedback ? (
            <Banner tone={seriesFeedback.tone}>
              <Body tone={seriesFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                {seriesFeedback.text}
              </Body>
            </Banner>
          ) : null}

          {!data.inSeries ? (
            <Body tone="muted">{t('meetings.detail.series.standaloneHint')}</Body>
          ) : previous ? (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.series.previousHeading')}
                </Text>
                {onOpenMeeting ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.series.openPreviousA11y', {
                      title: previous.title,
                    })}
                    onPress={() => onOpenMeeting(previous.meetingId)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      justifyContent: 'center',
                      alignSelf: 'flex-start',
                      paddingVertical: 4,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.primary }]}>
                      {previousDate
                        ? t('meetings.detail.series.previousMeta', {
                            title: previous.title,
                            date: previousDate,
                          })
                        : t('meetings.detail.series.previousMetaNoDate', {
                            title: previous.title,
                          })}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {previousDate
                      ? t('meetings.detail.series.previousMeta', {
                          title: previous.title,
                          date: previousDate,
                        })
                      : t('meetings.detail.series.previousMetaNoDate', {
                          title: previous.title,
                        })}
                  </Text>
                )}
              </View>

              {items.length === 0 ? (
                <Body tone="muted">{t('meetings.detail.series.emptyOpenItems')}</Body>
              ) : (
                <View style={{ gap: 10 }}>
                  {items.map((item) => {
                    const itemKey = `series:${previous.meetingId}:${item.id}`;
                    const who = resolveContextHistoryAssignee(item, orgMembers);
                    const dueLabel = formatSeriesOpenItemDueLabel(item, locale);
                    const statusKey = item.taskStatus
                      ? contextHistoryTaskStatusLabelKey(item.taskStatus)
                      : null;
                    const noteLine = formatContextHistoryNoteLine(item.title, who);
                    const isAdded = addedKeys[itemKey] === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = itemFeedback[itemKey] ?? null;

                    return (
                      <View
                        key={itemKey}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 12,
                          gap: 8,
                          backgroundColor: palette.background,
                        }}
                      >
                        {onOpenMeeting ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.series.openSourceItemA11y', {
                              title: previous.title,
                              item: item.title,
                            })}
                            onPress={() => onOpenMeeting(previous.meetingId)}
                            style={{
                              minHeight: 48,
                              justifyContent: 'center',
                              gap: 6,
                            }}
                          >
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {item.title}
                            </Text>
                            <View style={styles.actionsRow}>
                              {who ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>{who}</Text>
                              ) : null}
                              {item.taskHidden === true ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.taskHidden')}
                                  tone="info"
                                />
                              ) : item.assigned ? (
                                statusKey ? (
                                  <Badge label={t(statusKey)} tone="success" />
                                ) : null
                              ) : (
                                <Badge
                                  label={t('meetings.detail.contextHistory.unassigned')}
                                  tone="warn"
                                />
                              )}
                              {dueLabel ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.dueLabel', {
                                    date: dueLabel,
                                  })}
                                  tone="info"
                                />
                              ) : null}
                            </View>
                          </Pressable>
                        ) : (
                          <View style={{ gap: 6 }}>
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {item.title}
                            </Text>
                            <View style={styles.actionsRow}>
                              {who ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>{who}</Text>
                              ) : null}
                              {item.taskHidden === true ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.taskHidden')}
                                  tone="info"
                                />
                              ) : item.assigned ? (
                                statusKey ? (
                                  <Badge label={t(statusKey)} tone="success" />
                                ) : null
                              ) : (
                                <Badge
                                  label={t('meetings.detail.contextHistory.unassigned')}
                                  tone="warn"
                                />
                              )}
                              {dueLabel ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.dueLabel', {
                                    date: dueLabel,
                                  })}
                                  tone="info"
                                />
                              ) : null}
                            </View>
                          </View>
                        )}

                        {canAppend && noteLine && !isAdded ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                isBusy
                                  ? t('meetings.detail.contextHistory.addingToNotes')
                                  : t('meetings.detail.contextHistory.addToNotes')
                              }
                              accessibilityLabel={t(
                                'meetings.detail.contextHistory.addOpenItemA11y',
                                { title: item.title },
                              )}
                              busy={isBusy}
                              disabled={appendingKey !== null || savingSeries}
                              onPress={() => void handleCarryToNotes(itemKey, noteLine)}
                            />
                          </View>
                        ) : null}

                        {fb ? (
                          <Banner tone={fb.tone}>
                            <Body tone={fb.tone === 'danger' ? 'danger' : 'normal'}>
                              {fb.text}
                            </Body>
                          </Banner>
                        ) : null}
                      </View>
                    );
                  })}
                  {data.cut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.series.cutNotice', { count: String(SERIES_ITEMS_MAX) })}
                    </Text>
                  ) : null}
                </View>
              )}
            </View>
          ) : (
            <Body tone="muted">{t('meetings.detail.series.noPreviousHint')}</Body>
          )}

          {canManage ? (
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={
                  data.inSeries
                    ? t('meetings.detail.series.changeButton')
                    : t('meetings.detail.series.linkButton')
                }
                disabled={savingSeries || appendingKey !== null}
                onPress={handleOpenPicker}
              />
              {data.inSeries ? (
                <SecondaryButton
                  label={
                    savingSeries
                      ? t('meetings.detail.series.unlinking')
                      : t('meetings.detail.series.unlinkButton')
                  }
                  busy={savingSeries && !pickerOpen}
                  disabled={savingSeries || appendingKey !== null}
                  onPress={() => void handleApplySeries(null)}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <Modal animationType="slide" visible={pickerOpen && canManage} onRequestClose={handleClosePicker}>
        <View
          style={[
            styles.scrollContainer,
            { backgroundColor: palette.background, paddingTop: 20 },
          ]}
        >
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.row}>
              <Title>{t('meetings.detail.series.pickerTitle')}</Title>
              <LinkButton
                label={t('meetings.detail.series.pickerClose')}
                disabled={savingSeries}
                onPress={handleClosePicker}
              />
            </View>

            <Body tone="muted">{t('meetings.detail.series.pickerSubtitle')}</Body>

            <TextInput
              accessibilityLabel={t('meetings.detail.series.pickerSearchLabel')}
              value={pickerSearch}
              onChangeText={setPickerSearch}
              placeholder={t('meetings.detail.series.pickerSearchPlaceholder')}
              placeholderTextColor={palette.muted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!savingSeries}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />

            {pickerSaveError ? (
              <Banner tone="danger">
                <Body tone="danger">{pickerSaveError}</Body>
              </Banner>
            ) : null}

            {pickerLoading ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.detail.series.pickerLoading')} />
                <Body tone="muted">{t('meetings.detail.series.pickerLoading')}</Body>
              </View>
            ) : pickerLoadError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="danger">
                  <Body tone="danger">{pickerLoadError}</Body>
                </Banner>
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={t('meetings.detail.series.retry')}
                    disabled={savingSeries}
                    onPress={() => void loadPickerOptions()}
                  />
                </View>
              </View>
            ) : pickerCandidates.length === 0 ? (
              <Body tone="muted">{t('meetings.detail.series.pickerEmpty')}</Body>
            ) : filteredCandidates.length === 0 ? (
              <Body tone="muted">{t('meetings.detail.series.pickerNoMatches')}</Body>
            ) : (
              <View style={{ gap: 8 }}>
                {filteredCandidates.map((candidate) => {
                  const isSelected =
                    selectedPreviousId !== null &&
                    selectedPreviousId.toLowerCase() === candidate.id.toLowerCase();
                  const isCurrent =
                    currentPreviousId !== null &&
                    currentPreviousId.toLowerCase() === candidate.id.toLowerCase();
                  const dateText = formatMeetingDateTime(candidate, locale);

                  return (
                    <Pressable
                      key={candidate.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.series.pickerSelectA11y', {
                        title: candidate.title,
                      })}
                      accessibilityState={{ selected: isSelected, disabled: savingSeries }}
                      disabled={savingSeries}
                      onPress={() => {
                        setSelectedPreviousId(candidate.id);
                        setPickerSaveError(null);
                      }}
                      style={{
                        minHeight: 48,
                        borderRadius: 10,
                        borderWidth: isSelected ? 2 : 1,
                        borderColor: isSelected ? palette.primary : palette.border,
                        backgroundColor: palette.surface,
                        padding: 12,
                        gap: 4,
                        opacity: savingSeries ? 0.6 : 1,
                      }}
                    >
                      <View style={styles.row}>
                        <Text
                          style={[
                            styles.body,
                            {
                              color: isSelected ? palette.primary : palette.text,
                              fontWeight: '600',
                              flex: 1,
                            },
                          ]}
                        >
                          {candidate.title}
                        </Text>
                        {isCurrent ? (
                          <Badge
                            label={t('meetings.detail.series.pickerCurrentBadge')}
                            tone="info"
                          />
                        ) : null}
                      </View>
                      {dateText ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>{dateText}</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                {pickerTruncated ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.detail.series.pickerTruncated', {
                      count: String(SERIES_PICKER_LIST_LIMIT),
                    })}
                  </Text>
                ) : null}
              </View>
            )}

            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  savingSeries
                    ? t('meetings.detail.series.pickerSaving')
                    : t('meetings.detail.series.pickerApply')
                }
                busy={savingSeries}
                disabled={savingSeries || selectedPreviousId === null || isUnchangedSelection}
                onPress={() => {
                  if (selectedPreviousId !== null) {
                    void handleApplySeries(selectedPreviousId);
                  }
                }}
              />
              {data?.inSeries ? (
                <SecondaryButton
                  label={t('meetings.detail.series.unlinkButton')}
                  disabled={savingSeries}
                  onPress={() => void handleApplySeries(null)}
                />
              ) : null}
              <SecondaryButton
                label={t('meetings.detail.series.pickerClose')}
                disabled={savingSeries}
                onPress={handleClosePicker}
              />
            </View>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}
