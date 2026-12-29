// SPDX-License-Identifier: AGPL-3.0-only
// Direct "+ Create quote" modal from the org-wide /quotes workspace (#13863).
// Reuses PartyPicker (inline customer search + create) and existing Runtime.execute() commands
// (`crm.deals.create` and `crm.quotes.save`) with zero hidden side effects, zero DB migrations,
// and partial-failure protection so retrying after a failed quote save never duplicates a deal.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  DEAL_TITLE_MAX,
  QUOTE_TEXT_MAX,
  zBaseCurrency,
  type Deal,
  type PartyChoice,
  type Quote,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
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
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { PartyPicker, refreshDeals } from './deal-form.tsx';
import { refreshQuoteQueries } from './quote-send.tsx';
import { ErrorText, Field, focusFirstInvalid, useFieldErrors } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type DealLinkMode = 'existing' | 'new';
type FormField = 'party' | 'deal' | 'dealTitle' | 'confirmNewDeal';

export interface QuoteCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  orgBaseCurrency: string;
  onCreated: (quote: Quote) => void;
}

class QuoteAfterDealError extends Error {
  readonly deal: Deal;
  readonly causeError: unknown;

  constructor(deal: Deal, causeError: unknown) {
    super(errorMessage(causeError));
    this.name = 'QuoteAfterDealError';
    this.deal = deal;
    this.causeError = causeError;
  }
}

