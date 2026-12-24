// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Pre-Meeting Brief modal sheet (launched from UpcomingMeetingsCard) and compact collapsible
// pre-record card (mounted above the consent form on RecordMeetingScreen) (issue #12446).
// Deterministic context via meetings.brief.facts ({ meetingId: null, agendaId }) with cached
// published-minutes fallback from meetingsCache when offline or in party-only mode. Zero AI needed.

import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { clientFor, meetingsCache, session } from '../../runtime.ts';
import { Badge, Banner, Body, PrimaryButton, SecondaryButton, SectionHeading, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadAgendaBriefFacts, loadMeetingDetail } from './actions.ts';
import type { CachedMeetingsSnapshot } from './cache.ts';
import { preBriefText } from './i18n-pre-brief-followup.ts';
import {
  agendaJoinUrlPlatformLabel,
  formatUpcomingEventTimeWindow,
  type UpcomingAgendaEvent,
} from './model.ts';
import {
  buildOfflinePreMeetingBriefFromCache,
  buildPreMeetingBriefFromFacts,
  buildPreMeetingBriefFromPublishedDetail,
  isValidBriefAgendaId,
  resolvePreMeetingRecordCtaState,
  sanitizeBriefOrFollowupLine,
  type PreMeetingBriefViewModel,
} from './pre-brief-followup-model.ts';

function isSessionActiveForScope(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  if (!input.serverUrl || !input.orgSlug || !input.userId || !input.userId.trim()) {
    return false;
  }
  if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
    return false;
  }
  const st = session.state();
  const bound = session.boundUserId();
  return (
    st.status === 'active' &&
    st.serverUrl === input.serverUrl &&
    st.orgSlug === input.orgSlug &&
    typeof bound === 'string' &&
    bound.trim() === input.userId.trim()
  );
}

function readCacheEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

function isSnapshotForScope(
  snap: CachedMeetingsSnapshot | null | undefined,
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): snap is CachedMeetingsSnapshot {
  return Boolean(
    snap &&
      userId &&
      snap.serverUrl === serverUrl &&
      snap.orgSlug === orgSlug &&
      snap.userId === userId,
  );
}

