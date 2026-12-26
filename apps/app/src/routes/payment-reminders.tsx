// SPDX-License-Identifier: AGPL-3.0-only
// Customer payment reminders workbench (#2488, #7890 Wave 63c, "Nhắc thu nợ"): 3-stage cadence
// (pre-due, due today, overdue), Email / Zalo OA delivery, live EMVCo/NAPAS 247 VietQR preview
// with deterministic LDY transfer tag, Ly coworker draft gated by useAiAvailability('finance'),
// and human-approved single or batch send through finance.payment_reminder.send.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PAYMENT_REMINDER_HINT_MAX,
  PAYMENT_REMINDER_SUBJECT_MAX,
  PAYMENT_REMINDER_TEXT_MAX,
  isGlobalPack,
  vietnamToday,
  type CadenceStage,
  type CadenceSummary,
  type CustomerCollectionSummary,
  type PausedCustomer,
  type PaymentReminderCustomer,
  type PaymentReminderDraft,
  type ReminderChannel,
  type ReminderStage,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { Switch } from '@ludy/ui/components/switch';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { InvoiceCollectionPanel, PartnerVirtualAccountCard, isPaymentCollectionConfigured } from '../components/finance/virtual-account-panel.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  CardSkeleton,
  CodeText,
  DataTable,
  Empty,
  ErrorText,
  fieldControl,
  fieldErrorId,
  fieldHintId,
  LoadError,
  MoneyText,
  PageCanvas,
  PageHeader,
  PeekSheet,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildPaymentRemindersCsv,
  classifyReminderAgingBucket,
  createConcurrencyLimiter,
  downloadPaymentRemindersCsv,
  filterReminderCustomers,
  isRemindedWithinDays,
  isWithinRepeatGuard,
  mapSendStatusToOutcomeState,
  oneLine,
  PAYMENT_REMINDER_DRAFT_CONCURRENCY,
  paymentRemindersCsvFilename,
  REMINDER_AGING_BUCKETS,
  REMINDER_WEEK_DAYS,
  reminderInvalidFields,
  resolveCustomerStage,
  resolveDisplayTransferTag,
  resolveDraftStage,
  resolveEffectiveChannel,
  resolveSendSubject,
  summarizeReminderAgingBuckets,
  sumMoneyStrings,
  type ReminderAgingBucketFilter,
  type ReminderAgingSummary,
  type ReminderChannelFilter,
  type ReminderStageFilter,
} from '../lib/payment-reminders.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { toast } from '../lib/toast.ts';

const NUM = 'text-right tabular-nums';
const LEVEL = { 1: 'levels.first', 2: 'levels.second', 3: 'levels.third' } as const;
const CHANNEL_KEY = {
  email: 'channels.email',
  zalo_oa: 'channels.zalo_oa',
} as const;
const WORDING = {
  used: 'wording.used',
  off: 'wording.off',
  busy: 'wording.busy',
  budget: 'wording.budget',
  failed: 'wording.failed',
} as const;

// What a person changed in a draft; whatever is left out is the server's draft.
export interface Edit {
  subject?: string;
  greeting?: string;
  lead?: string;
  closing?: string;
  payToId?: string | null;
  channel?: ReminderChannel;
  aiLead?: boolean;
  aiClosing?: boolean;
}
// How the send of one draft ended.
export type Outcome = { state: 'sent' } | { state: 'suppressed' } | { state: 'failed' } | { state: 'error'; error: unknown; repeat: boolean };

// The answers of a draft that is no longer one: the customer was paused, or owes nothing overdue now.
const GONE = ['CUSTOMER_PAUSED', 'NOTHING_OVERDUE'];
const errorCode = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
};

function StageBadge({ stage, level }: { stage: ReminderStage; level: 1 | 2 | 3 }) {
  const t = useTranslations('paymentReminders');
  if (stage === 'pre_due_3d') {
    return (
      <Badge variant="brand" className="accounting-status-badge">
        {t('stages.pre_due_3d')}
      </Badge>
    );
  }
  if (stage === 'due') {
    return (
      <Badge variant="warning" className="accounting-status-badge">
        {t('stages.due')}
      </Badge>
    );
  }
  return (
    <Badge variant={level === 3 ? 'destructive' : 'outline'} className="accounting-status-badge">
      {t(LEVEL[level])}
    </Badge>
  );
}

function formatDueDays(daysOverdue: number, t: ReturnType<typeof useTranslations<'paymentReminders'>>): string {
  if (daysOverdue < 0) return t('daysUntil', { count: Math.abs(daysOverdue) });
  if (daysOverdue === 0) return t('dueToday');
  return t('days', { count: daysOverdue });
}

