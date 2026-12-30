// SPDX-License-Identifier: AGPL-3.0-only
// Who a finance.connection_attention notice goes to (#6549, #2524). The owners and admins, who can connect the account again, and the members who keep the books of the legal entities the
// connection feeds (an accountant role, FINANCE_ACCOUNTANT_ROLE_KEYS), who cannot: their notice carries `audience: 'accountant'`, and the app words it as "tell the owner or an admin" (a
// member cannot connect, disconnect or map a feed: packages/kernel/src/channels.ts, bank-feed.ts). Never a member whose role is `viewer`, and never twice: a member who is both an owner
// or admin and an accountant is told as the owner or admin.
import { notifyMembers, financeAccountants, ownersAndAdmins } from '@ludy/kernel';
import type { CommandContext } from '@ludy/kernel-runtime';

// The marker of an accountant's copy in `detail`; an owner's or admin's notice has none.
const ACCOUNTANT_AUDIENCE = 'accountant';

// The legal entities the connection is for, in a fixed order: the entities of the bank accounts a bank feed connection feeds, or the one entity of an e-invoice provider connection or of a MISA accounting connection (#6694). None when
// no account is mapped (the connection was never mapped, or its accounts were unmapped) or for org-wide read-only POS connections (`pos_kiotviet`, `pos_sapo`, `pos_haravan`, #13957), in which case owners, admins, and org-wide finance accountants are notified.
async function connectionEntities(ctx: Pick<CommandContext, 'trx' | 'orgId'>, connectionId: string): Promise<string[]> {
  const feed = await ctx.trx
    .selectFrom('ludy_finance.bank_feed_account')
    .select('legal_entity_id')
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .execute();
  const einvoice = await ctx.trx
    .selectFrom('ludy_finance.einvoice_connection')
    .select('legal_entity_id')
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .execute();
  const misa = await ctx.trx
    .selectFrom('ludy_finance.misa_amis_connection')
    .select('legal_entity_id')
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .execute();
  return [...new Set([...feed, ...einvoice, ...misa].map((r) => r.legal_entity_id))].sort();
}

interface ConnectionAttentionInput {
  // The notification kind (CONNECTION_ATTENTION in notifications.ts, which imports this file).
  kind: string;
  // What makes it one notice: each member gets each key once.
  key: string;
  connectionId: string;
  // The platform's id and a closed reason word only (see notifications.ts).
  detail: Record<string, string>;
  eventId: string;
}

// Writes the notice for the owners and admins, then for the accountants of each entity the connection feeds (the notice belongs to that entity, so a member limited to other entities
// never sees it). Returns how many notices it wrote.
export async function notifyConnectionAttention(ctx: CommandContext, input: ConnectionAttentionInput): Promise<number> {
  const subject = { type: 'kernel.channel_connection', id: input.connectionId };
  const owners = await ownersAndAdmins(ctx);
  let sent = await notifyMembers(ctx, { kind: input.kind, users: owners, key: input.key, subject, detail: input.detail, eventId: input.eventId });
  const told = new Set(owners);
  // No account mapped: the entity is unknown, so only the accountants whose role covers every entity are told.
  const entities = await connectionEntities(ctx, input.connectionId);
  for (const entity of entities.length > 0 ? entities : [null]) {
    const users = (await financeAccountants(ctx, entity)).filter((u) => !told.has(u));
    if (users.length === 0) continue;
    sent += await notifyMembers(ctx, {
      kind: input.kind,
      users,
      // The same key for every entity: a member of two of them gets one notice.
      key: input.key,
      subject,
      ...(entity === null ? {} : { legalEntityId: entity }),
      detail: { ...input.detail, audience: ACCOUNTANT_AUDIENCE },
      eventId: input.eventId,
    });
    for (const u of users) told.add(u);
  }
  return sent;
}
