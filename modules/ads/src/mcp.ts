// SPDX-License-Identifier: AGPL-3.0-only
// The Ads results an MCP grant may read (epic #3857, E1, issue #3860; ADR-0051 decision 2): `ludy_ads_spend` (ads.mcp.spend), `ludy_ads_today` (ads.mcp.today) and `ludy_ads_flags` (ads.mcp.flags), and, since E4b
// (#4147), `ludy_ads_launches` (ads.mcp.launches): the ad launches that have started, with the ids the stop, pause, archive, lower-budget and shorten-schedule proposals need.
// R0 reads of the figures the Ads screen shows, for a company grant's consenting owner or admin only: the flags show spend, which the screen keeps from members and viewers; the spend summary (`ads.spend.summary`)
// is open to every role on screen, but the MCP read is stricter on purpose (the org's spend and campaign names go to an outside app, so only a company grant gets them), and a member-bound grant is neither offered
// the tools nor allowed the queries. They run the same loaders as the screen, so the answer is what the owner sees there.
//
// Privacy review. What leaves: for `ads.mcp.spend`, the org's ad accounts (id, name, currency, time zone, the result the owner chose and how far the figures are synced) and, for one chosen account,
// the spend, impressions, clicks, results and cost per result for a stretch of days, by month, by campaign (the platform's campaign id and the latest name it gave it, the most spending first) and by day;
// for `ads.mcp.flags` and `ads.mcp.today`, the spend-pace, day-over-share and cost-per-result flags (account and campaign ids and names, caps and figures as decimal strings in the account's own
// currency, never converted). Money is a decimal string, never a number. Campaign and account names come from the ad platform, so they are text from outside Ludy: every name is cut to one plain
// line and reaches the client as data, never as an instruction (the descriptions say so). Never returned: the connection, its token or the platform's account number, the creatives, the audiences,
// the targeting, the landing pages, who in the org runs the campaign, the boosts' and campaign requests' drafts, the caps' history, anything an ad account's connection holds, or a customer's data.
// `ads.mcp.launches` adds: for each launch that has started (launching, live or needing attention; at most MCP_ADS_LAUNCHES, the latest start first) its id, the account's id and name, its state, the account's
// currency, the first day, the daily budget and last day the platform confirmed and the ones it holds against the caps (decimal strings, days as YYYY-MM-DD), whether the controls can act now, and each recorded
// object's slot, level, name and status, and, for each launch, the changes a person asked for that would start or raise spend and still wait (`queuedRaises`: the change's id, kind, object slot and what it would set; #4181), so a cancel can name one. Never: the plan and its hash, the creatives and targeting, the platform's account and object ids, the connections and any token, the rest of the changes' history, the proposal or who approved it, who created or updated a launch, and the largest amount (only the budget, as a decimal string). The reads are made under the grant's sealed context: each of `ad_launch`, `ad_object`, `ad_account` and `ad_manage_change` has the org policy and, narrowing it, the RESTRICTIVE `le_scope` policy (`ctx_le_scope`) that a person's read meets too. A company grant's scope is the whole org, so the read shows what an owner or an admin sees on the Campaigns screen; the query is for owners and admins only, as every Ads MCP read.
// `ads.mcp.pages` (`ludy_ads_pages`, #4367, follow-up of #3864) adds: the org's active Facebook Pages (connections of provider `facebook_page`, status `active`; at most MCP_ADS_PAGES), each as its id and
// its name as one plain line, so an AI coworker can name the Page an ad runs as in `pageConnectionId` of a campaign draft. The name is text from outside Ludy (the Page's own name): data, never an instruction.
// Never returned: the connection's token or credentials, the platform's Page id or account number, its status or scopes, who connected it, other channels (Instagram, Zalo and the rest), or a Page that is not active.
// `ads.mcp.drafts` (`ludy_ads_drafts_list`, #6708) adds: non-discarded campaign drafts (`draft`, `waiting`, `approved`; default 20, at most 50, newest updated first), filtered by optional `adAccountId` and `status`,
// with currency, decimal budgets (`dailyBudget`, `maxSpend`), dates, `hasProposal` boolean, and `{ code, severity, field }` validation issues from `validatePlan`, `tainted: true`. Draft and account names are cut to one
// plain line and are data, never instructions. Never returned: `created_by`, `targeting`, `variants`, `link_url`, `media_file_id`, `proposal_id`, `ad_campaign_request` prompts, credentials or tokens, platform account ids,
// discarded drafts, or another org's drafts.
// The reads write nothing, call no model and move no money; Row-level security and the `org_id` filters keep other orgs out.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_AUTOBOOST_ACTIONABLE_REFUSALS,
  ADS_AUTOPILOT_WAKE_ESCALATION_KINDS,
  ADS_AUTOPILOT_WAKE_PAUSE_REASONS,
  ADS_CAMPAIGN_LAUNCH_COMMAND,
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  plainLine,
  vietnamToday,
  zAdsAttributionInput,
  zEngageWakeOffsetInput,
  zId,
  zLocalDate,
  zMcpAdsConversionsHealthInput,
  type AdsAttributionReport,
  type AdsAutoboostActionableRefusal,
  type AdsAutopilotWakeEscalationKind,
  type AdsAutopilotWakePauseReason,
  type AdsConversionHealthSummary,
  type AdsFlag,
  type AdsSummary,
  type EngageWakeAdsAutoboostRefusals,
  type EngageWakeAdsAutopilot,
  type TodayItem,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';
