// Social work that needs a person, in the kernel inbox (#771): channels whose sign-in expired or broke, and posts a
// channel of which failed, needs a person to settle an unclear outcome, or waits paused on such a channel. Each opens
// where it is fixed. Owners and admins fix them (reconnect, retry, resolve), so members and viewers get an empty list.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { AD_PROVIDERS } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { likePattern, OTHER_MODULE_PROVIDER_PREFIXES } from './other-module-providers.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EXCERPT = 200;
// The most posts the inbox lists; the Social home's "needs attention" list holds the rest.
export const ATTENTION_INBOX_MAX = 50;
const ATTENTION_SCAN_MAX = 500;
// Channels whose sign-in expired or broke: a person reconnects them. The multi-client home counts the same (#1261).
export const ATTENTION_CHANNEL_STATUSES = ['expired', 'error'] as const;
// The connections of other modules, which are not Social channels to reconnect: bank feeds, ad accounts (AD_PROVIDERS), e-invoice providers, marketplace seller accounts, accounting integrations, GitHub and the Inbox's email connection: the Channels screen, where the flag leads, lists none of them (kernel.channel.list). One list for the three
// places that count or list the channels to reconnect (this inbox, the Today flag and the multi-client home), so they cannot drift (#2565, #2249). It uses LIKE patterns (`\_` is a literal underscore) plus the explicit AD_PROVIDERS list so Social providers ending in `_ads` stay visible.
const NON_SOCIAL_PROVIDER_PATTERNS = [...OTHER_MODULE_PROVIDER_PREFIXES.map(likePattern), 'email'] as const;
// A `where` for a query on ludy_kernel.channel_connection alone: true for the provider of a Social or messaging channel.
export const socialChannelProvider = sql<boolean>`provider NOT LIKE ALL (${sql.val([...NON_SOCIAL_PROVIDER_PATTERNS])}::text[]) AND provider <> ALL (${sql.val([...AD_PROVIDERS])}::text[])`;

export interface AttentionChannel {
  connectionId: string;
  provider: string;
  displayName: string;
  status: 'expired' | 'error';
}

export interface AttentionPost {
  postId: string;
  excerpt: string;
  channels: { variantId: string; provider: string; displayName: string; status: string; errorCode: string | null }[];
  updatedAt: string;
}

const excerptOf = (text: string) => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT - 1).join('')}…` : chars.join('');
};

export const attentionInbox = defineQuery({
  name: 'social.attention.inbox',
  input: z.object({}),
  access: ALL,
  handler: async (ctx): Promise<{ channels: AttentionChannel[]; posts: AttentionPost[]; total: number }> => {
    if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) return { channels: [], posts: [], total: 0 };
    const channels = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'display_name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ATTENTION_CHANNEL_STATUSES)
      // Social and messaging channels only: bank feeds, ads, e-invoice, accounting and GitHub connections belong to other modules.
      .where(socialChannelProvider)
      .orderBy('updated_at', 'asc')
      .limit(ATTENTION_INBOX_MAX)
      .execute();
    const rows = await ctx.trx
      .selectFrom('ludy_social.post_variant as v')
      .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.post_id'))
      .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'v.org_id').onRef('c.id', '=', 'v.channel_connection_id'))
      .select(['v.id as variant_id', 'v.post_id', 'v.provider', 'v.status', 'v.error_code', 'v.updated_at', 'v.body as variant_body', 'p.body', 'c.display_name'])
      .where('v.org_id', '=', ctx.orgId)
      // Not an archived post's (#1299): a failed channel of it waits for its restore.
      .where('p.archived_at', 'is', null)
      // A paused variant waits on its channel: it needs a person only while that channel is not active.
      .where((w) => w.or([w('v.status', 'in', ['failed', 'needs_attention']), w.and([w('v.status', '=', 'paused'), w('c.status', '<>', 'active')])]))
      .orderBy('v.updated_at', 'asc')
      .orderBy('v.id', 'asc')
      .limit(ATTENTION_SCAN_MAX)
      .execute();
    const posts = new Map<string, AttentionPost>();
    for (const r of rows) {
      const item = posts.get(r.post_id) ?? { postId: r.post_id, excerpt: excerptOf(r.variant_body ?? r.body ?? ''), channels: [], updatedAt: r.updated_at.toISOString() };
      item.channels.push({ variantId: r.variant_id, provider: r.provider, displayName: r.display_name, status: r.status, errorCode: r.error_code });
      posts.set(r.post_id, item);
    }
    const list = [...posts.values()];
    return {
      channels: channels.map((c) => ({ connectionId: c.id, provider: c.provider, displayName: c.display_name, status: c.status as 'expired' | 'error' })),
      posts: list.slice(0, ATTENTION_INBOX_MAX),
      total: channels.length + list.length,
    };
  },
});

export const attentionInboxQueries = [attentionInbox];
