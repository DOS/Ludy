// SPDX-License-Identifier: AGPL-3.0-only
// Recorder Bilingual Minutes Review & Publish modal (issue #9775, Refs #4889, Slice 3x):
// Loads published translation source segments (100% AI-off), prefills editable per-segment inputs from
// fresh private translation or existing published version (or blank manual typing with 1-tap
// "Copy original" per segment), validates completeness/hidden chars/size, and publishes via
// `meetings.minutesVersion.publish`.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, TextInput, View } from 'react-native';
import type { SessionState } from '../../auth/session.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingTranslationSource,
  publishMeetingMinutesVersion,
  type MeetingActionFailureReason,
} from './actions.ts';
import { hasVisibleHermesText, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildMinutesVersionPublishPayload,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  prefillMinutesVersionDraft,
  safeMeetingErrorKey,
  stripMinutesVersionHiddenAndLoneSurrogates,
  TRANSLATION_SEGMENT_TEXT_MAX,
  translationLanguageNameKey,
  type MinutesVersion,
  type TranslationSource,
  type TranslationTarget,
  type TranslationView,
} from './model.ts';

interface MinutesVersionPublishModalProps {
  visible: boolean;
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  targetLanguages: readonly TranslationTarget[];
  initialLanguage: TranslationTarget;
  freshTranslations: readonly TranslationView[];
  publishedVersions: readonly MinutesVersion[];
  runIdsByLanguage: Readonly<Record<string, string>>;
  onPublished: (language: TranslationTarget) => void;
  onClose: () => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function formatPublishError(outcome: {
  reason: MeetingActionFailureReason;
  code?: string | null;
}): string {
  if (outcome.reason === 'followup-version-incomplete' || outcome.code === 'MINUTES_VERSION_INCOMPLETE') {
    return t('meetings.detail.minutesVersion.modal.error.incomplete');
  }
  if (outcome.reason === 'minutes-not-published') {
    return t('meetings.detail.minutesVersion.modal.error.notPublished');
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function segmentTitleLabel(key: string, decisionOrdinal: number, itemOrdinal: number): string {
  if (key === 'summary') return t('meetings.detail.minutesVersion.modal.segmentSummary');
  if (key.startsWith('decision:')) {
    return t('meetings.detail.minutesVersion.modal.segmentDecision', {
      index: String(decisionOrdinal),
    });
  }
  return t('meetings.detail.minutesVersion.modal.segmentItem', {
    index: String(itemOrdinal),
  });
}

function hasVisibleSegmentText(raw: string): boolean {
  return hasVisibleHermesText(raw);
}

function deduplicateTargetLanguages(
  languages: readonly TranslationTarget[],
): TranslationTarget[] {
  const seen = new Set<TranslationTarget>();
  const unique: TranslationTarget[] = [];
  for (const lang of languages) {
    if (seen.has(lang)) continue;
    seen.add(lang);
    unique.push(lang);
  }
  return unique;
}

/**
 * True only when the live session is an active, online session of exactly this user, server and
 * organization. Checked while rendering, so bilingual text never shows for another tenant or user.
 */
export function isStrictlyBoundPublishSession(
  state: SessionState,
  boundUserId: string | null,
  props: { userId: string | null; serverUrl: string; orgSlug: string },
): boolean {
  const { userId, serverUrl, orgSlug } = props;
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    boundUserId === userId &&
    state.status === 'active' &&
    !state.readOnly &&
    typeof serverUrl === 'string' &&
    serverUrl.length > 0 &&
    state.serverUrl === serverUrl &&
    typeof orgSlug === 'string' &&
    orgSlug.length > 0 &&
    state.orgSlug === orgSlug
  );
}

/** Scrubs each line for display and keeps the line breaks of a multi-line segment. */
export function sanitizePublishSegmentText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/)
    .map((line) => sanitizeHermesDisplayLine(line))
    .join('\n')
    .trim();
}

/** Original text as a draft: line breaks unified, and only what publishing refuses removed. */
export function copyableSegmentText(raw: string): string {
  return stripMinutesVersionHiddenAndLoneSurrogates(raw.replace(/[\u0085\u2028\u2029]/g, '\n'));
}

