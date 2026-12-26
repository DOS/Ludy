// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Change Order dialogs (Wave 33B Slice 2, #10493):
// - Create / Edit draft dialog
// - Send to Client Portal active-link picker dialog
// - Record Internal / eSign decision dialog (strictly gated on Sign module + non-private project)
// - Explicit manager Apply confirmation dialog with decimal.js before/after budget, hours, target date, and optional billable milestone.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT,
  PROJECT_BUDGET_LINE_CODE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
  PROJECT_BUDGET_LINE_UNIT_MAX,
  PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS,
  PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX,
  PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX,
  PROJECT_CHANGE_ORDER_DESCRIPTION_MAX,
  PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
  PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN,
  PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX,
  PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN,
  PROJECT_CHANGE_ORDER_TITLE_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectBudgetLineCategoryContract,
  type ProjectChangeOrderBudgetLineAction,
  type ProjectChangeOrderDecision,
  type ProjectChangeOrderInternalApprovedVia,
  type ProjectChangeOrderItem,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled } from '../../lib/cross-app-modules.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalMoney,
  formatSignedDecimalMoney,
} from '../../lib/projects-time.ts';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { ErrorText, focusFirstInvalid } from '../ui.tsx';
import {
  formatSignedAmountWithPlus,
  formatSignedDaysDelta,
  formatSignedHoursDelta,
} from './portal-change-orders-card.tsx';

const PROJECT_BUDGET_AMOUNT_MAX = '9999999999999999.99';
const PROJECT_BUDGET_HOURS_MAX = '99999999.99';
const SIGNED_MONEY_2DP_RE = /^-?\d{1,12}(?:\.\d{1,2})?$/;
const SIGNED_INT_RE = /^-?\d+$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ChangeOrderDialogProject {
  id: string;
  name: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  targetOn?: string | null | undefined;
}

export function isPositiveChangeOrderAmount(amountDelta: string | null | undefined): boolean {
  if (!amountDelta) return false;
  try {
    const dec = money(amountDelta);
    return dec.isFinite() && dec.greaterThan(0);
  } catch {
    return false;
  }
}

export function parseChangeOrderAmountInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '0.00';
  const normalized = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (!SIGNED_MONEY_2DP_RE.test(normalized)) return null;
  try {
    const dec = money(normalized);
    if (!dec.isFinite()) return null;
    if (dec.abs().greaterThan(money(PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS))) return null;
    if (dec.isZero()) return '0.00';
    return dec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  } catch {
    return null;
  }
}

