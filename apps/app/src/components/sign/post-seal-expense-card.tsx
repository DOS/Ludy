// SPDX-License-Identifier: AGPL-3.0-only
// Vendor Bill / Lease Payable (AP) & individual payout PIT review (Decree 253/2026/ND-CP, Art. 50.2, #13153)
// post-seal handoff card rendered inside PostSealBridgeCard when contractDirection === 'expense' (#13040, Wave 54B).
// All actions require explicit human clicks; zero automatic background money/bill creation.
// Works 100% deterministically with AI off; optional metered Vy (sign.post_seal_draft) drafts voucher memos.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  buildExpenseReminderTaskInput,
  buildPostSealExpensePrefill,
  describeFreelancerPit,
  expenseReminderMarker,
  findExistingExpenseReminderTask,
  formatExpensePrefillClipboardText,
  type FreelancerPitClassification,
  type FreelancerPitElection,
} from '../../features/sign/post-seal-expense.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { OPEN_TASK_STATUSES } from '../../lib/agents.ts';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { parseMoneyInput, tidyMoneyInput } from '../../lib/money-input.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import type {
  SignEnvelopeObligationRecordContract,
  SignKycAttachmentSlotContract,
  SignPostSealDraftResult,
} from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, Field } from '../ui.tsx';

export interface PostSealExpenseCardProps {
  slug: string;
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null | undefined;
    createdAt: string;
    completedAt?: string | null | undefined;
  };
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems: readonly SignKycAttachmentSlotContract[];
  vendorName: string | null;
  vendorTaxCode: string | null;
  contractAmount: string | null;
  contractCurrency: string;
  depositDueDays: number | null;
  persistedExpenseBillRefId: string | null;
  canEdit: boolean;
  disabled: boolean;
  aiDraft: SignPostSealDraftResult | null;
  vyPending: boolean;
  onRequestVyDraft: () => void;
  onResetExpenseBillRef?: (() => void) | undefined;
}

function keyForPayload(
  prev: { payload: string; key: string } | null,
  payload: string,
): { payload: string; key: string } {
  return prev !== null && prev.payload === payload ? prev : { payload, key: crypto.randomUUID() };
}

const PIT_CLASSIFICATIONS = [
  ['unknown', 'expensePitClassUnknown'],
  ['resident_service', 'expensePitClassResidentService'],
  ['employment_3_months_plus', 'expensePitClassLongEmployment'],
  ['nonresident', 'expensePitClassNonresident'],
  ['individual_business', 'expensePitClassBusiness'],
] as const satisfies ReadonlyArray<readonly [FreelancerPitClassification, string]>;

const PIT_ELECTIONS = [
  ['none', 'expensePitElectionNone'],
  ['individual_request', 'expensePitElectionRequest'],
  ['valid_commitment', 'expensePitElectionCommitment'],
] as const satisfies ReadonlyArray<readonly [FreelancerPitElection, string]>;

