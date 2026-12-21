// SPDX-License-Identifier: AGPL-3.0-only
// Mobile shareable published-minutes link card: respects org switch, creates one-time public URLs, shares via Share.share, and revokes with Alert confirmation (issue #9286).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, PrimaryButton, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  createMeetingMinutesLink,
  loadMeetingMinutesLinks,
  revokeMeetingMinutesLink,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildMinutesShareUrl,
  canManageMeetingMinutesLinks,
  MINUTES_LINK_DAYS,
  MINUTES_LINKS_MAX,
  minutesLinkStateLabelKey,
  reconcileCreatedMinutesLink,
  resolveMinutesLinkPermissions,
  safeMeetingErrorKey,
  type CreatedMinutesLinkState,
  type MinutesLinkItem,
  type MinutesLinkItems,
} from './model.ts';

const LONE_SURROGATE_RE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const STRIP_SHARE_TITLE_CHARS_RE =
  /[\p{Cc}\p{Cf}\u034f\u115f\u1160\u180b-\u180e\u2800\u3164\uffa0\u{e0000}-\u{e007f}]/gu;
export const MINUTES_SHARE_TITLE_MAX = 200;
const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

/** Fail-closed binding: the session must be bound to exactly this non-empty user (#10968). */
export function isStrictlyBoundUser(bound: string | null, userId: string | null): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim() !== '' &&
    typeof bound === 'string' &&
    bound === userId
  );
}

/**
 * Native share sheet title: drops lone surrogates, control, format (bidi, zero-width) and tag
 * characters, folds newlines and runs of whitespace into one space, NFC-normalizes Vietnamese
 * diacritics and caps the result at MINUTES_SHARE_TITLE_MAX code points (#10968).
 */
export function cleanMinutesShareTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\s\u0085]+/gu, ' ')
    .replace(STRIP_SHARE_TITLE_CHARS_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return undefined;
  const points = Array.from(cleaned);
  return points.length > MINUTES_SHARE_TITLE_MAX
    ? points.slice(0, MINUTES_SHARE_TITLE_MAX).join('').trim()
    : cleaned;
}

/** A positive finite wait rounded up to whole seconds, else null (#10968). */
export function safeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.ceil(value);
}

/** A finite non-negative whole view count, else 0 (#10968). */
export function safeMinutesLinkViews(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export interface MinutesLinkCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasPublishedMinutes: boolean;
  locale: Locale;
  isReadOnly: boolean;
  sharePort: SharePort;
  onScopeRevoked?: () => void;
}

interface LatestMinutesLinkContext {
  isReadOnly: boolean;
  hasPublishedMinutes: boolean;
  canManage: boolean;
  isRecorder: boolean;
  role: OrgRole;
  client: ReturnType<typeof clientFor>;
  isSameTenantEpoch: (activeScope: string, startEpoch: number) => boolean;
  handleExecuteRevoke: (
    linkId: string,
    expectedScope?: string,
    expectedEpoch?: number,
  ) => Promise<void>;
}

