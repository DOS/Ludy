import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, isInternationalRegime, vietnamToday, type AccountingRegime, type FixedAsset, type FixedAssetDisposal, type UnregisteredAsset } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { AmountInput } from '../components/amount-input.tsx';
import { DateInput } from '../components/date-input.tsx';
import { DuplicateHint, FormPanel } from '../components/form-panel.tsx';
import {
  CAPITALIZATION_GUARD_ANCHOR_ID,
  CapitalizationGuardPanel,
  isAuthorizedForReclassification,
  type CapitalizationAssetPrefill,
} from '../components/finance/capitalization-guard-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DataTable, Empty, ErrorText, FieldError, fieldControl, fieldErrorId, focusFirstInvalid, LoadError, MoneyText, PageCanvas, PageHeader, TableSkeleton, useFieldErrors } from '../components/ui.tsx';
import { normalizeOrgCurrency, useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { groupAmount } from '../lib/amount-input.ts';
import { showDecimal } from '../lib/decimal-input.ts';
import { apiFetch, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import {
  canEnterFromLine,
  countFixedAssetsByStatus,
  countUnregisteredByKind,
  defaultAccounts,
  defaultKindForTab,
  filterFixedAssets,
  findDuplicateAsset,
  FIXED_ASSET_FORM_FIELDS,
  FIXED_ASSET_STATUS_FILTERS,
  fixedAssetFieldProblem,
  fixedAssetInput,
  formFromUnregistered,
  isFixedAssetDisposalPending,
  isFixedAssetFullyDepreciated,
  matchesFixedAssetStatus,
  monthLabel,
  previousMonth,
  recentMonths,
  summarizeFixedAssets,
  type FixedAssetForm,
  type FixedAssetFormProblem,
  type FixedAssetKind,
  type FixedAssetStatusFilter,
  type FixedAssetTabFilter,
} from '../lib/fixed-assets.ts';
import {
  buildDepreciationPreflightWorkpaperCsv,
  buildFixedAssetsCsv,
  depreciationPreflightCsvFilename,
  downloadFixedAssetsCsv,
  fixedAssetsCsvFilename,
} from '../lib/fixed-assets-csv.ts';
import { CoworkerAttribution } from '../components/proposal-surface.tsx';
import { toast } from '../lib/toast.ts';
import { canEnterVoucher, minorUnitsOf, reformatVoucherLineAmount } from '../lib/vouchers.ts';

// The register of fixed assets and prepaid costs (#919): every entry with what it posted and what is left. Owners,
// admins and members add an entry and stop one early, and ask for a month's depreciation, which the kernel builds
// from the register as a general journal voucher that an owner or admin approves in the Inbox (R3, four-eyes, fresh
// MFA).

const FORM_MONTH = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;

export function AssetFormPanel({
  onClose,
  line,
  prefill = null,
  initialKind = 'fixed_asset',
  isGlobalOrg = false,
  regime,
  bookCurrency: bookCurrencyProp,
}: {
  onClose: () => void;
  line: UnregisteredAsset | null;
  prefill?: CapitalizationAssetPrefill | null | undefined;
  initialKind?: FixedAssetKind;
  isGlobalOrg?: boolean | undefined;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
}) {
  const root = useTranslations();
  const t = useTranslations('fixedAssets');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const orgCurrency = useOrgCurrency();
  const bookCurrency = bookCurrencyProp ?? orgCurrency;
  const decimalCurrency = minorUnitsOf(bookCurrency) > 0;
  // Entered in the register of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  // From a purchase line the register does not know (#6641) the line fills the form; the person gives the months of use.
  // From the TT45 Capitalization Guard (#10817) the prefill fills editable asset fields after creating the voucher proposal.
  const [form, setForm] = useState<FixedAssetForm>(() =>
    line
      ? formFromUnregistered(line, regime, { currency: bookCurrency, locale })
      : prefill
        ? {
            kind: prefill.kind,
            name: prefill.name,
            cost: decimalCurrency ? showDecimal(prefill.cost, locale) : prefill.cost,
            costLocale: locale,
            assetAccount: prefill.assetAccount,
            accumulatedAccount: prefill.accumulatedAccount,
            expenseAccount: prefill.expenseAccount,
            startMonth: prefill.startMonth,
            months: prefill.months,
          }
        : {
            kind: initialKind,
            name: '',
            cost: '',
            costLocale: locale,
            ...defaultAccounts(initialKind, regime),
            startMonth: vietnamToday().slice(0, 7),
            months: initialKind === 'prepaid_cost' ? '12' : '36',
          },
  );
  useEffect(() => {
    setForm((current) => {
      const curCostLocale = current.costLocale ?? locale;
      const nextCost =
        curCostLocale === locale
          ? { amount: current.cost, amountLocale: curCostLocale }
          : reformatVoucherLineAmount(current.cost, curCostLocale, locale, bookCurrency);
      const hasBrought = current.broughtAmount !== undefined;
      const curBroughtLocale = current.broughtAmountLocale ?? locale;
      const nextBrought = !hasBrought
        ? undefined
        : curBroughtLocale === locale
          ? { amount: current.broughtAmount!, amountLocale: curBroughtLocale }
          : reformatVoucherLineAmount(current.broughtAmount!, curBroughtLocale, locale, bookCurrency);
      const costUnchanged = nextCost.amount === current.cost && nextCost.amountLocale === current.costLocale;
      const broughtUnchanged =
        !hasBrought ||
        (nextBrought!.amount === current.broughtAmount &&
          nextBrought!.amountLocale === current.broughtAmountLocale);
      if (costUnchanged && broughtUnchanged) return current;
      return {
        ...current,
        cost: nextCost.amount,
        costLocale: nextCost.amountLocale,
        ...(nextBrought !== undefined
          ? { broughtAmount: nextBrought.amount, broughtAmountLocale: nextBrought.amountLocale }
          : {}),
      };
    });
  }, [locale, bookCurrency]);
  const effectiveDate = FORM_MONTH.test(form.startMonth) ? `${form.startMonth}-01` : vietnamToday();
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: effectiveDate },
    }),
    enabled: entity.ready,
    placeholderData: keepPreviousData,
  });
  const activeRegime: AccountingRegime | undefined = booksEffective.data?.regime ?? regime;
  const isIntlRegime = activeRegime !== undefined && isInternationalRegime(activeRegime);
  const prevRegimeRef = useRef<AccountingRegime | undefined>(regime);
  useEffect(() => {
    const prev = prevRegimeRef.current;
    prevRegimeRef.current = activeRegime;
    if (prev === activeRegime || line || prefill) return;
    const prevDefaults = defaultAccounts(form.kind, prev);
    const nextDefaults = defaultAccounts(form.kind, activeRegime);
    setForm((current) => {
      const sameDefaults =
        current.assetAccount === prevDefaults.assetAccount &&
        current.accumulatedAccount === prevDefaults.accumulatedAccount &&
        current.expenseAccount === prevDefaults.expenseAccount;
      return sameDefaults ? { ...current, ...nextDefaults } : current;
    });
  }, [activeRegime, form.kind, line, prefill]);
  // The kernel checks the account and the cost against the line, so those are the line's and not changed here.
  const fromLine = Boolean(form.source);
  // One key per form: a retry of the same entry returns the first result.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const create = useMutation(orpc.fixedAssets.create.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries() }));
  // The register as it is, read for the duplicate hint (the screen reads the same list, so this is one request).
  const register = useQuery({ ...orpc.fixedAssets.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  // The accounts (the usual ones for the kind are filled in) open on request: most entries never change them.
  const [details, setDetails] = useState(() => Boolean(prefill));
  // An asset carried in with the opening balances (#6763) opens on request too: most entries are bought after the books began.
  const [carriedOpen, setCarriedOpen] = useState(false);
  const set = (patch: Partial<FixedAssetForm>) => setForm((f) => ({ ...f, ...patch }));
  // Each problem sits under its field, checked on leaving it and on submit (DESIGN.md §4.2, #2004); the accounts' sits
  // under the last account field and names all three. The kernel checks again.
  const ids = useId();
  const idOf = (field: FixedAssetFormProblem) => `${ids}-${field}`;
  const validationOptions = { currency: bookCurrency, locale, regime: activeRegime };
  const fields = useFieldErrors<FixedAssetFormProblem>((field) => {
    if (!fixedAssetFieldProblem(form, field, validationOptions)) return null;
    if (field === 'cost' && (isGlobalOrg || decimalCurrency)) {
      return t('intl.formProblems.cost', { currency: bookCurrency });
    }
    if (field === 'accounts' && isIntlRegime) {
      return t('intl.formProblems.accounts');
    }
    return t(`formProblems.${field}`);
  });
  const control = (field: FixedAssetFormProblem) => fieldControl(idOf(field), { error: Boolean(fields.of(field)) });
  const edited = (field: FixedAssetFormProblem, patch: Partial<FixedAssetForm>) => {
    set(patch);
    fields.edit(field);
  };
  const accountsInvalid = Boolean(fields.of('accounts'));
  const detailsOpen = details || accountsInvalid;
  const duplicate = findDuplicateAsset(register.data ?? [], form.name, form.cost, bookCurrency, form.costLocale ?? locale);
  const account = { 'aria-invalid': accountsInvalid || undefined, 'aria-describedby': accountsInvalid ? fieldErrorId(idOf('accounts')) : undefined };
  const accountInput = (key: 'assetAccount' | 'accumulatedAccount' | 'expenseAccount') => (
    <Input
      {...account}
      className="mt-1 font-mono"
      readOnly={fromLine && key === 'assetAccount'}
      value={form[key]}
      onChange={(e) => edited('accounts', { [key]: e.target.value })}
      onBlur={(e) => fields.blur('accounts', e.target.value)}
    />
  );

  if (create.data) {
    return (
      <FormPanel
        title={t('newTitle')}
        onClose={onClose}
        footer={
          <Button type="button" onClick={onClose}>
            {root('common.close')}
          </Button>
        }
      >
        <Alert>
          <AlertDescription>{t('created')}</AlertDescription>
        </Alert>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={t('newTitle')}
      description={
        fromLine
          ? isGlobalOrg
            ? t('intl.fromLineIntro', { date: line ? f.date(line.invoiceDate) : '' })
            : t('fromLineIntro', { date: line ? f.date(line.invoiceDate) : '' })
          : prefill
            ? isGlobalOrg || (regime !== undefined && isInternationalRegime(regime))
              ? t('intl.fromGuardIntro', { date: f.date(prefill.reclassificationDate) })
              : t('fromGuardIntro', { date: f.date(prefill.reclassificationDate) })
            : isGlobalOrg
              ? t('intl.newIntro', { currency: bookCurrency })
              : t('newIntro')
      }
      busy={create.isPending}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        if (!fields.checkAll(FIXED_ASSET_FORM_FIELDS)) {
          focusFirstInvalid(event.currentTarget);
          return;
        }
        if (!entity.ready) return;
        create.mutate({ ...fixedAssetInput(form, validationOptions), legalEntityId: entity.legalEntityId, idempotencyKey });
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose} disabled={create.isPending}>
            {root('common.cancel')}
          </Button>
          <Button loading={create.isPending} type="submit">
            {t('add')}
          </Button>
        </>
      }
    >
      <div className="text-xs">
        <label className="block">
          <span className="text-subtle-foreground">{t('name')}</span>
          <Input
            {...control('name')}
            className="mt-1"
            value={form.name}
            maxLength={500}
            onChange={(e) => edited('name', { name: e.target.value })}
            onBlur={(e) => fields.blur('name', e.target.value)}
            placeholder={t('namePlaceholder')}
          />
        </label>
        <FieldError id={idOf('name')} className="mt-1">
          {fields.of('name')}
        </FieldError>
      </div>
      <div className="text-xs">
        <label className="block">
          <span className="text-subtle-foreground">
            {isGlobalOrg || bookCurrency !== 'VND' ? t('intl.cost', { currency: bookCurrency }) : t('cost')}
          </span>
          <AmountInput
            {...control('cost')}
            currency={bookCurrency}
            className="mt-1 text-right tabular-nums"
            value={form.cost}
            onChange={(cost) => edited('cost', { cost, costLocale: locale })}
            onBlur={(e) => fields.blur('cost', e.target.value)}
            readOnly={fromLine}
            placeholder={groupAmount(decimalCurrency ? '3600' : '36000000', locale, bookCurrency)}
          />
        </label>
        <FieldError id={idOf('cost')} className="mt-1">
          {fields.of('cost')}
        </FieldError>
      </div>
      <DuplicateHint testId="asset-duplicate">{duplicate && t('duplicate', { name: duplicate.name })}</DuplicateHint>
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('kind')}</span>
        <NativeSelect
          className="mt-1 w-full"
          value={form.kind}
          disabled={fromLine}
          onChange={(e) => {
            const kind = e.target.value as FixedAssetKind;
            edited('accounts', { kind, ...defaultAccounts(kind, activeRegime) });
          }}
        >
          <NativeSelectOption value="fixed_asset">{t('kinds.fixed_asset')}</NativeSelectOption>
          <NativeSelectOption value="prepaid_cost">{t('kinds.prepaid_cost')}</NativeSelectOption>
        </NativeSelect>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="text-xs">
          <label className="block">
            <span className="text-subtle-foreground">{t('startMonth')}</span>
            <DateInput
              kind="month"
              {...control('startMonth')}
              className="mt-1 w-full"
              value={form.startMonth}
              onChange={(startMonth) => edited('startMonth', { startMonth })}
            />
          </label>
          <FieldError id={idOf('startMonth')} className="mt-1">
            {fields.of('startMonth')}
          </FieldError>
        </div>
        <div className="text-xs">
          <label className="block">
            <span className="text-subtle-foreground">{t('months')}</span>
            <Input
              {...control('months')}
              className="mt-1"
              inputMode="numeric"
              value={form.months}
              onChange={(e) => edited('months', { months: e.target.value })}
              onBlur={(e) => fields.blur('months', e.target.value)}
            />
          </label>
          <FieldError id={idOf('months')} className="mt-1">
            {fields.of('months')}
          </FieldError>
        </div>
      </div>
      {form.kind === 'fixed_asset' && !fromLine && (carriedOpen || fields.of('broughtForward') ? (
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-xs text-subtle-foreground">{isGlobalOrg ? t('intl.broughtForwardHint') : t('broughtForwardHint')}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="text-xs">
              <label className="block">
                <span className="text-subtle-foreground">
                  {isGlobalOrg || bookCurrency !== 'VND'
                    ? t('intl.broughtAmount', { currency: bookCurrency })
                    : t('broughtAmount')}
                </span>
                <AmountInput
                  {...control('broughtForward')}
                  currency={bookCurrency}
                  id={`${idOf('broughtForward')}-amount`}
                  className="mt-1 text-right tabular-nums"
                  value={form.broughtAmount ?? ''}
                  onChange={(broughtAmount) => edited('broughtForward', { broughtAmount, broughtAmountLocale: locale })}
                  placeholder={groupAmount(decimalCurrency ? '1200' : '48000000', locale, bookCurrency)}
                />
              </label>
            </div>
            <div className="text-xs">
              <label className="block">
                <span className="text-subtle-foreground">{t('broughtMonths')}</span>
                <Input
                  {...control('broughtForward')}
                  id={`${idOf('broughtForward')}-months`}
                  className="mt-1"
                  inputMode="numeric"
                  value={form.broughtMonths ?? ''}
                  onChange={(e) => edited('broughtForward', { broughtMonths: e.target.value })}
                  onBlur={(e) => fields.blur('broughtForward', e.target.value)}
                />
              </label>
            </div>
          </div>
          <FieldError id={idOf('broughtForward')} className="mt-1">
            {fields.of('broughtForward')}
          </FieldError>
        </div>
      ) : (
        <div>
          <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setCarriedOpen(true)}>
            {t('broughtForward')}
          </Button>
        </div>
      ))}
      {detailsOpen ? (
        <div className="space-y-4">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('assetAccount')}</span>
            {accountInput('assetAccount')}
          </label>
          {form.kind === 'fixed_asset' && (
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('accumulatedAccount')}</span>
              {accountInput('accumulatedAccount')}
            </label>
          )}
          <div className="text-xs">
            <label className="block">
              <span className="text-subtle-foreground">{t('expenseAccount')}</span>
              {accountInput('expenseAccount')}
            </label>
            <FieldError id={idOf('accounts')} className="mt-1">
              {fields.of('accounts')}
            </FieldError>
          </div>
        </div>
      ) : (
        <div>
          <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setDetails(true)}>
            {t('moreDetails')}
          </Button>
        </div>
      )}
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormPanel>
  );
}

