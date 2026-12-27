// SPDX-License-Identifier: AGPL-3.0-only
// The bank feed card in Settings (ADR-0039, #2099): what the screen works out from the API's answers. The server
// decides every rule; these only choose what to show.
import { BANK_FEED_FIRST_PULL_DAYS, vietnamToday, type BankFeedAccountView } from '@ludy/kernel-contract';
import { detectChartStyle, type ChartAccount } from './accounts.ts';

// A bank feed adapter this deployment offers (`/api/config` bankFeeds): none, and the card is not drawn at all, so
// `docker compose up` shows nothing about banks.
type BankFeedConfig = {
  sandbox: boolean;
  tingee?: boolean | undefined;
  sepay?: boolean | undefined;
  wise?: boolean | undefined;
  stripe?: boolean | undefined;
  plaid?: boolean | undefined;
  gocardless?: boolean | undefined;
};
export const bankFeedOffered = (config: { bankFeeds?: BankFeedConfig | undefined }): boolean =>
  Boolean(
    config.bankFeeds?.sandbox ||
      config.bankFeeds?.tingee ||
      config.bankFeeds?.sepay ||
      config.bankFeeds?.wise ||
      config.bankFeeds?.stripe ||
      config.bankFeeds?.plaid ||
      config.bankFeeds?.gocardless,
  );

// Whether Settings draws the card: the finance module is on and the deployment offers a feed.
export const showsBankFeeds = (config: { modules: readonly string[]; bankFeeds?: BankFeedConfig | undefined }): boolean => config.modules.includes('finance') && bankFeedOffered(config);

export interface BankAccountChoicesOptions {
  // Explicit chart mode: true for international standards (1010/1010.*), false for Vietnam (112x),
  // or undefined to infer from the loaded chart rows.
  international?: boolean | undefined;
  // Keep inactive bank accounts too (for historical filters such as Bank Matched).
  includeInactive?: boolean | undefined;
}

export function isInternationalBankAccount(account: Pick<ChartAccount, 'code' | 'rootCode'>): boolean {
  return (
    account.code === '1010' ||
    account.code.startsWith('1010.') ||
    account.rootCode === '1010' ||
    account.rootCode.startsWith('1010.')
  );
}

export function isVietnamBankAccount(account: Pick<ChartAccount, 'code' | 'rootCode'>): boolean {
  return account.rootCode.startsWith('112') && account.code !== '112';
}

// The org's bank accounts: under Vietnam regimes TT133/TT99 accounts under 112 (excluding the 112 group header);
// under Global international regimes (US GAAP, UK GAAP, IFRS for SMEs), account 1010 and any 1010.* sub-accounts.
// By default keeps active accounts plus the one already selected (`current`) so pickers never go blank; pass
// `includeInactive: true` for historical read-only filters.
export function bankAccountChoices(
  accounts: readonly ChartAccount[],
  current?: string | null,
  options?: BankAccountChoicesOptions,
): ChartAccount[] {
  const useInternational =
    options?.international !== undefined
      ? options.international
      : detectChartStyle(accounts) === 'global';
  const includeInactive = options?.includeInactive === true;
  const matchesAccount = useInternational ? isInternationalBankAccount : isVietnamBankAccount;
  return accounts.filter((a) => matchesAccount(a) && (includeInactive || a.active || a.code === current));
}

export interface FeedAccountRow {
  externalAccountId: string;
  displayName: string;
  // The mapping this account has, if any.
  mapped: BankFeedAccountView | null;
  // A mapped account the provider's last listing no longer holds: it keeps its mapping and lines, and is not pulled.
  gone: boolean;
}

