// SPDX-License-Identifier: AGPL-3.0-only
// Component, helper, mobile-safety, and i18n tests for PeriodMismatchQueue (Wave 39-2b, issue #13902).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntakeItemContract } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h('div', { 'data-mock-dialog': open ? 'open' : 'closed' }, open ? children : null),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogClose: ({
      render,
      children,
      onClick,
    }: {
      render?: ReactNode;
      children?: ReactNode;
      onClick?: () => void;
    }) => {
      const label = children;
      return h(
        'button',
        {
          type: 'button',
          'data-mock-dialog-close': render ? 'custom' : 'default',
          onClick,
        },
        label,
      );
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { createElement: h } = await import('react');
  return {
    Popover: ({ children }: { children?: ReactNode }) => h('div', null, children),
    PopoverTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('button', { type: 'button', 'aria-label': rest['aria-label'], 'data-testid': rest['data-testid'] }, children),
    PopoverContent: ({ children }: { children?: ReactNode }) => h('div', null, children),
    PopoverTitle: ({ children }: { children?: ReactNode }) => h('strong', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  PeriodMismatchQueue,
  buildCandidateTargetPeriods,
  formatPeriodMmYyyy,
  getMismatchBadgeKind,
  getQueueBlockKind,
  isPeriodLockedByThroughUi,
  shiftPeriodYm,
} = await import('../src/components/finance/period-mismatch-queue.tsx');

function makeItem(overrides: Partial<IntakeItemContract> = {}): IntakeItemContract {
  return {
    id: '0195a000-0000-7000-8000-000000000001',
    batchId: '0195a000-0000-7000-8000-0000000000b1',
    legalEntityId: '0195a000-0000-7000-8000-0000000000e1',
    fileId: '0195a000-0000-7000-8000-0000000000f1',
    filename: 'hoa-don-thang-10.xml',
    contentType: 'application/xml',
    status: 'classified',
    targetKind: 'purchase_invoice',
    direction: 'purchase',
    confidenceTier: 'high',
    classifierTier: 'tier1_deterministic',
    reason: 'Hóa đơn điện tử ND123',
    warnings: ['period_mismatch'],
    extractedPreview: {
      kind: 'einvoice_xml',
      issueDate: '2026-10-18',
      accountingPeriod: '2026-11',
      detectedPeriods: ['2026-10'],
      mismatchedPeriods: ['2026-10'],
    },
    matchedRuleId: null,
    routedCommand: null,
    routedEntityId: null,
    cleanHighConfidence: false,
    reclassifiedBy: null,
    reclassifiedAt: null,
    approvedBy: null,
    approvedAt: null,
    createdAt: '2026-11-05T08:00:00.000Z',
    updatedAt: '2026-11-05T08:00:00.000Z',
    ...overrides,
  };
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      entries.push([path, value]);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, path));
    }
  }
  return entries;
}

