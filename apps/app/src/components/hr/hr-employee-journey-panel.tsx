// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): Visual Onboarding Day 1-90 & Exit Checklist Journey panel for HR employee view.
// Responsive across 1440px desktop and 375px phone with >= 44px touch targets and semantic tokens.
// Works 100% with AI off via deterministic starter templates; Ly missing-step audit surfaces
// closed-catalog proposals for explicit human approval (no coworker chat drawer or button).
import type {
  HrJourneyAiAuditResult,
  HrJourneyCategory,
  HrJourneyItemView,
  HrJourneyKind,
  HrJourneyMilestone,
  HrJourneyOwnerRole,
  HrJourneyProposalView,
} from '@ludy/kernel-contract';
import {
  HR_JOURNEY_CATEGORIES,
  HR_JOURNEY_MILESTONE_BY_KIND,
  HR_JOURNEY_OWNER_ROLES,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { DateInput } from '../date-input.tsx';
import { ErrorText, LoadError } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

function addDaysIso(baseIso: string, offsetDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  if (!y || !m || !d) return baseIso;
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

export interface HrEmployeeJourneyPanelProps {
  employeeId: string;
  defaultExitDate?: string | null | undefined;
}

export function HrEmployeeJourneyPanel({
  employeeId,
  defaultExitDate,
}: HrEmployeeJourneyPanelProps) {
  const t = useTranslations('hrEmployees.journeyPanel');
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';

  const [journeyKind, setJourneyKind] = useState<HrJourneyKind>('onboarding');
  const [showAddForm, setShowAddForm] = useState(false);
  const [auditResult, setAuditResult] = useState<HrJourneyAiAuditResult | null>(null);

  const [newMilestone, setNewMilestone] = useState<HrJourneyMilestone>('day_1');
  const [newCategory, setNewCategory] = useState<HrJourneyCategory>('paperwork');
  const [newOwnerRole, setNewOwnerRole] = useState<HrJourneyOwnerRole>('hr');
  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newDueOn, setNewDueOn] = useState('');
  const [newSensitive, setNewSensitive] = useState(false);

  const scopeRef = useRef({ employeeId, journeyKind });
  scopeRef.current = { employeeId, journeyKind };

  // Clear transient UI state whenever employee or journey kind changes.
  useEffect(() => {
    setAuditResult(null);
    setShowAddForm(false);
    setNewTitle('');
    setNewDescription('');
    setNewDueOn('');
    setNewSensitive(false);
  }, [employeeId, journeyKind]);

  useEffect(() => {
    if (journeyKind === 'exit') {
      setNewMilestone('exit');
      setNewCategory('knowledge_transfer');
    } else {
      setNewMilestone('day_1');
      setNewCategory('paperwork');
    }
  }, [journeyKind]);

  const journeyQuery = useQuery({
    ...orpc.hr.journey.list.queryOptions({
      input: { employeeId, journeyKind },
    }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: orpc.hr.journey.key(),
    });

  const seedMutation = useMutation({
    mutationFn: () =>
      client.hr.journey.createFromTemplate({
        employeeId,
        journeyKind,
        anchorDate:
          journeyKind === 'exit' &&
          defaultExitDate &&
          /^\d{4}-\d{2}-\d{2}$/.test(defaultExitDate)
            ? defaultExitDate
            : undefined,
        language: locale,
      }),
    onSuccess: async (res) => {
      await invalidate();
      if (
        res.employeeId !== scopeRef.current.employeeId ||
        res.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setAuditResult(null);
      toast(
        res.insertedCount > 0
          ? t('toast.templateCreated', { count: String(res.insertedCount) })
          : t('toast.templateAlreadyReady'),
        'success',
      );
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const toggleMutation = useMutation({
    mutationFn: (item: HrJourneyItemView) =>
      item.status === 'completed'
        ? client.hr.journey.reopenItem({ itemId: item.id })
        : client.hr.journey.completeItem({ itemId: item.id }),
    onSuccess: async (res, item) => {
      await invalidate();
      if (
        item.employeeId !== scopeRef.current.employeeId ||
        item.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setAuditResult(null);
      toast(res.status === 'completed' ? t('toast.completed') : t('toast.reopened'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const removeMutation = useMutation({
    mutationFn: (item: HrJourneyItemView) => client.hr.journey.removeItem({ itemId: item.id }),
    onSuccess: async (_res, item) => {
      await invalidate();
      if (
        item.employeeId !== scopeRef.current.employeeId ||
        item.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setAuditResult(null);
      toast(t('toast.removed'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const addMutation = useMutation({
    mutationFn: (payload: {
      milestone: HrJourneyMilestone;
      category: HrJourneyCategory;
      ownerRole: HrJourneyOwnerRole;
      title: string;
      description?: string;
      dueOn?: string;
      isSensitive: boolean;
      templateKey?: string;
    }) =>
      client.hr.journey.addItem({
        employeeId,
        journeyKind,
        milestone: payload.milestone,
        category: payload.category,
        ownerRole: payload.ownerRole,
        title: payload.title,
        ...(payload.description ? { description: payload.description } : {}),
        ...(payload.dueOn ? { dueOn: payload.dueOn } : {}),
        ...(payload.templateKey ? { templateKey: payload.templateKey } : {}),
        isSensitive: payload.isSensitive,
      }),
    onSuccess: async (added) => {
      await invalidate();
      if (
        added.employeeId !== scopeRef.current.employeeId ||
        added.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setNewTitle('');
      setNewDescription('');
      setNewDueOn('');
      setNewSensitive(false);
      setShowAddForm(false);
      toast(t('toast.added'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const auditMutation = useMutation({
    mutationFn: () =>
      client.hr.journey.aiAudit({
        employeeId,
        journeyKind,
        language: locale,
        withAi: true,
      }),
    onSuccess: (res) => {
      if (
        res.employeeId !== scopeRef.current.employeeId ||
        res.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setAuditResult(res);
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const handleAddSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = newTitle.trim();
    if (!trimmedTitle) return;
    addMutation.mutate({
      milestone: newMilestone,
      category: newCategory,
      ownerRole: newOwnerRole,
      title: trimmedTitle,
      ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
      ...(newDueOn && /^\d{4}-\d{2}-\d{2}$/.test(newDueOn) ? { dueOn: newDueOn } : {}),
      isSensitive: newSensitive,
    });
  };

  const approveProposalMutation = useMutation({
    mutationFn: (proposal: HrJourneyProposalView) => {
      const anchorFromQuery = journeyQuery.data?.anchorDate ?? null;
      const fallbackExitDate =
        journeyKind === 'exit' &&
        defaultExitDate &&
        /^\d{4}-\d{2}-\d{2}$/.test(defaultExitDate)
          ? defaultExitDate
          : null;
      const baseIso =
        journeyKind === 'exit'
          ? (anchorFromQuery ?? fallbackExitDate)
          : (anchorFromQuery ?? journeyQuery.data?.todayIso ?? null);
      return client.hr.journey.addItem({
        employeeId,
        journeyKind,
        milestone: proposal.milestone,
        category: proposal.category,
        ownerRole: proposal.ownerRole,
        title: proposal.title,
        description: proposal.description,
        ...(baseIso ? { dueOn: addDaysIso(baseIso, proposal.suggestedOffsetDays) } : {}),
        isSensitive: proposal.isSensitive,
        templateKey: proposal.templateKey,
      });
    },
    onSuccess: async (added, proposal) => {
      await invalidate();
      if (
        added.employeeId !== scopeRef.current.employeeId ||
        added.journeyKind !== scopeRef.current.journeyKind
      ) {
        return;
      }
      setAuditResult((prev) =>
        prev
          ? {
              ...prev,
              proposals: prev.proposals.filter((p) => p.templateKey !== proposal.templateKey),
            }
          : null,
      );
      toast(t('toast.added'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const handleApproveProposal = (proposal: HrJourneyProposalView) => {
    approveProposalMutation.mutate(proposal);
  };

  const data = journeyQuery.data;
  const milestoneOrder = HR_JOURNEY_MILESTONE_BY_KIND[journeyKind];
  const groupedItems = new Map<HrJourneyMilestone, HrJourneyItemView[]>();
  for (const ms of milestoneOrder) groupedItems.set(ms, []);
  for (const item of data?.items ?? []) {
    const list = groupedItems.get(item.milestone);
    if (list) list.push(item);
  }

  return (
    <Card className="space-y-4 p-4" data-testid="hr-employee-journey-panel">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap gap-2" role="group" aria-label={t('kindSwitchLabel')}>
          <Button
            type="button"
            size="sm"
            variant={journeyKind === 'onboarding' ? 'default' : 'outline'}
            className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
            onClick={() => setJourneyKind('onboarding')}
            data-testid="hr-journey-kind-onboarding"
          >
            {t('kinds.onboarding')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={journeyKind === 'exit' ? 'default' : 'outline'}
            className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
            onClick={() => setJourneyKind('exit')}
            data-testid="hr-journey-kind-exit"
          >
            {t('kinds.exit')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
          disabled={seedMutation.isPending}
          onClick={() => seedMutation.mutate()}
          data-testid="hr-journey-seed-template"
        >
          {seedMutation.isPending ? t('actions.creatingTemplate') : t('actions.createTemplate')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
          onClick={() => setShowAddForm((prev) => !prev)}
          data-testid="hr-journey-toggle-add"
        >
          {showAddForm ? t('actions.cancelAdd') : t('actions.addCustom')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
          disabled={auditMutation.isPending}
          onClick={() => auditMutation.mutate()}
          data-testid="hr-journey-audit-missing"
        >
          {auditMutation.isPending ? t('actions.auditing') : t('actions.auditMissing')}
        </Button>
      </div>

      {journeyQuery.isError && <LoadError error={journeyQuery.error} refetch={() => journeyQuery.refetch()} />}

      {data && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              {t('progressSummary', {
                completed: String(data.completed ?? 0),
                total: String(data.total ?? 0),
                pct: String(data.progressPct ?? 0),
              })}
            </span>
            {(data.overdue ?? 0) > 0 && (
              <Badge variant="destructive" data-testid="hr-journey-overdue-badge">
                {t('overdueCount', { count: String(data.overdue ?? 0) })}
              </Badge>
            )}
          </div>

          <div
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={data.progressPct ?? 0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={t('progressBarLabel')}
          >
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${data.progressPct ?? 0}%` }}
            />
          </div>

          <div className={`grid gap-2 ${journeyKind === 'onboarding' ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-2'}`}>
            {(data.milestones ?? []).map((ms) => (
              <div
                key={ms.milestone}
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
                data-testid={`hr-journey-milestone-card-${ms.milestone}`}
              >
                <div className="font-medium text-foreground">{t(`milestones.${ms.milestone}`)}</div>
                <div className="mt-0.5 tabular-nums text-muted-foreground">
                  {ms.completed}/{ms.total}
                  {ms.overdue > 0 ? ` (${t('overdueShort', { count: String(ms.overdue) })})` : ''}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {showAddForm && (
        <form
          onSubmit={handleAddSubmit}
          className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
          data-testid="hr-journey-add-form"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`journey-ms-${employeeId}`}>{t('form.milestone')}</Label>
              <NativeSelect
                id={`journey-ms-${employeeId}`}
                value={newMilestone}
                onChange={(e) => setNewMilestone(e.target.value as HrJourneyMilestone)}
                className="max-md:min-h-11"
              >
                {milestoneOrder.map((ms) => (
                  <NativeSelectOption key={ms} value={ms}>
                    {t(`milestones.${ms}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`journey-cat-${employeeId}`}>{t('form.category')}</Label>
              <NativeSelect
                id={`journey-cat-${employeeId}`}
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as HrJourneyCategory)}
                className="max-md:min-h-11"
              >
                {HR_JOURNEY_CATEGORIES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`journey-owner-${employeeId}`}>{t('form.ownerRole')}</Label>
              <NativeSelect
                id={`journey-owner-${employeeId}`}
                value={newOwnerRole}
                onChange={(e) => setNewOwnerRole(e.target.value as HrJourneyOwnerRole)}
                className="max-md:min-h-11"
              >
                {HR_JOURNEY_OWNER_ROLES.map((role) => (
                  <NativeSelectOption key={role} value={role}>
                    {t(`ownerRoles.${role}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`journey-title-${employeeId}`}>{t('form.title')}</Label>
              <Input
                id={`journey-title-${employeeId}`}
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                maxLength={160}
                required
                placeholder={t('form.titlePlaceholder')}
                className="max-md:min-h-11"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`journey-due-${employeeId}`}>{t('form.dueOn')}</Label>
              <DateInput
                id={`journey-due-${employeeId}`}
                value={newDueOn}
                onChange={setNewDueOn}
                className="max-md:min-h-11"
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`journey-desc-${employeeId}`}>{t('form.description')}</Label>
            <Input
              id={`journey-desc-${employeeId}`}
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              maxLength={600}
              placeholder={t('form.descriptionPlaceholder')}
              className="max-md:min-h-11"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground sm:min-h-8">
              <Checkbox
                checked={newSensitive}
                onCheckedChange={(checked) => setNewSensitive(checked === true)}
              />
              <span>{t('form.sensitiveLabel')}</span>
            </label>
            <Button
              type="submit"
              size="sm"
              className={`${PHONE_TARGET} min-h-11 sm:min-h-9`}
              disabled={addMutation.isPending || !newTitle.trim()}
              data-testid="hr-journey-submit-add"
            >
              {addMutation.isPending ? t('actions.saving') : t('actions.saveItem')}
            </Button>
          </div>
          {addMutation.isError && <ErrorText>{errorMessage(addMutation.error)}</ErrorText>}
        </form>
      )}

      {auditResult && (
        <Alert data-testid="hr-journey-audit-result">
          <AlertTitle className="flex flex-wrap items-center gap-2 text-xs font-semibold">
            <span>{t('audit.title')}</span>
            <Badge variant="outline">
              {auditResult.usedAi
                ? t('audit.aiTag')
                : t('audit.deterministicTag')}
            </Badge>
          </AlertTitle>
          <AlertDescription className="mt-2 space-y-3 text-xs">
            <p className="text-foreground">{auditResult.summary}</p>
            <p className="text-muted-foreground">{t('audit.approvalNote')}</p>
            {auditResult.proposals.length > 0 && (
              <div className="space-y-2">
                {auditResult.proposals.map((proposal) => (
                  <div
                    key={proposal.templateKey}
                    className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
                    data-testid={`hr-journey-proposal-${proposal.templateKey}`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium text-foreground">{proposal.title}</div>
                      <div className="text-muted-foreground">
                        {t(`milestones.${proposal.milestone}`)} · {t(`categories.${proposal.category}`)} · {t(`ownerRoles.${proposal.ownerRole}`)}
                      </div>
                      <div className="text-muted-foreground">{proposal.reason}</div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`${PHONE_TARGET} shrink-0 min-h-11 sm:min-h-9`}
                      disabled={approveProposalMutation.isPending}
                      onClick={() => handleApproveProposal(proposal)}
                    >
                      {t('audit.addProposal')}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}

      {data && (data.total ?? 0) === 0 && (
        <p className="text-xs text-muted-foreground" data-testid="hr-journey-empty">
          {t('empty')}
        </p>
      )}

      {data && (data.total ?? 0) > 0 && (
        <div className="space-y-4">
          {milestoneOrder.map((ms) => {
            const list = groupedItems.get(ms) ?? [];
            if (list.length === 0) return null;
            return (
              <div key={ms} className="space-y-2" data-testid={`hr-journey-group-${ms}`}>
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t(`milestones.${ms}`)}
                </h4>
                <div className="space-y-2">
                  {list.map((item) => {
                    const done = item.status === 'completed';
                    return (
                      <div
                        key={item.id}
                        className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between"
                        data-testid={`hr-journey-item-${item.id}`}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2 sm:gap-3">
                          <label className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center sm:min-h-0 sm:min-w-0 sm:pt-0.5">
                            <Checkbox
                              checked={done}
                              disabled={toggleMutation.isPending}
                              onCheckedChange={() => toggleMutation.mutate(item)}
                              aria-label={done ? t('actions.reopenItem', { title: item.title }) : t('actions.completeItem', { title: item.title })}
                              className="size-5"
                            />
                          </label>
                          <div className="min-w-0 space-y-1">
                            <div
                              className={`text-sm font-medium ${done ? 'line-through text-muted-foreground' : 'text-foreground'}`}
                            >
                              {item.title}
                            </div>
                            {item.description && (
                              <p className="text-xs text-muted-foreground">{item.description}</p>
                            )}
                            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                              <Badge variant="outline">{t(`categories.${item.category}`)}</Badge>
                              <Badge variant="secondary">{t(`ownerRoles.${item.ownerRole}`)}</Badge>
                              {item.dueOn && (
                                <Badge variant={item.isOverdue ? 'destructive' : 'outline'}>
                                  {t('dueDate', { date: item.dueOn })}
                                </Badge>
                              )}
                              {item.isSensitive && (
                                <Badge variant="warning">{t('sensitiveBadge')}</Badge>
                              )}
                            </div>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={`${PHONE_TARGET} shrink-0 min-h-11 text-muted-foreground hover:text-destructive sm:min-h-9`}
                          disabled={removeMutation.isPending}
                          onClick={() => removeMutation.mutate(item)}
                          aria-label={t('actions.removeItem', { title: item.title })}
                        >
                          {t('actions.remove')}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
