// SPDX-License-Identifier: AGPL-3.0-only
// The deal form and its party picker (#2225, #2226): one form for adding a deal and editing one, used by the list and by
// the board. Amounts are decimal strings; the form keeps what was typed and sends the normalized digits.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { DEAL_TITLE_MAX, zDealAmount, type Deal, type PartyChoice, type PipelineStage } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { AmountInput } from './amount-input.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { NewPartyGroup } from './deal-party-new.tsx';
import { ErrorText, Field, focusFirstInvalid, useFieldErrors } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { parseDealAmountInput } from '../lib/deal-board.ts';
import { dealFormValues, type DealFormEdits } from '../lib/deal-form-values.ts';

export const refreshDeals = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.board.key() });
  // The deal read by id (the offers on the quotes tab, #3420) follows a move or an edit made from the board, the list or the form.
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.get.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.conversations.key() });
  // A deal added from a contact's panel shows in that panel, and the contact lists count their open deals.
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.byParty.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.key() });
  // An edit or a move closes the deal's next step, and a done or a snooze changes the badge: the next steps read again with the deals.
  void queryClient.invalidateQueries({ queryKey: orpc.crm.nextSteps.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.dyCskh.staleDealsList.key() });
  // Sales revenue target attainment and Deals Analytics/Forecast track won and open deals (#9551 Slice 2, #11029).
  void queryClient.invalidateQueries({ queryKey: orpc.crm.targets.progress.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.forecast.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.analytics.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.pipeline.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.pipeline.stages.key() });
};

export interface Member {
  userId: string;
  displayName: string | null;
  email: string;
}

type FormField = 'title' | 'party' | 'referredBy' | 'amount';

