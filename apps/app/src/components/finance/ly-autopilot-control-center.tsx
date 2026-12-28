// SPDX-License-Identifier: AGPL-3.0-only
// Ly Autopilot Control Center UI (Wave 31-4, Refs #13377):
// - Auto-Close Autopilot pack preview, 1-click R1 draft preparation (zero auto-post), locked-month
//   warning, progressive disclosure via @ludy/ui DisclosureCard, and optional metered AI brief
//   with 100% deterministic fallback when AI is off, busy, or over budget.
// - Self-learning expense categorization & costObject rules: pending candidate approval queue
//   (1-click Approve / Reject) and active/disabled rules management (toggle, priority, delete).
// - Automation metrics strip: bounded, zero-layout-shift KPI cards.
// Strictly honors DESIGN.md 1.1: zero "Hỏi Ly" buttons, zero chat drawers, zero coworker chat
// switchers. Vy remains the sole conversational interface across all Ludy apps.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EXPENSE_CAT_RULE_PRIORITY_MAX,
  EXPENSE_CAT_RULE_PRIORITY_MIN,
  vietnamMonth,
  type CloseAutopilotBriefOut,
  type CloseAutopilotStep,
  type CloseAutopilotStepKey,
  type ExpenseCatRuleOut,
  type FinanceCloseAutopilotPrepareResult,
  type FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CardSkeleton, Empty, LoadError, MoneyText, RowsSkeleton } from '../ui.tsx';
import { normalizeOrgCurrency, useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability, type AiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  AUTOPILOT_INNER_TABS,
  buildAutopilotMetrics,
  canManageAutopilotRole,
  canPrepareAutopilot,
  filterRulesByQuery,
  formatAutopilotRegimeLabel,
  isPeriodLockedOrClosed,
  partitionExpenseCatRules,
  resolveAutopilotBriefTone,
  ruleMatcherDisplay,
  sortAutopilotSteps,
  stepBadgeVariant,
  validateRulePriorityInput,
  type AutopilotInnerTab,
} from '../../lib/ly-autopilot.ts';
import { formatMoney } from '../../lib/format.ts';
import { closeMonths, defaultCloseMonth } from '../../lib/month-close.ts';
import { toast } from '../../lib/toast.ts';

const STEP_LINK_CLASS =
  'inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function formatMonthOption(month: string): string {
  const [year, m] = month.split('-');
  return year && m ? `${m}/${year}` : month;
}

