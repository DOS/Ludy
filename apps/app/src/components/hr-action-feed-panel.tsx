// SPDX-License-Identifier: AGPL-3.0-only
// Stage 14A (S14-1, #6971): Weekly HR Unified Action Feed (/hr/today action center & 1-click links).
// Zero AI cost (deterministic Vy weekly brief), zero PII in feed payloads, >=44 px tap targets.
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { startTransition, useState, type MouseEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrActionFeedBriefBullet,
  HrActionFeedBucket,
  HrActionFeedItem,
  HrActionFeedResult,
  HrActionFeedSeverity,
  HrEmployeeMissingFilter,
  HrEmployeeOnboardingFilter,
  LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { cn } from '@ludy/ui/lib/utils';
import { HrActionFeedSkeleton } from './hr/hr-skeletons.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { todayPath } from '../lib/today.ts';
import { Empty, ErrorText } from './ui.tsx';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export type HrActionFeedFilterBucket = 'all' | 'urgent' | 'days_8_15' | 'days_16_30' | 'attention';

const FILTER_PILLS: readonly HrActionFeedFilterBucket[] = [
  'all',
  'urgent',
  'days_8_15',
  'days_16_30',
  'attention',
];

const SEVERITY_BADGE: Record<HrActionFeedSeverity, 'destructive' | 'warning' | 'outline'> = {
  critical: 'destructive',
  warn: 'warning',
  info: 'outline',
};

export function matchesActionFeedBucket(
  bucket: HrActionFeedBucket,
  filter: HrActionFeedFilterBucket,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'urgent') return bucket === 'overdue' || bucket === 'within_7d';
  return bucket === filter;
}

export function actionFeedTargetHref(slug: string, href: string): string {
  return slug ? todayPath(slug, href) : href;
}

function targetKeyForHref(
  href: string,
): 'employees' | 'attendance' | 'payroll' | 'declarations' | 'my' {
  if (href.startsWith('/hr/attendance')) return 'attendance';
  if (href.startsWith('/hr/payroll')) return 'payroll';
  if (href.startsWith('/hr/declarations')) return 'declarations';
  if (href.startsWith('/hr/my')) return 'my';
  return 'employees';
}

function formatDaysHint(
  daysRemaining: number | null,
  t: ReturnType<typeof useTranslations<'hrEmployees.actionFeed'>>,
): string | null {
  if (daysRemaining === null) return null;
  if (daysRemaining < 0) return t('overdueDaysLabel', { days: Math.abs(daysRemaining) });
  if (daysRemaining === 0) return t('dueTodayLabel');
  return t('daysRemainingLabel', { days: daysRemaining });
}

