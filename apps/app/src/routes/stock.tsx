// SPDX-License-Identifier: AGPL-3.0-only
// Stock, the "Hàng hóa" screen (#2512, ADR-0045): the items of goods with what is on hand (the sum of their moves, a negative one shown as a warning), the goods lines of posted
// invoices that matched no item and moved nothing yet ("Chưa gán hàng"), assigned here to an item (which also teaches the item that name), and each item's moves, which are
// never edited: a correction is a reversing move. Stock only mirrors the books; nothing here changes an entry. The imported marketplace orders (#2515) list below the report, and
// their shipped lines that named no item wait next to the invoice ones, assigned the same way.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  STOCK_ITEM_LIST_SEARCH_MAX,
  STOCK_REVERSE_REASON_MAX,
  STOCK_TRADES,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type StockItem,
  type StockTradeKey,
  type StockUnassignedLine,
  type StockWarehouse,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { MarketplaceOrders, MarketplaceUnassigned } from '../components/marketplace-orders.tsx';
import { StockItemNames } from '../components/stock-item-names.tsx';
import { StockLeadTime } from '../components/stock-lead-time.tsx';
import { LowStock, SuggestBar, SuggestionChip, lineKey, useLineSuggestions, type Suggestion } from '../components/stock-ai.tsx';
import { StockCounts } from '../components/stock-counts.tsx';
import { DecimalInput } from '../components/decimal-input.tsx';
import { StockCostingCard } from '../components/stock-costing.tsx';
import { InventoryHealthWorkbench } from '../components/finance/inventory-health-workbench.tsx';
import { StockOpeningPanel } from '../components/stock-opening-panel.tsx';
import { StockLotsSection } from '../components/stock-lots.tsx';
import { StockMarketplaceWritebackSection } from '../components/stock-marketplace-writeback.tsx';
import { StockTransfersSection } from '../components/stock-transfers.tsx';
import { StockWarehousesCard } from '../components/stock-warehouses.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { apiFetch, client, errorMessage, getCurrentOrg, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { decimalToSend } from '../lib/decimal-input.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import { useUrlTab } from '../lib/finance-nav-prefs.ts';
import { useDebounced } from '../lib/use-debounced.ts';

const NUM = 'text-right tabular-nums whitespace-nowrap';
const STOCK_TABS = ['inventory', 'health', 'movements', 'warehouses', 'settings'] as const;
const ITEMS_PAGE_SIZE = 50;
const ITEMS_SEARCH_PAUSE_MS = 250;

const refresh = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.stock.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.financeInventoryHealth.workbench.key() }),
  ]);

export const VN_DEFAULT_STOCK_ACCOUNT = '156';
export const GLOBAL_DEFAULT_STOCK_ACCOUNT = '1200';

/** Resolves the default stock item account code for the active org/regime (1200 on Global/intl, 156 on VN). */
export function defaultStockAccountForOrg(opts: {
  isGlobalOrg: boolean;
  regime?: string | null | undefined;
}): string {
  if (opts.regime) {
    return isInternationalRegime(opts.regime)
      ? GLOBAL_DEFAULT_STOCK_ACCOUNT
      : VN_DEFAULT_STOCK_ACCOUNT;
  }
  return opts.isGlobalOrg ? GLOBAL_DEFAULT_STOCK_ACCOUNT : VN_DEFAULT_STOCK_ACCOUNT;
}

export interface ItemFormState {
  itemId: string | null;
  code: string;
  name: string;
  unit: string;
  stockAccount: string;
  trade: StockTradeKey;
  trackLots: boolean;
}
export const blankItem = (stockAccount: string = VN_DEFAULT_STOCK_ACCOUNT): ItemFormState => ({
  itemId: null,
  code: '',
  name: '',
  unit: '',
  stockAccount,
  trade: 'goods',
  trackLots: false,
});
const fromItem = (i: StockItem): ItemFormState => ({ itemId: i.id, code: i.code, name: i.name, unit: i.unit, stockAccount: i.stockAccount, trade: i.trade, trackLots: i.trackLots });

type ItemField = 'code' | 'unit' | 'account';
// The input a server error is about, by its code (an error with no field of its own stays under the form).
function fieldOfError(code: string | undefined): ItemField | null {
  if (code === 'STOCK_ITEM_CODE_EXISTS' || code === 'STOCK_ITEM_CODE_FIXED') return 'code';
  if (code === 'STOCK_ITEM_IN_USE') return 'unit';
  if (code === 'STOCK_ACCOUNT_UNKNOWN' || code === 'STOCK_ACCOUNT_INACTIVE' || code === 'STOCK_ACCOUNT_KIND') return 'account';
  return null;
}

