// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  isReservedOrgSlug,
  isValidOrgSlugFormat,
  normalizeOrgSlug,
  normalizeTaxCode,
  PROFILE_OBLIGATIONS,
  type LocalizationPack,
  type TaxProfile,
} from '@ludy/kernel-contract';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ORG_COUNTRIES, countryLabel, orgLocaleCopy } from '../../lib/org-locale.ts';
import { TaxCodeFieldRow, TaxLookupButton, TaxLookupCard, usePartyTaxLookup } from '../../components/tax-lookup-card.tsx';
import { InfoTip } from '../../components/info-tip.tsx';
import { StepUpPrompt } from '../../components/two-factor.tsx';
import { ErrorText, FieldError, fieldControl, LoadError, Spinner, useFieldErrors } from '../../components/ui.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';

// Owner only. One idempotency key per confirmation, so a retried request never rotates twice. R3 (#113): without a
// second factor in the last 5 minutes the server answers STEP_UP_REQUIRED and the step-up prompt asks for one; the
// key is kept until a rotation succeeds, so the retry after the code can still rotate at most once.
export function RotateInboundAddress() {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const [confirming, setConfirming] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [rotated, setRotated] = useState<string | null>(null);
  const rotate = useMutation(
    orpc.org.rotateInbound.mutationOptions({
      onSuccess: (result) => {
        setConfirming(false);
        setRotated(result.inboundAddress);
        setIdempotencyKey(crypto.randomUUID());
        void queryClient.invalidateQueries();
      },
    }),
  );
  const rotateNow = () => rotate.mutate({ idempotencyKey });

  if (!confirming) {
    return (
      <div className="mt-4 space-y-2">
        {rotated && (
          <div className="rounded-lg border bg-muted p-3 text-sm" role="status">
            <p className="text-muted-foreground">{t('rotated')}</p>
            <p className="mt-1 break-all font-mono text-foreground">{rotated}</p>
          </div>
        )}
        <Button
          variant="destructive"
          onClick={() => {
            rotate.reset();
            setConfirming(true);
          }}
        >
          {t('rotate')}
        </Button>
      </div>
    );
  }
  return (
    <div className="mt-4 space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm" role="alertdialog" aria-label={t('rotateLabel')}>
      <p className="font-medium text-foreground">{t('rotateTitle')}</p>
      <p className="text-muted-foreground">{t('rotateBody')}</p>
      <p className="text-subtle-foreground">{t('rotateMfa')}</p>
      <div className="flex gap-2">
        <Button variant="destructive" loading={rotate.isPending} onClick={rotateNow}>
          {t('rotateConfirm')}
        </Button>
        <Button
          variant="ghost"
          disabled={rotate.isPending}
          onClick={() => {
            rotate.reset();
            setConfirming(false);
          }}
        >
          {tc('cancel')}
        </Button>
      </div>
      {rotate.error &&
        (isStepUpRequired(rotate.error) ? (
          <StepUpPrompt action={t('stepUpRotate')} onVerified={rotateNow} />
        ) : (
          <ErrorText>{errorMessage(rotate.error)}</ErrorText>
        ))}
    </div>
  );
}

