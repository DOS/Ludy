// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation on the bank screen (#9176, Wave 3-1). From an open statement line a person picks the
// party, optionally adds other open lines of the same direction (several partial transfers for one invoice, N-1), and
// finance.bank.multi_match_candidates lists the party's open invoices with a suggested allocation (one transfer over
// several invoices, 1-N). The person may change the amounts; "Send for approval" has the server check them (no line or
// invoice over-allocated) and sends one ordinary báo Có / báo Nợ request per line (finance.voucher.record). A person
// approves each in the Inbox. Code decides everything here: the panel works the same with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankLine, BankMultiMatch, BankMultiMatchAllocation } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { fromUnits, toUnits } from '../lib/decimal.ts';
import { isServerRefusal } from '../lib/errors.ts';
import { PartyCombobox } from './party-combobox.tsx';

// The most other lines the panel offers to add (the query takes ten in all).
const EXTRA_LINES_MAX = 9;
const WHOLE = /^\d{0,15}$/;

const refresh = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.bank.lines.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.bank.lineVoucher.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.bank.openLines.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.bank.multiMatchCandidates.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
  ]);

const keyOf = (bankLineId: string, invoiceId: string) => `${bankLineId.toLowerCase()}:${invoiceId.toLowerCase()}`;

// The amounts typed per (line, invoice), as allocations; blank or zero ones are left out.
export function allocationsFromAmounts(match: BankMultiMatch, amounts: Readonly<Record<string, string>>): BankMultiMatchAllocation[] {
  const out: BankMultiMatchAllocation[] = [];
  for (const line of match.lines) {
    for (const invoice of match.invoices) {
      const amount = (amounts[keyOf(line.id, invoice.id)] ?? '').trim().replace(/^0+(?=\d)/, '');
      if (amount === '' || !WHOLE.test(amount) || toUnits(amount) === 0n) continue;
      out.push({ bankLineId: line.id, invoiceId: invoice.id, amount });
    }
  }
  return out;
}

// What the typed amounts leave of each line (negative when over) and whether any invoice is over its open amount.
export function previewAllocation(match: BankMultiMatch, allocations: readonly BankMultiMatchAllocation[]) {
  const rest = new Map(match.lines.map((l) => [l.id.toLowerCase(), toUnits(l.amount)]));
  const used = new Map<string, bigint>();
  for (const a of allocations) {
    const lineKey = a.bankLineId.toLowerCase();
    rest.set(lineKey, (rest.get(lineKey) ?? 0n) - toUnits(a.amount));
    used.set(a.invoiceId.toLowerCase(), (used.get(a.invoiceId.toLowerCase()) ?? 0n) + toUnits(a.amount));
  }
  const lineOver = [...rest.values()].some((v) => v < 0n);
  const invoiceOver = match.invoices.some((i) => (used.get(i.id.toLowerCase()) ?? 0n) > toUnits(i.open));
  return { rest: new Map([...rest].map(([k, v]) => [k, fromUnits(v)])), lineOver, invoiceOver };
}