export function PostSealExpenseCard({
  slug,
  envelope,
  obligation,
  kycItems,
  vendorName,
  vendorTaxCode,
  contractAmount,
  contractCurrency,
  depositDueDays,
  persistedExpenseBillRefId,
  canEdit,
  disabled,
  aiDraft,
  vyPending,
  onRequestVyDraft,
  onResetExpenseBillRef,
}: PostSealExpenseCardProps) {
  const t = useTranslations('sign.postSealBridge');
  const f = useFormat();
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign');

  // The accountant's facts for one payout: a local calculation only, nothing here is saved, posted or paid.
  const [pitClassification, setPitClassification] = useState<FreelancerPitClassification>('unknown');
  const [pitElection, setPitElection] = useState<FreelancerPitElection>('none');
  const [payoutAmountText, setPayoutAmountText] = useState('');
  const [payoutDate, setPayoutDate] = useState('');
  const payoutAmount = parseMoneyInput(payoutAmountText);
  const [reminder, setReminder] = useState<{ marker: string; taskId: string; duplicate: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const taskAttemptRef = useRef<{ payload: string; key: string } | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const prefill = useMemo(
    () =>
      buildPostSealExpensePrefill({
        envelope,
        obligation,
        kycItems,
        vendorName,
        vendorTaxCode,
        contractAmount,
        contractCurrency,
        depositDueDays,
        pitFacts: { classification: pitClassification, election: pitElection, payoutAmount, payoutDate },
        locale,
      }),
    [
      envelope,
      obligation,
      kycItems,
      vendorName,
      vendorTaxCode,
      contractAmount,
      contractCurrency,
      depositDueDays,
      pitClassification,
      pitElection,
      payoutAmount,
      payoutDate,
      locale,
    ],
  );

  // Keep the deterministic AP voucher memo (with its PIT note) authoritative in the card,
  // reminder task, and clipboard. Only surface Vy's ProposalSurface as an auxiliary suggestion when
  // Vy explicitly produced an expense-aligned AI proposal (never silently overwriting AP memo with
  // sales-invoice text or deterministic sales fallback).
  const aiExpenseSuggestion =
    aiDraft?.proposedByAi &&
    aiDraft.contractDirection === 'expense' &&
    aiDraft.invoiceDescription.trim().length > 0 &&
    !/^Thanh toan theo hop dong:/i.test(aiDraft.invoiceDescription.trim())
      ? aiDraft.invoiceDescription.trim()
      : null;

  const reminderMarker = expenseReminderMarker(envelope.id, envelope.certificateCode, prefill.pitPreview);
  // The result belongs to the figures it was made from: other figures on screen hide it.
  const shownReminder = reminder?.marker === reminderMarker ? reminder : null;

  const reminderTaskMutation = useMutation({
    mutationFn: async () => {
      const marker = reminderMarker;
      const baseInput = buildExpenseReminderTaskInput({
        envelopeId: envelope.id,
        envelopeTitle: envelope.title,
        certificateCode: envelope.certificateCode,
        prefill,
        slug,
        timeZone: browserTimeZone(),
        locale,
      });
      const existing = await client.tasks.list({ status: [...OPEN_TASK_STATUSES] });
      const duplicateMatch = findExistingExpenseReminderTask(
        existing,
        envelope.id,
        envelope.certificateCode,
        prefill.pitPreview,
      );
      if (duplicateMatch) {
        return { duplicate: true as const, taskId: duplicateMatch.id, marker };
      }
      const { idempotencyKey: _unused, ...payloadFields } = baseInput;
      const attempt = keyForPayload(taskAttemptRef.current, JSON.stringify(payloadFields));
      taskAttemptRef.current = attempt;
      const created = await client.tasks.create({
        ...payloadFields,
        idempotencyKey: attempt.key,
      });
      return { duplicate: false as const, taskId: created.taskId, marker };
    },
    onSuccess: async (res) => {
      taskAttemptRef.current = null;
      if (res.taskId) {
        setReminder({ marker: res.marker, taskId: res.taskId, duplicate: res.duplicate });
      }
      if (res.duplicate) {
        toast(t('expenseReminderDuplicateToast'));
      } else {
        toast(
          prefill.isRecurringRentOrRetainer
            ? t('expenseReminderRecurringCreatedToast')
            : t('expenseReminderCreatedToast'),
        );
        await queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const handleCopyPrefill = async () => {
    const text = formatExpensePrefillClipboardText(prefill, locale);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        toast(t('expenseCopiedToast'));
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 2500);
      } else {
        toast(t('expenseCopyUnavailableToast'), 'error');
      }
    } catch {
      toast(t('expenseCopyUnavailableToast'), 'error');
    }
  };

  const kindBadgeLabel =
    prefill.contractKind === 'office_lease'
      ? t('expenseKindLeaseBadge')
      : prefill.contractKind === 'freelancer_contract'
        ? t('expenseKindFreelancerBadge')
        : t('expenseKindVendorBadge');

  const reminderButtonLabel =
    prefill.contractKind === 'office_lease'
      ? t('expenseCreateRentReminderButton')
      : prefill.pitPreview.status === 'withhold'
        ? t('expenseCreatePitReminderButton')
        : prefill.pitPreview.status === 'review_required'
          ? t('expenseCreatePitReviewReminderButton')
          : prefill.isRecurringRentOrRetainer
            ? t('expenseCreateRecurringReminderButton')
            : t('expenseCreatePaymentReminderButton');

  const pit = prefill.pitPreview;

  return (
    <div
      className="min-w-0 space-y-2.5 rounded-md border border-border bg-muted/10 p-3 text-xs"
      data-testid="post-seal-expense-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]">{t('expenseCardTitle')}</p>
        <Badge variant="secondary" data-testid="post-seal-expense-kind-badge">
          {kindBadgeLabel}
        </Badge>
      </div>
      <p className="text-muted-foreground [overflow-wrap:anywhere]">{t('expenseCardSubtitle')}</p>

      <dl
        className="space-y-1.5 rounded-md border border-border bg-background p-2.5"
        data-testid="post-seal-expense-prefill-dl"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">{t('expenseVendorNameLabel')}</dt>
          <dd
            className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]"
            data-testid="post-seal-expense-vendor-name"
          >
            {prefill.vendorName ?? t('expenseValueMissing')}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">
            {prefill.vendorTaxCodeKind === 'individual'
              ? t('expenseVendorCccdLabel')
              : t('expenseVendorTaxCodeLabel')}
          </dt>
          <dd
            className="min-w-0 text-right font-sans tabular-nums text-foreground [overflow-wrap:anywhere]"
            data-testid="post-seal-expense-vendor-tax-code"
          >
            {prefill.vendorTaxCode ?? t('expenseValueMissing')}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">{t('expenseAmountLabel')}</dt>
          <dd
            className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground"
            data-testid="post-seal-expense-amount"
          >
            {prefill.amount ? f.money(prefill.amount, prefill.currency) : t('expenseValueMissing')}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">{t('expenseDueDateLabel')}</dt>
          <dd
            className="font-sans tabular-nums whitespace-nowrap text-foreground"
            data-testid="post-seal-expense-due-date"
          >
            {prefill.paymentDueDate ?? t('expenseValueMissing')}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border/60 pt-1.5">
          <dt className="text-muted-foreground">{t('expenseEntryHintLabel')}</dt>
          <dd
            className="min-w-0 text-right text-foreground [overflow-wrap:anywhere]"
            data-testid="post-seal-expense-entry-hint"
          >
            {prefill.accountingEntryHint}
          </dd>
        </div>
      </dl>

      {pit.status !== 'not_applicable' ? (
        <div
          className="min-w-0 space-y-2 rounded-md border border-border bg-background p-2.5"
          data-testid="post-seal-expense-pit-preview"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]">{t('expensePitTitle')}</p>
            <Badge variant="outline" data-testid="post-seal-expense-pit-legal-badge">
              {t('expensePitLegalBadge')}
            </Badge>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field label={t('expensePitClassificationLabel')} className="min-w-0 sm:col-span-2">
              {(control) => (
                <NativeSelect
                  {...control}
                  className="w-full"
                  value={pitClassification}
                  disabled={disabled}
                  onChange={(e) => setPitClassification(e.target.value as FreelancerPitClassification)}
                  data-testid="post-seal-expense-pit-classification"
                >
                  {PIT_CLASSIFICATIONS.map(([value, label]) => (
                    <NativeSelectOption key={value} value={value}>
                      {t(label)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
            {pitClassification === 'resident_service' && pit.reason !== 'non_vnd' ? (
              <>
                <Field
                  label={t('expensePitPayoutAmountLabel')}
                  hint={t('expensePitPayoutAmountHint')}
                  error={
                    payoutAmountText.trim() !== '' && payoutAmount === null ? t('expensePitPayoutAmountInvalid') : null
                  }
                  className="min-w-0"
                >
                  {(control) => (
                    <Input
                      {...control}
                      className="max-md:min-h-11"
                      inputMode="decimal"
                      autoComplete="off"
                      value={payoutAmountText}
                      disabled={disabled}
                      onChange={(e) => setPayoutAmountText(e.target.value)}
                      onBlur={() => setPayoutAmountText(tidyMoneyInput)}
                      data-testid="post-seal-expense-pit-payout-amount"
                    />
                  )}
                </Field>
                <Field label={t('expensePitPayoutDateLabel')} className="min-w-0">
                  {(control) => (
                    <Input
                      {...control}
                      type="date"
                      className="max-md:min-h-11"
                      value={payoutDate}
                      disabled={disabled}
                      onChange={(e) => setPayoutDate(e.target.value)}
                      data-testid="post-seal-expense-pit-payout-date"
                    />
                  )}
                </Field>
                <Field label={t('expensePitElectionLabel')} className="min-w-0 sm:col-span-2">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="w-full"
                      value={pitElection}
                      disabled={disabled}
                      onChange={(e) => setPitElection(e.target.value as FreelancerPitElection)}
                      data-testid="post-seal-expense-pit-election"
                    >
                      {PIT_ELECTIONS.map(([value, label]) => (
                        <NativeSelectOption key={value} value={value}>
                          {t(label)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              </>
            ) : null}
          </div>
          <div className="space-y-2" aria-live="polite">
            {pit.status === 'review_required' ? (
              <Badge variant="secondary" data-testid="post-seal-expense-pit-review-badge">
                {t('expensePitReviewBadge')}
              </Badge>
            ) : null}
            {pit.grossVnd && pit.pitWithholdingVnd && pit.netTransferVnd ? (
              <dl className="space-y-1">
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted-foreground">{t('expensePitGrossLabel')}</dt>
                  <dd
                    className="font-sans tabular-nums whitespace-nowrap text-foreground"
                    data-testid="post-seal-expense-pit-gross"
                  >
                    {f.money(pit.grossVnd, 'VND')}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted-foreground">{t('expensePitWithholdingLabel')}</dt>
                  <dd
                    className="font-sans font-medium tabular-nums whitespace-nowrap text-warning"
                    data-testid="post-seal-expense-pit-withholding"
                  >
                    {f.money(pit.pitWithholdingVnd, 'VND')}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-2 border-t border-border/60 pt-1">
                  <dt className="font-medium text-foreground">{t('expensePitNetLabel')}</dt>
                  <dd
                    className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground"
                    data-testid="post-seal-expense-pit-net"
                  >
                    {f.money(pit.netTransferVnd, 'VND')}
                  </dd>
                </div>
              </dl>
            ) : null}
            <p className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="post-seal-expense-pit-note">
              {describeFreelancerPit(pit, locale)}
            </p>
          </div>
          <p className="text-muted-foreground [overflow-wrap:anywhere]">{t('expensePitDraftNote')}</p>
        </div>
      ) : null}

      <div
        className="min-w-0 space-y-2 rounded-md border border-border bg-background p-2.5"
        data-testid="post-seal-expense-memo-box"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium text-foreground">{t('expenseVoucherMemoLabel')}</p>
          <AiActionButton
            type="button"
            size="sm"
            variant="outline"
            aiModule="sign"
            className="min-h-11"
            disabled={disabled}
            loading={vyPending}
            onClick={onRequestVyDraft}
            data-testid="post-seal-expense-vy-memo-btn"
          >
            {t('expenseVyMemoButton')}
          </AiActionButton>
        </div>

        <p className="text-foreground [overflow-wrap:anywhere]" data-testid="post-seal-expense-memo-text">
          {prefill.deterministicVoucherMemo}
        </p>

        {aiExpenseSuggestion ? (
          <ProposalSurface
            proposed={true}
            className="min-w-0 space-y-1 p-2.5"
            data-testid="post-seal-expense-vy-surface"
          >
            <CoworkerAttribution
              coworker="gm"
              badgeLabel={t('proposedBadge')}
              badgeVariant="proposal"
              badgeTestId="post-seal-expense-vy-badge"
              tag="ai"
            />
            <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid="post-seal-expense-vy-memo-text">
              {aiExpenseSuggestion}
            </p>
          </ProposalSurface>
        ) : null}

        {aiAvailability.status === 'off' ? (
          <p className="text-muted-foreground [overflow-wrap:anywhere]">{t('pricingAiOffDeterministicNote')}</p>
        ) : null}
      </div>

      {persistedExpenseBillRefId ? (
        <div
          className="rounded-md border border-border bg-background p-2.5"
          data-testid="post-seal-expense-recorded-box"
        >
          <p className="text-foreground [overflow-wrap:anywhere]">{t('persistedExpenseRecordedNote')}</p>
          {canEdit && onResetExpenseBillRef ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mt-1 min-h-11 text-xs text-muted-foreground"
              disabled={disabled}
              onClick={onResetExpenseBillRef}
              data-testid="post-seal-reset-expense-btn"
            >
              {t('resetHandoffLinkButton')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {canEdit ? (
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={disabled}
            loading={reminderTaskMutation.isPending}
            onClick={() => reminderTaskMutation.mutate()}
            data-testid="post-seal-expense-reminder-task-btn"
          >
            {reminderButtonLabel}
          </Button>
        ) : null}

        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={disabled}
          onClick={() => void handleCopyPrefill()}
          data-testid="post-seal-expense-copy-btn"
        >
          {copied ? t('expenseCopiedButton') : t('expenseCopyPrefillButton')}
        </Button>
      </div>

      {reminderTaskMutation.error ? <ErrorText>{errorMessage(reminderTaskMutation.error)}</ErrorText> : null}

      {shownReminder ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background p-2"
          data-testid="post-seal-expense-reminder-result"
        >
          {shownReminder.duplicate ? <Badge variant="outline">{t('expenseReminderAlreadyTrackedBadge')}</Badge> : null}
          <Link
            to="/$slug/tasks/$id"
            params={{ slug, id: shownReminder.taskId }}
            className="inline-flex min-h-11 items-center font-medium text-link underline"
            data-testid="post-seal-expense-reminder-task-link"
          >
            {t('expenseOpenReminderTaskLink')}
          </Link>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 border-t border-border/60 pt-2">
        <Link
          to="/$slug/vouchers"
          params={{ slug }}
          className="inline-flex min-h-11 items-center font-medium text-link underline"
          data-testid="post-seal-expense-vouchers-link"
        >
          {t('expenseOpenVouchersLink')}
        </Link>
        <Link
          to="/$slug/vendors"
          params={{ slug }}
          search={prefill.vendorName ? { q: prefill.vendorName } : {}}
          className="inline-flex min-h-11 items-center font-medium text-link underline"
          data-testid="post-seal-expense-vendors-link"
        >
          {t('expenseOpenVendorsLink')}
        </Link>
      </div>
    </div>
  );
}
