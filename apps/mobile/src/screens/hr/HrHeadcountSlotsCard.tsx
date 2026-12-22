// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39D Salary-Isolated Headcount Slots Card for HrTeamConsoleView (issue #11138):
// calls strictly hr.budget.headcount.slots for L1 department & branch managers returning ONLY
// approved slots, active headcount, open openings, and remaining slots with ZERO VND, salary,
// or budget-cap fields ever requested, cached, or rendered, plus 5-trigger cache purge.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadHrHeadcountSlots } from './budget-forecast-actions.ts';
import {
  canViewHeadcountSlots,
  filterHeadcountSlotsByDepartment,
  headcountScopeTypeMessageKey,
  headcountSlotsFailureMessageKey,
  headcountSlotStatusTone,
  hrHeadcountSlotsQueryKey,
  purgeHeadcountSlotsQueries,
  resolveHeadcountSlotStatus,
  summarizeHeadcountSlots,
  type BudgetForecastFailureReason,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from './budget-forecast-model.ts';

export interface HrHeadcountSlotsCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  departmentId?: string;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryError = Error & { reason?: BudgetForecastFailureReason };

function slotScopeLabel(slot: HrHeadcountSlotView): string {
  if (slot.scopeType === 'department' && slot.departmentName) {
    return t('hr.team.headcountSlots.scope.department', { name: slot.departmentName });
  }
  if (slot.scopeType === 'work_location' && slot.workLocationName) {
    return t('hr.team.headcountSlots.scope.work_location', { name: slot.workLocationName });
  }
  return t('hr.team.headcountSlots.scope.org');
}

function slotStatusLabel(slot: HrHeadcountSlotView): string {
  const status = resolveHeadcountSlotStatus(slot);
  if (status === 'exceeded') {
    return t('hr.team.headcountSlots.status.exceeded', {
      count: String(Math.abs(slot.remainingSlots)),
    });
  }
  if (status === 'full') {
    return t('hr.team.headcountSlots.status.full');
  }
  return t('hr.team.headcountSlots.status.available', {
    count: String(slot.remainingSlots),
  });
}

export function HrHeadcountSlotsCard(props: HrHeadcountSlotsCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    departmentId = '',
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canAccess = canViewHeadcountSlots(role);
  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const prevActiveRef = useRef(isActive);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const isTenantScopeCurrent = useCallback((): boolean => {
    if (isReadOnlyRef.current) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }, [serverUrl, orgSlug, userId]);

  // Trigger 1 (unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeHeadcountSlotsQueries(qc);
    };
  }, [qc]);

  // Trigger 1 (tab leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeHeadcountSlotsQueries(qc);
      setMfaFeedback(null);
    }
    prevActiveRef.current = isActive;
  }, [isActive, qc]);

  // Trigger 2 (AppState inactive / background)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const nextPhase =
        nextState === 'active'
          ? 'active'
          : nextState === 'background'
            ? 'background'
            : 'inactive';
      isAppActiveRef.current = nextPhase === 'active';
      setAppPhase(nextPhase);
      if (nextPhase === 'background' || nextPhase === 'inactive') {
        purgeHeadcountSlotsQueries(qc);
      }
    });
    return () => subscription.remove();
  }, [qc]);

  // Trigger 3 (org / user switch)
  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      purgeHeadcountSlotsQueries(qc);
      setVerifyingMfa(false);
      setMfaFeedback(null);
    }
  }, [currentScope, qc]);

  // Trigger 4 (session lock / revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeHeadcountSlotsQueries(qc);
      }
    });
  }, [qc, isTenantScopeCurrent]);

  const queryKey = useMemo(
    () => hrHeadcountSlotsQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const slotsQuery = useQuery<HrHeadcountSlotListResult | null, QueryError>({
    queryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrHeadcountSlots({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        isAppActiveRef.current &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        // Non-managers receive 403 from hr.budget.headcount.slots; hide cleanly.
        if (outcome.reason === 'forbidden') return null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && canAccess,
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (lastRefreshSignalRef.current !== refreshSignal) {
      lastRefreshSignalRef.current = refreshSignal;
      if (!isReadOnly && isActive && isAppActive && canAccess) {
        void slotsQuery.refetch();
      }
    }
  }, [refreshSignal, isReadOnly, isActive, isAppActive, canAccess, slotsQuery]);

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !isAppActiveRef.current || !canAccess) return;
    setMfaFeedback(null);
    void slotsQuery.refetch();
  }, [isReadOnly, canAccess, slotsQuery]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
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
      if (isTenantScopeCurrent() && isAppActiveRef.current) {
        await slotsQuery.refetch();
      }
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, isTenantScopeCurrent, slotsQuery]);

  const isStaleError = slotsQuery.isError && slotsQuery.error.message === 'stale-session';
  const errorReason =
    slotsQuery.isError && !isStaleError ? (slotsQuery.error.reason ?? 'refused') : null;
  const data = slotsQuery.data ?? null;

  const visibleSlots = useMemo(
    () => (data ? filterHeadcountSlotsByDepartment(data.slots, departmentId) : []),
    [data, departmentId],
  );
  const summary = useMemo(() => summarizeHeadcountSlots(visibleSlots), [visibleSlots]);

  if (!canAccess || isReadOnly || !isActive) {
    return null;
  }

  // Hide cleanly for non-manager employees (403 returned null) or when no slots exist at all.
  if (!slotsQuery.isPending && !errorReason && (data === null || data.slots.length === 0)) {
    return null;
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.team.headcountSlots.title')}</SectionHeading>
          <Body tone="muted">{t('hr.team.headcountSlots.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.team.headcountSlots.refresh')}
          busy={slotsQuery.isFetching && !slotsQuery.isPending}
          disabled={isReadOnly || slotsQuery.isFetching}
          onPress={handleRefresh}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t('hr.team.headcountSlots.salaryIsolatedBadge')} />
        {data ? (
          <>
            <Badge
              tone="info"
              label={t('hr.team.headcountSlots.fiscalYearBadge', {
                year: String(data.fiscalYear),
              })}
            />
            <Badge
              tone={
                summary.exceededCount > 0
                  ? 'danger'
                  : summary.fullCount > 0
                    ? 'warn'
                    : 'success'
              }
              label={t('hr.team.headcountSlots.totalApprovedBadge', {
                count: String(summary.totalApproved),
              })}
            />
          </>
        ) : null}
      </View>

      {slotsQuery.isPending ? (
        <View style={{ paddingVertical: 10, alignItems: 'center', gap: 6 }}>
          <ActivityIndicator accessibilityLabel={t('hr.team.headcountSlots.loading')} />
          <Body tone="muted">{t('hr.team.headcountSlots.loading')}</Body>
        </View>
      ) : errorReason === 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : errorReason ? (
        <Banner tone="danger">
          <Body tone="danger">{t(headcountSlotsFailureMessageKey(errorReason))}</Body>
          <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
        </Banner>
      ) : visibleSlots.length === 0 ? (
        <Body tone="muted">
          {departmentId.trim().length > 0
            ? t('hr.team.headcountSlots.emptyFiltered')
            : t('hr.team.headcountSlots.empty')}
        </Body>
      ) : (
        <View style={{ gap: 8 }}>
          {summary.byScopeType.length === 1 ? (
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('hr.team.headcountSlots.summaryLine', {
                approved: String(summary.totalApproved),
                active: String(summary.totalActive),
                openings: String(summary.totalOpenings),
                remaining: String(summary.totalRemaining),
              })}
            </Text>
          ) : (
            <View style={{ gap: 4 }}>
              {summary.byScopeType.map((group) => (
                <Text
                  key={group.scopeType}
                  style={[styles.meta, { color: palette.text, fontWeight: '600' }]}
                >
                  {t('hr.team.headcountSlots.summaryScopeLine', {
                    scope: t(headcountScopeTypeMessageKey(group.scopeType)),
                    approved: String(group.totalApproved),
                    active: String(group.totalActive),
                    openings: String(group.totalOpenings),
                    remaining: String(group.totalRemaining),
                  })}
                </Text>
              ))}
            </View>
          )}

          {visibleSlots.map((slot) => {
            const slotStatus = resolveHeadcountSlotStatus(slot);
            return (
              <View
                key={slot.id}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {slot.roleTitle}
                  </Text>
                  <Badge
                    tone={headcountSlotStatusTone(slotStatus)}
                    label={slotStatusLabel(slot)}
                  />
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {slotScopeLabel(slot)}
                </Text>

                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.team.headcountSlots.slotMetrics', {
                    approved: String(slot.approvedHeadcount),
                    active: String(slot.activeHeadcount),
                    openings: String(slot.openJobOpeningCount),
                    remaining: String(slot.remainingSlots),
                  })}
                </Text>

                {slot.plannedStartMonth ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.team.headcountSlots.plannedStart', {
                      month: slot.plannedStartMonth,
                    })}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
