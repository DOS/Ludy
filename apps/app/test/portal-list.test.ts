// The tax portal reconciliation screen's helpers (issue #465).
import { describe, expect, it } from 'vitest';
import { RECONCILE_OUTCOMES, type PortalReconciliation } from '@ludy/kernel-contract';
import {
  PORTAL_CATEGORY_FILTER_KEYS,
  PORTAL_FILTER_KEYS,
  SECTIONS,
  canImportPortalList,
  categoryFilterInputOf,
  categoryPillCount,
  filterInputOf,
  filterPillCount,
  invoiceLabel,
  isZeroMoney,
  itemsByOutcome,
  outcomeTotal,
  parsePortalSearch,
  pickProblem,
  pollWhilePending,
  type ReconcileItem,
} from '../src/lib/portal-list.ts';

const item = (outcome: ReconcileItem['outcome']): ReconcileItem => ({ outcome, portal: null, ludy: null, differences: [], withoutTaxCode: false, outsidePeriod: false, duplicateRows: 0, duplicateInLudy: false, declaredInLaterPeriod: false });

describe('portal reconciliation screen', () => {
  it('lets owners, admins and members import, never viewers', () => {
    expect(['owner', 'admin', 'member'].every(canImportPortalList)).toBe(true);
    expect(canImportPortalList('viewer')).toBe(false);
    expect(canImportPortalList(undefined)).toBe(false);
  });

  it('shows every outcome in exactly one section, work first and the quiet ones folded', () => {
    expect(SECTIONS.map((s) => s.outcome).sort()).toEqual([...RECONCILE_OUTCOMES].sort());
    expect(SECTIONS[0]?.outcome).toBe('missing');
    expect(SECTIONS.filter((s) => s.folded).map((s) => s.outcome)).toEqual(['matched', 'declared_late', 'void']);
    const grouped = itemsByOutcome([item('missing'), item('matched'), item('missing')]);
    expect(grouped.get('missing')).toHaveLength(2);
    expect(grouped.get('void')).toBeUndefined();
  });

  it('titles a section with its total from the summary, however many items are listed', () => {
    const summary: PortalReconciliation['summary'] = { portalInvoices: 0, matched: 1, unvaluedCount: 9, inInbox: 2, amountMismatch: 3, missing: 4, voidInLudy: 5, void: 6, notOnPortal: 7, declaredLate: 8, duplicateRows: 0 };
    expect(Object.fromEntries(RECONCILE_OUTCOMES.map((o) => [o, outcomeTotal(summary, o)]))).toEqual({
      matched: 1,
      unvalued: 9,
      in_inbox: 2,
      amount_mismatch: 3,
      missing: 4,
      void_in_ludy: 5,
      void: 6,
      not_on_portal: 7,
      declared_late: 8,
    });
  });

  it('validates portal search params including legalEntityId while dropping invalid values (#2157)', () => {
    const entityId = '00000000-0000-4000-8000-0000000000e2';
    expect(parsePortalSearch({ period: '2026-09', direction: 'sale', legalEntityId: entityId })).toEqual({
      period: '2026-09',
      direction: 'sale',
      legalEntityId: entityId,
    });
    expect(parsePortalSearch({ period: '2026-09', legalEntityId: 'not-a-uuid', direction: 'buy' })).toEqual({
      period: '2026-09',
    });
  });

  it('polls only while a list is being read', () => {
    const data = (status: 'pending' | 'done') => ({ lists: [{ status }] }) as unknown as PortalReconciliation;
    expect(pollWhilePending(data('pending'))).toBe(2000);
    expect(pollWhilePending(data('done'))).toBe(false);
    expect(pollWhilePending(undefined)).toBe(false);
  });

  it('checks the picked file before uploading it', () => {
    expect(pickProblem({ name: 'DANH SÁCH HÓA ĐƠN.xlsx', size: 1000 })).toBeNull();
    expect(pickProblem({ name: 'ds.XLSX', size: 1000 })).toBeNull();
    expect(pickProblem({ name: 'ds.xls', size: 1000 })).toBe('not_xlsx');
    expect(pickProblem({ name: 'ds.csv', size: 1000 })).toBe('not_xlsx');
    expect(pickProblem({ name: 'ds.xlsx', size: 11 * 1024 * 1024 })).toBe('too_large');
  });

  it('labels an invoice by template, series and number', () => {
    expect(invoiceLabel({ template: '1', series: 'C26TAA', number: '123' })).toBe('1C26TAA-123');
    expect(invoiceLabel({ template: null, series: 'C26TAA', number: '123' })).toBe('C26TAA-123');
  });

  it('maps channel and checkResultKind filter pills and checks zero money without floats (#8833)', () => {
    expect(PORTAL_FILTER_KEYS).toEqual(['all', 'einvoice', 'pos_cash_register', 'coded', 'uncoded_received', 'pos_coded']);
    expect(filterInputOf('all')).toEqual({});
    expect(filterInputOf('pos_cash_register')).toEqual({ channel: 'pos_cash_register' });
    expect(filterInputOf('uncoded_received')).toEqual({ checkResultKind: 'uncoded_received' });
    const counts = { all: 5, einvoice: 3, posCashRegister: 2, coded: 2, uncodedReceived: 1, posCoded: 2 };
    expect(filterPillCount(counts, 'pos_cash_register')).toBe(2);
    expect(filterPillCount(counts, 'uncoded_received')).toBe(1);
    expect(filterPillCount(undefined, 'all')).toBeNull();
    expect(isZeroMoney('0')).toBe(true);
    expect(isZeroMoney('0.00')).toBe(true);
    expect(isZeroMoney('-0.0')).toBe(true);
    expect(isZeroMoney('1000')).toBe(false);
    expect(isZeroMoney('-500.5')).toBe(false);
  });

  it('maps A/B/C/D document category filter pills and counts (#8834)', () => {
    expect(PORTAL_CATEGORY_FILTER_KEYS).toEqual(['all', 'A', 'B', 'C', 'D']);
    expect(categoryFilterInputOf('all')).toEqual({});
    expect(categoryFilterInputOf('A')).toEqual({ docCategory: 'A' });
    expect(categoryFilterInputOf('B')).toEqual({ docCategory: 'B' });
    expect(categoryFilterInputOf('C')).toEqual({ docCategory: 'C' });
    expect(categoryFilterInputOf('D')).toEqual({ docCategory: 'D' });
    const counts = { A: 5, B: 2, C: 1, D: 3 };
    expect(categoryPillCount(counts, 'all')).toBe(11);
    expect(categoryPillCount(counts, 'A')).toBe(5);
    expect(categoryPillCount(counts, 'B')).toBe(2);
    expect(categoryPillCount(counts, 'C')).toBe(1);
    expect(categoryPillCount(counts, 'D')).toBe(3);
    expect(categoryPillCount(undefined, 'all')).toBeNull();
  });
});