function QuoteCreateDialogBody({
  slug,
  orgBaseCurrency,
  onCreated,
  onClose,
  onBusyChange,
}: {
  slug: string;
  orgBaseCurrency: string;
  onCreated: (quote: Quote) => void;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();
  const formRef = useRef<HTMLFormElement>(null);

  const [party, setParty] = useState<PartyChoice | null>(null);
  const [pickedMode, setPickedMode] = useState<DealLinkMode | null>(null);
  const [pickedDealId, setPickedDealId] = useState<string | null>(null);
  const [dealTitle, setDealTitle] = useState('');
  const [dealTitleEdited, setDealTitleEdited] = useState(false);
  const [confirmNewDeal, setConfirmNewDeal] = useState(false);
  const [currencyOverride, setCurrencyOverride] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [partialDeal, setPartialDeal] = useState<Deal | null>(null);

  const partyDealsQuery = useQuery({
    ...orpc.crm.deals.byParty.queryOptions({
      input: { partyId: party?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: party !== null,
    retry: false,
  });

  const availableDeals = useMemo(() => {
    const serverDeals = partyDealsQuery.data ?? [];
    if (!partialDeal || !party || partialDeal.partyId !== party.id) {
      return serverDeals;
    }
    if (serverDeals.some((d) => d.id === partialDeal.id)) {
      return serverDeals;
    }
    return [partialDeal, ...serverDeals];
  }, [partialDeal, party, partyDealsQuery.data]);

  const openDeals = useMemo(
    () => availableDeals.filter((d) => d.stageKind === 'open'),
    [availableDeals],
  );
  const closedDeals = useMemo(
    () => availableDeals.filter((d) => d.stageKind !== 'open'),
    [availableDeals],
  );

  const dealsLoading = party !== null && partyDealsQuery.isPending && availableDeals.length === 0;
  const effectiveMode: DealLinkMode =
    pickedMode === 'new'
      ? 'new'
      : pickedMode === 'existing' && availableDeals.length > 0
        ? 'existing'
        : openDeals.length > 0
          ? 'existing'
          : 'new';

  const selectedDeal = useMemo(() => {
    if (pickedDealId) {
      const match = availableDeals.find((d) => d.id === pickedDealId);
      if (match) return match;
    }
    return openDeals[0] ?? closedDeals[0] ?? null;
  }, [availableDeals, closedDeals, openDeals, pickedDealId]);

  const defaultDealTitle = party
    ? t('directCreate.defaultDealTitle', { customer: party.name }).slice(0, DEAL_TITLE_MAX)
    : '';
  const effectiveDealTitle = dealTitleEdited ? dealTitle : defaultDealTitle;

  const fallbackCurrency = orgBaseCurrency.trim().toUpperCase() || 'VND';
  const rawCurrency =
    currencyOverride ??
    (effectiveMode === 'existing' ? selectedDeal?.currency : null) ??
    fallbackCurrency;
  const effectiveCurrency = rawCurrency.trim().toUpperCase() || fallbackCurrency;
  const currencyOptions = useMemo(() => {
    const known = Object.keys(CURRENCY_MINOR_UNITS);
    return known.includes(effectiveCurrency) ? known : [effectiveCurrency, ...known];
  }, [effectiveCurrency]);

  const fields = useFieldErrors<FormField>((field) => {
    if (field === 'party') return party ? null : t('directCreate.customerRequired');
    if (field === 'deal') {
      return effectiveMode === 'existing' && !selectedDeal
        ? t('directCreate.dealRequired')
        : null;
    }
    if (field === 'dealTitle') {
      return effectiveMode === 'new' && !effectiveDealTitle.trim()
        ? t('directCreate.dealTitleRequired')
        : null;
    }
    if (field === 'confirmNewDeal') {
      return effectiveMode === 'new' && !confirmNewDeal
        ? t('directCreate.confirmNewDealRequired')
        : null;
    }
    return null;
  });

  const createMutation = useMutation({
    mutationFn: async (vars: {
      mode: DealLinkMode;
      partyId: string;
      existingDealId: string | null;
      newDealTitle: string;
      currency: string;
      notes: string;
    }): Promise<{ quote: Quote; createdDeal: boolean }> => {
      const parsedCurrency = zBaseCurrency.safeParse(vars.currency);
      const validCurrency = parsedCurrency.success ? parsedCurrency.data : undefined;

      if (vars.mode === 'existing') {
        const quote = await client.crm.quotes.save({
          dealId: vars.existingDealId as string,
          ...(validCurrency ? { currency: validCurrency } : {}),
          ...(vars.notes ? { notes: vars.notes } : {}),
          lines: [],
        });
        return { quote, createdDeal: false };
      }

      const deal = await client.crm.deals.create({
        partyId: vars.partyId,
        title: vars.newDealTitle,
        amount: '0',
        ...(validCurrency ? { currency: validCurrency } : {}),
        expectedClose: null,
      });
      refreshDeals();

      try {
        const quote = await client.crm.quotes.save({
          dealId: deal.id,
          ...(validCurrency ? { currency: validCurrency } : {}),
          ...(vars.notes ? { notes: vars.notes } : {}),
          lines: [],
        });
        return { quote, createdDeal: true };
      } catch (err) {
        throw new QuoteAfterDealError(deal, err);
      }
    },
    onMutate: () => {
      onBusyChange(true);
    },
    onSettled: () => {
      onBusyChange(false);
    },
    onSuccess: ({ quote }) => {
      refreshQuoteQueries();
      onClose();
      onCreated(quote);
    },
    onError: (err) => {
      if (err instanceof QuoteAfterDealError) {
        // Switch immediately to the newly created deal so retrying calls only crm.quotes.save.
        setPartialDeal(err.deal);
        setPickedMode('existing');
        setPickedDealId(err.deal.id);
        setConfirmNewDeal(false);
      }
    },
  });

  const handlePickParty = (next: PartyChoice | null) => {
    setParty(next);
    setPickedMode(null);
    setPickedDealId(null);
    setDealTitle('');
    setDealTitleEdited(false);
    setConfirmNewDeal(false);
    setCurrencyOverride(null);
    setPartialDeal(null);
    createMutation.reset();
    fields.reset();
  };

  const handleSelectMode = (mode: DealLinkMode) => {
    setPickedMode(mode);
    setConfirmNewDeal(false);
    setCurrencyOverride(null);
    fields.edit('deal');
    fields.edit('dealTitle');
    fields.edit('confirmNewDeal');
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (createMutation.isPending || dealsLoading || dealsLoadFailed) return;
    const toCheck: FormField[] =
      effectiveMode === 'existing'
        ? ['party', 'deal']
        : ['party', 'dealTitle', 'confirmNewDeal'];
    if (!fields.checkAll(toCheck) || !party) {
      if (formRef.current) focusFirstInvalid(formRef.current);
      return;
    }
    createMutation.mutate({
      mode: effectiveMode,
      partyId: party.id,
      existingDealId: effectiveMode === 'existing' ? (selectedDeal?.id ?? null) : null,
      newDealTitle: effectiveDealTitle.trim(),
      currency: effectiveCurrency,
      notes: notes.trim(),
    });
  };

  const displayError =
    createMutation.error instanceof QuoteAfterDealError
      ? createMutation.error.causeError
      : createMutation.error;

  const dealCurrencyMismatch =
    effectiveMode === 'existing' &&
    selectedDeal !== null &&
    selectedDeal.currency.trim().toUpperCase() !== effectiveCurrency;

  const activePartialDeal =
    partialDeal !== null && party !== null && partialDeal.partyId === party.id
      ? partialDeal
      : null;
  const dealsLoadFailed = party !== null && partyDealsQuery.isError && availableDeals.length === 0;
  const isRetryingPartialDeal =
    activePartialDeal !== null &&
    effectiveMode === 'existing' &&
    selectedDeal?.id === activePartialDeal.id;

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      noValidate
      className="space-y-4"
      data-testid="quote-create-form"
    >
      <Field
        label={t('directCreate.customerLabel')}
        hint={t('directCreate.customerHint')}
        error={fields.of('party')}
      >
        {(c) => (
          <PartyPicker
            value={party}
            locked={false}
            allowClear
            invalid={Boolean(fields.of('party'))}
            describedBy={c['aria-describedby']}
            label={t('directCreate.customerLabel')}
            searchPlaceholder={t('directCreate.customerSearch')}
            resultsLabel={t('directCreate.customerResults')}
            changeLabel={t('directCreate.customerChange')}
            clearLabel={t('directCreate.customerClear')}
            testIdPrefix="quote-create-party"
            onPick={handlePickParty}
          />
        )}
      </Field>

      {party !== null && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {t('directCreate.dealSectionLabel')}
            </span>
            {availableDeals.length > 0 && (
              <Badge variant="outline" className="tabular-nums">
                {t('directCreate.existingDealsCount', { count: String(availableDeals.length) })}
              </Badge>
            )}
          </div>

          {dealsLoading ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t('directCreate.loadingDeals')}
            </p>
          ) : (
            <>
              {partyDealsQuery.isError && availableDeals.length === 0 && (
                <div role="alert" className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
                  <p>{t('directCreate.dealsLoadError')}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void partyDealsQuery.refetch()}
                  >
                    {t('workspace.retry')}
                  </Button>
                </div>
              )}

              <div
                role="group"
                aria-label={t('directCreate.dealModeLabel')}
                className="flex flex-wrap gap-2"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={effectiveMode === 'existing' ? 'default' : 'outline'}
                  aria-pressed={effectiveMode === 'existing'}
                  disabled={availableDeals.length === 0 || createMutation.isPending}
                  className={cn('shrink-0', PHONE_TARGET)}
                  onClick={() => handleSelectMode('existing')}
                  data-testid="quote-create-mode-existing"
                >
                  {t('directCreate.modeExisting')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={effectiveMode === 'new' ? 'default' : 'outline'}
                  aria-pressed={effectiveMode === 'new'}
                  disabled={createMutation.isPending || activePartialDeal !== null}
                  className={cn('shrink-0', PHONE_TARGET)}
                  onClick={() => handleSelectMode('new')}
                  data-testid="quote-create-mode-new"
                >
                  {t('directCreate.modeNew')}
                </Button>
              </div>

              {effectiveMode === 'existing' ? (
                <Field label={t('directCreate.selectDealLabel')} error={fields.of('deal')}>
                  {(c) => (
                    <NativeSelect
                      {...c}
                      className={`w-full ${PHONE_TARGET}`}
                      value={selectedDeal?.id ?? ''}
                      disabled={createMutation.isPending}
                      onChange={(e) => {
                        setPickedDealId(e.target.value || null);
                        setCurrencyOverride(null);
                        fields.edit('deal');
                      }}
                      data-testid="quote-create-deal-select"
                    >
                      {openDeals.length > 0 && (
                        <optgroup label={t('directCreate.openDealsGroup')}>
                          {openDeals.map((deal) => (
                            <option key={deal.id} value={deal.id}>
                              {`${deal.title} (${formatMoney(deal.amount, locale, deal.currency)})`}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {closedDeals.length > 0 && (
                        <optgroup label={t('directCreate.closedDealsGroup')}>
                          {closedDeals.map((deal) => (
                            <option key={deal.id} value={deal.id}>
                              {`${deal.title} (${formatMoney(deal.amount, locale, deal.currency)})`}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </NativeSelect>
                  )}
                </Field>
              ) : (
                <div className="space-y-3" data-testid="quote-create-new-deal-fields">
                  {openDeals.length === 0 && !partyDealsQuery.isError && (
                    <p className="text-xs text-muted-foreground" role="status">
                      {t('directCreate.noOpenDealsHint')}
                    </p>
                  )}
                  <Field label={t('directCreate.dealTitleLabel')} error={fields.of('dealTitle')}>
                    {(c) => (
                      <Input
                        {...c}
                        maxLength={DEAL_TITLE_MAX}
                        value={effectiveDealTitle}
                        disabled={createMutation.isPending}
                        onChange={(e) => {
                          setDealTitleEdited(true);
                          setDealTitle(e.target.value);
                          fields.edit('dealTitle');
                        }}
                        data-testid="quote-create-deal-title"
                      />
                    )}
                  </Field>
                  <div
                    role="status"
                    className="rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                    data-testid="quote-create-new-deal-notice"
                  >
                    {t('directCreate.newDealDisclosure', {
                      title: effectiveDealTitle.trim() || defaultDealTitle,
                      amount: formatMoney('0', locale, effectiveCurrency),
                    })}
                  </div>
                  <div className="space-y-1">
                    <div className={cn('flex items-start gap-2.5', PHONE_TARGET)}>
                      <Checkbox
                        id="quote-create-confirm-deal"
                        checked={confirmNewDeal}
                        disabled={createMutation.isPending}
                        aria-invalid={Boolean(fields.of('confirmNewDeal')) || undefined}
                        aria-describedby={fields.of('confirmNewDeal') ? 'quote-create-confirm-deal-error' : undefined}
                        onCheckedChange={(checked) => {
                          setConfirmNewDeal(checked === true);
                          fields.edit('confirmNewDeal');
                        }}
                        data-testid="quote-create-confirm-new-deal"
                        className="mt-0.5"
                      />
                      <label
                        htmlFor="quote-create-confirm-deal"
                        className="cursor-pointer text-xs leading-5 text-foreground"
                      >
                        {t('directCreate.confirmNewDealLabel')}
                      </label>
                    </div>
                    {fields.of('confirmNewDeal') && (
                      <p
                        id="quote-create-confirm-deal-error"
                        className="text-xs font-medium text-destructive"
                      >
                        {fields.of('confirmNewDeal')}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {activePartialDeal && (
        <div
          role="alert"
          data-testid="quote-create-partial-deal-notice"
          className="space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
        >
          <p>{t('directCreate.partialDealCreated', { title: activePartialDeal.title })}</p>
          <Link
            to="/$slug/deals/$dealId"
            params={{ slug, dealId: activePartialDeal.id }}
            search={{ tab: 'quotes' }}
            className={cn(
              'inline-flex items-center rounded-sm font-medium text-link underline outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
              PHONE_TARGET,
            )}
          >
            {t('directCreate.openCreatedDeal')}
          </Link>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('directCreate.currencyLabel')}>
          {(c) => (
            <NativeSelect
              {...c}
              className={`w-full ${PHONE_TARGET}`}
              value={effectiveCurrency}
              disabled={createMutation.isPending}
              onChange={(e) => setCurrencyOverride(e.target.value || null)}
              data-testid="quote-create-currency"
            >
              {currencyOptions.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        {dealCurrencyMismatch && selectedDeal && (
          <p className="self-end pb-1 text-xs text-muted-foreground" role="status">
            {t('directCreate.currencyDiffersHint', {
              dealCurrency: selectedDeal.currency,
              quoteCurrency: effectiveCurrency,
            })}
          </p>
        )}
      </div>

      <Field label={t('directCreate.notesLabel')}>
        {(c) => (
          <Textarea
            {...c}
            rows={2}
            maxLength={QUOTE_TEXT_MAX}
            placeholder={t('directCreate.notesPlaceholder')}
            value={notes}
            disabled={createMutation.isPending}
            onChange={(e) => setNotes(e.target.value)}
            data-testid="quote-create-notes"
          />
        )}
      </Field>

      {displayError && <ErrorText>{errorMessage(displayError)}</ErrorText>}

      <DialogFooter className="border-t border-border/60 pt-3">
        <Button
          type="button"
          variant="ghost"
          className={PHONE_TARGET}
          disabled={createMutation.isPending}
          onClick={onClose}
        >
          {t('directCreate.cancel')}
        </Button>
        <Button
          type="submit"
          className={PHONE_TARGET}
          loading={createMutation.isPending}
          disabled={createMutation.isPending || dealsLoading || dealsLoadFailed}
          data-testid="quote-create-submit"
        >
          {isRetryingPartialDeal
            ? t('directCreate.retryQuoteButton')
            : effectiveMode === 'new' && party !== null
              ? t('directCreate.submitWithNewDeal')
              : t('directCreate.submitExisting')}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function QuoteCreateDialog({
  open,
  onOpenChange,
  slug,
  orgBaseCurrency,
  onCreated,
}: QuoteCreateDialogProps) {
  const t = useTranslations('quotes');
  const common = useTranslations('common');
  const [busy, setBusy] = useState(false);

  const handleOpenChange = (next: boolean) => {
    if (!next && busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={handleOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-lg"
        data-testid="quote-create-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('directCreate.title')}</DialogTitle>
          <DialogDescription>{t('directCreate.description')}</DialogDescription>
        </DialogHeader>
        {open && (
          <QuoteCreateDialogBody
            slug={slug}
            orgBaseCurrency={orgBaseCurrency}
            onCreated={onCreated}
            onClose={() => onOpenChange(false)}
            onBusyChange={setBusy}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
