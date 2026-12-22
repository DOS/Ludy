// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight modal sheet to rename a draft speaker across all matching transcript lines: deterministic attendee/contact quick-picks + optional Vy speakerSuggestions + custom name input + merge confirmation (issue #9459, #4889 Slice 3h).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Banner, Body, LinkButton, PrimaryButton, SecondaryButton, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadDeterministicSpeakerQuickPicks,
  loadMeetingSpeakerSuggestions,
  renameMeetingSpeaker,
  type DeterministicSpeakerQuickPicks,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildSpeakerSuggestionOptions,
  formatTranscriptClock,
  normalizeSpeakerDisplayText,
  safeMeetingErrorKey,
  TRANSCRIPT_SPEAKER_MAX,
  validateSpeakerRenameInput,
  type MeetingSpeakerSuggestion,
  type SpeakerSuggestionOption,
} from './model.ts';

export interface SpeakerRenameModalProps {
  visible: boolean;
  meetingId: string;
  targetLabel: string | null;
  affectedLineCount: number;
  existingLabels: readonly string[];
  recorderUserId: string | null;
  readers: readonly string[];
  summaryRunId: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  aiEnabled: boolean;
  isReadOnly: boolean;
  onClose: () => void;
  onRenamed: (result: { oldLabel: string; newName: string; lines: number }) => Promise<void> | void;
  onLabelGone: () => Promise<void> | void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

/** Fail closed: a missing or blank user or an unbound session never matches. */
export function isBoundTo(bound: string | null, userId: string | null): boolean {
  return (
    typeof userId === 'string' &&
    typeof bound === 'string' &&
    userId.trim().length > 0 &&
    bound.trim().length > 0 &&
    bound === userId
  );
}

/** Clamps affected speaker line count to a finite positive integer (>= 1). */
export function safeAffectedLineCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count)) return 1;
  return Math.max(1, Math.floor(count));
}

/** Returns a positive integer wait duration in seconds, or null for non-finite/non-positive values. */
export function safeRetryAfterSeconds(seconds: unknown): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return Math.ceil(seconds);
}

function SuggestionChip(props: {
  option: SpeakerSuggestionOption;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { option, selected, disabled, onPress } = props;
  const palette = usePalette();
  const tag =
    option.source === 'vy'
      ? t('meetings.detail.speaker.vyTag')
      : option.source === 'attendee'
        ? t('meetings.detail.speaker.attendeeTag')
        : option.source === 'contact'
          ? t('meetings.detail.speaker.contactTag')
          : t('meetings.detail.speaker.mergeTag');
  const safeName = sanitizeHermesDisplayLine(option.name);
  if (!safeName) return null;
  const timeText = option.seconds !== undefined ? formatTranscriptClock(option.seconds) : null;
  const safeSuffix = sanitizeHermesDisplayLine(timeText ? `${tag}, ${timeText}` : tag);
  const chipText = sanitizeHermesDisplayLine(`${safeName} (${safeSuffix})`);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={chipText}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: 48,
        minWidth: 48,
        maxWidth: '100%',
        borderRadius: 10,
        borderWidth: 1,
        borderColor: selected ? palette.primary : palette.border,
        backgroundColor: selected ? palette.primary : palette.surface,
        paddingHorizontal: 12,
        paddingVertical: 8,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <Text
        style={{
          fontSize: 14,
          fontWeight: '600',
          color: selected ? palette.primaryText : palette.text,
        }}
      >
        {chipText}
      </Text>
    </Pressable>
  );
}

