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
import { offAppsOf } from './org-apps.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const NON_VIEWER: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

// The reads the lines agreed to expose (issue #2383, #2596, #3813, #3821, #4444, #5978): Accounting finance.today, Notes and CRM crm.today and
// kernel.conversation.today, Projects projects.today, Marketing social.today and ads.today, eSign sign.today and sign.obligations.today,
// HR hr.today, Meetings meetings.today.home (not `meetings.today`: that name is the label group of the Meetings page's own Today card); and the kernel's own cross-app rules (signals.ts, Vy plan C4).
export const TODAY_READS: readonly string[] = ['finance.today', 'crm.today', 'projects.today', 'social.today', 'ads.today', 'sign.today', 'sign.obligations.today', 'hr.today', 'meetings.today.home', 'kernel.conversation.today', 'kernel.wake.today', 'kernel.signals.deal_without_invoice', 'kernel.signals.receivable_with_open_deal', 'kernel.signals.supplier_bank_changed', 'kernel.signals.conversation_unanswered'];

interface TodayReadMeta {
  // Non-kernel modules that must be enabled for this read to yield items.
  readonly requires?: readonly string[];
  // Member roles for which this read can yield items; omitted means every role.
  readonly roles?: readonly MemberRole[];
}

// Known module dependencies and role gates of TODAY_READS (#8385): skip disabled apps and roles whose read always
// returns empty before dispatching ctx.query(). Each read still enforces its own rules when called directly.
const TODAY_READ_META: Readonly<Record<string, TodayReadMeta>> = {
  'projects.today': { roles: NON_VIEWER },
  'social.today': { roles: NON_VIEWER },
  'ads.today': { roles: MANAGERS },
  'sign.today': { roles: NON_VIEWER },
  'sign.obligations.today': { roles: NON_VIEWER },
  'hr.today': { roles: NON_VIEWER },
  'meetings.today.home': { roles: NON_VIEWER },
  'kernel.conversation.today': { roles: NON_VIEWER },
  'kernel.wake.today': { roles: NON_VIEWER },
  'kernel.signals.deal_without_invoice': { requires: ['crm', 'finance'] },
  'kernel.signals.receivable_with_open_deal': { requires: ['crm', 'finance'] },
  'kernel.signals.supplier_bank_changed': { requires: ['finance'] },
  'kernel.signals.conversation_unanswered': { requires: ['crm'] },
};

function requiredModulesOf(name: string): readonly string[] {
  const meta = TODAY_READ_META[name];
  if (meta?.requires) return meta.requires;
  const dot = name.indexOf('.');
  const module = dot === -1 ? name : name.slice(0, dot);
  return module && module !== 'kernel' ? [module] : [];
}

function roleAllowed(name: string, role: MemberRole | null | undefined): boolean {
  if (role === null || role === undefined) return true;
  const roles = TODAY_READ_META[name]?.roles;
  return roles === undefined || roles.includes(role);
}

async function filterEligibleReads(
  ctx: QueryContext,
  reads: readonly string[],
  readOffApps?: (ctx: QueryContext) => Promise<readonly string[]>,
): Promise<string[]> {
  const roleEligible = reads.filter((name) => roleAllowed(name, ctx.role));
  const modules = [...new Set(roleEligible.flatMap(requiredModulesOf))];
  if (modules.length === 0) return roleEligible;

  let enabledByModule: Map<string, boolean> | null = null;
  if (readOffApps) {
    const off = new Set(await readOffApps(ctx));
    enabledByModule = new Map(
      modules.map((m) => [m, !off.has(m) && (typeof ctx.installed !== 'function' || ctx.installed(m))]),
    );
  } else if (typeof ctx.appEnabled === 'function') {
    // Runtime.queryContext memoizes apps_off per transaction, so checking appEnabled here shares that single read with
    // every nested ctx.query() while also respecting deployment LUDY_MODULES and org entitlements.
    const appEnabled = ctx.appEnabled;
    const entries = await Promise.all(modules.map(async (m) => [m, await appEnabled(m)] as const));
    enabledByModule = new Map(entries);
  } else if (ctx.trx) {
    const off = new Set(await offAppsOf(ctx.trx, ctx.orgId));
    enabledByModule = new Map(
      modules.map((m) => [m, !off.has(m) && (typeof ctx.installed !== 'function' || ctx.installed(m))]),
    );
  } else if (typeof ctx.installed === 'function') {
    const installed = ctx.installed;
    enabledByModule = new Map(modules.map((m) => [m, installed(m)]));
  }

  if (!enabledByModule) return roleEligible;
  const enabled = enabledByModule;
  return roleEligible.filter((name) => requiredModulesOf(name).every((m) => enabled.get(m) !== false));
}

type ReadOutcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'skip' }
  | { kind: 'failed' }
  | { kind: 'fatal'; error: unknown };

// coworkers: how the answer's coworker names are read (the org's agents by default); a unit test of the merge passes a stub.
export function todayQuery(
  options: {
    reads?: readonly string[];
    coworkers?: (ctx: QueryContext) => Promise<TodayCoworkers>;
    offApps?: (ctx: QueryContext) => Promise<readonly string[]>;
  } = {},
) {
  const reads = options.reads ?? TODAY_READS;
  const coworkers = options.coworkers ?? coworkerNames;
  return defineQuery({
    name: 'kernel.today',
    input: z.object({}),
    access: ALL,
    handler: async (ctx): Promise<TodayList> => {
      const eligibleReads = await filterEligibleReads(ctx, reads, options.offApps);

      // Run eligible read-only sub-reads and coworkerNames concurrently in the same transaction, settling all promises
      // before rethrowing any fatal DB error so no in-flight query touches ctx.trx during rollback.
      const readPromises = eligibleReads.map(async (name): Promise<ReadOutcome> => {
        let answer;
        try {
          answer = await ctx.query<unknown>(name, {});
        } catch (error) {
          // Thrown before any SQL, so the transaction is still usable: the read is simply not registered yet.
          if (error instanceof DomainError && error.code === 'QUERY_NOT_FOUND') return { kind: 'skip' };
          // A line that refuses (a role its read does not list, say) costs its own items, not the whole list. Anything
          // else, such as a database error, may have left the transaction unusable and fails the answer.
          if (error instanceof DomainError) return { kind: 'failed' };
          return { kind: 'fatal', error };
        }
        if (answer.status !== 'ok') return { kind: 'skip' };
        return { kind: 'ok', value: answer.value };
      });

      const coworkersPromise = coworkers(ctx).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      const [outcomes, coworkersOutcome] = await Promise.all([Promise.all(readPromises), coworkersPromise]);

      for (const outcome of outcomes) {
        if (outcome.kind === 'fatal') throw outcome.error;
      }
      if (!coworkersOutcome.ok) throw coworkersOutcome.error;

      const seen = new Set<string>();
      const items: TodayItem[] = [];
      let dropped = 0;
      let failed = 0;
      for (const outcome of outcomes) {
        if (outcome.kind === 'skip' || outcome.kind === 'fatal') continue;
        if (outcome.kind === 'failed') {
          failed += 1;
          continue;
        }
        if (!Array.isArray(outcome.value)) {
          dropped += 1;
          continue;
        }
        for (const raw of outcome.value) {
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
      return { items: sorted.slice(0, TODAY_ITEMS_MAX), coworkers: coworkersOutcome.value, dropped, truncated: Math.max(0, sorted.length - TODAY_ITEMS_MAX), failed };
    },
  });
}
