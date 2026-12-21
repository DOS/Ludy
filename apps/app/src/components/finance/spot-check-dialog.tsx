// SPDX-License-Identifier: AGPL-3.0-only
// Mandatory 20% random spot-check confirmation dialog + keyboard shortcut legend modal
// for Accounting batch review screens (Wave 7B-1B, issue #10903, parent epic #10813).
// Reuses @ludy/l10n-vn's deterministic unbiased 20% sampler, works 100% with AI off,
// never renders raw Postgres UUIDs, and enforces >= 44px touch targets and 360px wrapping.
import { useId, useMemo, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import type { IntakeBatchSpotCheckContract } from '@ludy/kernel-contract';
import {
  BATCH_SPOT_CHECK_DEFAULT_RATE,
  requiresBatchSpotCheck,
  selectBatchSpotCheckSample,
} from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { useFormat, useOrgCurrency } from '../../i18n/provider.tsx';

const RAW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeDisplayText(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

export interface SpotCheckItem {
  id: string;
  /** Human-readable invoice series/number or filename (never a raw UUID). */
  reference: string;
  /** Vendor / counterparty name or document description. */
  counterpartyOrDescription: string;
  /** Decimal string amount (e.g. "1500000"), or null when unavailable. */
  amount: string | null;
  /** Optional currency code, defaults to VND. */
  currency?: string | null | undefined;
  /** Human-readable proposed account or routing target (never a raw UUID). */
  proposedAccountOrTarget: string;
}

export interface SpotCheckConfirmPayload {
  itemIds: string[];
  spotCheck: IntakeBatchSpotCheckContract;
}

export interface SpotCheckConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pinned snapshot of clean high-confidence items eligible for this batch approval. */
  items: readonly SpotCheckItem[];
  pending?: boolean | undefined;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'] | undefined;
  sampleRate?: string | undefined;
  /** Optional RNG override for deterministic unit tests (defaults to crypto.getRandomValues). */
  randomUint32?: (() => number) | undefined;
  onConfirm: (payload: SpotCheckConfirmPayload) => void;
}

interface SpotCheckConfirmBodyProps {
  items: readonly SpotCheckItem[];
  pending: boolean;
  sampleRate: string;
  randomUint32?: (() => number) | undefined;
  onCancel: () => void;
  onConfirm: (payload: SpotCheckConfirmPayload) => void;
}

function SpotCheckConfirmBody({
  items,
  pending,
  sampleRate,
  randomUint32,
  onCancel,
  onConfirm,
}: SpotCheckConfirmBodyProps) {
  const bookCurrency = useOrgCurrency();
  const t = useTranslations('financeIntake.spotCheck');
  const common = useTranslations('common');
  const f = useFormat();
  const checkboxPrefix = useId();

  const [sample] = useState<SpotCheckItem[]>(() =>
    requiresBatchSpotCheck(items.length)
      ? selectBatchSpotCheckSample(items, { sampleRate, randomUint32 })
      : [],
  );
  const [verifiedIds, setVerifiedIds] = useState<ReadonlySet<string>>(() => new Set());

  const verifiedCount = sample.reduce((count, item) => (verifiedIds.has(item.id) ? count + 1 : count), 0);
  const allVerified = sample.length > 0 && verifiedCount === sample.length;
  const canSubmit = requiresBatchSpotCheck(items.length) && allVerified && !pending;

  const toggleItem = (itemId: string, checked: boolean) => {
    setVerifiedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  };

  const handleConfirm = () => {
    if (!canSubmit) return;
    const sampleItemIds = sample.map((item) => item.id);
    const verifiedItemIds = sampleItemIds.filter((id) => verifiedIds.has(id));
    onConfirm({
      itemIds: items.map((item) => item.id),
      spotCheck: {
        sampleItemIds,
        verifiedItemIds,
        sampleRate,
        totalBatchCount: items.length,
      },
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('title', { sampleCount: String(sample.length), totalCount: String(items.length) })}</DialogTitle>
        <DialogDescription>
          {t('description', { sampleCount: String(sample.length), totalCount: String(items.length) })}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3">
        <div
          role="status"
          aria-live="polite"
          data-testid="spot-check-progress"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
        >
          <span className="font-medium">
            {t('progress', { checked: String(verifiedCount), total: String(sample.length) })}
          </span>
          <Badge variant={allVerified ? 'success' : 'secondary'}>
            {allVerified ? t('readyBadge') : t('pendingBadge')}
          </Badge>
        </div>

        <fieldset className="space-y-2 border-0 p-0">
          <legend className="sr-only">{t('listLegend')}</legend>
          {sample.map((item, idx) => {
            const checkboxId = `${checkboxPrefix}-item-${idx}`;
            const isChecked = verifiedIds.has(item.id);
            const displayRef = sanitizeDisplayText(item.reference, t('fallbackRef', { index: String(idx + 1) }));
            const displayCounterparty = sanitizeDisplayText(item.counterpartyOrDescription, t('fallbackDash'));
            const displayAccount = sanitizeDisplayText(item.proposedAccountOrTarget, t('fallbackDash'));
            const trimmedAmount = item.amount?.trim() ?? '';
            const currency = item.currency?.trim() || bookCurrency;
            const formattedAmount = trimmedAmount
              ? f.money(trimmedAmount, currency)
              : t('fallbackAmount');

            return (
              <label
                key={item.id}
                htmlFor={checkboxId}
                data-testid={`spot-check-item-${idx}`}
                className={
                  isChecked
                    ? 'flex min-h-11 max-w-full cursor-pointer items-start gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3 transition-colors'
                    : 'flex min-h-11 max-w-full cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 transition-colors hover:border-primary/40'
                }
              >
                <span className="flex min-h-11 min-w-11 shrink-0 items-center justify-center -my-2 -ml-1">
                  <Checkbox
                    id={checkboxId}
                    checked={isChecked}
                    disabled={pending}
                    onCheckedChange={(checked) => toggleItem(item.id, checked === true)}
                    aria-label={t('checkItemAria', { ref: displayRef })}
                  />
                </span>
                <div className="min-w-0 flex-1 space-y-1 text-xs">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <span className="min-w-0 break-words text-sm font-medium text-foreground">{displayRef}</span>
                    <span className="shrink-0 font-medium tabular-nums text-foreground">{formattedAmount}</span>
                  </div>
                  <p className="min-w-0 break-words text-muted-foreground">{displayCounterparty}</p>
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-subtle-foreground">{t('proposedAccountLabel')}:</span>
                    <Badge variant="outline" className="h-auto max-w-full whitespace-normal break-words">
                      {displayAccount}
                    </Badge>
                  </div>
                </div>
              </label>
            );
          })}
        </fieldset>

        <p className="text-xs text-subtle-foreground">{t('auditNote')}</p>
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={pending}
          onClick={onCancel}
        >
          {common('cancel')}
        </Button>
        <Button
          type="button"
          className="min-h-11"
          loading={pending}
          disabled={!canSubmit}
          data-testid="spot-check-confirm-btn"
          onClick={handleConfirm}
        >
          {t('confirmBtn', { count: String(items.length) })}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Mandatory 20% random spot-check confirmation dialog before bulk-approving >= 2 high-confidence items.
 * Samples freshly each time it opens and disables confirmation until 100% of sampled items are verified.
 */
export function SpotCheckConfirmDialog({
  open,
  onOpenChange,
  items,
  pending = false,
  finalFocus,
  sampleRate = BATCH_SPOT_CHECK_DEFAULT_RATE,
  randomUint32,
  onConfirm,
}: SpotCheckConfirmDialogProps) {
  const common = useTranslations('common');
  const batchKey = useMemo(() => items.map((item) => item.id).join(','), [items]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent
        closeLabel={common('close')}
        className="max-w-[calc(100%-1.5rem)] sm:max-w-lg"
        data-testid="spot-check-dialog"
        {...(finalFocus === undefined ? {} : { finalFocus })}
      >
        {open ? (
          <SpotCheckConfirmBody
            key={batchKey}
            items={items}
            pending={pending}
            sampleRate={sampleRate}
            randomUint32={randomUint32}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export type ShortcutLegendKeyId = 'next' | 'prev' | 'preview' | 'edit' | 'approve' | 'legend' | 'escape';

export interface ShortcutLegendEntry {
  id: ShortcutLegendKeyId;
  keys: readonly string[];
  label?: string | undefined;
}

export const DEFAULT_SHORTCUT_ENTRIES: readonly ShortcutLegendEntry[] = [
  { id: 'next', keys: ['J', '↓'] },
  { id: 'prev', keys: ['K', '↑'] },
  { id: 'preview', keys: ['Space'] },
  { id: 'edit', keys: ['E'] },
  { id: 'approve', keys: ['A'] },
  { id: 'legend', keys: ['?'] },
  { id: 'escape', keys: ['Esc'] },
];

export const BANK_SHORTCUT_ENTRIES: readonly ShortcutLegendEntry[] = [
  { id: 'next', keys: ['J', '↓'] },
  { id: 'prev', keys: ['K', '↑'] },
  { id: 'preview', keys: ['Space'] },
  { id: 'legend', keys: ['?'] },
  { id: 'escape', keys: ['Esc'] },
];

export interface ShortcutLegendDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shortcuts?: readonly ShortcutLegendEntry[] | undefined;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'] | undefined;
}

/**
 * Accessible keyboard shortcut legend modal (`?`) for Accounting batch review screens.
 */
export function ShortcutLegendDialog({
  open,
  onOpenChange,
  shortcuts = DEFAULT_SHORTCUT_ENTRIES,
  finalFocus,
}: ShortcutLegendDialogProps) {
  const t = useTranslations('financeIntake.shortcuts');
  const common = useTranslations('common');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-w-[calc(100%-1.5rem)] sm:max-w-md"
        data-testid="shortcut-legend-dialog"
        {...(finalFocus === undefined ? {} : { finalFocus })}
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <dl className="divide-y divide-border rounded-lg border border-border bg-card">
          {shortcuts.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
            >
              <dt className="flex flex-wrap items-center gap-1">
                {entry.keys.map((keyLabel) => (
                  <kbd
                    key={keyLabel}
                    className="inline-flex min-w-7 items-center justify-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
                  >
                    {keyLabel}
                  </kbd>
                ))}
              </dt>
              <dd className="min-w-0 text-right text-xs text-muted-foreground">
                {entry.label ?? t(`items.${entry.id}`)}
              </dd>
            </div>
          ))}
        </dl>

        <p className="text-xs text-subtle-foreground">{t('inputSafeHint')}</p>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