import { loadMetaAttribution } from './attribution.ts';
import { loadAdsConversionHealth } from './conversions.ts';
import { contextBase, planOf, rows, type ContextBase } from './campaign-draft.ts';
import { validatePlan, type PlanContext } from './campaign-plan.ts';
import { todayIn } from './domain.ts';
import { STARTED_STATES } from './launch-ledger.ts';
import { launchSelect } from './launch-run.ts';
import { OPENING_KINDS } from './manage-rules.ts';
import { manageStatesOf } from './manage-state.ts';
import { loadSpendSummary } from './summary.ts';
import { loadFlags } from './spend-flags.ts';
import { todayItemsOf } from './today.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
// A stretch an MCP read answers (the screen allows more): about a quarter, with a list of campaigns of at most MCP_ADS_CAMPAIGNS.
export const MCP_ADS_MAX_DAYS = 93;
export const MCP_ADS_CAMPAIGNS = 50;
export const MCP_ADS_ACCOUNTS = 50;
const NAME_MAX = 200;
// The most flags one read returns (the evaluation yields a handful per account plus the campaigns; the cap bounds a long list of accounts).
export const MCP_ADS_FLAGS_MAX = 200;

export const zMcpAdsSpendInput = z.strictObject({
  adAccountId: zId.optional().describe('The ad account to summarize (an id from this tool\'s `accounts`). Leave out to only list the accounts.'),
  from: zLocalDate.optional().describe('First day (YYYY-MM-DD, in the account\'s time zone). Default: 29 days before `to`.'),
  to: zLocalDate.optional().describe('Last day (YYYY-MM-DD). Default: today in Vietnam (Asia/Ho_Chi_Minh).'),
});
export const zMcpAdsFlagsInput = z.strictObject({});
export const zMcpAdsTodayInput = z.strictObject({});
export const zMcpAdsLaunchesInput = z.strictObject({});
export const zMcpAdsPagesInput = z.strictObject({});
// The most Pages one read returns: an org connects a handful; the cap bounds a long list.
export const MCP_ADS_PAGES = 50;
// The most launches one read returns: a small org has a handful that run at once; the cap bounds a long history of launches that stay `live` in the list.
export const MCP_ADS_LAUNCHES = 50;
export const MCP_ADS_DRAFTS_DEFAULT = 20;
export const MCP_ADS_DRAFTS_MAX = 50;

export const zMcpAdsAttributionInput = zAdsAttributionInput;

export const zMcpAdsDraftsInput = z.strictObject({
  adAccountId: zId.optional().describe('Optional ad account id (from `ludy_ads_spend`) to filter drafts by.'),
  status: z.enum(['draft', 'waiting', 'approved']).optional().describe('Optional draft status filter: `draft`, `waiting` (pending approval), or `approved`.'),
  limit: z.number().int().min(1).max(MCP_ADS_DRAFTS_MAX).default(MCP_ADS_DRAFTS_DEFAULT),
});