// The org's own tax code (MST, issue #313): an e-invoice whose seller has it is read as a sale. Owners and admins edit
// it; everyone else sees it.
//
// With the registry lookup on (M3-2, #7227), the code typed or on file can be looked up: the registry's name, address and status
// show beside the company's own, and an empty address is filled from it with one tap (a filled one is never overwritten).
export function TaxCodeField({ taxCode, canManage, name, address }: { taxCode: string | null; canManage: boolean; name: string; address: string | null }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(taxCode ?? '');
  const inputId = useId();
  // Checked here on leaving the field and on submit, the error under it (DESIGN.md 4.2); the server checks again.
  const fields = useFieldErrors<'taxCode'>(() => (!value.trim() || normalizeTaxCode(value) ? null : t('taxCodeInvalid')));
  // Only owners and admins look up: the lookup is there to fill what they may edit.
  const lookup = usePartyTaxLookup(editing ? value : (taxCode ?? ''), canManage);
  const fillAddress = useMutation(
    orpc.org.setAddress.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }),
          // Printable voucher sheets embed the default entity's address (#14262).
          queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() }),
        ]);
      },
    }),
  );
  const save = useMutation(
    orpc.org.setTaxCode.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }),
          // The default legal entity has the org's tax code (#1278).
          queryClient.invalidateQueries({ queryKey: orpc.legalEntities.list.key() }),
          // Printable voucher sheets embed the default entity's tax code (#14262).
          queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() }),
        ]);
      },
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!fields.check('taxCode')) {
      document.getElementById(inputId)?.focus();
      return;
    }
    save.mutate({ taxCode: value.trim() ? value.trim() : null });
  };
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-subtle-foreground">
        <span>{t('taxCode')}</span>
        <InfoTip label={t('taxCode')}>
          <p>{t('taxCodeHint')}</p>
        </InfoTip>
      </dt>
      {editing ? (
        <form onSubmit={submit} aria-label={t('taxCode')} className="mt-1 flex flex-wrap items-center gap-2">
          <TaxCodeFieldRow lookup={lookup}>
            {(inputClassName) => (
              <Input
                {...fieldControl(inputId, { error: Boolean(fields.of('taxCode')) })}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  fields.edit('taxCode');
                }}
                onBlur={(e) => fields.blur('taxCode', e.target.value)}
                maxLength={20}
                placeholder="0101234567"
                aria-label={t('taxCode')}
                className={inputClassName ?? 'w-48 max-w-full font-mono'}
              />
            )}
          </TaxCodeFieldRow>
          <Button loading={save.isPending} type="submit" size="sm">
            {t('taxCodeSave')}
          </Button>
          <Button type="button" size="sm" variant="outline" 
            onClick={() => {
              setEditing(false);
              setValue(taxCode ?? '');
              fields.reset();
              save.reset();
            }}
          >
            {tc('cancel')}
          </Button>
          {/* After the buttons, so an error shown on blur never moves them from under a click on Cancel. */}
          <FieldError id={inputId} className="w-full">
            {fields.of('taxCode')}
          </FieldError>
        </form>
      ) : (
        <dd className="flex flex-wrap items-center gap-2">
          <span className={taxCode ? 'font-mono text-foreground' : 'text-subtle-foreground'}>{taxCode ?? t('taxCodeUnset')}</span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
              {taxCode ? t('taxCodeChange') : t('taxCodeSet')}
            </Button>
          )}
          {canManage && lookup.canLookup && <TaxLookupButton isPending={lookup.isPending} onClick={lookup.lookUpNow} />}
        </dd>
      )}
      {canManage && (
        <dd>
        <TaxLookupCard
          lookup={lookup}
          currentName={name}
          currentAddress={address ?? ''}
          className="mt-2"
          // The company has no rename here, so the name is shown for comparison only.
          onFillName={() => {}}
          onFillAddress={(next) => {
            if (!address?.trim() && !fillAddress.isPending) fillAddress.mutate({ address: next });
          }}
        />
        </dd>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      {fillAddress.error && <ErrorText>{errorMessage(fillAddress.error)}</ErrorText>}
    </div>
  );
}