function DepreciationPanel({
  slug,
  onClose,
  isGlobalOrg = false,
  initialMonth,
}: {
  slug: string;
  onClose: () => void;
  isGlobalOrg?: boolean | undefined;
  initialMonth?: string | undefined;
}) {
  const root = useTranslations();
  const t = useTranslations('fixedAssets');
  const months = recentMonths(previousMonth(vietnamToday()));
  const [month, setMonth] = useState(
    initialMonth && months.includes(initialMonth) ? initialMonth : (months[0] ?? ''),
  );
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  // The register of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();

  if (request.data) {
    return (
      <FormPanel
        title={t('depreciationTitle')}
        onClose={onClose}
        footer={
          <Button type="button" onClick={onClose}>
            {root('common.close')}
          </Button>
        }
      >
        <Alert>
          <AlertDescription>
            {t('depreciationCreated', { month: monthLabel(month) })}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="text-link underline">
              {t('viewProposal')}
            </Link>
          </AlertDescription>
        </Alert>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={t('depreciationTitle')}
      description={isGlobalOrg ? t('intl.depreciationIntro') : t('depreciationIntro')}
      busy={request.isPending}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        request.mutate({ command: 'finance.depreciation.record', idempotencyKey, input: { month, legalEntityId: entity.legalEntityId } });
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose} disabled={request.isPending}>
            {root('common.cancel')}
          </Button>
          <Button loading={request.isPending} type="submit" disabled={request.isPending || !entity.ready}>
            {t('depreciationSubmit')}
          </Button>
        </>
      }
    >
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('month')}</span>
        <NativeSelect className="mt-1 w-full" value={month} onChange={(e) => setMonth(e.target.value)} disabled={request.isPending}>
          {months.map((m) => (
            <NativeSelectOption key={m} value={m}>
              {monthLabel(m)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
    </FormPanel>
  );
}

// Stops a schedule early (disposed of, written off): the month given is the last that still counts. A fixed asset disposed of or written off also gets a disposal voucher proposal (#6711): Ly builds it from the
// books and a person approves it in the inbox; nothing posts here. A prepaid cost only stops. When the asset has already ended (#6902), the panel opens in disposal-only mode with the month locked to the end
// month and only the disposal choice, so the user can prepare the disposal voucher again.
export function EndPanel({ asset, slug, onClose, isGlobalOrg = false }: { asset: FixedAsset; slug: string; onClose: () => void; isGlobalOrg?: boolean | undefined }) {
  const root = useTranslations();
  const t = useTranslations('fixedAssets');
  const repropose = asset.ended !== null;
  const fixedMonth = asset.ended?.month ?? null;
  const [month, setMonth] = useState(fixedMonth ?? asset.lastPostedMonth ?? previousMonth(vietnamToday()));
  const [reason, setReason] = useState(asset.ended?.reason ?? '');
  // Only a fixed asset has a disposal entry; disposal is the common case, so it is the default.
  const [kind, setKind] = useState<FixedAssetDisposal | 'other'>(asset.kind === 'fixed_asset' ? 'disposed' : 'other');
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const hintId = useId();
  const monthHintId = useId();
  const end = useMutation(orpc.fixedAssets.end.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries() }));
  const proposalId = end.data?.proposalId ?? null;
  const panelTitle = repropose ? t('reproposeTitle', { name: asset.name }) : t('endTitle', { name: asset.name });
  const effectiveMonth = fixedMonth ?? month;
  const effectiveReason = repropose ? (asset.ended?.reason.trim() || t('endKinds.disposed')) : reason.trim();
  const kindChoices: readonly (FixedAssetDisposal | 'other')[] = repropose ? ['disposed', 'written_off'] : ['disposed', 'written_off', 'other'];

  if (proposalId) {
    return (
      <FormPanel
        title={panelTitle}
        onClose={onClose}
        footer={
          <Button type="button" onClick={onClose}>
            {root('common.close')}
          </Button>
        }
      >
        <Alert role="status">
          <AlertDescription>
            {repropose ? t('reproposeCreated', { name: asset.name }) : t('endCreated', { name: asset.name })}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: proposalId }} className="text-link underline">
              {t('viewProposal')}
            </Link>
          </AlertDescription>
        </Alert>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={panelTitle}
      busy={end.isPending}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        if (effectiveReason === '') return;
        const disposalChoice: FixedAssetDisposal | undefined = repropose ? (kind === 'written_off' ? 'written_off' : 'disposed') : kind === 'other' ? undefined : kind;
        end.mutate(
          { assetId: asset.id, month: effectiveMonth, reason: effectiveReason, ...(disposalChoice ? { disposal: disposalChoice } : {}), idempotencyKey },
          { onSuccess: (done) => (done.proposalId ? undefined : onClose()) },
        );
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose} disabled={end.isPending}>
            {root('common.cancel')}
          </Button>
          <Button loading={end.isPending} type="submit" disabled={end.isPending || effectiveReason === ''}>
            {repropose ? t('reproposeSubmit') : t('end')}
          </Button>
        </>
      }
    >
      {asset.kind === 'fixed_asset' && (
        <label className="block text-xs">
          <span className="text-subtle-foreground">{t('endKind')}</span>
          <NativeSelect className="mt-1 w-full" value={kind} aria-describedby={kind !== 'other' ? hintId : undefined} onChange={(e) => setKind(e.target.value as FixedAssetDisposal | 'other')} disabled={end.isPending}>
            {kindChoices.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`endKinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {kind !== 'other' && (
            <span id={hintId} className="mt-1 block text-muted-foreground">
              {isGlobalOrg ? t('intl.endKindHint') : t('endKindHint')}
            </span>
          )}
        </label>
      )}
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('endMonth')}</span>
        <DateInput
          kind="month"
          className="mt-1 w-full"
          value={effectiveMonth}
          readOnly={repropose}
          aria-describedby={repropose ? monthHintId : undefined}
          onChange={repropose ? () => undefined : setMonth}
        />
        {repropose && (
          <span id={monthHintId} className="mt-1 block text-muted-foreground">
            {t('reproposeMonthHint')}
          </span>
        )}
      </label>
      {!repropose && (
        <label className="block text-xs">
          <span className="text-subtle-foreground">{t('endReason')}</span>
          <Input className="mt-1" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder={t('endReasonPlaceholder')} />
        </label>
      )}
      {end.error && <ErrorText>{errorMessage(end.error)}</ErrorText>}
    </FormPanel>
  );
}

// The purchase lines booked to an asset account (211, 213, 242) that the register does not know (#6641): without an entry nothing is depreciated and the cost stays in the books for good. Each line is entered
// with one tap: the form is filled from the line and the person gives the months of use. Nothing is created for them. Shown only when there is a line to enter. A line of an adjustment invoice changes the cost of an asset that
// is already there, so it is listed with a note and no entry button (#6654); the lines of a replacement that an earlier entry already covers are not listed, and a short note counts them.
export function UnregisteredLines({
  canEnter,
  onEnter,
  isGlobalOrg = false,
}: {
  canEnter: boolean;
  onEnter: (line: UnregisteredAsset) => void;
  isGlobalOrg?: boolean | undefined;
}) {
  const t = useTranslations('fixedAssets');
  const f = useFormat();
  const entity = useChosenEntity();
  const unregistered = useQuery({ ...orpc.fixedAssets.unregistered.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const found = unregistered.data;
  // A failed read is not "nothing to enter": it says so and offers a retry (DESIGN.md 5.3).
  if (unregistered.error) return <LoadError error={unregistered.error} refetch={unregistered.refetch} isFetching={unregistered.isFetching} />;
  if (!found || (found.total === 0 && found.covered === 0)) return null;
  const covered = found.covered > 0 ? <p className="text-xs text-muted-foreground" data-testid="covered-assets">{t('coveredNote', { count: found.covered })}</p> : null;
  if (found.total === 0) return <div className="mb-4">{covered}</div>;
  const counts = countUnregisteredByKind(found.lines);
  const firstEnterable = found.lines.find((line) => canEnterFromLine(line)) ?? null;
  const bannerPrefix = isGlobalOrg ? 'intl.unregisteredBanner' : 'unregisteredBanner';
  const bannerTitle =
    counts.fixedAssetCount > 0 && counts.prepaidCount > 0
      ? t(`${bannerPrefix}.both`, { fixedAssetCount: String(counts.fixedAssetCount), prepaidCount: String(counts.prepaidCount) })
      : counts.fixedAssetCount > 0
        ? t(`${bannerPrefix}.fixedOnly`, { fixedAssetCount: String(counts.fixedAssetCount) })
        : counts.prepaidCount > 0
          ? t(`${bannerPrefix}.prepaidOnly`, { prepaidCount: String(counts.prepaidCount) })
          : t('unregisteredTitle', { count: found.total });
  return (
    <section aria-labelledby="unregistered-assets" className="accounting-panel-reveal mb-4 rounded-lg border border-warning/40 bg-warning/5 p-4" data-testid="unregistered-assets">
      <div className="flex flex-wrap items-start justify-between gap-3" data-testid="unregistered-banner">
        <div className="min-w-0 flex-1">
          <h2 id="unregistered-assets" className="text-sm font-medium text-foreground">
            {bannerTitle}
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">{t('unregisteredHint')}</p>
        </div>
        {canEnter && firstEnterable && (
          <Button type="button" variant="default" className="min-h-11 shrink-0" data-testid="unregistered-quick-add" onClick={() => onEnter(firstEnterable)}>
            {t('unregisteredBanner.quickAdd')}
          </Button>
        )}
      </div>
      <ul className="mt-2 divide-y divide-border">
        {found.lines.map((line) => (
          <li key={`${line.documentId}-${line.lineNo}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2" data-testid="unregistered-asset">
            <div className="min-w-0 flex-1 text-sm text-foreground">
              <span className="break-words">{line.description}</span>
              <div className="text-xs text-muted-foreground">
                {f.date(line.invoiceDate)} <span className="font-mono">{line.account}</span> <Badge variant="outline">{t(`kinds.${line.kind}`)}</Badge>
              </div>
              {line.adjustment && (
                <p className="mt-1 text-xs text-foreground" data-testid="adjustment-note">
                  {t('adjustmentNote')}
                </p>
              )}
            </div>
            <span className="text-sm tabular-nums text-foreground">{f.money(line.amount)}</span>
            {canEnter && canEnterFromLine(line) && (
              <Button type="button" variant="outline" className="min-h-11" onClick={() => onEnter(line)}>
                {t('registerLine')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {found.total > found.lines.length && <p className="mt-2 text-xs text-muted-foreground">{t('unregisteredMore', { count: found.total - found.lines.length })}</p>}
      {covered && <div className="mt-2">{covered}</div>}
    </section>
  );
}

// The depreciation brought forward on the register's assets against account 214 of the opening entry (#6792): per account what the register carries and what the opening entry carries, with the difference,
// and the assets registered against another opening date. A reconciliation for the accountant: nothing here refuses or changes anything. Shown only when the register holds a brought-forward asset.
export function OpeningCheck({ isGlobalOrg = false }: { isGlobalOrg?: boolean | undefined } = {}) {
  const root = useTranslations('fixedAssets');
  const t = useTranslations('fixedAssets.openingCheck');
  const f = useFormat();
  const entity = useChosenEntity();
  const check = useQuery({ ...orpc.fixedAssets.openingCheck.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const found = check.data;
  if (check.error) return <LoadError error={check.error} refetch={check.refetch} isFetching={check.isFetching} />;
  if (!found) return null;
  const clean = found.open === 0;
  return (
    <section aria-labelledby="opening-check" className={`accounting-panel-reveal mb-4 rounded-lg border p-4 ${clean ? 'border-border' : 'border-warning/40 bg-warning/5'}`} data-testid="opening-check" data-open={clean ? 'false' : 'true'}>
      <h2 id="opening-check" className="text-sm font-medium text-foreground">
        {t('title')}
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">{isGlobalOrg ? root('intl.openingCheck.hint') : t('hint')}</p>
      {clean && <p className="mt-2 text-sm text-foreground" data-testid="opening-check-ok">{isGlobalOrg ? root('intl.openingCheck.ok') : t('ok')}</p>}
      {found.openingDate === null && <p className="mt-2 text-sm text-foreground" data-testid="opening-check-none">{t('noOpening')}</p>}
      {found.openingDate !== null && found.accounts.length > 0 && (
        <div className="accounting-table-region accounting-stacked-cv">
          <DataTable head={[t('account'), t('registered'), t('opening'), t('difference')]} numeric={[1, 2, 3]} stacked>
            {found.accounts.map((a) => (
              <TableRow key={a.account} data-testid="opening-check-account" data-differs={a.difference === '0' ? 'false' : 'true'}>
                <TableCell data-label={t('account')} className="font-mono text-xs text-foreground">
                  {a.account} {a.difference !== '0' && <Badge variant="outline" className="accounting-status-badge">{t('differs')}</Badge>}
                </TableCell>
                <TableCell data-label={t('registered')} className="text-right text-muted-foreground tabular-nums">{f.money(a.registered)}</TableCell>
                <TableCell data-label={t('opening')} className="text-right text-muted-foreground tabular-nums">{f.money(a.opening)}</TableCell>
                <TableCell data-label={t('difference')} className={`text-right tabular-nums ${a.difference === '0' ? 'text-muted-foreground' : 'font-medium text-foreground'}`}>{f.money(a.difference)}</TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
      {found.moved.length > 0 && (
        <div className="mt-3">
          <h3 className="text-xs font-medium text-foreground">{t('movedTitle')}</h3>
          <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
            {found.moved.map((m) => (
              <li key={m.assetId} data-testid="opening-check-moved">
                {m.openingFrom === null
                  ? t('movedNone', { name: m.name, scheduled: monthLabel(m.scheduledFrom) })
                  : t('moved', { name: m.name, scheduled: monthLabel(m.scheduledFrom), opening: monthLabel(m.openingFrom) })}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

const GUARD_PERIOD_RE = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;

// Monthly schedule advisor and anomaly pre-flight card for fixed assets (214/1510) and prepaid expenses (242/1300) (#13048).
// Strictly read-only and proposal-only: works 100% deterministically with AI off; 1-click handoff opens DepreciationPanel
// for human-approved journal voucher proposal creation (zero auto-posting, zero coworker chat controls).
export function DepreciationScheduleAdvisorCard({
  canEnter,
  isGlobalOrg = false,
  bookCurrency,
  orgSlug,
  onPrepareProposal,
}: {
  canEnter: boolean;
  isGlobalOrg?: boolean | undefined;
  bookCurrency: string;
  orgSlug?: string | undefined;
  onPrepareProposal: (month: string) => void;
}) {
  const root = useTranslations('fixedAssets');
  const t = useTranslations('fixedAssets.scheduleAdvisor');
  const f = useFormat();
  const entity = useChosenEntity();
  const months = useMemo(() => recentMonths(previousMonth(vietnamToday())), []);
  const [selectedMonth, setSelectedMonth] = useState(months[0] ?? '');
  const [showPreview, setShowPreview] = useState(false);

  const preflight = useQuery({
    ...orpc.fixedAssets.depreciationPreflight.queryOptions({
      input: { month: selectedMonth || undefined, legalEntityId: entity.legalEntityId },
    }),
    enabled: entity.ready && selectedMonth !== '',
  });
  const report = preflight.data;

  if (preflight.error) {
    return <LoadError error={preflight.error} refetch={preflight.refetch} isFetching={preflight.isFetching} />;
  }
  if (!report) return null;

  const displayCurrency = report.currency || bookCurrency;
  const titleText = isGlobalOrg ? root('intl.scheduleAdvisor.title') : t('title');
  const subtitleText = isGlobalOrg
    ? root('intl.scheduleAdvisor.subtitle', { month: monthLabel(report.month) })
    : t('subtitle', { month: monthLabel(report.month) });
  const fixedBreakdownText = isGlobalOrg
    ? root('intl.scheduleAdvisor.fixedBreakdown', {
        amount: f.money(report.fixedAssets.dueMonthlyCharge, displayCurrency),
        count: String(report.fixedAssets.dueCount),
      })
    : t('fixedBreakdown', {
        amount: f.money(report.fixedAssets.dueMonthlyCharge, displayCurrency),
        count: String(report.fixedAssets.dueCount),
      });
  const prepaidBreakdownText = isGlobalOrg
    ? root('intl.scheduleAdvisor.prepaidBreakdown', {
        amount: f.money(report.prepaidCosts.dueMonthlyCharge, displayCurrency),
        count: String(report.prepaidCosts.dueCount),
      })
    : t('prepaidBreakdown', {
        amount: f.money(report.prepaidCosts.dueMonthlyCharge, displayCurrency),
        count: String(report.prepaidCosts.dueCount),
      });

  const handleExportWorkpaper = () => {
    try {
      const csv = buildDepreciationPreflightWorkpaperCsv(report, {
        headers: {
          month: t('csv.headers.month'),
          name: t('csv.headers.name'),
          kind: t('csv.headers.kind'),
          assetAccount: t('csv.headers.assetAccount'),
          accumulatedAccount: t('csv.headers.accumulatedAccount'),
          expenseAccount: t('csv.headers.expenseAccount'),
          startMonth: t('csv.headers.startMonth'),
          lastMonth: t('csv.headers.lastMonth'),
          months: t('csv.headers.months'),
          status: t('csv.headers.status'),
          cost: t('csv.headers.cost'),
          openingAccumulated: t('csv.headers.openingAccumulated'),
          openingNbv: t('csv.headers.openingNbv'),
          monthlyCharge: t('csv.headers.monthlyCharge'),
          postedThisMonth: t('csv.headers.postedThisMonth'),
          closingAccumulated: t('csv.headers.closingAccumulated'),
          closingNbv: t('csv.headers.closingNbv'),
          currency: t('csv.headers.currency'),
          anomalies: t('csv.headers.anomalies'),
        },
        kinds: {
          fixed_asset: isGlobalOrg ? root('intl.csv.kinds.fixed_asset') : root('kinds.fixed_asset'),
          prepaid_cost: isGlobalOrg ? root('intl.csv.kinds.prepaid_cost') : root('kinds.prepaid_cost'),
        },
        statuses: {
          due: t('statuses.due'),
          posted: t('statuses.posted'),
          fully_amortized: t('statuses.fully_amortized'),
          held_back: t('statuses.held_back'),
          not_due: t('statuses.not_due'),
        },
        anomalies: {
          missing_useful_life: t('anomalyLabels.missing_useful_life'),
          already_fully_amortized: t('anomalyLabels.already_fully_amortized'),
          unposted_prior_month_gap: t('anomalyLabels.unposted_prior_month_gap'),
          mid_month_disposal_proration: t('anomalyLabels.mid_month_disposal_proration'),
        },
        totalRowLabel: t('csv.totalRow'),
      });
      const filename = depreciationPreflightCsvFilename({
        month: report.month,
        orgSlug: orgSlug || getCurrentOrg() || undefined,
      });
      if (downloadFixedAssetsCsv(filename, csv)) {
        toast(t('workpaperExported', { month: monthLabel(report.month), count: String(report.items.length) }), 'success');
      } else {
        toast(t('workpaperExportFailed'), 'error');
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const hasWarningOrBlocking = report.anomalies.some((a) => a.severity === 'blocking' || a.severity === 'warning');
  const previewHead = [
    t('columns.name'),
    t('columns.status'),
    t('columns.openingNbv'),
    t('columns.monthlyCharge'),
    t('columns.closingNbv'),
  ];

  return (
    <section
      aria-labelledby="depreciation-schedule-advisor"
      className={cn(
        'accounting-panel-reveal mb-4 rounded-xl border p-4',
        hasWarningOrBlocking || report.periodLocked ? 'border-warning/40 bg-warning/5' : 'border-border bg-card',
      )}
      data-testid="depreciation-schedule-advisor"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <CoworkerAttribution
            coworker="finance"
            title={titleText}
            titleAs="h2"
            tag="rule"
            source={t('deterministicNote')}
          />
          <p id="depreciation-schedule-advisor" className="text-xs text-muted-foreground break-words">
            {subtitleText}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('monthLabel')}</span>
            <NativeSelect
              className="mt-1 min-h-11 min-w-32"
              value={selectedMonth}
              aria-label={t('monthLabel')}
              data-testid="schedule-advisor-month"
              onChange={(e) => setSelectedMonth(e.target.value)}
            >
              {months.map((m) => (
                <NativeSelectOption key={m} value={m}>
                  {monthLabel(m)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            disabled={report.items.length === 0}
            aria-label={t('exportWorkpaperAria', { month: monthLabel(report.month) })}
            data-testid="schedule-advisor-export-csv"
            onClick={handleExportWorkpaper}
          >
            {t('exportWorkpaper')}
          </Button>
          {canEnter && (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={!report.canPrepareProposal}
              data-testid="schedule-advisor-prepare-proposal"
              onClick={() => onPrepareProposal(report.month)}
            >
              {t('prepareProposal')}
            </Button>
          )}
        </div>
      </div>

      {report.periodLocked && report.lockedThrough && (
        <Alert className="mt-3" data-testid="schedule-advisor-locked">
          <AlertDescription>
            {t('periodLocked', { date: f.date(report.lockedThrough), month: monthLabel(report.month) })}
          </AlertDescription>
        </Alert>
      )}

      <div className="mt-3">
        <StatStrip columns={4} data-testid="schedule-advisor-kpi">
          <StatCard
            label={t('kpi.openingNbv')}
            value={<MoneyText>{f.money(report.openingNbv, displayCurrency)}</MoneyText>}
          />
          <StatCard
            label={t('kpi.dueCharge')}
            value={<MoneyText>{f.money(report.dueMonthlyCharge, displayCurrency)}</MoneyText>}
            hint={
              report.dueCount > 0
                ? t('readySummary', {
                    dueCount: String(report.dueCount),
                    dueTotal: f.money(report.dueMonthlyCharge, displayCurrency),
                  })
                : t('nothingDue', { month: monthLabel(report.month) })
            }
          />
          <StatCard
            label={t('kpi.closingNbv')}
            value={<MoneyText>{f.money(report.closingNbv, displayCurrency)}</MoneyText>}
          />
          <StatCard
            label={t('kpi.anomalies')}
            value={
              <span className="tabular-nums">
                {report.anomalies.length === 0
                  ? t('kpi.clean')
                  : t('kpi.flaggedCount', { count: String(report.anomalies.length) })}
              </span>
            }
            hint={
              report.postedCount > 0
                ? t('postedSummary', {
                    postedCount: String(report.postedCount),
                    postedTotal: f.money(report.postedThisMonthTotal, displayCurrency),
                  })
                : undefined
            }
          />
        </StatStrip>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="schedule-advisor-breakdown">
        <Badge variant="outline" className="tabular-nums">
          {fixedBreakdownText}
        </Badge>
        <Badge variant="outline" className="tabular-nums">
          {prepaidBreakdownText}
        </Badge>
        {report.heldBackCount > 0 && (
          <Badge variant="warning" className="tabular-nums">
            {t('heldBackSummary', { count: String(report.heldBackCount) })}
          </Badge>
        )}
      </div>

      {report.anomalies.length > 0 && (
        <div className="mt-3 rounded-lg border border-border bg-background/80 p-3" data-testid="schedule-advisor-anomalies">
          <h3 className="text-xs font-medium text-foreground">
            {t('anomaliesTitle', { count: String(report.anomalies.length) })}
          </h3>
          <ul className="mt-2 divide-y divide-border">
            {report.anomalies.map((anomaly, index) => {
              const badgeVariant =
                anomaly.severity === 'blocking'
                  ? 'destructive'
                  : anomaly.severity === 'warning'
                    ? 'warning'
                    : 'secondary';
              const detailText =
                anomaly.code === 'unposted_prior_month_gap'
                  ? t('anomalyDetails.unposted_prior_month_gap', {
                      months: (anomaly.missingMonths ?? []).map(monthLabel).join(', '),
                    })
                  : t(`anomalyDetails.${anomaly.code}`);
              return (
                <li
                  key={`${anomaly.assetId}-${anomaly.code}-${index}`}
                  className="flex flex-wrap items-start justify-between gap-2 py-2 text-xs"
                  data-testid="schedule-advisor-anomaly"
                  data-code={anomaly.code}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={badgeVariant}>{t(`severities.${anomaly.severity}`)}</Badge>
                      <span className="font-medium text-foreground break-words">{anomaly.assetName}</span>
                      <span className="font-mono text-muted-foreground">{anomaly.account}</span>
                    </div>
                    <p className="text-muted-foreground break-words">
                      <span className="font-medium text-foreground">{t(`anomalyLabels.${anomaly.code}`)}:</span> {detailText}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {report.items.length > 0 && (
        <div className="mt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 px-2"
            data-testid="schedule-advisor-toggle-preview"
            aria-expanded={showPreview}
            onClick={() => setShowPreview((open) => !open)}
          >
            {showPreview ? t('togglePreviewHide') : t('togglePreviewShow', { count: String(report.items.length) })}
          </Button>
          {showPreview && (
            <div className="accounting-table-region accounting-stacked-cv mt-2" data-testid="schedule-advisor-preview-table">
              <DataTable head={previewHead} numeric={[2, 3, 4]} stacked>
                {report.items.map((item) => (
                  <TableRow key={item.assetId} data-testid="schedule-advisor-item">
                    <TableCell className="min-w-0 text-foreground">
                      <div className="font-medium break-words">{item.name}</div>
                      <div className="font-mono text-xs text-muted-foreground">
                        {[item.assetAccount, item.accumulatedAccount, item.expenseAccount].filter(Boolean).join(' · ')}
                      </div>
                    </TableCell>
                    <TableCell data-label={t('columns.status')}>
                      <Badge variant={item.status === 'due' ? 'default' : item.status === 'held_back' ? 'warning' : 'secondary'}>
                        {t(`statuses.${item.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell data-label={t('columns.openingNbv')} className="text-right text-muted-foreground tabular-nums">
                      {f.money(item.openingNbv, displayCurrency)}
                    </TableCell>
                    <TableCell data-label={t('columns.monthlyCharge')} className="text-right font-medium text-foreground tabular-nums">
                      {f.money(item.alreadyPostedThisMonth ? item.postedThisMonthAmount : item.monthlyCharge, displayCurrency)}
                    </TableCell>
                    <TableCell data-label={t('columns.closingNbv')} className="text-right text-foreground tabular-nums">
                      {f.money(item.closingNbv, displayCurrency)}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function readGuardPeriodFromSearch(searchStr: string): string | undefined {
  const raw = new URLSearchParams(searchStr).get('period');
  return raw && GUARD_PERIOD_RE.test(raw) ? raw : undefined;
}

export function FixedAssetsPage() {
  const t = useTranslations('fixedAssets');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const location = useLocation();
  // The register of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const assets = useQuery({ ...orpc.fixedAssets.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const org = useQuery(orpc.org.get.queryOptions());
  const orgCurrency = useOrgCurrency();
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : orgCurrency;
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: vietnamToday() },
    }),
    enabled: entity.ready,
  });
  const activeRegime: AccountingRegime | undefined = booksEffective.data?.regime;
  // Active tab filter: all, prepaid tools (TK 242), or fixed assets (TK 211/213) (#8105).
  const [activeTab, setActiveTab] = useState<FixedAssetTabFilter>('all');
  // Lifecycle status filter & diacritic-insensitive search (#12300).
  const [statusFilter, setStatusFilter] = useState<FixedAssetStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredQuery = useDeferredValue(searchQuery);
  // The entry form: open for an entry by hand (line null), from a purchase line (#6641), or from the TT45 Capitalization Guard (#10817).
  const [adding, setAdding] = useState<{
    line: UnregisteredAsset | null;
    kind: FixedAssetKind;
    prefill?: CapitalizationAssetPrefill | null | undefined;
  } | null>(null);
  const [depreciating, setDepreciating] = useState<{ open: boolean; month?: string | undefined }>({ open: false });
  // The asset being stopped, kept whole so the panel and the reason typed in it survive a refetch of the list.
  const [ending, setEnding] = useState<FixedAsset | null>(null);
  const [guardPeriod, setGuardPeriod] = useState<string | undefined>(() =>
    readGuardPeriodFromSearch(location.searchStr),
  );
  const [guardFullYear, setGuardFullYear] = useState<string | undefined>(undefined);
  useEffect(() => {
    const next = readGuardPeriodFromSearch(location.searchStr);
    setGuardPeriod(next);
    if (next) setGuardFullYear(undefined);
  }, [location.searchStr]);
  useEffect(() => {
    setAdding(null);
    setActiveTab('all');
    setStatusFilter('all');
    setSearchQuery('');
  }, [slug, entity.legalEntityId]);
  const handleClearGuardPeriod = () => {
    const priorYear = guardPeriod?.slice(0, 4);
    const currentYear = vietnamToday().slice(0, 4);
    setGuardPeriod(undefined);
    setGuardFullYear(priorYear && priorYear < currentYear ? priorYear : undefined);
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete('period');
        const next = `${url.pathname}${url.search}${url.hash}`;
        if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
          window.history.replaceState(window.history.state, '', next);
        }
      } catch {
        // Ignore history restrictions in non-standard environments.
      }
    }
  };
  const guardHighlighted =
    location.hash === `#${CAPITALIZATION_GUARD_ANCHOR_ID}` ||
    location.hash === CAPITALIZATION_GUARD_ANCHOR_ID ||
    new URLSearchParams(location.searchStr).get('guard') === 'open';
  const canEnter = canEnterVoucher(org.data?.role);
  const canReclassify = isAuthorizedForReclassification(org.data?.role, org.isSuccess);
  const rows = useMemo(() => assets.data ?? [], [assets.data]);
  const referenceMonth = vietnamToday().slice(0, 7);
  const activeKind = defaultKindForTab(activeTab);
  const tabAndQueryRows = useMemo(
    () => filterFixedAssets(rows, { tab: activeTab, status: 'all', query: deferredQuery }),
    [rows, activeTab, deferredQuery],
  );
  const statusCounts = useMemo(
    () => countFixedAssetsByStatus(tabAndQueryRows),
    [tabAndQueryRows],
  );
  const filteredRows = useMemo(
    () =>
      statusFilter === 'all'
        ? tabAndQueryRows
        : tabAndQueryRows.filter((asset) => matchesFixedAssetStatus(asset, statusFilter)),
    [tabAndQueryRows, statusFilter],
  );
  const prepaidCount = useMemo(() => rows.filter((a) => a.kind === 'prepaid_cost').length, [rows]);
  const fixedAssetCount = useMemo(() => rows.filter((a) => a.kind === 'fixed_asset').length, [rows]);
  const summary = useMemo(
    () => summarizeFixedAssets(filteredRows, 'all', referenceMonth, bookCurrency),
    [filteredRows, referenceMonth, bookCurrency],
  );
  const hasActiveFilters = activeTab !== 'all' || statusFilter !== 'all' || searchQuery.trim() !== '';
  const isFilteredBySearchOrStatus = statusFilter !== 'all' || deferredQuery.trim() !== '';
  const handleResetFilters = () => {
    setActiveTab('all');
    setStatusFilter('all');
    setSearchQuery('');
  };

  // The table follows the deferred query; the export reads the live one, so a click right after typing never writes stale rows (#12463).
  const handleExportCsv = () => {
    const exportRows = filterFixedAssets(rows, { tab: activeTab, status: statusFilter, query: searchQuery });
    if (exportRows.length === 0) return;
    try {
      const csv = buildFixedAssetsCsv({
        rows: exportRows,
        currency: bookCurrency,
        labels: {
          headers: {
            name: t('csv.headers.name'),
            kind: t('csv.headers.kind'),
            status: t('csv.headers.status'),
            assetAccount: t('csv.headers.assetAccount'),
            accumulatedAccount: t('csv.headers.accumulatedAccount'),
            expenseAccount: t('csv.headers.expenseAccount'),
            startMonth: t('csv.headers.startMonth'),
            lastMonth: t('csv.headers.lastMonth'),
            months: t('csv.headers.months'),
            postedMonths: t('csv.headers.postedMonths'),
            lastPostedMonth: t('csv.headers.lastPostedMonth'),
            cost: t('csv.headers.cost'),
            broughtForwardAmount: t('csv.headers.broughtForwardAmount'),
            posted: isGlobalOrg ? t('intl.csv.headers.posted') : t('csv.headers.posted'),
            remaining: t('csv.headers.remaining'),
            currency: t('csv.headers.currency'),
            endedMonth: t('csv.headers.endedMonth'),
            endedReason: t('csv.headers.endedReason'),
            disposalStatus: t('csv.headers.disposalStatus'),
          },
          kinds: {
            fixed_asset: isGlobalOrg ? t('intl.csv.kinds.fixed_asset') : t('kinds.fixed_asset'),
            prepaid_cost: isGlobalOrg ? t('intl.csv.kinds.prepaid_cost') : t('kinds.prepaid_cost'),
          },
          statuses: {
            active: t('filters.statuses.active'),
            fully_depreciated: t('filters.statuses.fully_depreciated'),
            ended: t('filters.statuses.ended'),
            disposal_pending: t('filters.statuses.disposal_pending'),
          },
          disposalStates: {
            can_propose: t('csv.disposalStates.can_propose'),
            waiting: t('csv.disposalStates.waiting'),
            done: t('csv.disposalStates.done'),
            not_tracked: t('csv.disposalStates.not_tracked'),
          },
        },
      });
      const filename = fixedAssetsCsvFilename({
        todayIso: vietnamToday(),
        tab: activeTab,
        status: statusFilter,
        orgSlug: slug || getCurrentOrg() || undefined,
      });
      if (downloadFixedAssetsCsv(filename, csv)) {
        toast(t('csv.exported', { count: String(exportRows.length) }), 'success');
      } else {
        toast(t('csv.exportFailed'), 'error');
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const exportXlsx = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/fixed-assets.xlsx?${exportQuery({}, entity.legalEntityId)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('exportFile', { org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  const searchLabel = isGlobalOrg ? t('intl.filters.searchLabel') : t('filters.searchLabel');
  const searchPlaceholder = isGlobalOrg ? t('intl.filters.searchPlaceholder') : t('filters.searchPlaceholder');
  const filterSummaryText =
    filteredRows.length === rows.length && !hasActiveFilters
      ? t('filters.summaryAll', { count: String(rows.length) })
      : t('filters.summaryFiltered', { shown: String(filteredRows.length), total: String(rows.length) });
  const head = [t('columns.name'), t('columns.accounts'), t('columns.schedule'), t('columns.cost'), t('columns.posted'), t('columns.remaining')];

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={isGlobalOrg ? t('intl.subtitleInfo') : t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap gap-2">
            {canEnter && (
              <Button size="lg" variant="outline" className="max-md:min-h-11" onClick={() => setAdding({ line: null, kind: activeKind })}>
                {activeTab === 'prepaid' ? (isGlobalOrg ? t('intl.newPrepaid') : t('newPrepaid')) : t('new')}
              </Button>
            )}
            {canEnter && (
              <Button size="lg" variant="outline" className="max-md:min-h-11" onClick={() => setDepreciating({ open: true })} disabled={rows.length === 0} title={rows.length === 0 ? t('needsAsset') : undefined}>
                {t('depreciate')}
              </Button>
            )}
            <Button loading={exportXlsx.isPending} size="lg" className="max-md:min-h-11" onClick={() => exportXlsx.mutate()} disabled={exportXlsx.isPending || rows.length === 0} title={rows.length === 0 ? t('needsAsset') : undefined}>
              {t('export')}
            </Button>
          </div>
        }
      />
      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}
      {adding && (
        <AssetFormPanel
          key={
            adding.line
              ? `${adding.line.documentId}-${adding.line.lineNo}`
              : adding.prefill
                ? `guard-${adding.prefill.candidateKey}`
                : `new-${adding.kind}`
          }
          line={adding.line}
          prefill={adding.prefill ?? null}
          initialKind={adding.kind}
          isGlobalOrg={isGlobalOrg}
          regime={activeRegime}
          bookCurrency={bookCurrency}
          onClose={() => setAdding(null)}
        />
      )}
      {depreciating.open && (
        <DepreciationPanel
          key={depreciating.month ?? 'default'}
          slug={slug}
          isGlobalOrg={isGlobalOrg}
          initialMonth={depreciating.month}
          onClose={() => setDepreciating({ open: false })}
        />
      )}
      {ending && <EndPanel key={ending.id} asset={ending} slug={slug} isGlobalOrg={isGlobalOrg} onClose={() => setEnding(null)} />}
      <CapitalizationGuardPanel
        slug={slug}
        canReclassify={canReclassify}
        isGlobalOrg={isGlobalOrg}
        period={guardPeriod}
        fullYear={guardFullYear}
        highlighted={guardHighlighted}
        onClearPeriod={handleClearGuardPeriod}
        onOpenAssetPrefill={(prefill) => setAdding({ line: null, kind: prefill.kind, prefill })}
      />
      <UnregisteredLines canEnter={canEnter} isGlobalOrg={isGlobalOrg} onEnter={(line) => setAdding({ line, kind: line.kind })} />
      <OpeningCheck isGlobalOrg={isGlobalOrg} />
      {rows.length > 0 && (
        <DepreciationScheduleAdvisorCard
          canEnter={canEnter}
          isGlobalOrg={isGlobalOrg}
          bookCurrency={bookCurrency}
          orgSlug={slug}
          onPrepareProposal={(month) => setDepreciating({ open: true, month })}
        />
      )}
      {assets.isPending ? (
        <TableSkeleton columns={head.length} />
      ) : assets.error ? (
        <LoadError error={assets.error} refetch={assets.refetch} isFetching={assets.isFetching} />
      ) : rows.length === 0 ? (
        // The two disabled buttons above wait for a first asset (#3602): the empty state says so and offers it.
        <Empty
          title={t('empty')}
          hint={t('emptyHint')}
          action={
            canEnter ? (
              <Button variant="outline" className="min-h-11" onClick={() => setAdding({ line: null, kind: activeKind })}>
                {t('new')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-4">
          <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as FixedAssetTabFilter)} data-testid="fixed-assets-tabs">
            <TabsList className="h-auto flex-wrap">
              <TabsTrigger value="all" className="min-h-11 px-3 py-2" data-testid="fixed-assets-tab-all">
                <span>{t('tabs.all')}</span>
                <Badge variant="secondary" className="tabular-nums">
                  {rows.length}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="prepaid" className="min-h-11 px-3 py-2" data-testid="fixed-assets-tab-prepaid">
                <span>{isGlobalOrg ? t('intl.tabs.prepaid') : t('tabs.prepaid')}</span>
                <Badge variant="secondary" className="tabular-nums">
                  {prepaidCount}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="fixed_asset" className="min-h-11 px-3 py-2" data-testid="fixed-assets-tab-fixed">
                <span>{isGlobalOrg ? t('intl.tabs.fixed_asset') : t('tabs.fixed_asset')}</span>
                <Badge variant="secondary" className="tabular-nums">
                  {fixedAssetCount}
                </Badge>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-wrap items-center justify-between gap-3" data-testid="fixed-assets-filter-toolbar">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
              <div className="w-full max-w-sm">
                <Input
                  type="search"
                  className="min-h-11"
                  placeholder={searchPlaceholder}
                  aria-label={searchLabel}
                  maxLength={120}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="fixed-assets-search"
                />
              </div>
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label={t('filters.statusGroupLabel')}
                data-testid="fixed-assets-status-filters"
              >
                {FIXED_ASSET_STATUS_FILTERS.map((choice) => {
                  const active = statusFilter === choice;
                  return (
                    <Button
                      key={choice}
                      type="button"
                      size="sm"
                      variant={active ? 'default' : 'outline'}
                      aria-pressed={active}
                      className="gap-1.5 max-md:min-h-11"
                      onClick={() => setStatusFilter(choice)}
                      data-testid={`fixed-assets-status-${choice}`}
                    >
                      <span>{t(`filters.statuses.${choice}`)}</span>
                      <span
                        className={cn(
                          'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                          active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                        )}
                        data-testid={`fixed-assets-status-count-${choice}`}
                      >
                        {f.number(statusCounts[choice])}
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  onClick={handleResetFilters}
                  data-testid="fixed-assets-filter-reset"
                >
                  {t('filters.reset')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={filteredRows.length === 0 && searchQuery === deferredQuery}
                aria-label={t('csv.exportAria')}
                onClick={handleExportCsv}
                data-testid="fixed-assets-export-csv"
              >
                {t('csv.exportButton')}
              </Button>
            </div>
          </div>
          <div
            className="accounting-panel-reveal flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
            data-testid="fixed-assets-filter-banner"
          >
            <p role="status" aria-live="polite" data-testid="fixed-assets-filter-summary">
              {filterSummaryText}
            </p>
          </div>
          <StatStrip columns={4} data-testid="fixed-assets-kpi">
            <StatCard
              label={t('kpi.totalCost')}
              value={<MoneyText>{f.money(summary.totalCost, bookCurrency)}</MoneyText>}
              hint={
                summary.endedCount > 0
                  ? t('kpi.activeAndEndedHint', { active: String(summary.activeCount), ended: String(summary.endedCount) })
                  : t('kpi.activeHint', { active: String(summary.activeCount) })
              }
            />
            <StatCard label={t('kpi.totalPosted')} value={<MoneyText>{f.money(summary.totalPosted, bookCurrency)}</MoneyText>} />
            <StatCard label={t('kpi.totalRemaining')} value={<MoneyText>{f.money(summary.totalRemaining, bookCurrency)}</MoneyText>} />
            <StatCard label={t('kpi.estimatedMonthly')} value={<MoneyText>{f.money(summary.estimatedMonthlyCharge, bookCurrency)}</MoneyText>} />
          </StatStrip>
          {filteredRows.length === 0 ? (
            isFilteredBySearchOrStatus ? (
              <Empty
                compact
                title={isGlobalOrg ? t('intl.filters.noMatchTitle') : t('filters.noMatchTitle')}
                hint={t('filters.noMatchHint')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={handleResetFilters}
                    data-testid="fixed-assets-empty-reset"
                  >
                    {t('filters.reset')}
                  </Button>
                }
              />
            ) : (
              <Empty
                title={
                  activeTab === 'prepaid'
                    ? isGlobalOrg
                      ? t('intl.emptyTab.prepaidTitle')
                      : t('emptyTab.prepaidTitle')
                    : isGlobalOrg
                      ? t('intl.emptyTab.fixedAssetTitle')
                      : t('emptyTab.fixedAssetTitle')
                }
                hint={
                  activeTab === 'prepaid'
                    ? isGlobalOrg
                      ? t('intl.emptyTab.prepaidHint')
                      : t('emptyTab.prepaidHint')
                    : isGlobalOrg
                      ? t('intl.emptyTab.fixedAssetHint')
                      : t('emptyTab.fixedAssetHint')
                }
                action={
                  canEnter ? (
                    <Button variant="outline" className="min-h-11" onClick={() => setAdding({ line: null, kind: activeKind })}>
                      {activeTab === 'prepaid' ? (isGlobalOrg ? t('intl.newPrepaid') : t('newPrepaid')) : t('new')}
                    </Button>
                  ) : undefined
                }
              />
            )
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
              <DataTable head={head} numeric={[3, 4, 5]} stacked>
                {filteredRows.map((a) => (
                  <TableRow key={a.id}>
                    <TableCell className="text-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        {a.name}
                        <Badge variant="outline">{t(`kinds.${a.kind}`)}</Badge>
                        {isFixedAssetFullyDepreciated(a) && (
                          <Badge variant="secondary" className="accounting-status-badge" data-testid="asset-fully-depreciated-badge">
                            {t('filters.statuses.fully_depreciated')}
                          </Badge>
                        )}
                        {a.ended && (
                          <Badge variant="secondary" className="accounting-status-badge">
                            {t('ended', { month: monthLabel(a.ended.month) })}
                          </Badge>
                        )}
                        {isFixedAssetDisposalPending(a) && (
                          <Badge variant="warning" className="accounting-status-badge" data-testid="asset-disposal-pending-badge">
                            {t('filters.statuses.disposal_pending')}
                          </Badge>
                        )}
                      </div>
                      {a.ended && <div className="mt-1 text-xs text-subtle-foreground">{a.ended.reason}</div>}
                      {canEnter && !a.ended && (
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto justify-start px-0 py-0 text-xs max-md:min-h-11 max-md:py-2"
                          data-testid="end-asset-action"
                          onClick={() => setEnding(a)}
                        >
                          {t('end')}
                        </Button>
                      )}
                      {a.ended && a.kind === 'fixed_asset' && a.disposal === 'can_propose' && canEnter && (
                        <Button type="button" variant="outline" size="sm" className="mt-2 min-h-11" data-testid="repropose-disposal" onClick={() => setEnding(a)}>
                          {t('repropose')}
                        </Button>
                      )}
                      {a.kind === 'fixed_asset' && (a.disposal === 'waiting' || (a.ended && (a.disposal === 'done' || a.disposal === 'not_tracked'))) && (
                        <div className="mt-1 text-xs text-muted-foreground" data-testid="disposal-status" data-disposal={a.disposal}>
                          {t(`disposalStatus.${a.disposal}`)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell data-label={t('columns.accounts')} className="font-mono text-xs text-muted-foreground">
                      {[a.assetAccount, a.accumulatedAccount, a.expenseAccount].filter(Boolean).join(' · ')}
                    </TableCell>
                    <TableCell data-label={t('columns.schedule')} className="text-xs text-muted-foreground">
                      {t('schedule', { start: monthLabel(a.startMonth), last: monthLabel(a.lastMonth), months: String(a.months) })}
                      {a.broughtForward && <div>{t('carriedLine', { amount: f.money(a.broughtForward.amount, bookCurrency), months: String(a.broughtForward.months) })}</div>}
                      <div>{a.lastPostedMonth ? t('postedThrough', { month: monthLabel(a.lastPostedMonth), count: String(a.postedMonths) }) : t('notPosted')}</div>
                    </TableCell>
                    <TableCell data-label={t('columns.cost')} className="text-right text-foreground tabular-nums">{f.money(a.cost, bookCurrency)}</TableCell>
                    <TableCell data-label={t('columns.posted')} className="text-right text-muted-foreground tabular-nums">{f.money(a.posted, bookCurrency)}</TableCell>
                    <TableCell data-label={t('columns.remaining')} className="text-right text-foreground tabular-nums">{f.money(a.remaining, bookCurrency)}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}
        </div>
      )}
    </PageCanvas>
  );
}