export function SpeakerRenameModal(props: SpeakerRenameModalProps) {
  const {
    visible,
    meetingId,
    targetLabel,
    affectedLineCount,
    existingLabels,
    recorderUserId,
    readers,
    summaryRunId,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    aiEnabled,
    isReadOnly,
    onClose,
    onRenamed,
    onLabelGone,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const queryClient = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const suggestionsQueryKey = useMemo(
    () =>
      [
        'meetings',
        'speaker-suggestions',
        serverUrl,
        orgSlug,
        userId ?? '',
        meetingId,
        summaryRunId ?? '',
      ] as const,
    [serverUrl, orgSlug, userId, meetingId, summaryRunId],
  );

  const quickPicksQueryKey = useMemo(
    () => ['meetings', 'speaker-links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const [customName, setCustomName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingMerge, setPendingMerge] = useState<{ label: string; name: string } | null>(null);

  const hasBoundUser = typeof userId === 'string' && userId.trim().length > 0;
  const tenantScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const currentScope = `${tenantScope}:${targetLabel ?? ''}`;

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const visibleRef = useRef(visible);
  const queryClientRef = useRef(queryClient);
  const observedEpochRef = useRef(meetingsCache.epoch());
  const onCloseRef = useRef(onClose);
  const onRenamedRef = useRef(onRenamed);
  const onLabelGoneRef = useRef(onLabelGone);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const scopeRef = useRef(currentScope);
  const latestQueryKeysRef = useRef<{
    suggestions: readonly unknown[];
    quickPicks: readonly unknown[];
  }>({
    suggestions: suggestionsQueryKey,
    quickPicks: quickPicksQueryKey,
  });
  const prevQueryKeysRef = useRef<{
    tenantScope: string;
    summaryRunId: string;
    suggestions: readonly unknown[];
    quickPicks: readonly unknown[];
  }>({
    tenantScope,
    summaryRunId: summaryRunId ?? '',
    suggestions: suggestionsQueryKey,
    quickPicks: quickPicksQueryKey,
  });

  function purgeQueryKey(
    queryKey: readonly unknown[],
    targetQc: ReturnType<typeof useQueryClient> = queryClientRef.current,
  ) {
    if (typeof targetQc?.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries({ queryKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc?.removeQueries === 'function') {
      try {
        targetQc.removeQueries({ queryKey, exact: true });
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  function purgeSpeakerQueries(
    keys: {
      suggestions: readonly unknown[];
      quickPicks: readonly unknown[];
    } = latestQueryKeysRef.current,
    targetQc: ReturnType<typeof useQueryClient> = queryClientRef.current,
  ) {
    purgeQueryKey(keys.suggestions, targetQc);
    purgeQueryKey(keys.quickPicks, targetQc);
  }

  // Keep the latest callbacks, visibility, query keys, and scope in refs without writing refs during render.
  useEffect(() => {
    visibleRef.current = visible;
    queryClientRef.current = queryClient;
    latestQueryKeysRef.current = {
      suggestions: suggestionsQueryKey,
      quickPicks: quickPicksQueryKey,
    };
    onCloseRef.current = onClose;
    onRenamedRef.current = onRenamed;
    onLabelGoneRef.current = onLabelGone;
    onScopeRevokedRef.current = onScopeRevoked;
    onMeetingNotFoundRef.current = onMeetingNotFound;
    scopeRef.current = currentScope;
  }, [
    visible,
    queryClient,
    suggestionsQueryKey,
    quickPicksQueryKey,
    onClose,
    onRenamed,
    onLabelGone,
    onScopeRevoked,
    onMeetingNotFound,
    currentScope,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      requestSeqRef.current += 1;
      purgeSpeakerQueries(latestQueryKeysRef.current, queryClientRef.current);
    };
  }, []);

  function resetModalState() {
    actingRef.current = false;
    requestSeqRef.current += 1;
    if (!mountedRef.current) return;
    setCustomName('');
    setSubmitting(false);
    setValidationError(null);
    setSubmitError(null);
    setPendingMerge(null);
  }

  useEffect(() => {
    resetModalState();
  }, [visible, targetLabel, serverUrl, orgSlug, userId, meetingId, isReadOnly, isRecorder, role]);

  useEffect(() => {
    const prev = prevQueryKeysRef.current;
    if (prev.tenantScope !== tenantScope) {
      purgeSpeakerQueries({
        suggestions: prev.suggestions,
        quickPicks: prev.quickPicks,
      });
    } else if (prev.summaryRunId !== (summaryRunId ?? '')) {
      purgeQueryKey(prev.suggestions);
    }
    prevQueryKeysRef.current = {
      tenantScope,
      summaryRunId: summaryRunId ?? '',
      suggestions: suggestionsQueryKey,
      quickPicks: quickPicksQueryKey,
    };
  }, [tenantScope, summaryRunId, suggestionsQueryKey, quickPicksQueryKey]);

  useEffect(() => {
    if (isReadOnly || role === 'viewer' || !isRecorder || !hasBoundUser) {
      purgeSpeakerQueries({
        suggestions: suggestionsQueryKey,
        quickPicks: quickPicksQueryKey,
      });
    }
  }, [isReadOnly, role, isRecorder, hasBoundUser, suggestionsQueryKey, quickPicksQueryKey]);

  useEffect(() => {
    if (!aiEnabled) {
      purgeQueryKey(suggestionsQueryKey);
    }
  }, [aiEnabled, suggestionsQueryKey]);

  useEffect(() => {
    const curEpoch = meetingsCache.epoch();
    if (curEpoch !== observedEpochRef.current) {
      observedEpochRef.current = curEpoch;
      purgeSpeakerQueries({
        suggestions: suggestionsQueryKey,
        quickPicks: quickPicksQueryKey,
      });
    }
  }, [visible, suggestionsQueryKey, quickPicksQueryKey]);

  useEffect(() => {
    observedEpochRef.current = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const subscribedEpoch = observedEpochRef.current;
      const nextEpoch = meetingsCache.epoch();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isBoundTo(bound, userId) &&
        nextEpoch === subscribedEpoch;
      observedEpochRef.current = nextEpoch;
      if (!stillValid) {
        purgeSpeakerQueries({
          suggestions: suggestionsQueryKey,
          quickPicks: quickPicksQueryKey,
        });
        if (mountedRef.current) {
          resetModalState();
          if (visibleRef.current) {
            onCloseRef.current();
          }
        }
      }
    });
  }, [serverUrl, orgSlug, userId, suggestionsQueryKey, quickPicksQueryKey]);

  function isActiveBoundSession(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isBoundTo(bound, userId)
    );
  }

  const isOpen =
    visible &&
    targetLabel !== null &&
    role !== 'viewer' &&
    isRecorder &&
    !isReadOnly &&
    isActiveBoundSession();

  const vySuggestionsQuery = useQuery<readonly MeetingSpeakerSuggestion[]>({
    queryKey: suggestionsQueryKey,
    queryFn: async ({ signal }) => {
      if (!summaryRunId) return [];
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal?.aborted || !mountedRef.current || !isActiveBoundSession()) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingSpeakerSuggestions(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch),
        },
        {
          meetingId,
          runId: summaryRunId,
          isRecorder,
          role,
        },
      );

      const stillActive = !signal?.aborted && isSameTenantEpoch(activeScope, startEpoch);

      if (!stillActive) {
        if (!signal?.aborted && (!isActiveBoundSession() || meetingsCache.epoch() !== startEpoch)) {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
        }
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
          resetModalState();
          onCloseRef.current();
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
          resetModalState();
          onCloseRef.current();
          onMeetingNotFoundRef.current();
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      return outcome.value.suggestions;
    },
    enabled: isOpen && Boolean(summaryRunId) && aiEnabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const quickPicksQuery = useQuery<DeterministicSpeakerQuickPicks>({
    queryKey: quickPicksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal?.aborted || !mountedRef.current || !isActiveBoundSession()) {
        throw new Error('stale-session');
      }
      const picks = await loadDeterministicSpeakerQuickPicks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch),
        },
        {
          meetingId,
          isRecorder,
          role,
          recorderUserId,
          readers,
        },
      );

      const stillActive = !signal?.aborted && isSameTenantEpoch(activeScope, startEpoch);

      if (!stillActive) {
        if (!signal?.aborted && (!isActiveBoundSession() || meetingsCache.epoch() !== startEpoch)) {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
        }
        throw new Error('stale-session');
      }

      return picks;
    },
    enabled: isOpen,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const suggestionOptions = useMemo(() => {
    if (!targetLabel) return [];
    return buildSpeakerSuggestionOptions({
      targetLabel,
      vySuggestions: aiEnabled ? (vySuggestionsQuery.data ?? []) : [],
      attendeeNames: quickPicksQuery.data?.attendeeNames ?? [],
      contactNames: quickPicksQuery.data?.contactNames ?? [],
      existingLabels,
    }).filter((option) => sanitizeHermesDisplayLine(option.name).length > 0);
  }, [targetLabel, aiEnabled, vySuggestionsQuery.data, quickPicksQuery.data, existingLabels]);

  const vyOptions = useMemo(
    () => suggestionOptions.filter((option) => option.source === 'vy'),
    [suggestionOptions],
  );
  const peopleOptions = useMemo(
    () =>
      suggestionOptions.filter(
        (option) => option.source === 'attendee' || option.source === 'contact',
      ),
    [suggestionOptions],
  );
  const existingOptions = useMemo(
    () => suggestionOptions.filter((option) => option.source === 'existing'),
    [suggestionOptions],
  );

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      isActiveBoundSession()
    );
  }

  /** Late kernel errors from a superseded tenant, user or epoch must never log out the active session. */
  function fencedKernelError(activeScope: string, startEpoch: number) {
    return (err: unknown): void => {
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  function handleRequestClose() {
    if (actingRef.current || submitting) return;
    resetModalState();
    onClose();
  }

  async function handleSubmit(confirmMerge: boolean) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      !targetLabel ||
      isReadOnly ||
      role === 'viewer' ||
      !isRecorder ||
      !isActiveBoundSession()
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }

    const validated = validateSpeakerRenameInput({
      oldLabel: targetLabel,
      rawName: customName,
      existingLabels,
    });

    if (!validated.ok) {
      if (validated.reason === 'empty' || validated.reason === 'invalid-label') {
        setValidationError(t('meetings.detail.speaker.validation.empty'));
      } else if (validated.reason === 'too-long') {
        setValidationError(
          t('meetings.detail.speaker.validation.tooLong', { max: String(TRANSCRIPT_SPEAKER_MAX) }),
        );
      } else {
        setValidationError(t('meetings.detail.speaker.validation.unchanged'));
      }
      return;
    }

    if (validated.requiresMergeConfirm && !confirmMerge) {
      setValidationError(null);
      setSubmitError(null);
      setPendingMerge({ label: targetLabel, name: validated.newName });
      return;
    }

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setValidationError(null);
    setSubmitError(null);

    try {
      const outcome = await renameMeetingSpeaker(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch),
        },
        {
          meetingId,
          oldLabel: targetLabel,
          newName: validated.newName,
          role,
          isRecorder,
          confirmMerge,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || requestSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
          resetModalState();
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeSpeakerQueries({
            suggestions: suggestionsQueryKey,
            quickPicks: quickPicksQueryKey,
          });
          resetModalState();
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'speaker-name-taken' && !confirmMerge) {
          setPendingMerge({ label: targetLabel, name: validated.newName });
          return;
        }
        if (outcome.reason === 'speaker-label-gone') {
          setPendingMerge(null);
          setSubmitError(t(safeMeetingErrorKey(outcome.reason)));
          try {
            await onLabelGoneRef.current();
          } catch {
            // The parent refresh failed; the label-gone message above already tells the user what happened.
          }
          return;
        }
        const retrySeconds =
          outcome.reason === 'rate-limited'
            ? safeRetryAfterSeconds(outcome.retryAfterSeconds)
            : null;
        setSubmitError(
          retrySeconds !== null
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(retrySeconds) })
            : t(safeMeetingErrorKey(outcome.reason)),
        );
        return;
      }

      try {
        await onRenamedRef.current({
          oldLabel: targetLabel,
          newName: outcome.value.name,
          lines: outcome.value.lines,
        });
      } catch {
        if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
          setPendingMerge(null);
          setSubmitError(t('meetings.detail.error.refused'));
        }
        return;
      }
      if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
        resetModalState();
        onCloseRef.current();
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }

  const normalizedTyped = sanitizeHermesDisplayLine(normalizeSpeakerDisplayText(customName));
  const displayTargetLabel = targetLabel ? sanitizeHermesDisplayLine(targetLabel) : '';
  const suggestionsLoading =
    (aiEnabled && Boolean(summaryRunId) && vySuggestionsQuery.isPending) || quickPicksQuery.isPending;

  return (
    <Modal animationType="slide" visible={isOpen} onRequestClose={handleRequestClose}>
      <View style={[styles.scrollContainer, { backgroundColor: palette.background, paddingTop: 20 }]}>
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.row}>
            <Title>{t('meetings.detail.speaker.modalTitle')}</Title>
            <LinkButton
              label={t('meetings.detail.speaker.cancel')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>

          {displayTargetLabel ? (
            <Body tone="muted">
              {t('meetings.detail.speaker.modalSubtitle', {
                label: displayTargetLabel,
                count: String(safeAffectedLineCount(affectedLineCount)),
              })}
            </Body>
          ) : null}

          {suggestionsLoading ? (
            <View
              accessibilityLiveRegion="polite"
              style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
            >
              <ActivityIndicator accessibilityLabel={t('meetings.detail.speaker.suggestionsLoading')} />
              <Body tone="muted">{t('meetings.detail.speaker.suggestionsLoading')}</Body>
            </View>
          ) : null}

          {vyOptions.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.detail.speaker.vySuggestionsLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {vyOptions.map((option) => (
                  <SuggestionChip
                    key={`vy:${option.name}`}
                    option={option}
                    selected={normalizedTyped === sanitizeHermesDisplayLine(option.name)}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(sanitizeHermesDisplayLine(option.name));
                      setValidationError(null);
                      setSubmitError(null);
                      setPendingMerge(null);
                    }}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {peopleOptions.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.detail.speaker.quickPicksLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {peopleOptions.map((option) => (
                  <SuggestionChip
                    key={`${option.source}:${option.name}`}
                    option={option}
                    selected={normalizedTyped === sanitizeHermesDisplayLine(option.name)}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(sanitizeHermesDisplayLine(option.name));
                      setValidationError(null);
                      setSubmitError(null);
                      setPendingMerge(null);
                    }}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {existingOptions.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.detail.speaker.existingSpeakersLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {existingOptions.map((option) => (
                  <SuggestionChip
                    key={`existing:${option.name}`}
                    option={option}
                    selected={normalizedTyped === sanitizeHermesDisplayLine(option.name)}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(sanitizeHermesDisplayLine(option.name));
                      setValidationError(null);
                      setSubmitError(null);
                      setPendingMerge(null);
                    }}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.detail.speaker.customLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('meetings.detail.speaker.customLabel')}
              value={customName}
              onChangeText={(next) => {
                setCustomName(next);
                if (validationError) setValidationError(null);
                if (submitError) setSubmitError(null);
                if (pendingMerge) setPendingMerge(null);
              }}
              maxLength={TRANSCRIPT_SPEAKER_MAX}
              placeholder={t('meetings.detail.speaker.customPlaceholder')}
              placeholderTextColor={palette.muted}
              editable={!submitting && !isReadOnly}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />
          </View>

          {validationError ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{validationError}</Body>
            </Banner>
          ) : null}

          {submitError ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{submitError}</Body>
            </Banner>
          ) : null}

          {pendingMerge ? (
            <View
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              style={[
                styles.card,
                {
                  borderColor: palette.warning,
                  backgroundColor: palette.warningBg,
                  gap: 10,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.warning, fontWeight: '700' }]}>
                {t('meetings.detail.speaker.confirmMergeTitle')}
              </Text>
              <Body tone="warning">
                {t('meetings.detail.speaker.confirmMergeBody', {
                  label: sanitizeHermesDisplayLine(pendingMerge.label),
                  name: sanitizeHermesDisplayLine(pendingMerge.name),
                })}
              </Body>
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    submitting
                      ? t('meetings.detail.speaker.saving')
                      : t('meetings.detail.speaker.confirmMergeAction')
                  }
                  busy={submitting}
                  disabled={submitting || isReadOnly}
                  onPress={() => void handleSubmit(true)}
                />
                <SecondaryButton
                  label={t('meetings.detail.speaker.confirmMergeCancel')}
                  disabled={submitting}
                  onPress={() => setPendingMerge(null)}
                />
              </View>
            </View>
          ) : (
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  submitting
                    ? t('meetings.detail.speaker.saving')
                    : t('meetings.detail.speaker.saveButton')
                }
                busy={submitting}
                disabled={submitting || isReadOnly}
                onPress={() => void handleSubmit(false)}
              />
              <SecondaryButton
                label={t('meetings.detail.speaker.cancel')}
                disabled={submitting}
                onPress={handleRequestClose}
              />
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