describe('PeriodMismatchQueue pure helpers (#13902)', () => {
  it('formats, shifts, and checks period lock boundaries', () => {
    expect(formatPeriodMmYyyy('2026-10')).toBe('10/2026');
    expect(shiftPeriodYm('2026-01', -1)).toBe('2025-12');
    expect(shiftPeriodYm('2026-12', 1)).toBe('2027-01');
    expect(isPeriodLockedByThroughUi('2026-09', '2026-09-30')).toBe(true);
    expect(isPeriodLockedByThroughUi('2026-10', '2026-09-30')).toBe(false);
  });

  it('derives mismatch badge precedence and move block reasons accurately', () => {
    const plain = makeItem();
    expect(getMismatchBadgeKind(plain, null)).toBe('period_mismatch');
    expect(getQueueBlockKind(plain, null)).toBeNull();

    expect(getMismatchBadgeKind(plain, '2026-10-31')).toBe('period_mismatch_locked');
    expect(getQueueBlockKind(plain, '2026-11-30')).toBe('source_locked');

    // Stale period_mismatch_locked tag clears once live lock state finishes loading as unlocked.
    const staleLocked = makeItem({
      warnings: ['period_mismatch_locked'],
      extractedPreview: { accountingPeriod: '2026-10', detectedPeriods: ['2026-09'], mismatchedPeriods: ['2026-09'] },
    });
    expect(getMismatchBadgeKind(staleLocked, null, false)).toBe('period_mismatch_locked');
    expect(getMismatchBadgeKind(staleLocked, null, true)).toBe('period_mismatch');

    const ambiguous = makeItem({
      warnings: ['period_mismatch_ambiguous'],
      extractedPreview: { accountingPeriod: '2026-11', detectedPeriods: ['2026-09', '2026-10'], mismatchedPeriods: ['2026-09', '2026-10'] },
    });
    expect(getMismatchBadgeKind(ambiguous, null)).toBe('period_mismatch_ambiguous');
    expect(getQueueBlockKind(ambiguous, null)).toBe('ambiguous');

    const posted = makeItem({ status: 'approved' });
    expect(getQueueBlockKind(posted, null)).toBe('posted');

    const protectedItem = makeItem({ status: 'failed' });
    expect(getQueueBlockKind(protectedItem, null)).toBe('protected');

    const clean = makeItem({
      warnings: [],
      extractedPreview: { accountingPeriod: '2026-11', detectedPeriods: ['2026-11'], mismatchedPeriods: [] },
    });
    expect(getMismatchBadgeKind(clean, null)).toBeNull();
  });

  it('builds sorted candidate target periods marking locked and suggested months', () => {
    const opts = buildCandidateTargetPeriods(makeItem(), '2026-09-30');
    const oct = opts.find((o) => o.value === '2026-10');
    const sep = opts.find((o) => o.value === '2026-09');
    const dec = opts.find((o) => o.value === '2026-12');
    expect(oct).toEqual({ value: '2026-10', locked: false, suggested: true });
    expect(sep).toEqual({ value: '2026-09', locked: true, suggested: false });
    expect(dec).toEqual({ value: '2026-12', locked: false, suggested: false });
    expect(opts.some((o) => o.value === '2026-11')).toBe(false);
  });
});