export function MinutesLinkCard(props: MinutesLinkCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasPublishedMinutes,
    locale,
    isReadOnly,
    sharePort,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [createdLink, setCreatedLink] = useState<CreatedMinutesLinkState | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [sharingAction, setSharingAction] = useState<'share' | 'copy' | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  // Re-render trigger once session.bindUser settles: bindUser does not notify subscribers, and the
  // parent binds in its own post-commit effect, after this card first rendered unbound (#10968).
  const [, setBindingTick] = useState(0);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const canManage = canManageMeetingMinutesLinks({ isRecorder, role });

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const shareBusyRef = useRef(false);
  const alertOpenRef = useRef(false);
  const retryingRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const minValidFetchSeqRef = useRef(0);
  const latestFetchSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const shareActionSeqRef = useRef(0);
  const alertSeqRef = useRef(0);
  const revokedErrKeyRef = useRef<string | null>(null);
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const createdLinkRef = useRef<CreatedMinutesLinkState | null>(createdLink);
  createdLinkRef.current = createdLink;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;
  const latestRef = useRef<LatestMinutesLinkContext | null>(null);

  function clearCreatedLink() {
    if (createdLinkRef.current === null && !shareBusyRef.current) {
      return;
    }
    createdLinkRef.current = null;
    shareActionSeqRef.current += 1;
    shareBusyRef.current = false;
    if (!mountedRef.current) return;
    setCreatedLink(null);
    setSharingAction(null);
  }

  function resetTransientState() {
    mutationSeqRef.current += 1;
    shareActionSeqRef.current += 1;
    alertSeqRef.current += 1;
    minValidFetchSeqRef.current = fetchSeqRef.current;
    latestFetchSeqRef.current = fetchSeqRef.current;
    actingRef.current = false;
    shareBusyRef.current = false;
    alertOpenRef.current = false;
    createdLinkRef.current = null;
    if (!mountedRef.current) return;
    setCreatedLink(null);
    setCreating(false);
    setRevokingId(null);
    setSharingAction(null);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      shareBusyRef.current = false;
      alertOpenRef.current = false;
      createdLinkRef.current = null;
      mutationSeqRef.current += 1;
      shareActionSeqRef.current += 1;
      alertSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrKeyRef.current = null;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    if (isReadOnly || !hasPublishedMinutes || !canManage) {
      resetTransientState();
    }
  }, [isReadOnly, hasPublishedMinutes, canManage]);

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
        isStrictlyBoundUser(bound, userId);
      if (!stillValid) {
        resetTransientState();
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  // Late 401/403 replies from an earlier org, user, meeting or session epoch must never sign out
  // or step up whoever is active now (#10968).
  function fencedKernelError(activeScope: string, startEpoch: number, signal?: AbortSignal) {
    return (err: unknown) => {
      if (signal?.aborted) return;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (!isSameTenantSessionEpoch(startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  const awaitingBind =
    hasPublishedMinutes &&
    canManage &&
    !isReadOnly &&
    typeof userId === 'string' &&
    userId.trim() !== '' &&
    session.boundUserId() !== userId;

  useEffect(() => {
    if (!awaitingBind) return;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current) return;
      if (isStrictlyBoundUser(session.boundUserId(), userId)) {
        setBindingTick((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, userId]);

  const linksQueryKey = useMemo(
    () => ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<
    MinutesLinkItems,
    Error & {
      reason?: MeetingActionFailureReason;
      retryAfterSeconds?: number | null;
      scope?: string;
      epoch?: number;
    }
  >({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const fetchSeq = ++fetchSeqRef.current;
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingMinutesLinks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch, signal),
        },
        { meetingId, isRecorder, role },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundUser(bound, userId) &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: activeScope,
          epoch: startEpoch,
        });
      }

      if (scopeRef.current === activeScope) {
        latestFetchSeqRef.current = fetchSeq;
      }

      return outcome.value;
    },
    enabled:
      hasPublishedMinutes &&
      canManage &&
      !isReadOnly &&
      isStrictlyBoundUser(session.boundUserId(), userId),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const data = linksQuery.data ?? null;
  const errorReason = linksQuery.isError ? (linksQuery.error.reason ?? null) : null;
  const loadRetryAfter =
    errorReason === 'rate-limited' ? safeRetryAfterSeconds(linksQuery.error?.retryAfterSeconds) : null;

  useEffect(() => {
    const err = linksQuery.isError ? linksQuery.error : null;
    if (!err || !errorReason) {
      revokedErrKeyRef.current = null;
      return;
    }
    if (!mountedRef.current || scopeRef.current !== currentScope) {
      return;
    }
    const cur = session.state();
    const bound = session.boundUserId();
    const stillSameTenant =
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundUser(bound, userId) &&
      (err.scope === undefined || err.scope === currentScope) &&
      (err.epoch === undefined || meetingsCache.epoch() === err.epoch);
    if (!stillSameTenant) {
      return;
    }
    if (errorReason === 'module-disabled' || errorReason === 'auth') {
      clearCreatedLink();
      const errKey = `${currentScope}:${errorReason}`;
      if (revokedErrKeyRef.current !== errKey) {
        revokedErrKeyRef.current = errKey;
        purgeLinksCache();
        onScopeRevokedRef.current?.();
      }
    } else {
      revokedErrKeyRef.current = null;
    }
  }, [linksQuery.isError, linksQuery.error, errorReason, currentScope, serverUrl, orgSlug, userId]);

  // Share-link audit metadata (views, first viewed) must not outlive a revoked scope (#10968).
  function purgeLinksCache() {
    try {
      qc.removeQueries({ queryKey: linksQueryKey, exact: true });
    } catch {
      // A cache purge failure must never block the revocation handling around it.
    }
  }

  useEffect(() => {
    if (!createdLink || !data) return;
    const shouldReconcile =
      !data.enabled || latestFetchSeqRef.current > minValidFetchSeqRef.current;
    if (!shouldReconcile) return;
    if (reconcileCreatedMinutesLink(createdLink, data) === null) {
      clearCreatedLink();
      setFeedback((prev) => (prev?.tone === 'info' ? null : prev));
    }
  }, [data, linksQuery.dataUpdatedAt, linksQuery.isFetching, createdLink]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundUser(bound, userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function formatOutcomeError(outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null }): string {
    const wait = outcome.reason === 'rate-limited' ? safeRetryAfterSeconds(outcome.retryAfterSeconds) : null;
    return wait !== null
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(wait) })
      : t(safeMeetingErrorKey(outcome.reason));
  }

  async function handleCreateLink() {
    if (
      !mountedRef.current ||
      actingRef.current ||
      isReadOnly ||
      !hasPublishedMinutes ||
      !isRecorder ||
      !canManage
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const mySeq = ++mutationSeqRef.current;
    actingRef.current = true;
    setCreating(true);
    setFeedback(null);

    try {
      const outcome = await createMeetingMinutesLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch),
        },
        { meetingId, isRecorder, role },
      );

      if (mutationSeqRef.current !== mySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          clearCreatedLink();
          purgeLinksCache();
          setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
          onScopeRevokedRef.current?.();
          return;
        }
        if (
          outcome.reason === 'minutes-link-off' ||
          outcome.reason === 'minutes-not-published'
        ) {
          clearCreatedLink();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (
          outcome.reason === 'minutes-link-off' ||
          outcome.reason === 'minutes-link-limit' ||
          outcome.reason === 'minutes-not-published'
        ) {
          await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }).catch(() => undefined);
        }
        return;
      }

      const url = buildMinutesShareUrl(
        serverUrl,
        { path: outcome.value.path, token: outcome.value.token },
        { policy: SERVER_POLICY },
      );
      if (!url) {
        setFeedback({ tone: 'danger', text: t('meetings.minutesLink.error.invalidUrl') });
        await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }).catch(() => undefined);
        return;
      }

      const nextCreated: CreatedMinutesLinkState = {
        linkId: outcome.value.linkId,
        url,
        expiresAt: outcome.value.expiresAt,
      };
      minValidFetchSeqRef.current = fetchSeqRef.current;
      shareActionSeqRef.current += 1;
      shareBusyRef.current = false;
      createdLinkRef.current = nextCreated;
      setSharingAction(null);
      setCreatedLink(nextCreated);
      setFeedback({ tone: 'info', text: t('meetings.minutesLink.createdSuccess') });
      await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }).catch(() => undefined);
    } finally {
      if (mutationSeqRef.current === mySeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setCreating(false);
        }
      }
    }
  }

  async function handleShareCreatedLink() {
    const target = createdLinkRef.current;
    if (!mountedRef.current || !target || shareBusyRef.current || isReadOnly) {
      return;
    }
    const targetLinkId = target.linkId;
    const targetUrl = target.url;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++shareActionSeqRef.current;
    shareBusyRef.current = true;
    setSharingAction('share');

    try {
      let result: 'shared' | 'dismissed' | 'unavailable';
      try {
        const title = cleanMinutesShareTitle(meetingTitle);
        result = await sharePort.shareText(
          title === undefined ? { message: targetUrl } : { title, message: targetUrl },
        );
      } catch {
        result = 'unavailable';
      }
      if (
        !isSameTenantEpoch(activeScope, startEpoch) ||
        createdLinkRef.current?.linkId !== targetLinkId ||
        shareActionSeqRef.current !== seq
      ) {
        return;
      }
      if (result === 'shared') {
        setFeedback({ tone: 'info', text: t('meetings.minutesLink.sharedSuccess') });
      } else if (result === 'dismissed') {
        setFeedback(null);
      } else {
        setFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
      }
    } finally {
      if (shareActionSeqRef.current === seq && scopeRef.current === activeScope) {
        shareBusyRef.current = false;
        if (mountedRef.current) {
          setSharingAction(null);
        }
      }
    }
  }

  async function handleCopyCreatedLink() {
    const target = createdLinkRef.current;
    if (!mountedRef.current || !target || shareBusyRef.current || isReadOnly) {
      return;
    }
    const targetLinkId = target.linkId;
    const targetUrl = target.url;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++shareActionSeqRef.current;
    shareBusyRef.current = true;
    setSharingAction('copy');

    try {
      let copied: boolean;
      try {
        copied = await sharePort.copyText(targetUrl);
      } catch {
        copied = false;
      }
      if (
        !isSameTenantEpoch(activeScope, startEpoch) ||
        createdLinkRef.current?.linkId !== targetLinkId ||
        shareActionSeqRef.current !== seq
      ) {
        return;
      }
      setFeedback(
        copied
          ? { tone: 'info', text: t('meetings.minutesLink.copiedSuccess') }
          : { tone: 'danger', text: t('meetings.detail.shareUnavailable') },
      );
    } finally {
      if (shareActionSeqRef.current === seq && scopeRef.current === activeScope) {
        shareBusyRef.current = false;
        if (mountedRef.current) {
          setSharingAction(null);
        }
      }
    }
  }

  function handleDismissCreatedLink() {
    if (shareBusyRef.current) return;
    clearCreatedLink();
    setFeedback(null);
  }

  async function handleExecuteRevoke(
    linkId: string,
    expectedScope?: string,
    expectedEpoch?: number,
  ) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      isReadOnly ||
      !hasPublishedMinutes ||
      !canManage
    ) {
      return;
    }
    const startEpoch = expectedEpoch ?? meetingsCache.epoch();
    const activeScope = expectedScope ?? scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const mySeq = ++mutationSeqRef.current;
    actingRef.current = true;
    setRevokingId(linkId);
    setFeedback(null);

    try {
      const outcome = await revokeMeetingMinutesLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch),
        },
        { meetingId, linkId, isRecorder, role, confirmed: true },
      );

      if (mutationSeqRef.current !== mySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          clearCreatedLink();
          purgeLinksCache();
          setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
          onScopeRevokedRef.current?.();
          return;
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (outcome.reason === 'minutes-link-not-found') {
          if (createdLinkRef.current?.linkId === linkId) {
            clearCreatedLink();
          }
          await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }).catch(() => undefined);
        }
        return;
      }

      if (createdLinkRef.current?.linkId === linkId) {
        clearCreatedLink();
      }
      setFeedback({ tone: 'info', text: t('meetings.minutesLink.revokedSuccess') });
      await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }).catch(() => undefined);
    } finally {
      if (mutationSeqRef.current === mySeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRevokingId(null);
        }
      }
    }
  }

  latestRef.current = {
    isReadOnly,
    hasPublishedMinutes,
    canManage,
    isRecorder,
    role,
    client,
    isSameTenantEpoch,
    handleExecuteRevoke,
  };

  function handleConfirmRevoke(item: MinutesLinkItem) {
    const current = latestRef.current;
    if (
      !mountedRef.current ||
      !current ||
      actingRef.current ||
      alertOpenRef.current ||
      current.isReadOnly ||
      !current.hasPublishedMinutes ||
      !current.canManage
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    // Never open a destructive confirm for a scope, user or session that is no longer active (#10968).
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
        t('meetings.minutesLink.revokeConfirmTitle'),
        current.isRecorder
          ? t('meetings.minutesLink.revokeConfirmBody')
          : t('meetings.minutesLink.revokeConfirmManagerBody'),
        [
          {
            text: t('meetings.minutesLink.revokeCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.minutesLink.revokeConfirmAction'),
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
                !latest.hasPublishedMinutes ||
                !latest.canManage ||
                latest.isReadOnly ||
                !latest.isSameTenantEpoch(targetScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteRevoke(item.id, targetScope, startEpoch);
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

  function handleRetryLoad() {
    // Synchronous lock: isFetching only flips on the next render, so rapid double taps would
    // otherwise queue duplicate refetches (#10968).
    if (retryingRef.current || linksQuery.isFetching) return;
    retryingRef.current = true;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(linksQuery.refetch());
    } catch {
      retryingRef.current = false;
      return;
    }
    void pending
      .catch(() => undefined)
      .finally(() => {
        retryingRef.current = false;
      });
  }

  if (!hasPublishedMinutes || !canManage) {
    return null;
  }

  if (errorReason === 'module-disabled' || errorReason === 'auth' || errorReason === 'not-found') {
    return null;
  }

  if (data && !isRecorder && data.items.length === 0) {
    return null;
  }

  const permissions = data
    ? resolveMinutesLinkPermissions({
        isRecorder,
        role,
        hasPublishedMinutes,
        orgSwitchEnabled: data.enabled,
        items: data.items,
      })
    : null;

  const isAdminOrOwner = role === 'owner' || role === 'admin';

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.minutesLink.heading')}</SectionHeading>

      {isReadOnly ? (
        <Body tone="muted">{t('meetings.minutesLink.offline')}</Body>
      ) : linksQuery.isPending ? (
        <View
          accessible
          accessibilityLiveRegion="polite"
          accessibilityState={{ busy: true }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator accessibilityLabel={t('meetings.minutesLink.loading')} />
          <Body tone="muted">{t('meetings.minutesLink.loading')}</Body>
        </View>
      ) : linksQuery.isError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Banner tone="danger">
              <Body tone="danger">
                {loadRetryAfter !== null
                  ? t('meetings.detail.error.rateLimitedWait', {
                      seconds: String(loadRetryAfter),
                    })
                  : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                    ? t(safeMeetingErrorKey(errorReason))
                    : t('meetings.minutesLink.loadError')}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            busy={linksQuery.isFetching}
            disabled={linksQuery.isFetching}
            onPress={handleRetryLoad}
          />
        </View>
      ) : data && permissions ? (
        <View style={{ gap: 10 }}>
          <Body tone="muted">
            {isRecorder
              ? t('meetings.minutesLink.hint', { days: String(MINUTES_LINK_DAYS) })
              : t('meetings.minutesLink.managerHint')}
          </Body>

          {isRecorder ? (
            permissions.disabledByOrg ? (
              <Banner tone="info">
                <Body tone="muted">{t('meetings.minutesLink.disabledByOrg')}</Body>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {isAdminOrOwner
                    ? t('meetings.minutesLink.disabledAdminHint')
                    : t('meetings.minutesLink.disabledMemberHint')}
                </Text>
              </Banner>
            ) : (
              <View style={{ gap: 8 }}>
                <PrimaryButton
                  label={creating ? t('meetings.minutesLink.creating') : t('meetings.minutesLink.createButton')}
                  accessibilityLabel={t('meetings.minutesLink.createA11y')}
                  busy={creating}
                  disabled={creating || revokingId !== null || permissions.limitReached}
                  onPress={() => void handleCreateLink()}
                />
                {permissions.limitReached ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Banner tone="warn">
                      <Body tone="warning">
                        {t('meetings.minutesLink.limitReached', { max: String(MINUTES_LINKS_MAX) })}
                      </Body>
                    </Banner>
                  </View>
                ) : null}
              </View>
            )
          ) : null}

          {createdLink && !permissions.disabledByOrg ? (
            <View
              style={[
                styles.card,
                {
                  borderColor: palette.primary,
                  backgroundColor: palette.background,
                  padding: 12,
                },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('meetings.minutesLink.madeTitle')}
              </Text>
              <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                <Banner tone="warn">
                  <Body tone="warning">{t('meetings.minutesLink.madeWarn')}</Body>
                </Banner>
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('meetings.minutesLink.madeUntil', {
                  at: formatDateTimeShort(createdLink.expiresAt, locale),
                })}
              </Text>
              <Text selectable style={[styles.meta, { color: palette.text }]}>
                {createdLink.url}
              </Text>
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('meetings.minutesLink.shareButton')}
                  busy={sharingAction === 'share'}
                  disabled={sharingAction !== null}
                  onPress={() => void handleShareCreatedLink()}
                />
                <SecondaryButton
                  label={t('meetings.minutesLink.copyButton')}
                  busy={sharingAction === 'copy'}
                  disabled={sharingAction !== null}
                  onPress={() => void handleCopyCreatedLink()}
                />
                <SecondaryButton
                  label={t('meetings.minutesLink.dismissButton')}
                  disabled={sharingAction !== null}
                  onPress={handleDismissCreatedLink}
                />
              </View>
            </View>
          ) : null}

          {feedback ? (
            <View
              accessibilityRole={feedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
            >
              <Banner tone={feedback.tone}>
                <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
              </Banner>
            </View>
          ) : null}

          {data.items.length === 0 ? (
            <Body tone="muted">{t('meetings.minutesLink.empty')}</Body>
          ) : (
            <View style={{ gap: 8 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.minutesLink.listTitle')}
              </Text>
              {data.items.map((item) => {
                const stateBadgeTone =
                  item.state === 'live' ? 'success' : item.state === 'expired' ? 'warn' : 'info';
                const statusTimeText =
                  item.state === 'revoked' && item.revokedAt
                    ? t('meetings.minutesLink.revokedAt', {
                        at: formatDateTimeShort(item.revokedAt, locale),
                      })
                    : t('meetings.minutesLink.expiresAt', {
                        at: formatDateTimeShort(item.expiresAt, locale),
                      });
                const viewsText = t('meetings.minutesLink.views', {
                  count: String(safeMinutesLinkViews(item.views)),
                });
                const firstViewedText = item.firstViewedAt
                  ? t('meetings.minutesLink.firstViewed', {
                      at: formatDateTimeShort(item.firstViewedAt, locale),
                    })
                  : t('meetings.minutesLink.neverViewed');

                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      {
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        padding: 12,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Badge label={t(minutesLinkStateLabelKey(item.state))} tone={stateBadgeTone} />
                      <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
                        {t('meetings.minutesLink.createdAt', {
                          at: formatDateTimeShort(item.createdAt, locale),
                        })}
                      </Text>
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${statusTimeText} · ${viewsText} · ${firstViewedText}`}
                    </Text>
                    {item.state === 'live' ? (
                      <SecondaryButton
                        label={
                          revokingId === item.id
                            ? t('meetings.minutesLink.revoking')
                            : t('meetings.minutesLink.revokeButton')
                        }
                        accessibilityLabel={t('meetings.minutesLink.revokeA11y', {
                          at: formatDateTimeShort(item.createdAt, locale),
                        })}
                        busy={revokingId === item.id}
                        disabled={creating || revokingId !== null}
                        onPress={() => handleConfirmRevoke(item)}
                      />
                    ) : null}
                  </View>
                );
              })}
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('meetings.minutesLink.listNote')}
              </Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
