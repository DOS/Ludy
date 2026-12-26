// SPDX-License-Identifier: AGPL-3.0-only
// Extensible 3-pill Owner/HR Operations Command Center shell ('pulse' S36-1, 'payroll-close'
// S36-2, 'recruiting' S36-3), strictly gated to owner/admin (issues #9663, #9664, #9665).

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { t } from '../../runtime.ts';
import { Banner, Body, ChoiceChip, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { purgeOpsBranchCostQueries } from './branch-coverage-model.ts';
import {
  canViewBudgetForecast,
  purgeBudgetForecastQueries,
} from './budget-forecast-model.ts';
import { purgeCommissionApprovalQueries } from './commission-model.ts';
import {
  purgeAttendanceWorkbenchQueriesForTrigger,
  purgeJobPayChangeQueriesForTrigger,
  purgeRecruitingPipelineQueriesForTrigger,
} from './hr-query-cache.ts';
import { HrBudgetForecastCard } from './HrBudgetForecastCard.tsx';
import { HrCommissionApprovalSection } from './HrCommissionApprovalSection.tsx';
import { HrJobPayChangeSection } from './HrJobPayChangeSection.tsx';
import { HrOpsPulseSection } from './HrOpsPulseSection.tsx';
import { HrOpsSelfOnboardingSection } from './HrOpsSelfOnboardingSection.tsx';
import { HrPayrollCloseSection } from './HrPayrollCloseSection.tsx';
import { HrRecruitingSection } from './HrRecruitingSection.tsx';
import { HrStaffExpenseApprovalSection } from './HrStaffExpenseApprovalSection.tsx';
import {
  canOpenHrOpsSubTab,
  hrOpsActionFeedScopeKey,
  hrOpsTodayWatchesScopeKey,
  type HrOpsPill,
  type HrRecruitingWatchFocus,
} from './ops-pulse-model.ts';
import {
  purgeGlobalPayrollQueries,
  purgeGuidedPayrollQueries,
  purgePayrollCloseQueries,
} from './payroll-close-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  type HrLocalizationPack,
} from './currency.ts';
import { purgeSelfOnboardingQueries } from './self-onboarding-model.ts';
import { purgeStaffExpenseApprovalQueries } from './staff-expense-model.ts';

export interface HrOpsSectionRenderProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  canOpenTeam: boolean;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent: ReactNode;
  onNavigateHrTab?: (tab: 'team') => void;
  onFocusSelfOnboarding?: (options: { filter: 'payroll_blocking' | 'pending_review' }) => void;
  onFocusJobPayChange?: (options: { filter: 'pending_approval' | 'scheduled' }) => void;
  onOpenGuidedPayroll?: (options: { step: 1 | 2 | 3; runId: string | null }) => void;
  initialGuidedStep?: 1 | 2 | 3 | null;
  initialGuidedRunId?: string | null;
  guidedFocusSignal?: number;
  onFocusRecruiting?: (options: { focus: HrRecruitingWatchFocus }) => void;
  recruitingFocus?: HrRecruitingWatchFocus | null;
  recruitingFocusSignal?: number;
  onRefresh?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export type HrOpsSectionMap = Partial<
  Record<HrOpsPill, (props: HrOpsSectionRenderProps) => ReactNode>
>;

export const HR_OPS_PILL_META: ReadonlyArray<{ id: HrOpsPill; labelKey: MessageKey }> = [
  { id: 'pulse', labelKey: 'hr.ops.pills.pulse' },
  { id: 'payroll-close', labelKey: 'hr.ops.pills.payrollClose' },
  { id: 'recruiting', labelKey: 'hr.ops.pills.recruiting' },
];