describe('PeriodMismatchQueue component & mobile UX (#13902)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;
  let body: FakeDomNode;

  beforeEach(() => {
    harness = createScopedDomHarness();
    body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function mountQueue(props: {
    items: IntakeItemContract[];
    lockedThrough?: string | null;
    lockStateLoaded?: boolean;
    canMove?: boolean;
    pendingItemId?: string | null;
    locale?: 'vi' | 'en';
    onMovePeriod?: (input: { itemId: string; targetPeriod: string; reason?: string }) => Promise<void> | void;
  }) {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const locale = props.locale ?? 'vi';
    await act(async () => {
      root.render(
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <PeriodMismatchQueue
            items={props.items}
            lockedThrough={props.lockedThrough ?? null}
            lockStateLoaded={props.lockStateLoaded}
            canMove={props.canMove ?? true}
            pendingItemId={props.pendingItemId ?? null}
            batchKey="batch-1"
            onMovePeriod={props.onMovePeriod ?? vi.fn()}
          />
        </IntlProvider>,
      );
    });
    return container;
  }

  it('renders nothing when no items have period mismatches', async () => {
    const container = await mountQueue({
      items: [
        makeItem({
          warnings: [],
          extractedPreview: { accountingPeriod: '2026-11', detectedPeriods: ['2026-11'], mismatchedPeriods: [] },
        }),
      ],
    });
    expect(container.querySelector('[data-testid="period-mismatch-queue"]')).toBeNull();
  });

  it('renders mismatch, locked, and ambiguous badges and executes move after confirmation', async () => {
    const onMovePeriod = vi.fn();
    const movable = makeItem({ id: '0195a000-0000-7000-8000-000000000011', filename: 'ok-move.xml' });
    const locked = makeItem({
      id: '0195a000-0000-7000-8000-000000000012',
      filename: 'locked.xml',
      warnings: ['period_mismatch_locked'],
      extractedPreview: { accountingPeriod: '2026-09', detectedPeriods: ['2026-08'], mismatchedPeriods: ['2026-08'] },
    });
    const ambiguous = makeItem({
      id: '0195a000-0000-7000-8000-000000000013',
      filename: 'multi.xlsx',
      warnings: ['period_mismatch_ambiguous'],
      extractedPreview: { accountingPeriod: '2026-11', detectedPeriods: ['2026-10', '2026-12'], mismatchedPeriods: ['2026-10', '2026-12'] },
    });

    const container = await mountQueue({
      items: [movable, locked, ambiguous],
      lockedThrough: '2026-09-30',
      onMovePeriod,
    });

    expect(container.querySelector('[data-testid="period-mismatch-queue"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="period-mismatch-badge-period_mismatch"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="period-mismatch-badge-period_mismatch_locked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="period-mismatch-badge-period_mismatch_ambiguous"]')).not.toBeNull();

    const moveBtn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000011"]');
    expect(moveBtn).not.toBeNull();
    expect(moveBtn?.disabled).toBe(false);

    const lockedBtn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000012"]');
    expect(lockedBtn?.disabled).toBe(true);

    const ambiguousBtn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000013"]');
    expect(ambiguousBtn?.disabled).toBe(true);

    await act(async () => {
      moveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onMovePeriod).not.toHaveBeenCalled();

    const confirmBtn = container.querySelectorAll('[data-mock-dialog-close="custom"]').find((el) =>
      (el.textContent ?? '').includes(viMessages.financeIntake.periodMismatch.confirmBtn),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(onMovePeriod).toHaveBeenCalledTimes(1);
    expect(onMovePeriod).toHaveBeenCalledWith({
      itemId: movable.id,
      targetPeriod: '2026-10',
    });
  });

  it('keeps move disabled by default when source is open but suggested target period is locked', async () => {
    const lockedSuggested = makeItem({
      id: '0195a000-0000-7000-8000-000000000021',
      filename: 'suggested-locked.xml',
      warnings: ['period_mismatch_locked'],
      extractedPreview: { accountingPeriod: '2026-10', detectedPeriods: ['2026-09'], mismatchedPeriods: ['2026-09'] },
    });
    const container = await mountQueue({
      items: [lockedSuggested],
      lockedThrough: '2026-09-30',
    });
    const btn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000021"]');
    expect(btn?.disabled).toBe(true);
  });

  it('clears stale locked badge and enables move once lockStateLoaded is true and period is unlocked', async () => {
    const staleLocked = makeItem({
      id: '0195a000-0000-7000-8000-000000000022',
      filename: 'unlocked-now.xml',
      warnings: ['period_mismatch_locked'],
      extractedPreview: { accountingPeriod: '2026-10', detectedPeriods: ['2026-09'], mismatchedPeriods: ['2026-09'] },
    });
    const container = await mountQueue({
      items: [staleLocked],
      lockedThrough: null,
      lockStateLoaded: true,
    });
    expect(container.querySelector('[data-testid="period-mismatch-badge-period_mismatch_locked"]')).toBeNull();
    expect(container.querySelector('[data-testid="period-mismatch-badge-period_mismatch"]')).not.toBeNull();
    const btn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000022"]');
    expect(btn?.disabled).toBe(false);
  });

  it('falls back to suggested open period when a previously selected target drops out of options', async () => {
    const itemBefore = makeItem({
      id: '0195a000-0000-7000-8000-000000000031',
      filename: 'retarget.xml',
      extractedPreview: { accountingPeriod: '2026-11', detectedPeriods: ['2026-10'], mismatchedPeriods: ['2026-10'] },
    });
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const onMovePeriod = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <PeriodMismatchQueue
            items={[itemBefore]}
            lockedThrough={null}
            lockStateLoaded={true}
            canMove={true}
            pendingItemId={null}
            batchKey="batch-retarget"
            onMovePeriod={onMovePeriod}
          />
        </IntlProvider>,
      );
    });

    const selectEl = container.querySelector('[data-testid="period-mismatch-select-0195a000-0000-7000-8000-000000000031"]');
    expect(selectEl).not.toBeNull();
    await act(async () => {
      if (selectEl) {
        (selectEl as unknown as { value: string }).value = '2026-12';
        selectEl.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
    });

    const itemAfterWrongMove = makeItem({
      id: '0195a000-0000-7000-8000-000000000031',
      filename: 'retarget.xml',
      extractedPreview: { accountingPeriod: '2026-12', detectedPeriods: ['2026-10'], mismatchedPeriods: ['2026-10'] },
    });
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <PeriodMismatchQueue
            items={[itemAfterWrongMove]}
            lockedThrough={null}
            lockStateLoaded={true}
            canMove={true}
            pendingItemId={null}
            batchKey="batch-retarget"
            onMovePeriod={onMovePeriod}
          />
        </IntlProvider>,
      );
    });

    const btn = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000031"]');
    expect(btn?.disabled).toBe(false);
    await act(async () => {
      btn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const confirmBtn = container.querySelectorAll('[data-mock-dialog-close="custom"]').find((el) =>
      (el.textContent ?? '').includes(viMessages.financeIntake.periodMismatch.confirmBtn),
    );
    await act(async () => {
      confirmBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onMovePeriod).toHaveBeenCalledWith({
      itemId: itemAfterWrongMove.id,
      targetPeriod: '2026-10',
    });
  });

  it('allows clearing target period back to empty placeholder and disables move', async () => {
    const item = makeItem({
      id: '0195a000-0000-7000-8000-000000000032',
      filename: 'clear-target.xml',
    });
    const container = await mountQueue({ items: [item], lockedThrough: null, lockStateLoaded: true });
    const selectEl = container.querySelector('[data-testid="period-mismatch-select-0195a000-0000-7000-8000-000000000032"]');
    const btnBefore = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000032"]');
    expect(btnBefore?.disabled).toBe(false);

    await act(async () => {
      if (selectEl) {
        (selectEl as unknown as { value: string }).value = '';
        selectEl.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
    });
    const btnAfter = container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000032"]');
    expect(btnAfter?.disabled).toBe(true);
  });

  it('hides move controls for read-only viewers and renders mobile-safe copy', async () => {
    const container = await mountQueue({
      items: [makeItem()],
      canMove: false,
      locale: 'en',
    });
    expect(container.querySelector('[data-testid="period-mismatch-move-btn-0195a000-0000-7000-8000-000000000001"]')).toBeNull();
    expect(container.textContent).toContain(enMessages.financeIntake.periodMismatch.blocked.readOnly);
  });

  it('maintains 44px targets, zero horizontal overflow guards, zero Hoi Ly copy, zero em dashes, and VI/EN parity', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../src/components/finance/period-mismatch-queue.tsx', import.meta.url)),
      'utf8',
    );
    expect(src).toContain('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).toContain('min-h-11');
    expect(src).toContain('break-words');
    expect(src).toContain('w-full sm:w-48');
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const viLeaves = collectLeafEntries(viMessages.financeIntake.periodMismatch as unknown as Record<string, unknown>);
    const enLeaves = collectLeafEntries(enMessages.financeIntake.periodMismatch as unknown as Record<string, unknown>);
    expect(viLeaves.map(([k]) => k).sort()).toEqual(enLeaves.map(([k]) => k).sort());

    const enMap = new Map(enLeaves);
    for (const [key, viVal] of viLeaves) {
      const enVal = enMap.get(key) ?? '';
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
      expect(viVal).not.toMatch(/Hỏi\s+Ly/i);
      expect(enVal).not.toMatch(/Ask\s+Ly/i);
      expect(extractPlaceholders(viVal)).toEqual(extractPlaceholders(enVal));
    }
  });
});
