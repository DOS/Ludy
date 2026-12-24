// SPDX-License-Identifier: AGPL-3.0-only
// The counts of stock (kiểm kê, #2513 part b) on the "Hàng hóa" screen: a member counts the goods on a day and types what was counted per item; the books' quantity of the day is shown beside
// it, and the difference is worked out and priced by the server. A draft with differences is sent for approval (an owner or an admin approves the entry in the Inbox, and approving writes the
// adjustments); one that differs nowhere is confirmed at once. A confirmed count is final: a count that was wrong is put right by a new one.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { SURPLUS_ACCOUNTS, isGlobalPack, isInternationalRegime, vietnamToday, type StockCount, type StockWarehouse, type SurplusAccount } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { DataTable, ErrorText, FieldError, LoadError, TableSkeleton, fieldControl } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { parseUnitCostInput, tidyUnitCostInput } from '../lib/stock-unit-cost.ts';

const NUM = 'text-right tabular-nums';
const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.stock.key() });
const isZero = (value: string) => /^-?0+(?:\.0+)?$/.test(value);
// A number as typed, in the way of the language of the screen: Vietnamese groups thousands with dots and writes decimals with a comma (1.500,5), English the other way round (1,500.5). The server
// gets plain digits with a dot.
const decimalOf = (value: string, locale: string) => (locale.startsWith('vi') ? value.trim().replace(/\./g, '').replace(',', '.') : value.trim().replace(/,/g, ''));

const STATUS_VARIANT = { draft: 'secondary', confirmed: 'success', cancelled: 'outline' } as const;

// Makes a draft count: the day, the norm for a shortage, and what was counted of each item (an item left empty is not counted).
// Display only: the payload keeps the contract's codes and the server maps them by the books regime of the legal entity on the day posted (stock-surplus.ts), so that regime decides the labels, not the
// org's pack (a Global org may still keep TT133 books). The pack only stands in until the regime is read, and nothing of another address's org is used.
function useChartSuffix(slug: string, legalEntityId: string | undefined, date: string): '' | 'Global' {
  const org = useQuery(orpc.org.get.queryOptions());
  const matches = org.data?.slug === slug;
  const books = useQuery({
    ...orpc.booksRegime.effective.queryOptions({ input: { ...(legalEntityId ? { legalEntityId } : {}), ...(/^\d{4}-\d{2}-\d{2}$/.test(date) ? { date } : {}) } }),
    enabled: matches,
    retry: false,
  });
  if (!matches) return '';
  const global = books.data ? isInternationalRegime(books.data.regime) : isGlobalPack(org.data);
  return global ? 'Global' : '';
}