export function DraftCard({
  draft,
  legalEntityId,
  edit,
  approved,
  outcome,
  busy,
  isGlobal = false,
  onEdit,
  onApprove,
  onAsking,
  onRefresh,
  onResend,
}: {
  draft: PaymentReminderDraft;
  legalEntityId: string | undefined;
  edit: Edit;
  approved: boolean;
  outcome: Outcome | undefined;
  busy: boolean;
  isGlobal?: boolean | undefined;
  onEdit: (patch: Edit) => void;
  onApprove: (value: boolean) => void;
  // Whether the coworker is wording this draft: the send waits for it, so words that arrive late never land on a mail already sent.
  onAsking: (value: boolean) => void;
  onRefresh: () => void;
  onResend: () => void;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const ai = useAiAvailability('finance');
  const id = `reminder-${draft.partyId}`;
  const words = { ...draft.words, ...edit };
  const stage = resolveDraftStage(draft);
  const channel = resolveEffectiveChannel(draft, edit.channel, isGlobal);
  const zaloAvailable = !isGlobal && draft.zaloAvailable === true;
  const showZaloUnavailable = !isGlobal && draft.zaloAvailable === false;
  const cannotSendChannel = channel === 'email' && draft.email === null;
  const payToId = edit.payToId === undefined ? (draft.payTo[0]?.id ?? null) : edit.payToId;
  const sent = outcome?.state === 'sent' || outcome?.state === 'suppressed';
  const aiTextError = outcome?.state === 'error' && errorCode(outcome.error) === 'REMINDER_AI_TEXT_INVALID' ? outcome.error : null;
  const aiTextInvalid = aiTextError !== null;
  const explicitInvalid = aiTextError ? reminderInvalidFields(aiTextError) : null;
  const hasAiFlag = words.aiLead === true || words.aiClosing === true;
  const subjectInvalid = explicitInvalid ? explicitInvalid.has('subject') && channel === 'email' : false;
  const greetingInvalid = explicitInvalid ? explicitInvalid.has('greeting') : false;
  const leadInvalid = explicitInvalid ? explicitInvalid.has('lead') : aiTextInvalid && (words.aiLead === true || !hasAiFlag);
  const closingInvalid = explicitInvalid ? explicitInvalid.has('closing') : aiTextInvalid && (words.aiClosing === true || !hasAiFlag);
  const subjectRef = useRef<HTMLInputElement>(null);
  const greetingRef = useRef<HTMLInputElement>(null);
  const leadRef = useRef<HTMLTextAreaElement>(null);
  const closingRef = useRef<HTMLTextAreaElement>(null);
  const lastFocusedErrorRef = useRef<unknown>(null);
  // Ly (the finance coworker) words the opening and the closing; the table, the total and the bank account stay the books'.
  const [hint, setHint] = useState('');
  const [collectionOpen, setCollectionOpen] = useState(false);
  const collectionAvailable = !isGlobal && isPaymentCollectionConfigured();
  const tc = useTranslations('tingeeCollection');
  // The person's own words before Ly's replaced them, for a way back.
  const [before, setBefore] = useState<{ lead: string; closing: string; aiLead: boolean; aiClosing: boolean } | null>(null);
  const wording = useMutation({
    onMutate: () => onAsking(true),
    onSettled: () => onAsking(false),
    mutationFn: () =>
      client.paymentReminders.wording({
        partyId: draft.partyId,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(hint.trim() ? { hint: hint.trim() } : {}),
        stage,
        channel,
      }),
    onSuccess: (answer) => {
      if (answer.words && !sent) {
        setBefore({ lead: words.lead, closing: words.closing, aiLead: edit.aiLead === true, aiClosing: edit.aiClosing === true });
        onEdit({ lead: answer.words.lead, closing: answer.words.closing, aiLead: true, aiClosing: true });
      }
    },
  });
  const aiUnavailable = ai.status === 'off' || ai.status === 'budgetStop';
  const disabled = busy || sent || wording.isPending;

  useEffect(() => {
    if (!aiTextError) {
      lastFocusedErrorRef.current = null;
      return;
    }
    if (disabled || lastFocusedErrorRef.current === aiTextError) return;
    lastFocusedErrorRef.current = aiTextError;
    if (subjectInvalid) subjectRef.current?.focus();
    else if (greetingInvalid) greetingRef.current?.focus();
    else if (leadInvalid) leadRef.current?.focus();
    else if (closingInvalid) closingRef.current?.focus();
  }, [aiTextError, disabled, subjectInvalid, greetingInvalid, leadInvalid, closingInvalid]);

  return (
    <Card className="accounting-entry-reveal block p-4" aria-label={t('draftOf', { name: draft.name })} data-testid="reminder-draft">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="break-words text-base font-medium text-foreground">{draft.name}</h3>
            <StageBadge stage={stage} level={draft.level} />
          </div>
          <p className="mt-1 text-xs text-subtle-foreground">
            {draft.email ?? t('noEmail')} · {t(draft.lang === 'en' ? 'langEn' : 'langVi')}
          </p>
          {draft.recurringTemplate && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="max-w-full break-words" data-testid="reminder-draft-recurring-badge">
                {t('cadence.recurringBadge', { label: oneLine(draft.recurringTemplate.label, 80) })}
              </Badge>
            </div>
          )}
        </div>
        {!sent && (
          <Label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
            <Checkbox
              checked={approved && !cannotSendChannel}
              disabled={busy || cannotSendChannel}
              onCheckedChange={(value) => onApprove(value === true)}
              aria-label={t('approve', { name: draft.name })}
            />
            {t('approveShort')}
          </Label>
        )}
      </div>

      {!sent && !isGlobal && (
        <div className="mt-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label className="text-xs text-muted-foreground">{t('channels.toggleLabel')}</Label>
            <SegmentedControl
              value={channel}
              onValueChange={(next) => onEdit({ channel: next })}
              disabled={disabled}
              size="sm"
              aria-label={t('channels.toggleLabel')}
              data-testid="reminder-channel-toggle"
            >
              <SegmentedControlItem value="email">{t('channels.email')}</SegmentedControlItem>
              <SegmentedControlItem value="zalo_oa" disabled={!zaloAvailable}>
                {t('channels.zalo_oa')}
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
          {showZaloUnavailable && (
            <Alert className="accounting-panel-reveal" data-testid="reminder-zalo-unavailable">
              <AlertDescription>
                {draft.zaloUnavailableReason
                  ? t('channels.zaloFallbackBanner', { reason: draft.zaloUnavailableReason })
                  : t('channels.zaloFallbackDefault')}
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {cannotSendChannel && (
        <Alert className="accounting-panel-reveal mt-3">
          <AlertDescription>{t('noEmailHint')}</AlertDescription>
        </Alert>
      )}

      {!sent && <CustomerSettings draft={draft} />}

      {!sent && (
        <ProposalSurface proposed={hasAiFlag} className="accounting-panel-reveal mt-3 space-y-2.5" data-testid="reminder-ly-surface">
          <CoworkerAttribution
            coworker="finance"
            badgeLabel={hasAiFlag ? t('ai.badge') : undefined}
            source={aiUnavailable ? t('ai.fallbackSource') : undefined}
          />
          <Label htmlFor={`${id}-hint`}>{t('hint')}</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${id}-hint`}
              className="min-w-48 flex-1 max-md:min-h-11"
              value={hint}
              maxLength={PAYMENT_REMINDER_HINT_MAX}
              placeholder={t('hintExample')}
              disabled={busy || wording.isPending || aiUnavailable}
              onChange={(e) => {
                setHint(e.target.value);
                wording.reset();
              }}
            />
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              loading={wording.isPending}
              disabled={busy || aiUnavailable}
              onClick={() => wording.mutate()}
              data-testid="reminder-wording"
            >
              {t('wordingButton')}
            </Button>
          </div>
          {ai.status === 'off' && (
            <p className="text-xs text-subtle-foreground" data-testid="reminder-ai-off">
              {t('ai.offHint')}
            </p>
          )}
          {ai.status === 'budgetStop' && (
            <p className="text-xs text-subtle-foreground" data-testid="reminder-ai-budget">
              {t('ai.budgetHint')}
            </p>
          )}
          {wording.data && (
            <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="reminder-wording-state">
              {t(WORDING[wording.data.ai])}
            </p>
          )}
          {wording.error && <ErrorText>{errorMessage(wording.error)}</ErrorText>}
          {before && wording.data?.words && (
            <Button
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => {
                onEdit(before);
                setBefore(null);
                wording.reset();
              }}
            >
              {t('wordingUndo')}
            </Button>
          )}
        </ProposalSurface>
      )}

      <fieldset className="mt-3 space-y-3" disabled={disabled}>
        <legend className="sr-only">{t('wordsLegend')}</legend>
        {channel === 'email' && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-subject`}>{t('subject')}</Label>
            <Input
              ref={subjectRef}
              id={`${id}-subject`}
              className="max-md:min-h-11"
              value={words.subject}
              maxLength={PAYMENT_REMINDER_SUBJECT_MAX}
              aria-invalid={subjectInvalid || undefined}
              aria-describedby={subjectInvalid ? `${id}-error` : undefined}
              onChange={(e) => onEdit({ subject: e.target.value })}
            />
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-greeting`}>{t('greeting')}</Label>
          <Input
            ref={greetingRef}
            id={`${id}-greeting`}
            className="max-md:min-h-11"
            value={words.greeting}
            maxLength={PAYMENT_REMINDER_TEXT_MAX}
            aria-invalid={greetingInvalid || undefined}
            aria-describedby={greetingInvalid ? `${id}-error` : undefined}
            onChange={(e) => onEdit({ greeting: e.target.value })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-lead`}>{t('lead')}</Label>
          <Textarea
            ref={leadRef}
            id={`${id}-lead`}
            value={words.lead}
            maxLength={PAYMENT_REMINDER_TEXT_MAX}
            aria-invalid={leadInvalid || undefined}
            aria-describedby={leadInvalid ? `${id}-error` : undefined}
            onChange={(e) => onEdit({ lead: e.target.value, aiLead: false })}
          />
        </div>

        <div>
          <p className="text-sm font-medium text-muted-foreground">{t('factsHeading')}</p>
          <p className="mt-1 text-xs text-subtle-foreground">{t('factsHint')}</p>
          <div className="mt-2">
            <DataTable head={[t('invoice'), t('invoiceDate'), t('dueDate'), t('overdue'), t('amountDue')]} numeric={[4]} foot={<FactsTotal draft={draft} />}>
              {draft.invoices.map((i) => (
                <TableRow key={i.id}>
                  <TableCell>
                    <div>
                      {i.opening
                        ? t('openingInvoiceName', { number: oneLine(i.number, 50) })
                        : isGlobal && (!oneLine(i.series, 50) || oneLine(i.series, 50) === '-')
                          ? t('intl.invoiceNameNoSeries', { number: oneLine(i.number, 50) })
                          : t('invoiceName', { number: oneLine(i.number, 50), series: oneLine(i.series, 50) || '-' })}
                    </div>
                    {i.transferTag && (
                      <div className="mt-0.5 text-xs text-subtle-foreground">
                        <CodeText>{i.transferTag}</CodeText>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="tabular-nums">{f.date(i.date)}</TableCell>
                  <TableCell className="tabular-nums">{f.date(i.dueDate)}</TableCell>
                  <TableCell className="tabular-nums">{formatDueDays(i.daysOverdue, t)}</TableCell>
                  <TableCell className={NUM}>
                    {i.currency.toUpperCase() !== draft.currency.toUpperCase() && i.foreignAmountDue !== null ? (
                      <div>
                        <MoneyText>{f.money(i.foreignAmountDue, i.currency)}</MoneyText>
                        <div className="text-xs text-subtle-foreground">
                          {i.foreignTotal && i.foreignTotal !== i.foreignAmountDue
                            ? t('partialBookedAmount', { total: f.money(i.foreignTotal, i.currency), booked: f.money(i.amountDue, draft.currency) })
                            : t('bookedAmount', { amount: f.money(i.amountDue, draft.currency) })}
                        </div>
                      </div>
                    ) : i.currency.toUpperCase() !== draft.currency.toUpperCase() ? (
                      <div>
                        <MoneyText>{f.money(i.amountDue, draft.currency)}</MoneyText>
                        <div className="text-xs text-subtle-foreground">
                          {i.foreignTotal ? t('bookedInvoice', { total: f.money(i.foreignTotal, i.currency) }) : t('bookedOnly', { currency: i.currency })}
                        </div>
                      </div>
                    ) : (
                      <MoneyText>{f.money(i.amountDue, draft.currency)}</MoneyText>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
          {draft.other !== '0' && <p className="mt-2 text-xs text-subtle-foreground">{t('other', { amount: f.money(draft.other, draft.currency) })}</p>}
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${id}-payto`}>{t('payTo')}</Label>
          {draft.payTo.length === 0 ? (
            <p className="text-xs text-subtle-foreground">{t('payToNone')}</p>
          ) : (
            <NativeSelect
              id={`${id}-payto`}
              className="max-md:min-h-11"
              value={payToId ?? ''}
              onChange={(e) => onEdit({ payToId: e.target.value === '' ? null : e.target.value })}
            >
              {draft.payTo.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {t('payToOption', { bank: p.bank, number: p.number })}
                </NativeSelectOption>
              ))}
              <NativeSelectOption value="">{t('payToSkip')}</NativeSelectOption>
            </NativeSelect>
          )}
          <TransferNote draft={draft} payToId={payToId} isGlobal={isGlobal} />
          {!isGlobal && draft.collectionSnippet && (
            <div
              className="accounting-panel-reveal mt-3 rounded-xl border border-border bg-muted/30 p-3.5"
              data-testid="reminder-draft-collection-snippet"
            >
              <p className="text-xs font-medium text-foreground">{t('cadence.snippetTitle')}</p>
              <p className="mt-1 text-xs text-subtle-foreground">{t('cadence.snippetHint')}</p>
              <div className="mt-2">
                <CopyField
                  value={draft.collectionSnippet.text}
                  label={t('cadence.snippetTitle')}
                  copyLabel={t('vietqr.copyTag')}
                  copiedLabel={t('vietqr.copied')}
                  copyAriaLabel={t('cadence.snippetCopyAria')}
                  buttonClassName="min-h-11 md:min-h-8"
                />
              </div>
            </div>
          )}
          {!sent && collectionAvailable && (
            <div className="mt-3 space-y-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                aria-expanded={collectionOpen}
                onClick={() => setCollectionOpen((open) => !open)}
                data-testid="reminder-tingee-collection-toggle"
              >
                {tc('invoice.triggerLabel')}
              </Button>
              {collectionOpen && (() => {
                const appendCollectionSnippet = (snippet: string): boolean => {
                  if (!snippet || words.closing.includes(snippet)) return false;
                  const nextClosing = words.closing.trim() ? `${words.closing.trim()}\n${snippet}` : snippet;
                  if (nextClosing.length > PAYMENT_REMINDER_TEXT_MAX) return false;
                  onEdit({ closing: nextClosing, aiClosing: false });
                  return true;
                };
                return (
                  <>
                    <InvoiceCollectionPanel
                      inline
                      referenceKind={draft.invoices.length === 1 ? 'invoice' : 'manual'}
                      referenceId={draft.invoices.length === 1 ? draft.invoices[0]!.id : draft.partyId}
                      referenceLabel={oneLine(draft.invoices.length === 1 ? draft.invoices[0]!.number : draft.name, 50)}
                      partyId={draft.partyId}
                      buyerName={draft.name}
                      amount={draft.invoices.length === 1 ? draft.invoices[0]!.amountDue : draft.total}
                      canEdit={!disabled}
                      onAppendReminderSnippet={appendCollectionSnippet}
                    />
                    <PartnerVirtualAccountCard
                      partyId={draft.partyId}
                      partyName={draft.name}
                      canEdit={!disabled}
                      onAppendReminderSnippet={appendCollectionSnippet}
                    />
                  </>
                );
              })()}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${id}-closing`}>{t('closing')}</Label>
          <Textarea
            ref={closingRef}
            id={`${id}-closing`}
            value={words.closing}
            maxLength={PAYMENT_REMINDER_TEXT_MAX}
            aria-invalid={closingInvalid || undefined}
            aria-describedby={closingInvalid ? `${id}-error` : undefined}
            onChange={(e) => onEdit({ closing: e.target.value, aiClosing: false })}
          />
        </div>
      </fieldset>

      {draft.lastReminder && !sent && (
        <p className="mt-3 text-xs text-subtle-foreground">
          {t('lastReminder', { date: f.date(draft.lastReminder.at), level: t(LEVEL[draft.lastReminder.level]) })}
          {draft.lastReminder.channel && (!isGlobal || draft.lastReminder.channel === 'email')
            ? ` · ${t(CHANNEL_KEY[draft.lastReminder.channel])}`
            : ''}
        </p>
      )}

      {outcome?.state === 'sent' && (
        <p className="accounting-panel-reveal mt-3 text-sm text-foreground" role="status" aria-live="polite" data-testid="reminder-sent">
          {t('sent')}
        </p>
      )}
      {outcome?.state === 'suppressed' && (
        <p className="accounting-panel-reveal mt-3 text-sm text-destructive" role="status" aria-live="polite">
          {t('suppressed')}
        </p>
      )}
      {outcome?.state === 'failed' && (
        <div className="accounting-panel-reveal mt-3" data-testid="reminder-failed">
          <ErrorText>{t(isGlobal ? 'intl.sendFailed' : 'sendFailed')}</ErrorText>
        </div>
      )}
      {outcome?.state === 'error' && (
        <div className="accounting-panel-reveal mt-3">
          <ErrorText id={aiTextInvalid ? `${id}-error` : undefined}>{errorMessage(outcome.error)}</ErrorText>
          {(outcome.repeat || errorCode(outcome.error) === 'STALE_REMINDER' || errorCode(outcome.error) === 'PAY_TO_NOT_FOUND') && (
            <div className="mt-2 flex flex-wrap gap-2">
              {outcome.repeat && (
                <Button variant="destructive" size="sm" className="max-md:min-h-11" disabled={busy} onClick={onResend}>
                  {t('sendAnyway')}
                </Button>
              )}
              {(errorCode(outcome.error) === 'STALE_REMINDER' || errorCode(outcome.error) === 'PAY_TO_NOT_FOUND') && (
                <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={busy} onClick={onRefresh}>
                  {t('reopen')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// Live EMVCo/NAPAS 247 VietQR preview card (Vietnam orgs) or plain bank-transfer instructions
// (Global orgs, #12108) with deterministic transfer tag and copy controls (#6709, #7890 Wave 63c).
// Renders nothing when payToId is null ("Không kèm tài khoản").
function TransferNote({
  draft,
  payToId,
  isGlobal = false,
}: {
  draft: PaymentReminderDraft;
  payToId: string | null;
  isGlobal?: boolean | undefined;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const chosen = draft.payTo.find((p) => p.id === payToId);
  if (!chosen) return null;
  const qr = isGlobal ? null : chosen.qr ? safeQrSvgPath(chosen.qr) : null;
  const transferTag = resolveDisplayTransferTag(draft);
  return (
    <div className="accounting-panel-reveal mt-3 rounded-xl border border-border bg-muted/30 p-3.5" data-testid="reminder-transfer-note">
      <div className="flex flex-wrap items-start gap-4">
        {qr?.ok && (
          <div className="w-fit shrink-0 rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
            <svg viewBox={qr.viewBox} className="h-36 w-36" role="img" aria-label={t('qrAlt')} shapeRendering="crispEdges" data-testid="reminder-qr">
              <path d={qr.d} fill="currentColor" />
            </svg>
          </div>
        )}
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {t(isGlobal ? 'intl.transferTitle' : 'vietqr.title')}
            </p>
            <MoneyText className="text-sm font-semibold text-foreground">{f.money(draft.total, draft.currency)}</MoneyText>
          </div>
          <div className="grid gap-1 text-xs text-subtle-foreground sm:grid-cols-2">
            <div>
              {t('vietqr.bankLabel')}: <span className="font-medium text-foreground">{chosen.bank}</span>
            </div>
            <div>
              {t('vietqr.holderLabel')}: <span className="font-medium text-foreground">{chosen.holder}</span>
            </div>
          </div>
          <CopyField
            value={chosen.number}
            label={t('vietqr.accountLabel')}
            copyLabel={t('vietqr.copyTag')}
            copiedLabel={t('vietqr.copied')}
            copyAriaLabel={t('vietqr.copyAccountAria')}
            buttonClassName="max-md:min-h-11"
          />
          <CopyField
            value={transferTag}
            label={t('memoLabel')}
            copyLabel={t('vietqr.copyTag')}
            copiedLabel={t('vietqr.copied')}
            copyAriaLabel={t('vietqr.copyTagAria')}
            inputTestId="reminder-memo-input"
            buttonClassName="max-md:min-h-11"
          />
          <p className="text-xs text-subtle-foreground">
            {t('memoLabel')}:{' '}
            <CodeText className="font-medium text-foreground" data-testid="reminder-memo">
              {transferTag}
            </CodeText>
          </p>
          <p className="text-xs text-subtle-foreground">{t('memoHint')}</p>
          {!isGlobal && !qr?.ok && <p className="text-xs text-subtle-foreground">{t('vietqr.noQrNotice')}</p>}
        </div>
      </div>
    </div>
  );
}

function OwedAmount({
  total,
  currency,
  foreignTotals,
  hasForeignCurrency,
  allForeignAmounts,
  noteWeight = '',
}: {
  total: string;
  currency: string;
  foreignTotals: Array<{ currency: string; amountDue: string }>;
  hasForeignCurrency: boolean;
  allForeignAmounts: boolean;
  noteWeight?: string;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const foreignText = foreignTotals.map((ft) => f.money(ft.amountDue, ft.currency)).join(' + ');
  if (allForeignAmounts && foreignText) {
    return (
      <div>
        <MoneyText>{foreignText}</MoneyText>
        <div className={`text-xs ${noteWeight} text-subtle-foreground`.trim()}>{t('bookedAmount', { amount: f.money(total, currency) })}</div>
      </div>
    );
  }
  if (hasForeignCurrency) {
    return (
      <div>
        <MoneyText>{f.money(total, currency)}</MoneyText>
        <div className={`text-xs ${noteWeight} text-subtle-foreground`.trim()}>{foreignText ? t('includesForeign', { amount: foreignText }) : t('bookedShort')}</div>
      </div>
    );
  }
  return <MoneyText>{f.money(total, currency)}</MoneyText>;
}

function FactsTotal({ draft }: { draft: PaymentReminderDraft }) {
  const t = useTranslations('paymentReminders');
  return (
    <TableRow>
      <TableCell className="font-medium" colSpan={4}>
        {draft.hasForeignCurrency && !draft.allForeignAmounts ? t('totalBooked') : t('total')}
      </TableCell>
      <TableCell className={`${NUM} font-medium`}>
        <OwedAmount
          total={draft.total}
          currency={draft.currency}
          foreignTotals={draft.foreignTotals}
          hasForeignCurrency={draft.hasForeignCurrency}
          allForeignAmounts={draft.allForeignAmounts}
          noteWeight="font-normal"
        />
      </TableCell>
    </TableRow>
  );
}

function Review({
  ids,
  legalEntityId,
  isGlobal = false,
  onClose,
}: {
  ids: string[];
  legalEntityId: string | undefined;
  isGlobal?: boolean | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('paymentReminders');
  const runLimited = useMemo(() => createConcurrencyLimiter(PAYMENT_REMINDER_DRAFT_CONCURRENCY), []);
  const results = useQueries({
    queries: ids.map((partyId) => {
      const base = orpc.paymentReminders.draft.queryOptions({ input: { partyId, ...(legalEntityId ? { legalEntityId } : {}) } });
      const baseQueryFn = base.queryFn;
      return {
        ...base,
        ...(typeof baseQueryFn === 'function'
          ? {
              queryFn: (ctx: Parameters<typeof baseQueryFn>[0]) =>
                runLimited(() => Promise.resolve(baseQueryFn(ctx)), ctx.signal),
            }
          : {}),
        staleTime: 0,
        gcTime: 0,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      };
    }),
  });
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [sending, setSending] = useState(false);
  // The drafts Ly is wording right now.
  const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());

  // A draft whose last read was refused (a customer paused since, nothing overdue any more) is no draft to send, whatever it held before.
  const drafts = results.flatMap((r) => (r.data && !r.isError ? [r.data] : []));
  const failed = results.find((r) => r.error);
  const pending = drafts.filter((d) => {
    const channel = resolveEffectiveChannel(d, edits[d.partyId]?.channel, isGlobal);
    if (channel === 'email' && d.email === null) return false;
    return !skipped.has(d.partyId) && outcomes[d.partyId]?.state !== 'sent' && outcomes[d.partyId]?.state !== 'suppressed';
  });

  async function sendOne(draft: PaymentReminderDraft, confirm: boolean): Promise<void> {
    const edit = edits[draft.partyId] ?? {};
    const words = { ...draft.words, ...edit };
    const payToId = edit.payToId === undefined ? (draft.payTo[0]?.id ?? null) : edit.payToId;
    const stage = resolveDraftStage(draft);
    const channel = resolveEffectiveChannel(draft, edit.channel, isGlobal);
    try {
      const sent = await client.paymentReminders.send({
        partyId: draft.partyId,
        ...(legalEntityId ? { legalEntityId } : {}),
        level: draft.level,
        total: draft.total,
        invoiceKey: draft.invoiceKey,
        stage,
        channel,
        subject: resolveSendSubject(words.subject, draft.words.subject, channel),
        greeting: words.greeting,
        lead: words.lead,
        closing: words.closing,
        payToId,
        ...(confirm ? { confirm: true } : {}),
        ...(edit.aiLead ? { aiLead: true } : {}),
        ...(edit.aiClosing ? { aiClosing: true } : {}),
      });
      setOutcomes((o) => ({ ...o, [draft.partyId]: { state: mapSendStatusToOutcomeState(sent.status) } }));
    } catch (error) {
      setOutcomes((o) => ({ ...o, [draft.partyId]: { state: 'error', error, repeat: errorCode(error) === 'ALREADY_REMINDED' } }));
    }
  }

  async function sendAll(): Promise<void> {
    setSending(true);
    // One at a time, in the order shown: each is its own audited send, and a refusal of one leaves the others going.
    for (const draft of pending) await sendOne(draft, false);
    setSending(false);
    await queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.list.key() });
  }

  async function resend(draft: PaymentReminderDraft): Promise<void> {
    setSending(true);
    await sendOne(draft, true);
    setSending(false);
    await queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.list.key() });
  }

  return (
    <PeekSheet
      open
      onClose={onClose}
      peekId="payment-reminder-review"
      size="wide"
      title={t('reviewTitle')}
      description={t(isGlobal ? 'intl.reviewDescription' : 'reviewDescription')}
      closeLabel={t('close')}
      data-testid="reminder-review-sheet"
      actions={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={sending} onClick={onClose}>
            {t('close')}
          </Button>
          <Button
            className="max-md:min-h-11"
            loading={sending}
            disabled={pending.length === 0 || asking.size > 0}
            onClick={() => void sendAll()}
            data-testid="reminder-send"
          >
            {t('send', { count: pending.length })}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-xs text-subtle-foreground">{t('nothingAutomatic')}</p>
        {failed?.error && (GONE.includes(errorCode(failed.error) ?? '') ? <p className="text-sm text-muted-foreground">{t('draftGone')}</p> : <ErrorText>{errorMessage(failed.error)}</ErrorText>)}
        {results.some((r) => r.isPending) && <CardSkeleton className="min-h-[240px]" />}
        {drafts.map((draft) => (
          <DraftCard
            key={draft.partyId}
            draft={draft}
            legalEntityId={legalEntityId}
            edit={edits[draft.partyId] ?? {}}
            approved={!skipped.has(draft.partyId)}
            outcome={outcomes[draft.partyId]}
            busy={sending}
            isGlobal={isGlobal}
            onEdit={(patch) => setEdits((e) => ({ ...e, [draft.partyId]: { ...e[draft.partyId], ...patch } }))}
            onApprove={(value) =>
              setSkipped((s) => {
                const next = new Set(s);
                if (value) next.delete(draft.partyId);
                else next.add(draft.partyId);
                return next;
              })
            }
            onAsking={(value) =>
              setAsking((s) => {
                const next = new Set(s);
                if (value) next.add(draft.partyId);
                else next.delete(draft.partyId);
                return next;
              })
            }
            onRefresh={() => {
              setOutcomes(({ [draft.partyId]: _gone, ...rest }) => rest);
              setEdits(({ [draft.partyId]: _kept, ...rest }) => rest);
              void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.draft.key() });
            }}
            onResend={() => void resend(draft)}
          />
        ))}
      </div>
    </PeekSheet>
  );
}

function Row({
  customer,
  checked,
  onCheck,
  onOpen,
  currency,
  today,
  isGlobal = false,
}: {
  customer: PaymentReminderCustomer;
  checked: boolean;
  onCheck: (value: boolean) => void;
  onOpen: () => void;
  currency: string;
  today: string;
  isGlobal?: boolean | undefined;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const stage = resolveCustomerStage(customer);
  const agingBucket = classifyReminderAgingBucket(customer);
  const repeatGuarded = isWithinRepeatGuard(customer.lastReminder?.at, today);
  return (
    <TableRow data-testid="reminder-row" data-stage={stage} data-aging-bucket={agingBucket ?? undefined}>
      <TableCell className="w-10">
        <Checkbox checked={checked} onCheckedChange={(value) => onCheck(value === true)} aria-label={t('select', { name: customer.name })} />
      </TableCell>
      <TableCell>
        <p className="break-words font-medium text-foreground">{customer.name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {customer.email !== null ? (
            <Badge variant="secondary">{t('channels.email')}</Badge>
          ) : (
            <Badge variant="destructive">{t('noEmail')}</Badge>
          )}
          {!isGlobal && customer.zaloAvailable === true && <Badge variant="brand">{t('channels.zalo_oa')}</Badge>}
          {customer.recurringTemplate && (
            <Badge variant="outline" className="max-w-full break-words" data-testid="reminder-row-recurring-badge">
              {t('cadence.recurringBadge', { label: oneLine(customer.recurringTemplate.label, 48) })}
            </Badge>
          )}
          {!isGlobal && customer.collectionSnippet && (
            <Badge variant="secondary" data-testid="reminder-row-snippet-badge">
              {t('cadence.snippetReadyBadge')}
            </Badge>
          )}
        </div>
        {customer.other !== '0' && <p className="mt-1 text-xs text-subtle-foreground">{t('other', { amount: f.money(customer.other, currency) })}</p>}
      </TableCell>
      <TableCell data-label={t('columns.invoices')} className={NUM}>
        {customer.invoiceCount}
      </TableCell>
      <TableCell data-label={t('columns.overdue')} className={NUM}>
        {formatDueDays(customer.daysOverdue, t)}
      </TableCell>
      <TableCell data-label={t('columns.level')}>
        <StageBadge stage={stage} level={customer.level} />
      </TableCell>
      <TableCell data-label={t('columns.owed')} className={NUM}>
        <OwedAmount
          total={customer.total}
          currency={currency}
          foreignTotals={customer.foreignTotals}
          hasForeignCurrency={customer.hasForeignCurrency}
          allForeignAmounts={customer.allForeignAmounts}
        />
      </TableCell>
      <TableCell data-label={t('columns.last')} className="text-sm text-muted-foreground">
        {customer.lastReminder ? (
          <div className="space-y-1">
            <div>
              {customer.lastReminder.channel && (!isGlobal || customer.lastReminder.channel === 'email')
                ? t('lastReminderChannel', {
                    date: f.date(customer.lastReminder.at),
                    channel: t(CHANNEL_KEY[customer.lastReminder.channel]),
                  })
                : t('lastReminder', { date: f.date(customer.lastReminder.at), level: t(LEVEL[customer.lastReminder.level]) })}
            </div>
            {repeatGuarded && (
              <Badge variant="warning" className="accounting-status-badge" data-testid="reminder-repeat-guard">
                {t('repeatGuard')}
              </Badge>
            )}
          </div>
        ) : (
          t('never')
        )}
      </TableCell>
      <TableCell className="text-right">
        <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={onOpen} aria-label={t('composeFor', { name: customer.name })}>
          {t('compose')}
        </Button>
      </TableCell>
    </TableRow>
  );
}

// What the org and a customer set for the reminders (#2488, slice 3; #7890 Wave 63c). Saving refreshes the list and every open draft.
const refreshReminders = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.draft.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.customer.list.key() });
};

export function SettingsCard({ canManage, isGlobal = false }: { canManage: boolean; isGlobal?: boolean | undefined }) {
  const t = useTranslations('paymentReminders');
  const settings = useQuery(orpc.paymentReminders.settings.get.queryOptions());
  const [terms, setTerms] = useState<string | null>(null);
  const [preDueDays, setPreDueDays] = useState<string | null>(null);
  const [enablePreDue, setEnablePreDue] = useState<boolean | null>(null);
  const [enableDueDay, setEnableDueDay] = useState<boolean | null>(null);
  const [defaultChannel, setDefaultChannel] = useState<ReminderChannel | null>(null);
  const [weekly, setWeekly] = useState<boolean | null>(null);
  const save = useMutation(
    orpc.paymentReminders.settings.set.mutationOptions({
      onSuccess: () => {
        setTerms(null);
        setPreDueDays(null);
        setEnablePreDue(null);
        setEnableDueDay(null);
        setDefaultChannel(null);
        setWeekly(null);
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.settings.get.key() });
        refreshReminders();
      },
    }),
  );
  if (settings.isPending) return null;
  if (settings.error) return <ErrorText>{errorMessage(settings.error)}</ErrorText>;
  const current = settings.data;
  const currentPreDueDays = current.preDueDays ?? 3;
  const currentEnablePreDue = current.enablePreDue ?? true;
  const currentEnableDueDay = current.enableDueDay ?? true;
  const currentDefaultChannel: ReminderChannel = isGlobal ? 'email' : (current.defaultChannel ?? 'email');

  const typedTerms = terms ?? String(current.termsDays);
  const days = Number(typedTerms);
  const termsValid = Number.isInteger(days) && days >= 1 && days <= 365;

  const typedPreDue = preDueDays ?? String(currentPreDueDays);
  const preDueNum = Number(typedPreDue);
  const preDueValid = Number.isInteger(preDueNum) && preDueNum >= 1 && preDueNum <= 14;

  const activeEnablePreDue = enablePreDue ?? currentEnablePreDue;
  const activeEnableDueDay = enableDueDay ?? currentEnableDueDay;
  const activeDefaultChannel: ReminderChannel = isGlobal ? 'email' : (defaultChannel ?? currentDefaultChannel);
  const activeWeekly = weekly ?? current.weeklyItem;

  const valid = termsValid && preDueValid;
  const changed =
    terms !== null ||
    preDueDays !== null ||
    enablePreDue !== null ||
    enableDueDay !== null ||
    defaultChannel !== null ||
    weekly !== null;

  if (!canManage) {
    return (
      <p className="text-xs text-subtle-foreground" data-testid="reminder-settings-readonly">
        {t('settings.readOnly', {
          days: String(current.termsDays),
          preDueDays: String(currentPreDueDays),
          channel: t(CHANNEL_KEY[currentDefaultChannel]),
        })}
      </p>
    );
  }
  return (
    <Card className="block p-4" aria-label={t('settings.title')} data-testid="reminder-settings">
      <div className="flex items-center gap-1.5">
        <p className="text-sm font-medium text-foreground">{t('settings.title')}</p>
        <InfoPopover
          label={t('settings.cadenceInfoLabel')}
          title={t(isGlobal ? 'intl.settings.cadenceInfoTitle' : 'settings.cadenceInfoTitle')}
          side="bottom"
          align="start"
        >
          {t(isGlobal ? 'intl.settings.cadenceInfoBody' : 'settings.cadenceInfoBody')}
        </InfoPopover>
      </div>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor="reminder-terms">{t('settings.terms')}</Label>
          <Input
            id="reminder-terms"
            className="w-28 max-md:min-h-11"
            type="number"
            inputMode="numeric"
            min={1}
            max={365}
            value={typedTerms}
            aria-invalid={!termsValid}
            onChange={(e) => setTerms(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="reminder-pre-due-days">{t('settings.preDueDays')}</Label>
          <Input
            id="reminder-pre-due-days"
            className="w-28 max-md:min-h-11"
            type="number"
            inputMode="numeric"
            min={1}
            max={14}
            value={typedPreDue}
            aria-invalid={!preDueValid}
            onChange={(e) => setPreDueDays(e.target.value)}
          />
        </div>
        <div className="space-y-2 pt-1">
          <div className="flex min-h-11 items-center justify-between gap-2 md:min-h-0">
            <Label htmlFor="reminder-enable-pre-due" className="text-sm">
              {t('settings.enablePreDue')}
            </Label>
            <Switch
              id="reminder-enable-pre-due"
              checked={activeEnablePreDue}
              onCheckedChange={(checked) => setEnablePreDue(checked)}
            />
          </div>
          <div className="flex min-h-11 items-center justify-between gap-2 md:min-h-0">
            <Label htmlFor="reminder-enable-due-day" className="text-sm">
              {t('settings.enableDueDay')}
            </Label>
            <Switch
              id="reminder-enable-due-day"
              checked={activeEnableDueDay}
              onCheckedChange={(checked) => setEnableDueDay(checked)}
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label>{t('settings.defaultChannel')}</Label>
          {isGlobal ? (
            <div className="flex min-h-11 items-center md:min-h-8" data-testid="reminder-settings-email-only">
              <Badge variant="secondary">{t('intl.settings.emailOnlyHint')}</Badge>
            </div>
          ) : (
            <SegmentedControl
              value={activeDefaultChannel}
              onValueChange={(value) => setDefaultChannel(value)}
              size="sm"
              aria-label={t('settings.defaultChannel')}
              data-testid="reminder-settings-channel"
            >
              <SegmentedControlItem value="email">{t('channels.email')}</SegmentedControlItem>
              <SegmentedControlItem value="zalo_oa">{t('channels.zalo_oa')}</SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <Label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
          <Checkbox checked={activeWeekly} onCheckedChange={(value) => setWeekly(value === true)} />
          {t('settings.weekly')}
        </Label>
        <Button
          size="sm"
          className="max-md:min-h-11"
          loading={save.isPending}
          disabled={!changed || !valid}
          onClick={() =>
            save.mutate({
              termsDays: days,
              weeklyItem: activeWeekly,
              preDueDays: preDueNum,
              enablePreDue: activeEnablePreDue,
              enableDueDay: activeEnableDueDay,
              defaultChannel: activeDefaultChannel,
            })
          }
          data-testid="reminder-settings-save"
        >
          {t('settings.save')}
        </Button>
      </div>
      <p className="mt-2 text-xs text-subtle-foreground">{t('settings.weeklyHint')}</p>
      {!termsValid && <ErrorText>{t('settings.termsInvalid')}</ErrorText>}
      {!preDueValid && <ErrorText>{t('settings.preDueDaysInvalid')}</ErrorText>}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </Card>
  );
}

// One customer's own terms and its pause, in its draft: members who may send write them, a viewer never sees the draft.
function CustomerSettings({ draft }: { draft: PaymentReminderDraft }) {
  const t = useTranslations('paymentReminders');
  const [terms, setTerms] = useState(draft.ownTermsDays === null ? '' : String(draft.ownTermsDays));
  // null: the date was not touched, so the pause is left as it is (a colleague may have set it since the draft opened).
  const [until, setUntil] = useState<string | null>(null);
  const save = useMutation(orpc.paymentReminders.customer.set.mutationOptions({ onSuccess: refreshReminders }));
  const days = terms.trim() === '' ? null : Number(terms);
  const valid = days === null || (Number.isInteger(days) && days >= 1 && days <= 365);
  // Only what the person changed is sent, so saving the terms never undoes a pause someone else set, and the other way round.
  const changes = { ...(days !== draft.ownTermsDays ? { termsDays: days } : {}), ...(until !== null ? { pausedUntil: until === '' ? null : until } : {}) };
  const changed = Object.keys(changes).length > 0;
  const id = `reminder-own-${draft.partyId}`;
  return (
    <DisclosureCard title={t('customer.title')} keepMounted className="mt-3 border-dashed">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-terms`}>{t('customer.terms')}</Label>
          <Input id={`${id}-terms`} className="max-md:min-h-11" type="number" inputMode="numeric" min={1} max={365} placeholder={String(draft.orgTermsDays)} value={terms} aria-invalid={!valid} onChange={(e) => setTerms(e.target.value)} />
          <p className="text-xs text-subtle-foreground">{t('customer.termsHint')}</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-pause`}>{t('customer.pauseUntil')}</Label>
          <DateInput id={`${id}-pause`} inputClassName="max-md:min-h-11" value={until ?? ''} onChange={setUntil} min={vietnamToday()} />
          <p className="text-xs text-subtle-foreground">{t('customer.pauseHint')}</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="max-md:min-h-11"
          loading={save.isPending}
          disabled={!valid || !changed || (until !== null && until !== '' && until < vietnamToday())}
          onClick={() => save.mutate({ partyId: draft.partyId, ...changes })}
          data-testid="reminder-customer-save"
        >
          {t('customer.save')}
        </Button>
        {save.isSuccess && (
          <span className="text-xs text-subtle-foreground" role="status" aria-live="polite">
            {t('settings.saved')}
          </span>
        )}
      </div>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </DisclosureCard>
  );
}

function PausedCustomers({ paused, currency, canEdit }: { paused: PausedCustomer[]; currency: string; canEdit: boolean }) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const resume = useMutation(orpc.paymentReminders.customer.set.mutationOptions({ onSuccess: refreshReminders }));
  if (paused.length === 0) return null;
  return (
    <section aria-label={t('paused.title', { count: paused.length })} data-testid="reminder-paused">
      <h2 className="text-sm font-medium text-muted-foreground">{t('paused.title', { count: paused.length })}</h2>
      <ul className="accounting-below-fold mt-2 divide-y rounded-xl border bg-card">
        {paused.map((c) => {
          const foreignText = c.foreignTotals.map((ft) => f.money(ft.amountDue, ft.currency)).join(' + ');
          const pausedTotal =
            c.allForeignAmounts && foreignText
              ? `${foreignText} (${t('bookedAmount', { amount: f.money(c.total, currency) })})`
              : c.hasForeignCurrency
                ? foreignText
                  ? `${f.money(c.total, currency)} (${t('includesForeign', { amount: foreignText })})`
                  : `${f.money(c.total, currency)} (${t('bookedShort')})`
                : f.money(c.total, currency);
          return (
            <li key={c.partyId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
              <div className="min-w-0">
                <p className="break-words text-foreground">{c.name}</p>
                <p className="mt-1 text-xs text-subtle-foreground">{t('paused.until', { date: f.date(c.pausedUntil), total: pausedTotal })}</p>
              </div>
              {canEdit && (
                <Button
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={resume.isPending && resume.variables?.partyId === c.partyId}
                  onClick={() => resume.mutate({ partyId: c.partyId, pausedUntil: null })}
                  aria-label={t('paused.resumeOf', { name: c.name })}
                >
                  {t('paused.resume')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {resume.error && <ErrorText>{errorMessage(resume.error)}</ErrorText>}
    </section>
  );
}

function CustomerTermsRow({
  item,
  orgTermsDays,
  canEdit,
  onCleared,
}: {
  item: CustomerCollectionSummary;
  orgTermsDays: number;
  canEdit: boolean;
  onCleared: () => void;
}) {
  const t = useTranslations('paymentReminders');
  const tc = useTranslations('common');
  const f = useFormat();
  const [editing, setEditing] = useState(false);
  const [terms, setTerms] = useState(String(item.termsDays));
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditing = () => {
    setEditing(false);
    requestAnimationFrame(() => editButtonRef.current?.focus());
  };

  const save = useMutation(
    orpc.paymentReminders.customer.set.mutationOptions({
      onSuccess: (_data, vars) => {
        if (vars.termsDays === null) {
          setEditing(false);
          onCleared();
        } else {
          closeEditing();
        }
        refreshReminders();
      },
    }),
  );
  const clear = useMutation(
    orpc.paymentReminders.customer.set.mutationOptions({
      onSuccess: () => {
        onCleared();
        refreshReminders();
      },
    }),
  );

  const days = terms.trim() === '' ? null : Number(terms);
  const valid = days === null || (Number.isInteger(days) && days >= 1 && days <= 365);
  const busy = save.isPending || clear.isPending;
  const inputId = `reminder-custom-terms-${item.partyId}`;

  return (
    <li className="px-4 py-3 text-sm" data-testid="reminder-custom-terms-row">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-foreground">{item.name}</p>
          <p className="mt-1 text-xs text-subtle-foreground">
            {t('customTerms.days', { days: item.termsDays, orgDays: orgTermsDays })}
            {item.paused && item.pausedUntil ? ` · ${t('customTerms.pausedUntil', { date: f.date(item.pausedUntil) })}` : ''}
          </p>
        </div>
        {canEdit && !editing && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={editButtonRef}
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              disabled={busy}
              aria-label={t('customTerms.editOf', { name: item.name })}
              onClick={() => {
                setTerms(String(item.termsDays));
                save.reset();
                clear.reset();
                setEditing(true);
              }}
            >
              {t('customTerms.edit')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              loading={clear.isPending}
              disabled={busy}
              aria-label={t('customTerms.clearOf', { name: item.name })}
              onClick={() => {
                save.reset();
                clear.mutate({ partyId: item.partyId, termsDays: null });
              }}
            >
              {t('customTerms.clear')}
            </Button>
          </div>
        )}
      </div>
      {canEdit && editing && (
        <form
          noValidate
          aria-label={t('customTerms.editFormOf', { name: item.name })}
          className="accounting-panel-reveal mt-3 space-y-2 rounded-lg border border-dashed p-3"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !busy) closeEditing();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || !valid || days === item.termsDays) return;
            save.mutate({ partyId: item.partyId, termsDays: days });
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor={inputId}>{t('customer.terms')}</Label>
              <Input
                {...fieldControl(inputId, { hint: true, error: !valid })}
                ref={inputRef}
                className="w-28 max-md:min-h-11"
                type="number"
                inputMode="numeric"
                min={1}
                max={365}
                placeholder={String(orgTermsDays)}
                value={terms}
                disabled={busy}
                onChange={(e) => {
                  setTerms(e.target.value);
                  save.reset();
                }}
              />
            </div>
            <Button type="submit" size="sm" className="max-md:min-h-11" loading={save.isPending} disabled={!valid || days === item.termsDays || clear.isPending}>
              {t('settings.save')}
            </Button>
            <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" disabled={busy} onClick={closeEditing}>
              {tc('cancel')}
            </Button>
          </div>
          <p id={fieldHintId(inputId)} className="text-xs text-subtle-foreground">
            {t('customer.termsHint')}
          </p>
          {!valid && <ErrorText id={fieldErrorId(inputId)}>{t('settings.termsInvalid')}</ErrorText>}
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        </form>
      )}
      {clear.error && (
        <div className="mt-2">
          <ErrorText>{errorMessage(clear.error)}</ErrorText>
        </div>
      )}
    </li>
  );
}

// Customers holding their own payment terms (#2544): visible and editable even when no invoice is currently overdue.
export function CustomerTermsSection({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('paymentReminders');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const customTerms = useQuery(orpc.paymentReminders.customer.list.queryOptions());
  if (customTerms.isPending) return null;
  if (customTerms.error) {
    return (
      <section aria-label={t('customTerms.title', { count: 0 })} data-testid="reminder-custom-terms">
        <ErrorText>{errorMessage(customTerms.error)}</ErrorText>
      </section>
    );
  }
  const { orgTermsDays, customers, more } = customTerms.data;
  if (customers.length === 0) return null;
  const focusHeading = () => requestAnimationFrame(() => headingRef.current?.focus());
  return (
    <section aria-label={t('customTerms.title', { count: customers.length })} data-testid="reminder-custom-terms">
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="rounded-sm text-sm font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {t('customTerms.title', { count: customers.length })}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('customTerms.subtitle', { days: orgTermsDays })}</p>
      <ul className="accounting-below-fold mt-2 divide-y rounded-xl border bg-card">
        {customers.map((c) => (
          <CustomerTermsRow key={c.partyId} item={c} orgTermsDays={orgTermsDays} canEdit={canEdit} onCleared={focusHeading} />
        ))}
      </ul>
      {more && <p className="mt-2 text-xs text-subtle-foreground">{t('customTerms.more')}</p>}
    </section>
  );
}

const CADENCE_STAGE_ORDER: readonly CadenceStage[] = ['upcoming_3d', 'overdue_7d', 'overdue_30d'];

const CADENCE_BADGE_VARIANT: Record<CadenceStage, 'brand' | 'warning' | 'destructive'> = {
  upcoming_3d: 'brand',
  overdue_7d: 'warning',
  overdue_30d: 'destructive',
};

// Stage-grouped Ly multi-stage cadence advisor card (#13047, Wave 28-1):
// Works 100% deterministically with AI off; 1-click "Prepare reminder proposal" opens drafts for human approval (never auto-sends).
export function CadenceAdvisorCard({
  summary,
  currency,
  canSend,
  isGlobal = false,
  onPrepareProposal,
}: {
  summary: CadenceSummary;
  currency: string;
  canSend: boolean;
  isGlobal?: boolean | undefined;
  onPrepareProposal: (partyIds: string[]) => void;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const ai = useAiAvailability('finance');
  const aiUnavailable = ai.status === 'off' || ai.status === 'budgetStop';

  if (summary.totalCount === 0) return null;

  return (
    <section aria-label={t('cadence.sectionLabel')} data-testid="reminder-cadence-advisor">
      <ProposalSurface proposed={!aiUnavailable} className="accounting-panel-reveal space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <CoworkerAttribution
              coworker="finance"
              source={aiUnavailable ? t('cadence.aiOffNote') : undefined}
            />
            <h2 className="break-words text-sm font-medium text-foreground">{t('cadence.title')}</h2>
            <p className="break-words text-xs text-subtle-foreground">{t('cadence.subtitle')}</p>
          </div>
          <p className="text-xs text-subtle-foreground">{t('cadence.humanApprovalNote')}</p>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {CADENCE_STAGE_ORDER.map((stage) => {
            const bucket = summary[stage];
            const stageTitle = t(`cadence.stages.${stage}.title`);
            return (
              <Card
                key={stage}
                className="flex min-w-0 flex-col justify-between gap-3 p-3.5"
                data-testid={`reminder-cadence-stage-${stage}`}
              >
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{stageTitle}</h3>
                    <Badge variant={CADENCE_BADGE_VARIANT[stage]} className="accounting-status-badge shrink-0">
                      {t(`cadence.stages.${stage}.badge`)}
                    </Badge>
                  </div>
                  <p className="break-words text-xs text-subtle-foreground">{t(`cadence.stages.${stage}.hint`)}</p>
                  {bucket.count === 0 ? (
                    <p className="text-xs text-subtle-foreground">{t('cadence.emptyStage')}</p>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t('stats.customersCount', { count: bucket.count })}
                        </span>
                        <MoneyText className="text-sm font-semibold text-foreground">{f.money(bucket.total, currency)}</MoneyText>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {bucket.recurringCount > 0 && (
                          <Badge variant="outline" data-testid={`reminder-cadence-recurring-${stage}`}>
                            {t('cadence.recurringCount', { count: bucket.recurringCount })}
                          </Badge>
                        )}
                        {!isGlobal && bucket.readySnippetCount > 0 && (
                          <Badge variant="secondary" data-testid={`reminder-cadence-snippet-${stage}`}>
                            {t('cadence.snippetCount', { count: bucket.readySnippetCount })}
                          </Badge>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {canSend && bucket.count > 0 && (
                  <Button
                    type="button"
                    variant={stage === 'overdue_30d' ? 'destructive' : 'outline'}
                    size="sm"
                    className="min-h-11 w-full"
                    aria-label={t('cadence.prepareAria', { stage: stageTitle, count: bucket.count })}
                    onClick={() => onPrepareProposal(bucket.partyIds)}
                    data-testid={`reminder-cadence-prepare-${stage}`}
                  >
                    {t('cadence.prepareButton')}
                  </Button>
                )}
              </Card>
            );
          })}
        </div>
      </ProposalSurface>
    </section>
  );
}

// Overdue aging bucket summary & deterministic client-side filter strip (#12110): keyboard accessible
// via StatCard button semantics (aria-pressed) with >= 44px mobile touch targets and exact decimal.js totals.
export function AgingBucketStrip({
  summary,
  currency,
  activeBucket,
  onSelect,
  truncated = false,
}: {
  summary: ReminderAgingSummary;
  currency: string;
  activeBucket: ReminderAgingBucketFilter;
  onSelect: (bucket: ReminderAgingBucketFilter) => void;
  truncated?: boolean;
}) {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  return (
    <section aria-label={t('aging.sectionLabel')} className="space-y-2" data-testid="reminder-aging-strip">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">{t('aging.title')}</h2>
        <p className="text-xs text-subtle-foreground">
          {t('aging.byOldestHint')}
          {truncated ? ` · ${t('aging.truncatedHint')}` : ''}
        </p>
      </div>
      <div
        role="group"
        aria-label={t('aging.filterLabel')}
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
      >
        <StatCard
          density="compact"
          label={t('aging.buckets.all')}
          value={<MoneyText>{f.money(summary.allOverdueTotal, currency)}</MoneyText>}
          hint={t('aging.overdueCount', { count: summary.allOverdueCount })}
          active={activeBucket === 'all'}
          onClick={() => onSelect('all')}
          className="accounting-card-hover"
          data-testid="reminder-aging-bucket-all"
        />
        {REMINDER_AGING_BUCKETS.map((bucket) => {
          const item = summary.buckets[bucket];
          return (
            <StatCard
              key={bucket}
              density="compact"
              label={t(`aging.buckets.${bucket}`)}
              value={<MoneyText>{f.money(item.total, currency)}</MoneyText>}
              hint={t('stats.customersCount', { count: item.count })}
              active={activeBucket === bucket}
              onClick={() => onSelect(bucket)}
              className="accounting-card-hover"
              data-testid={`reminder-aging-bucket-${bucket}`}
            />
          );
        })}
      </div>
    </section>
  );
}

export function PaymentRemindersPage() {
  const t = useTranslations('paymentReminders');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const entity = useChosenEntity();
  const list = useQuery({ ...orpc.paymentReminders.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const org = useQuery(orpc.org.get.queryOptions());
  // Guard against a stale cached org while switching org slugs: only apply the Global pack when org.data matches the current route slug.
  const orgMatchesSlug = slug === undefined || org.data?.slug === slug;
  const isGlobalOrg = Boolean(org.data && orgMatchesSlug && isGlobalPack(org.data));
  const canSend = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const [stageFilter, setStageFilter] = useState<ReminderStageFilter>('all');
  const [agingBucketFilter, setAgingBucketFilter] = useState<ReminderAgingBucketFilter>('all');
  const [channelFilter, setChannelFilter] = useState<ReminderChannelFilter>('all');
  const effectiveChannelFilter: ReminderChannelFilter = isGlobalOrg ? 'all' : channelFilter;
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  // Each opening of the review is a fresh one (its own key): reopening a customer whose reminder just went out starts a new draft, not the sent one.
  const [reviewing, setReviewing] = useState<{ ids: string[]; opened: number } | null>(null);
  const open = (ids: string[]) => setReviewing((r) => ({ ids, opened: (r?.opened ?? 0) + 1 }));
  const today = vietnamToday();

  const customers = useMemo(() => list.data?.customers ?? [], [list.data?.customers]);
  const currency = list.data?.currency ?? bookCurrency;
  const pausedCount = list.data?.paused.length ?? 0;

  const counts = useMemo(() => {
    if (list.data?.stageCounts) return list.data.stageCounts;
    const derived = { pre_due_3d: 0, due: 0, overdue: 0 };
    for (const c of customers) derived[resolveCustomerStage(c)] += 1;
    return derived;
  }, [customers, list.data?.stageCounts]);

  const overdueTotal = useMemo(
    () => sumMoneyStrings(customers.filter((c) => resolveCustomerStage(c) === 'overdue').map((c) => c.total)),
    [customers],
  );
  const agingSummary = useMemo(() => summarizeReminderAgingBuckets(customers), [customers]);
  const sentThisWeekCount = useMemo(
    () => customers.filter((c) => isRemindedWithinDays(c.lastReminder?.at, today, REMINDER_WEEK_DAYS)).length,
    [customers, today],
  );

  const visibleCustomers = useMemo(
    () => filterReminderCustomers(customers, { stage: stageFilter, channel: effectiveChannelFilter, agingBucket: agingBucketFilter, search }),
    [customers, stageFilter, effectiveChannelFilter, agingBucketFilter, search],
  );

  const selectedCustomers = useMemo(() => customers.filter((c) => checked.has(c.partyId)), [customers, checked]);
  const ids = useMemo(() => selectedCustomers.map((c) => c.partyId), [selectedCustomers]);
  const selectedTotal = useMemo(() => sumMoneyStrings(selectedCustomers.map((c) => c.total)), [selectedCustomers]);
  const selectedZaloCount = useMemo(
    () =>
      isGlobalOrg
        ? 0
        : selectedCustomers.filter((c) => c.zaloAvailable === true && (list.data?.defaultChannel === 'zalo_oa' || c.email === null)).length,
    [isGlobalOrg, selectedCustomers, list.data?.defaultChannel],
  );
  const selectedEmailCount = isGlobalOrg
    ? selectedCustomers.filter((c) => c.email !== null).length
    : selectedCustomers.length - selectedZaloCount;

  const visibleSelectedCount = useMemo(
    () => visibleCustomers.filter((c) => checked.has(c.partyId)).length,
    [visibleCustomers, checked],
  );
  const allVisible = visibleCustomers.length > 0 && visibleSelectedCount === visibleCustomers.length;
  const hasActiveFilters = stageFilter !== 'all' || agingBucketFilter !== 'all' || effectiveChannelFilter !== 'all' || search.trim().length > 0;

  const handleStageChange = (nextStage: ReminderStageFilter) => {
    setStageFilter(nextStage);
    if (nextStage === 'pre_due_3d' || nextStage === 'due') {
      setAgingBucketFilter('all');
    }
  };

  const handleAgingBucketChange = (bucket: ReminderAgingBucketFilter) => {
    if (bucket === 'all') {
      setAgingBucketFilter('all');
      return;
    }
    const next = agingBucketFilter === bucket ? 'all' : bucket;
    setAgingBucketFilter(next);
    if (next !== 'all' && stageFilter !== 'all' && stageFilter !== 'overdue') {
      setStageFilter('overdue');
    }
  };

  const handleExportCsv = () => {
    if (visibleCustomers.length === 0) return;
    try {
      const csv = buildPaymentRemindersCsv({
        customers: visibleCustomers,
        currency,
        today,
        defaultChannel: isGlobalOrg ? 'email' : list.data?.defaultChannel,
        isGlobal: isGlobalOrg,
        headers: {
          customerName: t('exportCsv.headers.customerName'),
          customerId: t('exportCsv.headers.customerId'),
          email: t('exportCsv.headers.email'),
          stage: t('exportCsv.headers.stage'),
          agingBucket: t('exportCsv.headers.agingBucket'),
          invoiceCount: t('exportCsv.headers.invoiceCount'),
          daysOverdue: t('exportCsv.headers.daysOverdue'),
          overdueAmount: t('exportCsv.headers.overdueAmount'),
          reminderAndUninvoicedBalance: t('exportCsv.headers.reminderAndUninvoicedBalance'),
          currency: t('exportCsv.headers.currency'),
          defaultChannel: t('exportCsv.headers.defaultChannel'),
          lastRemindedDate: t('exportCsv.headers.lastRemindedDate'),
          status: t('exportCsv.headers.status'),
        },
        labels: {
          stages: {
            pre_due_3d: t('stages.pre_due_3d'),
            due: t('stages.due'),
            overdue: t('stages.overdue'),
          },
          buckets: {
            '1_30d': t('aging.buckets.1_30d'),
            '31_60d': t('aging.buckets.31_60d'),
            '61_90d': t('aging.buckets.61_90d'),
            over_90d: t('aging.buckets.over_90d'),
          },
          channels: {
            email: t('exportCsv.channels.email'),
            zalo_oa: t('exportCsv.channels.zalo_oa'),
            none: t('exportCsv.channels.none'),
          },
          statuses: {
            ready: t('exportCsv.statuses.ready'),
            repeat_guard: t('exportCsv.statuses.repeat_guard'),
          },
        },
      });
      const filename = paymentRemindersCsvFilename(
        today,
        { stage: stageFilter, agingBucket: agingBucketFilter, channel: effectiveChannelFilter },
        org.data?.slug,
      );
      if (downloadPaymentRemindersCsv(filename, csv)) {
        toast(
          t(list.data?.more ? 'exportCsv.doneTruncated' : 'exportCsv.done', { count: visibleCustomers.length }),
          'success',
        );
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const toggle = (id: string, value: boolean) =>
    setChecked((s) => {
      const next = new Set(s);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });

  const toggleAllVisible = (value: boolean) =>
    setChecked((s) => {
      const next = new Set(s);
      for (const c of visibleCustomers) {
        if (value) next.add(c.partyId);
        else next.delete(c.partyId);
      }
      return next;
    });

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t(isGlobalOrg ? 'intl.subtitle' : 'subtitle')}
        info={t('infoBody')}
        infoLabel={t('infoLabel')}
        actions={
          customers.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                disabled={visibleCustomers.length === 0}
                onClick={handleExportCsv}
                data-testid="reminder-export-csv"
              >
                {t('exportCsv.button')}
              </Button>
              {canSend && (
                <Button className="max-md:min-h-11" disabled={ids.length === 0} onClick={() => open(ids)} data-testid="reminder-compose-header">
                  {t('composeSelected', { count: ids.length })}
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      {list.isPending ? (
        <StatStrip columns={4} data-testid="reminder-stat-strip-skeleton">
          {[0, 1, 2, 3].map((i) => (
            <CardSkeleton key={i} className="min-h-[84px]" />
          ))}
        </StatStrip>
      ) : list.data ? (
        <StatStrip columns={4} data-testid="reminder-stat-strip">
          <StatCard
            density="compact"
            label={t('stats.preDue')}
            value={t('stats.customersCount', { count: counts.pre_due_3d })}
            active={stageFilter === 'pre_due_3d'}
            onClick={() => handleStageChange(stageFilter === 'pre_due_3d' ? 'all' : 'pre_due_3d')}
            className="accounting-card-hover"
          />
          <StatCard
            density="compact"
            label={t('stats.due')}
            value={t('stats.customersCount', { count: counts.due })}
            active={stageFilter === 'due'}
            onClick={() => handleStageChange(stageFilter === 'due' ? 'all' : 'due')}
            className="accounting-card-hover"
          />
          <StatCard
            density="compact"
            label={t('stats.overdue')}
            value={<MoneyText>{f.money(overdueTotal, currency)}</MoneyText>}
            hint={t('stats.customersCount', { count: counts.overdue })}
            active={stageFilter === 'overdue'}
            onClick={() => handleStageChange(stageFilter === 'overdue' ? 'all' : 'overdue')}
            className="accounting-card-hover"
          />
          <StatCard
            density="compact"
            label={t('stats.sentThisWeek')}
            value={t('stats.customersCount', { count: sentThisWeekCount })}
            hint={pausedCount > 0 ? t('stats.pausedHint', { count: pausedCount }) : undefined}
          />
        </StatStrip>
      ) : null}

      <SettingsCard canManage={org.data?.role === 'owner' || org.data?.role === 'admin'} isGlobal={isGlobalOrg} />

      {list.isPending ? (
        // Aging bucket strip, filter bar, and stacked 8-column table near the heights they load into.
        <div className="space-y-4" data-testid="payment-reminders-skeleton">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {[0, 1, 2, 3, 4].map((i) => (
              <CardSkeleton key={i} className="min-h-[84px]" />
            ))}
          </div>
          <Skeleton className="h-[104px] w-full rounded-xl sm:h-[52px]" />
          <TableSkeleton columns={8} rows={5} rowClassName="min-h-15 py-2" />
        </div>
      ) : list.error ? (
        <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
      ) : customers.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint', { days: String(list.data?.termsDays ?? 30) })} />
      ) : (
        <div className="space-y-4">
          <p className="sr-only" role="status" aria-live="polite" data-testid="payment-reminders-live-status">
            {t('stats.customersCount', { count: visibleCustomers.length })}
          </p>
          {list.data?.cadenceSummary && (
            <CadenceAdvisorCard
              summary={list.data.cadenceSummary}
              currency={currency}
              canSend={canSend}
              isGlobal={isGlobalOrg}
              onPrepareProposal={(partyIds) => open(partyIds)}
            />
          )}
          <AgingBucketStrip
            summary={agingSummary}
            currency={currency}
            activeBucket={agingBucketFilter}
            onSelect={handleAgingBucketChange}
            truncated={list.data?.more === true}
          />

          <FilterBar
            search={
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('filters.searchPlaceholder')}
                aria-label={t('filters.searchLabel')}
                className="w-full max-md:min-h-11 sm:w-64"
                data-testid="reminder-search"
              />
            }
            filters={
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                  value={stageFilter}
                  onValueChange={(value) => handleStageChange(value)}
                  size="sm"
                  aria-label={t('filters.stageLabel')}
                  data-testid="reminder-stage-tabs"
                >
                  <SegmentedControlItem value="all">
                    {t('stages.all')} ({customers.length})
                  </SegmentedControlItem>
                  <SegmentedControlItem value="pre_due_3d">
                    {t('stages.pre_due_3d')} ({counts.pre_due_3d})
                  </SegmentedControlItem>
                  <SegmentedControlItem value="due">
                    {t('stages.due')} ({counts.due})
                  </SegmentedControlItem>
                  <SegmentedControlItem value="overdue">
                    {t('stages.overdue')} ({counts.overdue})
                  </SegmentedControlItem>
                </SegmentedControl>
                {!isGlobalOrg && (
                  <SegmentedControl
                    value={channelFilter}
                    onValueChange={(value) => setChannelFilter(value)}
                    size="sm"
                    aria-label={t('filters.channelLabel')}
                    data-testid="reminder-channel-filter"
                  >
                    <SegmentedControlItem value="all">{t('channels.all')}</SegmentedControlItem>
                    <SegmentedControlItem value="email">{t('channels.email')}</SegmentedControlItem>
                    <SegmentedControlItem value="zalo_oa">{t('channels.zalo_oa')}</SegmentedControlItem>
                  </SegmentedControl>
                )}
              </div>
            }
            hasActiveFilters={hasActiveFilters}
            onClearAll={() => {
              setStageFilter('all');
              setAgingBucketFilter('all');
              setChannelFilter('all');
              setSearch('');
            }}
            clearLabel={t('filters.clear')}
          />

          {visibleCustomers.length === 0 ? (
            <Empty title={t('filters.emptyFiltered')} compact />
          ) : (
            <>
              <Label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm md:min-h-0">
                <Checkbox
                  checked={allVisible}
                  indeterminate={visibleSelectedCount > 0 && !allVisible}
                  onCheckedChange={(value) => toggleAllVisible(value === true)}
                  aria-label={t('selectAll')}
                />
                <span className="text-muted-foreground">{t('selectAll')}</span>
              </Label>
              <div className="accounting-table-region accounting-stacked-cv">
                <DataTable head={['', t('columns.customer'), t('columns.invoices'), t('columns.overdue'), t('columns.level'), t('columns.owed'), t('columns.last'), '']} numeric={[2, 3, 5]} stacked>
                  {visibleCustomers.map((c) => (
                    <Row
                      key={c.partyId}
                      customer={c}
                      currency={currency}
                      today={today}
                      isGlobal={isGlobalOrg}
                      checked={checked.has(c.partyId)}
                      onCheck={(value) => toggle(c.partyId, value)}
                      onOpen={() => open([c.partyId])}
                    />
                  ))}
                </DataTable>
              </div>
            </>
          )}
          {list.data?.more && <p className="text-xs text-subtle-foreground">{t('more')}</p>}
          <div className="flex items-center gap-1.5 text-xs text-subtle-foreground">
            <p>{t('termsNote', { days: String(list.data?.termsDays ?? 30) })}</p>
            <InfoPopover label={`${t('title')} (${list.data?.termsDays ?? 30})`} side="top" align="start">
              {t('termsNoteInfo', { days: String(list.data?.termsDays ?? 30) })}
            </InfoPopover>
          </div>
        </div>
      )}

      {list.data && <PausedCustomers paused={list.data.paused} currency={currency} canEdit={canSend} />}
      <CustomerTermsSection canEdit={canSend} />

      {canSend && ids.length > 0 && (
        <StickyActionBar
          data-testid="reminder-batch-dock"
          status={
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{t('batch.selected', { count: ids.length })}</span>
              <span>·</span>
              <MoneyText className="font-semibold text-foreground">{f.money(selectedTotal, currency)}</MoneyText>
              <span>·</span>
              <span>
                {isGlobalOrg
                  ? t('intl.batch.emailOnly', { count: String(selectedEmailCount) })
                  : t('batch.channelSplit', { email: String(selectedEmailCount), zalo: String(selectedZaloCount) })}
              </span>
            </div>
          }
          actions={
            <>
              <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setChecked(new Set())}>
                {t('batch.clear')}
              </Button>
              <Button size="sm" className="max-md:min-h-11" onClick={() => open(ids)} data-testid="reminder-compose-selected">
                {t('composeSelected', { count: ids.length })}
              </Button>
            </>
          }
        />
      )}

      {reviewing && canSend && (
        <Review
          key={`${reviewing.opened}:${entity.legalEntityId ?? ''}`}
          ids={reviewing.ids}
          legalEntityId={entity.legalEntityId}
          isGlobal={isGlobalOrg}
          onClose={() => setReviewing(null)}
        />
      )}
    </PageCanvas>
  );
}
