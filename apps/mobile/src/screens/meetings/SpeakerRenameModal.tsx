// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight modal sheet to rename a draft speaker across all matching transcript lines: deterministic attendee/contact quick-picks + optional Vy speakerSuggestions + custom name input + merge confirmation (issue #9459, #4889 Slice 3h).

import { useQuery } from '@tanstack/react-query';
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

/** Fail closed: a missing user or an unbound session never matches. */
function isBoundTo(bound: string | null, userId: string | null): boolean {
  return userId !== null && bound !== null && bound === userId;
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
  const timeText = option.seconds !== undefined ? formatTranscriptClock(option.seconds) : null;
  const suffix = timeText ? `${tag}, ${timeText}` : tag;
  const chipText = `${option.name} (${suffix})`;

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
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [customName, setCustomName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingMerge, setPendingMerge] = useState<{ label: string; name: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const onCloseRef = useRef(onClose);
  const onRenamedRef = useRef(onRenamed);
  const onLabelGoneRef = useRef(onLabelGone);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}:${targetLabel ?? ''}`;
  const scopeRef = useRef(currentScope);

  // Keep the latest callbacks and scope in refs without writing refs during render.
  useEffect(() => {
    onCloseRef.current = onClose;
    onRenamedRef.current = onRenamed;
    onLabelGoneRef.current = onLabelGone;
    onScopeRevokedRef.current = onScopeRevoked;
    onMeetingNotFoundRef.current = onMeetingNotFound;
    scopeRef.current = currentScope;
  }, [onClose, onRenamed, onLabelGone, onScopeRevoked, onMeetingNotFound, currentScope]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function resetModalState() {
    actingRef.current = false;
    requestSeqRef.current += 1;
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
    if (!visible) return undefined;
    const subscribedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isBoundTo(bound, userId) &&
        meetingsCache.epoch() === subscribedEpoch;
      if (!stillValid && mountedRef.current) {
        resetModalState();
        onCloseRef.current();
      }
    });
  }, [visible, serverUrl, orgSlug, userId]);

  const isOpen = visible && targetLabel !== null && role !== 'viewer' && isRecorder && !isReadOnly;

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

  const vySuggestionsQuery = useQuery<readonly MeetingSpeakerSuggestion[]>({
    queryKey: suggestionsQueryKey,
    queryFn: async ({ signal }) => {
      if (!summaryRunId) return [];
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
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

      const stillActive = !signal.aborted && isSameTenantEpoch(activeScope, startEpoch);

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onCloseRef.current();
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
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

  const quickPicksQueryKey = useMemo(
    () => ['meetings', 'speaker-links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const quickPicksQuery = useQuery<DeterministicSpeakerQuickPicks>({
    queryKey: quickPicksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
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

      const stillActive = !signal.aborted && isSameTenantEpoch(activeScope, startEpoch);

      if (!stillActive) {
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
    });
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
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isBoundTo(bound, userId)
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
    if (!mountedRef.current || actingRef.current || !targetLabel || isReadOnly || role === 'viewer' || !isRecorder) {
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

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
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
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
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
        setSubmitError(
          outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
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

  const normalizedTyped = normalizeSpeakerDisplayText(customName);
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

          {targetLabel ? (
            <Body tone="muted">
              {t('meetings.detail.speaker.modalSubtitle', {
                label: targetLabel,
                count: String(Math.max(1, affectedLineCount)),
              })}
            </Body>
          ) : null}

          {suggestionsLoading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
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
                    selected={normalizedTyped === option.name}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(option.name);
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
                    selected={normalizedTyped === option.name}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(option.name);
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
                    selected={normalizedTyped === option.name}
                    disabled={submitting || isReadOnly}
                    onPress={() => {
                      setCustomName(option.name);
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
            <Banner tone="danger">
              <Body tone="danger">{validationError}</Body>
            </Banner>
          ) : null}

          {submitError ? (
            <Banner tone="danger">
              <Body tone="danger">{submitError}</Body>
            </Banner>
          ) : null}

          {pendingMerge ? (
            <View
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
                  label: pendingMerge.label,
                  name: pendingMerge.name,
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
                  disabled={submitting}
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