export function HrActionFeedPanel({
  entities,
  initialData,
  orgSlug,
  initialBucket = 'all',
  onFocusSelect,
  onDirectoryFilterSelect,
}: {
  entities?: readonly LegalEntity[];
  initialData?: HrActionFeedResult;
  orgSlug?: string | undefined;
  initialBucket?: HrActionFeedFilterBucket;
  onFocusSelect?: (focus: 'probation' | 'expiring') => void;
  onDirectoryFilterSelect?: (filter: {
    missing?: HrEmployeeMissingFilter;
    onboarding?: HrEmployeeOnboardingFilter;
  }) => void;
}) {
  const t = useTranslations('hrEmployees.actionFeed');
  const f = useFormat();
  const router = useRouter({ warn: false }) as { history?: { push: (path: string) => void } } | undefined;
  const pathOrgSlug =
    typeof globalThis.location?.pathname === 'string'
      ? (globalThis.location.pathname.match(/^(?:\/o)?\/([^/]+)/)?.[1] ?? '')
      : '';
  const activeSlug = orgSlug || getCurrentOrg() || pathOrgSlug;

  const [legalEntityId, setLegalEntityId] = useState('');
  const [bucketFilter, setBucketFilter] = useState<HrActionFeedFilterBucket>(initialBucket);

  const feedQuery = useQuery({
    ...orpc.hr.today.actionFeed.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        windowDays: 30,
      },
    }),
    enabled: initialData === undefined,
    ...ONCE,
  });

  const data = initialData ?? feedQuery.data;

  const pillCount = (pill: HrActionFeedFilterBucket): number => {
    if (!data) return 0;
    if (pill === 'all') return data.bucketCounts.total;
    if (pill === 'urgent') return data.bucketCounts.overdue + data.bucketCounts.within_7d;
    return data.bucketCounts[pill];
  };

  const filteredItems: readonly HrActionFeedItem[] = data
    ? data.items.filter((item) => matchesActionFeedBucket(item.bucket, bucketFilter))
    : [];

  const renderBriefBullet = (bullet: HrActionFeedBriefBullet): string => {
    const count = Number(bullet.params.count ?? 0);
    const date = typeof bullet.params.date === 'string' ? f.date(bullet.params.date) : '';
    const period = typeof bullet.params.period === 'string' ? bullet.params.period : '';
    switch (bullet.key) {
      case 'probationOverdue':
        return t('brief.probationOverdue', { count, date });
      case 'probationUpcoming':
        return t('brief.probationUpcoming', { count, date });
      case 'contractRenewalOverdue':
        return t('brief.contractRenewalOverdue', { count, date });
      case 'contractRenewalUpcoming':
        return t('brief.contractRenewalUpcoming', { count, date });
      case 'certificatesOverdue':
        return t('brief.certificatesOverdue', { count, date });
      case 'certificatesUpcoming':
        return t('brief.certificatesUpcoming', { count, date });
      case 'workPermitsOverdue':
        return t('brief.workPermitsOverdue', { count, date });
      case 'workPermitsUpcoming':
        return t('brief.workPermitsUpcoming', { count, date });
      case 'leaveCarryoverOverdue':
        return t('brief.leaveCarryoverOverdue', { count, date });
      case 'leaveCarryoverUpcoming':
        return t('brief.leaveCarryoverUpcoming', { count, date });
      case 'pendingApprovals':
        return t('brief.pendingApprovals', { count });
      case 'pendingApprovalsL1':
        return t('brief.pendingApprovalsL1', { count });
      case 'draftPayrollRuns':
        return t('brief.draftPayrollRuns', { count });
      case 'openAppraisalCycles':
        return t('brief.openAppraisalCycles', { count, date });
      case 'missingOnboardingDocs':
        return t('brief.missingOnboardingDocs', { count });
      case 'unreturnedOffboardingAssets':
        return t('brief.unreturnedOffboardingAssets', { count, date });
      case 'pendingPitForms':
        return t('brief.pendingPitForms', { count, date });
      case 'pli01Window':
        return t('brief.pli01Window', { period, date });
      case 'shiftUnderstaffed':
        return t('brief.shiftUnderstaffed', { count, date });
      case 'overtimeCapRisk':
        return t('brief.overtimeCapRisk', { count });
      case 'kioskOfflinePending':
        return t('brief.kioskOfflinePending', { count });
      case 'kioskAnomalyReview':
        return t('brief.kioskAnomalyReview', { count });
      case 'chuyenCanNearMiss':
        return t('brief.chuyenCanNearMiss', { count });
      case 'branchCostSpike':
        return t('brief.branchCostSpike', { count });
      case 'staffExpensePending':
        return t('brief.staffExpensePending', { count });
      case 'pettyCashCapWarning':
        return t('brief.pettyCashCapWarning', { count });
      case 'commissionPendingApproval':
        return t('brief.commissionPendingApproval', { count });
      case 'commissionClawbackReview':
        return t('brief.commissionClawbackReview', { count });
      case 'payrollBudgetOverrun':
        return t('brief.payrollBudgetOverrun', { count });
      case 'hiringBudgetAlert':
        return t('brief.hiringBudgetAlert', { count });
      case 'globalPayrollDraftOpen':
        return t('brief.globalPayrollDraftOpen', { count });
      case 'globalPayrollMissingPayoutDetails':
        return t('brief.globalPayrollMissingPayoutDetails', { count });
      case 'hrOnboardingMissingPayrollFields':
        return t('brief.hrOnboardingMissingPayrollFields', { count });
      case 'hrSelfOnboardingPendingReview':
        return t('brief.hrSelfOnboardingPendingReview', { count });
    }
  };

  const handleLinkClick =
    (item: HrActionFeedItem, path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      if (onFocusSelect) {
        if (item.href === '/hr/employees?focus=probation') onFocusSelect('probation');
        else if (item.href === '/hr/employees?focus=expiring') onFocusSelect('expiring');
      }
      if (onDirectoryFilterSelect) {
        if (item.href === '/hr/employees?missing=payroll_blocking' || item.category === 'onboarding_missing_payroll_fields') {
          onDirectoryFilterSelect({ missing: 'payroll_blocking' });
        } else if (item.href === '/hr/employees?onboarding=submitted' || item.category === 'self_onboarding_pending_review') {
          onDirectoryFilterSelect({ onboarding: 'submitted' });
        }
      }
      if (!router?.history) return;
      event.preventDefault();
      router.history.push(path);
    };

  return (
    <Card className="mb-4 block space-y-4 p-4" data-testid="hr-action-feed-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
            <Badge variant="secondary" data-testid="hr-action-feed-zero-cost">
              {t('zeroCostBadge')}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('subtitle', { days: String(data?.windowDays ?? 30) })}
          </p>
        </div>

        {initialData === undefined && entities && entities.length > 1 && (
          <div className="flex items-center gap-2">
            <Label htmlFor="hr-action-feed-entity" className="text-xs text-muted-foreground">
              {t('entityFilterLabel')}
            </Label>
            <NativeSelect
              id="hr-action-feed-entity"
              value={legalEntityId}
              onChange={(e) => {
                const nextEntity = e.target.value;
                startTransition(() => setLegalEntityId(nextEntity));
              }}
              className="max-md:min-h-11 [&_select]:max-md:min-h-11"
              data-testid="hr-action-feed-entity-select"
            >
              <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
              {entities.map((le) => (
                <NativeSelectOption key={le.id} value={le.id}>
                  {le.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {initialData === undefined && feedQuery.isPending ? (
        <HrActionFeedSkeleton />
      ) : initialData === undefined && feedQuery.error ? (
        <ErrorText>{errorMessage(feedQuery.error)}</ErrorText>
      ) : data ? (
        <>
          <div
            className="rounded-md bg-muted/30 p-3"
            data-testid="hr-action-feed-brief"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{t('briefHeading')}</p>
              <span className="text-xs text-muted-foreground tabular-nums">
                {f.date(data.todayVn)}
              </span>
            </div>
            {data.weeklyBrief.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="hr-action-feed-brief-empty">
                {t('briefEmpty')}
              </p>
            ) : (
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground">
                {data.weeklyBrief.map((bullet) => (
                  <li key={`${bullet.key}-${bullet.bucket}`} data-testid="hr-action-feed-brief-bullet">
                    {renderBriefBullet(bullet)}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <SegmentedControl
            value={bucketFilter}
            onValueChange={(next) =>
              startTransition(() => setBucketFilter(next as HrActionFeedFilterBucket))
            }
            aria-label={t('bucketFilterAria')}
            className="flex h-auto max-w-full flex-wrap"
            data-testid="hr-action-feed-filters"
          >
            {FILTER_PILLS.map((pill) => (
              <SegmentedControlItem
                key={pill}
                value={pill}
                className="h-auto min-h-7 max-md:min-h-11 whitespace-normal py-1 text-left sm:text-center"
                data-testid={`hr-action-feed-filter-${pill}`}
              >
                {t(`buckets.${pill}`, { count: String(pillCount(pill)) })}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>

          {filteredItems.length === 0 ? (
            <Empty title={t('emptyFilteredTitle')} hint={t('emptyFilteredHint')} />
          ) : (
            <ul className="divide-y divide-border rounded-md bg-muted/30" data-testid="hr-action-feed-list">
              {filteredItems.map((item) => {
                const targetHref = actionFeedTargetHref(activeSlug, item.href);
                const daysHint = formatDaysHint(item.daysRemaining, t);
                const targetLabel = t(`targets.${targetKeyForHref(item.href)}`);
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                    data-testid="hr-action-feed-row"
                    data-item-id={item.id}
                    data-bucket={item.bucket}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {t(`items.${item.id}`)}
                        </span>
                        <Badge
                          variant={SEVERITY_BADGE[item.severity]}
                          data-testid="hr-action-feed-urgency"
                        >
                          {t(`badges.${item.bucket}`)}
                        </Badge>
                        <Badge variant="secondary" className="tabular-nums" data-testid="hr-action-feed-count">
                          {t('itemCount', { count: item.count })}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span>{targetLabel}</span>
                        {item.dueDate !== null && (
                          <span className="tabular-nums" data-testid="hr-action-feed-due">
                            {t('dueDateLabel', { date: f.date(item.dueDate) })}
                          </span>
                        )}
                        {daysHint !== null && (
                          <span className="tabular-nums" data-testid="hr-action-feed-days">
                            {daysHint}
                          </span>
                        )}
                      </div>
                    </div>
                    <a
                      href={targetHref}
                      onClick={handleLinkClick(item, targetHref)}
                      className={cn(
                        buttonVariants({ variant: 'outline', size: 'sm' }),
                        'min-h-11 shrink-0',
                      )}
                      data-testid="hr-action-feed-link"
                    >
                      {t('openAction')}
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}
    </Card>
  );
}
