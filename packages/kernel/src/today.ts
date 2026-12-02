// SPDX-License-Identifier: AGPL-3.0-only
// "Hôm nay cần bạn" on Home (issue #2383): what needs the member today across the apps. There is no store of its own
// and nothing is written. Each line exposes one small read that returns TodayItems (`<module>.today`; the shape is
// @ludy/kernel-contract's today.ts), and this query runs the ones that are registered, in the member's own transaction
// and role, so every line's own rules decide what the member sees: the list shows only what they could open on that
// line's screens. A line whose read is not registered yet (its issue has not landed, or its module is off) adds
// nothing, so a line joins the list by registering its read, with no change here.
//
// An item that does not match the shape is dropped and counted, never shown. Nothing here approves, sends or changes
// anything: an item only links to the screen where it is acted on.
import { z } from 'zod';
import { TODAY_ITEMS_MAX, sortTodayItems, zTodayItem, type TodayCoworkers, type TodayItem, type TodayList } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { coworkerNames } from './coworker-names.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The reads the lines agreed to expose (issue #2383, #2596, #3813, #3821, #4444, #5978): Accounting finance.today, Notes and CRM crm.today and
// kernel.conversation.today, Projects projects.today, Marketing social.today and ads.today, eSign sign.today and sign.obligations.today,
// HR hr.today, Meetings meetings.today.home (not `meetings.today`: that name is the label group of the Meetings page's own Today card); and the kernel's own cross-app rules (signals.ts, Vy plan C4).
export const TODAY_READS: readonly string[] = ['finance.today', 'crm.today', 'projects.today', 'social.today', 'ads.today', 'sign.today', 'sign.obligations.today', 'hr.today', 'meetings.today.home', 'kernel.conversation.today', 'kernel.wake.today', 'kernel.signals.deal_without_invoice', 'kernel.signals.receivable_with_open_deal', 'kernel.signals.supplier_bank_changed', 'kernel.signals.conversation_unanswered'];

// coworkers: how the answer's coworker names are read (the org's agents by default); a unit test of the merge passes a stub.
export function todayQuery(options: { reads?: readonly string[]; coworkers?: (ctx: QueryContext) => Promise<TodayCoworkers> } = {}) {
  const reads = options.reads ?? TODAY_READS;
  const coworkers = options.coworkers ?? coworkerNames;
  return defineQuery({
    name: 'kernel.today',
    input: z.object({}),
    access: ALL,
    handler: async (ctx): Promise<TodayList> => {
      const seen = new Set<string>();
      const items: TodayItem[] = [];
      let dropped = 0;
      let failed = 0;
      for (const name of reads) {
        let answer;
        try {
          answer = await ctx.query<unknown>(name, {});
        } catch (error) {
          // Thrown before any SQL, so the transaction is still usable: the read is simply not registered yet.
          if (error instanceof DomainError && error.code === 'QUERY_NOT_FOUND') continue;
          // A line that refuses (a role its read does not list, say) costs its own items, not the whole list. Anything
          // else, such as a database error, may have left the transaction unusable and fails the answer.
          if (error instanceof DomainError) {
            failed += 1;
            continue;
          }
          throw error;
        }
        if (answer.status !== 'ok') continue;
        if (!Array.isArray(answer.value)) {
          dropped += 1;
          continue;
        }
        for (const raw of answer.value) {
          const item = zTodayItem.safeParse(raw);
          if (!item.success) {
            dropped += 1;
            continue;
          }
          // The same item twice (a line answering with it twice) is shown once.
          const key = `${item.data.app}:${item.data.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(item.data);
        }
      }
      // At most TODAY_ITEMS_MAX items: the list is sorted most urgent first, so the cut ones are the least urgent.
      const sorted = sortTodayItems(items);
      // The coworkers' names now, so Home says which one raised each item (todayCoworkerKey) and who wrote the brief (#3265).
      return { items: sorted.slice(0, TODAY_ITEMS_MAX), coworkers: await coworkers(ctx), dropped, truncated: Math.max(0, sorted.length - TODAY_ITEMS_MAX), failed };
    },
  });
}
