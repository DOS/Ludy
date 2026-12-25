// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { PeriodReviewQueryRow } from '@ludy/kernel-contract';
import { filterPeriodReviewQueries } from '../src/components/finance/external-accountant-review-hub.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { MONTH_END_HUB_TABS, resolveMonthEndHubTab } from '../src/lib/month-end-hub.ts';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

const sampleQueries: PeriodReviewQueryRow[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    legalEntityId: '00000000-0000-4000-8000-000000000010',
    periodYm: '2026-12',
    voucherId: null,
    bankLineId: null,
    status: 'open',
    subject: 'Missing invoice',
    question: null,
    replies: [],
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    resolvedBy: null,
    resolvedAt: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    legalEntityId: '00000000-0000-4000-8000-000000000010',
    periodYm: '2026-12',
    voucherId: null,
    bankLineId: null,
    status: 'answered',
    subject: 'Bank fee check',
    question: null,
    replies: [],
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    resolvedBy: null,
    resolvedAt: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    legalEntityId: '00000000-0000-4000-8000-000000000010',
    periodYm: '2026-12',
    voucherId: null,
    bankLineId: null,
    status: 'resolved',
    subject: 'Payroll reconciled',
    question: null,
    replies: [],
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    resolvedBy: '00000000-0000-4000-8000-000000000099',
    resolvedAt: '2026-12-22T01:00:00.000Z',
  },
];

describe('ExternalAccountantReviewHub helpers & i18n', () => {
  it('filters review queries by status', () => {
    expect(filterPeriodReviewQueries(sampleQueries, 'all')).toHaveLength(3);
    expect(filterPeriodReviewQueries(sampleQueries, 'open').map((q) => q.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterPeriodReviewQueries(sampleQueries, 'answered').map((q) => q.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(filterPeriodReviewQueries(sampleQueries, 'resolved').map((q) => q.id)).toEqual([
      '00000000-0000-4000-8000-000000000003',
    ]);
  });

  it('registers period_review tab in Month-End Hub URL resolution', () => {
    expect(MONTH_END_HUB_TABS).toContain('period_review');
    expect(resolveMonthEndHubTab('?tab=period_review', '')).toBe('period_review');
    expect(resolveMonthEndHubTab('', '#period_review')).toBe('period_review');
  });

  it('keeps EN and VI periodReview i18n keys 1:1 and 100% vendor-neutral', () => {
    const enKeys = flattenKeys(en.financeMonthEndHub.periodReview as unknown as Record<string, unknown>);
    const viKeys = flattenKeys(vi.financeMonthEndHub.periodReview as unknown as Record<string, unknown>);
    expect(enKeys).toEqual(viKeys);

    const serialized = JSON.stringify({
      en: en.financeMonthEndHub.periodReview,
      vi: vi.financeMonthEndHub.periodReview,
    });
    expect(serialized).not.toMatch(/\bDOS\b|An Nhan|An Nhân|annhan/i);
  });
});
