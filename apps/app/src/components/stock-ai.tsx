// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker on the Hàng hóa screen (#2514; urgency triage, PO reorder CSV and tenant hardening #12744):
// which item an unassigned invoice line is about, and the items running low with urgency triage, live-edited
// Purchase Order CSV exports, and a reorder message to the supplier. The screen works the same with AI off:
// the low-stock list, urgency triage, PO CSV exports, and the template message need no model, and a suggestion
// only fills in the item a person then confirms by assigning the line (which also teaches the name). Nothing here
// assigns a line, orders anything or sends a mail: the message and PO CSV are drafts a person reviews and approves.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  STOCK_LEAD_DAYS_DEFAULT,
  STOCK_LOW_MAX,
  STOCK_REORDER_HINT_MAX,
  STOCK_REORDER_ITEMS_MAX,
  STOCK_SUGGEST_LINES_MAX,
  type MarketplaceUnassignedLine,
  type StockAiState,
  type StockItem,
  type StockLowItem,
  type StockUnassignedLine,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { parseOrgPathname } from '../lib/org-path.ts';
import {
  STOCK_REORDER_URGENCY_FILTERS,
  buildStockReorderPoCsv,
  classifyLowStockUrgency,
  downloadStockReorderCsv,
  filterLowStockByUrgency,
  isValidReorderQuantity,
  normalizeBookCurrencyCode,
  resolveEffectiveReorderQuantity,
  stockReorderPoCsvFilename,
  summarizeLowStockTriage,
  type StockReorderPoCsvLabels,
  type StockReorderUrgency,
  type StockReorderUrgencyFilter,
} from '../lib/stock-reorder-csv.ts';

const NUM = 'text-right tabular-nums';