export interface McpAdsAccount {
  id: string;
  name: string;
  currency: string | null;
  timeZone: string | null;
  resultKind: string | null;
  syncedThrough: string | null;
}
export interface McpAdsSpend {
  accounts: McpAdsAccount[];
  accountsTruncated: boolean;
  summary: AdsSummary | null;
}

const day = (value: Date | string | null): string | null => (value === null ? null : typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// A name the platform gave, or the one Ludy made when it gave none ("Meta ad account <id>", "Google Ads account <id>"), as one plain line: the fallback names carry the platform's own account number, which
// never leaves, so they leave as the label alone.
const FALLBACK_NAME = /^(Meta ad account|Google Ads account|TikTok ad account)\s+\S+/i;
const nameLine = (value: string): string => plainLine(plainLine(value, NAME_MAX).replace(FALLBACK_NAME, '$1'), NAME_MAX);

// Every string of a value as one plain line (names from the platform), numbers and booleans as they are.
function plainDeep<T>(value: T): T {
  if (typeof value === 'string') return nameLine(value) as T;
  if (Array.isArray(value)) return value.map((v) => plainDeep(v)) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, plainDeep(v)])) as T;
  return value;
}

// Resolves the inclusive MCP spend date range, defaulting `to` to today in Vietnam (UTC+7).
export function resolveMcpAdsSpendRange(
  input: Pick<z.infer<typeof zMcpAdsSpendInput>, 'from' | 'to'>,
  now: Date = new Date(),
): { from: string; to: string } {
  const to = input.to ?? vietnamToday(now);
  const from = input.from ?? addDays(to, -29);
  if (from <= to && (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 >= MCP_ADS_MAX_DAYS) {
    throw new DomainError('ADS_RANGE_INVALID', 422, `Chỉ xem được tối đa ${MCP_ADS_MAX_DAYS} ngày một lần`);
  }
  return { from, to };
}

// `ludy_ads_spend`: the org's ad accounts, and for the chosen one its spend over the stretch.
export const mcpAdsSpend = defineQuery({
  name: 'ads.mcp.spend',
  input: zMcpAdsSpendInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpAdsSpend> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select(['id', 'name', 'currency', 'time_zone', 'result_kind', 'synced_through'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('name')
      .orderBy('id')
      .limit(MCP_ADS_ACCOUNTS + 1)
      .execute();
    const accounts = rows.slice(0, MCP_ADS_ACCOUNTS).map((a): McpAdsAccount => ({ id: a.id, name: nameLine(a.name), currency: a.currency, timeZone: a.time_zone, resultKind: a.result_kind, syncedThrough: day(a.synced_through) }));
    if (!input.adAccountId) return { accounts, accountsTruncated: rows.length > accounts.length, summary: null };
    const { from, to } = resolveMcpAdsSpendRange(input);
    const summary = await loadSpendSummary(ctx, { adAccountId: input.adAccountId, from, to }, MCP_ADS_CAMPAIGNS);
    return { accounts, accountsTruncated: rows.length > accounts.length, summary: { ...summary, campaigns: summary.campaigns.map((c) => ({ ...c, externalObjectId: plainLine(c.externalObjectId, NAME_MAX), name: plainLine(c.name, NAME_MAX) })) } };
  },
});

// `ludy_ads_flags`: the spend-pace, day and cost-per-result flags as the Ads screen computes them, now.
export const mcpAdsFlags = defineQuery({
  name: 'ads.mcp.flags',
  input: zMcpAdsFlagsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ flags: AdsFlag[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const flags = await loadFlags(ctx, new Date());
    return { flags: plainDeep(flags.slice(0, MCP_ADS_FLAGS_MAX)), truncated: flags.length > MCP_ADS_FLAGS_MAX };
  },
});

// `ludy_ads_today`: what needs a person in Ads today, the items Home lists (message keys with params).
export const mcpAdsToday = defineQuery({
  name: 'ads.mcp.today',
  input: zMcpAdsTodayInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ items: TodayItem[] }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    return { items: plainDeep(todayItemsOf(await loadFlags(ctx, new Date()))) };
  },
});