// How often the org files its VAT return (issue #318), for the deadline on the multi-client home screen. Owners and
// admins choose it; everyone else sees it.
export function VatFilingPeriodField({ period, canManage }: { period: 'month' | 'quarter' | null; canManage: boolean }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const id = useId();
  const [editing, setEditing] = useState(false);
  const save = useMutation(
    orpc.org.setVatFilingPeriod.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await queryClient.invalidateQueries({ queryKey: orpc.org.get.key() });
        await queryClient.invalidateQueries({ queryKey: orpc.me.clients.key() });
      },
    }),
  );
  const label = (value: 'month' | 'quarter' | null) => (value === 'month' ? t('vatFilingMonth') : value === 'quarter' ? t('vatFilingQuarter') : t('vatFilingUnset'));
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-subtle-foreground">
        <label htmlFor={editing ? id : undefined}>{t('vatFilingPeriod')}</label>
        <InfoTip label={t('vatFilingPeriod')}>
          <p>{t('vatFilingHint')}</p>
        </InfoTip>
      </dt>
      {editing ? (
        <dd className="mt-1 flex flex-wrap items-center gap-2">
          <NativeSelect
            id={id}
            size="sm"
            value={period ?? ''}
            disabled={save.isPending}
            onChange={(e) => save.mutate({ vatFilingPeriod: e.target.value === 'month' || e.target.value === 'quarter' ? e.target.value : null })}
          >
            <NativeSelectOption value="">{t('vatFilingUnset')}</NativeSelectOption>
            <NativeSelectOption value="month">{t('vatFilingMonth')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('vatFilingQuarter')}</NativeSelectOption>
          </NativeSelect>
          {save.isPending && <Spinner />}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setEditing(false);
              save.reset();
            }}
          >
            {tc('cancel')}
          </Button>
        </dd>
      ) : (
        <dd className="flex flex-wrap items-center gap-2">
          <span className={period ? 'text-foreground' : 'text-subtle-foreground'}>{label(period)}</span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" aria-label={`${t('edit')}: ${t('vatFilingPeriod')}`} onClick={() => setEditing(true)}>
              {t('edit')}
            </Button>
          )}
        </dd>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}

