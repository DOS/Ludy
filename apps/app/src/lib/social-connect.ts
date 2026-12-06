// SPDX-License-Identifier: AGPL-3.0-only
// Pure platform ordering and connect-step routing helpers for /social/channels (#6957).
import type { OAUTH_CHANNEL_PROVIDERS } from '@ludy/kernel-contract';

export type OAuthProvider = (typeof OAUTH_CHANNEL_PROVIDERS)[number];
export type ManualPlatformId = 'whatsapp' | 'telegram' | 'bluesky' | 'mastodon' | 'wordpress' | 'discord' | 'sandbox';
export type ConnectPlatformId = OAuthProvider | ManualPlatformId;

// Vietnam SME platforms come first on the Channels screen and Connect modal (#6957).
export const VIETNAM_PRIORITY: readonly string[] = ['facebook_page', 'zalo_oa', 'instagram', 'threads'];
export const INBOX_OPT_IN_PROVIDERS: ReadonlySet<string> = new Set(['facebook_page', 'instagram', 'threads']);

export function orderVietnamFirst<T extends string>(platforms: readonly T[]): T[] {
  const rank = (p: string) => {
    const idx = VIETNAM_PRIORITY.indexOf(p);
    return idx === -1 ? VIETNAM_PRIORITY.length : idx;
  };
  return [...platforms].sort((a, b) => rank(a) - rank(b));
}

export function needsFocusedStep(platform: ConnectPlatformId, oauth: readonly OAuthProvider[]): boolean {
  if (INBOX_OPT_IN_PROVIDERS.has(platform)) return true;
  return !oauth.includes(platform as OAuthProvider);
}
