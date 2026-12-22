// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39D S39D-3 (#11137, docs/plan/payroll.md section 41):
// Strictly headcount-only quota strip (ZERO VND / salary / gross / payroll cap fields!) for /hr/recruiting
// and /hr/my L1 Manager Console, backed exclusively by `hr.budget.headcount.slots`.
// Also provides a non-blocking advisory banner for creating a new job_opening on /hr/recruiting
// (with payroll cap context strictly for owner/admin, and headcount-slot-only for non-admin managers).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrBudgetAdvisoryCheckResult,
  type HrBudgetRegion,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { scrollAndHighlightTarget } from './hr/hr-scroll-arrival.ts';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatSignedVnd } from './hr-hire-simulator-drawer.tsx';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const REFRESH_ON_MOUNT = {
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

function isForbiddenSlotError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  const code =
    typeof err.code === 'string'
      ? err.code
      : typeof err.data?.code === 'string'
        ? err.data.code
        : '';
  return err.status === 403 || code === 'FORBIDDEN' || code === 'HR_BUDGET_SLOTS_FORBIDDEN';
}

export interface HeadcountQuotaSummary {
  approvedHeadcount: number;
  activeHeadcount: number;
  openJobOpeningCount: number;
  remainingSlots: number;
  hasFullOrExceeded: boolean;
}

/**
 * Pure headcount-only aggregator (strictly integer counts, zero monetary fields).
 * `hr.budget.headcount.slots` repeats scope-level `activeHeadcount` and `openJobOpeningCount` on every
 * role line sharing the same `(scopeType, departmentId, workLocationId)`. We therefore sum
 * `approvedHeadcount` across lines in each scope, count `activeHeadcount` and `openJobOpeningCount`
 * once per scope, and avoid summing overlapping scope hierarchies (`org` supersedes `department`/`work_location`,
 * and `department` is not summed on top of `work_location`).
 */
export function summarizeHeadcountSlots(
  slots: readonly HrHeadcountSlotView[],
): HeadcountQuotaSummary {
  type ScopeBucket = {
    scopeType: HrHeadcountSlotView['scopeType'];
    approvedHeadcount: number;
    activeHeadcount: number;
    openJobOpeningCount: number;
    remainingSlots: number;
  };

  const byScope = new Map<string, ScopeBucket>();
  for (const slot of slots) {
    const scopeKey = `${slot.scopeType}:${slot.departmentId ?? ''}:${slot.workLocationId ?? ''}`;
    const existing = byScope.get(scopeKey);
    if (existing) {
      existing.approvedHeadcount += slot.approvedHeadcount;
      existing.remainingSlots =
        existing.approvedHeadcount - existing.activeHeadcount - existing.openJobOpeningCount;
    } else {
      const approved = slot.approvedHeadcount;
      byScope.set(scopeKey, {
        scopeType: slot.scopeType,
        approvedHeadcount: approved,
        activeHeadcount: slot.activeHeadcount,
        openJobOpeningCount: slot.openJobOpeningCount,
        remainingSlots: approved - slot.activeHeadcount - slot.openJobOpeningCount,
      });
    }
  }

  const allBuckets = [...byScope.values()];
  const orgBuckets = allBuckets.filter((b) => b.scopeType === 'org');
  const deptBuckets = allBuckets.filter((b) => b.scopeType === 'department');
  const branchBuckets = allBuckets.filter((b) => b.scopeType === 'work_location');

  const primaryBuckets =
    orgBuckets.length > 0
      ? orgBuckets
      : deptBuckets.length > 0
        ? deptBuckets
        : branchBuckets;

  let approvedHeadcount = 0;
  let activeHeadcount = 0;
  let openJobOpeningCount = 0;
  let remainingSlots = 0;

  for (const bucket of primaryBuckets) {
    approvedHeadcount += bucket.approvedHeadcount;
    activeHeadcount += bucket.activeHeadcount;
    openJobOpeningCount += bucket.openJobOpeningCount;
    remainingSlots += bucket.remainingSlots;
  }

  // Evaluate full/exceeded status across ALL visible scopes so a full branch or department
  // is never masked by positive remaining slots in a broader/parallel scope.
  const hasFullOrExceeded = allBuckets.some((bucket) => bucket.remainingSlots <= 0);

  return {
    approvedHeadcount,
    activeHeadcount,
    openJobOpeningCount,
    remainingSlots,
    hasFullOrExceeded,
  };
}