export function AutopilotStepLink({
  slug,
  stepKey,
  month,
  children,
}: {
  slug: string;
  stepKey: CloseAutopilotStepKey;
  month: string;
  children: ReactNode;
}) {
  const params = { slug };
  switch (stepKey) {
    case 'bank_reconciliation':
      return (
        <Link to="/$slug/bank" params={params} search={{ month }} className={STEP_LINK_CLASS}>
          {children}
        </Link>
      );
    case 'uncategorized_expenses':
    case 'accrual_proposals':
      return (
        <Link
          to="/$slug/inbox"
          params={params}
          search={{ status: 'pending' }}
          className={STEP_LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'missing_invoices':
      return (
        <Link
          to="/$slug/portal-invoices"
          params={params}
          search={{ period: month }}
          className={STEP_LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'pending_overhead_allocation':
      return (
        <Link to="/$slug/accounting/costing" params={params} className={STEP_LINK_CLASS}>
          {children}
        </Link>
      );
    case 'depreciation_allocation':
      return (
        <Link to="/$slug/fixed-assets" params={params} className={STEP_LINK_CLASS}>
          {children}
        </Link>
      );
    case 'recurring_expenses':
      return (
        <Link to="/$slug/budgets" params={params} className={STEP_LINK_CLASS}>
          {children}
        </Link>
      );
    case 'vat_offset':
      return (
        <Link
          to="/$slug/vat"
          params={params}
          search={{ period: month }}
          className={STEP_LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'cit_proposal':
      return (
        <Link
          to="/$slug/accounting"
          params={params}
          search={{ tab: 'books' }}
          className={STEP_LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'lock_blockers':
      return (
        <Link to="/$slug/ledger" params={params} className={STEP_LINK_CLASS}>
          {children}
        </Link>
      );
  }
}

function AiBriefPanel({
  brief,
  preview,
  aiAvailability,
  isPending,
  isError,
}: {
  brief: CloseAutopilotBriefOut | undefined;
  preview: FinanceCloseAutopilotPreviewResult;
  aiAvailability: AiAvailability;
  isPending: boolean;
  isError: boolean;
}) {
  const t = useTranslations('lyAutopilot');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const effectiveState: CloseAutopilotBriefOut['ai'] =
    brief?.ai ??
    (isError
      ? 'failed'
      : preview.periodLocked || preview.yearClosed
        ? aiAvailability.status === 'off'
          ? 'off'
          : aiAvailability.status === 'budgetStop'
            ? 'budget'
            : 'quiet'
        : aiAvailability.status === 'budgetStop'
          ? 'budget'
          : aiAvailability.status === 'off'
            ? 'off'
            : preview.readyToLock
              ? 'quiet'
              : 'off');

  const isAiUsed = effectiveState === 'used' && brief !== undefined && !brief.fallback;
  const tone = resolveAutopilotBriefTone(effectiveState);

  const summaryText = brief?.summary
    ? brief.summary
    : preview.yearClosed
      ? t('brief.fallbackYearClosed', {
          month: formatMonthOption(preview.month),
          regime: formatAutopilotRegimeLabel(preview.regime),
        })
      : preview.periodLocked
        ? t('brief.fallbackLocked', {
            month: formatMonthOption(preview.month),
            regime: formatAutopilotRegimeLabel(preview.regime),
          })
        : preview.readyToLock
          ? t('brief.fallbackReady', {
              month: formatMonthOption(preview.month),
              regime: formatAutopilotRegimeLabel(preview.regime),
            })
          : t('brief.fallbackSummary', {
              month: formatMonthOption(preview.month),
              regime: formatAutopilotRegimeLabel(preview.regime),
              open: String(preview.summary.totalOpenItems),
              amount: formatMoney(preview.summary.totalEstimatedAmount, locale, preview.currency),
              eligible: String(preview.summary.draftEligibleCount),
              pending: String(preview.summary.pendingApprovalCount),
            });

  return (
    <Card
      className="min-h-[116px] space-y-2.5 p-4"
      data-testid="ly-autopilot-brief-panel"
      data-ai-state={effectiveState}
    >
      <CoworkerAttribution
        coworker="finance"
        title={t('brief.title')}
        titleAs="h3"
        badgeLabel={t(`brief.state.${effectiveState}`)}
        badgeVariant={tone === 'proposal' ? 'proposal' : tone === 'outline' ? 'outline' : 'secondary'}
        badgeTestId="ly-autopilot-brief-state-badge"
        tag={isAiUsed ? 'ai' : 'rule'}
        showRole={false}
      />
      {isPending ? (
        <div className="space-y-2" aria-busy="true" data-testid="ly-autopilot-brief-loading">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : (
        <>
          <p className="text-sm leading-relaxed text-foreground" data-testid="ly-autopilot-brief-summary">
            {summaryText}
          </p>
          {brief?.topSteps && brief.topSteps.length > 0 && (
            <ul className="space-y-1.5 border-t border-border pt-2.5">
              {brief.topSteps.map((step) => (
                <li
                  key={step.stepKey}
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
                >
                  <span className="font-medium text-foreground">{t(`steps.${step.stepKey}.title`)}</span>
                  <span>{step.reason}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-subtle-foreground">
            {isAiUsed ? t('brief.advisoryNotice') : t('brief.deterministicNotice')}
          </p>
        </>
      )}
    </Card>
  );
}

function CloseStepDisclosureRow({
  step,
  slug,
  month,
  currency,
}: {
  step: CloseAutopilotStep;
  slug: string;
  month: string;
  currency: string;
}) {
  const t = useTranslations('lyAutopilot');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const badgeVariant = stepBadgeVariant(step.status);
  return (
    <li
      data-testid={`ly-autopilot-step-${step.key}`}
      data-step-status={step.status}
    >
      <DisclosureCard
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span>{t(`steps.${step.key}.title`)}</span>
            <Badge variant={badgeVariant}>{t(`stepStatus.${step.status}`)}</Badge>
            {step.eligibleForDraft && (
              <Badge variant="proposal">{t('badges.draftUnposted')}</Badge>
            )}
          </span>
        }
        summary={
          <span className="tabular-nums">
            {t('steps.countLabel', { count: String(step.count) })}
          </span>
        }
        badge={
          <MoneyText className="text-xs font-medium tabular-nums text-foreground">
            {formatMoney(step.totalAmount, locale, currency)}
          </MoneyText>
        }
      >
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">{step.details}</p>
          <div className="flex flex-wrap items-center gap-2">
            {step.accountCodes.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-subtle-foreground">{t('steps.accountsLabel')}</span>
                {step.accountCodes.map((code) => (
                  <Badge key={code} variant="outline" className="font-mono text-xs">
                    {code}
                  </Badge>
                ))}
              </div>
            )}
            {step.alreadyPreparedCount > 0 && (
              <Badge variant="secondary">
                {t('steps.preparedCount', { count: String(step.alreadyPreparedCount) })}
              </Badge>
            )}
            {step.blockerCode && (
              <Badge variant="destructive">
                {t('steps.blockerLabel', { code: step.blockerCode })}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {step.pendingProposalIds.slice(0, 3).map((proposalId) => (
                <Link
                  key={proposalId}
                  to="/$slug/inbox/$id"
                  params={{ slug, id: proposalId }}
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                >
                  {t('steps.openProposal')}
                </Link>
              ))}
            </div>
            {step.status !== 'not_applicable' && (
              <AutopilotStepLink slug={slug} stepKey={step.key} month={month}>
                {t(`steps.${step.key}.link`)}
              </AutopilotStepLink>
            )}
          </div>
        </div>
      </DisclosureCard>
    </li>
  );
}

function CandidateRuleCard({
  rule,
  canManage,
  busyRuleId,
  onApprove,
  onReject,
}: {
  rule: ExpenseCatRuleOut;
  canManage: boolean;
  busyRuleId: string | null;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
}) {
  const t = useTranslations('lyAutopilot');
  const isBusy = busyRuleId === rule.id;
  const matcher = ruleMatcherDisplay(rule);

  return (
    <ProposalSurface
      as="li"
      proposed
      className="space-y-3"
      data-testid={`ly-autopilot-candidate-rule-${rule.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
              {matcher}
            </span>
            <Badge variant="outline" className="font-mono text-xs">
              {formatAutopilotRegimeLabel(rule.regime)}
            </Badge>
            <Badge variant="proposal">{t('rules.status.pending_approval')}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(`rules.source.${rule.sourceKind}`)}
            {' · '}
            {t('rules.evidenceCount', { count: String(rule.evidenceCount) })}
          </p>
        </div>
        <Badge variant="secondary" className="font-mono text-xs tabular-nums">
          {t('rules.priorityChip', { priority: String(rule.priority) })}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant="secondary" className="font-mono">
          {t('rules.accountLabel', { code: rule.expenseAccountCode })}
        </Badge>
        {rule.vatRateCode && (
          <Badge variant="outline" className="font-mono">
            {t('rules.vatLabel', { rate: rule.vatRateCode })}
          </Badge>
        )}
        {rule.costObject && (
          <Badge variant="outline" className="font-mono">
            {t('rules.costObjectLabel', { code: rule.costObject.code })}
          </Badge>
        )}
      </div>

      {canManage ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            className="min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={isBusy}
            onClick={() => onApprove(rule.id)}
            data-testid={`ly-autopilot-approve-rule-${rule.id}`}
          >
            {t('rules.actions.approve')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={isBusy}
            onClick={() => onReject(rule.id)}
            data-testid={`ly-autopilot-reject-rule-${rule.id}`}
          >
            {t('rules.actions.reject')}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-subtle-foreground">{t('rules.readOnlyHint')}</p>
      )}
    </ProposalSurface>
  );
}

function RulePriorityEditor({
  rule,
  disabled,
  onSave,
}: {
  rule: ExpenseCatRuleOut;
  disabled: boolean;
  onSave: (id: string, priority: number) => void;
}) {
  const t = useTranslations('lyAutopilot');
  const inputId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState(String(rule.priority));
  const [error, setError] = useState<string | null>(null);
  const [seenPriority, setSeenPriority] = useState(rule.priority);
  if (seenPriority !== rule.priority) {
    setSeenPriority(rule.priority);
    setDraft(String(rule.priority));
    setError(null);
  }

  const handleSubmit = () => {
    const check = validateRulePriorityInput(draft);
    if (!check.ok) {
      setError(
        check.error === 'range'
          ? t('rules.priorityRangeError', {
              min: String(EXPENSE_CAT_RULE_PRIORITY_MIN),
              max: String(EXPENSE_CAT_RULE_PRIORITY_MAX),
            })
          : t('rules.priorityInvalidError'),
      );
      return;
    }
    setError(null);
    if (check.value !== rule.priority) onSave(rule.id, check.value);
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <label htmlFor={inputId} className="sr-only">
          {t('rules.priorityInputAria', { matcher: ruleMatcherDisplay(rule) })}
        </label>
        <Input
          id={inputId}
          type="text"
          inputMode="numeric"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !disabled && draft.trim() !== String(rule.priority)) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          disabled={disabled}
          className="min-h-11 w-20 font-mono text-xs tabular-nums focus-visible:ring-2 focus-visible:ring-ring"
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? errorId : undefined}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
          disabled={disabled || draft.trim() === String(rule.priority)}
          onClick={handleSubmit}
        >
          {t('rules.actions.savePriority')}
        </Button>
      </div>
      {error && (
        <p id={errorId} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ManagedRulesList({
  rules,
  canManage,
  busyRuleId,
  onToggle,
  onUpdatePriority,
  onDelete,
}: {
  rules: readonly ExpenseCatRuleOut[];
  canManage: boolean;
  busyRuleId: string | null;
  onToggle: (id: string, enabled: boolean) => void;
  onUpdatePriority: (id: string, priority: number) => void;
  onDelete: (id: string) => void;
}) {
  const t = useTranslations('lyAutopilot');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  if (rules.length === 0) {
    return (
      <Card className="p-6">
        <Empty title={t('rules.managedEmpty')} hint={t('rules.managedEmptyHint')} />
      </Card>
    );
  }

  return (
    <>
      {/* Desktop table layout */}
      <div className="hidden md:block">
        <div className="accounting-table-region">
          <Table
            container={{
              tabIndex: 0,
              role: 'region',
              'aria-label': t('rules.tableAria'),
              className:
                'overflow-auto rounded-xl border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            }}
            data-testid="ly-autopilot-active-rules-table"
          >
            <TableHeader className="bg-muted [&_th]:bg-muted">
              <TableRow>
                <TableHead scope="col">{t('rules.columns.pattern')}</TableHead>
                <TableHead scope="col">{t('rules.columns.regime')}</TableHead>
                <TableHead scope="col">{t('rules.columns.mapping')}</TableHead>
                <TableHead scope="col">{t('rules.columns.priority')}</TableHead>
                <TableHead scope="col">{t('rules.columns.enabled')}</TableHead>
                {canManage && (
                  <TableHead scope="col" className="text-right">
                    {t('rules.columns.actions')}
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rules.map((rule) => {
                const matcher = ruleMatcherDisplay(rule);
                const isActive = rule.status === 'active';
                const isBusy = busyRuleId === rule.id;
                const confirming = confirmDeleteId === rule.id;
                return (
                  <TableRow key={rule.id} data-testid={`ly-autopilot-rule-row-${rule.id}`}>
                    <TableCell className="max-w-[260px]">
                      <div className="space-y-0.5">
                        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                          {matcher}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {t(`rules.source.${rule.sourceKind}`)}
                          {' · '}
                          {t('rules.evidenceCount', { count: String(rule.evidenceCount) })}
                        </p>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="font-mono text-xs">
                        {formatAutopilotRegimeLabel(rule.regime)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge variant="secondary" className="font-mono">
                          {rule.expenseAccountCode}
                        </Badge>
                        {rule.vatRateCode && (
                          <Badge variant="outline" className="font-mono">
                            {t('rules.vatLabel', { rate: rule.vatRateCode })}
                          </Badge>
                        )}
                        {rule.costObject && (
                          <Badge variant="outline" className="font-mono">
                            {rule.costObject.code}
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {canManage ? (
                        <RulePriorityEditor
                          rule={rule}
                          disabled={isBusy}
                          onSave={onUpdatePriority}
                        />
                      ) : (
                        <span className="font-mono text-xs tabular-nums text-foreground">
                          {rule.priority}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <label className="inline-flex min-h-11 items-center gap-2 text-xs text-muted-foreground">
                        <Switch
                          checked={isActive}
                          disabled={!canManage || isBusy}
                          onCheckedChange={(checked) => onToggle(rule.id, Boolean(checked))}
                          aria-label={t('rules.toggleAria', { matcher })}
                          className="min-h-11 min-w-11"
                          data-testid={`ly-autopilot-toggle-rule-${rule.id}`}
                        />
                        <span>{t(`rules.status.${rule.status}`)}</span>
                      </label>
                    </TableCell>
                    {canManage && (
                      <TableCell className="text-right">
                        {confirming ? (
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDelete(rule.id);
                              }}
                              data-testid={`ly-autopilot-confirm-delete-rule-${rule.id}`}
                            >
                              {t('rules.actions.confirmDelete')}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t('rules.actions.cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 px-3 text-destructive hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(rule.id)}
                            aria-label={t('rules.deleteAria', { matcher })}
                            data-testid={`ly-autopilot-delete-rule-${rule.id}`}
                          >
                            {t('rules.actions.delete')}
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Mobile card list layout (zero horizontal overflow at 375px) */}
      <ul className="space-y-3 md:hidden" data-testid="ly-autopilot-active-rules-mobile">
        {rules.map((rule) => {
          const matcher = ruleMatcherDisplay(rule);
          const isActive = rule.status === 'active';
          const isBusy = busyRuleId === rule.id;
          const confirming = confirmDeleteId === rule.id;
          return (
            <li key={rule.id}>
              <Card className="space-y-3 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                    {matcher}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge variant="outline" className="font-mono">
                      {formatAutopilotRegimeLabel(rule.regime)}
                    </Badge>
                    <Badge variant="secondary" className="font-mono">
                      {rule.expenseAccountCode}
                    </Badge>
                    {rule.vatRateCode && (
                      <Badge variant="outline" className="font-mono">
                        {t('rules.vatLabel', { rate: rule.vatRateCode })}
                      </Badge>
                    )}
                    {rule.costObject && (
                      <Badge variant="outline" className="font-mono">
                        {rule.costObject.code}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="inline-flex min-h-11 shrink-0 items-center">
                  <Switch
                    checked={isActive}
                    disabled={!canManage || isBusy}
                    onCheckedChange={(checked) => onToggle(rule.id, Boolean(checked))}
                    aria-label={t('rules.toggleAria', { matcher })}
                    className="min-h-11 min-w-11"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
                {canManage ? (
                  <RulePriorityEditor rule={rule} disabled={isBusy} onSave={onUpdatePriority} />
                ) : (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {t('rules.priorityChip', { priority: String(rule.priority) })}
                  </span>
                )}
                {canManage &&
                  (confirming ? (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                        disabled={isBusy}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          onDelete(rule.id);
                        }}
                      >
                        {t('rules.actions.confirmDelete')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        {t('rules.actions.cancel')}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 px-3 text-destructive hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={isBusy}
                      onClick={() => setConfirmDeleteId(rule.id)}
                      aria-label={t('rules.deleteAria', { matcher })}
                    >
                      {t('rules.actions.delete')}
                    </Button>
                  ))}
              </div>
              </Card>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function LyAutopilotControlCenter({
  slug,
  today = new Date(),
  initialInnerTab = 'close',
}: {
  slug: string;
  today?: Date;
  initialInnerTab?: AutopilotInnerTab;
}) {
  const t = useTranslations('lyAutopilot');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const orgCurrency = useOrgCurrency();
  const [month, setMonth] = useState(() => defaultCloseMonth(today));
  const [innerTab, setInnerTab] = useState<AutopilotInnerTab>(initialInnerTab);
  const [ruleSearch, setRuleSearch] = useState('');
  const [lastPrepare, setLastPrepare] = useState<FinanceCloseAutopilotPrepareResult | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({
    slug,
    legalEntityId: entity.legalEntityId,
  }));
  const scopeKey = `${slug}\0${entity.legalEntityId ?? ''}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setMonth(defaultCloseMonth(today));
    setLastPrepare(null);
    setRuleSearch('');
  }

  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;
  const canManage = orgMatchesSlug && canManageAutopilotRole(org.data?.role);
  const canPrepare =
    orgMatchesSlug && canPrepareAutopilot(org.data?.role, org.data?.permissions);
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency,
  );
  const aiAvailability = useAiAvailability('finance', { enabled: orgMatchesSlug });

  const scopedInput = {
    month,
    ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
  };
  const rulesInput = entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {};

  const previewQuery = useQuery({
    ...orpc.financeCloseAutopilot.preview.queryOptions({ input: scopedInput }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const briefNeeded =
    entity.ready &&
    orgMatchesSlug &&
    Boolean(previewQuery.data) &&
    aiAvailability.status === 'ready' &&
    !previewQuery.data!.periodLocked &&
    !previewQuery.data!.yearClosed &&
    !(previewQuery.data!.readyToLock && previewQuery.data!.summary.totalOpenItems === 0);

  const briefQuery = useQuery({
    ...orpc.financeCloseAutopilot.brief.queryOptions({ input: { ...scopedInput, lang: locale } }),
    enabled: briefNeeded,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const rulesQuery = useQuery({
    ...orpc.financeExpenseCatRules.list.queryOptions({ input: rulesInput }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const efficiencyQuery = useQuery({
    ...orpc.financeIntake.efficiencySummary.queryOptions({
      input: { ...rulesInput, windowDays: 30 },
    }),
    enabled: entity.ready && orgMatchesSlug,
    staleTime: 60_000,
    retry: false,
  });

  const invalidateAutopilot = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.financeCloseAutopilot.preview.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.financeCloseAutopilot.brief.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.financeMonthClose.get.key() });
  };

  const invalidateRules = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.financeExpenseCatRules.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.financeIntake.efficiencySummary.key() });
  };

  const prepareScopeRef = useRef<string | null>(null);
  const prepareMutation = useMutation(
    orpc.financeCloseAutopilot.prepare.mutationOptions({
      onMutate: () => {
        prepareScopeRef.current = activeScopeRef.current;
      },
      onSuccess: (res) => {
        const startedScope = prepareScopeRef.current;
        if (startedScope === activeScopeRef.current) {
          setLastPrepare(res);
          toast(
            t('prepare.successToast', {
              created: String(res.created.length),
              reused: String(res.reused.length),
            }),
            'success',
          );
        }
        invalidateAutopilot();
      },
      onError: (err) => {
        if (prepareScopeRef.current === activeScopeRef.current) {
          toast(errorMessage(err), 'error');
        }
      },
    }),
  );

  const approveRuleMutation = useMutation(
    orpc.financeExpenseCatRules.approve.mutationOptions({
      onSuccess: () => {
        toast(t('rules.toast.approved'), 'success');
        invalidateRules();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const rejectRuleMutation = useMutation(
    orpc.financeExpenseCatRules.reject.mutationOptions({
      onSuccess: () => {
        toast(t('rules.toast.rejected'), 'success');
        invalidateRules();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const toggleRuleMutation = useMutation(
    orpc.financeExpenseCatRules.setEnabled.mutationOptions({
      onSuccess: (_res, vars) => {
        toast(vars.enabled ? t('rules.toast.enabled') : t('rules.toast.disabled'), 'success');
        invalidateRules();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const priorityMutation = useMutation(
    orpc.financeExpenseCatRules.updatePriority.mutationOptions({
      onSuccess: () => {
        toast(t('rules.toast.priorityUpdated'), 'success');
        invalidateRules();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const deleteRuleMutation = useMutation(
    orpc.financeExpenseCatRules.delete.mutationOptions({
      onSuccess: () => {
        toast(t('rules.toast.deleted'), 'success');
        invalidateRules();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const busyRuleId =
    (approveRuleMutation.isPending ? approveRuleMutation.variables?.id : null) ??
    (rejectRuleMutation.isPending ? rejectRuleMutation.variables?.id : null) ??
    (toggleRuleMutation.isPending ? toggleRuleMutation.variables?.id : null) ??
    (priorityMutation.isPending ? priorityMutation.variables?.id : null) ??
    (deleteRuleMutation.isPending ? deleteRuleMutation.variables?.id : null) ??
    null;

  const preview = orgMatchesSlug ? previewQuery.data : undefined;
  const rules = orgMatchesSlug ? (rulesQuery.data ?? []) : [];
  const partitioned = useMemo(() => partitionExpenseCatRules(rules), [rules]);
  const filteredPending = useMemo(
    () => filterRulesByQuery(partitioned.pending, ruleSearch),
    [partitioned.pending, ruleSearch],
  );
  const filteredManaged = useMemo(
    () => filterRulesByQuery(partitioned.managed, ruleSearch),
    [partitioned.managed, ruleSearch],
  );
  const sortedSteps = useMemo(
    () => (preview ? sortAutopilotSteps(preview.steps) : []),
    [preview],
  );

  const metrics = buildAutopilotMetrics({
    preview,
    rules: orgMatchesSlug ? rulesQuery.data : undefined,
    autoCategorizedCount: orgMatchesSlug ? efficiencyQuery.data?.zeroAiCount : undefined,
    aiAvailability,
  });

  const periodLockedOrClosed = isPeriodLockedOrClosed(preview);
  const canPrepareNow =
    Boolean(preview) &&
    canPrepare &&
    !periodLockedOrClosed &&
    (preview?.summary.draftEligibleCount ?? 0) > 0 &&
    !prepareMutation.isPending;

  const todayMonth = vietnamMonth(today);
  const months = useMemo(() => closeMonths(today), [todayMonth]);

  const aiValueLabel =
    metrics.aiStatus === 'off'
      ? t('metrics.aiOff')
      : metrics.aiStatus === 'budgetStop'
        ? t('metrics.aiBudgetStop')
        : metrics.aiStatus === 'ready' && metrics.aiPercentUsed !== null
          ? `${metrics.aiPercentUsed}%`
          : metrics.aiStatus === 'ready'
            ? t('metrics.aiReady')
            : '--';

  return (
    <section
      className="space-y-6"
      aria-labelledby="ly-autopilot-heading"
      data-testid="ly-autopilot-control-center"
    >
      {/* Header strip: title, concise subtitle, period selector */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="ly-autopilot-heading" className="text-lg font-semibold text-foreground">
              {t('title')}
            </h2>
            {preview && (
              <Badge variant="outline" className="font-mono text-xs" data-testid="ly-autopilot-regime-badge">
                {formatAutopilotRegimeLabel(preview.regime)}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>

        <label className="flex min-h-11 items-center gap-2 text-xs text-subtle-foreground">
          <span className="whitespace-nowrap">{t('monthLabel')}</span>
          <NativeSelect
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setLastPrepare(null);
            }}
            aria-label={t('monthSelectAria')}
            className="min-h-11 w-32 text-xs focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ly-autopilot-month-select"
          >
            {months.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {formatMonthOption(m)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>

      {/* Automation metrics strip (zero layout shift: fixed min-height cards) */}
      <StatStrip columns={4} data-testid="ly-autopilot-metrics-strip">
        <StatCard
          label={t('metrics.draftsPrepared')}
          value={preview ? String(metrics.draftPacksPrepared) : '--'}
          hint={
            preview
              ? t('metrics.draftsPreparedHint', { eligible: String(metrics.draftEligibleSteps) })
              : t('metrics.loadingHint')
          }
          className="min-h-[104px]"
          data-testid="ly-autopilot-metric-drafts"
        />
        <StatCard
          label={t('metrics.activeRules')}
          value={rulesQuery.data !== undefined ? String(metrics.activeRulesCount) : '--'}
          hint={
            rulesQuery.data !== undefined
              ? t('metrics.activeRulesHint', { disabled: String(metrics.disabledRulesCount) })
              : t('metrics.loadingHint')
          }
          active={innerTab === 'rules'}
          className="min-h-[104px]"
          onClick={() => setInnerTab('rules')}
          data-testid="ly-autopilot-metric-active-rules"
        />
        <StatCard
          label={t('metrics.autoCategorized')}
          value={
            metrics.autoCategorizedDraftsCount !== null
              ? String(metrics.autoCategorizedDraftsCount)
              : '--'
          }
          hint={
            metrics.pendingCandidatesCount > 0
              ? t('metrics.pendingCandidatesHint', { count: String(metrics.pendingCandidatesCount) })
              : t('metrics.autoCategorizedHint')
          }
          deltaTone={metrics.pendingCandidatesCount > 0 ? 'neutral' : 'positive'}
          active={innerTab === 'rules'}
          className="min-h-[104px]"
          onClick={() => setInnerTab('rules')}
          data-testid="ly-autopilot-metric-auto-categorized"
        />
        <StatCard
          label={t('metrics.aiBudget')}
          value={
            <span className="block text-xl leading-tight sm:text-2xl [overflow-wrap:break-word]">
              {aiValueLabel}
            </span>
          }
          hint={
            metrics.aiStatus === 'off'
              ? t('metrics.aiOffHint')
              : metrics.aiStatus === 'budgetStop'
                ? t('metrics.aiBudgetStopHint')
                : t('metrics.aiMeteredHint')
          }
          deltaTone={metrics.aiStatus === 'budgetStop' ? 'negative' : 'neutral'}
          className="min-h-[104px]"
          data-testid="ly-autopilot-metric-ai-budget"
        />
      </StatStrip>

      {/* Inner accessible underline tabs */}
      <Tabs
        value={innerTab}
        onValueChange={(v) => setInnerTab(v as AutopilotInnerTab)}
        className="space-y-4"
      >
        <div className="overflow-x-auto pb-1">
          <TabsList variant="line" className="w-max min-w-full justify-start border-b border-border">
            {AUTOPILOT_INNER_TABS.map((tabKey) => (
              <TabsTrigger
                key={tabKey}
                value={tabKey}
                className="min-h-11 flex-none px-4 focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`ly-autopilot-tab-${tabKey}`}
              >
                <span>{t(`tabs.${tabKey}`)}</span>
                {tabKey === 'rules' && partitioned.pending.length > 0 && (
                  <Badge variant="proposal" className="ml-2 tabular-nums">
                    {partitioned.pending.length}
                  </Badge>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        {/* Tab A: Auto-Close Autopilot */}
        <TabsContent
          value="close"
          className="space-y-4"
          data-testid="ly-autopilot-panel-close"
        >
          {previewQuery.isError && (
            <LoadError
              error={previewQuery.error}
              refetch={previewQuery.refetch}
              isFetching={previewQuery.isFetching}
            />
          )}

          {!preview && !previewQuery.isError && (
            <div className="space-y-4" aria-busy="true" data-testid="ly-autopilot-close-skeleton">
              <CardSkeleton className="min-h-[132px]" />
              <RowsSkeleton rows={4} />
            </div>
          )}

          {preview && (
            <>
              {periodLockedOrClosed && (
                <Alert
                  className="border-warning/50 bg-warning/10"
                  data-testid="ly-autopilot-locked-warning"
                >
                  <AlertTitle className="text-foreground">
                    {preview.yearClosed ? t('locked.yearClosedTitle') : t('locked.monthLockedTitle')}
                  </AlertTitle>
                  <AlertDescription className="text-muted-foreground">
                    {preview.lockedThrough
                      ? t('locked.descriptionWithDate', { date: preview.lockedThrough })
                      : t('locked.description')}
                  </AlertDescription>
                </Alert>
              )}

              {/* Primary pack card with single clean CTA */}
              <ProposalSurface
                proposed={!periodLockedOrClosed && preview.summary.draftEligibleCount > 0}
                className="space-y-4"
                data-testid="ly-autopilot-pack-card"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-foreground">
                        {t('pack.title', { month: formatMonthOption(preview.month) })}
                      </h3>
                      <Badge variant="proposal" data-testid="ly-autopilot-unposted-badge">
                        {t('badges.draftUnposted')}
                      </Badge>
                      {preview.readyToLock && !periodLockedOrClosed && (
                        <Badge variant="success">{t('pack.readyToLock')}</Badge>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t('pack.summary', {
                        open: String(preview.summary.totalOpenItems),
                        eligible: String(preview.summary.draftEligibleCount),
                      })}
                    </p>
                    <p className="text-xs text-subtle-foreground">{t('pack.approvalGuardNotice')}</p>
                  </div>

                  <div className="flex flex-col items-start gap-2 sm:items-end">
                    <div className="text-left sm:text-right">
                      <p className="text-xs text-muted-foreground">{t('pack.estimatedTotal')}</p>
                      <MoneyText
                        className="text-xl font-semibold tabular-nums text-foreground"
                        data-testid="ly-autopilot-estimated-total"
                      >
                        {formatMoney(preview.summary.totalEstimatedAmount, locale, preview.currency || bookCurrency)}
                      </MoneyText>
                    </div>
                    <Button
                      type="button"
                      className="min-h-11 w-full px-5 focus-visible:ring-2 focus-visible:ring-ring sm:w-auto"
                      disabled={!canPrepareNow}
                      onClick={() => prepareMutation.mutate({ month: preview.month, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) })}
                      data-testid="ly-autopilot-prepare-button"
                    >
                      {prepareMutation.isPending ? t('pack.preparingCta') : t('pack.prepareCta')}
                    </Button>
                    {!canPrepare && (
                      <p className="text-xs text-subtle-foreground">{t('pack.managerOnlyHint')}</p>
                    )}
                  </div>
                </div>

                {lastPrepare &&
                  lastPrepare.month === preview.month &&
                  lastPrepare.legalEntityId === preview.legalEntityId && (
                  <Alert data-testid="ly-autopilot-prepare-result">
                    <AlertTitle>{t('prepare.resultTitle')}</AlertTitle>
                    <AlertDescription className="space-y-2">
                      <p>
                        {t('prepare.resultBody', {
                          created: String(lastPrepare.created.length),
                          reused: String(lastPrepare.reused.length),
                          skipped: String(lastPrepare.skipped.length),
                          failed: String(lastPrepare.failed.length),
                        })}
                      </p>
                      <Link
                        to="/$slug/inbox"
                        params={{ slug }}
                        search={{ status: 'pending' }}
                        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                      >
                        {t('prepare.openInbox')}
                      </Link>
                    </AlertDescription>
                  </Alert>
                )}
              </ProposalSurface>

              {/* Optional metered AI brief (with deterministic fallback) */}
              <AiBriefPanel
                brief={briefNeeded ? briefQuery.data : undefined}
                preview={preview}
                aiAvailability={aiAvailability}
                isPending={briefNeeded && briefQuery.isPending}
                isError={briefNeeded && briefQuery.isError}
              />

              {/* Close steps list with progressive disclosure */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('steps.heading')}</h3>
                  <p className="text-xs text-subtle-foreground">{t('steps.disclosureHint')}</p>
                </div>
                {sortedSteps.length === 0 ? (
                  <Card className="p-6">
                    <Empty title={t('steps.emptyTitle')} hint={t('steps.emptyHint')} />
                  </Card>
                ) : (
                  <ul className="space-y-2.5" data-testid="ly-autopilot-steps-list">
                    {sortedSteps.map((step) => (
                      <CloseStepDisclosureRow
                        key={step.key}
                        step={step}
                        slug={slug}
                        month={preview.month}
                        currency={preview.currency || bookCurrency}
                      />
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </TabsContent>

        {/* Tab B: Self-Learning Categorization Rules */}
        <TabsContent
          value="rules"
          className="space-y-6"
          data-testid="ly-autopilot-panel-rules"
        >
          {rulesQuery.isError && (
            <LoadError
              error={rulesQuery.error}
              refetch={rulesQuery.refetch}
              isFetching={rulesQuery.isFetching}
            />
          )}

          {/* Filter input */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">{t('rules.subtitle')}</p>
            <div className="w-full sm:w-64">
              <label htmlFor="ly-autopilot-rule-search" className="sr-only">
                {t('rules.searchLabel')}
              </label>
              <Input
                id="ly-autopilot-rule-search"
                type="search"
                value={ruleSearch}
                onChange={(e) => setRuleSearch(e.target.value)}
                placeholder={t('rules.searchPlaceholder')}
                className="min-h-11 text-sm focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="ly-autopilot-rule-search"
              />
            </div>
          </div>

          {rulesQuery.isPending && !rulesQuery.data ? (
            <RowsSkeleton rows={4} />
          ) : (
            <>
              {/* Pending candidate rules awaiting human approval */}
              <div className="space-y-3" data-testid="ly-autopilot-pending-rules-section">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('rules.pendingHeading')}
                  </h3>
                  <Badge variant="proposal" className="tabular-nums">
                    {filteredPending.length}
                  </Badge>
                </div>

                {filteredPending.length === 0 ? (
                  <Card className="p-6">
                    <Empty title={t('rules.pendingEmpty')} hint={t('rules.pendingEmptyHint')} />
                  </Card>
                ) : (
                  <ul className="space-y-3">
                    {filteredPending.map((rule) => (
                      <CandidateRuleCard
                        key={rule.id}
                        rule={rule}
                        canManage={canManage}
                        busyRuleId={busyRuleId}
                        onApprove={(id) => approveRuleMutation.mutate({ id })}
                        onReject={(id) => rejectRuleMutation.mutate({ id })}
                      />
                    ))}
                  </ul>
                )}
              </div>

              {/* Active and disabled rules */}
              <div className="space-y-3" data-testid="ly-autopilot-managed-rules-section">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('rules.managedHeading')}
                  </h3>
                  <Badge variant="secondary" className="tabular-nums">
                    {filteredManaged.length}
                  </Badge>
                </div>

                <ManagedRulesList
                  key={`${scopeKey}:${ruleSearch}`}
                  rules={filteredManaged}
                  canManage={canManage}
                  busyRuleId={busyRuleId}
                  onToggle={(id, enabled) => toggleRuleMutation.mutate({ id, enabled })}
                  onUpdatePriority={(id, priority) => priorityMutation.mutate({ id, priority })}
                  onDelete={(id) => deleteRuleMutation.mutate({ id })}
                />
              </div>

              {/* Rejected rules history (progressive disclosure) */}
              {partitioned.rejected.length > 0 && (
                <DisclosureCard
                  title={t('rules.rejectedToggle', { count: String(partitioned.rejected.length) })}
                >
                  <ul className="divide-y divide-border text-xs text-muted-foreground">
                    {partitioned.rejected.map((rule) => (
                      <li key={rule.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <span className="font-medium text-foreground">{ruleMatcherDisplay(rule)}</span>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono">
                          <Badge variant="outline">{formatAutopilotRegimeLabel(rule.regime)}</Badge>
                          <Badge variant="secondary">{rule.expenseAccountCode}</Badge>
                          {rule.costObject && <Badge variant="outline">{rule.costObject.code}</Badge>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </DisclosureCard>
              )}
            </>
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}
