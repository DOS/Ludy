// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pre-publish PII redaction review modal (issue #9695, Refs #4889, Slice 3p):
// lazily fetches `meetings.transcript.redactCandidates` ONLY when explicitly opened by the recorder,
// groups candidates by surface with individual and group selection toggles, requires Alert.alert
// confirmation + `confirmed: true` for irreversible `meetings.transcript.redact`, and immediately
// evicts offline `meetingsCache` + invalidates affected React Query caches on success.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  DangerButton,
  LinkButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingRedactionCandidates,
  redactMeetingDraft,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildPreparedRedactionGroups,
  defaultRedactionSelectedKeys,
  invalidateMeetingQueriesAfterRedaction,
  isRedactionReloadableReason,
  REDACTION_CANDIDATES_MAX,
  REDACTION_SELECTIONS_MAX,
  redactionCandidateKey,
  redactionCandidateToken,
  redactionKindLabelKey,
  redactionSurfaceLabelKey,
  safeMeetingErrorKey,
  syncRedactionSelectedKeys,
  toggleRedactionCandidateKey,
  toggleRedactionSurfaceGroup,
  type MeetingRedactionCandidate,
  type MeetingRedactionCandidates,
  type MeetingRedactionSurface,
  type MeetingRedactionSurfaceSources,
  type MeetingTranscriptRedacted,
} from './model.ts';

const EMPTY_CANDIDATES: readonly MeetingRedactionCandidate[] = [];
// Audited sensitive read: avoid focus refetches and keep a long staleTime while the modal stays open.
const REDACT_CANDIDATES_STALE_MS = 5 * 60_000;

interface QueryReasonError extends Error {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}