const DEFAULT_OPS_SECTIONS: HrOpsSectionMap = {
  pulse: (sectionProps) => <HrOpsPulseSection {...sectionProps} />,
  'payroll-close': (sectionProps) => (
    <HrPayrollCloseSection
      serverUrl={sectionProps.serverUrl}
      orgSlug={sectionProps.orgSlug}
      userId={sectionProps.userId}
      role={sectionProps.role}
      locale={sectionProps.locale}
      baseCurrency={sectionProps.baseCurrency}
      localizationPack={sectionProps.localizationPack}
      isActiveTab={sectionProps.isActive}
      isReadOnly={sectionProps.isReadOnly}
      headerContent={sectionProps.headerContent}
      initialGuidedStep={sectionProps.initialGuidedStep}
      initialGuidedRunId={sectionProps.initialGuidedRunId}
      guidedFocusSignal={sectionProps.guidedFocusSignal}
      onFocusSelfOnboarding={sectionProps.onFocusSelfOnboarding}
      onFocusJobPayChange={sectionProps.onFocusJobPayChange}
      onScopeRevoked={sectionProps.onScopeRevoked}
    />
  ),
  recruiting: (sectionProps) => <HrRecruitingSection {...sectionProps} />,
};

export interface HrOpsCommandViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  selfEmployeeId?: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  canOpenTeam: boolean;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  initialPill?: HrOpsPill;
  sections?: HrOpsSectionMap;
  onNavigateHrTab?: (tab: 'team') => void;
  onFocusSelfOnboarding?: (options: { filter: 'payroll_blocking' | 'pending_review' }) => void;
  onFocusJobPayChange?: (options: { filter: 'pending_approval' | 'scheduled' }) => void;
  onOpenGuidedPayroll?: (options: { step: 1 | 2 | 3; runId: string | null }) => void;
  initialGuidedStep?: 1 | 2 | 3 | null;
  initialGuidedRunId?: string | null;
  guidedFocusSignal?: number;
  onRefresh?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrOpsCommandView(props: HrOpsCommandViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    selfEmployeeId = null,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    canOpenTeam,
    isActiveTab,
    isReadOnly,
    headerContent,
    initialPill = 'pulse',
    sections,
    onNavigateHrTab,
    onFocusSelfOnboarding: onFocusSelfOnboardingProp,
    onFocusJobPayChange: onFocusJobPayChangeProp,
    onRefresh: onRefreshProp,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();

  const canAccessOps = canOpenHrOpsSubTab(role);

  const mergedSections = useMemo<HrOpsSectionMap>(
    () => ({ ...DEFAULT_OPS_SECTIONS, ...sections }),
    [sections],
  );

  const availablePills = useMemo(
    () => HR_OPS_PILL_META.filter((pill) => mergedSections[pill.id] !== undefined),
    [mergedSections],
  );

  const resolvedInitialPill: HrOpsPill =
    mergedSections[initialPill] !== undefined ? initialPill : (availablePills[0]?.id ?? 'pulse');

  const [selectedPill, setSelectedPill] = useState<HrOpsPill>(resolvedInitialPill);
  const [selfOnboardingFocusFilter, setSelfOnboardingFocusFilter] = useState<
    'payroll_blocking' | 'pending_review' | null
  >(null);
  const [selfOnboardingFocusSignal, setSelfOnboardingFocusSignal] = useState(0);
  const [jobPayChangeFocusFilter, setJobPayChangeFocusFilter] = useState<
    'pending_approval' | 'scheduled' | null
  >(null);
  const [jobPayChangeFocusSignal, setJobPayChangeFocusSignal] = useState(0);
  const [guidedPayrollFocus, setGuidedPayrollFocus] = useState<{
    step: 1 | 2 | 3;
    runId: string | null;
    signal: number;
  } | null>(null);
  const [recruitingFocus, setRecruitingFocus] = useState<{
    focus: HrRecruitingWatchFocus;
    signal: number;
  } | null>(null);
  const [pulseRefreshSignal, setPulseRefreshSignal] = useState(0);

  useEffect(() => {
    setSelectedPill(resolvedInitialPill);
    setSelfOnboardingFocusFilter(null);
    setJobPayChangeFocusFilter(null);
    setGuidedPayrollFocus(null);
    setRecruitingFocus(null);
  }, [serverUrl, orgSlug, userId, resolvedInitialPill]);

  useEffect(() => {
    if (!canAccessOps || !isActiveTab) {
      purgePayrollCloseQueries(qc);
      purgeGlobalPayrollQueries(qc);
      purgeGuidedPayrollQueries(qc);
      purgeBudgetForecastQueries(qc);
      purgeStaffExpenseApprovalQueries(qc);
      purgeCommissionApprovalQueries(qc);
      purgeSelfOnboardingQueries(qc);
      purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
      purgeRecruitingPipelineQueriesForTrigger(qc, 'tab-leave');
    }
  }, [canAccessOps, isActiveTab, qc]);

  const activePill: HrOpsPill =
    mergedSections[selectedPill] !== undefined ? selectedPill : (availablePills[0]?.id ?? 'pulse');

  const handleFocusSelfOnboarding = useCallback(
    (options: { filter: 'payroll_blocking' | 'pending_review' }) => {
      if (activePill === 'payroll-close') {
        purgePayrollCloseQueries(qc);
        purgeGlobalPayrollQueries(qc);
        purgeGuidedPayrollQueries(qc);
      }
      setSelectedPill('pulse');
      setSelfOnboardingFocusFilter(options.filter);
      setSelfOnboardingFocusSignal((prev) => prev + 1);
      onFocusSelfOnboardingProp?.(options);
    },
    [activePill, qc, onFocusSelfOnboardingProp],
  );

  const handleFocusJobPayChange = useCallback(
    (options: { filter: 'pending_approval' | 'scheduled' }) => {
      if (activePill === 'payroll-close') {
        purgePayrollCloseQueries(qc);
        purgeGlobalPayrollQueries(qc);
        purgeGuidedPayrollQueries(qc);
      }
      setSelectedPill('pulse');
      setJobPayChangeFocusFilter(options.filter);
      setJobPayChangeFocusSignal((prev) => prev + 1);
      onFocusJobPayChangeProp?.(options);
    },
    [activePill, qc, onFocusJobPayChangeProp],
  );

  const handleOpenGuidedPayroll = useCallback(
    (options: { step: 1 | 2 | 3; runId: string | null }) => {
      if (activePill === 'pulse') {
        purgeOpsBranchCostQueries(qc);
        purgeBudgetForecastQueries(qc);
        purgeStaffExpenseApprovalQueries(qc);
        purgeCommissionApprovalQueries(qc);
        purgeSelfOnboardingQueries(qc);
        purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
        purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
      }
      setGuidedPayrollFocus((prev) => ({
        step: options.step,
        runId: options.runId,
        signal: (prev?.signal ?? 0) + 1,
      }));
      setSelectedPill('payroll-close');
    },
    [activePill, qc],
  );

  const handleFocusRecruiting = useCallback(
    (options: { focus: HrRecruitingWatchFocus }) => {
      if (activePill === 'pulse') {
        purgeOpsBranchCostQueries(qc);
        purgeBudgetForecastQueries(qc);
        purgeStaffExpenseApprovalQueries(qc);
        purgeCommissionApprovalQueries(qc);
        purgeSelfOnboardingQueries(qc);
        purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
        purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
      }
      setRecruitingFocus((prev) => ({
        focus: options.focus,
        signal: (prev?.signal ?? 0) + 1,
      }));
      setSelectedPill('recruiting');
    },
    [activePill, qc],
  );

  const handlePulseRefresh = useCallback(() => {
    setPulseRefreshSignal((prev) => prev + 1);
    onRefreshProp?.();
  }, [onRefreshProp]);

  if (!canAccessOps) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.ops.error.forbidden')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  function handleSelectPill(next: HrOpsPill) {
    setGuidedPayrollFocus(null);
    setRecruitingFocus(null);
    setSelfOnboardingFocusFilter(null);
    setJobPayChangeFocusFilter(null);
    if (activePill === 'pulse' && next !== 'pulse') {
      purgeOpsBranchCostQueries(qc);
      purgeBudgetForecastQueries(qc);
      purgeStaffExpenseApprovalQueries(qc);
      purgeCommissionApprovalQueries(qc);
      purgeSelfOnboardingQueries(qc);
      purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
    }
    if (activePill === 'payroll-close' && next !== 'payroll-close') {
      purgePayrollCloseQueries(qc);
      purgeGlobalPayrollQueries(qc);
      purgeGuidedPayrollQueries(qc);
    }
    if (activePill === 'recruiting' && next !== 'recruiting') {
      purgeRecruitingPipelineQueriesForTrigger(qc, 'tab-leave');
    }
    setSelectedPill(next);
  }

  const opsHeaderContent = (
    <View style={{ gap: 10 }}>
      {headerContent}

      <View style={{ gap: 4 }}>
        <SectionHeading>{t('hr.ops.title')}</SectionHeading>
        <Body tone="muted">{t('hr.ops.subtitle')}</Body>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        accessibilityLabel={t('hr.ops.pills.tablistA11y')}
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        {availablePills.map((pill) => (
          <ChoiceChip
            key={pill.id}
            accessibilityRole="tab"
            label={t(pill.labelKey)}
            selected={activePill === pill.id}
            onPress={() => handleSelectPill(pill.id)}
          />
        ))}
      </ScrollView>

      {activePill === 'pulse' ? (
        <View style={{ gap: 10 }}>
          <HrOpsSelfOnboardingSection
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            role={role}
            locale={locale}
            baseCurrency={baseCurrency}
            localizationPack={localizationPack}
            isActive={isActiveTab && activePill === 'pulse'}
            isReadOnly={isReadOnly}
            focusedFilter={selfOnboardingFocusFilter}
            focusSignal={selfOnboardingFocusSignal}
            onScopeRevoked={onScopeRevoked}
            onDecided={() => {
              void qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
            }}
          />
          <HrJobPayChangeSection
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            selfEmployeeId={selfEmployeeId}
            role={role}
            locale={locale}
            baseCurrency={baseCurrency}
            localizationPack={localizationPack}
            isActive={isActiveTab && activePill === 'pulse'}
            isReadOnly={isReadOnly}
            focusedFilter={jobPayChangeFocusFilter}
            focusSignal={jobPayChangeFocusSignal}
            refreshSignal={pulseRefreshSignal}
            onScopeRevoked={onScopeRevoked}
            onDecided={() => {
              void qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
              void qc.invalidateQueries({
                queryKey: hrOpsTodayWatchesScopeKey(serverUrl, orgSlug),
              });
            }}
          />
          {canViewBudgetForecast(role) ? (
            <HrBudgetForecastCard
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              locale={locale}
              baseCurrency={baseCurrency}
              localizationPack={localizationPack}
              isActive={isActiveTab && activePill === 'pulse'}
              isReadOnly={isReadOnly}
              onScopeRevoked={onScopeRevoked}
            />
          ) : null}
          <HrStaffExpenseApprovalSection
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            role={role}
            locale={locale}
            baseCurrency={baseCurrency}
            mode="owner"
            isActive={isActiveTab && activePill === 'pulse'}
            isReadOnly={isReadOnly}
            refreshSignal={pulseRefreshSignal}
            onScopeRevoked={onScopeRevoked}
            onDecided={() => {
              void qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
            }}
          />
          <HrCommissionApprovalSection
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            selfEmployeeId={selfEmployeeId}
            role={role}
            locale={locale}
            baseCurrency={baseCurrency}
            mode="owner"
            isActive={isActiveTab && activePill === 'pulse'}
            isReadOnly={isReadOnly}
            refreshSignal={pulseRefreshSignal}
            onScopeRevoked={onScopeRevoked}
            onDecided={() => {
              void qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
            }}
          />
        </View>
      ) : null}
    </View>
  );

  const renderSection = mergedSections[activePill] ?? DEFAULT_OPS_SECTIONS.pulse;
  if (!renderSection) return null;

  return renderSection({
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency,
    localizationPack,
    canOpenTeam,
    isActive:
      activePill === 'payroll-close'
        ? isActiveTab && activePill === 'payroll-close'
        : isActiveTab,
    isReadOnly,
    headerContent: opsHeaderContent,
    onNavigateHrTab,
    onFocusSelfOnboarding: handleFocusSelfOnboarding,
    onFocusJobPayChange: handleFocusJobPayChange,
    onOpenGuidedPayroll: handleOpenGuidedPayroll,
    initialGuidedStep: guidedPayrollFocus?.step ?? null,
    initialGuidedRunId: guidedPayrollFocus?.runId ?? null,
    guidedFocusSignal: guidedPayrollFocus?.signal ?? 0,
    onFocusRecruiting:
      mergedSections.recruiting !== undefined ? handleFocusRecruiting : undefined,
    recruitingFocus: recruitingFocus?.focus ?? null,
    recruitingFocusSignal: recruitingFocus?.signal ?? 0,
    onRefresh: activePill === 'pulse' ? handlePulseRefresh : undefined,
    onScopeRevoked,
  });
}