function BriefSectionsContent(props: {
  model: PreMeetingBriefViewModel;
  locale: Locale;
  compact?: boolean;
}) {
  const { model, locale, compact = false } = props;
  const palette = usePalette();
  const maxItems = compact ? 3 : 5;

  const visibleDeals = model.deals.slice(0, maxItems);
  const visibleDecisions = model.decisions.slice(0, maxItems);
  const visibleActions = model.openActions.slice(0, maxItems);
  const extraDecisions = model.omittedDecisions + Math.max(0, model.decisions.length - visibleDecisions.length);
  const extraActions = model.omittedActions + Math.max(0, model.openActions.length - visibleActions.length);
  const hasMoreDeals = model.moreDeals || model.deals.length > visibleDeals.length;

  if (model.empty) {
    return <Body tone="muted">{preBriefText(locale, 'preBriefEmpty')}</Body>;
  }

  return (
    <View style={{ gap: 10 }}>
      {model.customerName || model.inviteesCount > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefCustomerHeading')}
          </Text>
          <View style={styles.actionsRow}>
            {model.customerName ? <Badge label={model.customerName} tone="info" /> : null}
            {model.inviteesCount > 0 ? (
              <Badge
                label={preBriefText(locale, 'preBriefAttendeesCount', {
                  count: String(model.inviteesCount),
                })}
                tone="info"
              />
            ) : null}
            {model.source === 'offline-cache' ? (
              <Badge label={preBriefText(locale, 'preBriefCachedBadge')} tone="warn" />
            ) : null}
          </View>
        </View>
      ) : null}

      {visibleDeals.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefDealsHeading')}
          </Text>
          {visibleDeals.map((deal, idx) => (
            <View
              key={`deal-${idx}`}
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.background,
                padding: 10,
                gap: 4,
              }}
            >
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {deal.title}
              </Text>
              <View style={styles.actionsRow}>
                {deal.stage ? <Badge label={deal.stage} tone="info" /> : null}
                {deal.amountDisplay ? <Body>{deal.amountDisplay}</Body> : null}
                {deal.expectedCloseDisplay ? (
                  <Body tone="muted">
                    {preBriefText(locale, 'preBriefDealClose', { date: deal.expectedCloseDisplay })}
                  </Body>
                ) : null}
              </View>
            </View>
          ))}
          {hasMoreDeals ? (
            <Body tone="muted">{preBriefText(locale, 'preBriefMoreDeals')}</Body>
          ) : null}
        </View>
      ) : null}

      {model.receivableSummary ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefReceivableHeading')}
          </Text>
          <Body>{model.receivableSummary}</Body>
        </View>
      ) : null}

      {model.supplierSummary ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefSupplierHeading')}
          </Text>
          <Body>{model.supplierSummary}</Body>
        </View>
      ) : null}

      {model.signSummaryLines.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefSignHeading')}
          </Text>
          {model.signSummaryLines.slice(0, maxItems).map((line, idx) => (
            <Body key={`sign-${idx}`}>{`- ${line}`}</Body>
          ))}
        </View>
      ) : null}

      {model.previousMeetingTitle ? (
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {model.previousMeetingDateDisplay
            ? `${preBriefText(locale, 'preBriefPreviousHeading', { title: model.previousMeetingTitle })} (${model.previousMeetingDateDisplay})`
            : preBriefText(locale, 'preBriefPreviousHeading', { title: model.previousMeetingTitle })}
        </Text>
      ) : null}

      {visibleDecisions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefDecisionsHeading')}
          </Text>
          {visibleDecisions.map((decision, idx) => (
            <Body key={`dec-${idx}`}>{`- ${decision}`}</Body>
          ))}
          {extraDecisions > 0 ? (
            <Body tone="muted">
              {preBriefText(locale, 'preBriefMoreDecisions', { count: String(extraDecisions) })}
            </Body>
          ) : null}
        </View>
      ) : null}

      {visibleActions.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {preBriefText(locale, 'preBriefOpenActionsHeading')}
          </Text>
          {visibleActions.map((item, idx) => (
            <View key={`act-${idx}`} style={{ gap: 4 }}>
              <Body>{`- [ ] ${item.title}`}</Body>
              <View style={styles.actionsRow}>
                {item.owner ? <Badge label={item.owner} tone="info" /> : null}
                {!item.assigned && !item.owner ? (
                  <Badge label={preBriefText(locale, 'preBriefUnassigned')} tone="warn" />
                ) : null}
                {item.dueDisplay ? (
                  <Body tone="muted">
                    {preBriefText(locale, 'preBriefDueOn', { date: item.dueDisplay })}
                  </Body>
                ) : null}
              </View>
            </View>
          ))}
          {extraActions > 0 ? (
            <Body tone="muted">
              {preBriefText(locale, 'preBriefMoreActions', { count: String(extraActions) })}
            </Body>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export interface PreMeetingBriefSheetProps {
  visible: boolean;
  event: UpcomingAgendaEvent | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  isRecordingActive: boolean;
  isPendingUpload?: boolean;
  cachedSnapshot?: CachedMeetingsSnapshot | null;
  onClose: () => void;
  onRecordNow: (event: UpcomingAgendaEvent) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function PreMeetingBriefSheet(props: PreMeetingBriefSheetProps) {
  const {
    visible,
    event,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    isRecordingActive,
    isPendingUpload = false,
    cachedSnapshot = null,
    onClose,
    onRecordNow,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const agendaId = event && isValidBriefAgendaId(event.id) ? event.id.trim() : null;
  const scopeKey = `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${agendaId ?? ''}`;

  const [loading, setLoading] = useState(false);
  const [model, setModel] = useState<PreMeetingBriefViewModel | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [clockCheckMs, setClockCheckMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const seqRef = useRef(0);
  const recordTapLockedRef = useRef(false);
  const recordTapUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;
  const cachedSnapshotRef = useRef<CachedMeetingsSnapshot | null>(cachedSnapshot);
  cachedSnapshotRef.current = cachedSnapshot;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      recordTapLockedRef.current = false;
      if (recordTapUnlockTimerRef.current !== null) {
        clearTimeout(recordTapUnlockTimerRef.current);
        recordTapUnlockTimerRef.current = null;
      }
    };
  }, []);

  // Fence against org switch, user switch, auto-lock, sign-out, and cache epoch bump.
  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = readCacheEpoch();
    return session.subscribe(() => {
      const nextEpoch = readCacheEpoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const stillBound = !epochChanged && isSessionActiveForScope({ serverUrl, orgSlug, userId });
      if (!stillBound) {
        seqRef.current += 1;
        recordTapLockedRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setModel(null);
          setOfflineFallback(false);
          setLoadError(false);
          if (visible) {
            onCloseRef.current();
          }
        }
      }
    });
  }, [serverUrl, orgSlug, userId, visible]);

  useEffect(() => {
    seqRef.current += 1;
    recordTapLockedRef.current = false;

    if (!visible || !event) {
      setLoading(false);
      setModel(null);
      setOfflineFallback(false);
      setLoadError(false);
      return;
    }

    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) {
      setLoading(false);
      setModel(null);
      setOfflineFallback(false);
      setLoadError(false);
      return;
    }

    const seq = seqRef.current;
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;

    const isStillCurrent = (): boolean =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      seqRef.current === seq &&
      readCacheEpoch() === startEpoch &&
      isSessionActiveForScope({ serverUrl, orgSlug, userId });

    const loadOfflineFallback = async (markOffline: boolean) => {
      const candidate = cachedSnapshotRef.current;
      let snap: CachedMeetingsSnapshot | null = isSnapshotForScope(
        candidate,
        serverUrl,
        orgSlug,
        userId,
      )
        ? candidate
        : null;
      if (!snap && userId && typeof meetingsCache?.load === 'function') {
        try {
          const loaded = await meetingsCache.load(serverUrl, orgSlug, userId);
          snap = isSnapshotForScope(loaded, serverUrl, orgSlug, userId) ? loaded : null;
        } catch {
          snap = null;
        }
      }
      if (!isStillCurrent()) return;
      const offlineModel = buildOfflinePreMeetingBriefFromCache({
        snapshot: snap,
        eventTitle: event.title,
        inviteesCount: event.invitees,
        locale,
      });
      setModel(offlineModel);
      setOfflineFallback(markOffline);
      setLoadError(false);
      setLoading(false);
    };

    if (isReadOnly) {
      setLoading(true);
      void loadOfflineFallback(true);
      return;
    }

    if (role === 'viewer' || !agendaId) {
      setModel(
        buildPreMeetingBriefFromFacts({
          facts: null,
          locale,
          inviteesCount: event.invitees,
        }),
      );
      setOfflineFallback(false);
      setLoadError(false);
      setLoading(false);
      return;
    }

    setLoading(true);
    setLoadError(false);
    setOfflineFallback(false);

    void loadAgendaBriefFacts(
      {
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => {
          if (isStillCurrent()) {
            void session.reportKernelError(err);
          }
        },
      },
      { agendaId, role },
    )
      .then((outcome) => {
        if (!isStillCurrent()) return;
        if (outcome.ok) {
          setModel(
            buildPreMeetingBriefFromFacts({
              facts: outcome.value,
              locale,
              inviteesCount: event.invitees,
            }),
          );
          setOfflineFallback(false);
          setLoadError(false);
          setLoading(false);
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (typeof meetingsCache?.clearScope === 'function') {
            void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          setLoading(false);
          setModel(null);
          onScopeRevokedRef.current?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'offline') {
          void loadOfflineFallback(true);
          return;
        }
        setLoadError(true);
        setLoading(false);
      })
      .catch(() => {
        if (!isStillCurrent()) return;
        setLoadError(true);
        setLoading(false);
      });
  }, [visible, event, agendaId, serverUrl, orgSlug, userId, role, locale, isReadOnly, client, retryToken]);

  if (!visible || !event) return null;

  const displayTitle =
    sanitizeBriefOrFollowupLine(event.title) || preBriefText(locale, 'preBriefUntitled');
  const timeLabel = formatUpcomingEventTimeWindow(event.startsAt, event.endsAt, locale);
  const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
  const recordCta = resolvePreMeetingRecordCtaState({
    role,
    isRecordingActive,
    isReadOnly,
    endsAt: event.endsAt,
    nowMs: Math.max(clockCheckMs, Date.now()),
    isPendingUpload,
    recordedMeetingId: event.meetingId,
  });

  function handleRecordPress() {
    if (recordCta.disabled || recordTapLockedRef.current || !event) return;
    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) return;
    const now = Date.now();
    const endMs = Date.parse(event.endsAt);
    if (!Number.isNaN(endMs) && endMs <= now) {
      setClockCheckMs(now);
      return;
    }
    recordTapLockedRef.current = true;
    const target = event;
    try {
      onClose();
      onRecordNow(target);
    } finally {
      if (recordTapUnlockTimerRef.current !== null) {
        clearTimeout(recordTapUnlockTimerRef.current);
      }
      recordTapUnlockTimerRef.current = setTimeout(() => {
        recordTapUnlockTimerRef.current = null;
        recordTapLockedRef.current = false;
      }, 500);
    }
  }

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <ScrollView
        style={{ flex: 1, backgroundColor: palette.background }}
        contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 12 }}
      >
        <Title>{preBriefText(locale, 'preBriefTitle')}</Title>

        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>{displayTitle}</Text>
          {timeLabel ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{timeLabel}</Text>
          ) : null}
          {platformLabel ? (
            <View style={styles.actionsRow}>
              <Badge label={platformLabel} tone="info" />
            </View>
          ) : null}
        </View>

        <Banner tone="info">
          <Body tone="muted">{preBriefText(locale, 'preBriefNoAiHint')}</Body>
        </Banner>

        {offlineFallback ? (
          <Banner tone="warn">
            <Body tone="warning">
              {model?.hasCachedMatch
                ? preBriefText(locale, 'preBriefOfflineNotice')
                : preBriefText(locale, 'preBriefOfflineEmpty')}
            </Body>
          </Banner>
        ) : null}

        {loading ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 }}>
            <ActivityIndicator accessibilityLabel={preBriefText(locale, 'preBriefLoading')} />
            <Body tone="muted">{preBriefText(locale, 'preBriefLoading')}</Body>
          </View>
        ) : loadError ? (
          <View style={{ gap: 8 }}>
            <Banner tone="warn">
              <Body tone="warning">{preBriefText(locale, 'preBriefError')}</Body>
            </Banner>
            <SecondaryButton
              label={preBriefText(locale, 'preBriefRetry')}
              accessibilityLabel={preBriefText(locale, 'preBriefRetryA11y')}
              onPress={() => setRetryToken((n) => n + 1)}
            />
          </View>
        ) : model ? (
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <BriefSectionsContent model={model} locale={locale} />
          </View>
        ) : null}

        {recordCta.reason === 'viewer' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefViewerReadOnly')}</Body>
        ) : recordCta.reason === 'recording-active' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefRecordingActiveHint')}</Body>
        ) : recordCta.reason === 'offline' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefOfflineRecordHint')}</Body>
        ) : recordCta.reason === 'ended' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefEndedHint')}</Body>
        ) : recordCta.reason === 'pending-upload' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefPendingUploadHint')}</Body>
        ) : recordCta.reason === 'already-recorded' ? (
          <Body tone="muted">{preBriefText(locale, 'preBriefAlreadyRecordedHint')}</Body>
        ) : null}

        <PrimaryButton
          label={preBriefText(locale, 'preBriefRecordNow')}
          accessibilityLabel={preBriefText(locale, 'preBriefRecordNowA11y', {
            title: displayTitle,
          })}
          disabled={recordCta.disabled}
          onPress={handleRecordPress}
        />

        <SecondaryButton
          label={preBriefText(locale, 'preBriefClose')}
          accessibilityLabel={preBriefText(locale, 'preBriefCloseA11y')}
          onPress={onClose}
        />
      </ScrollView>
    </Modal>
  );
}

