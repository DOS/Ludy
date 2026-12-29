// SPDX-License-Identifier: AGPL-3.0-only
// The Simple Owner View of the finance overview (#13865): which view a person last chose, kept per org and user in this browser, and the money that came in and
// went out over the period, read from the direct cash flow statement the ledger already answers. Amounts stay decimal strings, added in exact ledger units.
import { useCallback, useState, useSyncExternalStore } from 'react';
import type { FinanceOverview } from '@ludy/kernel-contract';
import { fromUnits, toUnits } from './decimal.ts';

export const OVERVIEW_VIEWS = ['simple', 'detailed'] as const;
export type OverviewView = (typeof OVERVIEW_VIEWS)[number];

const DEFAULT_VIEW: OverviewView = 'detailed';
const KEY_PREFIX = 'ludy:finance:overview-view:';

// The choice per scope for the life of the page, for when browser storage is missing or refuses (a private window).
const memory = new Map<string, OverviewView>();
const listeners = new Set<() => void>();

export function overviewViewKey(orgId: string, userId: string): string {
  return `${KEY_PREFIX}${orgId}:${userId}`;
}

export function readOverviewView(key: string | null): OverviewView {
  if (key === null) return DEFAULT_VIEW;
  const kept = memory.get(key);
  if (kept) return kept;
  try {
    const stored = window.localStorage.getItem(key);
    return stored === 'simple' || stored === 'detailed' ? stored : DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

export function keepOverviewView(key: string | null, view: OverviewView): void {
  if (key === null) return;
  try {
    window.localStorage.setItem(key, view);
    memory.delete(key);
  } catch {
    memory.set(key, view);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab changed the choice.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && !event.key.startsWith(KEY_PREFIX)) return;
    listener();
  };
  if (typeof window !== 'undefined') window.addEventListener?.('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener?.('storage', onStorage);
  };
}

// The view for one person in one org. Until both ids are known the detailed view shows and nothing is stored.
export function useOverviewView(orgId: string | undefined, userId: string | undefined): readonly [OverviewView, (next: OverviewView) => void] {
  const key = orgId && userId ? overviewViewKey(orgId, userId) : null;
  const view = useSyncExternalStore(
    subscribe,
    () => readOverviewView(key),
    () => DEFAULT_VIEW,
  );
  const setView = useCallback((next: OverviewView) => keepOverviewView(key, next), [key]);
  return [view, setView] as const;
}

// The view the overview shows. A link to one of the accountant's tabs opens the detailed view whatever was kept, and it stays while the person moves between the
// tabs (the Overview tab too) until they use the view toggle.
export function useOverviewScreenView<T extends string>(
  scope: { orgId: string | undefined; userId: string | undefined },
  tab: T,
  firstTab: T,
  setTab: (next: T) => void,
): readonly [OverviewView, (next: OverviewView) => void] {
  const [kept, keep] = useOverviewView(scope.orgId, scope.userId);
  const [pinned, setPinned] = useState(false);
  const onOtherTab = tab !== firstTab;
  if (onOtherTab && !pinned) setPinned(true);
  const choose = (next: OverviewView) => {
    keep(next);
    if (next !== 'simple') return;
    setPinned(false);
    if (onOtherTab) setTab(firstTab);
  };
  return [pinned || onOtherTab ? 'detailed' : kept, choose] as const;
}

// The ledger period (a month, a quarter or a fiscal year) of an overview range, or null for the last 30 days, which no statement covers. A fiscal year is named
// by the calendar year it ends in.
export function ownerFlowPeriod(data: Pick<FinanceOverview, 'range' | 'from'>): string | null {
  const year = Number(data.from.slice(0, 4));
  const month = Number(data.from.slice(5, 7));
  switch (data.range) {
    case 'this_month':
    case 'last_month':
      return data.from.slice(0, 7);
    case 'this_quarter':
      return `${year}-Q${Math.ceil(month / 3)}`;
    case 'this_year':
      return String(month === 1 ? year : year + 1);
    default:
      return null;
  }
}

// The lines of the direct cash flow statement (B03-DNN, or the international one) that are receipts and payments. The statement signs payments negative and
// leaves transfers between cash and bank out.
const MONEY_IN_CODES: ReadonlySet<string> = new Set([
  '01', '06', '22', '24', '25', '31', '33',
  'op_receipts_customers', 'op_interest_dividends_received', 'op_other_receipts',
  'inv_proceeds_ppe_intangibles', 'inv_proceeds_investments', 'inv_interest_dividends_received',
  'fin_proceeds_equity', 'fin_proceeds_borrowings',
]);
const MONEY_OUT_CODES: ReadonlySet<string> = new Set([
  '02', '03', '04', '05', '07', '21', '23', '32', '34', '35',
  'op_payments_suppliers', 'op_payments_employees', 'op_interest_paid', 'op_income_tax_paid', 'op_other_payments',
  'inv_purchase_ppe_intangibles', 'inv_purchase_investments',
  'fin_repayment_equity', 'fin_repayment_borrowings', 'fin_dividends_paid',
]);
// The net cash flow of the period: one line of B03-DNN, three section totals of the international statement.
const NET_CODES: ReadonlySet<string> = new Set(['50', 'operating_total', 'investing_total', 'financing_total']);

// The part of the period's statements (ledger.statements) read here.
export interface CashFlowStatements {
  b03?: { from: string; to: string; lines: ReadonlyArray<{ code: string; amount: string }> } | undefined;
}

export interface OwnerFlows {
  moneyIn: string;
  moneyOut: string;
  from: string;
  to: string;
}

// Money in and out of the period, or null when the books have no cash flow statement for it (Circular 99 books), the statement covers other dates, or its receipts
// less its payments are not its own net cash flow: the screen then says the figure is not available rather than show a wrong one.
export function ownerFlows(data: Pick<FinanceOverview, 'from'>, statements: CashFlowStatements): OwnerFlows | null {
  const b03 = statements.b03;
  if (!b03 || b03.from !== data.from) return null;
  let moneyIn = 0n;
  let moneyOut = 0n;
  let net: bigint | null = null;
  for (const line of b03.lines) {
    const units = toUnits(line.amount);
    if (MONEY_IN_CODES.has(line.code)) moneyIn += units;
    else if (MONEY_OUT_CODES.has(line.code)) moneyOut -= units;
    else if (NET_CODES.has(line.code)) net = (net ?? 0n) + units;
  }
  // The statement nets a refund into the line it corrects, so a total below 0 is not money that came in or went out.
  if (net === null || moneyIn - moneyOut !== net || moneyIn < 0n || moneyOut < 0n) return null;
  return { moneyIn: fromUnits(moneyIn), moneyOut: fromUnits(moneyOut), from: b03.from, to: b03.to };
}
