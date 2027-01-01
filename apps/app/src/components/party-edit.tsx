// Editing a party (#887), shared by the vendors and customers (#670) screens: its name and contact details, and marking
// it as a duplicate of another or separating its duplicates. `ns` picks the screen's own words (a vendor, a customer).
// The server enforces the roles and every rule; these forms show its reason when it refuses.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { normalizePartyWebsite, normalizeTaxCode, type Party } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { TaxCodeFieldRow, TaxLookupCard, usePartyTaxLookup } from './tax-lookup-card.tsx';
import { ErrorText, FieldError, fieldControl, fieldHintId, focusFirstInvalid, isEmailAddress, useFieldErrors } from './ui.tsx';

export type PartyScreen = 'vendors' | 'customers' | 'contacts';
// What the forms need of a party: a vendor of the vendors list or a customer of the customers list.
export type EditableParty = Pick<Party, 'id' | 'name' | 'taxCode' | 'address' | 'email' | 'phone' | 'version' | 'duplicates'>;
// Minimal target shape required by the merge picker so CRM contacts/companies can reuse MergeParty directly.
export type MergePartyTarget = Pick<Party, 'id' | 'name' | 'taxCode'>;
// What the edit form needs: the contacts list has no duplicates to show, and carries optional profile fields.
export type EditableFields = Omit<EditableParty, 'duplicates'> & {
  jobTitle?: string | null;
  website?: string | null;
};

// All party lists, CRM detail/list queries, deals, activities, loyalty, duplicate hints, and voucher print payloads refresh together.
export const refreshParties = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.parties.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.key() });
  // The deal form's customer search reads the parties too: a contact just added must be found by it.
  void queryClient.invalidateQueries({ queryKey: orpc.crm.parties.key() });
  // Printable voucher sheets embed counterparty name and address.
  void queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() });
};