// The tax calendar (issue #921): which recurring obligations apply to the org besides the VAT return, its PIT
// withholding frequency and the last month of its fiscal year, for the home screen's list of what is due. Owners and
// admins choose; everyone else sees the setting.
export function TaxCalendarField({ canManage }: { canManage: boolean }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const tt = useTranslations('taxCalendar');
  const profile = useQuery(orpc.org.taxProfile.queryOptions());
  const [draft, setDraft] = useState<TaxProfile | null>(null);
  const [editing, setEditing] = useState(false);
  const save = useMutation(
    orpc.org.setTaxProfile.mutationOptions({
      onSuccess: async () => {
        setDraft(null);
        setEditing(false);
        await queryClient.invalidateQueries();
      },
    }),
  );
  const pitId = useId();
  const fyId = useId();
  // The stored calendar is not shown as empty while it loads.
  if (profile.isLoading) {
    return (
      <div>
        <dt className="text-subtle-foreground">{t('taxCalendar')}</dt>
        <dd className="mt-1">
          <Spinner />
        </dd>
      </div>
    );
  }
  // A failed read is not an empty calendar: nothing is shown as stored and nothing can be edited from empty defaults, which a save would write over the real one.
  if (profile.error && !profile.data) {
    return (
      <div>
        <dt className="text-subtle-foreground">{t('taxCalendar')}</dt>
        <dd className="mt-1">
          <LoadError error={profile.error} refetch={() => profile.refetch()} isFetching={profile.isFetching} />
        </dd>
      </div>
    );
  }
  const stored: TaxProfile = profile.data
    ? { obligations: profile.data.obligations, pitFilingPeriod: profile.data.pitFilingPeriod, fiscalYearEndMonth: profile.data.fiscalYearEndMonth }
    : { obligations: [], pitFilingPeriod: null, fiscalYearEndMonth: 12 };
  const current = editing ? (draft ?? stored) : stored;
  const toggle = (o: TaxProfile['obligations'][number], on: boolean) =>
    setDraft({ ...current, obligations: on ? [...current.obligations, o] : current.obligations.filter((x) => x !== o) });
  const periodLabel = (value: 'month' | 'quarter' | null) => (value === 'month' ? t('vatFilingMonth') : value === 'quarter' ? t('vatFilingQuarter') : t('vatFilingUnset'));
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-subtle-foreground">
        <span>{t('taxCalendar')}</span>
        <InfoTip label={t('taxCalendar')}>
          <p>{t('taxCalendarHint')}</p>
        </InfoTip>
      </dt>
      {editing ? (
        <dd className="mt-1 space-y-2">
          <ul className="space-y-1">
            {PROFILE_OBLIGATIONS.map((o) => (
              <li key={o} className="flex items-center gap-2">
                <label className="flex items-center gap-2">
                  <Checkbox checked={current.obligations.includes(o)} disabled={save.isPending} onCheckedChange={(checked) => toggle(o, checked)} />
                  <span>{tt(`obligations.${o}`)}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {current.obligations.includes('pit_withholding') && (
              <span className="flex items-center gap-2">
                <label htmlFor={pitId} className="text-muted-foreground">
                  {t('pitFilingPeriod')}
                </label>
                <NativeSelect
                  id={pitId}
                  size="sm"
                  value={current.pitFilingPeriod ?? ''}
                  disabled={save.isPending}
                  onChange={(e) => setDraft({ ...current, pitFilingPeriod: e.target.value === 'month' || e.target.value === 'quarter' ? e.target.value : null })}
                >
                  <NativeSelectOption value="">{t('vatFilingUnset')}</NativeSelectOption>
                  <NativeSelectOption value="month">{t('vatFilingMonth')}</NativeSelectOption>
                  <NativeSelectOption value="quarter">{t('vatFilingQuarter')}</NativeSelectOption>
                </NativeSelect>
              </span>
            )}
            <span className="flex items-center gap-2">
              <label htmlFor={fyId} className="text-muted-foreground">
                {t('fiscalYearEnd')}
              </label>
              <NativeSelect
                id={fyId}
                size="sm"
                value={String(current.fiscalYearEndMonth)}
                disabled={save.isPending}
                onChange={(e) => setDraft({ ...current, fiscalYearEndMonth: Number(e.target.value) })}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('fiscalYearEndMonth', { month: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button loading={save.isPending} size="sm" disabled={!draft} onClick={() => save.mutate(current)}>
              {t('taxCalendarSave')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setEditing(false);
                setDraft(null);
                save.reset();
              }}
            >
              {tc('cancel')}
            </Button>
          </div>
        </dd>
      ) : (
        <dd className="flex flex-wrap items-start gap-2">
          <span className={stored.obligations.length > 0 ? 'min-w-0 break-words text-foreground' : 'min-w-0 break-words text-subtle-foreground'}>
            {stored.obligations.length > 0 ? stored.obligations.map((o) => tt(`obligations.${o}`)).join(', ') : t('taxCalendarNone')}
            {stored.obligations.includes('pit_withholding') && ` (${t('pitFilingPeriod')}: ${periodLabel(stored.pitFilingPeriod)})`}
            {` · ${t('fiscalYearEnd')} ${t('fiscalYearEndMonth', { month: String(stored.fiscalYearEndMonth) })}`}
          </span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" aria-label={`${t('edit')}: ${t('taxCalendar')}`} onClick={() => setEditing(true)}>
              {t('edit')}
            </Button>
          )}
        </dd>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}

// Approval reminders (issue #676): after how many days a pending proposal reminds the people who may approve it, and
// after how many its owners are told. Expiry (#876): after how many days a proposal still pending expires; it needs the
// owners' escalation and comes after it, so only longer choices are offered. Owners and admins choose; everyone else
// sees the setting.
const REMIND_DAYS = [1, 2, 3, 5, 7] as const;
const ESCALATE_DAYS = [2, 3, 5, 7, 14] as const;
const EXPIRE_DAYS = [7, 14, 30, 60, 90] as const;
type PolicyField = 'remindAfterDays' | 'escalateAfterDays' | 'expireAfterDays';

export function ProposalRemindersField({ canManage }: { canManage: boolean }) {
  const t = useTranslations('settings');
  const remindId = useId();
  const escalateId = useId();
  const expireId = useId();
  // Set when a change of the escalation turned expiry off with it, so the user is told.
  const [expiryTurnedOff, setExpiryTurnedOff] = useState(false);
  const [editing, setEditing] = useState(false);
  const policy = useQuery(orpc.org.proposalPolicy.queryOptions());
  const save = useMutation(
    orpc.org.setProposalPolicy.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.org.proposalPolicy.key() });
      },
    }),
  );
  const current = save.isPending && save.variables ? save.variables : (policy.data ?? { remindAfterDays: null, escalateAfterDays: null, expireAfterDays: null });
  const off = (field: PolicyField) => (field === 'expireAfterDays' ? t('expireOff') : t('reminderOff'));
  const label = (field: PolicyField, days: number | null) => (days === null ? off(field) : t('reminderDays', { days: String(days) }));
  const choose = (field: PolicyField, raw: string) => {
    const next = { ...current, [field]: raw === '' ? null : Number(raw) };
    // Expiry comes after the escalation: turning the escalation off, or past the expiry, turns expiry off with it.
    const turnsOff = next.expireAfterDays !== null && (next.escalateAfterDays === null || next.expireAfterDays <= next.escalateAfterDays);
    if (turnsOff) next.expireAfterDays = null;
    setExpiryTurnedOff(turnsOff);
    save.mutate(next);
  };
  const escalation = current.escalateAfterDays;
  const expireOptions = escalation === null ? [] : EXPIRE_DAYS.filter((d) => d > escalation);
  const select = (id: string, field: PolicyField, options: readonly number[]) => (
    <NativeSelect
      id={id}
      size="sm"
      value={current[field] === null ? '' : String(current[field])}
      disabled={save.isPending || policy.isLoading || (field === 'expireAfterDays' && escalation === null)}
      onChange={(e) => choose(field, e.target.value)}
    >
      <NativeSelectOption value="">{off(field)}</NativeSelectOption>
      {options.map((d) => (
        <NativeSelectOption key={d} value={String(d)}>
          {t('reminderDays', { days: String(d) })}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
  const fields = [
    { id: remindId, field: 'remindAfterDays', text: t('remindAfter'), options: REMIND_DAYS },
    { id: escalateId, field: 'escalateAfterDays', text: t('escalateAfter'), options: ESCALATE_DAYS },
    { id: expireId, field: 'expireAfterDays', text: t('expireAfter'), options: expireOptions },
  ] as const satisfies readonly { id: string; field: PolicyField; text: string; options: readonly number[] }[];
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-subtle-foreground">
        <span>{t('proposalReminders')}</span>
        <InfoTip label={t('proposalReminders')}>
          <p>{t('proposalRemindersHint')}</p>
          <p className="mt-1">{t('proposalExpiryHint')}</p>
        </InfoTip>
      </dt>
      {editing ? (
        <dd className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
          {fields.map((f) => (
            <span key={f.field} className="flex items-center gap-2">
              <label htmlFor={f.id} className="text-muted-foreground">
                {f.text}
              </label>
              {select(f.id, f.field, f.options)}
            </span>
          ))}
          {save.isPending && <Spinner />}
          <Button type="button" size="sm" variant="outline" disabled={save.isPending} onClick={() => setEditing(false)}>
            {t('done')}
          </Button>
        </dd>
      ) : (
        <dd className="flex flex-wrap items-start gap-2">
          <span className="space-y-0.5">
            {fields.map((f) => (
              <span key={f.field} className="block">
                <span className="text-muted-foreground">{f.text}: </span>
                <span className={current[f.field] === null ? 'text-subtle-foreground' : 'text-foreground'}>{label(f.field, current[f.field])}</span>
              </span>
            ))}
          </span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" aria-label={`${t('edit')}: ${t('proposalReminders')}`} onClick={() => setEditing(true)}>
              {t('edit')}
            </Button>
          )}
        </dd>
      )}
      {expiryTurnedOff && (
        <dd className="mt-1 text-xs text-warning" role="status">
          {t('expiryTurnedOff')}
        </dd>
      )}
      {policy.error && <LoadError error={policy.error} refetch={() => policy.refetch()} isFetching={policy.isFetching} />}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}

// The org's address as the tax registry records it (issue #324). Owners and admins edit it; everyone else sees it.
export function AddressField({ address, canManage }: { address: string | null; canManage: boolean }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(address ?? '');
  const save = useMutation(
    orpc.org.setAddress.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }),
          // Printable voucher sheets embed the default entity's address (#14262).
          queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() }),
        ]);
      },
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({ address: value.trim() ? value.trim() : null });
  };
  return (
    <div>
      <dt className="text-subtle-foreground">{t('address')}</dt>
      {editing ? (
        <form onSubmit={submit} aria-label={t('address')} className="mt-1 flex flex-wrap items-center gap-2">
          <Input value={value} onChange={(e) => setValue(e.target.value)} maxLength={500} aria-label={t('address')} className="min-w-0 basis-full sm:min-w-64 sm:flex-1" />
          <Button loading={save.isPending} type="submit" size="sm">
            {t('addressSave')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setEditing(false);
              setValue(address ?? '');
              save.reset();
            }}
          >
            {tc('cancel')}
          </Button>
        </form>
      ) : (
        <dd className="flex flex-wrap items-center gap-2">
          <span className={address ? 'break-words text-foreground' : 'text-subtle-foreground'}>{address ?? t('addressUnset')}</span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
              {address ? t('addressChange') : t('addressSet')}
            </Button>
          )}
        </dd>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}