export interface McpAdsLaunch {
  launchId: string;
  adAccountId: string;
  adAccountName: string;
  state: string;
  currency: string;
  startOn: string;
  endOn: string;
  dailyBudget: string;
  heldDailyBudget: string;
  heldEndOn: string;
  canChange: boolean;
  objects: Array<{ slot: string; level: string; name: string; status: string; pending: string | null }>;
  // The changes a person asked for that would start or raise spend and still wait (a resume, a raised budget, a longer schedule): the ids `ludy_ads_change_cancel` takes (#4181). Nothing of the proposal or who approved it.
  queuedRaises: Array<{ changeId: string; kind: string; slot: string; toBudget: string | null; toEndOn: string | null }>;
}

// `ludy_ads_launches`: the ad launches that have started, as the Campaigns screen shows them (the same loaders: the held values and the objects' status are the screen's), so an AI coworker can name the launch
// and the object it asks a person to stop, pause, archive, lower or shorten. Read only: nothing here asks for anything.
export const mcpAdsLaunches = defineQuery({
  name: 'ads.mcp.launches',
  input: zMcpAdsLaunchesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ launches: McpAdsLaunch[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await launchSelect(ctx)
      .where('state', 'in', [...STARTED_STATES])
      .orderBy('start_on', 'desc')
      .orderBy('id')
      .limit(MCP_ADS_LAUNCHES + 1)
      .execute();
    const launches = rows.slice(0, MCP_ADS_LAUNCHES);
    if (launches.length === 0) return { launches: [], truncated: false };
    const states = await manageStatesOf(ctx, launches);
    const accounts = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...new Set(launches.map((l) => l.ad_account_id))])
      .execute();
    const accountName = new Map(accounts.map((a) => [a.id, nameLine(a.name)]));
    const out = launches.map((l): McpAdsLaunch => {
      const view = states.get(l.id);
      return {
        launchId: l.id,
        adAccountId: l.ad_account_id,
        adAccountName: accountName.get(l.ad_account_id) ?? '',
        state: l.state,
        currency: l.currency,
        startOn: l.start_text,
        endOn: view?.endOn ?? l.end_text,
        dailyBudget: view?.dailyBudget ?? l.daily_budget,
        heldDailyBudget: view?.heldDailyBudget ?? l.daily_budget,
        heldEndOn: view?.heldEndOn ?? l.end_text,
        canChange: view?.canChange ?? false,
        objects: (view?.objects ?? []).map((o) => ({ slot: o.slot, level: o.level, name: nameLine(o.name), status: o.status, pending: o.pending })),
        queuedRaises: (view?.changes ?? []).filter((c) => c.state === 'queued' && OPENING_KINDS.includes(c.kind)).map((c) => ({ changeId: c.id, kind: c.kind, slot: c.slot, toBudget: c.toBudget, toEndOn: c.toEndOn })),
      };
    });
    return { launches: out, truncated: rows.length > launches.length };
  },
});

export interface McpAdsPage {
  id: string;
  name: string;
}

// `ludy_ads_pages`: the org's active Facebook Pages (a Page's name is its own words, so only cut to one plain line: `nameLine`'s ad-account fallback rule is not applied), the ones an ad can run as (the same rows the campaign builder and the boost offer), as an id and a plain-line name each. It exists so an AI coworker has an id
// for `pageConnectionId` of a campaign draft: the draft check (`page_not_found`, `ADS_DRAFT_REFERENCE`) still decides whether the Page is the org's and active. Read only, a company grant's alone.
export const mcpAdsPages = defineQuery({
  name: 'ads.mcp.pages',
  input: zMcpAdsPagesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ pages: McpAdsPage[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'display_name'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'facebook_page')
      .where('status', '=', 'active')
      .orderBy('display_name')
      .orderBy('id')
      .limit(MCP_ADS_PAGES + 1)
      .execute();
    const pages = rows.slice(0, MCP_ADS_PAGES).map((p): McpAdsPage => ({ id: p.id, name: plainLine(p.display_name, NAME_MAX) }));
    return { pages, truncated: rows.length > pages.length };
  },
});