function safeDecodeSlug(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveRouterSlug(router: ReturnType<typeof useRouter> | undefined): string | undefined {
  const matches = router?.state?.matches;
  if (!Array.isArray(matches)) return undefined;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = (matches[i]?.params as { slug?: unknown } | undefined)?.slug;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

export const lineKey = (line: { documentId: string; lineNo: number }) => `${line.documentId}:${line.lineNo}`;

export interface Suggestion {
  itemId: string;
  reason: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Suggested items for the unassigned lines
// ---------------------------------------------------------------------------------------------------------------------

/** The coworker's suggestions for the unassigned lines, asked ten lines of one entity at a time and only when a person clicks (each ask is a paid model call). A line it was asked
 * about and gave nothing for is remembered as asked; an ask that came back busy, over budget or failed leaves its lines to be asked again. A line with no text is never asked about, and
 * a suggestion whose item is no longer in use is dropped with its mark, so that line can be asked about again. */
export function useLineSuggestions(lines: readonly StockUnassignedLine[], items: readonly StockItem[]) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const [found, setFound] = useState<ReadonlyMap<string, Suggestion>>(new Map());
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [state, setState] = useState<'usedNone' | 'usedSome' | Exclude<StockAiState, 'used'> | null>(null);
  const active = new Set(items.filter((i) => i.active).map((i) => i.id));
  const current = (key: string): Suggestion | undefined => {
    const suggestion = found.get(key);
    return suggestion !== undefined && active.has(suggestion.itemId) ? suggestion : undefined;
  };
  const isAsked = (key: string) => asked.has(key) && (!found.has(key) || current(key) !== undefined);
  const todo = lines.filter((l) => l.description.trim() !== '' && !isAsked(lineKey(l)));
  const first = todo[0];
  const next = first ? todo.filter((l) => l.legalEntityId === first.legalEntityId).slice(0, STOCK_SUGGEST_LINES_MAX) : [];
  // The lines asked about travel with the call, so what is marked as asked is exactly what was sent.
  const ask = useMutation({
    mutationFn: (asking: readonly StockUnassignedLine[]) =>
      client.stock.suggest({ legalEntityId: asking[0]?.legalEntityId as string, lines: asking.map((l) => ({ documentId: l.documentId, lineNo: l.lineNo })), lang }),
    onSuccess: (answer, asking) => {
      // Nothing to look at (quiet) moves on like an answer does, so the next click reaches the next lines; busy, budget and failed leave the lines to be asked again.
      if (answer.ai !== 'used' && answer.ai !== 'quiet') {
        setState(answer.ai);
        return;
      }
      const keys = asking.map(lineKey);
      setAsked((was) => new Set([...was, ...keys]));
      // Whatever was known of these lines is replaced by what this answer says.
      setFound((was) => new Map([...[...was].filter(([key]) => !keys.includes(key)), ...answer.suggestions.map((s): [string, Suggestion] => [lineKey(s), { itemId: s.itemId, reason: s.reason }])]));
      setState(answer.ai === 'quiet' ? 'quiet' : answer.suggestions.length > 0 ? 'usedSome' : 'usedNone');
    },
  });
  return { suggestionOf: current, isAsked, state, pending: ask.isPending, error: ask.error, send: () => ask.mutate(next), canAsk: next.length > 0, remaining: todo.length };
}

/** The coworker's suggestions for the unassigned marketplace order lines (#2686), on the same rules as the invoice lines': asked ten lines of one entity at a time and only when a person clicks, a line it
 * gave nothing for is remembered as asked, an ask that came back busy, over budget or failed leaves its lines to be asked again, and a suggestion whose item is no longer in use is dropped with its mark.
 * A line with neither a product name nor a SKU is never asked about. It only fills the item picker of the row: the person's own assign writes. */
export function useMarketplaceSuggestions(lines: readonly MarketplaceUnassignedLine[], items: readonly StockItem[]) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const [found, setFound] = useState<ReadonlyMap<string, Suggestion>>(new Map());
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [state, setState] = useState<'usedNone' | 'usedSome' | Exclude<StockAiState, 'used'> | null>(null);
  const active = new Set(items.filter((i) => i.active).map((i) => i.id));
  const current = (key: string): Suggestion | undefined => {
    const suggestion = found.get(key);
    return suggestion !== undefined && active.has(suggestion.itemId) ? suggestion : undefined;
  };
  const isAsked = (key: string) => asked.has(key) && (!found.has(key) || current(key) !== undefined);
  const todo = lines.filter((l) => ((l.itemName ?? '').trim() !== '' || (l.sku ?? '').trim() !== '') && !isAsked(l.lineId));
  const first = todo[0];
  const next = first ? todo.filter((l) => l.legalEntityId === first.legalEntityId).slice(0, STOCK_SUGGEST_LINES_MAX) : [];
  const ask = useMutation({
    mutationFn: (asking: readonly MarketplaceUnassignedLine[]) => client.marketplace.suggest({ legalEntityId: asking[0]?.legalEntityId as string, lineIds: asking.map((l) => l.lineId), lang }),
    onSuccess: (answer, asking) => {
      if (answer.ai !== 'used' && answer.ai !== 'quiet') {
        setState(answer.ai);
        return;
      }
      const keys = asking.map((l) => l.lineId);
      setAsked((was) => new Set([...was, ...keys]));
      setFound((was) => new Map([...[...was].filter(([key]) => !keys.includes(key)), ...answer.suggestions.map((s): [string, Suggestion] => [s.lineId, { itemId: s.itemId, reason: s.reason }])]));
      setState(answer.ai === 'quiet' ? 'quiet' : answer.suggestions.length > 0 ? 'usedSome' : 'usedNone');
    },
  });
  return { suggestionOf: current, isAsked, state, pending: ask.isPending, error: ask.error, send: () => ask.mutate(next), canAsk: next.length > 0, remaining: todo.length };
}

export function SuggestBar({ suggestions, testId = 'stock-suggest' }: { suggestions: Pick<ReturnType<typeof useLineSuggestions>, 'pending' | 'error' | 'send' | 'state' | 'canAsk' | 'remaining'>; testId?: string }) {
  const t = useTranslations('stock.suggest');
  const { pending, error, send, state, canAsk, remaining } = suggestions;
  return (
    <div className="mb-3 space-y-1" data-testid={`${testId}-bar`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring" loading={pending} disabled={!canAsk || pending} onClick={send} data-testid={testId}>
          {t('button')}
        </Button>
        {remaining > 0 && <span className="text-xs text-subtle-foreground">{t('remaining', { count: remaining })}</span>}
      </div>
      {state && (
        <p className="text-xs text-subtle-foreground" role="status" data-testid={`${testId}-state`}>
          {t(`state.${state}`)}
        </p>
      )}
      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

/** The suggestion under a line: the item and the coworker's reason, as an AI proposal nobody approved (a dashed outline and the proposal badge). It only fills in the item picker. */
export function SuggestionChip({ suggestion, asked, items, onUse, testId = 'stock-suggestion' }: { suggestion: Suggestion | undefined; asked: boolean; items: readonly StockItem[]; onUse: () => void; testId?: string }) {
  const t = useTranslations('stock.suggest');
  if (!suggestion) return asked ? <p className="mb-2 text-xs text-subtle-foreground">{t('none')}</p> : null;
  const item = items.find((i) => i.id === suggestion.itemId && i.active);
  if (!item) return null;
  return (
    <div className="mb-2 space-y-1 rounded-lg border border-dashed border-proposal/60 p-2" data-testid={testId}>
      <Badge variant="proposal">{t('badge')}</Badge>
      <p className="text-sm text-foreground">
        {item.code} {item.name}
      </p>
      <p className="text-xs text-muted-foreground">{suggestion.reason}</p>
      <Button type="button" size="sm" variant="outline" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={onUse} data-testid={`${testId}-use`}>
        {t('use')}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Items running low, urgency triage, PO CSV export, and the reorder message
// ---------------------------------------------------------------------------------------------------------------------

interface Group {
  key: string;
  legalEntityId: string;
  supplier: StockLowItem['supplier'];
  items: StockLowItem[];
}

// One group per entity and supplier: a message is for one supplier and one entity's books. A supplier with more items than one message may name (STOCK_REORDER_ITEMS_MAX) gets
// a group for each batch, so every group can be drafted.
function groupsOf(items: readonly StockLowItem[]): Group[] {
  const byParty = new Map<string, StockLowItem[]>();
  for (const item of items) {
    const key = `${item.legalEntityId}:${item.supplier?.partyId ?? ''}`;
    const bucket = byParty.get(key);
    if (bucket) bucket.push(item);
    else byParty.set(key, [item]);
  }
  const groups: Group[] = [];
  for (const [party, bucket] of byParty) {
    for (let from = 0; from < bucket.length; from += STOCK_REORDER_ITEMS_MAX) {
      const first = bucket[from] as StockLowItem;
      groups.push({ key: `${party}:${from}`, legalEntityId: first.legalEntityId, supplier: first.supplier, items: bucket.slice(from, from + STOCK_REORDER_ITEMS_MAX) });
    }
  }
  return groups;
}

function urgencyBadgeVariant(urgency: StockReorderUrgency): 'destructive' | 'warning' | 'secondary' {
  if (urgency === 'out_of_stock') return 'destructive';
  if (urgency === 'critical') return 'warning';
  return 'secondary';
}

function ReorderGroup({
  group,
  supplierItems,
  canWrite,
  leadDays,
  orgMatchesSlug,
  typed,
  onQuantityChange,
  registerInputRef,
  onExportSupplierCsv,
}: {
  group: Group;
  supplierItems: readonly StockLowItem[];
  canWrite: boolean;
  leadDays: number;
  orgMatchesSlug: boolean;
  typed: Readonly<Record<string, string>>;
  onQuantityChange: (itemId: string, nextValue: string) => void;
  registerInputRef: (itemId: string, el: HTMLInputElement | null) => void;
  onExportSupplierCsv: (group: Group, itemsForSupplier: readonly StockLowItem[]) => void;
}) {
  const t = useTranslations('stock.low');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const id = `reorder-${group.key}`;
  const quantityOf = (i: StockLowItem) => resolveEffectiveReorderQuantity(i, typed);
  const [hint, setHint] = useState('');
  const [text, setText] = useState<string | null>(null);
  const [state, setState] = useState<StockAiState | null>(null);
  const [copied, setCopied] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const valid = group.items.every((i) => isValidReorderQuantity(quantityOf(i)));
  const supplierCsvValid = supplierItems.every((i) => isValidReorderQuantity(quantityOf(i)));
  // A quantity is marked wrong once the person has left the field, not on every keystroke; the message under the table is tied to the fields it is about.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const wrong = (i: StockLowItem) => touched.has(i.itemId) && !isValidReorderQuantity(quantityOf(i));
  const errorId = `${id}-error`;
  // The items and quantities on screen. A message belongs to the ones it was drafted for: when they change (an edit, or the list refreshing after a line was assigned) it is hidden, so the
  // text beside the quantities is always the text for them.
  const signature = group.items.map((i) => `${i.itemId}:${quantityOf(i)}`).join('|');
  const [draftFor, setDraftFor] = useState<string | null>(null);
  const draft = useMutation({
    mutationFn: (_signature: string) =>
      client.stock.reorderDraft({
        legalEntityId: group.legalEntityId,
        ...(group.supplier ? { supplierPartyId: group.supplier.partyId } : {}),
        items: group.items.map((i) => ({ itemId: i.itemId, quantity: quantityOf(i) })),
        ...(hint.trim() ? { hint: hint.trim() } : {}),
        lang,
      }),
    onSuccess: (answer, drafted) => {
      setText(answer.text);
      setState(answer.ai);
      setDraftFor(drafted);
      setCopied(false);
    },
  });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text ?? '');
      setCopied(true);
    } catch {
      // No clipboard (a plain-HTTP page, or refused): the message is selected for a manual copy.
      textRef.current?.focus();
      textRef.current?.select();
      setCopied(false);
    }
  };
  const supplierLabel = group.supplier?.name ?? t('noSupplier');
  const email = group.supplier?.email ?? null;
  const asProposal = state === 'used';
  return (
    <Card className="mb-4 block p-4" aria-label={supplierLabel} data-testid="stock-low-group">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-foreground">{supplierLabel}</h3>
          {group.supplier ? (
            <p className="text-xs text-subtle-foreground">{email ?? t('noEmail')}</p>
          ) : (
            <p className="text-xs text-subtle-foreground">{t('noSupplierHint')}</p>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 focus-visible:ring-2 focus-visible:ring-ring"
          disabled={!orgMatchesSlug || !supplierCsvValid || supplierItems.length === 0}
          aria-label={t('csv.exportSupplierAria', { supplier: supplierLabel, count: String(supplierItems.length) })}
          onClick={() => onExportSupplierCsv(group, supplierItems)}
          data-testid="stock-low-export-supplier-csv"
        >
          {t('csv.exportSupplier')}
        </Button>
      </div>
      <div className="accounting-table-region">
        <DataTable head={[t('code'), t('name'), t('onHand'), t('cover'), t('daily'), t('orderQuantity')]} numeric={[2, 3, 4]}>
          {group.items.map((i) => {
            const urgency = classifyLowStockUrgency(i, leadDays);
            return (
              <TableRow key={i.itemId} data-testid="stock-low-item">
                <TableCell className="whitespace-nowrap">{i.code}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>{i.name}</span>
                    <Badge
                      variant={urgencyBadgeVariant(urgency)}
                      data-testid="stock-low-urgency-badge"
                    >
                      {t(`triage.badges.${urgency}`)}
                    </Badge>
                  </div>
                </TableCell>
                <TableCell className={NUM}>
                  <div>
                    {i.onHand} {i.unit}
                  </div>
                  {i.byWarehouse && i.byWarehouse.length > 1 && (
                    <div className="text-xs text-subtle-foreground" data-testid="stock-low-by-warehouse">
                      {i.byWarehouse.map((w) => `${w.code}: ${w.onHand}`).join(' · ')}
                    </div>
                  )}
                </TableCell>
                <TableCell className={NUM}>{t('coverDays', { count: i.coverDays })}</TableCell>
                <TableCell className={NUM}>{i.dailyOut}</TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-1">
                    <Label htmlFor={`${id}-${i.itemId}`} className="sr-only">
                      {t('orderQuantityOf', { name: i.name })}
                    </Label>
                    <Input
                      ref={(el) => registerInputRef(i.itemId, el)}
                      id={`${id}-${i.itemId}`}
                      className="min-h-11 w-24 text-right tabular-nums"
                      value={typed[i.itemId] ?? i.suggestedQuantity}
                      inputMode="decimal"
                      // Locked while a draft is being written, so the message that comes back is always the one for the quantities on screen.
                      disabled={!canWrite || draft.isPending}
                      aria-invalid={wrong(i)}
                      aria-describedby={wrong(i) ? errorId : undefined}
                      onBlur={() => setTouched((was) => new Set([...was, i.itemId]))}
                      onChange={(e) => onQuantityChange(i.itemId, e.target.value)}
                      data-testid="stock-low-quantity"
                    />
                    <span className="text-xs text-subtle-foreground">{i.unit}</span>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      </div>
      {group.items.some(wrong) && (
        <p id={errorId} className="mt-2 text-xs text-destructive" role="alert">
          {t('quantityInvalid')}
        </p>
      )}
      {canWrite && (
        <div className="mt-3 space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1 space-y-1">
              <Label htmlFor={`${id}-hint`} className="text-xs text-subtle-foreground">
                {t('hint')}
              </Label>
              <Input
                id={`${id}-hint`}
                className="min-h-11"
                value={hint}
                maxLength={STOCK_REORDER_HINT_MAX}
                placeholder={t('hintExample')}
                disabled={draft.isPending}
                onChange={(e) => setHint(e.target.value)}
              />
            </div>
            <Button
              type="button"
              className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              loading={draft.isPending}
              disabled={!orgMatchesSlug || !valid || draft.isPending}
              onClick={() => {
                if (!orgMatchesSlug) return;
                draft.mutate(signature);
              }}
              data-testid="stock-low-draft"
            >
              {t('draft')}
            </Button>
          </div>
          {draft.error && <ErrorText>{errorMessage(draft.error)}</ErrorText>}
          {text !== null && draftFor === signature && (
            // What the model wrote is an AI proposal nobody approved (DESIGN.md §3.1): the proposal badge and a dashed outline. The fixed template is the books' own words.
            <div className={asProposal ? 'space-y-2 rounded-lg border border-dashed border-proposal/60 p-3' : 'space-y-2 rounded-lg border border-border p-3'} data-testid="stock-low-message">
              {asProposal && <Badge variant="proposal">{t('badge')}</Badge>}
              {state && (
                <p className="text-xs text-muted-foreground" role="status" data-testid="stock-low-state">
                  {t(`state.${state}`)}
                </p>
              )}
              <Label htmlFor={`${id}-message`} className="text-xs text-subtle-foreground">
                {t('messageLabel')}
              </Label>
              <Textarea id={`${id}-message`} ref={textRef} rows={9} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void copy()} data-testid="stock-low-copy">
                  {copied ? t('copied') : t('copy')}
                </Button>
                {email && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      // The server only sends a plain address; each part is encoded anyway, so nothing in it can read as a header of the link.
                      window.location.href = `mailto:${email.split('@').map(encodeURIComponent).join('@')}?subject=${encodeURIComponent(t('mailSubject'))}&body=${encodeURIComponent(text)}`;
                    }}
                  >
                    {t('openMail')}
                  </Button>
                )}
                <p className="text-xs text-subtle-foreground">{t('sendYourself')}</p>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

export function LowStock({
  legalEntityId,
  ready,
  canWrite,
  slug,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canWrite: boolean;
  slug?: string | undefined;
}) {
  const t = useTranslations('stock.low');
  const f = useFormat();
  const contextCurrency = useOrgCurrency();
  const router = useRouter({ warn: false });
  const routerSlug = resolveRouterSlug(router);
  const pathSlug =
    typeof window !== 'undefined' && window.location?.pathname
      ? parseOrgPathname(window.location.pathname)?.slug
      : undefined;
  const activeSlug =
    slug !== undefined
      ? slug
      : (routerSlug ?? (pathSlug !== undefined ? safeDecodeSlug(pathSlug) : undefined));
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never display stale low-stock items, book currency, or PO CSV exports across a tenant switch.
  const orgMatchesSlug =
    activeSlug === undefined ? true : Boolean(activeSlug) && org.data?.slug === activeSlug;
  const bookCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeBookCurrencyCode(org.data.baseCurrency)
      : normalizeBookCurrencyCode(contextCurrency);

  const scopePrefix = `${activeSlug ?? ''}:${legalEntityId ?? ''}`;
  const [urgencyFilter, setUrgencyFilter] = useState<StockReorderUrgencyFilter>('all');
  // Live edited quantities scoped by [slug, legalEntityId]; ref + DOM input registry allow synchronous reads at CSV click time.
  const [typedByScope, setTypedByScope] = useState<{ scope: string; values: Record<string, string> }>(() => ({
    scope: scopePrefix,
    values: {},
  }));
  const typed = typedByScope.scope === scopePrefix ? typedByScope.values : {};
  const typedRef = useRef<{ scope: string; values: Record<string, string> }>({ scope: scopePrefix, values: {} });
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const [exportedStatus, setExportedStatus] = useState<string | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));

  if (seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setUrgencyFilter('all');
    setTypedByScope({ scope: scopePrefix, values: {} });
    setExportedStatus(null);
  }

  useEffect(() => {
    typedRef.current = { scope: scopePrefix, values: {} };
    inputRefs.current.clear();
  }, [scopePrefix]);

  // All of them, up to the most one read returns, the shortest cover first; when the list is cut the section says so.
  const low = useQuery({
    ...orpc.stock.low.queryOptions({ input: { legalEntityId, limit: STOCK_LOW_MAX } }),
    enabled: ready && orgMatchesSlug,
  });
  const setting = useQuery({
    ...orpc.stock.settings.get.queryOptions(),
    enabled: ready && orgMatchesSlug,
  });

  const handleQuantityChange = useCallback(
    (itemId: string, nextValue: string) => {
      const base = typedRef.current.scope === scopePrefix ? typedRef.current.values : {};
      const next = { ...base, [itemId]: nextValue };
      typedRef.current = { scope: scopePrefix, values: next };
      setTypedByScope({ scope: scopePrefix, values: next });
      setExportedStatus(null);
    },
    [scopePrefix],
  );

  const registerInputRef = useCallback((itemId: string, el: HTMLInputElement | null) => {
    if (el) inputRefs.current.set(itemId, el);
    else inputRefs.current.delete(itemId);
  }, []);

  const readLiveQuantities = useCallback(
    (targetItems: readonly StockLowItem[]): Record<string, string> => {
      const scopedTyped = typedRef.current.scope === scopePrefix ? typedRef.current.values : {};
      const snapshot: Record<string, string> = {};
      for (const item of targetItems) {
        const domEl = inputRefs.current.get(item.itemId);
        if (domEl && typeof domEl.value === 'string') {
          snapshot[item.itemId] = domEl.value;
        } else if (Object.hasOwn(scopedTyped, item.itemId)) {
          snapshot[item.itemId] = scopedTyped[item.itemId]!;
        } else {
          snapshot[item.itemId] = item.suggestedQuantity;
        }
      }
      return snapshot;
    },
    [scopePrefix],
  );

  const items = useMemo(
    () => (orgMatchesSlug ? (low.data ?? []) : []),
    [orgMatchesSlug, low.data],
  );
  const leadDays = setting.data?.leadDays ?? STOCK_LEAD_DAYS_DEFAULT;
  const summary = useMemo(
    () => summarizeLowStockTriage(items, leadDays, typed),
    [items, leadDays, typed],
  );
  const filteredItems = useMemo(
    () => filterLowStockByUrgency(items, urgencyFilter, leadDays),
    [items, urgencyFilter, leadDays],
  );
  const filteredGroups = useMemo(() => groupsOf(filteredItems), [filteredItems]);
  const filteredAllValid = useMemo(
    () => filteredItems.every((i) => isValidReorderQuantity(resolveEffectiveReorderQuantity(i, typed))),
    [filteredItems, typed],
  );

  if (!orgMatchesSlug) return null;
  if (low.error && !low.data) return <LoadError error={low.error} refetch={low.refetch} isFetching={low.isFetching} />;
  if (items.length === 0) return null;

  const isCapped = items.length >= STOCK_LOW_MAX;
  const csvLabels: StockReorderPoCsvLabels = {
    headers: {
      supplier: t('csv.headers.supplier'),
      supplierEmail: t('csv.headers.supplierEmail'),
      urgency: t('csv.headers.urgency'),
      code: t('csv.headers.code'),
      name: t('csv.headers.name'),
      unit: t('csv.headers.unit'),
      onHand: t('csv.headers.onHand'),
      dailyOut: t('csv.headers.dailyOut'),
      coverDays: t('csv.headers.coverDays'),
      suggestedQuantity: t('csv.headers.suggestedQuantity'),
      orderQuantity: t('csv.headers.orderQuantity'),
      currency: t('csv.headers.currency'),
      unitPrice: t('csv.headers.unitPrice'),
      lineTotal: t('csv.headers.lineTotal'),
      warehouses: t('csv.headers.warehouses'),
      notes: t('csv.headers.notes'),
    },
    urgency: {
      out_of_stock: t('triage.badges.out_of_stock'),
      critical: t('triage.badges.critical'),
      low: t('triage.badges.low'),
    },
    unknownSupplier: t('noSupplier'),
    cappedRowLabel: t('csv.cappedRowLabel'),
    cappedNotice: t('csv.cappedNotice', { count: String(STOCK_LOW_MAX) }),
  };

  const handleExportConsolidatedCsv = () => {
    if (!orgMatchesSlug || filteredItems.length === 0) return;
    const liveQuantities = readLiveQuantities(filteredItems);
    if (!filteredItems.every((i) => isValidReorderQuantity(liveQuantities[i.itemId]))) return;
    const csv = buildStockReorderPoCsv({
      items: filteredItems,
      leadDays,
      bookCurrency,
      liveQuantities,
      capped: isCapped,
      labels: csvLabels,
    });
    const filename = stockReorderPoCsvFilename({
      orgSlug: activeSlug,
      filter: urgencyFilter,
      capped: isCapped,
    });
    if (downloadStockReorderCsv(filename, csv)) {
      setExportedStatus(t('csv.exportedAll', { count: String(filteredItems.length) }));
    }
  };

  const handleExportSupplierCsv = (group: Group, supplierItems: readonly StockLowItem[]) => {
    if (!orgMatchesSlug || supplierItems.length === 0) return;
    const liveQuantities = readLiveQuantities(supplierItems);
    if (!supplierItems.every((i) => isValidReorderQuantity(liveQuantities[i.itemId]))) return;
    const supplierLabel = group.supplier?.name ?? t('noSupplier');
    const csv = buildStockReorderPoCsv({
      items: supplierItems,
      leadDays,
      bookCurrency,
      liveQuantities,
      capped: isCapped,
      labels: csvLabels,
    });
    const filename = stockReorderPoCsvFilename({
      orgSlug: activeSlug,
      supplierName: supplierLabel,
      filter: urgencyFilter,
      capped: isCapped,
    });
    if (downloadStockReorderCsv(filename, csv)) {
      setExportedStatus(
        t('csv.exportedSupplier', { supplier: supplierLabel, count: String(supplierItems.length) }),
      );
    }
  };

  const orderQtyDisplay =
    summary.orderQuantityByUnit.length === 0
      ? summary.totalOrderQuantity
      : summary.orderQuantityByUnit
          .map((u) => (u.unit ? `${u.quantity} ${u.unit}` : u.quantity))
          .join(' · ');

  const supplierItemsByParty = new Map<string, StockLowItem[]>();
  for (const item of filteredItems) {
    const partyKey = `${item.legalEntityId}:${item.supplier?.partyId ?? ''}`;
    const bucket = supplierItemsByParty.get(partyKey);
    if (bucket) bucket.push(item);
    else supplierItemsByParty.set(partyKey, [item]);
  }

  return (
    <section className="mb-8" aria-label={t('title')} data-testid="stock-low">
      <p className="sr-only" role="status" aria-live="polite" data-testid="stock-low-csv-status">
        {exportedStatus ?? ''}
      </p>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <InfoPopover label={t('title')} side="bottom" align="start">
            {t('subtitleInfo', { days: leadDays })}
          </InfoPopover>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          disabled={!orgMatchesSlug || filteredItems.length === 0 || !filteredAllValid}
          aria-label={t('csv.exportAllAria', { count: String(filteredItems.length) })}
          onClick={handleExportConsolidatedCsv}
          data-testid="stock-low-export-all-csv"
        >
          {t('csv.exportAll')}
        </Button>
      </div>
      <p className="mb-3 text-sm text-subtle-foreground" data-testid="stock-low-subtitle">{t('subtitle', { days: leadDays })}</p>
      {/* The delivery time could not be read: the list still shows, but it says it assumes the default instead of passing it off as the org's own (#5238). */}
      {setting.isError && <ErrorText>{t('leadDaysFailed', { days: leadDays })}</ErrorText>}
      {isCapped && (
        <p className="mb-3 text-sm text-subtle-foreground" data-testid="stock-low-capped">
          {t('capped', { count: STOCK_LOW_MAX })}
        </p>
      )}

      <div
        role="region"
        aria-label={t('triage.kpiLabel')}
        className="mb-3 rounded-lg border border-border bg-muted/25 px-3 py-2.5"
        data-testid="stock-low-triage-kpi"
      >
        <dl className="flex flex-wrap items-baseline gap-x-5 gap-y-2">
          <div className="flex items-baseline gap-1.5">
            <dt className="text-xs text-subtle-foreground">{t('triage.kpiTotal')}</dt>
            <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="stock-low-kpi-total">
              {f.number(summary.totalCount)}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className={summary.outOfStockCount > 0 ? 'text-xs text-destructive' : 'text-xs text-subtle-foreground'}>
              {t('triage.kpiOutOfStock')}
            </dt>
            <dd
              className={
                summary.outOfStockCount > 0
                  ? 'text-sm font-semibold text-destructive tabular-nums'
                  : 'text-sm font-semibold text-foreground tabular-nums'
              }
              data-testid="stock-low-kpi-out-of-stock"
            >
              {f.number(summary.outOfStockCount)}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className={summary.criticalCount > 0 ? 'text-xs text-warning' : 'text-xs text-subtle-foreground'}>
              {t('triage.kpiCritical')}
            </dt>
            <dd
              className={
                summary.criticalCount > 0
                  ? 'text-sm font-semibold text-warning tabular-nums'
                  : 'text-sm font-semibold text-foreground tabular-nums'
              }
              data-testid="stock-low-kpi-critical"
            >
              {f.number(summary.criticalCount)}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-xs text-subtle-foreground">{t('triage.kpiSuppliers')}</dt>
            <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="stock-low-kpi-suppliers">
              {f.number(summary.supplierCount)}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-xs text-subtle-foreground">{t('triage.kpiOrderQty')}</dt>
            <dd
              className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="stock-low-kpi-order-qty"
            >
              <span>{orderQtyDisplay}</span>
              {summary.editedCount > 0 && (
                <Badge variant="outline" className="text-xs font-medium tabular-nums" data-testid="stock-low-kpi-edited">
                  {t('triage.kpiEdited', { count: String(summary.editedCount) })}
                </Badge>
              )}
            </dd>
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <dt className="text-xs text-subtle-foreground">{t('triage.kpiCurrency')}</dt>
            <dd>
              <Badge variant="secondary" className="font-mono text-xs tabular-nums" data-testid="stock-low-book-currency">
                {bookCurrency}
              </Badge>
            </dd>
          </div>
        </dl>
      </div>

      <div
        role="group"
        aria-label={t('triage.filterLabel')}
        className="mb-3 flex flex-wrap items-center gap-2"
        data-testid="stock-low-filter-group"
      >
        {STOCK_REORDER_URGENCY_FILTERS.map((filterKey) => {
          const active = urgencyFilter === filterKey;
          const count =
            filterKey === 'all'
              ? summary.totalCount
              : summary.countsByUrgency[filterKey];
          return (
            <Button
              key={filterKey}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                setUrgencyFilter(filterKey);
                setExportedStatus(null);
              }}
              data-testid={`stock-low-filter-${filterKey}`}
            >
              {t(`triage.filters.${filterKey}`)} ({count})
            </Button>
          );
        })}
      </div>

      {filteredGroups.length === 0 ? (
        <div
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-4 py-3 text-sm text-subtle-foreground"
          data-testid="stock-low-filter-empty"
        >
          <span>{t('triage.emptyFiltered')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setUrgencyFilter('all')}
            data-testid="stock-low-filter-reset"
          >
            {t('triage.showAll')}
          </Button>
        </div>
      ) : (
        filteredGroups.map((group) => {
          const partyKey = `${group.legalEntityId}:${group.supplier?.partyId ?? ''}`;
          return (
            <ReorderGroup
              key={`${scopePrefix}:${group.key}`}
              group={group}
              supplierItems={supplierItemsByParty.get(partyKey) ?? group.items}
              canWrite={canWrite}
              leadDays={leadDays}
              orgMatchesSlug={orgMatchesSlug}
              typed={typed}
              onQuantityChange={handleQuantityChange}
              registerInputRef={registerInputRef}
              onExportSupplierCsv={handleExportSupplierCsv}
            />
          );
        })
      )}
    </section>
  );
}