export interface PreRecordBriefCardProps {
  agendaId: string | null;
  partyId: string | null;
  partyName: string | null;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function PreRecordBriefCard(props: PreRecordBriefCardProps) {
  const {
    agendaId,
    partyId,
    partyName,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const validAgendaId = isValidBriefAgendaId(agendaId) ? agendaId.trim() : null;
  const validPartyId =
    typeof partyId === 'string' && partyId.trim().length > 0 ? partyId.trim() : null;
  const active = validAgendaId !== null || validPartyId !== null;
  const scopeKey = `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${validAgendaId ?? ''}\0${validPartyId ?? ''}`;

  const [expanded, setExpanded] = useState(true);
  const [loading, setLoading] = useState(false);
  const [model, setModel] = useState<PreMeetingBriefViewModel | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  const mountedRef = useRef(true);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const seqRef = useRef(0);
  const partyNameRef = useRef(partyName);
  partyNameRef.current = partyName;
  const meetingTitleRef = useRef(meetingTitle);
  meetingTitleRef.current = meetingTitle;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;
  // Only re-run cache lookup on partyName resolution when no agendaId is linked; never re-trigger
  // live meetings.brief.facts or cache reads when the user types in the meeting title field.
  const partyOnlyNameKey = validAgendaId ? '' : (partyName ?? '');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = readCacheEpoch();
    return session.subscribe(() => {
      const nextEpoch = readCacheEpoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const stillBound = !epochChanged && isSessionActiveForScope({ serverUrl, orgSlug, userId });
      if (!stillBound) {
        seqRef.current += 1;
        if (mountedRef.current) {
          setLoading(false);
          setModel(null);
          setOfflineFallback(false);
          setLoadError(false);
        }
      }
    });
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    seqRef.current += 1;
    setRevoked(false);
    if (!active) {
      setLoading(false);
      setModel(null);
      setOfflineFallback(false);
      setLoadError(false);
      return;
    }

    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) {
      setLoading(false);
      setModel(null);
      setOfflineFallback(false);
      setLoadError(false);
      return;
    }

    const seq = seqRef.current;
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;

    const isStillCurrent = (): boolean =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      seqRef.current === seq &&
      readCacheEpoch() === startEpoch &&
      isSessionActiveForScope({ serverUrl, orgSlug, userId });

    const loadCacheFallback = async (markOffline: boolean) => {
      if (!markOffline && role === 'viewer') {
        if (!isStillCurrent()) return;
        setModel(
          buildPreMeetingBriefFromFacts({
            facts: null,
            locale,
            fallbackCustomerName: partyNameRef.current,
          }),
        );
        setOfflineFallback(false);
        setLoadError(false);
        setLoading(false);
        return;
      }

      let snap: CachedMeetingsSnapshot | null = null;
      if (userId && typeof meetingsCache?.load === 'function') {
        try {
          const loaded = await meetingsCache.load(serverUrl, orgSlug, userId);
          snap = isSnapshotForScope(loaded, serverUrl, orgSlug, userId) ? loaded : null;
        } catch {
          snap = null;
        }
      }
      if (!isStillCurrent()) return;
      const offlineModel = buildOfflinePreMeetingBriefFromCache({
        snapshot: snap,
        eventTitle: meetingTitleRef.current,
        customerName: partyNameRef.current,
        locale,
      });

      // Security & accuracy: when online (!markOffline), revalidate read permission AND load the
      // live published minutes of the exact matched meeting via loadMeetingDetail (meetings.get +
      // meetings.results.get) rather than trusting stale cache or substituting a predecessor meeting.
      if (!markOffline) {
        if (!offlineModel.matchedMeetingId) {
          setModel(
            buildPreMeetingBriefFromFacts({
              facts: null,
              locale,
              fallbackCustomerName: partyNameRef.current,
            }),
          );
          setOfflineFallback(false);
          setLoadError(false);
          setLoading(false);
          return;
        }

        const matchedId = offlineModel.matchedMeetingId;
        try {
          const outcome = await loadMeetingDetail(
            {
              client,
              isOffline: false,
              onKernelError: (err) => {
                if (isStillCurrent()) {
                  void session.reportKernelError(err);
                }
              },
            },
            { meetingId: matchedId },
          );
          if (!isStillCurrent()) return;
          if (outcome.ok) {
            if (outcome.value.resultsRestricted || !outcome.value.results) {
              if (typeof meetingsCache?.evictMeeting === 'function') {
                void meetingsCache
                  .evictMeeting({ serverUrl, orgSlug, userId, meetingId: matchedId })
                  .catch(() => undefined);
              }
              setModel(
                buildPreMeetingBriefFromFacts({
                  facts: null,
                  locale,
                  fallbackCustomerName: partyNameRef.current,
                }),
              );
            } else {
              setModel(
                buildPreMeetingBriefFromPublishedDetail({
                  meeting: outcome.value.meeting,
                  results: outcome.value.results,
                  customerName: partyNameRef.current,
                  locale,
                  source: 'live',
                }),
              );
            }
            setOfflineFallback(false);
            setLoadError(false);
            setLoading(false);
            return;
          }
          if (outcome.reason === 'offline') {
            setModel(offlineModel);
            setOfflineFallback(true);
            setLoadError(false);
            setLoading(false);
            return;
          }
          if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
            if (typeof meetingsCache?.clearScope === 'function') {
              void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
            }
            setModel(null);
            setRevoked(true);
            setLoading(false);
            onScopeRevokedRef.current?.(outcome.reason);
            return;
          }
          if (outcome.reason === 'not-found') {
            // Server confirmed the cached meeting is deleted or hidden under RLS: evict it.
            if (typeof meetingsCache?.evictMeeting === 'function') {
              void meetingsCache
                .evictMeeting({ serverUrl, orgSlug, userId, meetingId: matchedId })
                .catch(() => undefined);
            }
            setModel(
              buildPreMeetingBriefFromFacts({
                facts: null,
                locale,
                fallbackCustomerName: partyNameRef.current,
              }),
            );
            setOfflineFallback(false);
            setLoadError(false);
            setLoading(false);
            return;
          }
          // Transient error (e.g. 429/500): preserve offline cache without rendering it online,
          // and show retryable error state so the user can recover once the server is healthy.
          setModel(null);
          setOfflineFallback(false);
          setLoadError(true);
          setLoading(false);
          return;
        } catch {
          if (!isStillCurrent()) return;
          setModel(null);
          setOfflineFallback(false);
          setLoadError(true);
          setLoading(false);
          return;
        }
      }

      setModel(offlineModel);
      setOfflineFallback(markOffline);
      setLoadError(false);
      setLoading(false);
    };

