// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation on the bank screen (#9176, Wave 3-1). From an open statement line a person picks the
// party, optionally adds other open lines of the same direction (several partial transfers for one invoice, N-1), and
// finance.bank.multi_match_candidates lists the party's open invoices with a suggested allocation (one transfer over
// several invoices, 1-N). The person may change the amounts; "Send for approval" has the server check them (no line or
// invoice over-allocated) and sends one ordinary báo Có / báo Nợ request per line (finance.voucher.record). A person
// approves each in the Inbox. Code decides everything here: the panel works the same with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankLine, BankMultiMatch, BankMultiMatchAllocation, CashVoucherRequest } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { fromUnits, toUnits } from '../lib/decimal.ts';
import { isServerRefusal } from '../lib/errors.ts';
import { PartyCombobox } from './party-combobox.tsx';

// The most other lines that can be added (the query takes ten in all).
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

// What the typed amounts leave of each line (negative when over), whether any invoice is over its open amount, and the
// fit by the same rule the server uses: none without amounts, exact when every line is used and every invoice touched is
// closed, else partial.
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
  const invoiceLeft = match.invoices.some((i) => {
    const u = used.get(i.id.toLowerCase()) ?? 0n;
    return u > 0n && u < toUnits(i.open);
  });
  const fit: BankMultiMatch['fit'] = allocations.length === 0 ? 'none' : [...rest.values()].some((v) => v !== 0n) || invoiceLeft ? 'partial' : 'exact';
  return { rest: new Map([...rest].map(([k, v]) => [k, fromUnits(v)])), lineOver, invoiceOver, fit };
}

export interface MultiMatchSubmitDeps {
  pendingLineIds: readonly string[];
  partyId: string;
  allocations: readonly BankMultiMatchAllocation[];
  pendingDrafts: Record<string, CashVoucherRequest>;
  keys: Record<string, string>;
  nextKey: () => string;
  checkCandidates: (input: {
    bankLineIds: string[];
    partyId: string;
    allocations: BankMultiMatchAllocation[];
  }) => Promise<{ drafts: ReadonlyArray<{ bankLineId: string; request: CashVoucherRequest }> }>;
  requestProposal: (input: {
    command: 'finance.voucher.record';
    idempotencyKey: string;
    input: CashVoucherRequest;
  }) => Promise<{ proposalId: string }>;
  onAsked: (entry: { bankLineId: string; proposalId: string }) => void;
  onPendingDraftChange?: (lineId: string, draft: CashVoucherRequest | null) => void;
}

// Submit multi-match voucher requests one line at a time. Uncertain failures (network/timeout/5xx) keep the draft and
// idempotency key so a retry replays the exact same request without duplicating a proposal; deterministic server
// refusals (4xx) clear the rejected draft and rotate the key so editing amounts and retrying checks fresh drafts.
export async function submitMultiMatchLines(deps: MultiMatchSubmitDeps): Promise<void> {
  const { pendingDrafts, keys, nextKey, checkCandidates, requestProposal, onAsked, onPendingDraftChange } = deps;

  const setPending = (lineId: string, draft: CashVoucherRequest | null) => {
    if (draft) {
      pendingDrafts[lineId] = draft;
    } else {
      delete pendingDrafts[lineId];
    }
    onPendingDraftChange?.(lineId, draft);
  };

  const sendDraft = async (lineId: string, draft: CashVoucherRequest) => {
    setPending(lineId, draft);
    const key = keys[lineId] ?? nextKey();
    keys[lineId] = key;
    try {
      const result = await requestProposal({ command: 'finance.voucher.record', idempotencyKey: key, input: draft });
      onAsked({ bankLineId: lineId, proposalId: result.proposalId });
      keys[lineId] = nextKey();
      setPending(lineId, null);
    } catch (error) {
      if (isServerRefusal(error)) {
        keys[lineId] = nextKey();
        setPending(lineId, null);
      }
      throw error;
    }
  };

  const remaining = [...deps.pendingLineIds];
  // Recover any uncertain request whose response was lost using its preserved draft and idempotency key.
  for (let i = 0; i < remaining.length; i++) {
    const lineId = remaining[i];
    if (!lineId) continue;
    const draft = pendingDrafts[lineId];
    if (!draft) continue;
    await sendDraft(lineId, draft);
    remaining.splice(i, 1);
    i--;
  }

  if (remaining.length === 0) return;

  const ids = new Set(remaining);
  const checked = await checkCandidates({
    bankLineIds: remaining,
    partyId: deps.partyId,
    allocations: deps.allocations.filter((a) => ids.has(a.bankLineId)),
  });
  for (const draft of checked.drafts) {
    await sendDraft(draft.bankLineId, draft.request);
  }
}