// The org's contact email (issue #669): where Ludy sends the requests for missing purchase invoices. Owners and admins
// edit it; everyone else sees it.
export function ContactEmailField({ email, canManage }: { email: string | null; canManage: boolean }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(email ?? '');
  const save = useMutation(
    orpc.org.setContactEmail.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        // The reconciliation screen's request card reads the contact email from its own query.
        await Promise.all([queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }), queryClient.invalidateQueries({ queryKey: orpc.missingInvoices.status.key() })]);
      },
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({ email: value.trim() ? value.trim() : null });
  };
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-subtle-foreground">
        <span>{t('contactEmail')}</span>
        <InfoTip label={t('contactEmail')}>
          <p>{t('contactEmailHint')}</p>
        </InfoTip>
      </dt>
      {editing ? (
        <form onSubmit={submit} aria-label={t('contactEmail')} className="mt-1 flex flex-wrap items-center gap-2">
          <Input type="email" value={value} onChange={(e) => setValue(e.target.value)} maxLength={320} aria-label={t('contactEmail')} className="min-w-0 basis-full sm:min-w-64 sm:flex-1" />
          <Button loading={save.isPending} type="submit" size="sm">
            {t('contactEmailSave')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setEditing(false);
              setValue(email ?? '');
              save.reset();
            }}
          >
            {tc('cancel')}
          </Button>
        </form>
      ) : (
        <dd className="flex flex-wrap items-center gap-2">
          <span className={email ? 'break-all text-foreground' : 'text-subtle-foreground'}>{email ?? t('contactEmailUnset')}</span>
          {canManage && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
              {email ? t('contactEmailChange') : t('contactEmailSet')}
            </Button>
          )}
        </dd>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}