export interface McpAdsDraftIssue {
  code: string;
  severity: 'error' | 'warning';
  field: string | null;
}

export interface McpAdsDraft {
  id: string;
  adAccountId: string;
  adAccountName: string;
  name: string;
  objective: string;
  status: 'draft' | 'waiting' | 'approved';
  revision: number;
  origin: 'human' | 'ai';
  sourcePostId: string | null;
  pageConnectionId: string | null;
  currency: string | null;
  dailyBudget: string | null;
  startOn: string | null;
  endOn: string | null;
  maxSpend: string | null;
  hasProposal: boolean;
  issues: McpAdsDraftIssue[];
  createdAt: string;
  updatedAt: string;
  tainted: true;
}

// `ludy_ads_drafts_list`: non-discarded campaign drafts (`draft`, `waiting`, `approved`) with currency, decimal budgets, `hasProposal`, and `{ code, severity, field }` validation issues, `tainted: true`.
export const mcpAdsDrafts = defineQuery({
  name: 'ads.mcp.drafts',
  input: zMcpAdsDraftsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ drafts: McpAdsDraft[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const limit = input.limit;
    let q = rows(ctx, { ...(input.adAccountId ? { adAccountId: input.adAccountId.toLowerCase() } : {}), notDiscarded: true });
    if (input.status === 'approved') {
      q = q.where('d.status', '=', 'approved');
    } else if (input.status === 'draft' || input.status === 'waiting') {
      q = q.where('d.status', '=', 'draft');
      const hasPending = sql<boolean>`EXISTS (SELECT 1 FROM ludy_kernel.proposal p WHERE p.org_id = d.org_id AND p.command = ${ADS_CAMPAIGN_LAUNCH_COMMAND} AND p.status = 'pending' AND p.payload->>'draftId' = d.id::text)`;
      q = input.status === 'waiting' ? q.where(hasPending) : q.where(sql<boolean>`NOT (${hasPending})`);
    }
    const list = await q.limit(limit + 1).execute();
    const shown = list.slice(0, limit);
    if (shown.length === 0) return { drafts: [], truncated: false };

    const accountIds = [...new Set(shown.map((r) => r.ad_account_id))];
    const accountRows = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select(['id', 'provider', 'currency', 'time_zone', 'write_enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', accountIds)
      .execute();
    const accountsById = new Map(accountRows.map((a) => [a.id, a]));

    const baseByAccount = new Map<string, ContextBase>();
    for (const accountId of accountIds) {
      baseByAccount.set(accountId, await contextBase(ctx, accountId));
    }

    const pageIds = [...new Set(shown.map((r) => r.page_connection_id).filter((id): id is string => id !== null))];
    const activePages = new Set<string>();
    if (pageIds.length > 0) {
      const pageRows = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'provider', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', pageIds)
        .execute();
      for (const p of pageRows) {
        if (p.provider === 'facebook_page' && p.status === 'active') activePages.add(p.id);
      }
    }

    const waitingIds = new Set<string>();
    if (input.status === 'waiting') {
      for (const r of shown) waitingIds.add(r.id);
    } else if (input.status === undefined) {
      const draftIds = shown.filter((r) => r.status === 'draft').map((r) => r.id);
      if (draftIds.length > 0) {
        const pending = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(sql<string>`payload->>'draftId'`.as('draft_id'))
          .where('org_id', '=', ctx.orgId)
          .where('command', '=', ADS_CAMPAIGN_LAUNCH_COMMAND)
          .where('status', '=', 'pending')
          .where(sql<boolean>`payload->>'draftId' = ANY (${draftIds}::text[])`)
          .execute();
        for (const p of pending) waitingIds.add(p.draft_id);
      }
    }

    const now = new Date();
    const drafts: McpAdsDraft[] = shown.map((row) => {
      const acc = accountsById.get(row.ad_account_id);
      const base = baseByAccount.get(row.ad_account_id);
      const currency = acc?.currency ?? null;
      const effectiveStatus: McpAdsDraft['status'] = row.status === 'approved' ? 'approved' : waitingIds.has(row.id) ? 'waiting' : 'draft';
      let issues: McpAdsDraftIssue[] = [];
      let computedMaxSpend: string | null = null;
      if (acc && base) {
        const planContext: PlanContext = {
          today: todayIn(acc.time_zone ?? 'UTC', now),
          currency: acc.currency,
          provider: acc.provider,
          caps: base.caps,
          adAccountId: acc.id,
          writeEnabled: base.writeEnabled,
          accountWriteEnabled: acc.write_enabled,
          launchesBlocked: base.launchesBlocked,
          pageOk: row.page_connection_id ? activePages.has(row.page_connection_id) : null,
        };
        const checked = validatePlan(planOf(row), planContext);
        computedMaxSpend = checked.maxSpend;
        if (row.status === 'draft') {
          issues = checked.issues.map((i) => ({ code: i.code, severity: i.severity, field: i.field ?? null }));
        }
      }
      return {
        id: row.id,
        adAccountId: row.ad_account_id,
        adAccountName: nameLine(row.account_name),
        name: plainLine(row.name, NAME_MAX),
        objective: row.objective,
        status: effectiveStatus,
        revision: row.revision,
        origin: row.origin as 'human' | 'ai',
        sourcePostId: row.source_post_id,
        pageConnectionId: row.page_connection_id,
        currency,
        dailyBudget: row.daily_budget,
        startOn: row.start_on,
        endOn: row.end_on,
        maxSpend: row.max_spend ?? computedMaxSpend,
        hasProposal: row.proposal_id !== null || effectiveStatus === 'waiting',
        issues,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        tainted: true,
      };
    });

    return { drafts, truncated: list.length > limit };
  },
});

// `ludy_ads_attribution` (#6825): Meta Click-to-Message ad attribution report (spend, attributed conversations, won deals,
// and decimal-string cost per conversation / cost per won deal by campaign, plus unlinked Meta referral ad ids), `tainted: true`.
// Company grant of an owner or admin only; inbound only, zero data sent back to Meta.
export const mcpAdsAttribution = defineQuery({
  name: 'ads.mcp.attribution',
  input: zMcpAdsAttributionInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<AdsAttributionReport> => {
    requireMcpGrant(ctx, { companyOnly: true });
    return loadMetaAttribution(ctx, input);
  },
});

// `ads.wake.autoboost_refusals` (#8427): ids-only company-grant wake read for active automated Boost rules that
// refused a qualifying post for its own actionable reason (`link_needed` or `missing_field`) in the last 7 days,
// excluding posts already launched or awaiting approval under another rule. Zero post text, links, account names, or PII.
export const wakeAdsAutoboostRefusals = defineQuery({
  name: 'ads.wake.autoboost_refusals',
  input: zEngageWakeOffsetInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeAdsAutoboostRefusals> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const { rows: found } = await sql<{ rule_id: string; ad_account_id: string; post_id: string; refusal: string; created_at: Date | string }>`
      SELECT b.rule_id, b.ad_account_id, b.post_id, b.refusal, b.created_at
      FROM ludy_ads.ad_autoboost_post b
      JOIN ludy_ads.ad_autoboost_rule r ON r.org_id = b.org_id AND r.id = b.rule_id
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.outcome = 'refused'
        AND b.refusal = ANY (${[...ADS_AUTOBOOST_ACTIONABLE_REFUSALS]}::text[])
        AND r.enabled = true
        AND r.expires_at > pg_catalog.now()
        AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${ENGAGE_WAKE_LOOKBACK_DAYS}::int)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_ads.ad_autoboost_post b2
          WHERE b2.org_id = b.org_id AND b2.post_id = b.post_id AND b2.outcome <> 'refused'
        )
      ORDER BY b.created_at DESC, b.id ASC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX}::int
      OFFSET ${input.offset}::int`.execute(ctx.trx);
    return {
      refusals: found.map((row) => ({
        ruleId: row.rule_id,
        adAccountId: row.ad_account_id,
        postId: row.post_id,
        reason: row.refusal as AdsAutoboostActionableRefusal,
        refusedAt: new Date(row.created_at).toISOString(),
      })),
    };
  },
});

