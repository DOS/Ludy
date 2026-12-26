// SPDX-License-Identifier: AGPL-3.0-only
// The screens of the mobile client: sign in, unlock, and home workspace with Approvals and Conversations tabs (issues #4880, #4881, #4882).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  Text,
  TextInput,
  View,
} from 'react-native';
import { isMfaRequired } from '@ludy/client';
import type { MessageKey } from '../i18n.ts';
import { SERVER_POLICY, activeRecordingStore, clientFor, conversationsCache, locale, session, t } from '../runtime.ts';
import { AccountPrivacyScreen } from '../screens/account/AccountPrivacyScreen.tsx';
import { roleLabelKey } from '../screens/account/model.ts';
import { ApprovalsQueueScreen } from '../screens/approvals/ApprovalsQueueScreen.tsx';
import { isLikelyNetworkError } from '../screens/approvals/model.ts';
import { CaptureReceiptScreen } from '../screens/capture/CaptureReceiptScreen.tsx';
import { ContactsLookupScreen } from '../screens/contacts/ContactsLookupScreen.tsx';
import { ConversationsInboxScreen } from '../screens/conversations/ConversationsInboxScreen.tsx';
import { isAccessRefusalError, isAuthBlockingError } from '../screens/conversations/model.ts';
import { DealsPipelineScreen } from '../screens/deals/DealsPipelineScreen.tsx';
import { HrWorkspaceScreen } from '../screens/hr/HrWorkspaceScreen.tsx';
import { MeetingsListScreen } from '../screens/meetings/MeetingsListScreen.tsx';
import { MessengerInboxScreen } from '../screens/messenger/MessengerInboxScreen.tsx';
import { TeamworkWorkspaceScreen } from '../screens/teamwork/TeamworkWorkspaceScreen.tsx';
import { VyWorkspaceScreen } from '../screens/vy/VyWorkspaceScreen.tsx';
import { Banner, Body, LinkButton, PrimaryButton, Screen, SecondaryButton, Title } from './parts.tsx';
import { styles, usePalette } from './theme.ts';
import type { SessionState } from '../auth/session.ts';
import type { HrDeepLinkRoute, TeamworkDeepLinkRoute } from '../push/deep-link.ts';

const ERROR_KEYS: Partial<Record<string, MessageKey>> = {
  'unsupported-server': 'signIn.error.unsupported-server',
  'server-unreachable': 'signIn.error.server-unreachable',
  'no-device-lock': 'signIn.error.no-device-lock',
  cancelled: 'signIn.error.cancelled',
  storage: 'signIn.error.storage',
};