/** Own, non-blank run id of a language, or null. */
export function publishRunIdFor(
  runIdsByLanguage: Readonly<Record<string, unknown>>,
  language: TranslationTarget,
): string | null {
  if (!Object.hasOwn(runIdsByLanguage, language)) return null;
  const raw = runIdsByLanguage[language];
  if (typeof raw !== 'string') return null;
  const runId = raw.trim();
  return runId.length > 0 ? runId : null;
}

export function MinutesVersionPublishModal(props: MinutesVersionPublishModalProps) {
  const {
    visible,
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasPublishedMinutes,
    resultsRestricted,
    isReadOnly,
    accessRevoked,
    targetLanguages,
    initialLanguage,
    freshTranslations,
    publishedVersions,
    runIdsByLanguage,
    onPublished,
    onClose,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [selectedLang, setSelectedLang] = useState<TranslationTarget>(initialLanguage);
  const [source, setSource] = useState<TranslationSource | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isStaleError, setIsStaleError] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const mountedRef = useRef(true);
  const sourceLoadSeqRef = useRef(0);
  const reloadingRef = useRef(false);
  const closeRequestedRef = useRef(false);
  const observedEpochRef = useRef(meetingsCache.epoch());
  const visibleRef = useRef(visible);
  const publishActingRef = useRef(false);
  const publishSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const onPublishedRef = useRef(onPublished);
  const onCloseRef = useRef(onClose);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onPublishedRef.current = onPublished;
  }, [onPublished]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  const canPublish =
    isRecorder &&
    role !== 'viewer' &&
    hasPublishedMinutes &&
    !resultsRestricted &&
    !isReadOnly &&
    !accessRevoked;
  const sessionBound = isBoundOnlineTenantSession();
  const isOpen = visible && canPublish && sessionBound;
  const renderEpoch = meetingsCache.epoch();
  visibleRef.current = visible;

  function resetModalState() {
    sourceLoadSeqRef.current += 1;
    publishSeqRef.current += 1;
    publishActingRef.current = false;
    reloadingRef.current = false;
    setSource(null);
    setSourceLoading(false);
    setSourceError(null);
    setDraft({});
    setSubmitting(false);
    setSubmitError(null);
    setIsStaleError(false);
  }

  // Several guards can trip for one transition; the parent is asked to close once per opening.
  function requestCloseOnce() {
    if (closeRequestedRef.current) return;
    closeRequestedRef.current = true;
    onCloseRef.current();
  }

  function resetAndClose() {
    resetModalState();
    requestCloseOnce();
  }

  function handleScopeRevokedTeardown() {
    clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
    resetModalState();
    onScopeRevokedRef.current();
    requestCloseOnce();
  }

  function handleMeetingNotFoundTeardown() {
    evictNotFoundMeetingQueries(qc, { serverUrl, orgSlug, meetingId });
    resetModalState();
    onMeetingNotFoundRef.current();
    requestCloseOnce();
  }

  useEffect(() => {
    if (!visible) closeRequestedRef.current = false;
  }, [visible]);

  useEffect(() => {
    scopeRef.current = currentScope;
    observedEpochRef.current = meetingsCache.epoch();
    closeRequestedRef.current = false;
    resetModalState();
  }, [currentScope]);

  const uniqueTargetLanguages = useMemo(
    () => deduplicateTargetLanguages(targetLanguages),
    [targetLanguages],
  );

  const wasOpenRef = useRef(false);
  const candidateLang: TranslationTarget =
    isOpen && !wasOpenRef.current ? initialLanguage : selectedLang;
  const effectiveLang: TranslationTarget =
    uniqueTargetLanguages.length > 0 && !uniqueTargetLanguages.includes(candidateLang)
      ? uniqueTargetLanguages[0]!
      : candidateLang;

  const activeFresh = useMemo(
    () =>
      freshTranslations.find(
        (tr) => tr.stage === 'published' && !tr.stale && tr.to === effectiveLang,
      ) ?? null,
    [freshTranslations, effectiveLang],
  );

  const sourceFresh = useMemo(
    () =>
      source
        ? (freshTranslations.find(
            (tr) => tr.stage === 'published' && !tr.stale && tr.to === source.to,
          ) ?? null)
        : null,
    [freshTranslations, source],
  );

  const activePublished = useMemo(
    () => publishedVersions.find((ver) => ver.language === effectiveLang) ?? null,
    [publishedVersions, effectiveLang],
  );

  const activeFreshRef = useRef<TranslationView | null>(activeFresh);
  const activePublishedRef = useRef<MinutesVersion | null>(activePublished);
  activeFreshRef.current = activeFresh;
  activePublishedRef.current = activePublished;

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      observedEpochRef.current = meetingsCache.epoch();
      setSelectedLang(effectiveLang);
      setSubmitError(null);
      setIsStaleError(false);
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (visible) {
        resetAndClose();
      } else {
        resetModalState();
      }
    } else if (visible && canPublish && !sessionBound) {
      resetAndClose();
    } else if (isOpen && selectedLang !== effectiveLang) {
      resetModalState();
      setSelectedLang(effectiveLang);
    }
  }, [isOpen, visible, canPublish, sessionBound, effectiveLang, selectedLang]);

  function isBoundOnlineTenantSession(): boolean {
    return isStrictlyBoundPublishSession(session.state(), session.boundUserId(), {
      userId,
      serverUrl,
      orgSlug,
    });
  }

  // Stays subscribed while hidden, so a cache wipe between two openings is never missed.
  useEffect(() => {
    return session.subscribe(() => {
      if (!mountedRef.current) return;
      const liveEpoch = meetingsCache.epoch();
      const epochChanged = liveEpoch !== observedEpochRef.current;
      observedEpochRef.current = liveEpoch;
      if (visibleRef.current && (epochChanged || !isBoundOnlineTenantSession())) {
        resetAndClose();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  // `meetingsCache.clearScope` bumps the epoch without a session event: catch it on the next render.
  useEffect(() => {
    if (!isOpen || renderEpoch === observedEpochRef.current) return;
    observedEpochRef.current = renderEpoch;
    resetAndClose();
  }, [isOpen, renderEpoch]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isBoundOnlineTenantSession();
  }

  useEffect(() => {
    if (!isOpen) {
      sourceLoadSeqRef.current += 1;
      reloadingRef.current = false;
      setSourceLoading(false);
      return;
    }
    if (closeRequestedRef.current) return;
    const startEpoch = observedEpochRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      resetAndClose();
      return;
    }
    const activeScope = currentScope;
    const targetLang = effectiveLang;
    const seq = ++sourceLoadSeqRef.current;
    reloadingRef.current = true;
    setSourceLoading(true);
    setSourceError(null);
    setSubmitError(null);
    setIsStaleError(false);

    void loadMeetingTranslationSource(
      {
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => {
          if (
            !mountedRef.current ||
            scopeRef.current !== activeScope ||
            sourceLoadSeqRef.current !== seq ||
            !isSameOnlineTenantEpoch(startEpoch)
          ) {
            return;
          }
          void session.reportKernelError(err);
        },
      },
      {
        meetingId,
        stage: 'published',
        to: targetLang,
        role,
        isRecorder,
        accessRevoked,
      },
    )
      .then((outcome) => {
        if (
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          sourceLoadSeqRef.current !== seq
        ) {
          return;
        }
        reloadingRef.current = false;
        setSourceLoading(false);
        if (!isSameOnlineTenantEpoch(startEpoch)) {
          resetAndClose();
          return;
        }
        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            handleScopeRevokedTeardown();
            return;
          }
          if (outcome.reason === 'not-found') {
            handleMeetingNotFoundTeardown();
            return;
          }
          setSource(null);
          setDraft({});
          setSourceError(formatPublishError(outcome));
          return;
        }
        const matchedFresh =
          activeFreshRef.current && activeFreshRef.current.to === outcome.value.to
            ? activeFreshRef.current
            : null;
        const matchedPublished =
          activePublishedRef.current && activePublishedRef.current.language === outcome.value.to
            ? activePublishedRef.current
            : null;
        setSource(outcome.value);
        setDraft(
          prefillMinutesVersionDraft({
            sourceSegments: outcome.value.segments,
            freshTranslation: matchedFresh,
            existingVersion: matchedPublished,
          }),
        );
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          sourceLoadSeqRef.current !== seq
        ) {
          return;
        }
        if (!isSameOnlineTenantEpoch(startEpoch)) {
          resetAndClose();
          return;
        }
        reloadingRef.current = false;
        setSourceLoading(false);
        setSource(null);
        setDraft({});
        setSourceError(t(safeMeetingErrorKey('refused')));
      });
  }, [
    isOpen,
    effectiveLang,
    reloadTick,
    currentScope,
    client,
    meetingId,
    role,
    isRecorder,
    hasPublishedMinutes,
    resultsRestricted,
    isReadOnly,
    accessRevoked,
  ]);

  const missingCount = useMemo(() => {
    if (!source) return 0;
    return source.segments.filter((seg) => {
      const raw = Object.hasOwn(draft, seg.key) ? (draft[seg.key] ?? '') : '';
      return !hasVisibleSegmentText(raw);
    }).length;
  }, [source, draft]);

  const submitDisabled =
    !source ||
    source.segments.length === 0 ||
    submitting ||
    sourceLoading ||
    isStaleError ||
    isReadOnly ||
    accessRevoked ||
    !isRecorder ||
    role === 'viewer' ||
    !hasPublishedMinutes ||
    resultsRestricted ||
    source.to !== effectiveLang ||
    missingCount > 0;

  function handleReloadSource() {
    if (
      reloadingRef.current ||
      submitting ||
      publishActingRef.current ||
      sourceLoading ||
      isReadOnly ||
      accessRevoked
    ) {
      return;
    }
    reloadingRef.current = true;
    setReloadTick((n) => n + 1);
  }

  function handleRequestClose() {
    if (submitting || publishActingRef.current) return;
    resetModalState();
    onCloseRef.current();
  }

  function handleSelectLanguage(lang: TranslationTarget) {
    if (
      lang === effectiveLang ||
      submitting ||
      publishActingRef.current ||
      sourceLoading ||
      isReadOnly
    ) {
      return;
    }
    resetModalState();
    setSelectedLang(lang);
  }

  async function handleSubmit() {
    if (
      !source ||
      source.segments.length === 0 ||
      submitting ||
      publishActingRef.current ||
      sourceLoading ||
      isStaleError ||
      isReadOnly ||
      accessRevoked ||
      !isRecorder ||
      role === 'viewer' ||
      !hasPublishedMinutes ||
      resultsRestricted ||
      source.to !== effectiveLang
    ) {
      return;
    }

    const startEpoch = observedEpochRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      resetAndClose();
      return;
    }

    if (missingCount > 0) {
      setSubmitError(
        t('meetings.detail.minutesVersion.modal.missingNotice', {
          count: String(missingCount),
        }),
      );
      return;
    }

    const runId =
      sourceFresh && sourceFresh.to === source.to
        ? publishRunIdFor(runIdsByLanguage, source.to)
        : null;
    const precheck = buildMinutesVersionPublishPayload({
      meetingId,
      language: source.to,
      hash: source.hash,
      runId,
      sourceSegments: source.segments,
      draft,
    });
    if (!precheck.ok) {
      if (precheck.reason === 'incomplete') {
        setSubmitError(
          t('meetings.detail.minutesVersion.modal.missingNotice', {
            count: String(precheck.missingCount ?? missingCount),
          }),
        );
      } else if (precheck.reason === 'hidden-chars') {
        setSubmitError(t('meetings.detail.minutesVersion.modal.hiddenCharsError'));
      } else if (precheck.reason === 'segment-too-long') {
        setSubmitError(
          t('meetings.detail.minutesVersion.modal.segmentTooLongError', {
            max: String(TRANSLATION_SEGMENT_TEXT_MAX),
          }),
        );
      } else if (precheck.reason === 'too-large') {
        setSubmitError(t('meetings.detail.minutesVersion.modal.tooLargeError'));
      } else {
        setSubmitError(t('meetings.detail.error.invalidInput'));
      }
      return;
    }

    const activeScope = currentScope;
    const seq = ++publishSeqRef.current;
    publishActingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setIsStaleError(false);

    try {
      const outcome = await publishMeetingMinutesVersion(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !mountedRef.current ||
              scopeRef.current !== activeScope ||
              publishSeqRef.current !== seq ||
              !isSameOnlineTenantEpoch(startEpoch)
            ) {
              return;
            }
            void session.reportKernelError(err);
          },
        },
        {
          meetingId,
          language: source.to,
          hash: source.hash,
          runId,
          sourceSegments: source.segments,
          draft,
          role,
          isRecorder,
          hasPublishedMinutes,
          resultsRestricted,
          accessRevoked,
        },
      );

      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        publishSeqRef.current !== seq
      ) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        resetAndClose();
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedTeardown();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundTeardown();
          return;
        }
        if (
          outcome.reason === 'minutes-version-stale' ||
          outcome.reason === 'minutes-version-segments-invalid'
        ) {
          setIsStaleError(true);
        }
        setSubmitError(formatPublishError(outcome));
        return;
      }

      onPublishedRef.current(outcome.value.language);
      resetModalState();
      onCloseRef.current();
    } catch {
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        publishSeqRef.current !== seq
      ) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        resetAndClose();
        return;
      }
      setSubmitError(t(safeMeetingErrorKey('refused')));
    } finally {
      if (scopeRef.current === activeScope && publishSeqRef.current === seq) {
        publishActingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }

  // Effects scrub state after a commit; until then nothing of the old tenant, meeting or cache
  // epoch, and no error of a read-only or revoked view, may render.
  const contentLive =
    isOpen && scopeRef.current === currentScope && renderEpoch === observedEpochRef.current;
  const shownSource = contentLive ? source : null;
  const shownSourceError = contentLive ? sourceError : null;
  const shownSubmitError = contentLive ? submitError : null;

  let decisionIndex = 0;
  let itemIndex = 0;

  return (
    <Modal
      visible={isOpen}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleRequestClose}
    >
      <View style={{ flex: 1, backgroundColor: palette.background }}>
        <ScrollView
          style={[styles.scrollContainer, { backgroundColor: palette.background }]}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Title>{t('meetings.detail.minutesVersion.modal.title')}</Title>
            </View>
            <SecondaryButton
              label={t('meetings.detail.minutesVersion.modal.close')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">
            {activeFresh
              ? t('meetings.detail.minutesVersion.modal.reviewHint')
              : t('meetings.detail.minutesVersion.modal.manualHint')}
          </Body>

          {uniqueTargetLanguages.length > 1 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('meetings.detail.minutesVersion.modal.languageLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {uniqueTargetLanguages.map((lang) => (
                  <ChoiceChip
                    key={lang}
                    label={t(translationLanguageNameKey(lang))}
                    selected={effectiveLang === lang}
                    disabled={submitting || sourceLoading || isReadOnly}
                    onPress={() => handleSelectLanguage(lang)}
                  />
                ))}
              </View>
            </View>
          ) : (
            <View style={styles.actionsRow}>
              <Badge label={t(translationLanguageNameKey(effectiveLang))} tone="info" />
            </View>
          )}

          {sourceLoading ? (
            <View
              accessibilityLiveRegion="polite"
              style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 16 }}
            >
              <ActivityIndicator
                accessibilityLabel={t('meetings.detail.minutesVersion.modal.loadingSource')}
              />
              <Body tone="muted">{t('meetings.detail.minutesVersion.modal.loadingSource')}</Body>
            </View>
          ) : shownSourceError ? (
            <View style={{ gap: 8 }}>
              <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                <Banner tone="danger">
                  <Body tone="danger">{shownSourceError}</Body>
                </Banner>
              </View>
              <View style={{ alignSelf: 'flex-start' }}>
                <SecondaryButton
                  label={t('meetings.detail.minutesVersion.modal.reloadSource')}
                  disabled={submitting || isReadOnly || sourceLoading}
                  onPress={handleReloadSource}
                />
              </View>
            </View>
          ) : shownSource ? (
            <View style={{ gap: 12 }}>
              {shownSource.segments.map((seg) => {
                if (seg.key.startsWith('decision:')) decisionIndex += 1;
                if (seg.key.startsWith('item:')) itemIndex += 1;
                const heading = segmentTitleLabel(seg.key, decisionIndex, itemIndex);
                const aiSeg = sourceFresh?.segments.find((s) => s.key === seg.key) ?? null;

                return (
                  <View
                    key={seg.key}
                    style={[
                      styles.card,
                      {
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        gap: 8,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text
                        accessibilityRole="header"
                        style={[styles.meta, { color: palette.text, fontWeight: '700' }]}
                      >
                        {heading}
                      </Text>
                      <SecondaryButton
                        label={t('meetings.detail.minutesVersion.modal.copyOriginal')}
                        accessibilityLabel={`${t('meetings.detail.minutesVersion.modal.copyOriginal')}: ${heading}`}
                        disabled={submitting || isReadOnly || sourceLoading}
                        onPress={() => {
                          if (
                            submitting ||
                            publishActingRef.current ||
                            isReadOnly ||
                            sourceLoading
                          ) {
                            return;
                          }
                          // Publishing refuses hidden characters, and the recorder could not see them to delete them.
                          setDraft((prev) => ({
                            ...prev,
                            [seg.key]: copyableSegmentText(seg.text),
                          }));
                          if (submitError && !isStaleError) setSubmitError(null);
                        }}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.minutesVersion.modal.originalLabel')} ${sanitizePublishSegmentText(seg.text)}`}
                    </Text>

                    {aiSeg?.state === 'warn' ? (
                      <Banner
                        tone="warn"
                        accessibilityRole="alert"
                        accessibilityLiveRegion="polite"
                      >
                        <Body tone="warning">
                          {t('meetings.detail.minutesVersion.modal.warnHint')}
                        </Body>
                      </Banner>
                    ) : aiSeg?.state === 'refused' ? (
                      <Banner
                        tone="warn"
                        accessibilityRole="alert"
                        accessibilityLiveRegion="polite"
                      >
                        <Body tone="warning">
                          {t('meetings.detail.minutesVersion.modal.refusedHint')}
                        </Body>
                      </Banner>
                    ) : null}

                    <TextInput
                      accessibilityLabel={heading}
                      accessibilityState={{ disabled: submitting || isReadOnly || sourceLoading }}
                      value={Object.hasOwn(draft, seg.key) ? (draft[seg.key] ?? '') : ''}
                      onChangeText={(next) => {
                        if (
                          submitting ||
                          publishActingRef.current ||
                          isReadOnly ||
                          sourceLoading
                        ) {
                          return;
                        }
                        setDraft((prev) => ({ ...prev, [seg.key]: next }));
                        if (submitError && !isStaleError) setSubmitError(null);
                      }}
                      multiline
                      textAlignVertical="top"
                      editable={!submitting && !isReadOnly && !sourceLoading}
                      placeholder={t('meetings.detail.minutesVersion.modal.inputPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          minHeight: seg.key === 'summary' ? 110 : 68,
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                  </View>
                );
              })}

              {missingCount > 0 ? (
                <View accessibilityLiveRegion="polite">
                  <Banner tone="info">
                    <Body tone="muted">
                      {t('meetings.detail.minutesVersion.modal.missingNotice', {
                        count: String(missingCount),
                      })}
                    </Body>
                  </Banner>
                </View>
              ) : null}

              {shownSubmitError ? (
                <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                  <Banner tone="danger">
                    <View style={{ gap: 8 }}>
                      <Body tone="danger">{shownSubmitError}</Body>
                      {isStaleError ? (
                        <View style={{ alignSelf: 'flex-start' }}>
                          <SecondaryButton
                            label={t('meetings.detail.minutesVersion.modal.reloadSource')}
                            disabled={submitting || sourceLoading || isReadOnly}
                            onPress={handleReloadSource}
                          />
                        </View>
                      ) : null}
                    </View>
                  </Banner>
                </View>
              ) : null}

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    submitting
                      ? t('meetings.detail.minutesVersion.modal.submitting')
                      : t('meetings.detail.minutesVersion.modal.submit')
                  }
                  busy={submitting}
                  disabled={submitDisabled}
                  onPress={() => void handleSubmit()}
                />
                <SecondaryButton
                  label={t('meetings.detail.minutesVersion.modal.cancel')}
                  disabled={submitting}
                  onPress={handleRequestClose}
                />
              </View>
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}
