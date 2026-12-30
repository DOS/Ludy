// SPDX-License-Identifier: AGPL-3.0-only
// The Ads screen's small rules (ADR-0040, plan docs/plan/ads.md): the periods it offers worked out on the wall clock of
// the ad account's own time zone, the comparison with the books as exact decimals, what the settings form changes, and
// the few facts it reads from an account. The server decides every rule; these only choose what to show and what to send.
// Money is a decimal string (AGENTS.md): the sums go through lib/decimal.ts, never through JS numbers.
import { ACCOUNT_CODE_PATTERN, ADS_BACKFILL_MONTHS, OAUTH_AD_PROVIDERS, isAdWriteProviderId, normalizeAccountCode, zonedDate, type AdAccountView } from '@ludy/kernel-contract';
import { fromUnits, isZeroAmount, toUnits } from './decimal.ts';

// The periods of the range control, in the order the control lists them.
export const ADS_RANGES = ['thisMonth', 'lastMonth', 'last3Months', 'last13Months'] as const;
export type AdsRangeKind = (typeof ADS_RANGES)[number];
export const DEFAULT_ADS_RANGE: AdsRangeKind = 'thisMonth';

export const ADS_SETTINGS_TABS = ['account', 'running', 'alerts'] as const;
export type AdsSettingsTab = (typeof ADS_SETTINGS_TABS)[number];

