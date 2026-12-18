// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Zalo / Group Chat Recap modal (issue #9718, Refs #4889, Slice 3s):
// Deterministic AI-off plain-text recap prefilled immediately from published minutes (works 100%
// with AI off and offline, zero raw UUID leaks, excludes unreviewed AI-tainted drafts and redacted
// minutes), with optional lazy Vy rewrite (`meetings.chatRecap.status` + `meetings.chatRecap.write`)
// clearly marked as a Vy suggestion for human review and editing before manual Copy or Share.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingChatRecapStatus,
  writeMeetingChatRecap,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildDeterministicChatRecap,
  canRequestVyChatRecap,
  chatRecapBlockedReasonKey,
  chatRecapRunErrorCodeKey,
  formatAskEstimateCost,
  safeMeetingErrorKey,
  type MeetingChatRecapAnswer,
  type MeetingChatRecapStatus,
  type MeetingResults,
  type OrgMemberSummary,
} from './model.ts';

interface ChatRecapModalProps {
  visible: boolean;
  meetingId: string;
  meetingTitle: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  orgMembers: readonly OrgMemberSummary[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  resultsRestricted: boolean;
  sharePort: SharePort;
  onClose: () => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

type RecapSource = 'deterministic' | 'vy';

function formatChatRecapActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'chat-recap-busy') &&
    outcome.retryAfterSeconds
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

export function ChatRecapModal(props: ChatRecapModalProps) {
  const {
    visible,
    meetingId,
    meetingTitle,
    heldAtLabel,
    results,
    orgMembers,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly,
    accessRevoked,
    resultsRestricted,
    sharePort,
    onClose,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [shorter, setShorter] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const [recapSource, setRecapSource] = useState<RecapSource>('deterministic');
  const [vyAnswer, setVyAnswer] = useState<MeetingChatRecapAnswer | null>(null);
  const [vyShorter, setVyShorter] = useState<boolean | null>(null);
  const [vyLoading, setVyLoading] = useState(false);
  const [vyError, setVyError] = useState<string | null>(null);
  const [writeBlockedReason, setWriteBlockedReason] = useState<'redacted' | 'not_published' | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const onCloseRef = useRef(onClose);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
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
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  const deterministicFull = useMemo(
    () =>
      buildDeterministicChatRecap({
        title: meetingTitle,
        heldAtLabel,
        results,
        orgMembers,
        locale,
        shorter: false,
      }),
    [meetingTitle, heldAtLabel, results, orgMembers, locale],
  );

  const deterministic = useMemo(
    () =>
      shorter
        ? buildDeterministicChatRecap({
            title: meetingTitle,
            heldAtLabel,
            results,
            orgMembers,
            locale,
            shorter: true,
          })
        : deterministicFull,
    [shorter, deterministicFull, meetingTitle, heldAtLabel, results, orgMembers, locale],
  );

  const deterministicFullRef = useRef(deterministicFull);
  deterministicFullRef.current = deterministicFull;

  // Full clean reset on modal open/close or server/org/user/meeting switch.
  useEffect(() => {
    actingRef.current = false;
    requestSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setShorter(false);
    setHasUserEdited(false);
    setRecapSource('deterministic');
    setVyAnswer(null);
    setVyShorter(null);
    setVyLoading(false);
    setVyError(null);
    setWriteBlockedReason(null);
    setCopied(false);
    setShareFeedback(null);
    const initial = deterministicFullRef.current;
    setDraftText(initial.ready ? initial.text : '');
  }, [visible, currentScope]);

  // Keep unedited deterministic preview synced if orgMembers or results refresh while open.
  useEffect(() => {
    if (!visible || hasUserEdited || recapSource !== 'deterministic') return;
    setDraftText(deterministic.ready ? deterministic.text : '');
  }, [visible, hasUserEdited, recapSource, deterministic.ready, deterministic.text]);

  // Close modal immediately if tenant/account session changes; cancel in-flight Vy if device goes offline.
  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const sameReadableTenant =
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!sameReadableTenant && mountedRef.current) {
        actingRef.current = false;
        requestSeqRef.current += 1;
        setVyLoading(false);
        onCloseRef.current();
        return;
      }
      if (cur.status === 'active' && cur.readOnly && mountedRef.current) {
        actingRef.current = false;
        requestSeqRef.current += 1;
        setVyLoading(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const canCallVy =
    !accessRevoked &&
    canRequestVyChatRecap({
      role,
      aiEnabled,
      isReadOnly,
      accessRevoked,
      resultsRestricted,
      results,
    });

  function isSameReadableTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return cur.status === 'active' && !cur.readOnly && isSameReadableTenantEpoch(startEpoch);
  }

  const statusQueryKey = useMemo(
    () => ['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Audited read (`meetings.chatRecap.status`): strictly lazy (only when modal is visible AND AI/online/eligible).
  const statusQuery = useQuery<MeetingChatRecapStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingChatRecapStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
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
    enabled: visible && canCallVy,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = statusQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    }
  }, [statusQuery.error]);

  const serverStatus = canCallVy ? statusQuery.data : undefined;
  const serverBlockedReason =
    serverStatus &&
    !serverStatus.ready &&
    (serverStatus.notReadyReason === 'redacted' || serverStatus.notReadyReason === 'not_published')
      ? serverStatus.notReadyReason
      : null;

  const effectiveBlockedReason =
    writeBlockedReason ?? serverBlockedReason ?? (!deterministic.ready ? deterministic.notReadyReason : null);
  const canShareRecap =
    !accessRevoked &&
    !resultsRestricted &&
    effectiveBlockedReason === null &&
    draftText.trim().length > 0;

  function blockedBannerText(): string | null {
    switch (effectiveBlockedReason) {
      case 'redacted':
        return t('meetings.detail.chatRecap.blockedRedacted');
      case 'not_published':
        return t('meetings.detail.chatRecap.blockedNotPublished');
      case 'unreviewed_tainted':
        return t('meetings.detail.chatRecap.blockedUnreviewed');
      case 'empty':
        return t('meetings.detail.chatRecap.blockedEmpty');
      default:
        return null;
    }
  }

  function handleRequestClose() {
    if (vyLoading) return;
    actingRef.current = false;
    requestSeqRef.current += 1;
    onClose();
  }

  function handleSelectLength(nextShorter: boolean) {
    if (vyLoading || nextShorter === shorter) return;
    setShorter(nextShorter);
    setCopied(false);
    setShareFeedback(null);
    if (recapSource === 'deterministic') {
      const rebuilt = buildDeterministicChatRecap({
        title: meetingTitle,
        heldAtLabel,
        results,
        orgMembers,
        locale,
        shorter: nextShorter,
      });
      setDraftText(rebuilt.ready ? rebuilt.text : '');
      setHasUserEdited(false);
    }
  }

  function handleResetDeterministic() {
    if (vyLoading) return;
    const rebuilt = buildDeterministicChatRecap({
      title: meetingTitle,
      heldAtLabel,
      results,
      orgMembers,
      locale,
      shorter,
    });
    setRecapSource('deterministic');
    setHasUserEdited(false);
    setCopied(false);
    setShareFeedback(null);
    setDraftText(rebuilt.ready ? rebuilt.text : '');
  }

  async function handleCopyRecap() {
    const trimmed = draftText.trim();
    if (!canShareRecap || trimmed.length === 0) return;
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    const ok = await sharePort.copyText(trimmed);
    if (!mountedRef.current || scopeRef.current !== activeScope || !isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    setCopied(ok);
    setShareFeedback(
      ok
        ? { tone: 'info', text: t('meetings.detail.chatRecap.copiedSuccess') }
        : { tone: 'danger', text: t('meetings.detail.chatRecap.copyError') },
    );
  }

  async function handleShareRecap() {
    const trimmed = draftText.trim();
    if (!canShareRecap || trimmed.length === 0) return;
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    const result = await sharePort.shareText({
      title: meetingTitle.trim() || undefined,
      message: trimmed,
    });
    if (!mountedRef.current || scopeRef.current !== activeScope || !isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    if (result === 'shared') {
      setShareFeedback({ tone: 'info', text: t('meetings.detail.chatRecap.sharedSuccess') });
    } else if (result === 'dismissed') {
      setShareFeedback(null);
    } else {
      setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.shareUnavailable') });
    }
  }

  async function handleAskVyRewrite() {
    if (!visible || !canCallVy || actingRef.current || !serverStatus?.ready || !serverStatus.available) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const requestedShorter = shorter;
    actingRef.current = true;
    setVyLoading(true);
    setVyError(null);
    setCopied(false);
    setShareFeedback(null);

    try {
      const outcome = await writeMeetingChatRecap(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          shorter: requestedShorter,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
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
        if (outcome.reason === 'chat-recap-redacted' || outcome.reason === 'chat-recap-not-published') {
          setWriteBlockedReason(outcome.reason === 'chat-recap-redacted' ? 'redacted' : 'not_published');
          setRecapSource('deterministic');
          setVyAnswer(null);
          setVyShorter(null);
          setVyError(null);
          setHasUserEdited(false);
          setDraftText('');
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
          return;
        }
        setVyError(formatChatRecapActionError(outcome));
        return;
      }

      const answer = outcome.value;
      setVyAnswer(answer);
      if (answer.state === 'written' && answer.lines.length > 0) {
        setRecapSource('vy');
        setVyShorter(requestedShorter);
        setHasUserEdited(false);
        setDraftText(answer.lines.join('\n'));
      } else {
        setRecapSource('deterministic');
        setVyShorter(null);
        setHasUserEdited(false);
        const rebuilt = buildDeterministicChatRecap({
          title: meetingTitle,
          heldAtLabel,
          results,
          orgMembers,
          locale,
          shorter: requestedShorter,
        });
        setDraftText(rebuilt.ready ? rebuilt.text : '');
      }
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        setVyLoading(false);
      }
    }
  }

  const estimate = serverStatus?.estimate ?? null;
  const estimateTotalTokens = estimate ? estimate.inputTokens + estimate.outputTokens : null;
  const formattedCost = estimate ? formatAskEstimateCost(estimate.cost, locale) : null;
  const blockedVyKey = serverStatus ? chatRecapBlockedReasonKey(serverStatus.reason) : null;
  const blockedMessage = blockedBannerText();
  const isVyOutOfSync = recapSource === 'vy' && vyShorter !== null && vyShorter !== shorter;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleRequestClose}
    >
      <View style={[styles.scrollContainer, { backgroundColor: palette.background }]}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Title>{t('meetings.detail.chatRecap.modalTitle')}</Title>
            </View>
            <LinkButton
              label={t('meetings.detail.chatRecap.close')}
              onPress={handleRequestClose}
              disabled={vyLoading}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.chatRecap.modalSubtitle')}</Body>

          {blockedMessage ? (
            <Banner tone="warn">
              <Body tone="warning">{blockedMessage}</Body>
            </Banner>
          ) : (
            <>
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.chatRecap.lengthLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.chatRecap.lengthFull')}
                    accessibilityState={{ selected: !shorter, disabled: vyLoading }}
                    disabled={vyLoading}
                    onPress={() => handleSelectLength(false)}
                    style={[
                      styles.secondaryButton,
                      {
                        backgroundColor: !shorter ? palette.badgeBg : palette.surface,
                        borderColor: !shorter ? palette.primary : palette.border,
                        opacity: vyLoading ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.buttonText,
                        { color: !shorter ? palette.badgeText : palette.text },
                      ]}
                    >
                      {t('meetings.detail.chatRecap.lengthFull')}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.chatRecap.lengthShorter')}
                    accessibilityState={{ selected: shorter, disabled: vyLoading }}
                    disabled={vyLoading}
                    onPress={() => handleSelectLength(true)}
                    style={[
                      styles.secondaryButton,
                      {
                        backgroundColor: shorter ? palette.badgeBg : palette.surface,
                        borderColor: shorter ? palette.primary : palette.border,
                        opacity: vyLoading ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.buttonText,
                        { color: shorter ? palette.badgeText : palette.text },
                      ]}
                    >
                      {t('meetings.detail.chatRecap.lengthShorter')}
                    </Text>
                  </Pressable>
                </View>
              </View>

              {recapSource === 'vy' ? (
                <Banner tone="warn">
                  <Badge label={t('meetings.detail.chatRecap.vyBadge')} tone="warn" />
                  <Body tone="warning">{t('meetings.detail.chatRecap.vyTaintedNotice')}</Body>
                  {isVyOutOfSync ? (
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyLengthOutOfSync')}</Body>
                  ) : null}
                </Banner>
              ) : (
                <View style={{ gap: 6 }}>
                  <Badge label={t('meetings.detail.chatRecap.codeBuiltBadge')} tone="info" />
                  <Body tone="muted">{t('meetings.detail.chatRecap.codeBuiltNote')}</Body>
                  {deterministic.totalBulletCount > deterministic.shownBulletCount ? (
                    <Body tone="muted">
                      {t('meetings.detail.chatRecap.cutNote', {
                        shown: String(deterministic.shownBulletCount),
                        total: String(deterministic.totalBulletCount),
                      })}
                    </Body>
                  ) : null}
                  {deterministic.omittedContactCount > 0 ? (
                    <Body tone="muted">
                      {t('meetings.detail.chatRecap.omittedContactNote', {
                        count: String(deterministic.omittedContactCount),
                      })}
                    </Body>
                  ) : null}
                </View>
              )}

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.chatRecap.previewLabel')}
                </Text>
                <TextInput
                  multiline
                  editable={!vyLoading}
                  value={draftText}
                  onChangeText={(next) => {
                    setDraftText(next);
                    setHasUserEdited(true);
                    setCopied(false);
                    setShareFeedback(null);
                  }}
                  placeholder={t('meetings.detail.chatRecap.previewPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.chatRecap.previewA11y')}
                  textAlignVertical="top"
                  style={[
                    styles.input,
                    {
                      minHeight: 168,
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                />
                {hasUserEdited || recapSource === 'vy' ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <LinkButton
                      label={t('meetings.detail.chatRecap.resetDeterministic')}
                      onPress={handleResetDeterministic}
                      disabled={vyLoading}
                    />
                  </View>
                ) : null}
              </View>

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('meetings.detail.chatRecap.shareButton')}
                  accessibilityLabel={t('meetings.detail.chatRecap.shareButtonA11y')}
                  onPress={() => void handleShareRecap()}
                  disabled={!canShareRecap || vyLoading}
                />
                <SecondaryButton
                  label={
                    copied
                      ? t('meetings.detail.chatRecap.copiedButton')
                      : t('meetings.detail.chatRecap.copyButton')
                  }
                  onPress={() => void handleCopyRecap()}
                  disabled={!canShareRecap || vyLoading}
                />
              </View>

              {shareFeedback ? (
                <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                  <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {shareFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                ]}
              >
                <SectionHeading>{t('meetings.detail.chatRecap.vyHeading')}</SectionHeading>

                {!aiEnabled ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.aiOffNote')}</Body>
                ) : isReadOnly ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.offlineNote')}</Body>
                ) : role === 'viewer' ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.viewerNote')}</Body>
                ) : !canCallVy ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                ) : statusQuery.isPending || (statusQuery.isFetching && !statusQuery.data) ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator color={palette.primary} />
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyStatusLoading')}</Body>
                  </View>
                ) : statusQuery.error && statusQuery.error.message !== 'stale-session' ? (
                  <Body tone="danger">
                    {formatChatRecapActionError({
                      reason: statusQuery.error.reason ?? 'refused',
                      retryAfterSeconds: statusQuery.error.retryAfterSeconds ?? null,
                    })}
                  </Body>
                ) : serverStatus && !serverStatus.ready ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                ) : serverStatus?.ready && serverStatus.available ? (
                  <View style={{ gap: 8 }}>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={
                          vyLoading
                            ? t('meetings.detail.chatRecap.vyLoading')
                            : vyAnswer
                              ? t('meetings.detail.chatRecap.vyAgainButton')
                              : t('meetings.detail.chatRecap.vyButton')
                        }
                        busy={vyLoading}
                        disabled={vyLoading}
                        onPress={() => void handleAskVyRewrite()}
                      />
                    </View>
                    {estimateTotalTokens !== null ? (
                      <Body tone="muted">
                        {formattedCost
                          ? t('meetings.detail.chatRecap.vyEstimateCost', {
                              tokens: formatNumberForLocale(estimateTotalTokens, locale),
                              cost: formattedCost,
                            })
                          : t('meetings.detail.chatRecap.vyEstimateTokens', {
                              tokens: formatNumberForLocale(estimateTotalTokens, locale),
                            })}
                      </Body>
                    ) : null}
                  </View>
                ) : blockedVyKey ? (
                  <Body tone="muted">{t(blockedVyKey)}</Body>
                ) : (
                  <Body tone="muted">{t('meetings.detail.chatRecap.aiOffNote')}</Body>
                )}

                {vyAnswer?.state === 'fallback' ? (
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.chatRecap.fallbackNote')}</Body>
                    {vyAnswer.errorCode ? (
                      <Body tone="muted">{t(chatRecapRunErrorCodeKey(vyAnswer.errorCode))}</Body>
                    ) : null}
                  </Banner>
                ) : vyAnswer?.state === 'none' ? (
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                  </Banner>
                ) : null}

                {vyError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{vyError}</Body>
                  </Banner>
                ) : null}
              </View>
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