// A party's name and contact details, edited in a row under it by owners, admins and members. The version read goes
// back with the save, so an edit made meanwhile by someone else is refused rather than overwritten. A tax code can be
// added but not changed: it is how invoices find their party.
// kind: set only by the contacts screen (#2438), which lets a person or a company be switched when nothing points at it: the select shows with one plain line saying
// when it works, and the server's refusal shows if it does not.
export function EditParty({ party, ns, onDone, kind }: { party: EditableFields; ns: PartyScreen; onDone: () => void; kind?: 'person' | 'organization' }) {
  const t = useTranslations(ns);
  const tc = useTranslations('common');
  const showProfileFields = ns === 'contacts' || party.jobTitle !== undefined || party.website !== undefined;
  const [form, setForm] = useState({
    kind: kind ?? 'person',
    name: party.name,
    taxCode: party.taxCode ?? '',
    address: party.address ?? '',
    email: party.email ?? '',
    phone: party.phone ?? '',
    jobTitle: party.jobTitle ?? '',
    website: party.website ?? '',
  });
  const save = useMutation(
    orpc.parties.update.mutationOptions({
      onSuccess: () => {
        refreshParties();
        onDone();
      },
    }),
  );
  const taxCodeLocked = party.taxCode !== null;
  const taxLookup = usePartyTaxLookup(form.taxCode);
  // The name, a new tax code, the email and website are checked here, each error under its field, on leaving it and on submit
  // (DESIGN.md §4.2, #2004); the server checks again.
  const fields = useFieldErrors<'name' | 'taxCode' | 'email' | 'website'>((key) => {
    if (key === 'name') return form.name.trim() ? null : t('nameRequired');
    if (key === 'taxCode') return taxCodeLocked || !form.taxCode.trim() || normalizeTaxCode(form.taxCode) ? null : t('taxCodeInvalid');
    if (key === 'email') return !form.email.trim() || isEmailAddress(form.email) ? null : t('emailInvalid');
    return !form.website.trim() || normalizePartyWebsite(form.website) !== undefined ? null : t('websiteInvalid');
  });
  const field = (key: Exclude<keyof typeof form, 'kind'>, props: { type?: string; maxLength: number; disabled?: boolean; required?: boolean }, hint = false) => {
    const id = `party-${party.id}-${key}`;
    const checked = key === 'name' || key === 'taxCode' || key === 'email' || key === 'website' ? key : null;
    const error = checked ? fields.of(checked) : undefined;
    const renderInput = (className: string | undefined) => (
      <Input
        {...fieldControl(id, { hint, error: Boolean(error) })}
        className={className}
        value={form[key]}
        onChange={(e) => {
          setForm({ ...form, [key]: e.target.value });
          if (checked) fields.edit(checked);
        }}
        onBlur={(e) => {
          if (checked) fields.blur(checked, e.target.value);
          if (key === 'taxCode' && !taxCodeLocked) taxLookup.triggerOnBlur(e.target.value);
        }}
        {...props}
      />
    );
    return (
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>{t(`fields.${key}`)}</Label>
        {key === 'taxCode' ? <TaxCodeFieldRow lookup={taxLookup}>{renderInput}</TaxCodeFieldRow> : renderInput(undefined)}
        <FieldError id={id}>{error}</FieldError>
      </div>
    );
  };
  const orNull = (value: string) => (value.trim() === '' ? null : value);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!fields.checkAll(showProfileFields ? ['name', 'taxCode', 'email', 'website'] : ['name', 'taxCode', 'email'])) {
      focusFirstInvalid(e.currentTarget);
      return;
    }
    save.mutate({
      partyId: party.id,
      version: party.version,
      name: form.name,
      taxCode: orNull(form.taxCode),
      address: orNull(form.address),
      email: orNull(form.email),
      phone: orNull(form.phone),
      ...(showProfileFields ? { jobTitle: orNull(form.jobTitle), website: orNull(form.website) } : {}),
      ...(kind && form.kind !== kind ? { kind: form.kind } : {}),
    });
  };
  return (
    <form className="grid gap-3 sm:grid-cols-2" noValidate aria-label={t('editOf', { name: party.name })} onSubmit={submit}>
      {field('name', { maxLength: 300, required: true })}
      <div className="flex flex-col gap-1">
        {field('taxCode', { maxLength: 20, disabled: taxCodeLocked }, taxCodeLocked)}
        {taxCodeLocked && (
          <p id={fieldHintId(`party-${party.id}-taxCode`)} className="text-xs text-subtle-foreground">
            {t('taxCodeLocked')}
          </p>
        )}
      </div>
      {taxLookup.deployed && (
        <TaxLookupCard
          lookup={taxLookup}
          currentName={form.name}
          currentAddress={form.address}
          className="sm:col-span-2"
          onFillName={(nextName) => {
            setForm((cur) => (cur.name.trim() === '' ? { ...cur, name: nextName } : cur));
            fields.edit('name');
          }}
          onFillAddress={(nextAddress) => {
            setForm((cur) => (cur.address.trim() === '' ? { ...cur, address: nextAddress } : cur));
          }}
        />
      )}
      {field('address', { maxLength: 500 })}
      {field('email', { type: 'email', maxLength: 254 })}
      {field('phone', { type: 'tel', maxLength: 30 })}
      {showProfileFields && field('jobTitle', { maxLength: 120 })}
      {showProfileFields && field('website', { type: 'url', maxLength: 254 })}
      {kind && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={`party-${party.id}-kind`}>{t('fields.kind')}</Label>
          <NativeSelect id={`party-${party.id}-kind`} aria-describedby={fieldHintId(`party-${party.id}-kind`)} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value === 'organization' ? 'organization' : 'person' })}>
            <NativeSelectOption value="person">{t('kind.person')}</NativeSelectOption>
            <NativeSelectOption value="organization">{t('kind.organization')}</NativeSelectOption>
          </NativeSelect>
          <p id={fieldHintId(`party-${party.id}-kind`)} className="text-xs text-subtle-foreground">
            {t('kindChangeHint')}
          </p>
        </div>
      )}
      <div className="flex items-end gap-2">
        <Button type="submit" variant="outline" size="sm" disabled={save.isPending}>
          {t('save')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          {tc('cancel')}
        </Button>
      </div>
      {save.error && (
        <div className="sm:col-span-2">
          <ErrorText>{errorMessage(save.error)}</ErrorText>
        </div>
      )}
    </form>
  );
}