// ?account= is the ad account shown and ?range= the period; each is left out for its default (the first account, this month).
export interface AdsSearch {
  account?: string;
  range?: AdsRangeKind;
  // ?settings=true is the Ads settings (#3640): the connections, thresholds, running ads and the account's own settings, apart from the figures. Left out for the figures.
  settings?: true;
  // ?tab= selects a tab inside Ads settings (#13894): account, running (caps), or alerts (thresholds).
  tab?: AdsSettingsTab;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A param that fails its check is left out, so the screen falls back to its default instead of an error page (#1513).
export function parseAdsSearch(search: Record<string, unknown>): AdsSearch {
  const out: AdsSearch = {};
  if (typeof search.account === 'string' && ID.test(search.account)) out.account = search.account.toLowerCase();
  if (typeof search.range === 'string' && (ADS_RANGES as readonly string[]).includes(search.range)) out.range = search.range as AdsRangeKind;
  if (search.settings === true || search.settings === 'true' || search.settings === 1) out.settings = true;
  if (typeof search.tab === 'string' && (ADS_SETTINGS_TABS as readonly string[]).includes(search.tab)) out.tab = search.tab as AdsSettingsTab;
  return out;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

// Today's date on the wall clock of the account's time zone, which is how the platform bounds its days. A zone the
// browser does not know, or none yet (before the first sync), reads the browser's own clock.
export function todayIn(timeZone: string | null, now: Date): string {
  if (timeZone) {
    try {
      return zonedDate(timeZone, now.getTime());
    } catch {
      // An unknown zone: fall through to the browser's clock.
    }
  }
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// The first day of the month `back` months before the month of `day` (YYYY-MM-DD).
function monthStart(day: string, back: number): string {
  const [year, month] = day.split('-').map(Number) as [number, number];
  const index = year * 12 + (month - 1) - back;
  return `${pad(Math.floor(index / 12), 4)}-${pad((index % 12) + 1)}-01`;
}

// The last day of the month of `day`.
function monthEnd(day: string): string {
  const [year, month] = day.split('-').map(Number) as [number, number];
  return `${pad(year, 4)}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
}

// The days a period covers, in the account's own time zone: this month so far, the whole month before, this month and the
// two before it so far, and the most the app keeps (13 months, this one included). The server takes at most
// ADS_SUMMARY_MAX_DAYS days; 13 calendar months never reach it.
export function adsRange(kind: AdsRangeKind, timeZone: string | null, now: Date): { from: string; to: string } {
  const today = todayIn(timeZone, now);
  switch (kind) {
    case 'thisMonth':
      return { from: monthStart(today, 0), to: today };
    case 'lastMonth': {
      const from = monthStart(today, 1);
      return { from, to: monthEnd(from) };
    }
    case 'last3Months':
      return { from: monthStart(today, 2), to: today };
    case 'last13Months':
      return { from: monthStart(today, ADS_BACKFILL_MONTHS - 1), to: today };
  }
}

// What the screen reads from an account to know what to show. The platform's currency and time zone arrive with the first
// sync; until then there are no figures, and the screen says so instead of showing numbers.
export const hasFigures = (account: Pick<AdAccountView, 'currency' | 'timeZone'>): boolean => account.currency !== null && account.timeZone !== null;
// Connected, never read, nothing failed: the first sync is on its way.
export const awaitsFirstSync = (account: Pick<AdAccountView, 'currency' | 'connectionStatus' | 'lastErrorKind'>): boolean =>
  account.currency === null && account.lastErrorKind === null && account.connectionStatus === 'active';

// A run that ended a moment ago may be followed by the next slice of a first backfill: the worker records an account's
// history slice by slice, each moving `lastRunAt`. So the screen keeps asking for a minute after each run it sees.
export const RECENT_RUN_MS = 60_000;
export const recentlyRan = (account: Pick<AdAccountView, 'lastRunAt'>, nowMs: number): boolean =>
  account.lastRunAt !== null && nowMs - Date.parse(account.lastRunAt) < RECENT_RUN_MS;

// How the screen asks again while a first sync is awaited or has just run (every few seconds, a couple of minutes at the
// most), and for how long after "Refresh now" (the worker answers within seconds, so the figures follow without a reload).
export const FIRST_SYNC_POLL_MS = 5_000;
export const FIRST_SYNC_POLL_LIMIT = 24;
export const REFRESH_POLL_MS = 3_000;
export const REFRESH_WATCH_MS = 45_000;

// The `sandbox_ads` platform makes up its figures, so the screen says so beside the account.
export const isSandboxProvider = (provider: string): boolean => provider === 'sandbox_ads';

// The ad platforms connected through their own OAuth dialog (ADR-0040, #2218; ADR-0043, #2294 W0b): the Ads screen offers
// them, the Social channels screen never does, whichever of them it is. `meta_ads` reads the ad accounts of a Meta user,
// read only (permission `ads_read`); `metawrite_ads` is the second connection of one of those accounts, the one that can
// change campaigns, which the owner makes only while the org's switch of running ads is on.
export const AD_OAUTH_PROVIDERS: readonly string[] = OAUTH_AD_PROVIDERS;
export const isAdOAuthProvider = (provider: string): boolean => AD_OAUTH_PROVIDERS.includes(provider);
// The two kinds apart: connecting an ad account for reading offers `meta_ads` alone, and connecting one to run ads offers
// `metawrite_ads` alone. The Ads empty state and its "connect Meta" buttons use the first, the running-ads card the second.
export const AD_READ_OAUTH_PROVIDERS: readonly string[] = OAUTH_AD_PROVIDERS.filter((p) => !isAdWriteProviderId(p));
export const AD_WRITE_OAUTH_PROVIDERS: readonly string[] = OAUTH_AD_PROVIDERS.filter((p) => isAdWriteProviderId(p));
export const isAdWriteOAuthProvider = (provider: string): boolean => AD_WRITE_OAUTH_PROVIDERS.includes(provider);

// What `/api/config` says about the deployment, as far as the ad platforms are concerned.
type AdsConfig = { channels?: { oauth?: readonly string[] | undefined } | undefined; ads?: { sandbox?: boolean | undefined } | undefined } | null | undefined;

// Which of the OAuth providers the deployment offers: the ones `/api/config` lists among the channels' OAuth providers (the
// server has app credentials for them). A config without the list offers none.
export function adOAuthProviders(config: AdsConfig): string[] {
  const offered = config?.channels?.oauth;
  return Array.isArray(offered) ? AD_OAUTH_PROVIDERS.filter((p) => offered.includes(p)) : [];
}
// The offered providers that connect an ad account for reading, and those that connect one to run ads.
export const adReadOAuthProviders = (config: AdsConfig): string[] => adOAuthProviders(config).filter((p) => AD_READ_OAUTH_PROVIDERS.includes(p));
export const adWriteOAuthProviders = (config: AdsConfig): string[] => adOAuthProviders(config).filter((p) => AD_WRITE_OAUTH_PROVIDERS.includes(p));

// What the deployment lets an owner connect to run ads: Meta's, Google Ads', TikTok Ads', and X Ads' dialogs where the
// server has the apps for them, and the offline sandbox where the test ad platform is on.
export interface AdWriteOffer {
  meta: boolean;
  google?: boolean;
  tiktok?: boolean;
  x?: boolean;
  sandbox: boolean;
}
export const NO_WRITE_OFFER: AdWriteOffer = { meta: false, google: false, tiktok: false, x: false, sandbox: false };
export const adWriteOffer = (config: AdsConfig): AdWriteOffer => {
  const providers = adWriteOAuthProviders(config);
  return {
    meta: providers.includes('metawrite_ads'),
    google: providers.includes('googlewrite_ads'),
    tiktok: providers.includes('tiktokwrite_ads'),
    x: providers.includes('xwrite_ads'),
    sandbox: Boolean(config?.ads?.sandbox),
  };
};

// How an account's connection to run ads is made, if the deployment offers a way for its platform: through Meta's
// dialog (`meta`), Google Ads' dialog (`google`), TikTok Ads' dialog (`tiktok`), X Ads' dialog (`x`), or offline (`sandbox`).
export type WriteConnectWay = 'meta' | 'google' | 'tiktok' | 'x' | 'sandbox';
export function writeConnectWay(provider: string, offer: AdWriteOffer): WriteConnectWay | null {
  if (provider === 'meta_ads') return offer.meta ? 'meta' : null;
  if (provider === 'google_ads') return offer.google ? 'google' : null;
  if (provider === 'tiktok_ads') return offer.tiktok ? 'tiktok' : null;
  if (provider === 'x_ads') return offer.x ? 'x' : null;
  if (provider === 'sandbox_ads') return offer.sandbox ? 'sandbox' : null;
  return null;
}

// The platform's name where the screen says which platform an account or a connection belongs to; the sandbox keeps its
// own badge, so it has no name here, and an unknown platform is shown by its id.
const AD_PROVIDER_NAMES: Record<string, string> = {
  meta_ads: 'Meta',
  google_ads: 'Google Ads',
  linkedin_ads: 'LinkedIn Ads',
  tiktok_ads: 'TikTok Ads',
  x_ads: 'X Ads',
  metawrite_ads: 'Meta',
  googlewrite_ads: 'Google Ads',
  tiktokwrite_ads: 'TikTok Ads',
  xwrite_ads: 'X Ads',
};
export const adProviderName = (provider: string): string => AD_PROVIDER_NAMES[provider] ?? provider;

// The result kinds the screen has its own words for; any other key is shown as the platform gives it.
export const NAMED_RESULT_KINDS = ['purchase', 'lead', 'conversion', 'complete_payment', 'leads', 'conversions', 'clicks', 'engagements', 'conversion_purchases'] as const;
export type NamedResultKind = (typeof NAMED_RESULT_KINDS)[number];
export const isNamedResultKind = (kind: string): kind is NamedResultKind => (NAMED_RESULT_KINDS as readonly string[]).includes(kind);

// The result kinds a select offers: none, those the platform's adapter lists, and the one already chosen even when the
// adapter no longer lists it, so the select is never blank for a choice that was made.
export function resultKindChoices(resultKinds: readonly string[], current: string | null): string[] {
  return current !== null && !resultKinds.includes(current) ? [...resultKinds, current] : [...resultKinds];
}

// The expense account code as stored (trimmed, the tag in upper case), and whether it is a code the books accept. Empty
// is fine: it clears the setting.
export type ExpenseCodeProblem = 'format';
export function expenseCodeProblem(input: string): ExpenseCodeProblem | null {
  const code = normalizeAccountCode(input);
  return code === '' || ACCOUNT_CODE_PATTERN.test(code) ? null : 'format';
}

// What the settings form holds, each as typed: '' is "none" for the result kind and "clear" for the account code.
export interface AdsSettingsForm {
  resultKind: string;
  expenseAccountCode: string;
  legalEntityId: string;
}

export interface AdsConfigureChanges {
  resultKind?: string | null;
  expenseAccountCode?: string | null;
  legalEntityId?: string;
}

// Only what differs from the account, so a save that changes one setting leaves the others alone (and the audit row names
// only that); null when nothing differs. The legal entity is sent only where the org has several to choose between.
export function configureChanges(
  account: Pick<AdAccountView, 'resultKind' | 'expenseAccountCode' | 'legalEntityId'>,
  form: AdsSettingsForm,
  entityChoice: boolean,
): AdsConfigureChanges | null {
  const changes: AdsConfigureChanges = {};
  const resultKind = form.resultKind.trim() === '' ? null : form.resultKind.trim();
  if (resultKind !== account.resultKind) changes.resultKind = resultKind;
  const code = normalizeAccountCode(form.expenseAccountCode) === '' ? null : normalizeAccountCode(form.expenseAccountCode);
  if (code !== account.expenseAccountCode) changes.expenseAccountCode = code;
  if (entityChoice && form.legalEntityId !== '' && form.legalEntityId !== account.legalEntityId) changes.legalEntityId = form.legalEntityId;
  return Object.keys(changes).length === 0 ? null : changes;
}

// An idempotency key held across retries of one request: the same input keeps its key (a retry after a lost answer
// returns the first result), another input gets a fresh one, and a success clears it. Read and written from event
// handlers only, never while rendering.
export interface KeyHolder {
  signature: string;
  key: string;
}
export function keyFor(held: KeyHolder | null, signature: string, fresh: () => string = () => crypto.randomUUID()): KeyHolder {
  return held && held.signature === signature ? held : { signature, key: fresh() };
}

// The months of the range that have spend, the most the app keeps; each is a row of the books strip. A month with no
// spend has nothing to compare, and the platform's own zero would only invite a difference with the books.
export function booksMonths<T extends { month: string; spend: string }>(months: readonly T[]): T[] {
  return months.filter((m) => !isZeroAmount(m.spend)).slice(-ADS_BACKFILL_MONTHS);
}

// The accounts the year closing moves every expense and revenue account to (finance.year_closing, #889): 911 in Vietnam, 8900 on a Global chart. It posts on the
// year's last day and credits an expense account with the whole year's balance against one of them, so December's own ledger would
// show December less the year, and the line is left out of what the books hold for the month.
export const CLOSING_COUNTER_ACCOUNTS: readonly string[] = ['911', '8900'];

interface LedgerLine {
  debit: string;
  credit: string;
  counterAccounts: readonly string[];
}

// What the books hold for the advertising expense account in a month: the debits less the credits of its lines, as the
// ledger reports them (4 decimals), without the year closing's line (its counter account is 911). Any other line counts,
// a reversal's credit included. Exact: decimal strings in, a decimal string out.
export function booksExpense(ledger: { lines: readonly LedgerLine[] }): string {
  let net = 0n;
  for (const line of ledger.lines) {
    if (line.counterAccounts.some((code) => CLOSING_COUNTER_ACCOUNTS.includes(code))) continue;
    net += toUnits(line.debit) - toUnits(line.credit);
  }
  return fromUnits(net);
}

// The names an ad platform's own invoices and receipts carry as seller (plan docs/plan/ads.md section 6, slice D). A constant
// of the app, not a setting: an invoice names the platform's billing company, which does not change with the account. A seller
// matches when it holds one of the names as whole words, with Vietnamese marks and case set aside, so "Google Asia Pacific
// Pte. Ltd." is Google and "Googlers Cafe" is not. The pilot accountant may add names (#61). The sandbox platform bills
// under its own name, so the offline stack can be tried end to end. Slice D2 (card and bank lines) matches its payees on
// the same names.
export const AD_PLATFORM_SELLER_NAMES: Readonly<Record<string, readonly string[]>> = {
  meta_ads: ['Meta Platforms', 'Facebook'],
  metawrite_ads: ['Meta Platforms', 'Facebook'],
  google_ads: ['Google'],
  googlewrite_ads: ['Google'],
  linkedin_ads: ['LinkedIn'],
  x_ads: ['X Corp', 'Twitter'],
  xwrite_ads: ['X Corp', 'Twitter'],
  tiktok_ads: ['TikTok'],
  tiktokwrite_ads: ['TikTok'],
  sandbox_ads: ['Sandbox Ads'],
};

// Lower case, Vietnamese marks and đ removed, every run of other characters one space, so a name matches whole words.
export function foldSellerName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Whether `seller` is one of the platform's names (a seller that only contains a name counts: "Meta Platforms Ireland
// Limited"). A provider the app has no names for matches nothing.
export function sellerIsPlatform(provider: string, seller: string): boolean {
  const names = AD_PLATFORM_SELLER_NAMES[provider] ?? [];
  const folded = ` ${foldSellerName(seller)} `;
  return names.some((name) => folded.includes(` ${foldSellerName(name)} `));
}

// The most documents finance.documents.list returns for a range (modules/finance/src/queries.ts, newest first). A full
// answer may have left older documents out, so no month is called empty from it.
export const DOCUMENTS_LIST_LIMIT = 1000;

// The days a list of documents has to cover for the months of the books strip: the first day of the first month to the
// last day of the last month, as `YYYY-MM-DD`. Null for no months.
export function documentsRange(months: readonly { month: string }[]): { from: string; to: string } | null {
  const first = months[0];
  const last = months[months.length - 1];
  if (!first || !last) return null;
  const [y, m] = last.month.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${first.month}-01`, to: `${last.month}-${pad(lastDay)}` };
}

interface RecordedDocument {
  direction: string;
  partyName: string;
  issueDate: string;
  voided: unknown;
}

// How many recorded documents of each month name the platform as seller: purchase documents (an invoice or a receipt the
// business received) that are not voided, by the month of their issue date. A month with none is absent from the map, and
// a month with a document and no spend is never asked for. Counts only: no amount is compared.
export function documentCounts(documents: readonly RecordedDocument[], provider: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const d of documents) {
    if (d.direction !== 'purchase' || d.voided !== null || !sellerIsPlatform(provider, d.partyName)) continue;
    const month = d.issueDate.slice(0, 7);
    counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  return counts;
}

interface PlatformBankLine {
  id: string;
  bankAccount: string;
  date: string;
  description: string;
  amount: string;
}

// One month's bank and card lines that name the platform (slice D2) and what they paid in all: money out is a negative
// amount on a statement, so the total is the money out less any money back (a refund), positive when more went out.
export interface BankMonth<L extends PlatformBankLine> {
  month: string;
  lines: L[];
  paid: string;
}

// The lines of the platform grouped by the month of their date, newest month first and, in a month, the order given.
// A line counts when its description holds one of the platform's names as whole words (the rule of the seller names of
// the documents), so a line the server's coarser read returned for another reason is left out. Exact decimals, no JS numbers.
export function bankLinesByMonth<L extends PlatformBankLine>(lines: readonly L[], provider: string): BankMonth<L>[] {
  const byMonth = new Map<string, { lines: L[]; units: bigint }>();
  for (const line of lines) {
    if (!sellerIsPlatform(provider, line.description)) continue;
    const month = line.date.slice(0, 7);
    const entry = byMonth.get(month) ?? { lines: [], units: 0n };
    entry.lines.push(line);
    entry.units -= toUnits(line.amount);
    byMonth.set(month, entry);
  }
  return [...byMonth.entries()].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).map(([month, e]) => ({ month, lines: e.lines, paid: fromUnits(e.units) }));
}

// The bank screen at the account and month of a line (its route reads ?account= and ?month=).
export const bankLineSearch = (line: { bankAccount: string; date: string }): { account: string; month: string } => ({ account: line.bankAccount, month: line.date.slice(0, 7) });

// The platform's spend less the books' expense: positive when the platform reports more than the books hold. Shown as it
// is, never explained away.
export function booksDifference(platformSpend: string, books: string): string {
  return fromUnits(toUnits(platformSpend) - toUnits(books));
}

// The kernel code an error carries (oRPC errors have a `code`), or null.
export const errorCode = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
};

// The two ways the server declines a refresh that are not faults, so the screen says them calmly (a status line, not an
// alert): another refresh within a minute, and a hold the platform put on the account (a rate limit, until `nextRunAt`).
export const CALM_REFUSALS = ['ADS_SYNC_TOO_SOON', 'ADS_SYNC_ON_HOLD'] as const;
export function isCalmRefusal(error: unknown): boolean {
  const code = errorCode(error);
  return code !== null && (CALM_REFUSALS as readonly string[]).includes(code);
}

// Whether the platform holds the account back: the next try is later than now, and the server refuses a refresh and skips
// the account until then (ADS_SYNC_ON_HOLD).
export const syncHeld = (account: Pick<AdAccountView, 'nextRunAt'>, nowMs: number): boolean =>
  account.nextRunAt !== null && Date.parse(account.nextRunAt) > nowMs;

// How long before a connection's recorded end the Ads screen says so (as the Social channels do). A Meta ad connection is a
// long-lived token of about 60 days with no refresh, so without it the account is paused when the day comes and the figures stop.
export const CONNECTION_WARN_MS = 14 * 86_400_000;

// Whether an active connection ends within the warning time (or already has, before the sweep marked it): it records an end
// date and the platform is not Google, whose Testing-mode token has its own words. A paused or closed account says its own
// state instead.
export function connectionEndsSoon(account: Pick<AdAccountView, 'connectionStatus' | 'connectionExpiresAt' | 'provider'>, nowMs: number): boolean {
  if (account.connectionStatus !== 'active' || account.provider === 'google_ads' || account.provider === 'x_ads' || account.provider === 'xwrite_ads' || account.connectionExpiresAt === null) return false;
  const ends = Date.parse(account.connectionExpiresAt);
  return Number.isFinite(ends) && ends - nowMs <= CONNECTION_WARN_MS;
}

// Formats a signed decimal money change (`spendDelta`, `cprDelta`) with `+` for an increase, `-` for a decrease, and no sign for zero.
export function signedMoney(amount: string, formatMoney: (value: string) => string): string {
  if (amount.startsWith('-')) return `-${formatMoney(amount.slice(1))}`;
  if (isZeroAmount(amount)) return formatMoney('0');
  return `+${formatMoney(amount)}`;
}