// Picks a party by typing part of its name or tax code; always offers inline "+ Thêm \"<query>\"" when typing a non-empty query (#3292, #10329).
// locked: the deal is for this party and the picker only shows it (a deal added from the party's own panel).
export function PartyPicker({
  value,
  onPick,
  invalid,
  describedBy,
  locked,
  excludePartyId = null,
  allowClear = false,
  label,
  searchPlaceholder,
  resultsLabel,
  changeLabel,
  clearLabel,
  aiBadgeLabel,
  testIdPrefix,
}: {
  value: PartyChoice | null;
  onPick: (party: PartyChoice | null) => void;
  invalid: boolean;
  describedBy?: string | undefined;
  locked: boolean;
  excludePartyId?: string | null;
  allowClear?: boolean;
  label?: string;
  searchPlaceholder?: string;
  resultsLabel?: string;
  changeLabel?: string;
  clearLabel?: string;
  aiBadgeLabel?: string | null;
  testIdPrefix?: string;
}) {
  const t = useTranslations('deals');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const found = useQuery({ ...orpc.crm.parties.search.queryOptions({ input: { q: q.trim(), limit: 8 } }), enabled: open, placeholderData: keepPreviousData });
  const trimmedQuery = q.trim();
  const visibleMatches = (found.data ?? []).filter((p) => p.id !== excludePartyId);
  const startInlineCreate = () => {
    // The deal is for the new contact: the customer chosen before is let go, so it cannot be saved with the old one meanwhile.
    onPick(null);
    setCreating(true);
  };
  if (value && (locked || !open)) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm" data-testid={testIdPrefix ? `${testIdPrefix}-value` : undefined}>
        <span className="font-medium text-foreground">{value.name}</span>
        {aiBadgeLabel && (
          <Badge variant="outline" data-testid={testIdPrefix ? `${testIdPrefix}-ai-badge` : undefined}>
            {aiBadgeLabel}
          </Badge>
        )}
        {!locked && (
          <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setOpen(true)}>
            {changeLabel ?? t('form.changeParty')}
          </Button>
        )}
        {!locked && allowClear && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            data-testid={testIdPrefix ? `${testIdPrefix}-clear` : undefined}
            onClick={() => onPick(null)}
          >
            {clearLabel ?? t('form.referrerClear')}
          </Button>
        )}
      </div>
    );
  }
  if (creating) {
    return (
      <NewPartyGroup
        initialName={q}
        onCancel={() => setCreating(false)}
        onCreated={(party) => {
          onPick(party);
          setCreating(false);
          setOpen(false);
          setQ('');
        }}
      />
    );
  }
  return (
    <div className="space-y-1">
      <Input
        type="search"
        placeholder={searchPlaceholder ?? t('form.partySearch')}
        aria-label={label ?? t('form.party')}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        data-testid={testIdPrefix ? `${testIdPrefix}-search` : undefined}
        maxLength={100}
        value={q}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
      />
      {open && (
        <ul className="max-h-48 overflow-auto rounded-md border border-border text-sm" aria-label={resultsLabel ?? t('form.partyResults')}>
          {visibleMatches.length === 0 && !found.isPlaceholderData && (
            <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-muted-foreground">
              <span>{t('form.partyNone')}</span>
              {trimmedQuery.length === 0 && (
                <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={startInlineCreate}>
                  {t('form.newParty.open')}
                </Button>
              )}
            </li>
          )}
          {visibleMatches.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted max-md:min-h-11"
                onClick={() => {
                  onPick(p);
                  setOpen(false);
                  setQ('');
                }}
              >
                <span>{p.name}</span>
                {p.taxCode && <span className="text-xs text-muted-foreground">{p.taxCode}</span>}
              </button>
            </li>
          ))}
          {trimmedQuery.length > 0 && (
            <li className={visibleMatches.length > 0 ? 'border-t border-border' : undefined}>
              <button
                type="button"
                data-testid={testIdPrefix ? `${testIdPrefix}-inline-add` : 'party-picker-inline-add'}
                className="flex w-full items-center gap-1.5 px-3 py-2 text-left font-medium text-primary hover:bg-muted max-md:min-h-11"
                onClick={startInlineCreate}
              >
                {t('form.newParty.inlineAdd', { name: trimmedQuery })}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// presetParty: a new deal for this party, chosen and not changeable (the contact panel's "Thêm deal", #3292). plain: the form sits in a side sheet (#3648), which frames it: one column, no border of its own.
// The form is not keyed by the deal's version: a newer version keeps the typed edits (see dealFormValues) and the next save carries that version.
export function DealForm({
  deal,
  members,
  onDone,
  presetParty = null,
  plain = false,
  initialStageId = null,
  stages,
}: {
  deal: Deal | null;
  members: readonly Member[];
  onDone: () => void;
  presetParty?: PartyChoice | null;
  plain?: boolean;
  initialStageId?: string | null;
  stages?: readonly PipelineStage[] | undefined;
}) {
  const t = useTranslations('deals');
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: deal === null,
  });
  const amountCurrency = deal?.currency ?? orgQuery.data?.baseCurrency ?? 'VND';
  const [edits, setEdits] = useState<DealFormEdits>({});
  const openStages = (stages ?? []).filter((s) => s.kind === 'open');
  const [pickedStageId, setPickedStageId] = useState<string | null>(() => initialStageId);
  const selectedStageId =
    pickedStageId && (openStages.length === 0 || openStages.some((s) => s.id === pickedStageId))
      ? pickedStageId
      : (openStages[0]?.id ?? '');
  const { title, party, referredBy, amount, expectedClose, ownerUserId } = dealFormValues(deal, presetParty, edits);
  const setTitle = (v: string) => setEdits((e) => ({ ...e, title: v }));
  const setParty = (v: PartyChoice | null) =>
    setEdits((e) => ({
      ...e,
      party: v,
      ...(v && (e.referredBy !== undefined ? e.referredBy?.id : deal?.referredByPartyId) === v.id ? { referredBy: null } : {}),
    }));
  const setReferredBy = (v: PartyChoice | null) => setEdits((e) => ({ ...e, referredBy: v }));
  const setAmount = (v: string) => setEdits((e) => ({ ...e, amount: v }));
  const setExpectedClose = (v: string) => setEdits((e) => ({ ...e, expectedClose: v }));
  const setOwnerUserId = (v: string) => setEdits((e) => ({ ...e, ownerUserId: v }));
  const done = () => {
    refreshDeals();
    onDone();
  };
  const create = useMutation(orpc.crm.deals.create.mutationOptions({ onSuccess: done }));
  // A refused edit (someone saved first) reloads the deal: untouched fields show the new values, typed ones stay, and saving again sends the new version.
  const update = useMutation(orpc.crm.deals.update.mutationOptions({ onSuccess: done, onError: refreshDeals }));
  const pending = create.isPending || update.isPending;
  const fields = useFieldErrors<FormField>((field) => {
    if (field === 'title') return title.trim() ? null : t('form.titleRequired');
    if (field === 'party') return party ? null : t('form.partyRequired');
    if (field === 'referredBy') return referredBy && party && referredBy.id === party.id ? t('form.referrerSameAsCustomer') : null;
    return zDealAmount.safeParse(parseDealAmountInput(amount)).success ? null : t('form.amountInvalid');
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (hasInvalidDate(e.currentTarget)) {
      e.currentTarget.reportValidity();
      return;
    }
    if (!fields.checkAll(['title', 'party', 'referredBy', 'amount']) || !party) {
      focusFirstInvalid(e.currentTarget);
      return;
    }
    const base = {
      partyId: party.id,
      title: title.trim(),
      amount: parseDealAmountInput(amount),
      expectedClose: expectedClose || null,
      referredByPartyId: referredBy?.id ?? null,
    };
    if (deal) update.mutate({ ...base, dealId: deal.id, version: deal.version, ownerUserId: ownerUserId || null });
    else create.mutate({ ...base, ...(selectedStageId ? { stageId: selectedStageId } : {}), ...(ownerUserId === 'me' ? {} : { ownerUserId: ownerUserId || null }) });
  };
  const error = create.error ?? update.error;
  const referrerAiBadge = deal && deal.referredByOrigin === 'mcp' && edits.referredBy === undefined && referredBy !== null ? t('form.referrerByAi') : null;
  return (
    <form onSubmit={submit} noValidate className={plain ? 'grid gap-3' : 'grid gap-3 rounded-lg border border-border p-4 sm:grid-cols-2'} aria-label={deal ? t('form.editTitle') : t('form.newTitle')}>
      <Field label={t('form.title')} error={fields.of('title')} {...(plain ? {} : { className: 'sm:col-span-2' })}>
        {(c) => <Input {...c} maxLength={DEAL_TITLE_MAX} value={title} onChange={(e) => (setTitle(e.target.value), fields.edit('title'))} />}
      </Field>
      <Field label={t('form.party')} error={fields.of('party')}>
        {(c) => <PartyPicker value={party} locked={!deal && presetParty !== null} invalid={Boolean(fields.of('party'))} describedBy={c['aria-describedby']} onPick={(p) => (setParty(p), fields.edit('party'))} />}
      </Field>
      <Field label={t('form.referrer')} error={fields.of('referredBy')}>
        {(c) => (
          <PartyPicker
            value={referredBy}
            locked={false}
            allowClear
            excludePartyId={party?.id ?? null}
            invalid={Boolean(fields.of('referredBy'))}
            describedBy={c['aria-describedby']}
            label={t('form.referrer')}
            searchPlaceholder={t('form.referrerSearch')}
            resultsLabel={t('form.referrerResults')}
            changeLabel={t('form.changeReferrer')}
            clearLabel={t('form.referrerClear')}
            aiBadgeLabel={referrerAiBadge}
            testIdPrefix="deal-referrer"
            onPick={(p) => (setReferredBy(p), fields.edit('referredBy'))}
          />
        )}
      </Field>
      <Field label={t('form.amountWithCurrency', { currency: amountCurrency })} hint={t('form.amountHint')} error={fields.of('amount')}>
        {(c) => <AmountInput {...c} inputMode="decimal" value={amount} onChange={(v) => (setAmount(v), fields.edit('amount'))} />}
      </Field>
      <Field label={t('form.expectedClose')}>{(c) => <DateInput {...c} value={expectedClose} onChange={setExpectedClose} />}</Field>
      {!deal && openStages.length > 0 && (
        <Field label={t('form.stage')}>
          {(c) => (
            <NativeSelect {...c} data-testid="deal-form-stage" className="w-full" value={selectedStageId} onChange={(e) => setPickedStageId(e.target.value)}>
              {openStages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
      )}
      <Field label={t('form.owner')}>
        {(c) => (
          <NativeSelect {...c} className="w-full" value={ownerUserId} onChange={(e) => setOwnerUserId(e.target.value)}>
            {!deal && <option value="me">{t('form.ownerMe')}</option>}
            <option value="">{t('form.ownerNone')}</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName ?? m.email}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      {error && (
        <div className={plain ? undefined : 'sm:col-span-2'}>
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      )}
      <div className={plain ? 'flex gap-2' : 'flex gap-2 sm:col-span-2'}>
        <Button type="submit" loading={pending}>
          {deal ? t('form.save') : t('form.create')}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t('form.cancel')}
        </Button>
      </div>
      {deal && (
        <div className={plain ? undefined : 'sm:col-span-2'}>
          <DealConversations dealId={deal.id} />
        </div>
      )}
    </form>
  );
}

// The hint of a deal whose customer was marked a duplicate (CRM-15, #3294): "Liên hệ này đã được đánh dấu trùng với <name>". An editor may move the
// deal to the party that was kept with one click (`crm.deal.update`, nothing moves by itself); a viewer only reads the hint. Nothing shows for a
// deal on a customer that is not a duplicate.
export function DealPartyDuplicate({ deal, canEdit }: { deal: Deal; canEdit: boolean }) {
  const t = useTranslations('deals');
  const move = useMutation(orpc.crm.deals.update.mutationOptions({ onSuccess: refreshDeals, onError: refreshDeals }));
  const keep = deal.partyDuplicateOf;
  if (!keep) return null;
  return (
    <div data-testid="deal-party-duplicate" className="mt-1 space-y-1 text-xs">
      <p className="text-muted-foreground">{t('duplicate.hint', { name: keep.name })}</p>
      {canEdit && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={move.isPending}
          onClick={() => move.mutate({ dealId: deal.id, version: deal.version, partyId: keep.id, title: deal.title, amount: deal.amount, expectedClose: deal.expectedClose, ownerUserId: deal.ownerUserId })}
        >
          {t('duplicate.move', { name: keep.name })}
        </Button>
      )}
      {move.error && <ErrorText>{errorMessage(move.error)}</ErrorText>}
    </div>
  );
}

// The conversations of a deal's customer since the deal opened (#2333): channel, kind, status and last message time, with a
// link into the Inbox thread. Message bodies stay in the Inbox and are never read or copied here.
export function DealConversations({ dealId }: { dealId: string }) {
  const t = useTranslations('deals');
  const tc = useTranslations('conversations');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const conversations = useQuery(orpc.crm.deals.conversations.queryOptions({ input: { dealId } }));
  return (
    <div data-testid="deal-conversations" className="border-t border-border pt-3">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('conversations.title')}</p>
      {conversations.error ? (
        <ErrorText>{errorMessage(conversations.error)}</ErrorText>
      ) : (conversations.data?.length ?? 0) === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('conversations.empty')}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {conversations.data?.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-2">
              <Link to="/$slug/social/inbox" params={{ slug }} search={{ c: c.id }} className="font-medium text-link underline">
                {c.channel.displayName}
              </Link>
              <span className="text-xs text-muted-foreground">{tc(`kind.${c.kind}`)}</span>
              <Badge variant="outline">{tc(`status.${c.status}`)}</Badge>
              {c.lastMessageAt && (
                <time dateTime={c.lastMessageAt} className="text-xs text-subtle-foreground">
                  {f.dateTime(c.lastMessageAt)}
                </time>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