// Owner-only org slug rename (issue #8759, lowered to R2 owner-confirmed per owner decision JOY 2026-12-15, #8971):
// 1-step inline confirmation with live URL preview, concise link-change notice, inline error feedback, and automatic
// navigation to the new /<slug>/settings URL on success.
export function OrgSlugField({ slug }: { slug: string }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const navigate = useNavigate();
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(slug);

  const normalized = normalizeOrgSlug(value);
  const validateSlug = (raw: string): string | null => {
    const candidate = normalizeOrgSlug(raw);
    if (!candidate) return t('slugInvalid');
    if (isReservedOrgSlug(candidate)) return t('slugReserved');
    if (!isValidOrgSlugFormat(candidate)) return t('slugInvalid');
    return null;
  };
  const fields = useFieldErrors<'slug'>(() => validateSlug(value));

  const rename = useMutation(
    orpc.org.renameSlug.mutationOptions({
      onSuccess: async (result) => {
        setEditing(false);
        setValue(result.slug);
        await navigate({ to: '/$slug/settings', params: { slug: result.slug }, replace: true });
        void queryClient.invalidateQueries({ queryKey: orpc.me.get.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.org.get.key() });
        toast(t('slugRenamed', { slug: result.slug }));
      },
    }),
  );

  const origin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null' ? window.location.origin : 'https://app.ludy.vn';
  const previewSlug = normalized || slug;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!fields.check('slug')) {
      document.getElementById(inputId)?.focus();
      return;
    }
    if (normalized === slug || rename.isPending) return;
    rename.mutate({ slug: normalized });
  };

  if (!editing) {
    return (
      <dd className="mt-1 flex flex-wrap items-center gap-2">
        <span className="break-all font-mono text-foreground" data-testid="org-slug-value">
          {slug}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 sm:min-h-8"
          data-testid="org-slug-edit"
          onClick={() => {
            setValue(slug);
            fields.reset();
            rename.reset();
            setEditing(true);
          }}
        >
          {t('slugChange')}
        </Button>
      </dd>
    );
  }

  return (
    <dd className="mt-1">
      <form onSubmit={submit} aria-label={t('slug')} className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            {...fieldControl(inputId, { error: Boolean(fields.of('slug')) })}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              fields.edit('slug');
              rename.reset();
            }}
            onBlur={(e) => fields.blur('slug', e.target.value)}
            maxLength={48}
            autoComplete="off"
            spellCheck={false}
            aria-label={t('slug')}
            data-testid="org-slug-input"
            className="max-w-xs font-mono"
          />
          <Button
            type="submit"
            size="sm"
            className="min-h-11 sm:min-h-8"
            loading={rename.isPending}
            disabled={normalized === slug || Boolean(validateSlug(value)) || rename.isPending}
            data-testid="org-slug-confirm"
          >
            {t('slugConfirmAction')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 sm:min-h-8"
            disabled={rename.isPending}
            data-testid="org-slug-cancel"
            onClick={() => {
              setEditing(false);
              setValue(slug);
              fields.reset();
              rename.reset();
            }}
          >
            {tc('cancel')}
          </Button>
        </div>
        <FieldError id={inputId}>{fields.of('slug')}</FieldError>
        <p className="break-words text-xs text-subtle-foreground" data-testid="org-slug-preview">
          <span>{t('slugPreview')} </span>
          <span className="break-all font-mono text-foreground">{`${origin}/${previewSlug}`}</span>
        </p>
        <p className="break-words text-xs text-muted-foreground" role="note">
          {t('slugWarning')}
        </p>
        {rename.error && <ErrorText>{errorMessage(rename.error)}</ErrorText>}
      </form>
    </dd>
  );
}