// Pairs of parties that look like one (same enterprise tax code, same phone, or names alike), strongest first, each
// with a guarded merge action for owners and admins. Shared by vendors, contacts, companies, and CRM detail pages.
export function DuplicateHints({
  canManage,
  enabled,
  ns = 'vendors',
  partyId,
  sameKindOnly,
  kind,
  onMerged,
  testId = 'vendor-duplicate-merge',
}: {
  canManage: boolean;
  enabled: boolean;
  ns?: 'vendors' | 'contacts';
  partyId?: string | undefined;
  sameKindOnly?: boolean | undefined;
  kind?: 'organization' | 'person' | undefined;
  onMerged?: ((merged: { partyId: string; keepId: string }) => void) | undefined;
  testId?: string | undefined;
}) {
  const t = useTranslations(ns);
  const queryInput = {
    ...(partyId ? { partyId } : {}),
    ...(sameKindOnly ? { sameKindOnly } : {}),
    ...(kind ? { kind } : {}),
  };
  const hints = useQuery({
    ...orpc.parties.duplicateHints.queryOptions({ input: queryInput }),
    enabled,
  });
  const mark = useMutation(
    orpc.parties.markDuplicate.mutationOptions({
      onSuccess: (_res, variables) => {
        refreshParties();
        if (variables) onMerged?.(variables);
      },
    }),
  );
  const rows = !enabled || !hints.data
    ? []
    : hints.data.filter((h) => {
        if (partyId && h.keep.id !== partyId && h.duplicate.id !== partyId) return false;
        if (sameKindOnly && h.keep.kind !== h.duplicate.kind) return false;
        if (kind && (h.keep.kind !== kind || h.duplicate.kind !== kind)) return false;
        return true;
      });
  if (rows.length === 0) return null;
  const label = (p: { name: string; taxCode: string | null }) => (p.taxCode ? `${p.name} (${p.taxCode})` : p.name);
  return (
    <section
      aria-label={t('hintsTitle')}
      className="accounting-panel-reveal mb-4 rounded-xl border bg-card p-4"
      data-testid={ns === 'contacts' ? 'contact-duplicate-hints' : undefined}
    >
      <h2 className="text-sm font-medium text-foreground">{t('hintsTitle')}</h2>
      <p className="mb-2 text-xs text-subtle-foreground">{t('hintsIntro')}</p>
      <ul className="flex flex-col gap-2 text-sm">
        {rows.map((h) => (
          <li key={`${h.keep.id}-${h.duplicate.id}`} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words text-foreground">
              {t('hint', { duplicate: label(h.duplicate), keep: label(h.keep) })}
              <span className="ml-2 text-xs text-subtle-foreground">{h.reasons.map((r) => t(`reasons.${r}`)).join(', ')}</span>
            </span>
            {canManage && (
              <ConfirmDialog
                disabled={mark.isPending}
                title={t('mergeConfirmTitle')}
                description={t('mergeConfirmDescription', { duplicate: label(h.duplicate), keep: label(h.keep) })}
                confirm={t('mergeConfirmAction')}
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    loading={mark.isPending && mark.variables?.partyId === h.duplicate.id}
                    disabled={mark.isPending}
                    data-testid={testId}
                  />
                }
                onConfirm={() => mark.mutate({ partyId: h.duplicate.id, keepId: h.keep.id })}
              >
                {t('mergeHint', { keep: h.keep.name })}
              </ConfirmDialog>
            )}
          </li>
        ))}
      </ul>
      {mark.error && <ErrorText>{errorMessage(mark.error)}</ErrorText>}
    </section>
  );
}

