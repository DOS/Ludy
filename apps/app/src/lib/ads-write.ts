// SPDX-License-Identifier: AGPL-3.0-only
// What the Ads screen says about the second connection of an ad account, the one that can run ads (ADR-0043, issue #2294, W0b).
// The server decides what an account can do (`canRunAds`, `writeConnectionStatus`); these only pick the words. Closing that
// connection drops its token from Ludy at once, but the platform still holds the permission until the owner removes it in the
// platform's own settings, so every place that closes one says so (the owner's switch-off of running ads, the withdrawal of
// one account, and the disconnect of an account), in the reader's language.
import { ADS_SPEND_SCOPES, type AdAccountView } from '@ludy/kernel-contract';
import type { Translate } from '../i18n/runtime.ts';
import { isSandboxProvider } from './ads.ts';

type WriteFacts = Pick<AdAccountView, 'provider' | 'writeConnectionStatus'>;

// A write connection that is not closed yet: one that can run ads, or one that expired or failed and still holds its sealed token.
export const hasOpenWriteConnection = (account: Pick<AdAccountView, 'writeConnectionStatus'>): boolean =>
  account.writeConnectionStatus !== null && account.writeConnectionStatus !== 'revoked';

// An open write connection of a real platform: closing it leaves the permission with the platform until it is removed there. The
// sandbox is offline, so it holds nothing anywhere.
export const keepsPlatformGrant = (account: WriteFacts): boolean => hasOpenWriteConnection(account) && !isSandboxProvider(account.provider);

// A reading connection whose token can also change campaigns (it was accepted while running ads was on): switching running ads off closes it
// and drops its token, and the owner connects it again for reading. The server decides which; this only tells the owner it may happen. A
// closed connection keeps its scopes but holds no token, so it does not count.
export const holdsSpendScope = (account: Pick<AdAccountView, 'extraScopes' | 'connectionStatus'>): boolean =>
  account.connectionStatus !== 'revoked' && account.extraScopes.some((scope) => (ADS_SPEND_SCOPES as readonly string[]).includes(scope));

// The connection to run ads existed and is not live now (expired, failed or closed): the owner can connect it again.
export const writeConnectionStopped = (account: Pick<AdAccountView, 'writeConnectionStatus' | 'canRunAds'>): boolean => account.writeConnectionStatus !== null && !account.canRunAds;

const join = (...parts: Array<string | false>): string => parts.filter((part): part is string => part !== false).join(' ');

const isMetaProvider = (provider: string): boolean => provider === 'meta_ads' || provider === 'metawrite_ads';

function platformNoteKey(provider: string): 'ads.write.platformNote' | 'ads.write.platformNoteGoogle' | 'ads.write.platformNoteTikTok' | 'ads.write.platformNoteX' | null {
  if (isMetaProvider(provider)) return 'ads.write.platformNote';
  if (provider === 'google_ads' || provider === 'googlewrite_ads') return 'ads.write.platformNoteGoogle';
  if (provider === 'tiktok_ads' || provider === 'tiktokwrite_ads') return 'ads.write.platformNoteTikTok';
  if (provider === 'x_ads' || provider === 'xwrite_ads') return 'ads.write.platformNoteX';
  return null;
}

function platformNotes(t: Translate, accounts: readonly WriteFacts[]): string[] {
  const seen = new Set<string>();
  const notes: string[] = [];
  for (const account of accounts) {
    const key = platformNoteKey(account.provider);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    notes.push(t(key));
  }
  return notes;
}

// The question before the owner turns running ads off: what stops, that every connection that can run ads is closed with it, and,
// where a real platform is involved, that the permission stays with the platform until the app is removed there.
export function disableConfirmText(t: Translate, accounts: readonly (WriteFacts & Pick<AdAccountView, 'extraScopes' | 'connectionStatus'>)[]): string {
  // Meta shares a single app between reading and writing, so Meta read connections holding campaign-write scopes also close;
  // Google, TikTok and X use separate write connections and keep their read connections open.
  const sharesApp = (account: WriteFacts & Pick<AdAccountView, 'extraScopes' | 'connectionStatus'>): boolean =>
    isMetaProvider(account.provider) && (account.writeConnectionStatus !== null || holdsSpendScope(account));
  const mayHoldGrant = (account: WriteFacts & Pick<AdAccountView, 'extraScopes' | 'connectionStatus'>): boolean =>
    !isSandboxProvider(account.provider) && (account.writeConnectionStatus !== null || holdsSpendScope(account));
  const grantHolders = accounts.filter(mayHoldGrant);
  return join(
    t('ads.write.disableBody'),
    accounts.some(hasOpenWriteConnection) && t('ads.write.disableClosesConnections'),
    accounts.some(sharesApp) && t('ads.write.disableClosesReads'),
    ...platformNotes(t, grantHolders),
  );
}

// After the switch-off: it says so, and, when connections were closed on an org with real platform accounts, the platform notes.
export function disabledToastText(t: Translate, accounts: readonly Pick<AdAccountView, 'provider'>[], connectionsClosed: number, readConnectionsClosed: number): string {
  const realAccounts = connectionsClosed + readConnectionsClosed > 0 ? accounts.filter((a) => !isSandboxProvider(a.provider)) : [];
  return join(
    t('ads.write.disabledToast'),
    readConnectionsClosed > 0 && t('ads.write.readsClosedToast', { count: String(readConnectionsClosed) }),
    ...platformNotes(t, realAccounts.map((a) => ({ provider: a.provider, writeConnectionStatus: null }))),
  );
}

// After withdrawing one account: the note when its connection was closed and it belongs to a real platform.
export function accountOffToastText(t: Translate, account: Pick<AdAccountView, 'provider'>, connectionsClosed: number): string {
  return join(
    t('ads.write.accountOffToast'),
    ...(connectionsClosed > 0 && !isSandboxProvider(account.provider) ? platformNotes(t, [{ provider: account.provider, writeConnectionStatus: null }]) : []),
  );
}

// The question before an account is disconnected: the read connection stops, and so does the connection to run ads where there is one.
export function disconnectConfirmText(t: Translate, account: WriteFacts & Pick<AdAccountView, 'name'>): string {
  return join(
    t('ads.settings.disconnectBody', { name: account.name }),
    hasOpenWriteConnection(account) && t('ads.settings.disconnectClosesWrite'),
    ...(keepsPlatformGrant(account) ? platformNotes(t, [account]) : []),
  );
}