export interface MeetingRedactionModalProps {
  visible: boolean;
  meetingId: string;
  canRedact: boolean;
  hasPublishedOnly: boolean;
  sources: MeetingRedactionSurfaceSources;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  onClose: () => void;
  onRedacted: (result: MeetingTranscriptRedacted) => Promise<void> | void;
  onReloadDraftSources: () => Promise<void> | void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function formatRedactionOutcomeError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function MeetingRedactionModal(props: MeetingRedactionModalProps) {
  const {
    visible,
    meetingId,
    canRedact,
    hasPublishedOnly,
    sources,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    onClose,
    onRedacted,
    onReloadDraftSources,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [selection, setSelection] = useState<{
    selected: Set<string>;
    tokens: Map<string, string>;
  }>(() => ({
    selected: new Set(),
    tokens: new Map(),
  }));
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{
    reason: MeetingActionFailureReason;
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const scopeRef = useRef(currentScope);
  const onCloseRef = useRef(onClose);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    actingRef.current = false;
    requestSeqRef.current += 1;
    wasOpenRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSelection({ selected: new Set(), tokens: new Map() });
    setSubmitting(false);
    setSubmitError(null);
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
        requestSeqRef.current += 1;
        setSubmitting(false);
        setSubmitError(null);
        onCloseRef.current();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const isOpen = visible && canRedact && role !== 'viewer' && isRecorder && !isReadOnly;

  const isSameReadableTenantSessionEpoch = useCallback(
    (startEpoch: number): boolean => {
      const cur = session.state();
      const bound = session.boundUserId();
      return (
        meetingsCache.epoch() === startEpoch &&
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId)
      );
    },
    [serverUrl, orgSlug, userId],
  );

  const isSameTenantSessionEpoch = useCallback(
    (startEpoch: number): boolean => {
      const cur = session.state();
      return (
        cur.status === 'active' &&
        !cur.readOnly &&
        isSameReadableTenantSessionEpoch(startEpoch)
      );
    },
    [isSameReadableTenantSessionEpoch],
  );

  const isSameTenantEpoch = useCallback(
    (activeScope: string, startEpoch: number): boolean =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch),
    [isSameTenantSessionEpoch],
  );

  const redactCandidatesQueryKey = useMemo(
    () =>
      ['meetings', 'redact-candidates', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // CRITICAL: audited read. Enabled ONLY when the recorder explicitly opens this modal.
  const candidatesQuery = useQuery<MeetingRedactionCandidates, QueryReasonError>({
    queryKey: redactCandidatesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingRedactionCandidates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedOnly,
        },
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
    enabled: isOpen,
    staleTime: REDACT_CANDIDATES_STALE_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  const refetchCandidates = candidatesQuery.refetch;

  useEffect(() => {
    const err = candidatesQuery.error;
    if (err && (err.reason === 'module-disabled' || err.reason === 'auth')) {
      if (err !== revokedErrRef.current) {
        revokedErrRef.current = err;
        onCloseRef.current();
        onScopeRevoked();
      }
    } else {
      revokedErrRef.current = null;
    }
    if (err && err.reason === 'not-found') {
      if (err !== notFoundErrRef.current) {
        notFoundErrRef.current = err;
        onCloseRef.current();
        onMeetingNotFound();
      }
    } else {
      notFoundErrRef.current = null;
    }
  }, [candidatesQuery.error, onScopeRevoked, onMeetingNotFound]);

  const candidates = candidatesQuery.data?.candidates ?? EMPTY_CANDIDATES;
  const candidateFingerprint = useMemo(
    () => candidates.map(redactionCandidateToken).join('|'),
    [candidates],
  );

  useEffect(() => {
    if (!isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        // Purge raw detected PII from React Query memory as soon as the modal closes so reopening
        // always reflects edits made to any draft surface and never retains PII in memory.
        qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
      }
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (justOpened) {
      setSubmitError(null);
      setSelection(syncRedactionSelectedKeys(candidates, new Set(), new Map()));
      return;
    }
    setSelection((prev) => syncRedactionSelectedKeys(candidates, prev.selected, prev.tokens));
  }, [isOpen, candidateFingerprint, candidatesQuery.dataUpdatedAt, candidates, qc, redactCandidatesQueryKey]);

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
    };
  }, [qc, redactCandidatesQueryKey]);

  const preparedGroups = useMemo(
    () => buildPreparedRedactionGroups(candidates, sources),
    [candidates, sources],
  );

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const candidate of candidates) {
      if (selection.selected.has(redactionCandidateKey(candidate))) {
        count += 1;
      }
    }
    return count;
  }, [candidates, selection.selected]);

  const handleToggleCandidate = useCallback((key: string, checked: boolean) => {
    setSelection((prev) => ({
      selected: toggleRedactionCandidateKey(prev.selected, key, checked),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, []);

  const handleToggleGroup = useCallback(
    (surface: MeetingRedactionSurface, selectGroup: boolean) => {
      setSelection((prev) => ({
        selected: toggleRedactionSurfaceGroup(candidates, prev.selected, surface, selectGroup),
        tokens: prev.tokens,
      }));
      setSubmitError(null);
    },
    [candidates],
  );

  const handleSelectAll = useCallback(() => {
    setSelection((prev) => ({
      selected: defaultRedactionSelectedKeys(candidates),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, [candidates]);

  const handleClearAll = useCallback(() => {
    setSelection((prev) => ({
      selected: new Set(),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, []);

  const handleRescan = useCallback(
    (resetSelection: boolean) => {
      if (submitting) return;
      setSubmitError(null);
      if (resetSelection) {
        setSelection({ selected: new Set(), tokens: new Map() });
      }
      void onReloadDraftSources();
      void refetchCandidates();
    },
    [submitting, onReloadDraftSources, refetchCandidates],
  );

  function handleRequestClose() {
    if (submitting) return;
    setSubmitError(null);
    onClose();
  }

  async function executeRedaction(
    snapshotCandidates: readonly MeetingRedactionCandidate[],
    snapshotSelectedKeys: ReadonlySet<string>,
    activeScope: string,
    startEpoch: number,
  ) {
    if (
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      !canRedact ||
      role === 'viewer' ||
      !isRecorder ||
      isReadOnly
    ) {
      return;
    }

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const outcome = await redactMeetingDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          confirmed: true,
          candidates: snapshotCandidates,
          selectedKeys: snapshotSelectedKeys,
          role,
          isRecorder,
          hasPublishedOnly,
        },
      );

      if (!outcome.ok) {
        if (!isSameTenantEpoch(activeScope, startEpoch) || requestSeqRef.current !== seq) {
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onClose();
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onClose();
          onMeetingNotFound();
          return;
        }
        setSubmitError({
          reason: outcome.reason,
          text: formatRedactionOutcomeError(outcome),
        });
        return;
      }

      // CRITICAL: purge pre-redaction offline snapshot and cached PII even if unmounted or flipped offline mid-mutation.
      if (isSameReadableTenantSessionEpoch(startEpoch)) {
        const curSession = session.state();
        const flippedOffline = curSession.status === 'active' && curSession.readOnly;
        await meetingsCache
          .evictMeeting({
            serverUrl,
            orgSlug,
            userId,
            meetingId,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
        await invalidateMeetingQueriesAfterRedaction(qc, {
          serverUrl,
          orgSlug,
          userId,
          meetingId,
          removeCachedMeetingData: flippedOffline,
        });
        await onRedacted(outcome.value);
      }

      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        isSameReadableTenantSessionEpoch(startEpoch) &&
        requestSeqRef.current === seq
      ) {
        setSubmitError(null);
        setSelection({ selected: new Set(), tokens: new Map() });
        onClose();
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

  function handleConfirmPress() {
    if (submitting || actingRef.current || selectedCount === 0 || !isOpen) return;
    const snapshotCandidates = candidates;
    const snapshotSelected = new Set(selection.selected);
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();

    Alert.alert(
      t('meetings.detail.redaction.confirmAlertTitle', { count: String(selectedCount) }),
      t('meetings.detail.redaction.confirmAlertBody'),
      [
        {
          text: t('meetings.detail.redaction.confirmAlertCancel'),
          style: 'cancel',
        },
        {
          text: t('meetings.detail.redaction.confirmAlertAction'),
          style: 'destructive',
          onPress: () => {
            void executeRedaction(snapshotCandidates, snapshotSelected, activeScope, startEpoch);
          },
        },
      ],
    );
  }

  const queryError = candidatesQuery.error;
  const queryErrorText =
    queryError && queryError.reason
      ? formatRedactionOutcomeError({
          reason: queryError.reason,
          retryAfterSeconds: queryError.retryAfterSeconds ?? null,
        })
      : queryError
        ? t('meetings.detail.error.refused')
        : null;
  const activeErrorText = submitError?.text ?? queryErrorText;
  const showReloadAction =
    Boolean(queryErrorText) || isRedactionReloadableReason(submitError?.reason);

  return (
    <Modal animationType="slide" visible={isOpen} onRequestClose={handleRequestClose}>
      <View
        style={[
          styles.scrollContainer,
          { backgroundColor: palette.background, paddingTop: 20 },
        ]}
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.row}>
            <Title>{t('meetings.detail.redaction.modalTitle')}</Title>
            <LinkButton
              label={t('meetings.detail.redaction.close')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.redaction.modalDesc')}</Body>

          <Banner tone="warn">
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.warning, fontWeight: '700' }]}>
                {t('meetings.detail.redaction.disclosuresTitle')}
              </Text>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureNoUndo')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureDropsCopies')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureDropsNotes')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureMedia')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureCodeOnly')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureNotScanned')}`}</Body>
            </View>
          </Banner>

          {candidatesQuery.data?.titleEditable === false ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.redaction.titleLockedNotice')}</Body>
            </Banner>
          ) : null}

          {candidatesQuery.data?.truncated ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('meetings.detail.redaction.truncatedNotice', {
                  max: String(REDACTION_CANDIDATES_MAX),
                })}
              </Body>
            </Banner>
          ) : null}

          {candidates.length > REDACTION_SELECTIONS_MAX ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('meetings.detail.redaction.batchCapNotice', {
                  max: String(REDACTION_SELECTIONS_MAX),
                })}
              </Body>
            </Banner>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
            >
              {t('meetings.detail.redaction.selectedCount', {
                selected: String(selectedCount),
                total: String(candidates.length),
              })}
            </Text>
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={t('meetings.detail.redaction.selectAll')}
                disabled={submitting || candidates.length === 0}
                onPress={handleSelectAll}
              />
              <SecondaryButton
                label={t('meetings.detail.redaction.clearAll')}
                disabled={submitting || selectedCount === 0}
                onPress={handleClearAll}
              />
              <SecondaryButton
                label={
                  candidatesQuery.isFetching
                    ? t('meetings.detail.redaction.rescanning')
                    : t('meetings.detail.redaction.rescan')
                }
                busy={candidatesQuery.isFetching}
                disabled={submitting}
                onPress={() => handleRescan(false)}
              />
            </View>
          </View>

          {candidatesQuery.isPending && !candidatesQuery.data ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.detail.redaction.loading')} />
              <Body tone="muted">{t('meetings.detail.redaction.loading')}</Body>
            </View>
          ) : null}

          {!candidatesQuery.isPending && candidates.length === 0 && !activeErrorText ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.redaction.empty')}</Body>
            </Banner>
          ) : null}

          {preparedGroups.map((group) => {
            const surfaceLabel = t(redactionSurfaceLabelKey(group.surface));
            const groupSelectedCount = group.items.reduce(
              (acc, entry) => (selection.selected.has(entry.key) ? acc + 1 : acc),
              0,
            );
            const allGroupSelected = groupSelectedCount === group.items.length;
            const atCapWithoutGroupRoom =
              !allGroupSelected && selectedCount >= REDACTION_SELECTIONS_MAX;

            return (
              <View key={group.surface} style={{ gap: 8 }}>
                <View style={styles.row}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <Text
                      accessibilityRole="header"
                      style={[styles.meta, { color: palette.text, fontWeight: '700' }]}
                    >
                      {surfaceLabel}
                    </Text>
                    <Badge label={String(group.items.length)} tone="info" />
                  </View>
                  <SecondaryButton
                    label={
                      allGroupSelected
                        ? t('meetings.detail.redaction.clearGroup')
                        : t('meetings.detail.redaction.selectGroup')
                    }
                    accessibilityLabel={
                      allGroupSelected
                        ? t('meetings.detail.redaction.clearGroupA11y', { surface: surfaceLabel })
                        : t('meetings.detail.redaction.selectGroupA11y', { surface: surfaceLabel })
                    }
                    disabled={submitting || atCapWithoutGroupRoom}
                    onPress={() => handleToggleGroup(group.surface, !allGroupSelected)}
                  />
                </View>

                {group.items.map((entry) => {
                  const { key, candidate, speaker, timeText, excerpt } = entry;
                  const checked = selection.selected.has(key);
                  const rowDisabled =
                    submitting || (!checked && selectedCount >= REDACTION_SELECTIONS_MAX);
                  const kindLabel = t(redactionKindLabelKey(candidate.kind));

                  return (
                    <Pressable
                      key={key}
                      accessibilityRole="checkbox"
                      accessibilityLabel={t('meetings.detail.redaction.checkboxA11y', {
                        kind: kindLabel,
                        match: candidate.matchText,
                      })}
                      accessibilityState={{ checked, disabled: rowDisabled }}
                      disabled={rowDisabled}
                      onPress={() => handleToggleCandidate(key, !checked)}
                      style={[
                        styles.card,
                        {
                          flexDirection: 'row',
                          alignItems: 'flex-start',
                          gap: 12,
                          minHeight: 48,
                          padding: 12,
                          borderColor: checked ? palette.primary : palette.border,
                          backgroundColor: palette.surface,
                          opacity: rowDisabled ? 0.55 : 1,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.checkboxBox,
                          {
                            marginTop: 2,
                            borderColor: checked ? palette.primary : palette.border,
                            backgroundColor: checked ? palette.primary : palette.background,
                          },
                        ]}
                      >
                        {checked ? (
                          <Text style={{ color: palette.primaryText, fontWeight: '700' }}>✓</Text>
                        ) : null}
                      </View>
                      <View style={{ flex: 1, gap: 6 }}>
                        <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                          <Badge label={kindLabel} tone="warn" />
                          {candidate.surface === 'meeting_result.decision' &&
                          candidate.decisionIndex !== null ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.redaction.decisionLabel', {
                                number: String(candidate.decisionIndex + 1),
                              })}
                            </Text>
                          ) : null}
                          {speaker && timeText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.redaction.speakerAt', {
                                speaker,
                                time: timeText,
                              })}
                            </Text>
                          ) : speaker ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>{speaker}</Text>
                          ) : timeText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>{timeText}</Text>
                          ) : null}
                        </View>
                        <Text style={[styles.body, { color: palette.text }]}>
                          {excerpt.before ? (
                            <Text style={{ color: palette.muted }}>{excerpt.before}</Text>
                          ) : null}
                          <Text
                            style={{
                              backgroundColor: palette.warningBg,
                              color: palette.warning,
                              fontWeight: '700',
                            }}
                          >
                            {excerpt.match}
                          </Text>
                          {excerpt.after ? (
                            <Text style={{ color: palette.muted }}>{excerpt.after}</Text>
                          ) : null}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {`${t('meetings.detail.redaction.markPrefix')} ${candidate.mark}`}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}

          {activeErrorText ? (
            <Banner tone="danger">
              <View style={{ gap: 8 }}>
                <Body tone="danger">{activeErrorText}</Body>
                {showReloadAction ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.detail.redaction.reloadPrompt')}
                      busy={candidatesQuery.isFetching}
                      disabled={submitting}
                      onPress={() => handleRescan(true)}
                    />
                  </View>
                ) : null}
              </View>
            </Banner>
          ) : null}

          <View style={styles.actionsRow}>
            <DangerButton
              label={
                submitting
                  ? t('meetings.detail.redaction.submitting')
                  : t('meetings.detail.redaction.confirmButton', {
                      count: String(selectedCount),
                    })
              }
              busy={submitting}
              disabled={submitting || selectedCount === 0 || isReadOnly}
              onPress={handleConfirmPress}
            />
            <SecondaryButton
              label={t('meetings.detail.redaction.close')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}