export function parseSignedIntInput(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return 0;
  const normalized = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (!SIGNED_INT_RE.test(normalized)) return null;
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export function shiftLocalDateIso(isoDate: string | null | undefined, deltaDays: number): string | null {
  if (!isoDate) return null;
  const m = ISO_DATE_RE.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  if (Number.isNaN(utc.getTime())) return null;
  const y = String(utc.getUTCFullYear()).padStart(4, '0');
  const mo = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export interface ChangeOrderApplyPreview {
  beforeBudgetAmount: string | null;
  deltaBudgetAmount: string;
  afterBudgetAmount: string | null;
  wouldBeNegativeBudget: boolean;
  wouldExceedBudgetMax: boolean;
  beforeBudgetHours: string | null;
  deltaHoursMinutes: number;
  afterBudgetHours: string | null;
  wouldBeNegativeHours: boolean;
  wouldExceedHoursMax: boolean;
  beforeTargetOn: string | null;
  deltaScheduleDays: number;
  afterTargetOn: string | null;
  canCreateMilestone: boolean;
}

export function computeChangeOrderApplyPreview(input: {
  changeOrder: Pick<ProjectChangeOrderItem, 'amountDelta' | 'hoursDeltaMinutes' | 'scheduleDeltaDays'>;
  currentBudgetAmount: string | null;
  currentBudgetHours: string | null;
  currentTargetOn: string | null;
  applyScheduleDelta: boolean;
}): ChangeOrderApplyPreview {
  const deltaStr = input.changeOrder.amountDelta ?? '0.00';
  const deltaDec = money(deltaStr);
  let afterBudgetAmount: string | null = input.currentBudgetAmount;
  let wouldBeNegativeBudget = false;
  let wouldExceedBudgetMax = false;
  if (deltaDec.isFinite() && !deltaDec.isZero()) {
    const base = input.currentBudgetAmount !== null ? money(input.currentBudgetAmount) : money('0');
    const next = base.plus(deltaDec);
    if (next.isNegative()) {
      wouldBeNegativeBudget = true;
    } else if (next.greaterThan(money(PROJECT_BUDGET_AMOUNT_MAX))) {
      wouldExceedBudgetMax = true;
    }
    afterBudgetAmount = next.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  }

  const deltaMin = input.changeOrder.hoursDeltaMinutes;
  let afterBudgetHours: string | null = input.currentBudgetHours;
  let wouldBeNegativeHours = false;
  let wouldExceedHoursMax = false;
  if (deltaMin !== 0) {
    const baseHours = input.currentBudgetHours !== null ? money(input.currentBudgetHours) : money('0');
    const nextHours = baseHours.plus(new Decimal(deltaMin).div(60));
    if (nextHours.isNegative()) {
      wouldBeNegativeHours = true;
    } else if (nextHours.greaterThan(money(PROJECT_BUDGET_HOURS_MAX))) {
      wouldExceedHoursMax = true;
    }
    afterBudgetHours = nextHours.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  }

  const deltaDays = input.changeOrder.scheduleDeltaDays;
  const afterTargetOn =
    input.applyScheduleDelta && deltaDays !== 0 && input.currentTargetOn
      ? shiftLocalDateIso(input.currentTargetOn, deltaDays)
      : input.currentTargetOn;

  return {
    beforeBudgetAmount: input.currentBudgetAmount,
    deltaBudgetAmount: deltaStr,
    afterBudgetAmount,
    wouldBeNegativeBudget,
    wouldExceedBudgetMax,
    beforeBudgetHours: input.currentBudgetHours,
    deltaHoursMinutes: deltaMin,
    afterBudgetHours,
    wouldBeNegativeHours,
    wouldExceedHoursMax,
    beforeTargetOn: input.currentTargetOn,
    deltaScheduleDays: deltaDays,
    afterTargetOn,
    canCreateMilestone: isPositiveChangeOrderAmount(input.changeOrder.amountDelta),
  };
}

function invalidateProjectChangeOrderQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

export interface ProjectChangeOrderFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  projectId: string;
  currency: ProjectBudgetCurrency;
  editingItem: ProjectChangeOrderItem | null;
  onSaved?: (() => void) | undefined;
}

export function ProjectChangeOrderFormDialog({
  open,
  onOpenChange,
  slug,
  projectId,
  currency,
  editingItem,
  onSaved,
}: ProjectChangeOrderFormDialogProps) {
  const t = useTranslations('projects.changeOrders');
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement | null>(null);
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [amountDelta, setAmountDelta] = useState('');
  const [hoursDeltaMinutes, setHoursDeltaMinutes] = useState('');
  const [scheduleDeltaDays, setScheduleDeltaDays] = useState('');
  const [portalLinkId, setPortalLinkId] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<'title' | 'amount' | 'hours' | 'schedule' | null>(null);
  const [invalidSubmitSeq, setInvalidSubmitSeq] = useState(0);

  const portalLinksQuery = useQuery({
    ...orpc.projects.portal.linkList.queryOptions({ input: { projectId } }),
    enabled: open,
    retry: false,
  });

  const livePortalLinks = useMemo(
    () => (portalLinksQuery.data?.links ?? []).filter((link) => link.state === 'live'),
    [portalLinksQuery.data?.links],
  );

  const createMutation = useMutation(
    orpc.projects.changeOrders.create.mutationOptions({}),
  );
  const updateMutation = useMutation(
    orpc.projects.changeOrders.update.mutationOptions({}),
  );
  const { reset: resetCreate } = createMutation;
  const { reset: resetUpdate } = updateMutation;

  useEffect(() => {
    if (!open) return;
    idempotencyRef.current.rotate();
    setFieldError(null);
    setInvalidField(null);
    setInvalidSubmitSeq(0);
    resetCreate();
    resetUpdate();
    if (editingItem) {
      setTitle(editingItem.title);
      setDescription(editingItem.description ?? '');
      setAmountDelta(editingItem.amountDelta ?? '0.00');
      setHoursDeltaMinutes(editingItem.hoursDeltaMinutes === 0 ? '' : String(editingItem.hoursDeltaMinutes));
      setScheduleDeltaDays(editingItem.scheduleDeltaDays === 0 ? '' : String(editingItem.scheduleDeltaDays));
      setPortalLinkId(editingItem.portalLinkId ?? '');
    } else {
      setTitle('');
      setDescription('');
      setAmountDelta('');
      setHoursDeltaMinutes('');
      setScheduleDeltaDays('');
      setPortalLinkId('');
    }
  }, [open, editingItem, resetCreate, resetUpdate]);

  useEffect(() => {
    if (!open || !portalLinksQuery.data) return;
    setPortalLinkId((prev) => {
      if (!prev) return prev;
      return livePortalLinks.some((link) => link.id === prev) ? prev : '';
    });
  }, [open, portalLinksQuery.data, livePortalLinks]);

  useEffect(() => {
    if (!open || !invalidField || invalidSubmitSeq === 0) return;
    focusFirstInvalid(formRef.current);
  }, [open, invalidField, invalidSubmitSeq]);

  const isPending = createMutation.isPending || updateMutation.isPending;
  const serverError = createMutation.error ?? updateMutation.error;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFieldError(null);
    setInvalidField(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setInvalidField('title');
      setInvalidSubmitSeq((n) => n + 1);
      setFieldError(t('form.titleRequiredError'));
      return;
    }
    const parsedAmount = parseChangeOrderAmountInput(amountDelta);
    if (parsedAmount === null) {
      setInvalidField('amount');
      setInvalidSubmitSeq((n) => n + 1);
      setFieldError(t('form.amountInvalidError'));
      return;
    }
    const parsedHours = parseSignedIntInput(
      hoursDeltaMinutes,
      PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN,
      PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
    );
    if (parsedHours === null) {
      setInvalidField('hours');
      setInvalidSubmitSeq((n) => n + 1);
      setFieldError(t('form.hoursInvalidError'));
      return;
    }
    const parsedSchedule = parseSignedIntInput(
      scheduleDeltaDays,
      PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN,
      PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX,
    );
    if (parsedSchedule === null) {
      setInvalidField('schedule');
      setInvalidSubmitSeq((n) => n + 1);
      setFieldError(t('form.scheduleInvalidError'));
      return;
    }

    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    const trimmedDesc = description.trim();
    const selectedLink = portalLinkId.trim() || null;
    const idempotencyKey = idempotencyRef.current.current();

    const finishSuccess = () => {
      if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
      idempotencyRef.current.rotate();
      invalidateProjectChangeOrderQueries();
      onSaved?.();
      onOpenChange(false);
    };

    if (editingItem) {
      updateMutation.mutate(
        {
          projectId,
          changeOrderId: editingItem.id,
          title: trimmedTitle,
          description: trimmedDesc || null,
          amountDelta: parsedAmount,
          hoursDeltaMinutes: parsedHours,
          scheduleDeltaDays: parsedSchedule,
          portalLinkId: selectedLink,
          idempotencyKey,
        },
        { onSuccess: finishSuccess },
      );
    } else {
      createMutation.mutate(
        {
          projectId,
          title: trimmedTitle,
          description: trimmedDesc || null,
          amountDelta: parsedAmount,
          hoursDeltaMinutes: parsedHours,
          scheduleDeltaDays: parsedSchedule,
          portalLinkId: selectedLink,
          idempotencyKey,
        },
        { onSuccess: finishSuccess },
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" closeLabel={t('closeBtn')} data-testid="project-change-order-form-dialog">
        <DialogHeader>
          <DialogTitle>
            {editingItem
              ? t('form.editTitle', { code: editingItem.code })
              : t('form.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('form.desc')}</DialogDescription>
        </DialogHeader>

        <form ref={formRef} onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>{t('form.titleLabel')}</Label>
            <Input
              id={`${idPrefix}-title`}
              value={title}
              maxLength={PROJECT_CHANGE_ORDER_TITLE_MAX}
              placeholder={t('form.titlePlaceholder')}
              required
              aria-invalid={invalidField === 'title' || undefined}
              onChange={(e) => {
                setTitle(e.target.value);
                if (invalidField === 'title') setInvalidField(null);
                idempotencyRef.current.rotate();
              }}
              data-testid="change-order-form-title"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-desc`}>{t('form.descriptionLabel')}</Label>
            <Textarea
              id={`${idPrefix}-desc`}
              rows={3}
              value={description}
              maxLength={PROJECT_CHANGE_ORDER_DESCRIPTION_MAX}
              placeholder={t('form.descriptionPlaceholder')}
              onChange={(e) => {
                setDescription(e.target.value);
                idempotencyRef.current.rotate();
              }}
              data-testid="change-order-form-description"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-3">
              <Label htmlFor={`${idPrefix}-amount`}>{t('form.amountDeltaLabel', { currency })}</Label>
              <Input
                id={`${idPrefix}-amount`}
                inputMode="decimal"
                value={amountDelta}
                placeholder={t('form.amountDeltaPlaceholder')}
                aria-invalid={invalidField === 'amount' || undefined}
                onChange={(e) => {
                  setAmountDelta(e.target.value);
                  if (invalidField === 'amount') setInvalidField(null);
                  idempotencyRef.current.rotate();
                }}
                data-testid="change-order-form-amount"
              />
              <p className="text-xs text-muted-foreground">{t('form.amountDeltaHint')}</p>
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-hours`}>{t('form.hoursDeltaLabel')}</Label>
              <Input
                id={`${idPrefix}-hours`}
                inputMode="numeric"
                value={hoursDeltaMinutes}
                placeholder={t('form.hoursDeltaPlaceholder')}
                aria-invalid={invalidField === 'hours' || undefined}
                onChange={(e) => {
                  setHoursDeltaMinutes(e.target.value);
                  if (invalidField === 'hours') setInvalidField(null);
                  idempotencyRef.current.rotate();
                }}
                data-testid="change-order-form-hours"
              />
              <p className="text-xs text-muted-foreground">{t('form.hoursDeltaHint')}</p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-schedule`}>{t('form.scheduleDeltaLabel')}</Label>
              <Input
                id={`${idPrefix}-schedule`}
                inputMode="numeric"
                value={scheduleDeltaDays}
                placeholder={t('form.scheduleDeltaPlaceholder')}
                aria-invalid={invalidField === 'schedule' || undefined}
                onChange={(e) => {
                  setScheduleDeltaDays(e.target.value);
                  if (invalidField === 'schedule') setInvalidField(null);
                  idempotencyRef.current.rotate();
                }}
                data-testid="change-order-form-schedule"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-portal-link`}>{t('form.portalLinkLabel')}</Label>
            <NativeSelect
              id={`${idPrefix}-portal-link`}
              value={portalLinkId}
              onChange={(e) => {
                setPortalLinkId(e.target.value);
                idempotencyRef.current.rotate();
              }}
              className="w-full [&>select]:min-h-11"
              data-testid="change-order-form-portal-link"
            >
              <NativeSelectOption value="">{t('form.portalLinkNone')}</NativeSelectOption>
              {livePortalLinks.map((link) => (
                <NativeSelectOption key={link.id} value={link.id}>
                  {link.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {livePortalLinks.length === 0 && !portalLinksQuery.isPending ? (
              <p className="text-xs text-muted-foreground">
                {t('form.noActivePortalLinksHint')}{' '}
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug, id: projectId }}
                  search={{ view: 'portal' } as never}
                  className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2"
                >
                  {t('form.openPortalTabLink')}
                </Link>
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{t('form.portalLinkHint')}</p>
            )}
          </div>

          {fieldError && <ErrorText>{fieldError}</ErrorText>}
          {serverError && <ErrorText>{errorMessage(serverError)}</ErrorText>}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('closeBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={isPending}
              data-testid="change-order-form-submit"
            >
              {isPending ? t('savingBtn') : t('saveBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ProjectChangeOrderSendDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  projectId: string;
  changeOrder: ProjectChangeOrderItem | null;
  onSent?: (() => void) | undefined;
}

export function ProjectChangeOrderSendDialog({
  open,
  onOpenChange,
  slug,
  projectId,
  changeOrder,
  onSent,
}: ProjectChangeOrderSendDialogProps) {
  const t = useTranslations('projects.changeOrders');
  const idPrefix = useId();
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());
  const [selectedLinkId, setSelectedLinkId] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  const portalLinksQuery = useQuery({
    ...orpc.projects.portal.linkList.queryOptions({ input: { projectId } }),
    enabled: open && changeOrder !== null,
    retry: false,
  });

  const livePortalLinks = useMemo(
    () => (portalLinksQuery.data?.links ?? []).filter((link) => link.state === 'live'),
    [portalLinksQuery.data?.links],
  );

  const sendMutation = useMutation(
    orpc.projects.changeOrders.sendToPortal.mutationOptions({}),
  );
  const { reset: resetSend } = sendMutation;

  useEffect(() => {
    if (!open) return;
    idempotencyRef.current.rotate();
    setFieldError(null);
    resetSend();
    setSelectedLinkId(changeOrder?.portalLinkId ?? '');
  }, [open, changeOrder?.id, changeOrder?.portalLinkId, resetSend]);

  useEffect(() => {
    if (!open) return;
    setSelectedLinkId((prev) => {
      if (prev && livePortalLinks.some((link) => link.id === prev)) return prev;
      const attached = changeOrder?.portalLinkId ?? '';
      if (attached && livePortalLinks.some((link) => link.id === attached)) {
        return attached;
      }
      return livePortalLinks[0]?.id ?? '';
    });
  }, [open, changeOrder?.portalLinkId, livePortalLinks]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!changeOrder) return;
    setFieldError(null);
    if (!selectedLinkId.trim()) {
      setFieldError(t('sendDialog.linkRequiredError'));
      return;
    }
    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    sendMutation.mutate(
      {
        projectId,
        changeOrderId: changeOrder.id,
        portalLinkId: selectedLinkId,
        idempotencyKey: idempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          idempotencyRef.current.rotate();
          invalidateProjectChangeOrderQueries();
          onSent?.();
          onOpenChange(false);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" closeLabel={t('closeBtn')} data-testid="project-change-order-send-dialog">
        <DialogHeader>
          <DialogTitle>
            {changeOrder ? t('sendDialog.title', { code: changeOrder.code }) : t('sendToPortalBtn')}
          </DialogTitle>
          <DialogDescription>{t('sendDialog.desc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {livePortalLinks.length > 0 ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-send-link`}>{t('sendDialog.portalLinkLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-send-link`}
                value={selectedLinkId}
                onChange={(e) => {
                  setSelectedLinkId(e.target.value);
                  idempotencyRef.current.rotate();
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="change-order-send-link-select"
              >
                {livePortalLinks.map((link) => (
                  <NativeSelectOption key={link.id} value={link.id}>
                    {link.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : !portalLinksQuery.isPending ? (
            <Alert className="border-warning/40 bg-warning/10">
              <AlertDescription className="space-y-2 text-xs text-foreground">
                <p>{t('sendDialog.noActiveLinks')}</p>
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug, id: projectId }}
                  search={{ view: 'portal' } as never}
                  className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2"
                >
                  {t('form.openPortalTabLink')}
                </Link>
              </AlertDescription>
            </Alert>
          ) : null}

          {fieldError && <ErrorText>{fieldError}</ErrorText>}
          {sendMutation.error && <ErrorText>{errorMessage(sendMutation.error)}</ErrorText>}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={sendMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('closeBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={livePortalLinks.length === 0 || !selectedLinkId}
              loading={sendMutation.isPending}
              data-testid="change-order-send-confirm"
            >
              {sendMutation.isPending ? t('sendingBtn') : t('sendDialog.confirmBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ProjectChangeOrderDecisionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: ChangeOrderDialogProject;
  changeOrder: ProjectChangeOrderItem | null;
  signEnabledOverride?: boolean | undefined;
  onRecorded?: (() => void) | undefined;
}

export function ProjectChangeOrderDecisionDialog({
  open,
  onOpenChange,
  project,
  changeOrder,
  signEnabledOverride,
  onRecorded,
}: ProjectChangeOrderDecisionDialogProps) {
  const t = useTranslations('projects.changeOrders');
  const idPrefix = useId();
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const isPrivateProject = project.visibility === 'private';
  const queriedSignEnabled = useCrossAppModuleEnabled(
    'sign',
    open && !isPrivateProject && signEnabledOverride === undefined,
  );
  const signEnabled = signEnabledOverride ?? queriedSignEnabled;
  const canUseEsign = signEnabled && !isPrivateProject;

  const [decision, setDecision] = useState<ProjectChangeOrderDecision>('approved');
  const [approvedVia, setApprovedVia] = useState<ProjectChangeOrderInternalApprovedVia>('internal');
  const [esignEnvelopeId, setEsignEnvelopeId] = useState('');
  const [decidedByName, setDecidedByName] = useState('');
  const [decisionNote, setDecisionNote] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  const recordMutation = useMutation(
    orpc.projects.changeOrders.recordInternalDecision.mutationOptions({}),
  );
  const { reset: resetRecord } = recordMutation;

  useEffect(() => {
    if (!open) return;
    idempotencyRef.current.rotate();
    setDecision('approved');
    setApprovedVia('internal');
    setEsignEnvelopeId('');
    setDecidedByName('');
    setDecisionNote('');
    setFieldError(null);
    resetRecord();
  }, [open, changeOrder?.id, resetRecord]);

  useEffect(() => {
    if (!canUseEsign && approvedVia === 'esign') {
      setApprovedVia('internal');
      setEsignEnvelopeId('');
    }
  }, [canUseEsign, approvedVia]);

  const completedEnvelopesQuery = useQuery({
    ...orpc.sign.envelope.list.queryOptions({ input: { status: 'completed', limit: 50 } }),
    enabled: open && canUseEsign && approvedVia === 'esign',
    retry: false,
  });

  const completedEnvelopes = completedEnvelopesQuery.data?.items ?? [];

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!changeOrder) return;
    setFieldError(null);

    const effectiveVia: ProjectChangeOrderInternalApprovedVia =
      canUseEsign && approvedVia === 'esign' ? 'esign' : 'internal';

    if (effectiveVia === 'esign' && !esignEnvelopeId.trim()) {
      setFieldError(t('decisionDialog.esignRequiredError'));
      return;
    }

    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    const trimmedName = decidedByName.trim();
    const trimmedNote = decisionNote.trim();

    recordMutation.mutate(
      {
        projectId: project.id,
        changeOrderId: changeOrder.id,
        decision,
        approvedVia: effectiveVia,
        ...(effectiveVia === 'esign' ? { esignEnvelopeId: esignEnvelopeId.trim() } : {}),
        ...(trimmedName ? { decidedByName: trimmedName } : {}),
        ...(trimmedNote ? { decisionNote: trimmedNote } : {}),
        idempotencyKey: idempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          idempotencyRef.current.rotate();
          invalidateProjectChangeOrderQueries();
          onRecorded?.();
          onOpenChange(false);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" closeLabel={t('closeBtn')} data-testid="project-change-order-decision-dialog">
        <DialogHeader>
          <DialogTitle>
            {changeOrder
              ? t('decisionDialog.title', { code: changeOrder.code })
              : t('recordDecisionBtn')}
          </DialogTitle>
          <DialogDescription>{t('decisionDialog.desc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-decision`}>{t('decisionDialog.decisionLabel')}</Label>
            <NativeSelect
              id={`${idPrefix}-decision`}
              value={decision}
              onChange={(e) => {
                setDecision(e.target.value as ProjectChangeOrderDecision);
                idempotencyRef.current.rotate();
              }}
              className="w-full [&>select]:min-h-11"
              data-testid="change-order-decision-select"
            >
              <NativeSelectOption value="approved">{t('decisionDialog.approveOption')}</NativeSelectOption>
              <NativeSelectOption value="declined">{t('decisionDialog.declineOption')}</NativeSelectOption>
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-channel`}>{t('decisionDialog.channelLabel')}</Label>
            <NativeSelect
              id={`${idPrefix}-channel`}
              value={canUseEsign ? approvedVia : 'internal'}
              onChange={(e) => {
                const next = e.target.value as ProjectChangeOrderInternalApprovedVia;
                setApprovedVia(canUseEsign ? next : 'internal');
                idempotencyRef.current.rotate();
              }}
              className="w-full [&>select]:min-h-11"
              data-testid="change-order-decision-channel"
            >
              <NativeSelectOption value="internal">{t('decisionDialog.internalOption')}</NativeSelectOption>
              {canUseEsign && (
                <NativeSelectOption value="esign">{t('decisionDialog.esignOption')}</NativeSelectOption>
              )}
            </NativeSelect>
            {isPrivateProject && (
              <p className="text-xs text-muted-foreground" data-testid="change-order-esign-private-hint">
                {t('decisionDialog.esignPrivateHint')}
              </p>
            )}
          </div>

          {canUseEsign && approvedVia === 'esign' && (
            <div className="space-y-1.5" data-testid="change-order-esign-picker">
              <Label htmlFor={`${idPrefix}-envelope`}>{t('decisionDialog.esignEnvelopeLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-envelope`}
                value={esignEnvelopeId}
                onChange={(e) => {
                  setEsignEnvelopeId(e.target.value);
                  idempotencyRef.current.rotate();
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="change-order-esign-envelope-select"
              >
                <NativeSelectOption value="">{t('decisionDialog.esignEnvelopePlaceholder')}</NativeSelectOption>
                {completedEnvelopes.map((env) => (
                  <NativeSelectOption key={env.id} value={env.id}>
                    {env.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {completedEnvelopesQuery.isPending && (
                <p className="text-xs text-muted-foreground">{t('decisionDialog.esignLoading')}</p>
              )}
              {!completedEnvelopesQuery.isPending && completedEnvelopes.length === 0 && (
                <p className="text-xs text-muted-foreground">{t('decisionDialog.esignEmpty')}</p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-decided-by`}>{t('decisionDialog.decidedByLabel')}</Label>
            <Input
              id={`${idPrefix}-decided-by`}
              value={decidedByName}
              maxLength={PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX}
              placeholder={t('decisionDialog.decidedByPlaceholder')}
              onChange={(e) => {
                setDecidedByName(e.target.value);
                idempotencyRef.current.rotate();
              }}
              data-testid="change-order-decision-by"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>{t('decisionDialog.noteLabel')}</Label>
            <Textarea
              id={`${idPrefix}-note`}
              rows={2}
              value={decisionNote}
              maxLength={PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX}
              placeholder={t('decisionDialog.notePlaceholder')}
              onChange={(e) => {
                setDecisionNote(e.target.value);
                idempotencyRef.current.rotate();
              }}
              data-testid="change-order-decision-note"
            />
          </div>

          {fieldError && <ErrorText>{fieldError}</ErrorText>}
          {recordMutation.error && <ErrorText>{errorMessage(recordMutation.error)}</ErrorText>}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={recordMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('closeBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={recordMutation.isPending}
              data-testid="change-order-decision-submit"
            >
              {recordMutation.isPending ? t('decisionDialog.savingBtn') : t('decisionDialog.confirmBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ProjectChangeOrderApplyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: ChangeOrderDialogProject;
  currency: ProjectBudgetCurrency;
  currentBudgetAmount: string | null;
  currentBudgetHours: string | null;
  changeOrder: ProjectChangeOrderItem | null;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
  onApplied?: ((code: string) => void) | undefined;
}

export function ProjectChangeOrderApplyDialog({
  open,
  onOpenChange,
  project,
  currency,
  currentBudgetAmount,
  currentBudgetHours,
  changeOrder,
  budgetLines,
  onApplied,
}: ProjectChangeOrderApplyDialogProps) {
  const t = useTranslations('projects.changeOrders');
  const tBudgetLines = useTranslations('projects.budgetLines');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const idPrefix = useId();
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [applyScheduleDelta, setApplyScheduleDelta] = useState(true);
  const [createMilestone, setCreateMilestone] = useState(false);
  const [milestoneName, setMilestoneName] = useState('');
  const [milestoneTargetOn, setMilestoneTargetOn] = useState('');
  const [milestoneBillingDueOn, setMilestoneBillingDueOn] = useState('');
  const [budgetLineMode, setBudgetLineMode] = useState<'none' | 'create_new' | 'adjust_existing'>('none');
  const [targetBudgetLineId, setTargetBudgetLineId] = useState('');
  const [newBudgetLineCode, setNewBudgetLineCode] = useState('');
  const [newBudgetLineName, setNewBudgetLineName] = useState('');
  const [newBudgetLineCategory, setNewBudgetLineCategory] = useState<ProjectBudgetLineCategoryContract>('other');
  const [newBudgetLineUnit, setNewBudgetLineUnit] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  const budgetLinesQuery = useQuery({
    ...orpc.projects.budgetLines.list.queryOptions({
      input: { projectId: project.id, includeArchived: false },
    }),
    enabled: open && changeOrder !== null && budgetLines === undefined,
    retry: false,
    staleTime: 60_000,
  });

  const activeBudgetLines = useMemo<readonly ProjectBudgetLine[]>(() => {
    const source =
      budgetLines ??
      (Array.isArray(budgetLinesQuery.data?.lines) ? budgetLinesQuery.data.lines : []);
    return source.filter((line) => line.status === 'active');
  }, [budgetLines, budgetLinesQuery.data?.lines]);

  const applyMutation = useMutation(
    orpc.projects.changeOrders.apply.mutationOptions({}),
  );
  const { reset: resetApply } = applyMutation;

  useEffect(() => {
    if (!open) return;
    idempotencyRef.current.rotate();
    setApplyScheduleDelta(true);
    setCreateMilestone(false);
    setMilestoneName('');
    setMilestoneTargetOn('');
    setMilestoneBillingDueOn('');
    setBudgetLineMode('none');
    setTargetBudgetLineId('');
    setNewBudgetLineCode('');
    setNewBudgetLineName('');
    setNewBudgetLineCategory('other');
    setNewBudgetLineUnit('');
    setFieldError(null);
    resetApply();
  }, [open, changeOrder?.id, resetApply]);

  const preview = useMemo(() => {
    if (!changeOrder) return null;
    return computeChangeOrderApplyPreview({
      changeOrder,
      currentBudgetAmount,
      currentBudgetHours,
      currentTargetOn: project.targetOn ?? null,
      applyScheduleDelta,
    });
  }, [changeOrder, currentBudgetAmount, currentBudgetHours, project.targetOn, applyScheduleDelta]);

  const canCreateNewBudgetLine = useMemo(() => {
    if (!changeOrder || changeOrder.amountDelta === null) return false;
    try {
      return !money(changeOrder.amountDelta).isNegative();
    } catch {
      return false;
    }
  }, [changeOrder]);

  const selectedBudgetLine = useMemo(
    () => activeBudgetLines.find((line) => line.id === targetBudgetLineId) ?? null,
    [activeBudgetLines, targetBudgetLineId],
  );

  const adjustedBudgetLinePreview = useMemo(() => {
    if (budgetLineMode !== 'adjust_existing' || !selectedBudgetLine || !changeOrder) return null;
    try {
      const delta = money(changeOrder.amountDelta ?? '0');
      const next = money(selectedBudgetLine.revisedAmount).plus(delta);
      return {
        before: selectedBudgetLine.revisedAmount,
        after: next.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
        wouldBeNegative: next.isNegative(),
      };
    } catch {
      return null;
    }
  }, [budgetLineMode, selectedBudgetLine, changeOrder]);

  const wouldBeNegativeLineBudget = adjustedBudgetLinePreview?.wouldBeNegative === true;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!changeOrder || !preview) return;
    setFieldError(null);
    if (
      preview.wouldBeNegativeBudget ||
      preview.wouldBeNegativeHours ||
      preview.wouldExceedBudgetMax ||
      preview.wouldExceedHoursMax ||
      wouldBeNegativeLineBudget
    ) {
      return;
    }

    let budgetLineAction: ProjectChangeOrderBudgetLineAction | undefined;
    if (budgetLineMode === 'adjust_existing') {
      if (targetBudgetLineId === '') {
        setFieldError(t('applyDialog.budgetLineRequiredError'));
        return;
      }
      budgetLineAction = {
        mode: 'adjust_existing',
        budgetLineId: targetBudgetLineId,
      };
    } else if (budgetLineMode === 'create_new' && canCreateNewBudgetLine) {
      const trimmedCode = newBudgetLineCode.trim();
      const trimmedName = newBudgetLineName.trim();
      const trimmedUnit = newBudgetLineUnit.trim();
      budgetLineAction = {
        mode: 'create_new',
        ...(trimmedCode !== '' ? { code: trimmedCode } : {}),
        ...(trimmedName !== '' ? { name: trimmedName } : {}),
        category: newBudgetLineCategory,
        ...(trimmedUnit !== '' ? { unit: trimmedUnit } : {}),
      };
    }

    const trimmedTarget = milestoneTargetOn.trim();
    const trimmedDue = milestoneBillingDueOn.trim();
    if (createMilestone) {
      if (hasInvalidDate(event.currentTarget)) {
        setFieldError(t('applyDialog.invalidDateError'));
        return;
      }
      if (trimmedTarget && !isCalendarDate(trimmedTarget)) {
        setFieldError(t('applyDialog.invalidDateError'));
        return;
      }
      if (trimmedDue && !isCalendarDate(trimmedDue)) {
        setFieldError(t('applyDialog.invalidDateError'));
        return;
      }
    }

    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    const trimmedMilestoneName = milestoneName.trim();
    const shouldCreateMilestone = preview.canCreateMilestone && createMilestone;

    applyMutation.mutate(
      {
        projectId: project.id,
        changeOrderId: changeOrder.id,
        applyScheduleDelta,
        createMilestone: shouldCreateMilestone,
        ...(shouldCreateMilestone && trimmedMilestoneName ? { milestoneName: trimmedMilestoneName } : {}),
        ...(shouldCreateMilestone && trimmedTarget ? { milestoneTargetOn: trimmedTarget } : {}),
        ...(shouldCreateMilestone && trimmedDue ? { milestoneBillingDueOn: trimmedDue } : {}),
        ...(budgetLineAction !== undefined ? { budgetLineAction } : {}),
        idempotencyKey: idempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          idempotencyRef.current.rotate();
          invalidateProjectChangeOrderQueries();
          onApplied?.(changeOrder.code);
          onOpenChange(false);
        },
      },
    );
  };

  const formatBudgetCell = (raw: string | null) =>
    raw !== null ? `${formatSignedDecimalMoney(raw, locale)} ${currency}` : t('applyDialog.notSet');
  const formatHoursCell = (raw: string | null) =>
    raw !== null ? t('fields.hoursValue', { value: formatSignedDecimalMoney(raw, locale) }) : t('applyDialog.notSet');
  const formatDateCell = (raw: string | null) => (raw ? f.date(raw) : t('applyDialog.notSet'));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" closeLabel={t('closeBtn')} data-testid="project-change-order-apply-dialog">
        <DialogHeader>
          <DialogTitle>
            {changeOrder ? t('applyDialog.title', { code: changeOrder.code }) : t('applyBtn')}
          </DialogTitle>
          <DialogDescription>{t('applyDialog.desc')}</DialogDescription>
        </DialogHeader>

        {changeOrder && preview && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="rounded-lg border border-border">
              <Table className="text-xs" data-testid="change-order-apply-preview-table">
                <TableHeader className="bg-muted/40">
                  <TableRow>
                    <TableHead className="px-3 py-2">
                      <span className="sr-only">{t('applyDialog.metricCol')}</span>
                    </TableHead>
                    <TableHead className="px-3 py-2">{t('applyDialog.beforeCol')}</TableHead>
                    <TableHead className="px-3 py-2">{t('applyDialog.deltaCol')}</TableHead>
                    <TableHead className="px-3 py-2">{t('applyDialog.afterCol')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="tabular-nums">
                  <TableRow>
                    <TableCell className="px-3 py-2 font-medium text-foreground">{t('applyDialog.budgetRow')}</TableCell>
                    <TableCell className="px-3 py-2 text-muted-foreground">{formatBudgetCell(preview.beforeBudgetAmount)}</TableCell>
                    <TableCell className="px-3 py-2 font-medium text-foreground">
                      {formatSignedAmountWithPlus(preview.deltaBudgetAmount, locale)} {currency}
                    </TableCell>
                    <TableCell className="px-3 py-2 font-semibold text-foreground" data-testid="change-order-apply-after-budget">
                      {formatBudgetCell(preview.afterBudgetAmount)}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="px-3 py-2 font-medium text-foreground">{t('applyDialog.hoursRow')}</TableCell>
                    <TableCell className="px-3 py-2 text-muted-foreground">{formatHoursCell(preview.beforeBudgetHours)}</TableCell>
                    <TableCell className="px-3 py-2 font-medium text-foreground">
                      {preview.deltaHoursMinutes === 0
                        ? t('fields.noImpact')
                        : t('fields.hoursValue', { value: formatSignedHoursDelta(preview.deltaHoursMinutes, locale) })}
                    </TableCell>
                    <TableCell className="px-3 py-2 font-semibold text-foreground" data-testid="change-order-apply-after-hours">
                      {formatHoursCell(preview.afterBudgetHours)}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="px-3 py-2 font-medium text-foreground">{t('applyDialog.targetDateRow')}</TableCell>
                    <TableCell className="px-3 py-2 text-muted-foreground">{formatDateCell(preview.beforeTargetOn)}</TableCell>
                    <TableCell className="px-3 py-2 font-medium text-foreground">
                      {preview.deltaScheduleDays === 0
                        ? t('fields.noImpact')
                        : t('fields.daysValue', { value: formatSignedDaysDelta(preview.deltaScheduleDays) })}
                    </TableCell>
                    <TableCell className="px-3 py-2 font-semibold text-foreground" data-testid="change-order-apply-after-target">
                      {formatDateCell(preview.afterTargetOn)}
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>

            {preview.wouldBeNegativeBudget && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{t('applyDialog.negativeBudgetWarning')}</AlertDescription>
              </Alert>
            )}
            {preview.wouldBeNegativeHours && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{t('applyDialog.negativeHoursWarning')}</AlertDescription>
              </Alert>
            )}
            {preview.wouldExceedBudgetMax && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{t('applyDialog.maxBudgetWarning')}</AlertDescription>
              </Alert>
            )}
            {preview.wouldExceedHoursMax && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{t('applyDialog.maxHoursWarning')}</AlertDescription>
              </Alert>
            )}

            {changeOrder.scheduleDeltaDays !== 0 && (
              preview.beforeTargetOn ? (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={applyScheduleDelta}
                    onCheckedChange={(checked) => {
                      setApplyScheduleDelta(checked === true);
                      idempotencyRef.current.rotate();
                    }}
                    data-testid="change-order-apply-schedule-checkbox"
                  />
                  <span>
                    {t('applyDialog.applyScheduleLabel', {
                      days: formatSignedDaysDelta(changeOrder.scheduleDeltaDays),
                    })}
                  </span>
                </label>
              ) : (
                <p className="text-xs text-muted-foreground">{t('applyDialog.scheduleNoTargetHint')}</p>
              )
            )}

            {preview.canCreateMilestone && changeOrder.amountDelta && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="change-order-apply-milestone-section">
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                  <Checkbox
                    checked={createMilestone}
                    onCheckedChange={(checked) => {
                      setCreateMilestone(checked === true);
                      idempotencyRef.current.rotate();
                    }}
                    data-testid="change-order-apply-create-milestone-checkbox"
                  />
                  <span>
                    {t('applyDialog.createMilestoneLabel', {
                      amount: formatDecimalMoney(changeOrder.amountDelta, locale),
                      currency,
                    })}
                  </span>
                </label>

                {createMilestone && (
                  <div className="space-y-3 border-t border-border pt-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-ms-name`} className="text-xs">
                        {t('applyDialog.milestoneNameLabel')}
                      </Label>
                      <Input
                        id={`${idPrefix}-ms-name`}
                        value={milestoneName}
                        maxLength={PROJECT_MILESTONE_NAME_MAX}
                        placeholder={t('applyDialog.milestoneNamePlaceholder', {
                          code: changeOrder.code,
                          title: changeOrder.title,
                        })}
                        onChange={(e) => {
                          setMilestoneName(e.target.value);
                          idempotencyRef.current.rotate();
                        }}
                        data-testid="change-order-apply-milestone-name"
                      />
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor={`${idPrefix}-ms-target`} className="text-xs">
                          {t('applyDialog.milestoneTargetOnLabel')}
                        </Label>
                        <DateInput
                          id={`${idPrefix}-ms-target`}
                          value={milestoneTargetOn}
                          inputClassName="min-h-11"
                          onChange={(val) => {
                            setMilestoneTargetOn(val);
                            idempotencyRef.current.rotate();
                          }}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`${idPrefix}-ms-due`} className="text-xs">
                          {t('applyDialog.milestoneBillingDueOnLabel')}
                        </Label>
                        <DateInput
                          id={`${idPrefix}-ms-due`}
                          value={milestoneBillingDueOn}
                          inputClassName="min-h-11"
                          onChange={(val) => {
                            setMilestoneBillingDueOn(val);
                            idempotencyRef.current.rotate();
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {(canCreateNewBudgetLine || activeBudgetLines.length > 0) && (
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                data-testid="change-order-apply-budget-line-section"
              >
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-boq-mode`} className="text-xs">
                    {t('applyDialog.budgetLineActionLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-boq-mode`}
                    value={budgetLineMode}
                    onChange={(e) => {
                      const nextMode = e.target.value as 'none' | 'create_new' | 'adjust_existing';
                      setBudgetLineMode(nextMode);
                      setFieldError(null);
                      idempotencyRef.current.rotate();
                    }}
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="change-order-apply-budget-line-mode"
                  >
                    <NativeSelectOption value="none">
                      {t('applyDialog.budgetLineActionNone')}
                    </NativeSelectOption>
                    {canCreateNewBudgetLine && (
                      <NativeSelectOption value="create_new">
                        {t('applyDialog.budgetLineActionCreateNew')}
                      </NativeSelectOption>
                    )}
                    {activeBudgetLines.length > 0 && (
                      <NativeSelectOption value="adjust_existing">
                        {t('applyDialog.budgetLineActionAdjustExisting')}
                      </NativeSelectOption>
                    )}
                  </NativeSelect>
                </div>

                {budgetLineMode === 'create_new' && canCreateNewBudgetLine && (
                  <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-boq-code`} className="text-xs">
                        {t('applyDialog.budgetLineCodeLabel')}
                      </Label>
                      <Input
                        id={`${idPrefix}-boq-code`}
                        maxLength={PROJECT_BUDGET_LINE_CODE_MAX}
                        value={newBudgetLineCode}
                        placeholder={changeOrder.code}
                        onChange={(e) => {
                          setNewBudgetLineCode(e.target.value);
                          idempotencyRef.current.rotate();
                        }}
                        className="min-h-11 text-xs"
                        data-testid="change-order-apply-budget-line-code"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-boq-category`} className="text-xs">
                        {t('applyDialog.budgetLineCategoryLabel')}
                      </Label>
                      <NativeSelect
                        id={`${idPrefix}-boq-category`}
                        value={newBudgetLineCategory}
                        onChange={(e) => {
                          setNewBudgetLineCategory(e.target.value as ProjectBudgetLineCategoryContract);
                          idempotencyRef.current.rotate();
                        }}
                        className="w-full text-xs [&>select]:min-h-11"
                        data-testid="change-order-apply-budget-line-category"
                      >
                        {PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT.map((cat) => (
                          <NativeSelectOption key={cat} value={cat}>
                            {tBudgetLines(`categories.${cat}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${idPrefix}-boq-name`} className="text-xs">
                        {t('applyDialog.budgetLineNameLabel')}
                      </Label>
                      <Input
                        id={`${idPrefix}-boq-name`}
                        maxLength={PROJECT_BUDGET_LINE_NAME_MAX}
                        value={newBudgetLineName}
                        placeholder={`${changeOrder.code}: ${changeOrder.title}`}
                        onChange={(e) => {
                          setNewBudgetLineName(e.target.value);
                          idempotencyRef.current.rotate();
                        }}
                        className="min-h-11 text-xs"
                        data-testid="change-order-apply-budget-line-name"
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${idPrefix}-boq-unit`} className="text-xs">
                        {t('applyDialog.budgetLineUnitLabel')}
                      </Label>
                      <Input
                        id={`${idPrefix}-boq-unit`}
                        maxLength={PROJECT_BUDGET_LINE_UNIT_MAX}
                        value={newBudgetLineUnit}
                        onChange={(e) => {
                          setNewBudgetLineUnit(e.target.value);
                          idempotencyRef.current.rotate();
                        }}
                        className="min-h-11 text-xs"
                      />
                    </div>
                  </div>
                )}

                {budgetLineMode === 'adjust_existing' && activeBudgetLines.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-boq-target`} className="text-xs">
                        {t('applyDialog.budgetLineSelectLabel')}
                      </Label>
                      <NativeSelect
                        id={`${idPrefix}-boq-target`}
                        value={targetBudgetLineId}
                        onChange={(e) => {
                          setTargetBudgetLineId(e.target.value);
                          setFieldError(null);
                          idempotencyRef.current.rotate();
                        }}
                        className="w-full text-xs [&>select]:min-h-11"
                        data-testid="change-order-apply-budget-line-select"
                      >
                        <NativeSelectOption value="">
                          {t('applyDialog.budgetLineSelectPlaceholder')}
                        </NativeSelectOption>
                        {activeBudgetLines.map((line) => (
                          <NativeSelectOption key={line.id} value={line.id}>
                            {line.code} - {line.name} ({f.money(line.revisedAmount, line.currency)})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    {adjustedBudgetLinePreview && (
                      <p
                        className={`text-xs tabular-nums ${
                          adjustedBudgetLinePreview.wouldBeNegative
                            ? 'text-destructive'
                            : 'text-muted-foreground'
                        }`}
                        data-testid="change-order-apply-budget-line-preview"
                      >
                        {t('applyDialog.budgetLineAdjustPreview', {
                          before: f.money(adjustedBudgetLinePreview.before, currency),
                          after: f.money(adjustedBudgetLinePreview.after, currency),
                        })}
                      </p>
                    )}

                    {wouldBeNegativeLineBudget && (
                      <Alert variant="destructive">
                        <AlertDescription className="text-xs">
                          {t('applyDialog.negativeBudgetLineWarning')}
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                )}
              </div>
            )}

            {fieldError && <ErrorText>{fieldError}</ErrorText>}
            {applyMutation.error && <ErrorText>{errorMessage(applyMutation.error)}</ErrorText>}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={applyMutation.isPending}
                onClick={() => onOpenChange(false)}
              >
                {t('closeBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={
                  preview.wouldBeNegativeBudget ||
                  preview.wouldBeNegativeHours ||
                  preview.wouldExceedBudgetMax ||
                  preview.wouldExceedHoursMax ||
                  wouldBeNegativeLineBudget
                }
                loading={applyMutation.isPending}
                data-testid="change-order-apply-confirm"
              >
                {applyMutation.isPending ? t('applyDialog.applyingBtn') : t('applyDialog.confirmBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