// Owners and admins mark this party as a duplicate of another: it leaves the list, and its documents and ledger lines
// count under the one kept. Nothing is deleted; "Tách" / "Separate" on the kept party undoes it.
export function MergeParty({
  party,
  others,
  ns,
  onMerged,
}: {
  party: EditableParty;
  others: readonly MergePartyTarget[];
  ns: PartyScreen;
  onMerged?: ((merged: { partyId: string; keepId: string }) => void) | undefined;
}) {
  const t = useTranslations(ns);
  const [keepId, setKeepId] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const mark = useMutation(
    orpc.parties.markDuplicate.mutationOptions({
      onSuccess: (_res, variables) => {
        setKeepId('');
        refreshParties();
        if (variables) onMerged?.(variables);
      },
    }),
  );
  if (party.duplicates.length > 0) return <p className="text-xs text-subtle-foreground">{t('mergeHasDuplicates')}</p>;
  const label = (p: { name: string; taxCode: string | null }) => (p.taxCode ? `${p.name} (${p.taxCode})` : p.name);
  const keepParty = others.find((o) => o.id === keepId);
  return (
    <>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (keepId && keepParty && !mark.isPending) setConfirmOpen(true);
        }}
      >
        <div className="flex w-full min-w-0 flex-col gap-1 sm:w-auto">
          <Label htmlFor={`merge-${party.id}`}>{t('mergeInto')}</Label>
          <NativeSelect
            id={`merge-${party.id}`}
            size="sm"
            className="min-h-11 w-full max-w-full sm:w-72"
            disabled={mark.isPending}
            value={keepId}
            onChange={(e) => setKeepId(e.target.value)}
          >
            <NativeSelectOption value="">{t('mergeChoose')}</NativeSelectOption>
            {others
              .filter((o) => o.id !== party.id)
              .map((o) => (
                <NativeSelectOption key={o.id} value={o.id}>
                  {o.taxCode ? `${o.name} · ${o.taxCode}` : o.name}
                </NativeSelectOption>
              ))}
          </NativeSelect>
        </div>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          className="min-h-11 pointer-coarse:min-h-11"
          loading={mark.isPending}
          disabled={!keepId || !keepParty || mark.isPending}
          data-testid="party-merge-submit"
        >
          {t('merge')}
        </Button>
        {mark.error && <ErrorText>{errorMessage(mark.error)}</ErrorText>}
      </form>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('mergeConfirmTitle')}
        description={t('mergeConfirmDescription', {
          duplicate: label(party),
          keep: keepParty ? label(keepParty) : '',
        })}
        confirm={t('mergeConfirmAction')}
        onConfirm={() => {
          setConfirmOpen(false);
          if (keepId && !mark.isPending) mark.mutate({ partyId: party.id, keepId });
        }}
      />
    </>
  );
}

// The parties marked as duplicates of this one, each with "Tách" / "Separate" for owners and admins.
export function PartyDuplicates({ party, canManage, ns }: { party: Pick<EditableParty, 'duplicates'>; canManage: boolean; ns: PartyScreen }) {
  const t = useTranslations(ns);
  const unmark = useMutation(orpc.parties.unmarkDuplicate.mutationOptions({ onSuccess: refreshParties }));
  if (party.duplicates.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-1 text-xs text-subtle-foreground" data-testid={ns === 'contacts' ? 'contact-party-duplicates' : undefined}>
      {party.duplicates.map((d) => (
        <li key={d.id} className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-words">{t('merged', { name: d.taxCode ? `${d.name} · ${d.taxCode}` : d.name })}</span>
          {canManage && (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11 shrink-0 pointer-coarse:min-h-11"
              disabled={unmark.isPending}
              onClick={() => unmark.mutate({ partyId: d.id })}
              aria-label={t('unmergeOf', { name: d.name })}
            >
              {t('unmerge')}
            </Button>
          )}
        </li>
      ))}
      {unmark.error && <ErrorText>{errorMessage(unmark.error)}</ErrorText>}
    </ul>
  );
}
