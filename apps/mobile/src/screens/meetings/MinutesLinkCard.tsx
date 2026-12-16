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
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const createdLinkRef = useRef<CreatedMinutesLinkState | null>(null);
  createdLinkRef.current = createdLink;
  const fetchSeqRef = useRef(0);
  const minValidFetchSeqRef = useRef(0);
  const awaitingCreateRefreshRef = useRef(false);
  const createdAtDataRef = useRef<MinutesLinkItems | null>(null);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    actingRef.current = false;
    createdLinkRef.current = null;
    minValidFetchSeqRef.current = fetchSeqRef.current;
    awaitingCreateRefreshRef.current = false;
    createdAtDataRef.current = null;
    setCreatedLink(null);
    setCreating(false);
    setRevokingId(null);
    setFeedback(null);
  }, [serverUrl, orgSlug, userId, meetingId]);

  const canManage = canManageMeetingMinutesLinks({ isRecorder, role });
  const linksQueryKey = useMemo(
    () => ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<
    MinutesLinkItems,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }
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
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.();
        }
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      if (
        fetchSeq > minValidFetchSeqRef.current &&
        mountedRef.current &&
        scopeRef.current === activeScope
      ) {
        const currentCreated = createdLinkRef.current;
        if (currentCreated && reconcileCreatedMinutesLink(currentCreated, outcome.value) === null) {
          createdLinkRef.current = null;
          setCreatedLink(null);
          setFeedback((prev) => (prev?.tone === 'info' ? null : prev));
        }
      }

      return outcome.value;
    },
    enabled: hasPublishedMinutes && canManage && !isReadOnly,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const data = linksQuery.data ?? null;

  useEffect(() => {
    if (!createdLink || !data) return;
    const shouldReconcile =
      !data.enabled || (!awaitingCreateRefreshRef.current && data !== createdAtDataRef.current);
    if (!shouldReconcile) return;
    if (reconcileCreatedMinutesLink(createdLink, data) === null) {
      createdLinkRef.current = null;
      setCreatedLink(null);
      setFeedback((prev) => (prev?.tone === 'info' ? null : prev));
    }
  }, [data, linksQuery.dataUpdatedAt, createdLink]);

  if (!hasPublishedMinutes || !canManage) {
    return null;
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    const cur = session.state();
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug
    );
  }

  function formatOutcomeError(outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null }): string {
    return outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
      : t(safeMeetingErrorKey(outcome.reason));
  }

  async function handleCreateLink() {
    if (!mountedRef.current || actingRef.current || isReadOnly || !isRecorder) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    actingRef.current = true;
    setCreating(true);
    setFeedback(null);

    try {
      const outcome = await createMeetingMinutesLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (
          outcome.reason === 'minutes-link-off' ||
          outcome.reason === 'minutes-link-limit' ||
          outcome.reason === 'minutes-not-published'
        ) {
          await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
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
        await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
        return;
      }

      const nextCreated: CreatedMinutesLinkState = {
        linkId: outcome.value.linkId,
        url,
        expiresAt: outcome.value.expiresAt,
      };
      minValidFetchSeqRef.current = fetchSeqRef.current;
      awaitingCreateRefreshRef.current = true;
      createdAtDataRef.current = qc.getQueryData<MinutesLinkItems>(linksQueryKey) ?? data;
      createdLinkRef.current = nextCreated;
      setCreatedLink(nextCreated);
      setFeedback({ tone: 'info', text: t('meetings.minutesLink.createdSuccess') });
      try {
        await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
      } finally {
        if (scopeRef.current === activeScope) {
          awaitingCreateRefreshRef.current = false;
        }
      }
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setCreating(false);
        }
      }
    }
  }

  async function handleShareCreatedLink() {
    if (!createdLink) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const result = await sharePort.shareText({ title: meetingTitle, message: createdLink.url });
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    if (result === 'shared') {
      setFeedback({ tone: 'info', text: t('meetings.minutesLink.sharedSuccess') });
    } else if (result === 'dismissed') {
      setFeedback(null);
    } else {
      setFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
    }
  }

  async function handleCopyCreatedLink() {
    if (!createdLink) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const copied = await sharePort.copyText(createdLink.url);
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    setFeedback(
      copied
        ? { tone: 'info', text: t('meetings.minutesLink.copiedSuccess') }
        : { tone: 'danger', text: t('meetings.detail.shareUnavailable') },
    );
  }

  async function handleExecuteRevoke(linkId: string) {
    if (!mountedRef.current || actingRef.current || isReadOnly || !canManage) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    actingRef.current = true;
    setRevokingId(linkId);
    setFeedback(null);

    try {
      const outcome = await revokeMeetingMinutesLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, linkId, isRecorder, role, confirmed: true },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (outcome.reason === 'minutes-link-not-found') {
          if (createdLinkRef.current?.linkId === linkId) {
            createdLinkRef.current = null;
          }
          setCreatedLink((prev) => (prev?.linkId === linkId ? null : prev));
          await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
        }
        return;
      }

      if (createdLinkRef.current?.linkId === linkId) {
        createdLinkRef.current = null;
      }
      setCreatedLink((prev) => (prev?.linkId === linkId ? null : prev));
      setFeedback({ tone: 'info', text: t('meetings.minutesLink.revokedSuccess') });
      await qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRevokingId(null);
        }
      }
    }
  }

  function handleConfirmRevoke(item: MinutesLinkItem) {
    if (!mountedRef.current || actingRef.current || isReadOnly || !canManage) return;
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    Alert.alert(
      t('meetings.minutesLink.revokeConfirmTitle'),
      isRecorder
        ? t('meetings.minutesLink.revokeConfirmBody')
        : t('meetings.minutesLink.revokeConfirmManagerBody'),
      [
        { text: t('meetings.minutesLink.revokeCancel'), style: 'cancel' },
        {
          text: t('meetings.minutesLink.revokeConfirmAction'),
          style: 'destructive',
          onPress: () => {
            if (!isSameTenantEpoch(targetScope, startEpoch)) {
              return;
            }
            void handleExecuteRevoke(item.id);
          },
        },
      ],
    );
  }

  const errorReason = linksQuery.isError ? (linksQuery.error.reason ?? null) : null;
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
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.minutesLink.loading')} />
          <Body tone="muted">{t('meetings.minutesLink.loading')}</Body>
        </View>
      ) : linksQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {errorReason === 'rate-limited' && linksQuery.error.retryAfterSeconds
                ? t('meetings.detail.error.rateLimitedWait', {
                    seconds: String(linksQuery.error.retryAfterSeconds),
                  })
                : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                  ? t(safeMeetingErrorKey(errorReason))
                  : t('meetings.minutesLink.loadError')}
            </Body>
          </Banner>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            onPress={() => void linksQuery.refetch()}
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
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('meetings.minutesLink.limitReached', { max: String(MINUTES_LINKS_MAX) })}
                    </Body>
                  </Banner>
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
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.minutesLink.madeWarn')}</Body>
              </Banner>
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
                  onPress={() => void handleShareCreatedLink()}
                />
                <SecondaryButton
                  label={t('meetings.minutesLink.copyButton')}
                  onPress={() => void handleCopyCreatedLink()}
                />
                <SecondaryButton
                  label={t('meetings.minutesLink.dismissButton')}
                  onPress={() => {
                    createdLinkRef.current = null;
                    setCreatedLink(null);
                    setFeedback(null);
                  }}
                />
              </View>
            </View>
          ) : null}

          {feedback ? (
            <Banner tone={feedback.tone}>
              <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
            </Banner>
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
                const viewsText = t('meetings.minutesLink.views', { count: String(item.views) });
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