function slotBadgeVariant(remainingSlots: number): 'destructive' | 'warning' | 'success' {
  if (remainingSlots < 0) return 'destructive';
  if (remainingSlots === 0) return 'warning';
  return 'success';
}

export interface HeadcountScopeGroup {
  scopeKey: string;
  scopeType: HrHeadcountSlotView['scopeType'];
  scopeName: string | null;
  approvedHeadcount: number;
  activeHeadcount: number;
  openJobOpeningCount: number;
  remainingSlots: number;
  roles: readonly HrHeadcountSlotView[];
}

/** Groups headcount slot rows by unique scope so scope-wide active/open/remaining counts are never repeated or misattributed per role. */
export function groupHeadcountSlotsByScope(
  slots: readonly HrHeadcountSlotView[],
): HeadcountScopeGroup[] {
  const map = new Map<string, Omit<HeadcountScopeGroup, 'roles'> & { roles: HrHeadcountSlotView[] }>();
  for (const slot of slots) {
    const scopeKey = `${slot.scopeType}:${slot.departmentId ?? ''}:${slot.workLocationId ?? ''}`;
    const existing = map.get(scopeKey);
    if (existing) {
      existing.approvedHeadcount += slot.approvedHeadcount;
      existing.remainingSlots =
        existing.approvedHeadcount - existing.activeHeadcount - existing.openJobOpeningCount;
      existing.roles.push(slot);
    } else {
      map.set(scopeKey, {
        scopeKey,
        scopeType: slot.scopeType,
        scopeName: slot.departmentName ?? slot.workLocationName ?? null,
        approvedHeadcount: slot.approvedHeadcount,
        activeHeadcount: slot.activeHeadcount,
        openJobOpeningCount: slot.openJobOpeningCount,
        remainingSlots:
          slot.approvedHeadcount - slot.activeHeadcount - slot.openJobOpeningCount,
        roles: [slot],
      });
    }
  }
  return [...map.values()];
}

export interface HrHeadcountQuotaStripProps {
  /** Controls whether the strip queries `hr.budget.headcount.slots`. */
  enabled: boolean;
  /** True when the caller is owner/admin (uses `legalEntities.list`); false derives entities from manager-readable queries. */
  isOwnerOrAdmin?: boolean | undefined;
  /** Optional legal entity scope. */
  legalEntityId?: string | undefined;
  /** Optional fiscal year (defaults to current VN year). */
  fiscalYear?: number | undefined;
  /** Optional DOM id for deep-link scroll arrival (e.g. from VyTasksRail watch). */
  id?: string | undefined;
  /** When true, scrolls smoothly and highlights this strip once data resolves. */
  scrollOnReady?: boolean | undefined;
  /** Optional test data override (strictly non-monetary slot list). */
  dataOverride?: HrHeadcountSlotListResult | undefined;
  /** Optional test legal entities override for multi-entity selector testing. */
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  /** Optional test error override. */
  errorOverride?: unknown;
}

/**
 * Strictly non-monetary headcount quota strip rendered on /hr/recruiting and /hr/my L1 Manager Console.
 * NEVER requests or renders any VND, salary, gross, or budget cap fields.
 */