// The accounts of one connection: those the worker listed (with their mapping when there is one), then the mapped ones
// the provider no longer lists. `listed` is null while the listing is unknown, and then nothing is called gone.
export function feedAccountRows(
  listed: ReadonlyArray<{ externalAccountId: string; displayName: string }> | null,
  mapped: readonly BankFeedAccountView[],
): FeedAccountRow[] {
  const byExternal = new Map(mapped.map((m) => [m.externalAccountId, m] as const));
  const rows: FeedAccountRow[] = (listed ?? []).map((a) => ({ externalAccountId: a.externalAccountId, displayName: a.displayName, mapped: byExternal.get(a.externalAccountId) ?? null, gone: false }));
  if (listed === null) return rows.concat(mapped.map((m) => ({ externalAccountId: m.externalAccountId, displayName: m.externalAccountId, mapped: m, gone: false })));
  const seen = new Set(rows.map((r) => r.externalAccountId));
  for (const m of mapped) if (!seen.has(m.externalAccountId)) rows.push({ externalAccountId: m.externalAccountId, displayName: m.externalAccountId, mapped: m, gone: true });
  return rows;
}

// The mappings of one connection, from the list of every mapping the caller reads.
export const mappedOf = (mapped: readonly BankFeedAccountView[], connectionId: string): BankFeedAccountView[] => mapped.filter((m) => m.connectionId === connectionId);

// The earliest day a cut-over may be set to (#4218), as the date input's `min`: what the server says for a mapped account, else the
// day the provider's first pull reaches. The server refuses an earlier one either way.
export function feedFromMin(provider: string, mapped: BankFeedAccountView | null, now: Date = new Date()): string | undefined {
  if (mapped) return mapped.feedFromEarliest ?? undefined;
  const days = BANK_FEED_FIRST_PULL_DAYS[provider] ?? 0;
  return new Date(Date.parse(`${vietnamToday(now)}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

// The name of a hosted feed's provider as the screen says it, for the webhook block and the disconnect note.
export const feedProviderName = (provider: string): string => {
  switch (provider) {
    case 'bank_tingee':
      return 'Tingee';
    case 'bank_sepay':
      return 'SePay';
    case 'bank_wise':
      return 'Wise Business';
    case 'bank_stripe':
      return 'Stripe';
    case 'bank_plaid':
      return 'Plaid';
    case 'bank_gocardless':
      return 'GoCardless';
    case 'bank_sandbox':
      return 'Sandbox';
    default:
      return 'Nguồn giao dịch ngân hàng';
  }
};

// Whether a provider's webhook is set up on this screen (#4204, #5492): the hosted feeds that sign notices with the customer's own secret.
export const hasFeedHook = (provider: string): boolean => provider === 'bank_tingee' || provider === 'bank_sepay';

// The address a business pastes in its provider's portal as the webhook (#4204): the API's origin plus the provider's hook path and the key
// (22 base64url characters, so nothing in it needs escaping). A trailing slash on the origin is dropped.
export const hookAddress = (origin: string, provider: string, key: string): string => `${origin.replace(/\/+$/, '')}/api/bank-feed/${provider}/webhook/${key}`;

// The most recent sync among a connection's mapped accounts (ISO strings compare in time order), or null when none has pulled yet.
export const latestSync = (mapped: readonly BankFeedAccountView[]): string | null =>
  mapped.reduce<string | null>((latest, m) => (m.lastSyncedAt && (latest === null || m.lastSyncedAt > latest) ? m.lastSyncedAt : latest), null);

// What the webhook block shows of a rotation (#4204): the one-time address while it is on screen, whether the answer said it replaced a
// key that already existed (`created: false`, e.g. another admin made one meanwhile), and whether the replace confirmation is open.
export interface HookView {
  address: string | null;
  replaced: boolean;
  confirming: boolean;
}
export type HookAction = { type: 'ask' } | { type: 'cancel' } | { type: 'start' } | { type: 'hide' } | { type: 'made'; address: string; created: boolean };
export const hookViewStart: HookView = { address: null, replaced: false, confirming: false };
export function hookReduce(view: HookView, action: HookAction): HookView {
  switch (action.type) {
    case 'ask':
      return { ...view, confirming: true };
    case 'cancel':
      return { ...view, confirming: false };
    // A new rotation drops whatever address was on screen: the old key is dead the moment the new one is made.
    case 'start':
      return { address: null, replaced: false, confirming: view.confirming };
    case 'hide':
      return hookViewStart;
    case 'made':
      return { address: action.address, replaced: !action.created, confirming: false };
  }
}
