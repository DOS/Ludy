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
  epoch?: number;
  scope?: string;
};

type RecapSource = 'deterministic' | 'vy';

function matchesReadableTenant(
  cur: ReturnType<typeof session.state>,
  bound: string | null,
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): boolean {
  const userMatches = userId !== null ? bound !== null && bound === userId : bound === null;
  return (
    cur.status === 'active' &&
    cur.serverUrl === serverUrl &&
    cur.orgSlug === orgSlug &&
    userMatches
  );
}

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
  const [copyShareMode, setCopyShareMode] = useState<'copy' | 'share' | null>(null);
  const [retryingStatus, setRetryingStatus] = useState(false);
  const [sessionInvalidated, setSessionInvalidated] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copyShareBusyRef = useRef(false);
  const retryActingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const copyShareSeqRef = useRef(0);
  const copyShareLockSeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const visibleRef = useRef(visible);
  const accessRevokedRef = useRef(accessRevoked);
  const resultsRestrictedRef = useRef(resultsRestricted);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const onCloseRef = useRef(onClose);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      copyShareBusyRef.current = false;
      retryActingRef.current = false;
      requestSeqRef.current += 1;
      copyShareSeqRef.current += 1;
      copyShareLockSeqRef.current += 1;
      retrySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    visibleRef.current = visible;
    accessRevokedRef.current = accessRevoked;
    resultsRestrictedRef.current = resultsRestricted;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
  }, [visible, accessRevoked, resultsRestricted, aiEnabled, isReadOnly]);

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

  useEffect(() => {
    deterministicFullRef.current = deterministicFull;
  }, [deterministicFull]);

  const statusQueryKey = useMemo(
    () => ['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Full clean reset on modal open/close or server/org/user/meeting switch.
  useEffect(() => {
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSessionInvalidated(false);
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
    setCopyShareMode(null);
    setRetryingStatus(false);
    const initial = deterministicFullRef.current;
    const canSeed =
      visible &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);
    setDraftText(canSeed && initial.ready ? initial.text : '');
  }, [visible, currentScope, serverUrl, orgSlug, userId]);

  // Keep unedited deterministic preview synced if orgMembers or results refresh while open.
  useEffect(() => {
    if (
      !visible ||
      sessionInvalidated ||
      accessRevoked ||
      resultsRestricted ||
      hasUserEdited ||
      recapSource !== 'deterministic' ||
      !matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    ) {
      return;
    }
    setDraftText(deterministic.ready ? deterministic.text : '');
  }, [
    visible,
    sessionInvalidated,
    accessRevoked,
    resultsRestricted,
    hasUserEdited,
    recapSource,
    deterministic.ready,
    deterministic.text,
    serverUrl,
    orgSlug,
    userId,
  ]);

  // Wipe draft/Vy state if access is revoked or results become restricted while open.
  useEffect(() => {
    if (!accessRevoked && !resultsRestricted) return;
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    setDraftText('');
    setHasUserEdited(false);
    setRecapSource('deterministic');
    setVyAnswer(null);
    setVyShorter(null);
    setVyLoading(false);
    setVyError(null);
    setWriteBlockedReason(null);
    setCopied(false);
    setShareFeedback(null);
    setCopyShareMode(null);
    setRetryingStatus(false);
    if (accessRevoked) {
      qc.removeQueries({ queryKey: statusQueryKey, exact: true });
    }
  }, [accessRevoked, resultsRestricted, statusQueryKey, qc]);

  // Cancel in-flight Vy and status retry when AI turns off or device enters offline read-only mode.
  useEffect(() => {
    if (aiEnabled && !isReadOnly) return;
    actingRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    retrySeqRef.current += 1;
    setVyLoading(false);
    setRetryingStatus(false);
    if (!aiEnabled) {
      setVyError(null);
    }
  }, [aiEnabled, isReadOnly]);

  // Close modal and wipe state immediately if tenant/account session changes; cancel in-flight Vy if device goes offline.
  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameReadableTenant =
        !epochChanged &&
        matchesReadableTenant(cur, bound, serverUrl, orgSlug, userId);
      if (!sameReadableTenant) {
        actingRef.current = false;
        copyShareBusyRef.current = false;
        retryActingRef.current = false;
        requestSeqRef.current += 1;
        copyShareSeqRef.current += 1;
        copyShareLockSeqRef.current += 1;
        retrySeqRef.current += 1;
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        if (mountedRef.current) {
          setSessionInvalidated(true);
          setShorter(false);
          setDraftText('');
          setHasUserEdited(false);
          setRecapSource('deterministic');
          setVyAnswer(null);
          setVyShorter(null);
          setVyLoading(false);
          setVyError(null);
          setWriteBlockedReason(null);
          setCopied(false);
          setShareFeedback(null);
          setCopyShareMode(null);
          setRetryingStatus(false);
          if (visibleRef.current) {
            onCloseRef.current();
          }
        }
        return;
      }
      if (cur.status === 'active' && cur.readOnly) {
        actingRef.current = false;
        retryActingRef.current = false;
        requestSeqRef.current += 1;
        retrySeqRef.current += 1;
        if (mountedRef.current) {
          setVyLoading(false);
          setRetryingStatus(false);
        }
      }
    });
  }, [serverUrl, orgSlug, userId, statusQueryKey, qc]);

  const sessionReadable =
    !sessionInvalidated &&
    matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);

  const canCallVy =
    sessionReadable &&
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
    return (
      meetingsCache.epoch() === startEpoch &&
      matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return cur.status === 'active' && !cur.readOnly && isSameReadableTenantEpoch(startEpoch);
  }

  // Audited read (`meetings.chatRecap.status`): strictly lazy (only when modal is visible AND AI/online/eligible).
  const statusQuery = useQuery<MeetingChatRecapStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      const startStatusSeq = retrySeqRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingChatRecapStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === startScope &&
              retrySeqRef.current === startStatusSeq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== startScope ||
        retrySeqRef.current !== startStatusSeq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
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
    if (!err || err.message === 'stale-session') {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      revokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      notFoundErrRef.current = null;
    }
    if (!visible || !canCallVy) {
      return;
    }
    if (err.scope && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    }
  }, [statusQuery.error, visible, canCallVy, serverUrl, orgSlug, userId, statusQueryKey, qc]);

  const normalizedMeetingId = meetingId.trim().toLowerCase();
  const serverStatus =
    canCallVy &&
    statusQuery.data &&
    (!statusQuery.data.meetingId || statusQuery.data.meetingId.trim().toLowerCase() === normalizedMeetingId)
      ? statusQuery.data
      : undefined;
  const serverBlockedReason =
    serverStatus &&
    !serverStatus.ready &&
    (serverStatus.notReadyReason === 'redacted' || serverStatus.notReadyReason === 'not_published')
      ? serverStatus.notReadyReason
      : null;

  const effectiveBlockedReason =
    writeBlockedReason ?? serverBlockedReason ?? (!deterministic.ready ? deterministic.notReadyReason : null);
  const canShareRecap =
    sessionReadable &&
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
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    if (mountedRef.current) {
      setVyLoading(false);
      setCopyShareMode(null);
      setRetryingStatus(false);
    }
    onClose();
  }

  function handleSelectLength(nextShorter: boolean) {
    if (vyLoading || actingRef.current || nextShorter === shorter) return;
    copyShareSeqRef.current += 1;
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
    if (vyLoading || actingRef.current) return;
    copyShareSeqRef.current += 1;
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
    if (
      !visible ||
      !visibleRef.current ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      !canShareRecap ||
      trimmed.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++copyShareSeqRef.current;
    const lockSeq = ++copyShareLockSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('copy');

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !actingRef.current &&
      scopeRef.current === activeScope &&
      copyShareSeqRef.current === seq &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const ok = await sharePort.copyText(trimmed);
      if (!isStillValid()) {
        return;
      }
      setCopied(ok);
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.chatRecap.copiedSuccess') }
          : { tone: 'danger', text: t('meetings.detail.chatRecap.copyError') },
      );
    } catch {
      if (isStillValid()) {
        setCopied(false);
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.copyError') });
      }
    } finally {
      if (scopeRef.current === activeScope && copyShareLockSeqRef.current === lockSeq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleShareRecap() {
    const trimmed = draftText.trim();
    if (
      !visible ||
      !visibleRef.current ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      !canShareRecap ||
      trimmed.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++copyShareSeqRef.current;
    const lockSeq = ++copyShareLockSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('share');

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !actingRef.current &&
      scopeRef.current === activeScope &&
      copyShareSeqRef.current === seq &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const result = await sharePort.shareText({
        title: meetingTitle.trim() || undefined,
        message: trimmed,
      });
      if (!isStillValid()) {
        return;
      }
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.chatRecap.sharedSuccess') });
      } else if (result === 'dismissed') {
        setShareFeedback(null);
      } else {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.shareUnavailable') });
      }
    } catch {
      if (isStillValid()) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === activeScope && copyShareLockSeqRef.current === lockSeq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !visible ||
      !visibleRef.current ||
      !canCallVy ||
      statusQuery.isFetching ||
      retryActingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++retrySeqRef.current;
    retryActingRef.current = true;
    setRetryingStatus(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query errors are surfaced through statusQuery.error.
    } finally {
      if (scopeRef.current === activeScope && retrySeqRef.current === seq) {
        retryActingRef.current = false;
        if (mountedRef.current) {
          setRetryingStatus(false);
        }
      }
    }
  }

  async function handleAskVyRewrite() {
    if (
      !visible ||
      !visibleRef.current ||
      !canCallVy ||
      vyLoading ||
      actingRef.current ||
      !serverStatus?.ready ||
      !serverStatus.available
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    copyShareSeqRef.current += 1;
    const requestedShorter = shorter;
    const hadUserEdits = hasUserEdited && draftText.trim().length > 0;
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
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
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
        !visibleRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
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
        if (
          outcome.reason === 'ai-budget' ||
          outcome.reason === 'ai-stopped' ||
          outcome.reason === 'chat-recap-off' ||
          outcome.reason === 'vy-not-allowed'
        ) {
          void qc.invalidateQueries({ queryKey: statusQueryKey, exact: true });
        }
        setVyError(formatChatRecapActionError(outcome));
        return;
      }

      const answer = outcome.value;
      setVyAnswer(answer);
      if (answer.errorCode === 'AI_BUDGET_EXHAUSTED' || answer.errorCode === 'AI_STOPPED') {
        void qc.invalidateQueries({ queryKey: statusQueryKey, exact: true });
      }
      if (answer.state === 'written' && answer.lines.length > 0) {
        setRecapSource('vy');
        setVyShorter(requestedShorter);
        setHasUserEdited(false);
        setDraftText(answer.lines.join('\n'));
      } else if (!hadUserEdits) {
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
    } catch {
      if (
        mountedRef.current &&
        visibleRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        aiEnabledRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyError(t('meetings.detail.chatRecap.codes.default'));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  const estimate = serverStatus?.estimate ?? null;
  const estimateTotalTokens = estimate ? estimate.inputTokens + estimate.outputTokens : null;
  const formattedCost = estimate ? formatAskEstimateCost(estimate.cost, locale) : null;
  const blockedVyKey = serverStatus ? chatRecapBlockedReasonKey(serverStatus.reason) : null;
  const blockedMessage = blockedBannerText();
  const isVyOutOfSync = recapSource === 'vy' && vyShorter !== null && vyShorter !== shorter;
  const retryBusy = statusQuery.isFetching || retryingStatus;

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
                    if (vyLoading || actingRef.current) return;
                    copyShareSeqRef.current += 1;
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
                  busy={copyShareMode === 'share'}
                  disabled={!canShareRecap || vyLoading || copyShareMode !== null}
                />
                <SecondaryButton
                  label={
                    copied
                      ? t('meetings.detail.chatRecap.copiedButton')
                      : t('meetings.detail.chatRecap.copyButton')
                  }
                  onPress={() => void handleCopyRecap()}
                  busy={copyShareMode === 'copy'}
                  disabled={!canShareRecap || vyLoading || copyShareMode !== null}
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
                  <View style={{ gap: 8 }}>
                    <Body tone="danger">
                      {formatChatRecapActionError({
                        reason: statusQuery.error.reason ?? 'refused',
                        retryAfterSeconds: statusQuery.error.retryAfterSeconds ?? null,
                      })}
                    </Body>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.prep.retry')}
                        busy={retryBusy}
                        disabled={retryBusy}
                        onPress={() => void handleRetryStatus()}
                      />
                    </View>
                  </View>
                ) : statusQuery.error && statusQuery.error.message === 'stale-session' ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.prep.retry')}
                      busy={retryBusy}
                      disabled={retryBusy}
                      onPress={() => void handleRetryStatus()}
                    />
                  </View>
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