export function AllocationEditor({ slug, match, onDone }: { slug: string; match: BankMultiMatch; onDone: () => void }) {
  const t = useTranslations('bank.multiMatch');
  const f = useFormat();
  const idBase = useId();
  const initial = useMemo(() => Object.fromEntries(match.allocations.map((a) => [keyOf(a.bankLineId, a.invoiceId), a.amount])), [match]);
  const [amounts, setAmounts] = useState<Record<string, string>>(initial);
  const manyToOne = match.mode === 'many_to_one';
  const [target, setTarget] = useState(() => (manyToOne ? (match.allocations[0]?.invoiceId ?? '') : ''));
  // One idempotency key per line's request, renewed once it succeeds or is deterministically refused, so a retry never makes a second proposal.
  const keysRef = useRef<Record<string, string>>(Object.fromEntries(match.lines.map((l) => [l.id, crypto.randomUUID()])));
  const [asked, setAsked] = useState<Array<{ bankLineId: string; proposalId: string }>>([]);
  // N-1 puts every line on the one chosen invoice; 1-N puts the one line on any of them.
  const shown = manyToOne ? match.invoices.filter((i) => i.id === target) : match.invoices;
  const allocations = allocationsFromAmounts({ ...match, invoices: shown }, amounts);
  const preview = previewAllocation({ ...match, invoices: shown }, allocations);
  const pending = match.lines.filter((l) => !asked.some((a) => a.bankLineId === l.id));
  const draftsRef = useRef<Record<string, CashVoucherRequest>>({});
  const [pendingRecovery, setPendingRecovery] = useState<Record<string, true>>({});

  const send = useMutation({
    // Only the lines not asked yet are checked and sent, so a retry after a partial failure picks up where it stopped.
    mutationFn: () =>
      submitMultiMatchLines({
        pendingLineIds: pending.map((l) => l.id),
        partyId: match.partyId,
        allocations,
        pendingDrafts: draftsRef.current,
        keys: keysRef.current,
        nextKey: () => crypto.randomUUID(),
        checkCandidates: (input) => client.bank.multiMatchCandidates(input),
        requestProposal: (input) => client.inbox.request(input),
        onAsked: (entry) => setAsked((prev) => [...prev, entry]),
        onPendingDraftChange: (lineId, draft) =>
          setPendingRecovery((prev) => {
            if (draft) return prev[lineId] ? prev : { ...prev, [lineId]: true };
            if (!prev[lineId]) return prev;
            const next = { ...prev };
            delete next[lineId];
            return next;
          }),
      }),
    // A lost response may have created a proposal, so that case reconciles; a refusal changed nothing. After success the
    // screen refreshes when the person closes the panel, so the links to the proposals stay in view until then.
    onError: (error) => {
      if (!isServerRefusal(error)) void refresh();
    },
  });

  const editingLocked = send.isPending || Object.keys(pendingRecovery).length > 0;
  const blocked = allocations.length === 0 || preview.lineOver || preview.invoiceOver;
  const finished = pending.length === 0;
  const close = () => {
    if (asked.length > 0) void refresh();
    onDone();
  };
  const amountInput = (bankLineId: string, invoiceId: string, label: string) => {
    const k = keyOf(bankLineId, invoiceId);
    const inputId = `${idBase}-mm-${k}`;
    return (
      <li key={k} className="flex flex-col gap-2 rounded-md border border-border p-2 sm:flex-row sm:items-center">
        <label htmlFor={inputId} className="min-w-0 flex-1 break-words text-foreground">
          {label}
        </label>
        <Input
          id={inputId}
          inputMode="numeric"
          className="min-h-11 w-full text-right tabular-nums sm:w-40"
          value={amounts[k] ?? ''}
          disabled={editingLocked || asked.some((a) => a.bankLineId === bankLineId)}
          data-testid="bank-multi-match-amount"
          onChange={(e) => {
            const next = e.target.value.replace(/[^\d]/g, '').slice(0, 15);
            setAmounts((prev) => ({ ...prev, [k]: next }));
          }}
        />
      </li>
    );
  };

  return (
    <div className="mt-2 space-y-3" data-testid="bank-multi-match-editor">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={preview.fit === 'exact' ? 'success' : 'secondary'} data-testid="bank-multi-match-fit">
          {t(`fit.${preview.fit}`)}
        </Badge>
        <span className="text-muted-foreground">{t(`mode.${match.mode}`)}</span>
      </div>
      {match.invoices.length === 0 ? (
        <p className="text-muted-foreground" data-testid="bank-multi-match-empty">
          {t('noInvoices')}
        </p>
      ) : manyToOne ? (
        <>
          <label className="block">
            <span className="text-subtle-foreground">{t('targetInvoice')}</span>
            <NativeSelect
              className="mt-1 min-h-11 w-full"
              value={target}
              disabled={editingLocked || asked.length > 0}
              data-testid="bank-multi-match-target"
              onChange={(e) => {
                const invoiceId = e.target.value;
                setTarget(invoiceId);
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
          {target !== '' && (
            <ul className="space-y-2" data-testid="bank-multi-match-lines">
              {match.lines.map((l) => amountInput(l.id, target, t('lineAmount', { date: f.date(l.date), amount: f.money(l.amount) })))}
            </ul>
          )}
        </>
      ) : (
        <ul className="space-y-2" data-testid="bank-multi-match-invoices">
          {match.lines[0] &&
            match.invoices.map((i) => amountInput(match.lines[0]!.id, i.id, t('invoiceRow', { invoice: `${i.series}${i.number}`, date: f.date(i.date), open: f.money(i.open) })))}
        </ul>
      )}
      {match.truncated && <p className="text-muted-foreground">{t('truncated', { count: match.invoices.length })}</p>}
      <ul className="space-y-1" aria-live="polite">
        {match.lines.map((l) => {
          const rest = preview.rest.get(l.id.toLowerCase()) ?? '0';
          const over = rest.startsWith('-');
          return (
            <li key={l.id} className={over ? 'text-destructive' : 'text-foreground'} data-testid="bank-multi-match-rest">
              {over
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
      <div className="flex flex-wrap gap-2">
        {!finished && (
          <Button type="button" className="min-h-11" loading={send.isPending} disabled={blocked} onClick={() => send.mutate()} data-testid="bank-multi-match-send">
            {t('send', { count: pending.length })}
          </Button>
        )}
        <Button type="button" variant="ghost" className="min-h-11" onClick={close} data-testid="bank-multi-match-close">
          {finished ? t('done') : t('cancel')}
        </Button>
      </div>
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

// The open panel: the party, the lines added, and the editor. Mounted only once a person opens it, so a closed panel
// under each line costs no query and no scan of the page's lines.
function MultiMatchBody({ slug, line, otherLines, onClose }: { slug: string; line: BankLine; otherLines: readonly BankLine[]; onClose: () => void }) {
  const t = useTranslations('bank.multiMatch');
  const f = useFormat();
  const idBase = useId();
  const partyInputId = `${idBase}-party`;
  const [partyId, setPartyId] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const inflow = !line.amount.startsWith('-');
  const sameSide = useMemo(() => otherLines.filter((l) => l.id !== line.id && !l.amount.startsWith('-') === inflow), [otherLines, line.id, inflow]);
  const bankLineIds = [line.id, ...extra];
  // Kept as read until the party or the lines change: a background refetch must not reset amounts being edited.
  const match = useQuery({
    ...orpc.bank.multiMatchCandidates.queryOptions({ input: { bankLineIds, partyId } }),
    enabled: partyId !== '',
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  return (
    <section className="mt-2 rounded-md border border-border p-3 text-xs" aria-label={t('title')} data-testid="bank-multi-match-panel">
      <p className="font-medium text-foreground">{t('title')}</p>
      <p className="mt-1 text-muted-foreground">{t('hint')}</p>
      <div className="mt-2">
        <Label htmlFor={partyInputId} className="text-xs font-normal text-subtle-foreground">
          {t('party')}
        </Label>
        <PartyCombobox
          value={partyId}
          noneLabel={t('noParty')}
          inputProps={{ id: partyInputId }}
          testId="bank-multi-match-party"
          onChange={setPartyId}
        />
      </div>
      {sameSide.length > 0 && (
        <fieldset className="mt-2">
          <legend className="text-subtle-foreground">{t('addLines', { max: EXTRA_LINES_MAX })}</legend>
          <ul className="mt-1 max-h-64 space-y-1 overflow-y-auto">
            {sameSide.map((l) => {
              const id = `${idBase}-${l.id}`;
              const checked = extra.includes(l.id);
              return (
                <li key={l.id} className="flex min-h-11 items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={!checked && extra.length >= EXTRA_LINES_MAX}
                    onCheckedChange={(next) => setExtra((prev) => (next ? [...prev, l.id] : prev.filter((x) => x !== l.id)))}
                  />
                  <label htmlFor={id} className="min-w-0 break-words text-foreground">
                    {t('lineOption', { date: f.date(l.date), amount: f.money(l.amount.replace(/^-/, '')), description: l.description.slice(0, 80) })}
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      {partyId === '' ? (
        <div className="mt-2">
          <Button type="button" variant="ghost" className="min-h-11" onClick={onClose}>
            {t('cancel')}
          </Button>
        </div>
      ) : match.isLoading ? (
        <p className="mt-2 text-muted-foreground">{t('loading')}</p>
      ) : match.error ? (
        <Alert variant="destructive" className="mt-2">
          <AlertDescription>{errorMessage(match.error)}</AlertDescription>
        </Alert>
      ) : match.data ? (
        <AllocationEditor key={`${partyId}:${bankLineIds.join(',')}`} slug={slug} match={match.data} onDone={onClose} />
      ) : null}
    </section>
  );
}

// Shown under an open statement line for owners, admins and members. `otherLines` are the page's other open lines; only
// those in the same direction can be added.
export function BankMultiMatchPanel({ slug, line, otherLines }: { slug: string; line: BankLine; otherLines: readonly BankLine[] }) {
  const t = useTranslations('bank.multiMatch');
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <div className="mt-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => setOpen(true)} data-testid="bank-multi-match-open">
          {t('open')}
        </Button>
      </div>
    );
  }
  return <MultiMatchBody slug={slug} line={line} otherLines={otherLines} onClose={() => setOpen(false)} />;
}