function AllocationEditor({ slug, match, onDone }: { slug: string; match: BankMultiMatch; onDone: () => void }) {
  const t = useTranslations('bank.multiMatch');
  const f = useFormat();
  const initial = useMemo(() => Object.fromEntries(match.allocations.map((a) => [keyOf(a.bankLineId, a.invoiceId), a.amount])), [match]);
  const [amounts, setAmounts] = useState<Record<string, string>>(initial);
  // One idempotency key per line's request, renewed once it succeeds, so a retry never makes a second proposal.
  const [keys, setKeys] = useState<Record<string, string>>(() => Object.fromEntries(match.lines.map((l) => [l.id, crypto.randomUUID()])));
  const [asked, setAsked] = useState<Array<{ bankLineId: string; proposalId: string }>>([]);
  const allocations = allocationsFromAmounts(match, amounts);
  const preview = previewAllocation(match, allocations);
  const manyToOne = match.mode === 'many_to_one';
  const target = manyToOne ? (match.invoices.find((i) => allocations.some((a) => a.invoiceId.toLowerCase() === i.id.toLowerCase()))?.id ?? '') : '';

  const send = useMutation({
    mutationFn: async () => {
      const checked = await client.bank.multiMatchCandidates({ bankLineIds: match.lines.map((l) => l.id), partyId: match.partyId, allocations });
      const done: Array<{ bankLineId: string; proposalId: string }> = [];
      for (const draft of checked.drafts) {
        if (asked.some((a) => a.bankLineId === draft.bankLineId)) continue;
        const key = keys[draft.bankLineId] ?? crypto.randomUUID();
        const result = await client.inbox.request({ command: 'finance.voucher.record', idempotencyKey: key, input: draft.request });
        done.push({ bankLineId: draft.bankLineId, proposalId: result.proposalId });
        setAsked((prev) => [...prev, { bankLineId: draft.bankLineId, proposalId: result.proposalId }]);
        setKeys((prev) => ({ ...prev, [draft.bankLineId]: crypto.randomUUID() }));
      }
      return done;
    },
    onSettled: (_data, error) => {
      if (!isServerRefusal(error)) void refresh();
    },
  });

  const blocked = allocations.length === 0 || preview.lineOver || preview.invoiceOver;
  const finished = asked.length === match.lines.length;
  return (
    <div className="mt-2 space-y-3" data-testid="bank-multi-match-editor">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={match.fit === 'exact' ? 'success' : 'secondary'} data-testid="bank-multi-match-fit">
          {t(`fit.${match.fit}`)}
        </Badge>
        <span className="text-muted-foreground">{t(`mode.${match.mode}`)}</span>
      </div>
      {match.invoices.length === 0 ? (
        <p className="text-muted-foreground" data-testid="bank-multi-match-empty">
          {t('noInvoices')}
        </p>
      ) : manyToOne ? (
        <label className="block">
          <span className="text-subtle-foreground">{t('targetInvoice')}</span>
          <NativeSelect
            className="mt-1 min-h-11 w-full"
            value={target}
            data-testid="bank-multi-match-target"
            onChange={(e) => {
              const invoiceId = e.target.value;
              setAmounts(Object.fromEntries(invoiceId ? match.lines.map((l) => [keyOf(l.id, invoiceId), l.amount]) : []));
            }}
          >
            <NativeSelectOption value="">{t('noTarget')}</NativeSelectOption>
            {match.invoices.map((i) => (
              <NativeSelectOption key={i.id} value={i.id}>
                {t('invoiceOption', { invoice: `${i.series}${i.number}`, date: f.date(i.date), open: f.money(i.open) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      ) : (
        <ul className="space-y-2" data-testid="bank-multi-match-invoices">
          {match.invoices.map((i) => {
            const line = match.lines[0];
            if (!line) return null;
            const k = keyOf(line.id, i.id);
            const inputId = `mm-${k}`;
            return (
              <li key={i.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2">
                <label htmlFor={inputId} className="min-w-0 flex-1 text-foreground">
                  {t('invoiceRow', { invoice: `${i.series}${i.number}`, date: f.date(i.date), open: f.money(i.open) })}
                </label>
                <Input
                  id={inputId}
                  inputMode="numeric"
                  className="min-h-11 w-40 text-right tabular-nums"
                  value={amounts[k] ?? ''}
                  aria-label={t('amountLabel', { invoice: `${i.series}${i.number}` })}
                  data-testid="bank-multi-match-amount"
                  onChange={(e) => {
                    const next = e.target.value.replace(/[^\d]/g, '').slice(0, 15);
                    setAmounts((prev) => ({ ...prev, [k]: next }));
                  }}
                />
              </li>
            );
          })}
        </ul>
      )}
      {match.truncated && <p className="text-muted-foreground">{t('truncated', { count: match.invoices.length })}</p>}
      <ul className="space-y-1" aria-live="polite">
        {match.lines.map((l) => {
          const rest = preview.rest.get(l.id.toLowerCase()) ?? '0';
          return (
            <li key={l.id} className="text-foreground" data-testid="bank-multi-match-rest">
              {rest.startsWith('-')
                ? t('lineOver', { date: f.date(l.date), amount: f.money(l.amount), over: f.money(rest.slice(1)) })
                : t('lineRest', { date: f.date(l.date), amount: f.money(l.amount), rest: f.money(rest) })}
            </li>
          );
        })}
      </ul>
      {preview.invoiceOver && (
        <p className="text-destructive" role="alert">
          {t('invoiceOver')}
        </p>
      )}
      <p className="text-muted-foreground">{t('approvalNote')}</p>
      {!finished && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" className="min-h-11" loading={send.isPending} disabled={blocked} onClick={() => send.mutate()} data-testid="bank-multi-match-send">
            {t('send', { count: match.lines.length })}
          </Button>
          <Button type="button" variant="ghost" className="min-h-11" onClick={onDone}>
            {t('cancel')}
          </Button>
        </div>
      )}
      {send.error && (
        <p className="text-destructive" role="alert" data-testid="bank-multi-match-refusal">
          {errorMessage(send.error)}
        </p>
      )}
      {asked.length > 0 && (
        <Alert data-testid="bank-multi-match-asked">
          <AlertDescription>
            <p>{t('asked', { count: asked.length })}</p>
            <ul className="mt-1 space-y-1">
              {asked.map((a) => (
                <li key={a.proposalId}>
                  <Link to="/$slug/inbox/$id" params={{ slug, id: a.proposalId }} className="inline-flex min-h-11 items-center text-link underline">
                    {t('openProposal')}
                  </Link>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

// Shown under an open statement line for owners, admins and members. `otherLines` are the page's other open lines; only
// those in the same direction can be added.
export function BankMultiMatchPanel({ slug, line, otherLines }: { slug: string; line: BankLine; otherLines: readonly BankLine[] }) {
  const t = useTranslations('bank.multiMatch');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  const [partyId, setPartyId] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const inflow = !line.amount.startsWith('-');
  const sameSide = otherLines.filter((l) => l.id !== line.id && !l.amount.startsWith('-') === inflow).slice(0, EXTRA_LINES_MAX);
  const bankLineIds = [line.id, ...extra];
  const match = useQuery({
    ...orpc.bank.multiMatchCandidates.queryOptions({ input: { bankLineIds, partyId } }),
    enabled: open && partyId !== '',
  });
  if (!open) {
    return (
      <div className="mt-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => setOpen(true)} data-testid="bank-multi-match-open">
          {t('open')}
        </Button>
      </div>
    );
  }
  return (
    <section className="mt-2 rounded-md border border-border p-3 text-xs" aria-label={t('title')} data-testid="bank-multi-match-panel">
      <p className="font-medium text-foreground">{t('title')}</p>
      <p className="mt-1 text-muted-foreground">{t('hint')}</p>
      <label className="mt-2 block">
        <span className="text-subtle-foreground">{t('party')}</span>
        <PartyCombobox value={partyId} noneLabel={t('noParty')} testId="bank-multi-match-party" onChange={setPartyId} />
      </label>
      {sameSide.length > 0 && (
        <fieldset className="mt-2">
          <legend className="text-subtle-foreground">{t('addLines')}</legend>
          <ul className="mt-1 space-y-1">
            {sameSide.map((l) => {
              const id = `mm-extra-${l.id}`;
              return (
                <li key={l.id} className="flex min-h-11 items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={extra.includes(l.id)}
                    onCheckedChange={(checked) => setExtra((prev) => (checked ? [...prev, l.id] : prev.filter((x) => x !== l.id)))}
                  />
                  <label htmlFor={id} className="text-foreground">
                    {t('lineOption', { date: f.date(l.date), amount: f.money(l.amount.replace(/^-/, '')), description: l.description.slice(0, 80) })}
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      {partyId === '' ? null : match.isLoading ? (
        <p className="mt-2 text-muted-foreground">{t('loading')}</p>
      ) : match.error ? (
        <Alert variant="destructive" className="mt-2">
          <AlertDescription>{errorMessage(match.error)}</AlertDescription>
        </Alert>
      ) : match.data ? (
        <AllocationEditor key={`${partyId}:${bankLineIds.join(',')}:${match.dataUpdatedAt}`} slug={slug} match={match.data} onDone={() => setOpen(false)} />
      ) : null}
      {partyId === '' && (
        <div className="mt-2">
          <Button type="button" variant="ghost" className="min-h-11" onClick={() => setOpen(false)}>
            {t('cancel')}
          </Button>
        </div>
      )}
    </section>
  );
}