export function SignInScreen(props: { notice: 'revoked' | 'expired' | null }) {
  const palette = usePalette();
  const [server, setServer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const noticeKey: MessageKey | null = props.notice === 'revoked' ? 'signIn.notice.revoked' : props.notice === 'expired' ? 'signIn.notice.expired' : null;

  const signIn = async () => {
    setBusy(true);
    setError(null);
    const result = await session.signIn(SERVER_POLICY.kind === 'cloud' ? SERVER_POLICY.url : server);
    setBusy(false);
    // On success the state changes and this screen goes away.
    if (!result.ok) setError(ERROR_KEYS[result.reason] ?? 'signIn.error.generic');
  };

  return (
    <Screen>
      <Title>{t('signIn.title')}</Title>
      <Body>{t('signIn.lead')}</Body>
      {noticeKey ? <Body tone="danger">{t(noticeKey)}</Body> : null}
      {SERVER_POLICY.kind === 'custom' ? (
        <>
          <Text accessibilityRole="text" style={[styles.body, { color: palette.text }]}>
            {t('signIn.server')}
          </Text>
          <TextInput
            accessibilityLabel={t('signIn.server')}
            value={server}
            onChangeText={setServer}
            placeholder="https://"
            placeholderTextColor={palette.muted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
            style={[styles.input, { borderColor: palette.border, color: palette.text }]}
          />
          <Body tone="muted">{t('signIn.serverHint')}</Body>
        </>
      ) : null}
      {error ? <Body tone="danger">{t(error)}</Body> : null}
      <PrimaryButton label={busy ? t('signIn.working') : t('signIn.button')} busy={busy} onPress={() => void signIn()} />
    </Screen>
  );
}

export function LockScreen() {
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const canUnlockOffline = session.canUnlockOffline();

  const unlock = async () => {
    setBusy(true);
    setOffline(false);
    const result = await session.unlock();
    setBusy(false);
    if (!result.ok && result.reason === 'offline') setOffline(true);
  };

  const unlockOffline = async () => {
    setBusy(true);
    await session.unlockOfflineReadOnly();
    setBusy(false);
  };

  // The prompt opens by itself when the screen appears; the button asks again after a cancel.
  useEffect(() => {
    void unlock();
  }, []);

  return (
    <Screen>
      <Title>{t('lock.title')}</Title>
      <Body>{t('lock.lead')}</Body>
      {offline ? <Body tone="danger">{t('lock.offline')}</Body> : null}
      <PrimaryButton label={busy ? t('lock.working') : t('lock.button')} busy={busy} onPress={() => void unlock()} />
      {offline && canUnlockOffline ? (
        <SecondaryButton
          label={t('lock.offlineReadOnlyButton')}
          disabled={busy}
          onPress={() => void unlockOffline()}
        />
      ) : null}
      <LinkButton label={t('lock.signOut')} onPress={() => void session.signOut()} />
    </Screen>
  );
}

// How often the home screen asks the server who this session is. A session revoked on the server ends with the first answer
// that says so: the phone is signed out within this time, or at once on the next tap.
export const SESSION_CHECK_MS = 5 * 60_000;

type HomeTab = 'vy' | 'messenger' | 'approvals' | 'conversations' | 'capture' | 'contacts' | 'deals' | 'meetings' | 'hr' | 'teamwork';

function matchesActiveHrOrg(
  route: HrDeepLinkRoute | null | undefined,
  activeSlug: string | null | undefined,
): route is HrDeepLinkRoute {
  return Boolean(
    route && activeSlug && route.orgSlug.trim().toLowerCase() === activeSlug.trim().toLowerCase(),
  );
}

function matchesActiveTeamworkOrg(
  route: TeamworkDeepLinkRoute | null | undefined,
  activeSlug: string | null | undefined,
): route is TeamworkDeepLinkRoute {
  return Boolean(
    route && activeSlug && route.orgSlug.trim().toLowerCase() === activeSlug.trim().toLowerCase(),
  );
}

export function HomeScreen(props: {
  state: Extract<SessionState, { status: 'active' }>;
  initialTab?: HomeTab;
  initialConversationId?: string | null;
  initialMeetingId?: string | null;
  initialHrRoute?: HrDeepLinkRoute | null;
  initialTeamworkRoute?: TeamworkDeepLinkRoute | null;
}) {
  const { serverUrl, orgSlug } = props.state;
  const isReadOnly = Boolean(props.state.readOnly);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const [pickingOrg, setPickingOrg] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectOffline, setReconnectOffline] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState === 'active');
  const [activeTab, setActiveTab] = useState<HomeTab>(() => {
    if (props.initialMeetingId) return 'meetings';
    if (props.initialConversationId) return 'conversations';
    if (matchesActiveHrOrg(props.initialHrRoute, orgSlug)) return 'hr';
    if (matchesActiveTeamworkOrg(props.initialTeamworkRoute, orgSlug)) return 'teamwork';
    if (!props.initialTab) {
      const activeRec = activeRecordingStore.get();
      if (activeRec && activeRec.serverUrl === serverUrl && activeRec.orgSlug === orgSlug) {
        return 'meetings';
      }
    }
    return props.initialTab ?? 'approvals';
  });
  const [capturePendingCount, setCapturePendingCount] = useState(0);
  const [teamworkPendingCount, setTeamworkPendingCount] = useState(0);
  const [messengerUnreadCount, setMessengerUnreadCount] = useState(0);
  const [accountOpen, setAccountOpen] = useState(false);
  const [pendingConversationId, setPendingConversationId] = useState<string | null>(
    props.initialConversationId ?? null,
  );
  const [pendingMeetingId, setPendingMeetingId] = useState<string | null>(
    props.initialMeetingId ?? null,
  );
  const [pendingHrRoute, setPendingHrRoute] = useState<HrDeepLinkRoute | null>(() =>
    matchesActiveHrOrg(props.initialHrRoute, orgSlug) ? props.initialHrRoute : null,
  );
  const [pendingTeamworkRoute, setPendingTeamworkRoute] = useState<TeamworkDeepLinkRoute | null>(() =>
    matchesActiveTeamworkOrg(props.initialTeamworkRoute, orgSlug) ? props.initialTeamworkRoute : null,
  );
  const lastHandledHrRouteRef = useRef<HrDeepLinkRoute | null>(props.initialHrRoute ?? null);
  const lastHandledTeamworkRouteRef = useRef<TeamworkDeepLinkRoute | null>(props.initialTeamworkRoute ?? null);
  const handleInitialMeetingConsumed = useCallback(() => setPendingMeetingId(null), []);
  const handleInitialHrRouteConsumed = useCallback(() => setPendingHrRoute(null), []);
  const handleInitialTeamworkRouteConsumed = useCallback(() => setPendingTeamworkRoute(null), []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      setIsAppActive(next === 'active');
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (props.initialConversationId) {
      setAccountOpen(false);
      setActiveTab('conversations');
      setPendingConversationId(props.initialConversationId);
    }
  }, [props.initialConversationId]);

  useEffect(() => {
    if (props.initialMeetingId) {
      setAccountOpen(false);
      setActiveTab('meetings');
      setPendingMeetingId(props.initialMeetingId);
    }
  }, [props.initialMeetingId]);

  useEffect(() => {
    if (props.initialHrRoute !== lastHandledHrRouteRef.current) {
      lastHandledHrRouteRef.current = props.initialHrRoute ?? null;
      if (matchesActiveHrOrg(props.initialHrRoute, orgSlug)) {
        setAccountOpen(false);
        setActiveTab('hr');
        setPendingHrRoute(props.initialHrRoute);
      } else {
        setPendingHrRoute(null);
      }
      return;
    }
    setPendingHrRoute((cur) => (matchesActiveHrOrg(cur, orgSlug) ? cur : null));
  }, [props.initialHrRoute, orgSlug]);

  useEffect(() => {
    if (props.initialTeamworkRoute !== lastHandledTeamworkRouteRef.current) {
      lastHandledTeamworkRouteRef.current = props.initialTeamworkRoute ?? null;
      if (matchesActiveTeamworkOrg(props.initialTeamworkRoute, orgSlug)) {
        setAccountOpen(false);
        setActiveTab('teamwork');
        setPendingTeamworkRoute(props.initialTeamworkRoute);
      } else {
        setPendingTeamworkRoute(null);
      }
      return;
    }
    setPendingTeamworkRoute((cur) => (matchesActiveTeamworkOrg(cur, orgSlug) ? cur : null));
  }, [props.initialTeamworkRoute, orgSlug]);

  const me = useQuery({
    queryKey: ['me', serverUrl],
    queryFn: () => client.me.get(),
    enabled: !isReadOnly,
    refetchInterval: isReadOnly ? false : SESSION_CHECK_MS,
  });
  const orgs = me.data?.orgs ?? [];
  const org = orgs.find((o) => o.slug === orgSlug) ?? null;
  const currentOrgSlug = org?.slug ?? '';
  const currentUserId = me.data?.userId ?? '';

  useEffect(() => {
    setMessengerUnreadCount(0);
  }, [serverUrl, orgSlug, currentUserId]);

  useEffect(() => {
    if (currentUserId && !isReadOnly) {
      void session.bindUser(currentUserId);
    }
  }, [currentUserId, isReadOnly]);

  const countsQueryKey = useMemo(
    () => ['conversations', 'counts', serverUrl, currentOrgSlug, currentUserId] as const,
    [serverUrl, currentOrgSlug, currentUserId],
  );

  const countsQuery = useQuery({
    queryKey: countsQueryKey,
    queryFn: async () => {
      const startEpoch = conversationsCache.epoch();
      const counts = await client.conversations.counts({});
      const cur = session.state();
      if (
        cur.status !== 'active' ||
        cur.readOnly ||
        cur.serverUrl !== serverUrl ||
        cur.orgSlug !== currentOrgSlug ||
        conversationsCache.epoch() !== startEpoch
      ) {
        throw new Error('stale-session');
      }
      return counts;
    },
    enabled: Boolean(org && !pickingOrg && !isReadOnly),
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => {
      if (isReadOnly || !isAppActive || !org || pickingOrg) return false;
      if (query.state.error && isAccessRefusalError(query.state.error)) return false;
      return 30_000;
    },
  });

  const wasAppActiveRef = useRef(isAppActive);
  useEffect(() => {
    const wasActive = wasAppActiveRef.current;
    wasAppActiveRef.current = isAppActive;
    if (!isReadOnly && !wasActive && isAppActive && org && !pickingOrg) {
      if (!countsQuery.isError || !isAccessRefusalError(countsQuery.error)) {
        void qc.invalidateQueries({ queryKey: countsQueryKey, exact: true });
      }
    }
  }, [isReadOnly, isAppActive, org, pickingOrg, countsQuery.isError, countsQuery.error, qc, countsQueryKey]);

  useEffect(() => {
    if (!countsQuery.isError || isLikelyNetworkError(countsQuery.error) || !isAccessRefusalError(countsQuery.error)) {
      return;
    }
    if (isAuthBlockingError(countsQuery.error)) {
      void session.reportKernelError(countsQuery.error);
    }
    if (org) {
      void conversationsCache.clearScope({
        serverUrl,
        orgSlug: org.slug,
        userId: me.data?.userId ?? null,
      });
      qc.removeQueries({ queryKey: ['conversations', 'list', serverUrl, org.slug] });
      qc.removeQueries({ queryKey: ['conversations', 'detail', serverUrl, org.slug] });
    }
  }, [countsQuery.isError, countsQuery.error, org, me.data?.userId, qc, serverUrl]);

  // One org: used without asking. Several: the person picks once, and the choice is kept.
  useEffect(() => {
    if (!isReadOnly && !orgSlug && orgs.length === 1 && orgs[0]) void session.setOrg(orgs[0].slug);
  }, [isReadOnly, orgSlug, orgs]);

  async function handleReconnect() {
    if (reconnecting) return;
    setReconnecting(true);
    setReconnectOffline(false);
    try {
      const res = await session.reconnect();
      if (!res.ok) {
        if (res.reason === 'offline') setReconnectOffline(true);
        return;
      }
      await qc.invalidateQueries();
    } finally {
      setReconnecting(false);
    }
  }

  async function handleVerifyMfa() {
    if (verifyingMfa) return;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const res = await session.stepUpMfa();
      if (!res.ok) {
        setMfaFeedback(
          res.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : res.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      await me.refetch();
    } finally {
      setVerifyingMfa(false);
    }
  }

  // Network failure fetching user identity before me.get() resolves: show offline error/retry view (user-bound local cache stays locked until userId is confirmed).
  const offlineFallback =
    !org && !pickingOrg && me.isError && !isMfaRequired(me.error) && isLikelyNetworkError(me.error) && orgSlug;

  const readOnlyWorkspace =
    isReadOnly && orgSlug && session.boundUserId()
      ? {
          orgId: null as string | null,
          orgName: orgSlug,
          orgSlug,
          role: 'member' as const,
          canSwitchOrg: false,
          onSwitchOrg: () => undefined,
          userId: session.boundUserId(),
        }
      : null;

  const activeWorkspace =
    readOnlyWorkspace ??
    (org && !pickingOrg
      ? {
          orgId: org.orgId,
          orgName: org.name,
          orgSlug: org.slug,
          role: org.role,
          canSwitchOrg: orgs.length > 1,
          onSwitchOrg: () => setPickingOrg(true),
          userId: me.data?.userId ?? null,
        }
      : offlineFallback
        ? {
            orgId: null as string | null,
            orgName: orgSlug,
            orgSlug,
            role: 'member' as const,
            canSwitchOrg: false,
            onSwitchOrg: () => setPickingOrg(false),
            userId: null,
          }
        : null);

  const androidTopInset = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;

  if (activeWorkspace) {
    const badgeCount = countsQuery.isError ? 0 : (countsQuery.data?.unread ?? 0);
    const conversationsA11y =
      badgeCount > 0
        ? t('tabs.conversationsUnreadA11y', { count: String(badgeCount) })
        : t('tabs.conversations');
    const captureA11y =
      capturePendingCount > 0
        ? t('tabs.capturePendingA11y', { count: String(capturePendingCount) })
        : t('capture.title');
    const teamworkA11y =
      teamworkPendingCount > 0
        ? t('tabs.teamworkPendingA11y', { count: String(teamworkPendingCount) })
        : t('tabs.teamwork');
    const messengerA11y =
      messengerUnreadCount > 0
        ? t('tabs.messengerUnreadA11y', { count: String(messengerUnreadCount) })
        : t('tabs.messenger');

    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: palette.background, paddingTop: androidTopInset }}>
        {isReadOnly && !accountOpen ? (
          <View style={{ paddingHorizontal: 16, paddingTop: 8 }}>
            <Banner tone="warn">
              <Body tone="warning">{t('lock.offlineReadOnlyHint')}</Body>
              {reconnectOffline ? <Body tone="danger">{t('lock.reconnectOffline')}</Body> : null}
              <PrimaryButton
                label={reconnecting ? t('lock.reconnecting') : t('lock.reconnect')}
                busy={reconnecting}
                onPress={() => void handleReconnect()}
              />
            </Banner>
          </View>
        ) : null}
        {!accountOpen ? (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingHorizontal: 16,
              paddingTop: 8,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '600', color: palette.muted }}>
                {`${activeWorkspace.orgName} (${t(roleLabelKey(activeWorkspace.role))})`}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('account.openButtonA11y')}
              accessibilityState={{ expanded: accountOpen }}
              onPress={() => setAccountOpen(true)}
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
              <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
                {t('account.openButton')}
              </Text>
            </Pressable>
          </View>
        ) : null}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="tablist"
          style={{
            flexGrow: 0,
            display: accountOpen ? 'none' : 'flex',
          }}
          contentContainerStyle={{
            flexGrow: 1,
            flexDirection: 'row',
            gap: 6,
            paddingTop: 8,
            paddingHorizontal: 16,
            paddingBottom: 4,
          }}
        >
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.vy')}
            accessibilityState={{ selected: activeTab === 'vy' }}
            onPress={() => setActiveTab('vy')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'vy' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'vy' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'vy' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.vy')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={messengerA11y}
            accessibilityState={{ selected: activeTab === 'messenger' }}
            onPress={() => setActiveTab('messenger')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'messenger' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'messenger' ? palette.primary : palette.surface,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'messenger' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.messenger')}
            </Text>
            {messengerUnreadCount > 0 ? (
              <View
                style={{
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  paddingHorizontal: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor:
                    activeTab === 'messenger' ? palette.primaryText : palette.primary,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '700',
                    color:
                      activeTab === 'messenger' ? palette.primary : palette.primaryText,
                  }}
                >
                  {messengerUnreadCount > 99 ? '99+' : String(messengerUnreadCount)}
                </Text>
              </View>
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.approvals')}
            accessibilityState={{ selected: activeTab === 'approvals' }}
            onPress={() => setActiveTab('approvals')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'approvals' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'approvals' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'approvals' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.approvals')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={conversationsA11y}
            accessibilityState={{ selected: activeTab === 'conversations' }}
            onPress={() => setActiveTab('conversations')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'conversations' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'conversations' ? palette.primary : palette.surface,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'conversations' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.conversations')}
            </Text>
            {badgeCount > 0 ? (
              <View
                style={{
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  paddingHorizontal: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor:
                    activeTab === 'conversations' ? palette.primaryText : palette.primary,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '700',
                    color:
                      activeTab === 'conversations' ? palette.primary : palette.primaryText,
                  }}
                >
                  {badgeCount > 99 ? '99+' : String(badgeCount)}
                </Text>
              </View>
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={captureA11y}
            accessibilityState={{ selected: activeTab === 'capture' }}
            onPress={() => setActiveTab('capture')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'capture' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'capture' ? palette.primary : palette.surface,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'capture' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.capture')}
            </Text>
            {capturePendingCount > 0 ? (
              <View
                style={{
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  paddingHorizontal: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor:
                    activeTab === 'capture' ? palette.primaryText : palette.warning,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '700',
                    color:
                      activeTab === 'capture' ? palette.primary : palette.primaryText,
                  }}
                >
                  {capturePendingCount > 99 ? '99+' : String(capturePendingCount)}
                </Text>
              </View>
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.contacts')}
            accessibilityState={{ selected: activeTab === 'contacts' }}
            onPress={() => setActiveTab('contacts')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'contacts' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'contacts' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'contacts' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.contacts')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.deals')}
            accessibilityState={{ selected: activeTab === 'deals' }}
            onPress={() => setActiveTab('deals')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'deals' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'deals' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'deals' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.deals')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.meetings')}
            accessibilityState={{ selected: activeTab === 'meetings' }}
            onPress={() => setActiveTab('meetings')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'meetings' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'meetings' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'meetings' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.meetings')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t('tabs.hr')}
            accessibilityState={{ selected: activeTab === 'hr' }}
            onPress={() => setActiveTab('hr')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'hr' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'hr' ? palette.primary : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'hr' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.hr')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={teamworkA11y}
            accessibilityState={{ selected: activeTab === 'teamwork' }}
            onPress={() => setActiveTab('teamwork')}
            style={{
              flexGrow: 1,
              minHeight: 48,
              minWidth: 64,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: activeTab === 'teamwork' ? palette.primary : palette.border,
              backgroundColor: activeTab === 'teamwork' ? palette.primary : palette.surface,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              paddingHorizontal: 10,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 14,
                fontWeight: '700',
                color: activeTab === 'teamwork' ? palette.primaryText : palette.text,
              }}
            >
              {t('tabs.teamwork')}
            </Text>
            {teamworkPendingCount > 0 ? (
              <View
                style={{
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  paddingHorizontal: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor:
                    activeTab === 'teamwork' ? palette.primaryText : palette.warning,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '700',
                    color:
                      activeTab === 'teamwork' ? palette.primary : palette.primaryText,
                  }}
                >
                  {teamworkPendingCount > 99 ? '99+' : String(teamworkPendingCount)}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </ScrollView>

        {accountOpen ? (
          <View style={{ flex: 1 }}>
            <AccountPrivacyScreen
              canSwitchOrg={activeWorkspace.canSwitchOrg}
              isReadOnly={isReadOnly}
              onBack={() => setAccountOpen(false)}
              onSwitchOrg={activeWorkspace.onSwitchOrg}
              orgName={activeWorkspace.orgName}
              orgSlug={activeWorkspace.orgSlug}
              pendingCaptureCount={capturePendingCount}
              role={activeWorkspace.role}
              serverUrl={serverUrl}
              userDisplayName={me.data?.displayName ?? null}
              userEmail={me.data?.email ?? null}
              userId={activeWorkspace.userId}
            />
          </View>
        ) : null}
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'vy' ? 'flex' : 'none' }}>
          <VyWorkspaceScreen
            key={`vy:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isActiveTab={!accountOpen && activeTab === 'vy'}
            isReadOnly={isReadOnly}
            locale={locale}
            onOpenApprovals={() => setActiveTab('approvals')}
            onOpenMessenger={() => setActiveTab('messenger')}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgId={activeWorkspace.orgId}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userDisplayName={me.data?.displayName ?? null}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'messenger' ? 'flex' : 'none' }}>
          <MessengerInboxScreen
            key={`messenger:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isActiveTab={!accountOpen && activeTab === 'messenger'}
            isReadOnly={isReadOnly}
            locale={locale}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            onUnreadCountChange={setMessengerUnreadCount}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'approvals' ? 'flex' : 'none' }}>
          <ApprovalsQueueScreen
            key={`approvals:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isReadOnly={isReadOnly}
            locale={locale}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'conversations' ? 'flex' : 'none' }}>
          <ConversationsInboxScreen
            key={`conversations:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            initialConversationId={pendingConversationId}
            isActiveTab={!accountOpen && activeTab === 'conversations'}
            isReadOnly={isReadOnly}
            locale={locale}
            onInitialConversationConsumed={() => setPendingConversationId(null)}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'capture' ? 'flex' : 'none' }}>
          <CaptureReceiptScreen
            key={`capture:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isActiveTab={!accountOpen && activeTab === 'capture'}
            isReadOnly={isReadOnly}
            locale={locale}
            onOpenApprovals={() => setActiveTab('approvals')}
            onPendingCountChange={setCapturePendingCount}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgId={activeWorkspace.orgId}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'contacts' ? 'flex' : 'none' }}>
          <ContactsLookupScreen
            key={`contacts:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isActiveTab={!accountOpen && activeTab === 'contacts'}
            isReadOnly={isReadOnly}
            locale={locale}
            onOpenConversation={(conversationId) => {
              setPendingConversationId(conversationId);
              setActiveTab('conversations');
            }}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'deals' ? 'flex' : 'none' }}>
          <DealsPipelineScreen
            key={`deals:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            isActiveTab={!accountOpen && activeTab === 'deals'}
            isReadOnly={isReadOnly}
            locale={locale}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'meetings' ? 'flex' : 'none' }}>
          <MeetingsListScreen
            key={`meetings:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            initialMeetingId={pendingMeetingId}
            isActiveTab={!accountOpen && activeTab === 'meetings'}
            isReadOnly={isReadOnly}
            locale={locale}
            onInitialMeetingConsumed={handleInitialMeetingConsumed}
            onOpenApprovals={() => setActiveTab('approvals')}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgId={activeWorkspace.orgId}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'hr' ? 'flex' : 'none' }}>
          <HrWorkspaceScreen
            key={`hr:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            initialHrRoute={matchesActiveHrOrg(pendingHrRoute, activeWorkspace.orgSlug) ? pendingHrRoute : null}
            isActiveTab={!accountOpen && activeTab === 'hr'}
            isReadOnly={isReadOnly}
            locale={locale}
            onInitialHrRouteConsumed={handleInitialHrRouteConsumed}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
        <View style={{ flex: 1, display: !accountOpen && activeTab === 'teamwork' ? 'flex' : 'none' }}>
          <TeamworkWorkspaceScreen
            key={`teamwork:${serverUrl}:${activeWorkspace.orgSlug}:${activeWorkspace.userId ?? ''}`}
            canSwitchOrg={activeWorkspace.canSwitchOrg}
            initialTeamworkRoute={
              matchesActiveTeamworkOrg(pendingTeamworkRoute, activeWorkspace.orgSlug)
                ? pendingTeamworkRoute
                : null
            }
            isActiveTab={!accountOpen && activeTab === 'teamwork'}
            isReadOnly={isReadOnly}
            locale={locale}
            onInitialTeamworkRouteConsumed={handleInitialTeamworkRouteConsumed}
            onOpenApprovals={() => setActiveTab('approvals')}
            onPendingCountChange={setTeamworkPendingCount}
            onSwitchOrg={activeWorkspace.onSwitchOrg}
            orgId={activeWorkspace.orgId}
            orgName={activeWorkspace.orgName}
            orgSlug={activeWorkspace.orgSlug}
            role={activeWorkspace.role}
            serverUrl={serverUrl}
            userId={activeWorkspace.userId}
          />
        </View>
      </SafeAreaView>
    );
  }

  if (accountOpen) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: palette.background, paddingTop: androidTopInset }}>
        <AccountPrivacyScreen
          isReadOnly={isReadOnly}
          onBack={() => setAccountOpen(false)}
          orgName={org?.name ?? null}
          orgSlug={org?.slug ?? orgSlug}
          pendingCaptureCount={capturePendingCount}
          role={org?.role ?? null}
          serverUrl={serverUrl}
          userDisplayName={me.data?.displayName ?? null}
          userEmail={me.data?.email ?? null}
          userId={me.data?.userId ?? session.boundUserId()}
        />
      </SafeAreaView>
    );
  }

  return (
    <Screen>
      {me.isPending ? (
        <>
          <ActivityIndicator accessibilityLabel={t('home.loading')} />
          <Body tone="muted">{t('home.loading')}</Body>
        </>
      ) : me.isError ? (
        <>
          <Body tone="danger">{isMfaRequired(me.error) ? t('home.error.mfa') : t('home.error.generic')}</Body>
          {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
          {isMfaRequired(me.error) ? (
            <PrimaryButton
              label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
              busy={verifyingMfa}
              onPress={() => void handleVerifyMfa()}
            />
          ) : (
            <PrimaryButton label={t('home.retry')} onPress={() => void me.refetch()} />
          )}
        </>
      ) : (
        <>
          <Title>{t('home.title', { name: me.data.displayName ?? me.data.email })}</Title>
          {orgs.length === 0 ? <Body>{t('home.noOrg')}</Body> : null}
          {orgs.length > 1 || (orgs.length === 1 && !org) ? (
            <>
              <Body>{t('home.pickOrg')}</Body>
              {orgs.map((o) => (
                <PrimaryButton
                  key={o.slug}
                  label={o.name}
                  onPress={() => {
                    void session.setOrg(o.slug);
                    setPickingOrg(false);
                  }}
                />
              ))}
              {pickingOrg && org ? (
                <LinkButton label={t('approvals.back')} onPress={() => setPickingOrg(false)} />
              ) : null}
            </>
          ) : null}
        </>
      )}
      <LinkButton
        label={t('account.openButton')}
        accessibilityLabel={t('account.openButtonA11y')}
        onPress={() => setAccountOpen(true)}
      />
      <LinkButton label={t('home.signOut')} onPress={() => void session.signOut()} />
      <Body tone="muted">{t('home.signOutHint')}</Body>
    </Screen>
  );
}