    if (!validAgendaId || isReadOnly || role === 'viewer') {
      setLoading(true);
      void loadCacheFallback(isReadOnly);
      return;
    }

    setLoading(true);
    setLoadError(false);
    setOfflineFallback(false);

    void loadAgendaBriefFacts(
      {
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => {
          if (isStillCurrent()) {
            void session.reportKernelError(err);
          }
        },
      },
      { agendaId: validAgendaId, role },
    )
      .then((outcome) => {
        if (!isStillCurrent()) return;
        if (outcome.ok) {
          const factsCustomerPartyId =
            typeof outcome.value.customer?.partyId === 'string'
              ? outcome.value.customer.partyId.trim().toLowerCase()
              : null;
          const selectedPartyId = validPartyId ? validPartyId.trim().toLowerCase() : null;
          // If the user explicitly picked a different customer than the agenda event's customer
          // (or picked a customer when the agenda event had none), do not mislabel the agenda's
          // facts under the newly picked customer; load that customer's cached context instead.
          if (selectedPartyId && selectedPartyId !== factsCustomerPartyId) {
            void loadCacheFallback(false);
            return;
          }
          setModel(
            buildPreMeetingBriefFromFacts({
              facts: outcome.value,
              locale,
            }),
          );
          setOfflineFallback(false);
          setLoadError(false);
          setLoading(false);
          return;
        }
        if (outcome.reason === 'offline') {
          void loadCacheFallback(true);
          return;
        }
        if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
          if (typeof meetingsCache?.clearScope === 'function') {
            void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          setModel(null);
          setRevoked(true);
          setLoading(false);
          onScopeRevokedRef.current?.(outcome.reason);
          return;
        }
        setLoadError(true);
        setLoading(false);
      })
      .catch(() => {
        if (!isStillCurrent()) return;
        setLoadError(true);
        setLoading(false);
      });
  }, [
    active,
    validAgendaId,
    validPartyId,
    partyOnlyNameKey,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    client,
    retryToken,
  ]);

  if (!active || revoked) return null;

  return (
    <View
      testID="pre-record-brief-card"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.background,
          padding: 12,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{preBriefText(locale, 'preBriefTitle')}</SectionHeading>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={preBriefText(locale, 'preBriefCardToggleA11y')}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((prev) => !prev)}
          style={{
            minHeight: 48,
            minWidth: 48,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.surface,
            paddingHorizontal: 12,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
            {preBriefText(
              locale,
              expanded ? 'preBriefCardToggleCollapse' : 'preBriefCardToggleExpand',
            )}
          </Text>
        </Pressable>
      </View>

      {expanded ? (
        <View style={{ gap: 8 }}>
          {offlineFallback ? (
            <Banner tone="warn">
              <Body tone="warning">
                {model?.hasCachedMatch
                  ? preBriefText(locale, 'preBriefOfflineNotice')
                  : preBriefText(locale, 'preBriefOfflineEmpty')}
              </Body>
            </Banner>
          ) : null}

          {loading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={preBriefText(locale, 'preBriefLoading')} />
              <Body tone="muted">{preBriefText(locale, 'preBriefLoading')}</Body>
            </View>
          ) : loadError ? (
            <View style={{ gap: 8 }}>
              <Banner tone="warn">
                <Body tone="warning">{preBriefText(locale, 'preBriefError')}</Body>
              </Banner>
              <SecondaryButton
                label={preBriefText(locale, 'preBriefRetry')}
                accessibilityLabel={preBriefText(locale, 'preBriefRetryA11y')}
                onPress={() => setRetryToken((n) => n + 1)}
              />
            </View>
          ) : model ? (
            <BriefSectionsContent model={model} locale={locale} compact />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