export function HrHeadcountQuotaStrip({
  enabled,
  isOwnerOrAdmin = false,
  legalEntityId,
  fiscalYear,
  id = 'hr-headcount-quota-strip',
  scrollOnReady = false,
  dataOverride,
  entitiesOverride,
  errorOverride,
}: HrHeadcountQuotaStripProps) {
  const t = useTranslations('hrRecruiting.headcountQuota');
  const f = useFormat();
  const scrolledRef = useRef(false);
  const [selectedEntityId, setSelectedEntityId] = useState(legalEntityId ?? '');

  const resolvedYear = fiscalYear ?? Number.parseInt(vietnamToday().slice(0, 4), 10);
  const activeEntityId = legalEntityId ?? selectedEntityId;
  const shouldDiscoverEntities =
    enabled &&
    legalEntityId === undefined &&
    dataOverride === undefined &&
    entitiesOverride === undefined &&
    errorOverride === undefined;

  // Owner/admin uses `legalEntities.list`; non-admin managers derive entity choices strictly from manager-readable queries.
  const adminEntitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled: shouldDiscoverEntities && isOwnerOrAdmin,
    retry: false,
    ...ONCE,
  });

  const managerProfileQ = useQuery({
    ...orpc.hr.self.profile.get.queryOptions({ input: {} }),
    enabled: shouldDiscoverEntities && !isOwnerOrAdmin,
    retry: false,
    ...ONCE,
  });

  const managerLocationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({ input: { includeArchived: false } }),
    enabled: shouldDiscoverEntities && !isOwnerOrAdmin,
    retry: false,
    ...ONCE,
  });

  const managerMeQ = useQuery({
    ...orpc.me.get.queryOptions(),
    enabled: shouldDiscoverEntities && !isOwnerOrAdmin,
    retry: false,
    ...ONCE,
  });

  const slotsQ = useQuery({
    ...orpc.hr.budget.headcount.slots.queryOptions({
      input: {
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
        fiscalYear: resolvedYear,
      },
    }),
    enabled: enabled && dataOverride === undefined && errorOverride === undefined,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  const derivedManagerEntities: Array<{ id: string; name: string }> = (() => {
    if (isOwnerOrAdmin) return [];
    const byId = new Map<string, string[]>();
    const profile = managerProfileQ.data;
    const currentUserId = managerMeQ.data?.userId ?? null;
    if (profile?.legalEntityId && profile.legalEntityName) {
      byId.set(profile.legalEntityId, [profile.legalEntityName]);
    }
    for (const dept of profile?.managedDepartments ?? []) {
      const names = byId.get(dept.legalEntityId) ?? [];
      if (!names.includes(dept.name)) names.push(dept.name);
      byId.set(dept.legalEntityId, names);
    }
    if (currentUserId) {
      for (const loc of managerLocationsQ.data?.locations ?? []) {
        if (loc.managerUserId !== currentUserId) continue;
        const names = byId.get(loc.legalEntityId) ?? [];
        if (!names.includes(loc.name)) names.push(loc.name);
        byId.set(loc.legalEntityId, names);
      }
    }
    return [...byId.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([entityId, labels]) => ({
        id: entityId,
        name: labels.slice(0, 2).join(' · ') || entityId.slice(0, 8),
      }));
  })();

  const entities =
    entitiesOverride ??
    (isOwnerOrAdmin
      ? Array.isArray(adminEntitiesQ.data)
        ? adminEntitiesQ.data
        : []
      : derivedManagerEntities);
  const canSwitchEntities = legalEntityId === undefined && entities.length > 1;
  const data = dataOverride ?? slotsQ.data;
  const queryError = errorOverride ?? slotsQ.error;
  const selectOptions =
    canSwitchEntities && data?.legalEntityId && !entities.some((e) => e.id === data.legalEntityId)
      ? [{ id: data.legalEntityId, name: data.legalEntityId.slice(0, 8) }, ...entities]
      : entities;
  const selectedEntityOptionId =
    (activeEntityId && selectOptions.some((e) => e.id === activeEntityId) ? activeEntityId : '') ||
    (data?.legalEntityId && selectOptions.some((e) => e.id === data.legalEntityId) ? data.legalEntityId : '') ||
    selectOptions[0]?.id ||
    '';

  useEffect(() => {
    if (!scrollOnReady || scrolledRef.current || !data || data.slots.length === 0) return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById(id);
    if (!el) return;
    scrolledRef.current = true;
    scrollAndHighlightTarget(el, { focus: true });
  }, [data, id, scrollOnReady]);

  if (!enabled) return null;
  if (queryError && isForbiddenSlotError(queryError) && !canSwitchEntities) return null;

  const isLoadingSlots = dataOverride === undefined && errorOverride === undefined && slotsQ.isLoading;
  const slots = data?.slots ?? [];

  // Hide cleanly when loaded with zero configured slots in a single-entity org,
  // while letting non-forbidden network/500 errors render LoadError with retry.
  if (!canSwitchEntities && !isLoadingSlots && !queryError && slots.length === 0) return null;

  const summary = summarizeHeadcountSlots(slots);
  const scopeGroups = groupHeadcountSlotsByScope(slots);

  return (
    <Card
      id={id}
      tabIndex={-1}
      className="block min-w-0 space-y-3 p-4 outline-none"
      aria-label={t('title')}
      data-testid="hr-headcount-quota-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <Badge variant="outline" data-testid="hr-headcount-quota-year">
            {t('fiscalYearBadge', { year: String(data?.fiscalYear ?? resolvedYear) })}
          </Badge>
          {slots.length > 0 && (
            <>
              <Badge variant={slotBadgeVariant(summary.remainingSlots)} data-testid="hr-headcount-quota-status">
                {summary.remainingSlots < 0
                  ? t('statusExceeded', { count: String(Math.abs(summary.remainingSlots)) })
                  : summary.remainingSlots === 0
                    ? t('statusFull')
                    : t('statusRemaining', { count: String(summary.remainingSlots) })}
              </Badge>
              {summary.remainingSlots > 0 && summary.hasFullOrExceeded && (
                <Badge variant="warning" data-testid="hr-headcount-quota-scope-alert">
                  {t('statusSomeScopesFull')}
                </Badge>
              )}
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canSwitchEntities && (
            <div className="flex items-center gap-2">
              <Label htmlFor={`${id}-entity`} className="text-xs text-muted-foreground">
                {t('entityLabel')}
              </Label>
              <NativeSelect
                id={`${id}-entity`}
                className={PHONE_SELECT}
                value={selectedEntityOptionId}
                onChange={(e) => setSelectedEntityId(e.target.value)}
                data-testid="hr-headcount-quota-entity-select"
              >
                {selectOptions.map((entity) => (
                  <NativeSelectOption key={entity.id} value={entity.id}>
                    {entity.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          {data && (
            <span className="text-xs text-muted-foreground">
              {t('scopeRoleHint', {
                scope: data.scopeRole === 'admin' ? t('scopeAdmin') : t('scopeManager'),
              })}
            </span>
          )}
        </div>
      </div>

      {isLoadingSlots ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-busy="true">
          <Skeleton className="h-14 w-full rounded-lg" />
          <Skeleton className="h-14 w-full rounded-lg" />
          <Skeleton className="h-14 w-full rounded-lg" />
          <Skeleton className="h-14 w-full rounded-lg" />
        </div>
      ) : queryError ? (
        isForbiddenSlotError(queryError) ? (
          <p className="text-xs text-muted-foreground">{t('emptyEntitySlots')}</p>
        ) : (
          <LoadError error={queryError} refetch={slotsQ.refetch} isFetching={slotsQ.isFetching} />
        )
      ) : slots.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('emptyEntitySlots')}</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/25 p-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">{t('approvedLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-headcount-approved-total">
                {f.number(summary.approvedHeadcount)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('activeLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-headcount-active-total">
                {f.number(summary.activeHeadcount)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('openOpeningsLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-headcount-open-total">
                {f.number(summary.openJobOpeningCount)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('remainingLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-headcount-remaining-total">
                {f.number(summary.remainingSlots)}
              </dd>
            </div>
          </dl>

          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="hr-headcount-slot-list">
            {scopeGroups.map((group) => (
              <li
                key={group.scopeKey}
                className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-card p-3 text-xs"
                data-testid="hr-headcount-slot-item"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <p className="font-semibold text-foreground">
                      {group.scopeName ?? t('scopeAdmin')}
                    </p>
                    <Badge variant={slotBadgeVariant(group.remainingSlots)}>
                      {t('slotRemainingShort', { count: String(group.remainingSlots) })}
                    </Badge>
                  </div>
                  <p className="tabular-nums text-muted-foreground">
                    {t('slotBreakdown', {
                      approved: String(group.approvedHeadcount),
                      active: String(group.activeHeadcount),
                      open: String(group.openJobOpeningCount),
                    })}
                  </p>
                </div>
                <ul className="space-y-1 border-t border-border/60 pt-1.5">
                  {group.roles.map((role) => (
                    <li
                      key={role.id}
                      className="flex flex-wrap items-center justify-between gap-1 text-foreground"
                      data-testid="hr-headcount-role-line"
                    >
                      <span className="font-medium">{role.roleTitle}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {t('roleApprovedOnly', { approved: String(role.approvedHeadcount) })}
                        {role.plannedStartMonth
                          ? ` · ${t('plannedStartMonth', { month: role.plannedStartMonth })}`
                          : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

export interface HrOpeningBudgetAdvisoryBannerProps {
  /** Owner/admin sees cap + headcount advisory; non-admin manager sees strictly headcount-slot-only advisory (zero VND). */
  isOwnerOrAdmin: boolean;
  legalEntityId?: string | undefined;
  departmentId?: string | null | undefined;
  proposedMonthlyGrossVnd?: string | null | undefined;
  region?: HrBudgetRegion | undefined;
  /** Optional overrides for SSR and unit tests. */
  advisoryOverride?: HrBudgetAdvisoryCheckResult | undefined;
  slotsOverride?: HrHeadcountSlotListResult | undefined;
}

/**
 * Non-blocking advisory check banner rendered inside OpeningForm when opening a new job_opening.
 * - For owner/admin: queries `hr.budget.advisoryCheck` (cap + headcount slot context).
 * - For non-admin managers: NEVER calls `hr.budget.advisoryCheck`; derives headcount-slot-only
 *   advisory purely from `hr.budget.headcount.slots` with ZERO VND / salary fields.
 */
export function HrOpeningBudgetAdvisoryBanner({
  isOwnerOrAdmin,
  legalEntityId,
  departmentId,
  proposedMonthlyGrossVnd,
  region = 'I',
  advisoryOverride,
  slotsOverride,
}: HrOpeningBudgetAdvisoryBannerProps) {
  const t = useTranslations('hrRecruiting.headcountQuota.openingAdvisory');
  const f = useFormat();

  const cleanGross =
    proposedMonthlyGrossVnd && /^\d{1,16}(\.\d{1,2})?$/.test(proposedMonthlyGrossVnd.trim())
      ? proposedMonthlyGrossVnd.trim()
      : null;

  const [debouncedGross, setDebouncedGross] = useState<string | null>(cleanGross);

  useEffect(() => {
    if (advisoryOverride !== undefined) {
      setDebouncedGross(cleanGross);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedGross(cleanGross);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [cleanGross, advisoryOverride]);

  const adminAdvisoryQ = useQuery({
    ...orpc.hr.budget.advisoryCheck.queryOptions({
      input: {
        targetKind: 'job_opening',
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(departmentId ? { departmentId } : {}),
        ...(debouncedGross ? { proposedMonthlyGrossVnd: debouncedGross } : {}),
        proposedHeadcount: 1,
        region,
      },
    }),
    enabled: isOwnerOrAdmin && advisoryOverride === undefined,
    placeholderData: keepPreviousData,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  const managerSlotsQ = useQuery({
    ...orpc.hr.budget.headcount.slots.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        fiscalYear: Number.parseInt(vietnamToday().slice(0, 4), 10),
      },
    }),
    enabled: !isOwnerOrAdmin && slotsOverride === undefined,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  if (isOwnerOrAdmin) {
    if (adminAdvisoryQ.error && isForbiddenSlotError(adminAdvisoryQ.error)) return null;
    const data = advisoryOverride ?? adminAdvisoryQ.data;
    if (!data || (!data.hasConfiguredBudget && !data.hasConfiguredHeadcount && data.reasons.length === 0)) {
      return null;
    }

    const toneClass =
      data.advisoryStatus === 'over_budget'
        ? 'border-destructive/40 bg-destructive/10'
        : data.advisoryStatus === 'near_cap'
          ? 'border-warning/40 bg-warning/10'
          : 'border-border bg-muted/25';

    const badgeVariant =
      data.advisoryStatus === 'over_budget'
        ? 'destructive'
        : data.advisoryStatus === 'near_cap'
          ? 'warning'
          : 'success';

    return (
      <Alert
        role="status"
        className={`mt-4 ${toneClass}`}
        data-testid="hr-opening-budget-advisory-admin"
      >
        <AlertTitle className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('adminTitle')}</span>
          <Badge variant={badgeVariant}>{t(`status.${data.advisoryStatus}`)}</Badge>
          <Badge variant="outline">{t('nonBlockingBadge')}</Badge>
        </AlertTitle>
        <AlertDescription className="mt-1.5 space-y-1 text-xs text-foreground">
          {data.hasConfiguredHeadcount && (
            <p className="tabular-nums">
              {t('headcountSummary', {
                approved: String(data.approvedHeadcount),
                active: String(data.activeHeadcount),
                open: String(data.openJobOpeningCount),
                remainingAfter: String(data.remainingSlotsAfter),
              })}
            </p>
          )}
          {data.hasConfiguredBudget && data.budgetCapVnd !== null && (
            <p className="tabular-nums">
              {t('adminCapSummary', {
                projected: f.money(data.projectedTotalPayrollVnd, 'VND'),
                cap: f.money(data.budgetCapVnd, 'VND'),
                variance:
                  data.varianceVnd !== null ? formatSignedVnd(f.money, data.varianceVnd) : '-',
              })}
            </p>
          )}
          {data.reasons.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              {data.reasons.map((reason) => (
                <li key={reason}>{t(`reasons.${reason}`)}</li>
              ))}
            </ul>
          )}
          <p className="text-muted-foreground">{t('nonBlockingHint')}</p>
        </AlertDescription>
      </Alert>
    );
  }

  // Strictly non-monetary headcount-slot-only advisory for L1 / branch managers (zero VND fields).
  if (managerSlotsQ.error && isForbiddenSlotError(managerSlotsQ.error)) return null;
  const slotsData = slotsOverride ?? managerSlotsQ.data;
  if (!slotsData || slotsData.slots.length === 0) return null;

  // Match backend `budgetAdvisoryCheck` scope rules strictly:
  // when a department is chosen, match that department (or fall back to org-wide slots);
  // when no department is chosen, match ONLY org-wide slots (never sum unrelated department/branch slots).
  const matchingSlots = departmentId
    ? slotsData.slots.filter((s) => s.scopeType === 'department' && s.departmentId === departmentId)
    : slotsData.slots.filter((s) => s.scopeType === 'org');
  const fallbackOrgSlots = departmentId ? slotsData.slots.filter((s) => s.scopeType === 'org') : [];
  const effectiveSlots = matchingSlots.length > 0 ? matchingSlots : fallbackOrgSlots;
  if (effectiveSlots.length === 0) return null;
  const summary = summarizeHeadcountSlots(effectiveSlots);
  const remainingAfter = summary.remainingSlots - 1;
  const isExceeded = remainingAfter < 0;
  const isFull = remainingAfter === 0;

  return (
    <Alert
      role="status"
      className={`mt-4 ${
        isExceeded
          ? 'border-destructive/40 bg-destructive/10'
          : isFull
            ? 'border-warning/40 bg-warning/10'
            : 'border-border bg-muted/25'
      }`}
      data-testid="hr-opening-budget-advisory-manager"
    >
      <AlertTitle className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t('managerTitle')}</span>
        <Badge variant={isExceeded ? 'destructive' : isFull ? 'warning' : 'success'}>
          {isExceeded
            ? t('managerStatusExceeded')
            : isFull
              ? t('managerStatusFull')
              : t('managerStatusWithin')}
        </Badge>
        <Badge variant="outline">{t('nonBlockingBadge')}</Badge>
      </AlertTitle>
      <AlertDescription className="mt-1.5 space-y-1 text-xs text-foreground">
        <p className="tabular-nums">
          {t('headcountSummary', {
            approved: String(summary.approvedHeadcount),
            active: String(summary.activeHeadcount),
            open: String(summary.openJobOpeningCount),
            remainingAfter: String(remainingAfter),
          })}
        </p>
        <p className="text-muted-foreground">{t('nonBlockingHint')}</p>
      </AlertDescription>
    </Alert>
  );
}