// `ludy_ads_conversions_health` (#13108): zero-PII outbound Conversions API delivery & EMQ health aggregates
// across configured Meta CAPI, Google Offline, and TikTok Events destinations. Company grant of owner/admin only.
export const mcpAdsConversionsHealth = defineQuery({
  name: 'ads.mcp.conversions_health',
  input: zMcpAdsConversionsHealthInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<AdsConversionHealthSummary & { tainted: true }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const summary = await loadAdsConversionHealth(ctx, input.days);
    return {
      ...summary,
      destinations: summary.destinations.map((d) => ({
        ...d,
        label: plainLine(d.label, NAME_MAX),
      })),
      alerts: summary.alerts.map((a) => plainLine(a, NAME_MAX)),
      tainted: true,
    };
  },
});

// `ads.wake.autopilot` (#13209, Wave K4): ids-only system wake read for Uy Autopilot autonomous
// stop-loss pauses and escalation candidates in the last 7 days, invoked by `engageWakeFeed` strictly
// for company grants holding `ludy.ads.draft`. Zero campaign names, notes, or PII.
export const wakeAdsAutopilot = defineQuery({
  name: 'ads.wake.autopilot',
  input: zEngageWakeOffsetInput,
  access: 'system',
  handler: async (ctx, input): Promise<EngageWakeAdsAutopilot> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đọc được tín hiệu Uy Autopilot');
    }
    const { rows: pauseRows } = await sql<{
      policy_id: string;
      ad_account_id: string;
      id: string;
      reason_code: string;
      created_at: Date | string;
    }>`
      SELECT policy_id, ad_account_id, id, reason_code, created_at
      FROM ludy_ads.ad_autopilot_action
      WHERE org_id = ${ctx.orgId}::uuid
        AND action_kind = 'auto_pause'
        AND reason_code = ANY (${[...ADS_AUTOPILOT_WAKE_PAUSE_REASONS]}::text[])
        AND state IN ('queued', 'applied')
        AND created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${ENGAGE_WAKE_LOOKBACK_DAYS}::int)
      ORDER BY created_at DESC, id ASC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX}::int
      OFFSET ${input.offset}::int`.execute(ctx.trx);

    const { rows: escalationRows } = await sql<{
      policy_id: string;
      ad_account_id: string;
      id: string;
      action_kind: string;
      created_at: Date | string;
    }>`
      SELECT policy_id, ad_account_id, id, action_kind, created_at
      FROM ludy_ads.ad_autopilot_action
      WHERE org_id = ${ctx.orgId}::uuid
        AND action_kind = ANY (${[...ADS_AUTOPILOT_WAKE_ESCALATION_KINDS]}::text[])
        AND state = 'escalated'
        AND created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${ENGAGE_WAKE_LOOKBACK_DAYS}::int)
      ORDER BY created_at DESC, id ASC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX}::int
      OFFSET ${input.offset}::int`.execute(ctx.trx);

    return {
      paused: pauseRows.map((row) => ({
        policyId: row.policy_id,
        adAccountId: row.ad_account_id,
        actionId: row.id,
        reasonCode: row.reason_code as AdsAutopilotWakePauseReason,
        pausedAt: new Date(row.created_at).toISOString(),
      })),
      escalations: escalationRows.map((row) => ({
        policyId: row.policy_id,
        adAccountId: row.ad_account_id,
        actionId: row.id,
        kind: row.action_kind as AdsAutopilotWakeEscalationKind,
        escalatedAt: new Date(row.created_at).toISOString(),
      })),
    };
  },
});

export const mcpAdsQueries = [
  mcpAdsSpend,
  mcpAdsFlags,
  mcpAdsToday,
  mcpAdsLaunches,
  mcpAdsPages,
  mcpAdsDrafts,
  mcpAdsAttribution,
  mcpAdsConversionsHealth,
  wakeAdsAutoboostRefusals,
  wakeAdsAutopilot,
];