// Org region/pack, ISO-2 country, and base currency (Global Mode v1 Slice 1, #11155).
// Owners and admins can update these settings; all members can inspect them.
export function OrgLocaleField({
  countryCode,
  localizationPack,
  baseCurrency,
  canManage,
}: {
  countryCode: string;
  localizationPack: LocalizationPack;
  baseCurrency: string;
  canManage: boolean;
}) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const locale = useLocale();
  const copy = orgLocaleCopy(locale);
  const packId = useId();
  const countryId = useId();
  const [editing, setEditing] = useState(false);
  const [nextPack, setNextPack] = useState<LocalizationPack>(localizationPack);
  const [nextCountry, setNextCountry] = useState(countryCode);

  const save = useMutation(
    orpc.org.setLocale.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.me.get.key() }),
          // Printable voucher sheets format labels, signatures, and words from the org locale pack (#14262).
          queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() }),
        ]);
      },
    }),
  );

  const unchanged = nextPack === localizationPack && nextCountry === countryCode;

  const countryOptions = ORG_COUNTRIES.some((c) => c.code === nextCountry)
    ? ORG_COUNTRIES
    : [{ code: nextCountry, labelEn: nextCountry, labelVi: nextCountry }, ...ORG_COUNTRIES];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged || save.isPending) return;
    save.mutate({
      localizationPack: nextPack,
      countryCode: nextCountry,
    });
  };

  return (
    <div data-testid="org-locale-field">
      <dt className="text-subtle-foreground">{copy.settingsTitle}</dt>
      {editing ? (
        <dd className="mt-1">
          <form onSubmit={submit} aria-label={copy.settingsTitle} className="space-y-3">
            <div className="grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-3 *:min-w-0">
              <div className="space-y-1">
                <label htmlFor={packId} className="block text-xs text-muted-foreground">
                  {copy.settingsPackLabel}
                </label>
                <NativeSelect
                  id={packId}
                  size="sm"
                  value={nextPack}
                  disabled={save.isPending}
                  onChange={(e) => setNextPack(e.target.value === 'global' ? 'global' : 'vn')}
                  className="min-h-11 w-full sm:min-h-9"
                  data-testid="org-locale-pack-select"
                >
                  <NativeSelectOption value="vn" disabled={baseCurrency !== 'VND'}>
                    {copy.regionVietnam}
                  </NativeSelectOption>
                  <NativeSelectOption value="global">{copy.regionGlobal}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <label htmlFor={countryId} className="block text-xs text-muted-foreground">
                  {copy.settingsCountryLabel}
                </label>
                <NativeSelect
                  id={countryId}
                  size="sm"
                  value={nextCountry}
                  disabled={save.isPending}
                  onChange={(e) => setNextCountry(e.target.value)}
                  className="min-h-11 w-full sm:min-h-9"
                  data-testid="org-locale-country-select"
                >
                  {countryOptions.map((c) => (
                    <NativeSelectOption key={c.code} value={c.code}>
                      {countryLabel(c.code, locale)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <span className="block text-xs text-muted-foreground">{copy.settingsCurrencyLabel}</span>
                <Input
                  readOnly
                  aria-readonly="true"
                  aria-label={copy.settingsCurrencyLabel}
                  value={baseCurrency}
                  className="min-h-11 w-full cursor-default bg-muted/50 font-mono text-foreground sm:min-h-9"
                  data-testid="org-locale-currency-readonly"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className="min-h-11 sm:min-h-8"
                loading={save.isPending}
                disabled={unchanged || save.isPending}
                data-testid="org-locale-save"
              >
                {copy.settingsSave}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-8"
                disabled={save.isPending}
                onClick={() => {
                  setEditing(false);
                  setNextPack(localizationPack);
                  setNextCountry(countryCode);
                  save.reset();
                }}
              >
                {tc('cancel')}
              </Button>
            </div>
            {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          </form>
        </dd>
      ) : (
        <dd className="mt-1 flex flex-wrap items-center gap-2">
          <span className="text-foreground" data-testid="org-locale-value">
            {localizationPack === 'global' ? copy.regionGlobal : copy.regionVietnam}
            {' · '}
            {countryLabel(countryCode, locale)}
            {' · '}
            <span className="font-mono">{baseCurrency}</span>
          </span>
          {canManage && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 sm:min-h-8"
              aria-label={`${t('edit')}: ${copy.settingsTitle}`}
              data-testid="org-locale-edit"
              onClick={() => {
                setNextPack(localizationPack);
                setNextCountry(countryCode);
                save.reset();
                setEditing(true);
              }}
            >
              {t('edit')}
            </Button>
          )}
        </dd>
      )}
      <dd className="mt-1 break-words text-xs text-subtle-foreground">{copy.settingsHint}</dd>
    </div>
  );
}
