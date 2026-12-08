// SPDX-License-Identifier: AGPL-3.0-only
// The org's stock settings (#2685, #7042):
// - leadDays: how many days a supplier takes to deliver (default 14, 1..90).
// - expiryWarnDays: early warning window before a tracked lot expires (default 30, 1..365).
// - finance.stock_setting.get (every role): reads both settings without creating a row.
// - finance.stock_setting.set (owners and admins; R1, audited): updates either or both settings, preserving the other.
// Stored on the org's single row in ludy_finance.collection_setting (no new tenant table).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  STOCK_EXPIRY_WARN_DAYS_DEFAULT,
  STOCK_LEAD_DAYS_DEFAULT,
  zStockSettingSet,
  type StockSetting,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export async function readStockSettings(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<StockSetting> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.collection_setting')
    .select(['stock_lead_days', 'stock_expiry_warn_days'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return {
    leadDays: row?.stock_lead_days ?? STOCK_LEAD_DAYS_DEFAULT,
    expiryWarnDays: row?.stock_expiry_warn_days ?? STOCK_EXPIRY_WARN_DAYS_DEFAULT,
  };
}

export async function readStockLeadDays(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<number> {
  return (await readStockSettings(ctx)).leadDays;
}

export async function readStockExpiryWarnDays(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<number> {
  return (await readStockSettings(ctx)).expiryWarnDays;
}

export const stockSettingGet = defineQuery({
  name: 'finance.stock_setting.get',
  input: z.object({}),
  access: ALL,
  handler: async (ctx): Promise<StockSetting> => readStockSettings(ctx),
});

export const stockSettingSet = defineCommand({
  name: 'finance.stock_setting.set',
  input: zStockSettingSet,
  // Only changes low-stock lead days and expiry warning window: no money moves, nothing is ordered or sent.
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<StockSetting> => {
    // Share the org-row advisory lock with collection_setting.set so concurrent upserts on the org's single row serialize cleanly.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.collection_setting:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const current = await readStockSettings(ctx);
    const next: StockSetting = {
      leadDays: input.leadDays ?? current.leadDays,
      expiryWarnDays: input.expiryWarnDays ?? current.expiryWarnDays,
    };
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    await ctx.trx
      .insertInto('ludy_finance.collection_setting')
      .values({
        org_id: ctx.orgId,
        stock_lead_days: next.leadDays,
        stock_expiry_warn_days: next.expiryWarnDays,
        set_by: userId,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          stock_lead_days: next.leadDays,
          stock_expiry_warn_days: next.expiryWarnDays,
          set_by: userId,
          updated_at: ctx.now,
        }),
      )
      .execute();
    ctx.audit({
      ...(input.leadDays !== undefined ? { leadDays: next.leadDays } : {}),
      ...(input.expiryWarnDays !== undefined ? { expiryWarnDays: next.expiryWarnDays } : {}),
    });
    return next;
  },
});

export const stockSettingCommands = [stockSettingSet];
export const stockSettingQueries = [stockSettingGet];