function CountForm({
  legalEntityId,
  warehouses,
  onDone,
  onCancel,
}: {
  legalEntityId: string | undefined;
  warehouses: readonly StockWarehouse[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('stock.counts');
  const tw = useTranslations('stock.warehouses');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [date, setDate] = useState(() => vietnamToday());
  const chart = useChartSuffix(slug, legalEntityId, date);
  const [warehouseId, setWarehouseId] = useState('');
  const activeWarehouseId = warehouses.length > 1 && warehouseId !== '' ? warehouseId : undefined;
  const [norm, setNorm] = useState('0');
  const [note, setNote] = useState('');
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [costs, setCosts] = useState<Record<string, string>>({});
  // The items whose cost field was left once: a half-typed amount is not called wrong while it is typed.
  const [costsLeft, setCostsLeft] = useState<Record<string, boolean>>({});
  const costOk = (itemId: string) => (costs[itemId] ?? '').trim() === '' || parseUnitCostInput(costs[itemId] ?? '') !== null;
  const costBad = (itemId: string) => costsLeft[itemId] === true && !costOk(itemId);
  const validDate = /^20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$/.test(date);
  const preview = useQuery({
    ...orpc.stock.counts.preview.queryOptions({ input: { countDate: date, legalEntityId, ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}) } }),
    enabled: validDate,
  });
  const lines = (preview.data ?? []).filter((r) => (counted[r.itemId] ?? '').trim() !== '');
  const create = useMutation({
    mutationFn: () =>
      client.stock.counts.create({
        countDate: date,
        lossNormPercent: decimalOf(norm, locale),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}),
        lines: lines.map((r) => ({
          itemId: r.itemId,
          countedQuantity: decimalOf(counted[r.itemId] ?? '', locale),
          ...((costs[r.itemId] ?? '').trim() ? { unitCost: parseUnitCostInput(costs[r.itemId] ?? '') ?? (costs[r.itemId] ?? '').trim() } : {}),
        })),
      }),
    onSuccess: async () => {
      await refresh();
      onDone();
    },
  });
  return (
    <Card className="mb-6 block p-4" data-testid="stock-count-form">
      <form
        className="space-y-4"
        aria-label={t('new')}
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <h3 className="text-base font-medium text-foreground">{t('new')}</h3>
        <div className="flex flex-wrap items-end gap-4">
          {warehouses.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="stock-count-warehouse">{tw('filterLabel')}</Label>
              <NativeSelect
                id="stock-count-warehouse"
                className="min-h-11"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                data-testid="stock-count-warehouse"
              >
                <NativeSelectOption value="">{tw('selectWarehouse')}</NativeSelectOption>
                {warehouses.map((w) =>
                  w.id ? (
                    <NativeSelectOption key={w.id} value={w.id}>
                      {w.code} - {w.name}
                    </NativeSelectOption>
                  ) : null,
                )}
              </NativeSelect>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="stock-count-date">{t('date')}</Label>
            <DateInput id="stock-count-date" max={vietnamToday()} className="w-44" value={date} onChange={setDate} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="stock-count-norm">{t('norm')}</Label>
            <Input id="stock-count-norm" inputMode="decimal" className="w-28" value={norm} onChange={(e) => setNorm(e.target.value)} />
          </div>
          <div className="min-w-48 flex-1 space-y-1">
            <Label htmlFor="stock-count-note">{t('note')}</Label>
            <Input id="stock-count-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <p className="max-w-3xl text-xs text-subtle-foreground">{t(`normHint${chart}`)}</p>
        {preview.isPending && validDate ? (
          <TableSkeleton columns={5} />
        ) : preview.error ? (
          <LoadError error={preview.error} refetch={preview.refetch} isFetching={preview.isFetching} />
        ) : (
          <DataTable head={[t('code'), t('name'), t('book'), t('counted'), t('unitCost')]} numeric={[2, 3, 4]}>
            {(preview.data ?? []).map((r) => (
              <TableRow key={r.itemId} data-testid="stock-count-item">
                <TableCell>{r.code}</TableCell>
                <TableCell>{r.name}</TableCell>
                <TableCell className={NUM}>
                  {r.bookQuantity} {r.unit}
                </TableCell>
                <TableCell className="text-right">
                  <Input
                    aria-label={`${t('counted')} ${r.code}`}
                    inputMode="decimal"
                    className="ml-auto w-28 text-right"
                    value={counted[r.itemId] ?? ''}
                    onChange={(e) => setCounted({ ...counted, [r.itemId]: e.target.value })}
                  />
                </TableCell>
                <TableCell className="text-right">
                  <Input
                    {...fieldControl(`stock-count-cost-${r.itemId}`, { error: costBad(r.itemId) })}
                    aria-label={`${t('unitCost')} ${r.code}`}
                    title={t('unitCostHint')}
                    placeholder={r.averageCost === null ? '' : f.money(r.averageCost)}
                    inputMode="decimal"
                    className="ml-auto w-28 text-right"
                    value={costs[r.itemId] ?? ''}
                    onChange={(e) => setCosts({ ...costs, [r.itemId]: e.target.value })}
                    onBlur={() => {
                      setCosts((prev) => ({ ...prev, [r.itemId]: tidyUnitCostInput(prev[r.itemId] ?? '') }));
                      setCostsLeft((prev) => ({ ...prev, [r.itemId]: true }));
                    }}
                  />
                  <FieldError id={`stock-count-cost-${r.itemId}`} className="text-right">
                    {costBad(r.itemId) ? t('unitCostInvalid') : null}
                  </FieldError>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
        {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        <div className="flex gap-2">
          <Button type="submit" loading={create.isPending} disabled={create.isPending || lines.length === 0 || !validDate || !lines.every((r) => costOk(r.itemId))} data-testid="stock-count-save">
            {t('save')}
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={create.isPending}>
            {t('cancel')}
          </Button>
        </div>
        {lines.length === 0 && <p className="text-xs text-subtle-foreground">{t('noLines')}</p>}
      </form>
    </Card>
  );
}

// The surplus of a confirmed count waits on 3381 until a person says where it goes (#3712 slice 2a): 711 by default, 3388 for goods of someone not known, 331 for a supplier's goods. The server
// builds the voucher and its amount from the books; this only sends the choice, as a proposal an owner or an admin approves in the Inbox. Nothing here needs AI.
function SurplusResolution({ count, canWrite, slug }: { count: StockCount; canWrite: boolean; slug: string }) {
  const t = useTranslations('stock.counts');
  const f = useFormat();
  const [picked, setAccount] = useState<SurplusAccount>('711');
  const today = vietnamToday();
  const chart = useChartSuffix(slug, count.legalEntityId, today < count.countDate ? count.countDate : today);
  // A Global chart has no 3388 (the server refuses it), also when it was picked before the regime was read.
  const account: SurplusAccount = chart === 'Global' && picked === '3388' ? '711' : picked;
  const parties = useQuery({ ...orpc.parties.list.queryOptions({ input: { all: true } }), enabled: account === '331' });
  const [partyId, setPartyId] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const { locale } = useLocaleSetting();
  const waiting = count.status === 'confirmed' && !isZero(count.surplus) && !count.surplusVoucherId && !count.surplusProposalId;
  // The facts (items, total, supplier hint, manual-entry flag) come from the books and the coworker's words are an extra: with AI off, busy or refused the screen shows its own line. Kept for a while.
  const note = useQuery({
    ...orpc.stock.counts.surplusNote.queryOptions({ input: { countId: count.id, lang: locale.startsWith('vi') ? 'vi' : 'en' } }),
    enabled: waiting && canWrite,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const request = useMutation({
    mutationFn: () =>
      client.inbox.request({
        command: 'finance.journal_voucher.record',
        idempotencyKey,
        input: { surplus: { countId: count.id, account, ...(account === '331' ? { partyId } : {}) } },
      }),
    // The list shows the waiting proposal once it is refreshed; a rejected one leaves the surplus open to ask again, under a new key.
    onSuccess: () => setIdempotencyKey(crypto.randomUUID()),
    onSettled: () => void queryClient.invalidateQueries(),
  });
  if (count.status !== 'confirmed' || isZero(count.surplus)) return null;
  const proposalId = count.surplusProposalId;
  return (
    <div className="mt-3 rounded-md border border-border p-3" data-testid="stock-surplus">
      <h4 className="text-sm font-medium text-foreground">{t('surplusTitle')}</h4>
      {count.surplusVoucherId ? (
        <p className="mt-1 text-sm text-subtle-foreground" data-testid="stock-surplus-done">
          {t('surplusDone')} {t('surplusDoneReversed')}
        </p>
      ) : proposalId ? (
        <Alert className="mt-2">
          <AlertDescription data-testid="stock-surplus-pending">
            {t('surplusPending')}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: proposalId }} className="text-link underline">
              {t('viewProposal')}
            </Link>
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <p className="mt-1 text-sm text-subtle-foreground">{t(`surplusWaits${chart}`, { amount: f.money(count.surplus) })}</p>
          {note.data && (
            <div className="mt-2 flex flex-col gap-1 text-sm" data-testid="stock-surplus-note">
              <p className="text-subtle-foreground" data-testid="stock-surplus-items">
                {t('surplusItems', { items: note.data.items.map((i) => `${i.name} ${i.quantity} ${i.unit}`).join(', ') })}
                {note.data.moreItems > 0 ? `, ${t('surplusMoreItems', { count: String(note.data.moreItems) })}` : ''}
              </p>
              {/* The coworker's words are still written for the Vietnam chart and dong (stock-surplus-note.ts): not shown beside Global labels. */}
              {chart === '' && note.data.explanation && (
                <p className="text-subtle-foreground" data-testid="stock-surplus-explanation">
                  <span className="font-medium">{t('surplusAiLabel')}: </span>
                  {note.data.explanation} <span className="text-xs">({t('surplusAiNote')})</span>
                </p>
              )}
              {note.data.supplier && (
                <p className="text-subtle-foreground" data-testid="stock-surplus-supplier">
                  {t('surplusSupplier', { name: note.data.supplier.name, date: f.date(note.data.supplier.lastReceived) })}
                  {canWrite && (
                    <Button
                      variant="link"
                      size="sm"
                      onClick={() => {
                        setAccount('331');
                        setPartyId(note.data?.supplier?.partyId ?? '');
                        setIdempotencyKey(crypto.randomUUID());
                      }}
                      data-testid="stock-surplus-use-supplier"
                    >
                      {t('surplusUseSupplier')}
                    </Button>
                  )}
                </p>
              )}
              {note.data.manualEntry && (
                <Alert>
                  <AlertDescription data-testid="stock-surplus-manual-entry">{t(`surplusManualEntry${chart}`)}</AlertDescription>
                </Alert>
              )}
            </div>
          )}
          {canWrite && (
            <div className="mt-2 flex flex-col gap-2">
              <Label className="text-xs">
                {t('surplusChoose')}
                <NativeSelect className="mt-1 w-full [&_select]:min-h-11" value={account} onChange={(e) => {
                    setAccount(e.target.value as SurplusAccount);
                    setIdempotencyKey(crypto.randomUUID());
                  }} data-testid="stock-surplus-account">
                  {SURPLUS_ACCOUNTS.filter((a) => chart === '' || a !== '3388').map((a) => (
                    <NativeSelectOption key={a} value={a}>
                      {a === '3388' ? t('surplusAccount3388') : t(`surplusAccount${chart}${a}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Label>
              {account === '331' && (
                <Label className="text-xs">
                  {t('surplusParty')}
                  <NativeSelect className="mt-1 w-full [&_select]:min-h-11" value={partyId} onChange={(e) => {
                      setPartyId(e.target.value);
                      setIdempotencyKey(crypto.randomUUID());
                    }} data-testid="stock-surplus-party">
                    <NativeSelectOption value="">{t('surplusChooseParty')}</NativeSelectOption>
                    {(parties.data ?? []).map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.taxCode ? `${p.name} (${p.taxCode})` : p.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Label>
              )}
              <div>
                <Button
                  className="min-h-11"
                  loading={request.isPending}
                  disabled={account === '331' && partyId === ''}
                  onClick={() => request.mutate()}
                  data-testid="stock-surplus-request"
                >
                  {t('surplusRequest')}
                </Button>
              </div>
            </div>
          )}
          {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
        </>
      )}
    </div>
  );
}

function CountCard({ count, canWrite, slug }: { count: StockCount; canWrite: boolean; slug: string }) {
  const t = useTranslations('stock.counts');
  const f = useFormat();
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const differs = count.lines.some((l) => !isZero(l.difference));
  const unpriced = count.lines.filter((l) => !isZero(l.difference) && l.unitCost === null);
  const request = useMutation({
    mutationFn: () => client.inbox.request({ command: 'finance.stock.count_confirm', idempotencyKey, input: { countId: count.id } }),
    onSettled: () => void queryClient.invalidateQueries(),
  });
  const confirmPlain = useMutation({ mutationFn: () => client.stock.counts.confirmEmpty({ countId: count.id }), onSettled: () => void refresh() });
  const cancel = useMutation({ mutationFn: () => client.stock.counts.cancel({ countId: count.id }), onSettled: () => void refresh() });
  const busy = request.isPending || confirmPlain.isPending || cancel.isPending;
  const formattedDate = f.date(count.countDate);
  const error = request.error ?? confirmPlain.error ?? cancel.error;
  return (
    <Card className="mb-4 block p-4" data-testid="stock-count">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-medium text-foreground">
          {t('countOf', { date: f.date(count.countDate) })}{' '}
          <Badge variant={STATUS_VARIANT[count.status]} data-testid="stock-count-status">
            {t(`statuses.${count.status}`)}
          </Badge>
        </h3>
        <p className="text-xs text-subtle-foreground">{t('normShort', { norm: count.lossNormPercent })}</p>
      </div>
      {count.note && <p className="mt-1 text-sm text-subtle-foreground">{count.note}</p>}
      <DataTable stacked head={[t('code'), t('name'), t('book'), t('counted'), t('difference'), t('value')]} numeric={[2, 3, 4, 5]}>
        {count.lines.map((l) => (
          <TableRow key={l.itemId} data-testid="stock-count-line">
            <TableCell data-label={t('code')}>{l.code}</TableCell>
            <TableCell>{l.name}</TableCell>
            <TableCell data-label={t('book')} className={NUM}>{l.bookQuantity}</TableCell>
            <TableCell data-label={t('counted')} className={NUM}>{l.countedQuantity}</TableCell>
            <TableCell data-label={t('difference')} className={NUM}>{isZero(l.difference) ? '' : l.difference}</TableCell>
            <TableCell data-label={t('value')} className={NUM}>{isZero(l.value) ? '' : f.money(l.value)}</TableCell>
          </TableRow>
        ))}
      </DataTable>
      {unpriced.length > 0 && count.status === 'draft' && (
        <p className="mt-2 text-xs text-warning" data-testid="stock-count-unpriced">
          {t('unpricedWarn', { codes: unpriced.map((l) => l.code).join(', ') })}
        </p>
      )}
      {request.data && count.status === 'draft' ? (
        <Alert className="mt-3">
          <AlertDescription>
            {t('requested', { date: f.date(count.countDate) })}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="text-link underline">
              {t('viewProposal')}
            </Link>{' '}
            {/* A proposal that was rejected leaves the count a draft: it can be sent again, under a new key. */}
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0 text-link underline max-md:min-h-11"
              onClick={() => {
                request.reset();
                setIdempotencyKey(crypto.randomUUID());
              }}
            >
              {t('requestAgain')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        count.status === 'draft' &&
        canWrite && (
          <div className="mt-3 flex flex-wrap gap-2">
            {differs ? (
              <Button
                className="min-h-11"
                loading={request.isPending}
                disabled={busy || unpriced.length > 0}
                onClick={() => request.mutate()}
                data-testid="stock-count-request"
              >
                {t('request')}
              </Button>
            ) : (
              <ConfirmDialog
                disabled={busy}
                title={t('confirmPlainDialog.title', { date: formattedDate })}
                description={t('confirmPlainDialog.description', { date: formattedDate })}
                confirm={t('confirmPlainDialog.confirm')}
                render={
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={confirmPlain.isPending}
                    disabled={busy}
                    data-testid="stock-count-confirm"
                  />
                }
                onConfirm={() => confirmPlain.mutate()}
              >
                {t('confirmPlain')}
              </ConfirmDialog>
            )}
            <ConfirmDialog
              destructive
              disabled={busy}
              title={t('cancelDraftDialog.title', { date: formattedDate })}
              description={t('cancelDraftDialog.description', { date: formattedDate })}
              confirm={t('cancelDraftDialog.confirm')}
              cancel={t('cancelDraftDialog.keep')}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  loading={cancel.isPending}
                  disabled={busy}
                  data-testid="stock-count-cancel"
                />
              }
              onConfirm={() => cancel.mutate()}
            >
              {t('cancelDraft')}
            </ConfirmDialog>
          </div>
        )
      )}
      <SurplusResolution count={count} canWrite={canWrite} slug={slug} />
      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
    </Card>
  );
}

export function StockCounts({
  legalEntityId,
  ready,
  canWrite,
  warehouses = [],
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canWrite: boolean;
  warehouses?: readonly StockWarehouse[];
}) {
  const t = useTranslations('stock.counts');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const chart = useChartSuffix(slug, legalEntityId, vietnamToday());
  const [making, setMaking] = useState(false);
  const counts = useQuery({ ...orpc.stock.counts.list.queryOptions({ input: { legalEntityId } }), enabled: ready });
  return (
    <section className="mt-10" aria-label={t('title')} data-testid="stock-counts">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
            <InfoPopover label={t('title')} side="bottom" align="start">
              {t(chart ? 'hintGlobalInfo' : 'hintInfo')}
            </InfoPopover>
          </div>
          <p className="max-w-3xl text-sm text-subtle-foreground">{t(`hint${chart}`)}</p>
        </div>
        {canWrite && !making && (
          <Button variant="outline" onClick={() => setMaking(true)} data-testid="stock-count-new">
            {t('new')}
          </Button>
        )}
      </div>
      {making && <CountForm legalEntityId={legalEntityId} warehouses={warehouses} onDone={() => setMaking(false)} onCancel={() => setMaking(false)} />}
      {counts.isPending ? (
        <TableSkeleton columns={6} />
      ) : counts.error ? (
        <LoadError error={counts.error} refetch={counts.refetch} isFetching={counts.isFetching} />
      ) : counts.data.length === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('empty')}</p>
      ) : (
        counts.data.map((c) => <CountCard key={c.id} count={c} canWrite={canWrite} slug={slug} />)
      )}
    </section>
  );
}
