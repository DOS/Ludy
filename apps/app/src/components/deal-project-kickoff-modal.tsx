// SPDX-License-Identifier: AGPL-3.0-only
// CRM Won Deal -> 1-click "Khởi tạo Dự án" kickoff modal (Wave 17B Slice 2, Refs #8347, Refs #8338).
// Uses existing projects.project.create / projects.project.create_from_template + projects.project.update (0 CRM backend edits).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  PROJECT_BUDGET_CURRENCIES,
  PROJECT_NAME_MAX,
  type BuiltinProjectTemplateKey,
  type Deal,
  type ProjectBudgetCurrency,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { isValidBudgetAmountInput } from './projects/project-budget-card.tsx';

const ZERO = new Decimal(0);

export interface DealProjectKickoffDefaults {
  name: string;
  clientPartyId: string;
  clientPartyName: string;
  billingMode: 'fixed_fee';
  budgetAmount: string;
  budgetCurrency: ProjectBudgetCurrency;
}

/** Computes safe prefilled project kickoff values from a won CRM deal using decimal.js (never JS floats). */
export function buildDealProjectKickoffDefaults(
  deal: Pick<Deal, 'title' | 'partyId' | 'partyName' | 'amount' | 'currency'>,
): DealProjectKickoffDefaults {
  const trimmedTitle = deal.title.trim();
  const points = Array.from(trimmedTitle);
  const name = points.length <= PROJECT_NAME_MAX ? trimmedTitle : points.slice(0, PROJECT_NAME_MAX).join('').trimEnd();

  const budgetCurrency: ProjectBudgetCurrency = (PROJECT_BUDGET_CURRENCIES as readonly string[]).includes(deal.currency)
    ? (deal.currency as ProjectBudgetCurrency)
    : 'VND';

  let budgetAmount = '';
  try {
    const parsed = money(deal.amount);
    if (parsed.greaterThan(ZERO)) {
      budgetAmount = parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    }
  } catch {
    budgetAmount = '';
  }

  return {
    name,
    clientPartyId: deal.partyId,
    clientPartyName: deal.partyName,
    billingMode: 'fixed_fee',
    budgetAmount,
    budgetCurrency,
  };
}

export interface DealProjectKickoffModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deal: Pick<Deal, 'id' | 'title' | 'partyId' | 'partyName' | 'amount' | 'currency'>;
  slug: string;
  onCreated?: (() => void) | undefined;
}

