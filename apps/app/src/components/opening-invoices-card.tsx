// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind an opening balance (#6898), on the opening-balance page: the lines of the opening entry that can take invoices (a customer's receivable on 131, a supplier's payable on 331), each with what
// was entered behind it and what is left with no invoice (it has no due date, never guessed). An owner or an admin breaks a line down in a dialog (the whole breakdown of one line is replaced when saved: the server
// checks every rule again and says what is wrong in words); everyone else only reads. Money is whole dong typed as digits and sent as a string; sums are BigInt on those digits, never a JS number. No AI part in this
// slice: the core works with AI off and nothing is written without a person.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { OPENING_INVOICES_MAX_PER_LINE, type OpeningInvoiceLine, type OpeningInvoiceRow } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DateInput } from './date-input.tsx';
import { DataTable, ErrorText, Field, focusFirstInvalid, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

const AMOUNT = /^[1-9]\d{0,15}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface DraftRow {
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  amount: string;
}
export type RowError = 'number' | 'duplicate' | 'amount' | 'issueDate' | 'dueDate';
export interface BreakdownErrors {
  rows: Array<Partial<Record<RowError, true>>>;
  // The invoices add up to more than the line, by how much (digits), else null.
  over: string | null;
  // The rows have no error of their own and the total fits: the form may be sent.
  ok: boolean;
}

const blankRow = (): DraftRow => ({ invoiceNumber: '', issueDate: '', dueDate: '', amount: '' });
const rowOf = (i: { invoiceNumber: string; issueDate: string; dueDate: string | null; amount: string }): DraftRow => ({ invoiceNumber: i.invoiceNumber, issueDate: i.issueDate, dueDate: i.dueDate ?? '', amount: i.amount });

// The sum of the valid amounts, in whole dong, as a BigInt: a typed amount that is not digits counts for nothing here and is flagged on its row.
export function invoicedOf(rows: readonly DraftRow[]): bigint {
  return rows.reduce((sum, r) => (AMOUNT.test(r.amount) ? sum + BigInt(r.amount) : sum), 0n);
}

// What is wrong with the rows, by field and as a whole; the server checks the same things again. `cap` is the line's amount in whole dong (digits), `openingDate` the day the opening balances are as at.
export function breakdownErrors(rows: readonly DraftRow[], openingDate: string, cap: string): BreakdownErrors {
  const seen = new Set<string>();
  const marks = rows.map((r) => {
    const bad: Partial<Record<RowError, true>> = {};
    const number = r.invoiceNumber.trim();
    if (number === '' || Array.from(number).length > 50 || /\p{Cc}/u.test(number)) bad.number = true;
    else {
      const key = number.toLocaleLowerCase('vi');
      if (seen.has(key)) bad.duplicate = true;
      seen.add(key);
    }
    if (!AMOUNT.test(r.amount)) bad.amount = true;
    if (!DAY.test(r.issueDate) || r.issueDate > openingDate) bad.issueDate = true;
    if (r.dueDate !== '' && (!DAY.test(r.dueDate) || (DAY.test(r.issueDate) && r.dueDate < r.issueDate))) bad.dueDate = true;
    return bad;
  });
  const total = invoicedOf(rows);
  const limit = /^\d+$/.test(cap) ? BigInt(cap) : 0n;
  const over = total > limit ? (total - limit).toString() : null;
  return { rows: marks, over, ok: over === null && marks.every((m) => Object.keys(m).length === 0) };
}

function BreakdownDialog({ line, openingDate, legalEntityId, onClose }: { line: OpeningInvoiceLine; openingDate: string; legalEntityId: string | undefined; onClose: () => void }) {
  const t = useTranslations('openingInvoices');
  const common = useTranslations('common');
  const f = useFormat();
  const [rows, setRows] = useState<DraftRow[]>(() => (line.invoices.length > 0 ? line.invoices.map(rowOf) : [blankRow()]));
  const [tried, setTried] = useState(false);
  const errors = breakdownErrors(rows, openingDate, line.amount);
  const shown = tried ? errors : { rows: rows.map(() => ({}) as Partial<Record<RowError, true>>), over: errors.over, ok: errors.ok };
  const invoiced = invoicedOf(rows);
  const left = /^\d+$/.test(line.amount) ? BigInt(line.amount) - invoiced : 0n;
  const save = useMutation({
    mutationFn: () =>
      orpc.openingInvoice.replace.call({
        ...(legalEntityId ? { legalEntityId } : {}),
        partyId: line.partyId,
        accountCode: line.accountCode,
        invoices: rows.map(
          (r): OpeningInvoiceRow => ({ invoiceNumber: r.invoiceNumber.trim(), issueDate: r.issueDate, dueDate: r.dueDate === '' ? null : r.dueDate, amount: r.amount }),
        ),
      }),
    onSuccess: async () => {
      // Aging, the reminders and the forecast read these invoices, so every read is fetched again.
      await queryClient.invalidateQueries();
      toast(t('saved'), 'success');
      onClose();
    },
  });
  const setRow = (index: number, patch: Partial<DraftRow>) => setRows((all) => all.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setTried(true);
    if (!errors.ok) {
      requestAnimationFrame(() => focusFirstInvalid(form));
      return;
    }
    save.mutate();
  };
  const noun = line.side === 'receivable' ? t('side.receivable') : t('side.payable');
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent closeLabel={common('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <form onSubmit={submit} noValidate className="space-y-4" data-testid="opening-invoices-form">
          <DialogHeader>
            <DialogTitle>{t('form.title', { party: line.partyName })}</DialogTitle>
            <DialogDescription>{t('form.description', { side: noun, amount: f.money(line.amount), date: f.date(openingDate) })}</DialogDescription>
          </DialogHeader>
          {rows.map((row, index) => {
            const bad = shown.rows[index] ?? {};
            const n = String(index + 1);
            return (
              <fieldset key={index} className="space-y-3 rounded-md border p-3" data-testid="opening-invoices-row">
                <legend className="px-1 text-xs font-medium text-muted-foreground">{t('form.rowTitle', { n })}</legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={t('form.number', { n })} error={bad.number ? t('errors.number') : bad.duplicate ? t('errors.duplicate') : undefined}>
                    {(control) => <Input {...control} value={row.invoiceNumber} maxLength={50} autoComplete="off" onChange={(e) => setRow(index, { invoiceNumber: e.target.value })} />}
                  </Field>
                  <Field label={t('form.amount', { n })} hint={t('form.amountHint')} error={bad.amount ? t('errors.amount') : undefined}>
                    {(control) => <Input {...control} value={row.amount} inputMode="numeric" autoComplete="off" onChange={(e) => setRow(index, { amount: e.target.value.trim() })} />}
                  </Field>
                  <Field label={t('form.issueDate', { n })} error={bad.issueDate ? t('errors.issueDate', { date: f.date(openingDate) }) : undefined}>
                    {(control) => <DateInput {...control} value={row.issueDate} max={openingDate} onChange={(v) => setRow(index, { issueDate: v })} />}
                  </Field>
                  <Field label={t('form.dueDate', { n })} hint={t('form.dueHint')} error={bad.dueDate ? t('errors.dueDate') : undefined}>
                    {(control) => <DateInput {...control} value={row.dueDate} min={row.issueDate || undefined} onChange={(v) => setRow(index, { dueDate: v })} />}
                  </Field>
                </div>
                <Button type="button" variant="ghost" className="min-h-11" aria-label={t('form.removeRow', { n })} disabled={save.isPending} onClick={() => setRows((all) => all.filter((_, i) => i !== index))}>
                  {t('form.remove')}
                </Button>
              </fieldset>
            );
          })}
          <Button type="button" variant="outline" className="min-h-11" disabled={save.isPending || rows.length >= OPENING_INVOICES_MAX_PER_LINE} onClick={() => setRows((all) => [...all, blankRow()])} data-testid="opening-invoices-add-row">
            {t('form.addRow')}
          </Button>
          <p className="text-sm tabular-nums" aria-live="polite" data-testid="opening-invoices-totals">
            {errors.over === null ? t('form.totals', { invoiced: f.money(invoiced.toString()), left: f.money(left.toString()) }) : <span className="text-destructive">{t('errors.over', { over: f.money(errors.over) })}</span>}
          </p>
          {save.isError && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" disabled={save.isPending} onClick={onClose}>
              {common('cancel')}
            </Button>
            <Button type="submit" className="min-h-11" disabled={save.isPending}>
              {save.isPending ? common('processing') : t('form.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// The lines of the chosen entity's opening entry that take invoices and, for an owner or an admin, the way to break each one down.
export function OpeningInvoicesCard({ legalEntityId, ready = true }: { legalEntityId: string | undefined; ready?: boolean }) {
  const t = useTranslations('openingInvoices');
  const f = useFormat();
  const org = useQuery(orpc.org.get.queryOptions());
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';
  const list = useQuery({ ...orpc.openingInvoice.list.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }), enabled: ready });
  const [editing, setEditing] = useState<OpeningInvoiceLine | null>(null);
  const data = list.data;
  return (
    <Card className="block p-4" data-testid="opening-invoices-card">
      <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('hint')}</p>
      {list.isError && (
        <div className="mt-3">
          <ErrorText>{errorMessage(list.error)}</ErrorText>
        </div>
      )}
      {data && data.openingEntry === null && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="opening-invoices-none">
          {t('noOpening')}
        </p>
      )}
      {data && data.inertInvoices > 0 && (
        <div className="mt-3" data-testid="opening-invoices-inert">
          <Notice>{t('inert', { count: data.inertInvoices })}</Notice>
        </div>
      )}
      {data && data.openingEntry && data.lines.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="opening-invoices-empty">
          {t('empty')}
        </p>
      )}
      {data && data.openingEntry && data.lines.length > 0 && (
        <div className="mt-3">
          <DataTable numeric={[2, 3, 4]} head={[t('columns.party'), t('columns.account'), t('columns.opening'), t('columns.invoiced'), t('columns.left'), t('columns.action')]}>
            {data.lines.map((line) => (
              <TableRow key={`${line.entryId}-${line.lineNo}`} className="hover:bg-transparent" data-testid="opening-invoices-line">
                <TableCell className="text-foreground">{line.partyName}</TableCell>
                <TableCell>
                  <span className="font-mono text-foreground">{line.accountCode}</span> <span className="text-muted-foreground">{t(`side.${line.side}`)}</span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(line.amount)}</TableCell>
                <TableCell className="text-right tabular-nums">{line.invoices.length > 0 ? `${f.money(line.invoicedAmount)} (${line.invoices.length})` : t('none')}</TableCell>
                <TableCell className="text-right tabular-nums">{line.remainingAmount === '0' ? t('allSplit') : t('leftNoDue', { amount: f.money(line.remainingAmount) })}</TableCell>
                <TableCell>
                  {canManage ? (
                    <Button type="button" variant="outline" className="min-h-11" aria-label={t('splitLabel', { party: line.partyName })} onClick={() => setEditing(line)}>
                      {t('split')}
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
          {data.truncated && <p className="mt-2 text-xs text-subtle-foreground">{t('truncated')}</p>}
        </div>
      )}
      {!canManage && org.data && data?.openingEntry && <p className="mt-2 text-xs text-subtle-foreground">{t('readOnly')}</p>}
      {editing && data?.openingEntry && <BreakdownDialog line={editing} openingDate={data.openingEntry.entryDate} legalEntityId={legalEntityId} onClose={() => setEditing(null)} />}
    </Card>
  );
}