function ItemForm({ initial, legalEntityId, locked, onClose }: { initial: ItemFormState; legalEntityId: string | undefined; locked: boolean; onClose: () => void }) {
  const t = useTranslations('stock');
  const [form, setForm] = useState(initial);
  const save = useMutation({
    mutationFn: () =>
      client.stock.items.save({
        itemId: form.itemId,
        legalEntityId: legalEntityId ?? null,
        code: form.code.trim(),
        name: form.name.trim(),
        unit: form.unit.trim(),
        stockAccount: form.stockAccount.trim(),
        trade: form.trade,
        trackLots: form.trackLots,
      }),
    onSuccess: async () => {
      await refresh();
      onClose();
    },
  });
  const set = (patch: Partial<ItemFormState>) => setForm((s) => ({ ...s, ...patch }));
  const id = 'stock-item';
  // The field a save error is about, so the error is linked to it (aria-invalid and aria-describedby) and a screen reader says which input to fix.
  const failing = fieldOfError((save.error as { code?: string } | null)?.code);
  const flag = (field: ItemField) => (failing === field ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-error` } : {});
  const ready = form.code.trim() !== '' && form.name.trim() !== '' && form.unit.trim() !== '' && form.stockAccount.trim() !== '';
  return (
    <Card className="accounting-panel-reveal mb-6 block p-4" aria-label={form.itemId ? t('editTitle') : t('newTitle')} data-testid="stock-item-form">
      <h2 className="text-base font-medium text-foreground">{form.itemId ? t('editTitle') : t('newTitle')}</h2>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor={`${id}-code`}>{t('code')}</Label>
          <Input id={`${id}-code`} value={form.code} maxLength={40} disabled={form.itemId !== null} onChange={(e) => set({ code: e.target.value })} {...flag('code')} />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`${id}-name`}>{t('name')}</Label>
          <Input id={`${id}-name`} value={form.name} maxLength={300} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-unit`}>{t('unit')}</Label>
          <Input id={`${id}-unit`} value={form.unit} maxLength={30} disabled={locked} onChange={(e) => set({ unit: e.target.value })} {...flag('unit')} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-account`}>{t('account')}</Label>
          <Input id={`${id}-account`} value={form.stockAccount} maxLength={35} inputMode="numeric" disabled={locked} onChange={(e) => set({ stockAccount: e.target.value })} {...flag('account')} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-trade`}>{t('trade')}</Label>
          <NativeSelect id={`${id}-trade`} value={form.trade} onChange={(e) => set({ trade: e.target.value as StockTradeKey })}>
            {STOCK_TRADES.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`trades.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="mt-3 flex min-h-11 items-start gap-2">
        <Checkbox
          id={`${id}-track-lots`}
          className="mt-1"
          checked={form.trackLots}
          onCheckedChange={(on) => set({ trackLots: on === true })}
          data-testid="stock-item-track-lots"
        />
        <div>
          <Label htmlFor={`${id}-track-lots`}>{t('trackLots')}</Label>
          <p className="text-xs text-subtle-foreground">{t('trackLotsHint')}</p>
        </div>
      </div>
      {locked && <p className="mt-2 text-xs text-subtle-foreground">{t('lockedHint')}</p>}
      {save.error && <ErrorText id={`${id}-error`}>{errorMessage(save.error)}</ErrorText>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button className="max-md:min-h-11" loading={save.isPending} disabled={!ready} onClick={() => save.mutate()} data-testid="stock-item-save">
          {t('save')}
        </Button>
        <Button variant="ghost" className="max-md:min-h-11" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
    </Card>
  );
}

// The quantity of a partial return as the server takes it (a plain decimal above zero), or '' while what is typed is empty, unclear or not above zero (#8169).
const returnQuantity = (text: string, locale: Locale): string => {
  const value = decimalToSend(text, locale);
  return /^\d{1,14}(\.\d{1,6})?$/.test(value) && /[1-9]/.test(value) ? value : '';
};

function MovesPanel({ item, canWrite, onClose }: { item: StockItem; canWrite: boolean; onClose: () => void }) {
  const t = useTranslations('stock');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const moves = useQuery(orpc.stock.moves.list.queryOptions({ input: { itemId: item.id } }));
  const reverse = useMutation({ mutationFn: (v: { moveId: string; reason: string }) => client.stock.moves.reverse(v), onSuccess: refresh });
  // A reversal cannot be taken back, so the button asks once, and asks why: the reason is required and goes to the audit trail (#2618).
  const [confirming, setConfirming] = useState<string | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  // A partial return of a sale's goods (#3712): the quantity is typed once on the row of the sale's stock-out; the cost comes back with the month close.
  // The key is the identity of one return: a retry of the same draft (a response that never came) sends the same key and writes no second move; typing another quantity is another return, so a new key.
  const [returning, setReturning] = useState<{ id: string; quantity: string; key: string } | null>(null);
  const giveBack = useMutation({
    mutationFn: (v: { moveId: string; quantity: string; idempotencyKey: string }) => client.stock.moves.return(v),
    // Only the draft that was sent is cleared: one opened on another row, or edited (a new key) meanwhile, stays.
    onSuccess: (_data, v) => {
      setReturning((cur) => (cur?.id === v.moveId && cur.key === v.idempotencyKey ? null : cur));
      refresh();
    },
  });
  return (
    <Card className="accounting-panel-reveal mb-6 block p-4" data-testid="stock-moves">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-base font-medium text-foreground">{t('movesTitle', { name: item.name })}</h2>
        <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={onClose}>
          {t('close')}
        </Button>
      </div>
      {moves.isPending ? (
        <TableSkeleton columns={4} rows={5} rowClassName="min-h-11 py-2" />
      ) : moves.error ? (
        <LoadError error={moves.error} refetch={moves.refetch} isFetching={moves.isFetching} />
      ) : moves.data.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('movesEmpty')}</p>
      ) : (
        <div className="accounting-table-region">
        <DataTable head={[t('moveDate'), t('moveQuantity'), t('moveSource'), '']} numeric={[1]}>
          {moves.data.map((m) => (
            <TableRow key={m.id} data-testid="stock-move">
              <TableCell className="tabular-nums">{f.date(m.date)}</TableCell>
              <TableCell className={NUM}>{m.quantity}</TableCell>
              <TableCell>{m.isOpening ? t('openingSource') : t(`sources.${m.source}`)}</TableCell>
              <TableCell className="text-right">
                {canWrite && !m.reversed && m.returnable !== '0' && (
                  returning?.id === m.id ? (
                    <span className="mr-2 inline-flex flex-wrap items-center justify-end gap-2">
                      <span className="w-28">
                        <DecimalInput
                          aria-label={t('returnQuantity', { left: m.returnable })}
                          placeholder={t('returnLeft', { left: m.returnable })}
                          value={returning.quantity}
                          onChange={(quantity) => setReturning({ id: m.id, quantity, key: crypto.randomUUID() })}
                          data-testid="stock-move-return-quantity"
                        />
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        loading={giveBack.isPending}
                        disabled={returnQuantity(returning.quantity, locale) === ''}
                        onClick={() => giveBack.mutate({ moveId: m.id, quantity: returnQuantity(returning.quantity, locale), idempotencyKey: returning.key })}
                        data-testid="stock-move-return-confirm"
                      >
                        {t('returnConfirm')}
                      </Button>
                      <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setReturning(null)}>
                        {t('cancel')}
                      </Button>
                    </span>
                  ) : (
                    <Button variant="ghost" size="sm" className="mr-2 min-h-11" onClick={() => setReturning({ id: m.id, quantity: '', key: crypto.randomUUID() })} data-testid="stock-move-return">
                      {t('return')}
                    </Button>
                  )
                )}
                {m.reversed ? (
                  <Badge variant="secondary" className="accounting-status-badge">{t('reversed')}</Badge>
                ) : (
                  canWrite &&
                  !m.isOpening &&
                  m.source !== 'reversal' &&
                  m.source !== 'order_line' &&
                  m.source !== 'count' &&
                  m.source !== 'transfer' &&
                  (confirming === m.id ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-2">
                      <Input
                        aria-label={t('reverseReason')}
                        className="w-48"
                        placeholder={t('reverseReasonHint')}
                        maxLength={STOCK_REVERSE_REASON_MAX}
                        value={reverseReason}
                        onChange={(e) => setReverseReason(e.target.value)}
                        data-testid="stock-move-reverse-reason"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        loading={reverse.isPending && reverse.variables?.moveId === m.id}
                        disabled={reverseReason.trim() === ''}
                        onClick={() => reverse.mutate({ moveId: m.id, reason: reverseReason.trim() }, { onSettled: () => setConfirming(null) })}
                        data-testid="stock-move-reverse-confirm"
                      >
                        {t('reverseConfirm')}
                      </Button>
                      <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setConfirming(null)}>
                        {t('cancel')}
                      </Button>
                    </span>
                  ) : (
                    <Button variant="ghost" size="sm" className="min-h-11" onClick={() => { setReverseReason(''); setConfirming(m.id); }} data-testid="stock-move-reverse">
                      {t('reverse')}
                    </Button>
                  ))
                )}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
        </div>
      )}
      {moves.data?.some((m) => m.source === 'sale_return') && (
        <p className="mt-3 text-xs text-subtle-foreground" data-testid="stock-return-hint">
          {t('returnHint')}
        </p>
      )}
      {reverse.error && <ErrorText>{errorMessage(reverse.error)}</ErrorText>}
      {giveBack.error && <ErrorText>{errorMessage(giveBack.error)}</ErrorText>}
    </Card>
  );
}

// Downloads the stock report of a month as an Excel file, with the card of an item when one is named.
function useStockExport(month: string, legalEntityId: string | undefined, warehouseId: string | undefined) {
  const t = useTranslations('stock');
  return useMutation({
    mutationFn: async (itemId?: string) => {
      const response = await apiFetch(
        `/api/export/stock.xlsx?${exportQuery({ month, ...(itemId ? { itemId } : {}), ...(warehouseId ? { warehouseId } : {}) }, legalEntityId)}`,
      );
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('exportFile', { month, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
}

// The stock card of an item for a month: its moves in order with the balance after each.
function CardPanel({
  item,
  month,
  legalEntityId,
  warehouseId,
  onClose,
}: {
  item: { id: string; name: string; unit: string };
  month: string;
  legalEntityId: string | undefined;
  warehouseId: string | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('stock');
  const f = useFormat();
  const exportXlsx = useStockExport(month, legalEntityId, warehouseId);
  const card = useQuery(orpc.stock.card.queryOptions({ input: { itemId: item.id, month, ...(warehouseId ? { warehouseId } : {}) } }));
  return (
    <Card className="accounting-panel-reveal mb-6 block p-4" data-testid="stock-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="text-base font-medium text-foreground">
          {t('cardTitle', { name: item.name, month })}{' '}
          {card.data && <Badge variant={card.data.provisional ? 'secondary' : 'success'} className="accounting-status-badge">{card.data.provisional ? t('provisional') : t('closedBadge')}</Badge>}
        </h3>
        <span className="flex gap-1">
          <Button variant="ghost" size="sm" className="max-md:min-h-11" loading={exportXlsx.isPending} onClick={() => exportXlsx.mutate(item.id)} data-testid="stock-card-export">
            {t('export')}
          </Button>
          <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={onClose}>
            {t('close')}
          </Button>
        </span>
      </div>
      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}
      {card.isPending ? (
        <TableSkeleton columns={5} rows={5} />
      ) : card.error ? (
        <LoadError error={card.error} refetch={card.refetch} isFetching={card.isFetching} />
      ) : (
        <>
          <p className="mt-2 text-sm text-subtle-foreground">
            {t('cardOpening')}: {card.data.openingQuantity} {item.unit} · {t('cardClosing')}: {card.data.closingQuantity} {item.unit}
          </p>
          {card.data.moves.length === 0 ? (
            <p className="mt-3 text-sm text-subtle-foreground">{t('movesEmpty')}</p>
          ) : (
            <div className="accounting-table-region">
            <DataTable head={[t('moveDate'), t('moveSource'), t('moveQuantity'), t('cardValue'), t('balance')]} numeric={[2, 3, 4]}>
              {card.data.moves.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="tabular-nums">{f.date(m.date)}</TableCell>
                  <TableCell>{m.isOpening ? t('openingSource') : t(`sources.${m.source}`)}</TableCell>
                  <TableCell className={NUM}>{m.quantity}</TableCell>
                  <TableCell className={NUM}>{m.value === null ? '' : f.money(m.value)}</TableCell>
                  <TableCell className={NUM}>{m.balance}</TableCell>
                </TableRow>
              ))}
            </DataTable>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// Closes a month of stock (#2513): the cost of what left is posted as one entry that an owner or an admin approves in the Inbox, and a month with no cost closes at once. A closed month
// is kept as it is: its report reads what the close stored and the stock takes no more moves dated in it.
function CloseMonthCard({ month, legalEntityId, slug }: { month: string; legalEntityId: string | undefined; slug: string }) {
  const t = useTranslations('stock');
  const f = useFormat();
  // Circular 99 asks a balance on 1381 (goods waiting to be resolved) without evidence of its cause to be expensed at the reporting date (#3712 slice 3). The code reads the balance and says
  // so in fixed words; it is a warning only and never blocks the close. Nothing here needs AI.
  const check = useQuery(orpc.stock.closeCheck.queryOptions({ input: { month, legalEntityId } }));
  const warning = check.data?.applies ? (
    <Alert className="mb-4" data-testid="stock-close-1381">
      <AlertDescription className="flex items-center gap-1.5">
        <span>{t('close1381Warning', { amount: f.money(check.data.balance1381) })}</span>
        <InfoPopover label={`${t('closeSubmit')} (1381)`} side="top" align="start">
          {t('close1381WarningInfo', { amount: f.money(check.data.balance1381) })}
        </InfoPopover>
      </AlertDescription>
    </Alert>
  ) : null;
  const [confirming, setConfirming] = useState(false);
  // A month with no cost has no entry to approve: after asking, the person is told so and confirms the direct close on its own.
  const [direct, setDirect] = useState(false);
  // One key per card: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const close = useMutation({
    mutationFn: async (now: boolean): Promise<{ kind: 'requested'; proposalId: string } | { kind: 'needs_direct' } | { kind: 'closed' }> => {
      if (!now) {
        try {
          const asked = await client.inbox.request({ command: 'finance.stock.close_period', idempotencyKey, input: { month, legalEntityId } });
          return { kind: 'requested', proposalId: asked.proposalId };
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 'STOCK_CLOSE_NO_COST') throw error;
          return { kind: 'needs_direct' };
        }
      }
      await client.stock.closeEmpty({ month, legalEntityId });
      return { kind: 'closed' };
    },
    onSuccess: (outcome) => {
      if (outcome.kind === 'needs_direct') setDirect(true);
    },
    onSettled: () => void queryClient.invalidateQueries(),
  });
  const outcome = close.data;
  if (outcome?.kind === 'requested' || outcome?.kind === 'closed') {
    return (
      <Alert className="accounting-panel-reveal mb-4" role="status" aria-live="polite" data-testid="stock-close-done">
        <AlertDescription>
          {outcome.kind === 'requested' ? (
            <>
              {t('closeRequested', { month })}{' '}
              <Link to="/$slug/inbox/$id" params={{ slug, id: outcome.proposalId }} className="inline-flex min-h-11 items-center rounded-sm text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0">
                {t('closeViewProposal')}
              </Link>
            </>
          ) : (
            t('closedNoCost', { month })
          )}
        </AlertDescription>
      </Alert>
    );
  }
  const error = isStepUpRequired(close.error) ? (
    // Closing a month with no cost is R3 (a closed month is not reopened): a second factor of the last 5 minutes, then the same request again.
    <StepUpPrompt action={t('closeStepUp', { month })} onVerified={() => close.mutate(direct)} onCancel={() => close.reset()} />
  ) : (
    close.error && <ErrorText>{errorMessage(close.error)}</ErrorText>
  );
  const card = direct ? (
    <Card className="accounting-panel-reveal mb-4 block p-4" data-testid="stock-close-direct">
      <p className="max-w-3xl text-sm text-foreground">{t('closeDirectWarning', { month })}</p>
      {error}
      <div className="mt-3 flex gap-2">
        <Button className="max-md:min-h-11" loading={close.isPending} onClick={() => close.mutate(true)} data-testid="stock-close-direct-submit">
          {t('closeDirectSubmit')}
        </Button>
        <Button variant="ghost" className="max-md:min-h-11" onClick={() => setDirect(false)} disabled={close.isPending}>
          {t('cancel')}
        </Button>
      </div>
    </Card>
  ) : confirming ? (
    <Card className="accounting-panel-reveal mb-4 block p-4" data-testid="stock-close-confirm">
      <div className="flex items-center gap-1.5">
        <p className="max-w-3xl text-sm text-foreground">{t('closeWarning', { month })}</p>
        <InfoPopover label={t('closeSubmit')} side="top" align="start">
          {t('closeWarningInfo', { month })}
        </InfoPopover>
      </div>
      {error}
      <div className="mt-3 flex gap-2">
        <Button className="max-md:min-h-11" loading={close.isPending} onClick={() => close.mutate(false)} data-testid="stock-close-submit">
          {t('closeSubmit')}
        </Button>
        <Button variant="ghost" className="max-md:min-h-11" onClick={() => setConfirming(false)} disabled={close.isPending}>
          {t('cancel')}
        </Button>
      </div>
    </Card>
  ) : (
    <div className="mb-4">
      <Button variant="outline" className="max-md:min-h-11" onClick={() => setConfirming(true)} data-testid="stock-close-open">
        {t('closeMonth', { month })}
      </Button>
    </div>
  );
  return (
    <>
      {warning}
      {card}
    </>
  );
}

// Nhập xuất tồn for one month (the weighted average way, provisional until the month is closed): what each item opened, took in, sent out and closed with, in quantity and value.
function ReportSection({
  legalEntityId,
  ready,
  canWrite,
  warehouses,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canWrite: boolean;
  warehouses: readonly StockWarehouse[];
}) {
  const t = useTranslations('stock');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [month, setMonth] = useState(() => vietnamToday().slice(0, 7));
  const [warehouseId, setWarehouseId] = useState('');
  const activeWarehouseId = warehouses.length > 1 && warehouseId !== '' ? warehouseId : undefined;
  // The item whose card is open, taken from its row of the report: the report lists an item that is no longer in use when it has moves, and the item list above does not.
  const [cardOf, setCardOf] = useState<{ id: string; name: string; unit: string } | null>(null);
  const valid = /^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month);
  const exportXlsx = useStockExport(month, legalEntityId, activeWarehouseId);
  const report = useQuery({
    ...orpc.stock.report.queryOptions({ input: { month, legalEntityId, ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}) } }),
    enabled: ready && valid,
  });
  // The months a person has closed: a month with no item to show is known closed from here.
  const periods = useQuery({ ...orpc.stock.periods.queryOptions({ input: { legalEntityId } }), enabled: ready });
  // The month is closed when every item the report shows is read from what a close stored, or when the entity has a closed period for it.
  const rowsClosed = report.data !== undefined && report.data.length > 0 && report.data.every((r) => r.closed);
  // The entity a close is for: the one chosen in the shell, or the only one the report shows. With several on screen and none chosen, none is closed from here.
  const shown = new Set((report.data ?? []).map((r) => r.legalEntityId));
  const closeEntity = legalEntityId ?? (shown.size === 1 ? [...shown][0] : undefined);
  // A month that is over and not closed can be closed by anyone who writes stock.
  const periodClosed = (periods.data ?? []).some((p) => p.month === month && (closeEntity === undefined || p.legalEntityId === closeEntity));
  const closedAll = rowsClosed || periodClosed;
  const closable = canWrite && valid && closeEntity !== undefined && month < vietnamToday().slice(0, 7) && !closedAll && report.data !== undefined;
  return (
    <section className="accounting-below-fold -mx-1 mt-10 px-1" aria-label={t('reportTitle')} data-testid="stock-report">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">
            {t('reportTitle')}{' '}
            <Badge variant={closedAll ? 'success' : 'secondary'} className="accounting-status-badge" data-testid="stock-report-state">
              {closedAll ? t('closedBadge') : t('provisional')}
            </Badge>
            {report.data?.[0]?.costingMethod && (
              <Badge variant="outline" className="ml-1" data-testid="stock-report-method">
                {t(`costing.methods.${report.data[0].costingMethod}`)}
              </Badge>
            )}
          </h2>
          <p className="max-w-3xl text-sm text-subtle-foreground">{t('reportHint')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {warehouses.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="stock-report-warehouse">{t('warehouses.filterLabel')}</Label>
              <NativeSelect
                id="stock-report-warehouse"
                className="min-h-11"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                data-testid="stock-report-warehouse"
              >
                <NativeSelectOption value="">{t('warehouses.allWarehouses')}</NativeSelectOption>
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
            <Label htmlFor="stock-month">{t('month')}</Label>
            <Input id="stock-month" type="month" className="min-h-11" value={month} onChange={(e) => setMonth(e.target.value)} />
          </div>
          <Button variant="outline" className="min-h-11" loading={exportXlsx.isPending} disabled={!valid || !report.data || report.data.length === 0} onClick={() => exportXlsx.mutate(undefined)} data-testid="stock-report-export">
            {t('export')}
          </Button>
        </div>
      </div>
      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}
      {closable && <CloseMonthCard key={`${month}-${closeEntity}`} month={month} legalEntityId={closeEntity} slug={slug} />}
      {cardOf && valid && (
        <CardPanel
          key={`${cardOf.id}-${month}-${activeWarehouseId ?? 'all'}`}
          item={cardOf}
          month={month}
          legalEntityId={legalEntityId}
          warehouseId={activeWarehouseId}
          onClose={() => setCardOf(null)}
        />
      )}
      {!valid ? null : report.isPending ? (
        <TableSkeleton columns={12} rows={6} />
      ) : report.error ? (
        <LoadError error={report.error} refetch={report.refetch} isFetching={report.isFetching} />
      ) : report.data.length === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('reportEmpty')}</p>
      ) : (
        <div className="accounting-table-region">
        <DataTable
          head={[t('code'), t('name'), t('openingQty'), t('openingVal'), t('inQty'), t('inVal'), t('outQty'), t('outVal'), t('closingQty'), t('closingVal'), t('unitCost'), '']}
          numeric={[2, 3, 4, 5, 6, 7, 8, 9, 10]}
        >
          {report.data.map((r) => (
            <TableRow key={r.itemId} data-testid="stock-report-row">
              <TableCell>{r.code}</TableCell>
              <TableCell>
                {r.name}
                {/* The month's average is worked from the opening stock: a negative one (goods sold before they were bought in) makes the provisional cost unreliable until the purchase is entered. */}
                {r.openingQuantity.startsWith('-') && (
                  <span className="block text-xs text-warning" data-testid="stock-negative-opening">
                    {t('negativeOpening')}
                  </span>
                )}
              </TableCell>
              <TableCell className={NUM}>{r.openingQuantity}</TableCell>
              <TableCell className={NUM}>{f.money(r.openingValue)}</TableCell>
              <TableCell className={NUM}>{r.inQuantity}</TableCell>
              <TableCell className={NUM}>{f.money(r.inValue)}</TableCell>
              <TableCell className={NUM}>{r.outQuantity}</TableCell>
              <TableCell className={NUM}>{f.money(r.outValue)}</TableCell>
              <TableCell className={NUM}>{r.closingQuantity}</TableCell>
              <TableCell className={NUM}>{f.money(r.closingValue)}</TableCell>
              <TableCell className={NUM}>{r.unitCost === null ? '' : f.decimal(r.unitCost, 6)}</TableCell>
              <TableCell className="text-right">
                <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setCardOf({ id: r.itemId, name: r.name, unit: r.unit })} data-testid="stock-report-card">
                  {t('card')}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
        </div>
      )}
    </section>
  );
}

// The query's default page: the newest lines first.
const UNASSIGNED_SHOWN = 200;

function UnassignedRow({
  line,
  items,
  warehouses,
  canWrite,
  suggestion,
  asked,
}: {
  line: StockUnassignedLine;
  items: StockItem[];
  warehouses: readonly StockWarehouse[];
  canWrite: boolean;
  suggestion: Suggestion | undefined;
  asked: boolean;
}) {
  const t = useTranslations('stock');
  const f = useFormat();
  const [itemId, setItemId] = useState('');
  const [factor, setFactor] = useState('1');
  const [teach, setTeach] = useState(true);
  const entityWarehouses = warehouses.filter((w) => w.id !== null && w.active && w.legalEntityId === line.legalEntityId);
  const [warehouseId, setWarehouseId] = useState('');
  const assign = useMutation({
    mutationFn: () =>
      client.stock.assign({
        documentId: line.documentId,
        lineNo: line.lineNo,
        itemId,
        factor: factor.trim(),
        teach,
        ...(entityWarehouses.length > 1 && warehouseId !== '' ? { warehouseId } : {}),
      }),
    onSuccess: refresh,
  });
  const choices = items.filter((i) => i.active && i.legalEntityId === line.legalEntityId);
  const id = `unassigned-${line.documentId}-${line.lineNo}`;
  return (
    <TableRow data-testid="stock-unassigned-line">
      <TableCell>
        <div>{line.invoiceSeries}/{line.invoiceNumber}</div>
        <div className="text-xs text-subtle-foreground">{f.date(line.invoiceDate)} · {t(`directions.${line.direction}`)}</div>
      </TableCell>
      <TableCell>{line.description}</TableCell>
      <TableCell className={NUM}>
        {line.quantity} {line.unit ?? ''}
      </TableCell>
      <TableCell>
        {/* The coworker's suggestion only fills in the item below: the line is assigned, and the name taught, by the person's own click on Gán. */}
        {canWrite && <SuggestionChip suggestion={suggestion && choices.some((i) => i.id === suggestion.itemId) ? suggestion : undefined} asked={asked} items={choices} onUse={() => setItemId(suggestion?.itemId ?? '')} />}
        {canWrite ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`${id}-item`} className="sr-only">
                {t('pickItem')}
              </Label>
              <NativeSelect id={`${id}-item`} className="[&_select]:max-md:min-h-11" value={itemId} onChange={(e) => setItemId(e.target.value)}>
                <NativeSelectOption value="">{t('pickItem')}</NativeSelectOption>
                {choices.map((i) => (
                  <NativeSelectOption key={i.id} value={i.id}>
                    {i.code} {i.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-factor`} className="sr-only">
                {t('factor')}
              </Label>
              <Input id={`${id}-factor`} className="w-20 max-md:min-h-11" value={factor} inputMode="decimal" title={t('factorHint')} onChange={(e) => setFactor(e.target.value)} />
            </div>
            {entityWarehouses.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-warehouse`} className="sr-only">
                  {t('warehouses.selectWarehouse')}
                </Label>
                <NativeSelect id={`${id}-warehouse`} className="min-h-11" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} data-testid="stock-assign-warehouse">
                  <NativeSelectOption value="">{t('warehouses.selectWarehouse')}</NativeSelectOption>
                  {entityWarehouses.map((w) => (
                    <NativeSelectOption key={w.id as string} value={w.id as string}>
                      {w.code} - {w.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <label className="flex min-h-11 items-center gap-1.5 text-xs text-subtle-foreground md:min-h-0">
              <Checkbox checked={teach} onCheckedChange={(on) => setTeach(on === true)} />
              {t('teach')}
            </label>
            <Button size="sm" className="max-md:min-h-11" loading={assign.isPending} disabled={itemId === '' || factor.trim() === ''} onClick={() => assign.mutate()} data-testid="stock-assign">
              {t('assign')}
            </Button>
          </div>
        ) : null}
        {assign.error && <ErrorText>{errorMessage(assign.error)}</ErrorText>}
      </TableCell>
    </TableRow>
  );
}

export function StockPage() {
  const t = useTranslations('stock');
  const tPage = useTranslations('sign.fields');
  const tSearch = useTranslations('personalData');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed slug guard so stale cached org pack/role never leaks across org switches.
  const orgMatchesSlug = org.isSuccess && org.data !== undefined && org.data.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: entity.ready && orgMatchesSlug,
  });
  const defaultAccountReady =
    orgMatchesSlug && entity.ready && (booksEffective.isSuccess || booksEffective.isError);
  const defaultStockAccount = defaultStockAccountForOrg({
    isGlobalOrg,
    regime: booksEffective.isSuccess ? booksEffective.data?.regime : undefined,
  });
  const canWrite =
    orgMatchesSlug &&
    (org.data.role === 'owner' || org.data.role === 'admin' || org.data.role === 'member');
  const canRecordOpening = org.data?.role === 'owner' || org.data?.role === 'admin';
  const canManageScoped = orgMatchesSlug && canRecordOpening;
  const [showInactive, setShowInactive] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const searchTerm = useDebounced(searchInput.trim(), ITEMS_SEARCH_PAUSE_MS);
  const filterKey = `${entity.legalEntityId ?? 'all'}|${showInactive ? '1' : '0'}|${searchTerm}`;
  const [pageState, setPageState] = useState<{ filterKey: string; index: number }>({ filterKey, index: 0 });
  const page = pageState.filterKey === filterKey ? pageState.index : 0;
  const setPage = (next: number) => setPageState({ filterKey, index: Math.max(0, next) });
  const location = useLocation();
  const [activeTab, setActiveTab] = useUrlTab(STOCK_TABS, 'inventory', 'tab', location);
  const items = useQuery({
    ...orpc.stock.items.list.queryOptions({
      input: {
        legalEntityId: entity.legalEntityId,
        includeInactive: showInactive,
        ...(searchTerm !== '' ? { search: searchTerm } : {}),
        limit: ITEMS_PAGE_SIZE + 1,
        offset: page * ITEMS_PAGE_SIZE,
      },
    }),
    enabled: entity.ready,
  });
  const fetchedItems = items.data ?? [];
  const hasMore = fetchedItems.length > ITEMS_PAGE_SIZE;
  const list = hasMore ? fetchedItems.slice(0, ITEMS_PAGE_SIZE) : fetchedItems;
  // Pickers on unassigned lines and secondary tabs need the unfiltered active catalog whenever the table is paginated or searched.
  const needsPickerCatalog = (activeTab !== 'inventory' && activeTab !== 'health') || hasMore || searchTerm !== '' || page > 0;
  const pickerItems = useQuery({
    ...orpc.stock.items.list.queryOptions({
      input: { legalEntityId: entity.legalEntityId, includeInactive: false },
    }),
    enabled: entity.ready && needsPickerCatalog,
  });
  const catalogList = needsPickerCatalog ? (pickerItems.data ?? []) : list;
  const unassigned = useQuery({ ...orpc.stock.unassigned.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const warehousesQuery = useQuery({ ...orpc.stock.warehouses.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const activeWarehouses = (warehousesQuery.data?.warehouses ?? []).filter((w) => w.persisted && w.active);
  const [editing, setEditing] = useState<ItemFormState | null>(null);
  const [viewing, setViewing] = useState<StockItem | null>(null);
  const [viewingNames, setViewingNames] = useState<StockItem | null>(null);
  const setActive = useMutation({ mutationFn: (v: { itemId: string; active: boolean }) => client.stock.items.setActive(v), onSuccess: refresh });
  const negativeById = new Map<string, StockItem>();
  for (const item of catalogList) {
    if (item.onHand.startsWith('-')) negativeById.set(item.id, item);
  }
  for (const item of list) {
    if (item.onHand.startsWith('-')) negativeById.set(item.id, item);
  }
  const negative = [...negativeById.values()];
  const lines = unassigned.data ?? [];
  const suggestions = useLineSuggestions(lines, catalogList);

  // Reset open item form and row panels when switching org or legal entity so stale defaults/entities never leak.
  useEffect(() => {
    setEditing(null);
    setViewing(null);
    setViewingNames(null);
  }, [slug, entity.legalEntityId]);

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          canWrite ? (
            <Button
              className="min-h-11 pointer-coarse:min-h-11 md:min-h-10"
              disabled={editing !== null || !defaultAccountReady}
              onClick={() => setEditing(blankItem(defaultStockAccount))}
              data-testid="stock-new"
            >
              {t('new')}
            </Button>
          ) : undefined
        }
      />
      {negative.length > 0 && (
        <Alert data-testid="stock-negative">
          <AlertDescription>
            <strong>{t('negative')}:</strong> {negative.map((i) => `${i.code} (${i.onHand})`).join(', ')}. {t('negativeHint')}
          </AlertDescription>
        </Alert>
      )}
      {editing && (
        <ItemForm
          key={`${slug}:${entity.legalEntityId ?? 'all'}:${editing.itemId ?? 'new'}`}
          initial={editing}
          legalEntityId={entity.legalEntityId}
          locked={editing.itemId !== null && ((list.find((i) => i.id === editing.itemId) ?? catalogList.find((i) => i.id === editing.itemId))?.moves ?? 0) > 0}
          onClose={() => setEditing(null)}
        />
      )}
      {/* The panel is of the item's own entity: after the entity on screen changes it is not shown (its Reverse action must not sit on another entity's screen). */}
      {viewing && (entity.legalEntityId === undefined || viewing.legalEntityId === entity.legalEntityId) && <MovesPanel key={viewing.id} item={viewing} canWrite={canWrite} onClose={() => setViewing(null)} />}
      {viewingNames && (entity.legalEntityId === undefined || viewingNames.legalEntityId === entity.legalEntityId) && (
        <StockItemNames key={viewingNames.id} item={viewingNames} canWrite={canWrite} onClose={() => setViewingNames(null)} />
      )}

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as (typeof STOCK_TABS)[number])}>
        <div className="-mb-1 overflow-x-auto pb-1">
          <TabsList variant="line" className="w-max min-w-full justify-start border-b border-border">
            <TabsTrigger value="inventory" className="min-h-11 flex-none px-3 md:min-h-9" data-testid="stock-tab-inventory">
              {t('tabs.inventory')}
            </TabsTrigger>
            <TabsTrigger value="health" className="min-h-11 flex-none px-3 md:min-h-9" data-testid="stock-tab-health">
              {t('tabs.health')}
            </TabsTrigger>
            <TabsTrigger value="movements" className="min-h-11 flex-none px-3 md:min-h-9" data-testid="stock-tab-movements">
              {t('tabs.movements')}
            </TabsTrigger>
            <TabsTrigger value="warehouses" className="min-h-11 flex-none px-3 md:min-h-9" data-testid="stock-tab-warehouses">
              {t('tabs.warehouses')}
            </TabsTrigger>
            <TabsTrigger value="settings" className="min-h-11 flex-none px-3 md:min-h-9" data-testid="stock-tab-settings">
              {t('tabs.settings')}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="inventory" className="accounting-entry-reveal pt-4">
          {/* The delivery time the running-low list uses, changed by owners and admins (#7283); it stays reachable when no item is low. */}
          {canRecordOpening && <StockLeadTime ready={entity.ready} />}
          <LowStock legalEntityId={entity.legalEntityId} ready={entity.ready} canWrite={canWrite} />

          {lines.length > 0 && (
            <section className="mb-8" aria-label={t('unassignedTitle')} data-testid="stock-unassigned">
              <h2 className="text-base font-medium text-foreground">{t('unassignedTitle')}</h2>
              <p className="mb-3 text-sm text-subtle-foreground">{t('unassignedHint')}</p>
              {canWrite && (!needsPickerCatalog || !pickerItems.isPending) && catalogList.filter((i) => i.active).length === 0 && <p className="mb-3 text-sm text-foreground">{t('noItemsToAssign')}</p>}
              {/* A work queue: an assigned line leaves it and an older one takes its place. */}
              {lines.length >= UNASSIGNED_SHOWN && (
                <p className="mb-3 text-sm text-subtle-foreground" data-testid="stock-unassigned-capped">
                  {t('unassignedCapped', { count: UNASSIGNED_SHOWN })}
                </p>
              )}
              {canWrite && catalogList.some((i) => i.active) && <SuggestBar suggestions={suggestions} />}
              <div className="accounting-table-region">
              <DataTable head={[t('invoice'), t('description'), t('quantity'), '']} numeric={[2]}>
                {lines.map((line) => (
                  <UnassignedRow key={`${line.documentId}-${line.lineNo}`} line={line} items={catalogList} warehouses={activeWarehouses} canWrite={canWrite} suggestion={suggestions.suggestionOf(lineKey(line))} asked={suggestions.isAsked(lineKey(line))} />
                ))}
              </DataTable>
              </div>
            </section>
          )}
          {unassigned.error && <ErrorText>{errorMessage(unassigned.error)}</ErrorText>}
          <MarketplaceUnassigned legalEntityId={entity.legalEntityId} ready={entity.ready} items={catalogList} canWrite={canWrite} />

          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-medium text-foreground">{t('items')}</h2>
            <div className="flex flex-wrap items-center gap-3">
              <Input
                type="search"
                value={searchInput}
                maxLength={STOCK_ITEM_LIST_SEARCH_MAX}
                placeholder={`${tSearch('search')}: ${t('code')}, ${t('name')}`}
                aria-label={`${tSearch('search')} ${t('items')}`}
                className="min-h-11 w-full sm:w-64"
                onChange={(e) => setSearchInput(e.target.value)}
                data-testid="stock-items-search"
              />
              <label className="flex min-h-11 items-center gap-1.5 text-xs text-subtle-foreground md:min-h-0">
                <Checkbox checked={showInactive} onCheckedChange={(on) => setShowInactive(on === true)} />
                {t('showInactive')}
              </label>
            </div>
          </div>
          {items.isPending ? (
            <TableSkeleton columns={5} rows={6} rowClassName="min-h-11 py-2" />
          ) : items.error ? (
            <LoadError error={items.error} refetch={items.refetch} isFetching={items.isFetching} />
          ) : list.length === 0 ? (
            <Empty title={t('empty')} hint={t('emptyHint')} />
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
            <DataTable head={[t('code'), t('name'), t('unit'), t('onHand'), '']} numeric={[3]} stacked>
              {list.map((i) => (
                <TableRow key={i.id} data-testid="stock-item">
                  <TableCell data-label={t('code')}>{i.code}</TableCell>
                  <TableCell>
                    {i.name}
                    {i.trackLots && (
                      <Badge className="accounting-status-badge ml-2" variant="outline">
                        {t('trackLotsBadge')}
                      </Badge>
                    )}
                    {!i.active && (
                      <Badge className="accounting-status-badge ml-2" variant="secondary">
                        {t('inactive')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell data-label={t('unit')}>{i.unit}</TableCell>
                  <TableCell data-label={t('onHand')} className={NUM}>
                    {i.onHand}
                    {i.onHand.startsWith('-') && (
                      <Badge className="accounting-status-badge ml-2" variant="destructive">
                        {t('negative')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="flex flex-wrap justify-end gap-1">
                      <Button variant="ghost" size="sm" className="min-h-11" onClick={() => { setViewingNames(null); setViewing(i); }} data-testid="stock-item-moves">
                        {t('moves')}
                      </Button>
                      <Button variant="ghost" size="sm" className="min-h-11" onClick={() => { setViewing(null); setViewingNames(i); }} data-testid="stock-item-names">
                        {t('names')}
                      </Button>
                      {canWrite && (
                        <>
                          <Button variant="ghost" size="sm" className="min-h-11" disabled={editing !== null} onClick={() => setEditing(fromItem(i))} data-testid="stock-item-edit">
                            {t('edit')}
                          </Button>
                          <Button variant="ghost" size="sm" className="min-h-11" loading={setActive.isPending && setActive.variables?.itemId === i.id} onClick={() => setActive.mutate({ itemId: i.id, active: !i.active })}>
                            {i.active ? t('deactivate') : t('activate')}
                          </Button>
                        </>
                      )}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
            </div>
          )}
          {(page > 0 || hasMore) && (
            <nav
              aria-label={tPage('pageOption', { page: String(page + 1) })}
              className="mt-3 flex flex-wrap items-center justify-between gap-2"
              data-testid="stock-items-pagination"
            >
              <span role="status" aria-live="polite" className="text-sm text-subtle-foreground tabular-nums" data-testid="stock-items-page">
                {tPage('pageOption', { page: String(page + 1) })}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  disabled={page === 0 || items.isFetching}
                  onClick={() => setPage(page - 1)}
                  data-testid="stock-items-prev"
                >
                  {tPage('prevPage')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  disabled={!hasMore || items.isFetching}
                  onClick={() => setPage(page + 1)}
                  data-testid="stock-items-next"
                >
                  {tPage('nextPage')}
                </Button>
              </div>
            </nav>
          )}
          {setActive.error && <ErrorText>{errorMessage(setActive.error)}</ErrorText>}
          {/* Keyed by the entity: the open card is dropped when the entity on screen changes. */}
          <ReportSection key={entity.legalEntityId ?? 'all'} legalEntityId={entity.legalEntityId} ready={entity.ready} canWrite={canWrite} warehouses={activeWarehouses} />
          <StockCounts key={`counts-${entity.legalEntityId ?? 'all'}`} legalEntityId={entity.legalEntityId} ready={entity.ready} canWrite={canWrite} warehouses={activeWarehouses} />
          <MarketplaceOrders legalEntityId={entity.legalEntityId} ready={entity.ready} canWrite={canWrite} />
        </TabsContent>

        <TabsContent value="health" className="accounting-entry-reveal pt-4">
          <InventoryHealthWorkbench
            key={`health-${slug}-${entity.legalEntityId ?? 'all'}`}
            slug={slug}
            legalEntityId={entity.legalEntityId}
            ready={entity.ready}
            role={orgMatchesSlug ? org.data.role : undefined}
            orgLoaded={orgMatchesSlug}
            onNavigateTab={setActiveTab}
          />
        </TabsContent>

        <TabsContent value="movements" className="accounting-entry-reveal pt-4">
          <StockOpeningPanel key={`opening-${entity.legalEntityId ?? 'all'}`} legalEntityId={entity.legalEntityId} ready={entity.ready} items={catalogList} warehouses={activeWarehouses} canRecord={canManageScoped} />
          <StockTransfersSection
            key={`transfers-${entity.legalEntityId ?? 'all'}`}
            legalEntityId={entity.legalEntityId}
            ready={entity.ready}
            items={catalogList}
            warehouses={activeWarehouses}
            canWrite={canWrite}
            canReverse={canManageScoped}
          />
        </TabsContent>

        <TabsContent value="warehouses" className="accounting-entry-reveal pt-4">
          <StockLotsSection
            key={`lots-${entity.legalEntityId ?? 'all'}`}
            legalEntityId={entity.legalEntityId}
            ready={entity.ready}
            items={catalogList}
            warehouses={activeWarehouses}
            canWrite={canWrite}
            canManageSettings={canManageScoped}
          />
          <StockWarehousesCard key={`warehouses-${entity.legalEntityId ?? 'all'}`} legalEntityId={entity.legalEntityId} ready={entity.ready} canManage={canManageScoped} />
        </TabsContent>

        <TabsContent value="settings" className="accounting-entry-reveal pt-4">
          <p className="mb-4 text-sm">
            <Link to="/$slug/marketplace" params={{ slug }} className="inline-flex min-h-11 items-center rounded-sm text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0" data-testid="stock-marketplace-link">
              {t('marketplaceLink')}
            </Link>
          </p>
          <StockCostingCard key={`costing-${entity.legalEntityId ?? 'all'}`} legalEntityId={entity.legalEntityId} ready={entity.ready} canManage={canManageScoped} />
          <StockMarketplaceWritebackSection
            key={`mp-writeback-${entity.legalEntityId ?? 'all'}`}
            legalEntityId={entity.legalEntityId}
            ready={entity.ready}
            items={catalogList}
            warehouses={activeWarehouses}
            canWrite={canWrite}
            canManage={canManageScoped}
          />
        </TabsContent>
      </Tabs>
    </PageCanvas>
  );
}