export function DealProjectKickoffModal({
  open,
  onOpenChange,
  deal,
  slug,
  onCreated,
}: DealProjectKickoffModalProps) {
  const t = useTranslations('deals.kickoff');
  const tBudget = useTranslations('projects.budget');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();

  const defaults = buildDealProjectKickoffDefaults(deal);
  const [name, setName] = useState(defaults.name);
  const [budgetAmount, setBudgetAmount] = useState(defaults.budgetAmount);
  const [budgetCurrency, setBudgetCurrency] = useState<ProjectBudgetCurrency>(defaults.budgetCurrency);
  const [templateChoiceOverride, setTemplateChoiceOverride] = useState<string | null>(null);
  const [nameError, setNameError] = useState(false);
  const [budgetError, setBudgetError] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [updateIdempotencyKey, setUpdateIdempotencyKey] = useState(() => crypto.randomUUID());
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);

  const templatesQuery = useQuery({
    ...orpc.projects.listTemplates.queryOptions({ input: { language: locale } }),
    enabled: open,
  });

  const createProject = useMutation(orpc.projects.create.mutationOptions());
  const createFromTemplate = useMutation(orpc.projects.createFromTemplate.mutationOptions());
  const updateProject = useMutation(orpc.projects.update.mutationOptions());

  useEffect(() => {
    if (!open) return;
    const next = buildDealProjectKickoffDefaults(deal);
    setName(next.name);
    setBudgetAmount(next.budgetAmount);
    setBudgetCurrency(next.budgetCurrency);
    setTemplateChoiceOverride(null);
    setNameError(false);
    setBudgetError(false);
    setIdempotencyKey(crypto.randomUUID());
    setUpdateIdempotencyKey(crypto.randomUUID());
    setCreatedProjectId(null);
    createProject.reset();
    createFromTemplate.reset();
    updateProject.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, deal.id]);

  const templates = templatesQuery.data?.templates ?? [];
  const defaultTemplateChoice = templates.some(
    (tpl) => tpl.source === 'builtin' && (tpl.builtinKey ?? tpl.id) === 'client-onboarding',
  )
    ? 'builtin:client-onboarding'
    : '';
  const templateChoice = templateChoiceOverride ?? defaultTemplateChoice;
  const mutating = createProject.isPending || createFromTemplate.isPending || updateProject.isPending;
  const submitting = templatesQuery.isPending || mutating;
  const mutationError = createProject.error ?? createFromTemplate.error ?? updateProject.error;

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(true);
      return;
    }
    setNameError(false);

    const trimmedAmount = budgetAmount.trim();
    if (!isValidBudgetAmountInput(trimmedAmount)) {
      setBudgetError(true);
      return;
    }
    setBudgetError(false);

    const budgetPatch = {
      billingMode: 'fixed_fee' as const,
      ...(trimmedAmount !== '' ? { budgetAmount: trimmedAmount } : {}),
      budgetCurrency,
      clientPartyId: deal.partyId,
    };

    let targetProjectId = createdProjectId;
    try {
      if (targetProjectId !== null) {
        await updateProject.mutateAsync({
          projectId: targetProjectId,
          name: trimmedName,
          ...budgetPatch,
          idempotencyKey: updateIdempotencyKey,
        });
      } else if (!templateChoice) {
        const res = await createProject.mutateAsync({
          name: trimmedName,
          ...budgetPatch,
          idempotencyKey,
        });
        targetProjectId = res.projectId;
      } else {
        const isBuiltin = templateChoice.startsWith('builtin:');
        const rawRef = templateChoice.slice(templateChoice.indexOf(':') + 1);
        const refPayload = isBuiltin
          ? { builtinKey: rawRef as BuiltinProjectTemplateKey }
          : { templateId: rawRef };
        const created = await createFromTemplate.mutateAsync({
          ...refPayload,
          name: trimmedName,
          language: locale,
          timeZone: browserTimeZone(),
          idempotencyKey,
        });
        targetProjectId = created.projectId;
        setCreatedProjectId(created.projectId);
        await updateProject.mutateAsync({
          projectId: created.projectId,
          name: trimmedName,
          ...budgetPatch,
          idempotencyKey: updateIdempotencyKey,
        });
      }
    } catch {
      return;
    }

    void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
    onOpenChange(false);
    onCreated?.();
    if (slug && targetProjectId) {
      void navigate({
        to: '/o/$slug/projects/$id',
        params: { slug, id: targetProjectId },
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="deal-project-kickoff-modal">
        <DialogHeader>
          <DialogTitle>{t('modalTitle')}</DialogTitle>
          <DialogDescription>{t('modalDesc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-name`} className="text-xs">
              {t('projectNameLabel')}
            </Label>
            <Input
              id={`${idPrefix}-name`}
              value={name}
              maxLength={PROJECT_NAME_MAX}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(false);
              }}
              aria-invalid={nameError}
              className="min-h-11"
              data-testid="kickoff-project-name"
            />
            {nameError && <ErrorText>{t('projectNameRequired')}</ErrorText>}
          </div>

          <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
            <span className="text-subtle-foreground">{t('clientLabel')}: </span>
            <span className="font-medium text-foreground" data-testid="kickoff-client-name">
              {deal.partyName}
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-amount`} className="text-xs">
                {t('budgetAmountLabel')}
              </Label>
              <Input
                id={`${idPrefix}-amount`}
                value={budgetAmount}
                inputMode="decimal"
                placeholder={tBudget('budgetAmountPlaceholder')}
                onChange={(e) => {
                  setBudgetAmount(e.target.value);
                  if (budgetError) setBudgetError(false);
                }}
                aria-invalid={budgetError}
                className="min-h-11 tabular-nums"
                data-testid="kickoff-budget-amount"
              />
              {budgetError && <ErrorText>{tBudget('invalidAmountError')}</ErrorText>}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-currency`} className="text-xs">
                {tBudget('currencyLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-currency`}
                value={budgetCurrency}
                onChange={(e) => setBudgetCurrency(e.target.value as ProjectBudgetCurrency)}
                className="w-full [&>select]:min-h-11"
                data-testid="kickoff-budget-currency"
              >
                {PROJECT_BUDGET_CURRENCIES.map((code) => (
                  <NativeSelectOption key={code} value={code}>
                    {code}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-template`} className="text-xs">
              {t('templateLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-template`}
              value={templateChoice}
              onChange={(e) => setTemplateChoiceOverride(e.target.value)}
              className="w-full [&>select]:min-h-11"
              data-testid="kickoff-template-select"
            >
              <NativeSelectOption value="">{t('blankTemplateOption')}</NativeSelectOption>
              {templates.map((tpl) => {
                const value =
                  tpl.source === 'builtin'
                    ? `builtin:${tpl.builtinKey ?? tpl.id}`
                    : `custom:${tpl.id}`;
                return (
                  <NativeSelectOption key={tpl.id} value={value}>
                    {t('templateOption', { name: tpl.name, count: String(tpl.taskCount) })}
                  </NativeSelectOption>
                );
              })}
            </NativeSelect>
            <p className="text-xs text-muted-foreground">{t('billingModeNote')}</p>
          </div>

          {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
            >
              {t('cancelBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={submitting}
              loading={mutating}
              data-testid="kickoff-submit-btn"
            >
              {mutating ? t('creatingBtn') : t('submitBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
