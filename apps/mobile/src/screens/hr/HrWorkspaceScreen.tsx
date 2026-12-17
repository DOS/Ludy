// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR workspace shell: profile access check, unlinked/viewer/module-off/offline/MFA states,
// extensible sub-tab bar (S33-1..4), and Attendance view host (issue #9479).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadHrSelfProfile } from './attendance-actions.ts';
import { HrAttendanceView } from './HrAttendanceView.tsx';
import { HrLeaveOtView } from './HrLeaveOtView.tsx';
import { HrPayslipsView } from './HrPayslipsView.tsx';
import { purgePayslipQueries } from './payslip-gate.ts';
import {
  canAccessHrSelfService,
  hrFailureMessageKey,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';

interface HrWorkspaceScreenProps {
  serverUrl: string;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
}

type HrSubTab = 'attendance' | 'requests' | 'payslips';

const HR_SUB_TABS: ReadonlyArray<{ id: HrSubTab; labelKey: MessageKey }> = [
  { id: 'attendance', labelKey: 'hr.tabs.attendance' },
  { id: 'requests', labelKey: 'hr.tabs.requests' },
  { id: 'payslips', labelKey: 'hr.tabs.payslips' },
];

export function HrWorkspaceScreen(props: HrWorkspaceScreenProps) {
  const {
    serverUrl,
    orgSlug,
    orgName,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    isActiveTab = true,
    isReadOnly = false,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [subTab, setSubTab] = useState<HrSubTab>('attendance');
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [childRevokedReason, setChildRevokedReason] = useState<
    'module-disabled' | 'auth' | 'not-linked' | 'forbidden' | null
  >(null);

  const mountedRef = useRef(true);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSubTab('attendance');
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setChildRevokedReason(null);
  }, [serverUrl, orgSlug, userId]);

  const isViewer = !canAccessHrSelfService(role);

  const profileQueryKey = useMemo(
    () => ['hr', 'profile', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  function clearChildHrQueries() {
    qc.removeQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'shifts', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'requests', serverUrl, orgSlug] });
    purgePayslipQueries(qc);
  }

  function handleChildScopeRevoked(reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') {
    clearChildHrQueries();
    if (reason === 'not-linked') {
      setChildRevokedReason('not-linked');
      void profileQuery.refetch();
      return;
    }
    setChildRevokedReason(reason);
  }

  const profileQuery = useQuery<HrSelfProfile, Error & { reason?: HrActionFailureReason }>({
    queryKey: profileQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfProfile({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          clearChildHrQueries();
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && !isViewer,
    retry: false,
    staleTime: 30_000,
  });

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== currentScope) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setChildRevokedReason(null);
      await qc.invalidateQueries({ queryKey: ['hr'] });
      await profileQuery.refetch();
    } finally {
      if (mountedRef.current) setVerifyingMfa(false);
    }
  }

  function handleRetryProfile() {
    if (isReadOnly) return;
    setChildRevokedReason(null);
    setMfaFeedback(null);
    void profileQuery.refetch();
  }

  const isStaleProfileError = profileQuery.isError && profileQuery.error.message === 'stale-session';
  const profileErrorReason =
    profileQuery.isError && !isStaleProfileError ? (profileQuery.error.reason ?? 'refused') : null;
  const effectiveBlockedReason = childRevokedReason ?? profileErrorReason;
  const profile = profileQuery.data ?? null;

  const baseHeader = (
    <View style={{ gap: 10 }}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Title>{t('hr.title')}</Title>
          <Body tone="muted">{t('hr.subtitle')}</Body>
        </View>
        {canSwitchOrg && !isReadOnly ? (
          <LinkButton label={t('approvals.orgSwitch')} onPress={onSwitchOrg} />
        ) : null}
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('home.org', { org: orgName })}
      </Text>
    </View>
  );

  if (
    !isViewer &&
    !isReadOnly &&
    effectiveBlockedReason === null &&
    profile !== null &&
    profile.linked
  ) {
    const profileDetails = [profile.jobTitle, profile.departmentName, profile.legalEntityName]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join(' · ');

    const workspaceHeader = (
      <View style={{ gap: 12 }}>
        {baseHeader}

        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
          ]}
        >
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
              {profile.displayName ?? orgName}
            </Text>
            {profile.status === 'ended' ? (
              <Badge tone="warn" label={t('hr.profile.statusEnded')} />
            ) : null}
          </View>
          {profileDetails.length > 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{profileDetails}</Text>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="tablist"
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          {HR_SUB_TABS.map((tabItem) => (
            <ChoiceChip
              key={tabItem.id}
              accessibilityRole="tab"
              label={t(tabItem.labelKey)}
              selected={subTab === tabItem.id}
              onPress={() => setSubTab(tabItem.id)}
            />
          ))}
        </ScrollView>
      </View>
    );

    if (subTab === 'payslips') {
      return (
        <HrPayslipsView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          isActive={isActiveTab && subTab === 'payslips'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'attendance') {
      return (
        <HrAttendanceView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'attendance'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'requests') {
      return (
        <HrLeaveOtView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'requests'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        !isViewer && !isReadOnly ? (
          <RefreshControl
            refreshing={profileQuery.isFetching && !profileQuery.isPending}
            onRefresh={handleRetryProfile}
          />
        ) : undefined
      }
    >
      {baseHeader}

      {isViewer ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.viewer')}</Body>
        </Banner>
      ) : isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : profileQuery.isPending ? (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('hr.loading')} />
          <Body tone="muted">{t('hr.loading')}</Body>
        </View>
      ) : effectiveBlockedReason === 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : effectiveBlockedReason !== null && effectiveBlockedReason !== 'not-linked' ? (
        <Banner
          tone={
            effectiveBlockedReason === 'module-disabled'
              ? 'info'
              : effectiveBlockedReason === 'offline' || effectiveBlockedReason === 'forbidden'
                ? 'warn'
                : 'danger'
          }
        >
          <Body
            tone={
              effectiveBlockedReason === 'module-disabled'
                ? 'normal'
                : effectiveBlockedReason === 'offline' || effectiveBlockedReason === 'forbidden'
                  ? 'warning'
                  : 'danger'
            }
          >
            {t(hrFailureMessageKey(effectiveBlockedReason))}
          </Body>
          {effectiveBlockedReason !== 'auth' && effectiveBlockedReason !== 'forbidden' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRetryProfile} />
          ) : null}
        </Banner>
      ) : (profile && !profile.linked) || effectiveBlockedReason === 'not-linked' ? (
        <Banner tone="info">
          <Text style={[styles.cardTitle, { color: palette.text }]}>{t('hr.unlinked.title')}</Text>
          <Body>{t('hr.unlinked.body')}</Body>
          {profile && profile.managesDepartmentCount > 0 ? (
            <Body tone="muted">
              {t('hr.unlinked.managerHint', { count: String(profile.managesDepartmentCount) })}
            </Body>
          ) : null}
          <SecondaryButton label={t('home.retry')} onPress={handleRetryProfile} />
        </Banner>
      ) : null}
    </ScrollView>
  );
}
