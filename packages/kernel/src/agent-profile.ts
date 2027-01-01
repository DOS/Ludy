// SPDX-License-Identifier: AGPL-3.0-only
// AI Coworker 6-Section Employee Profile read query and per-org Company Playbook/SOP command (#13441, Refs #13379).
// One write path: playbook mutations run through Runtime.execute() with owner/admin RBAC, DB RLS, and ID/length-only audit rows.
import { sql, type Transaction } from 'kysely';
import {
  ANOMALY_CHECK_PREFIX,
  COWORKER_ROSTER,
  JOURNAL_VOUCHER_KIND,
  UNCLASSIFIED_ACCOUNT_CODE,
  VOUCHER_KIND,
  zAgentPlaybookUpsertCommandInput,
  zAgentProfileInput,
  zSignatureStatus,
  type AgentPlaybookRuntimeView,
  type AgentPlaybookView,
  type AgentProfile,
  type AgentProfileActivityItem,
  type AgentProfileEntitlementStatus,
  type AgentProfileLiveStatus,
  type AgentProfilePendingProposal,
  type AgentProfileStopState,
  type AiPriceCurrency,
  type CoworkerKey,
  type SignatureStatus,
} from '@ludy/kernel-contract';
import type { AgentRisk, AgentScope, Database, MemberRole, OrgCoworkerKey } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type Actor, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { readAiMeterStatus, type BillingSnapshotPort } from './ai-budget.ts';
import { vyLyDraftTitleForRole } from './vy-ly-draft-redaction.ts';
import {
  approvalPolicies,
  liveApprovalCommands,
  orgApprovalPolicy,
  parseAuthors,
  type ApprovalDecision,
  type ApproveReason,
  type ProposalPolicyInput,
} from './approval.ts';
import { memberProfiles } from './profiles.ts';
import { SINGLE_APPROVAL_COMMANDS } from './single-approval-commands.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];
const SINGLE_APPROVAL_SET: ReadonlySet<string> = new Set(SINGLE_APPROVAL_COMMANDS);
const PURCHASE_KIND = 'finance.purchase';

const MODULES_BY_COWORKER: Readonly<Record<CoworkerKey, readonly string[]>> = {
  gm: ['kernel', 'notes', 'meetings', 'projects', 'sign'],
  finance: ['finance', 'hr'],
  sales: ['crm', 'conversations'],
  marketing: ['social', 'ads', 'email'],
  analytics: ['analytics'],
  system: ['system'],
};

// Switchable app availability checked for coworker readiness, aligned 1:1 with loadMessengerCoworkers() in modules/messenger/src/messages.ts.
const COWORKER_ENTITLEMENT_MODULES: Readonly<Record<CoworkerKey, readonly string[]>> = {
  gm: [],
  finance: ['finance', 'hr'],
  sales: ['crm'],
  marketing: ['social', 'ads', 'email'],
  analytics: ['analytics'],
  system: [],
};

// Coworkers reachable in Ludy Chat whose replies are also gated by 'kernel' and 'messenger' module kill switches.
const CHAT_PARTICIPATING_COWORKERS: ReadonlySet<CoworkerKey> = new Set(['gm', 'finance', 'sales', 'marketing']);

const PRIMARY_MODULE_BY_COWORKER: Readonly<Record<CoworkerKey, string | null>> = {
  gm: null,
  finance: 'finance',
  sales: 'conversations',
  marketing: 'social',
  analytics: 'analytics',
  system: null,
};

// Conversations features meter under 'conversation' (packages/agent/src/meter.ts), while the UI/module id is 'conversations'.
const METER_MODULE_BY_COWORKER: Readonly<Record<CoworkerKey, string | null>> = {
  gm: 'kernel',
  finance: 'finance',
  sales: 'conversation',
  marketing: 'social',
  analytics: 'analytics',
  system: null,
};

const PROPOSAL_COMMAND_PREFIXES_BY_COWORKER: Readonly<Record<CoworkerKey, readonly string[]>> = {
  gm: ['notes.', 'meetings.', 'projects.', 'sign.'],
  finance: ['finance.', 'hr.'],
  sales: ['crm.', 'conversations.', 'kernel.conversation.'],
  marketing: ['social.', 'ads.', 'email.'],
  analytics: ['analytics.'],
  system: [],
};

const PENDING_PROPOSALS_LIMIT = 20;
const ACTIVITY_LIMIT = 30;

function killSwitchTargets(mod: string): readonly string[] {
  return mod === 'conversations' ? ['conversations', 'conversation'] : [mod];
}

function budgetTargets(mod: string): readonly string[] {
  if (mod === 'conversations') return ['conversations', 'conversation'];
  if (mod === 'hr') return ['hr', 'finance'];
  return [mod];
}

function moduleKillTarget(mod: string): string {
  return mod === 'conversations' ? 'conversation' : mod;
}

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới cập nhật được quy chuẩn làm việc');
  }
  return ctx.actor.userId;
}

function isOrgCoworkerKey(key: CoworkerKey): key is OrgCoworkerKey {
  return key === 'gm' || key === 'finance' || key === 'sales' || key === 'marketing' || key === 'system';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ProposalReviewMeta {
  failedChecks: number;
  warnChecks: number;
  anomalyChecks: number;
  unclassifiedLines: number;
  costObjectsCount: number;
  signatureStatus: SignatureStatus | null;
}

// Mirrors kernel.inbox.list and kernel.proposal.approve so profile quick-approve safety matches the Inbox.
function extractProposalReviewMeta(kind: string, raw: unknown): ProposalReviewMeta {
  if (!isRecord(raw)) {
    return {
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      costObjectsCount: 0,
      signatureStatus: null,
    };
  }
  let failedChecks = 0;
  let warnChecks = 0;
  let anomalyChecks = 0;
  if (Array.isArray(raw.checks)) {
    for (const item of raw.checks) {
      if (isRecord(item)) {
        if (item.status === 'fail') failedChecks += 1;
        else if (item.status === 'warn') warnChecks += 1;
        if (typeof item.id === 'string' && item.id.startsWith(ANOMALY_CHECK_PREFIX)) {
          anomalyChecks += 1;
        }
      }
    }
  }

  let unclassifiedLines = 0;
  const costObjectKeys = new Set<string>();
  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  if (kind === PURCHASE_KIND) {
    for (const line of lines) {
      if (!isRecord(line)) continue;
      const rule = isRecord(line.accountRule) ? line.accountRule : null;
      const account = typeof line.account === 'string' ? line.account : typeof line.debitAccount === 'string' ? line.debitAccount : null;
      if (rule?.source === 'unclassified' || account === UNCLASSIFIED_ACCOUNT_CODE) {
        unclassifiedLines += 1;
      }
    }
  }
  if (kind === PURCHASE_KIND || kind === VOUCHER_KIND || kind === JOURNAL_VOUCHER_KIND) {
    const headerTag = isRecord(raw.costObject) ? raw.costObject : null;
    for (const line of lines) {
      if (!isRecord(line)) continue;
      const rawTag = kind === VOUCHER_KIND && !Object.hasOwn(line, 'costObject') ? headerTag : line.costObject;
      if (isRecord(rawTag)) {
        const tagKind = typeof rawTag.kind === 'string' ? rawTag.kind : '';
        const tagCode = typeof rawTag.code === 'string' ? rawTag.code.slice(0, 200) : '';
        costObjectKeys.add(`${tagKind}\0${tagCode}`);
      }
    }
  }

  const sigObj = isRecord(raw.signature) ? raw.signature : null;
  const sigParsed = zSignatureStatus.safeParse(sigObj?.status);
  let signatureStatus: SignatureStatus | null = sigParsed.success ? sigParsed.data : null;
  // Matches signatureOf() in commands.ts and kernel.inbox.list: XML invoices without verified signature require confirmation.
  if (raw.extractionMethod === 'einvoice_xml' && signatureStatus !== 'verified') {
    signatureStatus = 'unverified';
  }

  return {
    failedChecks,
    warnChecks,
    anomalyChecks,
    unclassifiedLines,
    costObjectsCount: costObjectKeys.size,
    signatureStatus,
  };
}

function proposalMatchesCoworkerSql(coworkerKey: CoworkerKey, agentIds: readonly string[]) {
  const prefixes = PROPOSAL_COMMAND_PREFIXES_BY_COWORKER[coworkerKey];
  const conditions = [
    sql<boolean>`p.mcp_coworker = ${coworkerKey}`,
    sql<boolean>`(p.command = 'kernel.coworker.messenger_action_approved' AND p.payload ->> 'coworkerKey' = ${coworkerKey})`,
  ];
  if (agentIds.length > 0) {
    conditions.push(sql<boolean>`p.requested_by_agent = ANY(${agentIds}::uuid[])`);
  }
  for (const prefix of prefixes) {
    conditions.push(sql<boolean>`p.command LIKE ${prefix + '%'}`);
  }
  return sql<boolean>`(${sql.join(conditions, sql` OR `)})`;
}

function proposalAppEnabledSql(appsOff: readonly string[]) {
  if (appsOff.length === 0) return sql<boolean>`true`;
  return sql<boolean>`NOT (pg_catalog.split_part(p.command, '.', 1) = ANY(${appsOff}::text[]))`;
}

// Batch evaluator matching decideApproval() in approval.ts without per-proposal N+1 queries.
async function evaluateApprovalBatch(
  trx: Transaction<Database>,
  orgId: string,
  actor: Actor,
  proposals: readonly ProposalPolicyInput[],
): Promise<ApprovalDecision[]> {
  if (proposals.length === 0) return [];
  const org = await orgApprovalPolicy(trx, orgId);
  const orgPolicy = { preset: org.preset, version: org.version };
  const deny = (reason: ApproveReason, eligibleCount = 0): ApprovalDecision => ({
    reason,
    eligibleCount,
    selfApproved: false,
    fourEyes: 'pass',
    orgPolicy,
  });
  if (actor.type !== 'user') {
    return proposals.map((p) => deny(p.status !== 'pending' ? 'not_pending' : 'not_eligible'));
  }

  const policyByCommand = new Map(approvalPolicies().map((p) => [p.command, p]));
  const liveSet = new Set(liveApprovalCommands());

  const members = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', orgId)
    .orderBy('user_id')
    .execute();

  const neededPermissions = new Set<string>();
  for (const p of proposals) {
    if (p.status !== 'pending') continue;
    const pol = policyByCommand.get(p.command);
    if (pol?.permission) neededPermissions.add(pol.permission);
  }

  const holdersByPerm = new Map<string, Set<string>>();
  for (const perm of neededPermissions) {
    const rows = await trx
      .selectFrom('ludy_kernel.role_assignment as a')
      .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
      .innerJoin('ludy_kernel.tenant_member as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.user_id', '=', 'a.user_id'),
      )
      .select('a.user_id')
      .where('a.org_id', '=', orgId)
      .where('a.legal_entity_id', 'is', null)
      .where('p.permission', '=', perm)
      .where('m.role', '<>', 'viewer')
      .execute();
    holdersByPerm.set(perm, new Set(rows.map((r) => r.user_id)));
  }

  return proposals.map((proposal) => {
    if (proposal.status !== 'pending') return deny('not_pending');
    const basePolicy = policyByCommand.get(proposal.command);
    if (!basePolicy) return deny('not_eligible');
    const roles = basePolicy.ledger && org.ledgerChiefAccountantOnly ? [] : basePolicy.roles;
    const isLive = liveSet.has(proposal.command);
    const snapshot = proposal.eligible_approvers ?? [];
    const authors = parseAuthors(proposal.authors);
    if ((snapshot.length === 0 && !isLive) || authors === null) return deny('not_eligible');
    if (roles.length === 0 && basePolicy.permission === null) return deny('not_eligible');

    const snapshotSet = isLive ? null : new Set(snapshot);
    const live = snapshotSet ? members.filter((m) => snapshotSet.has(m.user_id)) : members;
    const holders =
      basePolicy.permission === null ? new Set<string>() : (holdersByPerm.get(basePolicy.permission) ?? new Set<string>());
    const eligible = new Set(live.filter((m) => roles.includes(m.role) || holders.has(m.user_id)).map((m) => m.user_id));
    if (!eligible.has(actor.userId)) return deny('not_eligible', eligible.size);

    const userAuthors = new Set(authors.flatMap((a) => (a.type === 'user' ? [a.id] : [])));
    if (!userAuthors.has(actor.userId)) {
      const coAuthors = new Set(proposal.co_authors ?? []);
      if (coAuthors.has(actor.userId)) {
        if (org.ledgerChiefAccountantOnly && basePolicy.ledger) return deny('four_eyes', eligible.size);
        if (basePolicy.fourEyes && [...eligible].some((id) => !userAuthors.has(id) && !coAuthors.has(id))) {
          return deny('four_eyes', eligible.size);
        }
      }
      return { reason: 'ok', eligibleCount: eligible.size, selfApproved: false, fourEyes: 'pass', orgPolicy };
    }
    if (org.ledgerChiefAccountantOnly && basePolicy.ledger) return deny('four_eyes', eligible.size);
    if (!basePolicy.fourEyes || eligible.size < 2) {
      return { reason: 'ok', eligibleCount: eligible.size, selfApproved: true, fourEyes: 'self_approved', orgPolicy };
    }
    const allAuthors = [...eligible].every((id) => userAuthors.has(id));
    const actorRole = live.find((m) => m.user_id === actor.userId)?.role;
    if (allAuthors && actorRole === 'owner') {
      return { reason: 'ok', eligibleCount: eligible.size, selfApproved: true, fourEyes: 'owner_override', orgPolicy };
    }
    return deny('four_eyes', eligible.size);
  });
}

// Owners and admins create or update the per-org Company Playbook / SOP for an AI coworker.
// Playbook instructions guide coworker style and process, and are always subordinate to deterministic R2/R3 guardrails.
export const upsertAgentPlaybook = defineCommand({
  name: 'kernel.agent.playbook.upsert',
  input: zAgentPlaybookUpsertCommandInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<AgentPlaybookView> => {
    const userId = requireUser(ctx);
    const { rows } = await sql<{
      id: string;
      coworker_key: CoworkerKey;
      title: string;
      instructions: string;
      version: number;
      updated_by: string | null;
      created_at: Date;
      updated_at: Date;
    }>`
      INSERT INTO ludy_kernel.agent_playbook (
        org_id, coworker_key, title, instructions, version, updated_by, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${input.coworkerKey},
        ${input.title},
        ${input.instructions},
        1,
        ${userId}::uuid,
        ${ctx.now}::timestamptz
      )
      ON CONFLICT (org_id, coworker_key) DO UPDATE SET
        title = EXCLUDED.title,
        instructions = EXCLUDED.instructions,
        version = ludy_kernel.agent_playbook.version + 1,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id, coworker_key, title, instructions, version, updated_by, created_at, updated_at`.execute(ctx.trx);
    const row = rows[0];
    if (!row) throw new Error('agent_playbook upsert returned no row');
    ctx.audit({
      playbook_id: row.id,
      coworker_key: row.coworker_key,
      version: row.version,
      title_len: row.title.length,
      instructions_len: row.instructions.length,
    });
    const coworkerName = COWORKER_ROSTER[row.coworker_key];
    await ctx.activity(
      'kernel.agent_playbook',
      row.id,
      'agent.playbook.upserted',
      `Cập nhật quy chuẩn làm việc cho ${coworkerName} (v${row.version})`,
    );
    await ctx.emit('kernel.agent.playbook.upserted', {
      playbookId: row.id,
      coworkerKey: row.coworker_key,
      version: row.version,
    });
    const profiles = row.updated_by ? await memberProfiles(ctx.trx, [row.updated_by]) : new Map();
    const updater = row.updated_by ? profiles.get(row.updated_by) : undefined;
    return {
      id: row.id,
      coworkerKey: row.coworker_key,
      title: row.title,
      instructions: row.instructions,
      version: row.version,
      updatedBy: row.updated_by,
      updatedByName: updater?.displayName ?? updater?.email ?? null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  },
});

export interface AgentProfileQueryOptions {
  billingSnapshot?: BillingSnapshotPort | undefined;
  aiPriceCurrency?: AiPriceCurrency | null | undefined;
}

const RISK_ORDER: Readonly<Record<AgentRisk, number>> = { R0: 0, R1: 1, R2: 2 };

export function buildAgentProfileQuery(options: AgentProfileQueryOptions = {}) {
  return defineQuery({
    name: 'kernel.agent.profile.get',
    input: zAgentProfileInput,
    access: ALL_ROLES,
    handler: async (ctx: QueryContext, input): Promise<AgentProfile> => {
      const coworkerKey = input.coworkerKey;
      const modules = [...MODULES_BY_COWORKER[coworkerKey]];
      const primaryModule = PRIMARY_MODULE_BY_COWORKER[coworkerKey];
      const meterModule = METER_MODULE_BY_COWORKER[coworkerKey];
      const defaultName = COWORKER_ROSTER[coworkerKey];
      const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
      const isOwner = ctx.role === 'owner';

      // 0. Org disabled apps (ADR-0053) and appEnabled parity with Ludy Chat.
      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['apps_off'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const appsOff = tenant?.apps_off ?? [];
      const appsOffSet = new Set(appsOff);
      const isModuleAvailable = async (mod: string): Promise<boolean> =>
        mod === 'kernel' ? true : ctx.appEnabled ? ctx.appEnabled(mod) : ctx.installed(mod) && !appsOffSet.has(mod);
      const activeModules: string[] = [];
      for (const m of modules) {
        if (await isModuleAvailable(m)) activeModules.push(m);
      }
      const entitlementModules = COWORKER_ENTITLEMENT_MODULES[coworkerKey];
      let hasEnabledEntitlementModule = entitlementModules.length === 0;
      for (const m of entitlementModules) {
        if (await isModuleAvailable(m)) {
          hasEnabledEntitlementModule = true;
          break;
        }
      }
      const chatKillTargets = CHAT_PARTICIPATING_COWORKERS.has(coworkerKey) ? ['kernel', 'messenger'] : [];
      const runModuleTargets = [...new Set(modules.flatMap(killSwitchTargets))];
      const killModuleTargets = [...new Set([...runModuleTargets, ...chatKillTargets])];
      const budgetModuleTargets = [...new Set(modules.flatMap(budgetTargets))];

      // 1. Installed org-chart agents & positions for this coworker's modules.
      const agentRows = await ctx.trx
        .selectFrom('ludy_kernel.agent as a')
        .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
        .leftJoin('ludy_kernel.position as p', (j) =>
          j.onRef('p.org_id', '=', 'a.org_id').onRef('p.holder_agent_id', '=', 'a.id'),
        )
        .select([
          'a.id',
          'a.template_key',
          'a.display_name',
          'a.status',
          'a.max_risk',
          'a.daily_run_cap',
          't.module',
          't.role_key',
          'p.id as position_id',
          'p.title as position_title',
          'p.reports_to as reports_to_position_id',
          'p.le_scope as le_scope',
        ])
        .where('a.org_id', '=', ctx.orgId)
        .where('a.kind', '=', 'org_chart')
        .where('a.status', '<>', 'retired')
        .where('t.module', 'in', modules)
        .orderBy('a.created_at')
        .orderBy('a.id')
        .execute();

      const agentIds = agentRows.map((a) => a.id);
      const positionIds = agentRows.flatMap((a) => (a.position_id ? [a.position_id] : []));
      const reportsToIds = [...new Set(agentRows.flatMap((a) => (a.reports_to_position_id ? [a.reports_to_position_id] : [])))];

      // 2. Runs today (Asia/Ho_Chi_Minh calendar day) per installed agent.
      const runsTodayByAgent = new Map<string, number>();
      if (agentIds.length > 0) {
        const { rows: todayRunRows } = await sql<{ agent_id: string; n: number }>`
          SELECT r.agent_id, pg_catalog.count(*)::int AS n
          FROM ludy_kernel.ai_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.agent_id = ANY(${agentIds}::uuid[])
            AND r.started_at >= (pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')
          GROUP BY r.agent_id`.execute(ctx.trx);
        for (const r of todayRunRows) {
          runsTodayByAgent.set(r.agent_id, Number(r.n));
        }
      }

      // 3. Reporting positions and org owners.
      const reportsToNameMap = new Map<string, string>();
      if (reportsToIds.length > 0) {
        const parentPositions = await ctx.trx
          .selectFrom('ludy_kernel.position')
          .select(['id', 'title'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', reportsToIds)
          .execute();
        for (const pos of parentPositions) {
          reportsToNameMap.set(pos.id, pos.title);
        }
      }

      const ownerRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('role', '=', 'owner')
        .orderBy('created_at')
        .execute();

      // 4. Visible legal entities (strictly scoped by RLS so members never learn hidden entity IDs).
      const visibleEntities = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('name')
        .execute();
      const visibleEntityMap = new Map(visibleEntities.map((e) => [e.id, e.name]));

      // 5. Entitlement status aligned with Ludy Chat (loadMessengerCoworkers in modules/messenger/src/messages.ts).
      const entitlementRow = isOrgCoworkerKey(coworkerKey)
        ? await ctx.trx
            .selectFrom('ludy_kernel.org_coworker_entitlement')
            .select(['status', 'billing_entitled'])
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', coworkerKey)
            .executeTakeFirst()
        : undefined;

      let entitlementStatus: AgentProfileEntitlementStatus;
      if (coworkerKey === 'gm') {
        entitlementStatus = entitlementRow && entitlementRow.status !== 'active' ? entitlementRow.status : 'included';
      } else if (isOrgCoworkerKey(coworkerKey)) {
        if (!entitlementRow || !entitlementRow.billing_entitled) {
          entitlementStatus = 'not_hired';
        } else if (entitlementRow.status !== 'active') {
          entitlementStatus = entitlementRow.status;
        } else if (!hasEnabledEntitlementModule) {
          entitlementStatus = 'disabled';
        } else {
          entitlementStatus = 'active';
        }
      } else {
        entitlementStatus = hasEnabledEntitlementModule ? 'active' : 'not_hired';
      }

      // 6. Active kill switches covering org, this coworker's modules (including 'conversation'), or its installed agents.
      const { rows: killSwitchRows } = await sql<{
        id: string;
        scope: AgentScope;
        target: string;
        reason: string | null;
        engaged_at: Date;
      }>`
        SELECT k.id, k.scope, k.target, k.reason, k.engaged_at
        FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND (
            k.scope = 'org'
            OR (k.scope = 'module' AND k.target = ANY(${killModuleTargets}::text[]))
            OR (k.scope = 'agent' AND k.target = ANY(${agentIds}::text[]))
          )
        ORDER BY k.engaged_at DESC`.execute(ctx.trx);

      // 7. Active Company Playbook / SOP.
      const playbookRow = await ctx.trx
        .selectFrom('ludy_kernel.agent_playbook')
        .select(['id', 'coworker_key', 'title', 'instructions', 'version', 'updated_by', 'created_at', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', coworkerKey)
        .executeTakeFirst();

      const profileUserIds = [
        ...new Set([
          ...ownerRows.map((o) => o.user_id),
          ...(playbookRow?.updated_by ? [playbookRow.updated_by] : []),
        ]),
      ];
      const profiles = profileUserIds.length > 0 ? await memberProfiles(ctx.trx, profileUserIds) : new Map();

      // 8. Pending proposals + total count for this coworker (respecting tenant.apps_off).
      const proposalMatch = proposalMatchesCoworkerSql(coworkerKey, agentIds);
      const proposalAppFilter = proposalAppEnabledSql(appsOff);

      const { rows: pendingCountRows } = await sql<{ n: number }>`
        SELECT pg_catalog.count(*)::int AS n
        FROM ludy_kernel.proposal p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.status = 'pending'
          AND ${proposalMatch}
          AND ${proposalAppFilter}`.execute(ctx.trx);
      const pendingApprovalsCount = Number(pendingCountRows[0]?.n ?? 0);

      const { rows: pendingProposalRows } = await sql<{
        id: string;
        kind: string;
        command: string;
        status: 'pending' | 'approved' | 'rejected' | 'executed' | 'expired';
        title: string;
        payload: unknown;
        duplicate_of: string | null;
        revision: number;
        legal_entity_id: string | null;
        created_at: Date;
        eligible_approvers: string[] | null;
        authors: unknown;
        co_authors: string[] | null;
        requested_by_agent: string | null;
        agent_name: string | null;
      }>`
        SELECT p.id, p.kind, p.command, p.status, p.title, p.payload, p.duplicate_of, p.revision,
               p.legal_entity_id, p.created_at, p.eligible_approvers, p.authors, p.co_authors,
               p.requested_by_agent, a.display_name AS agent_name
        FROM ludy_kernel.proposal p
        LEFT JOIN ludy_kernel.agent a ON a.org_id = p.org_id AND a.id = p.requested_by_agent
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.status = 'pending'
          AND ${proposalMatch}
          AND ${proposalAppFilter}
        ORDER BY p.created_at DESC
        LIMIT ${PENDING_PROPOSALS_LIMIT}`.execute(ctx.trx);

      const approvalDecisions = await evaluateApprovalBatch(
        ctx.trx,
        ctx.orgId,
        ctx.actor,
        pendingProposalRows.map((p) => ({
          command: p.command,
          status: p.status,
          eligible_approvers: p.eligible_approvers,
          authors: p.authors,
          co_authors: p.co_authors,
        })),
      );

      const pendingProposals: AgentProfilePendingProposal[] = pendingProposalRows.map((p, idx) => {
        const decision = approvalDecisions[idx];
        const reviewMeta = extractProposalReviewMeta(p.kind, p.payload);
        return {
          id: p.id,
          kind: p.kind,
          command: p.command,
          title: vyLyDraftTitleForRole(p.kind, p.title, ctx.role),
          revision: p.revision,
          status: p.status,
          legalEntityId: p.legal_entity_id,
          createdAt: p.created_at.toISOString(),
          failedChecks: reviewMeta.failedChecks,
          warnChecks: reviewMeta.warnChecks,
          anomalyChecks: reviewMeta.anomalyChecks,
          unclassifiedLines: reviewMeta.unclassifiedLines,
          duplicateOf: p.duplicate_of,
          costObjectsCount: reviewMeta.costObjectsCount,
          signatureStatus: reviewMeta.signatureStatus,
          singleApprovalOnly: SINGLE_APPROVAL_SET.has(p.command),
          canApprove: decision?.reason === 'ok',
          approvalBlockReason: decision?.reason ?? 'not_eligible',
          selfApproved: decision?.selfApproved ?? false,
          requestedByAgentName: p.agent_name,
        };
      });

      // 9. 7d / 30d KPIs (scoped strictly to this coworker's own modules and installed agents, never Chat-wide kill targets).
      const runFilterSql =
        agentIds.length > 0
          ? sql<boolean>`(r.module = ANY(${runModuleTargets}::text[]) OR r.agent_id = ANY(${agentIds}::uuid[]))`
          : sql<boolean>`r.module = ANY(${runModuleTargets}::text[])`;

      const { rows: runKpiRows } = await sql<{ runs_7d: number; runs_30d: number }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE r.started_at >= pg_catalog.now() - pg_catalog.make_interval(days => 7))::int AS runs_7d,
          pg_catalog.count(*)::int AS runs_30d
        FROM ludy_kernel.ai_run r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.started_at >= pg_catalog.now() - pg_catalog.make_interval(days => 30)
          AND ${runFilterSql}`.execute(ctx.trx);

      const { rows: proposalKpiRows } = await sql<{ decided_7d: number; decided_30d: number }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE p.decided_at >= pg_catalog.now() - pg_catalog.make_interval(days => 7))::int AS decided_7d,
          pg_catalog.count(*)::int AS decided_30d
        FROM ludy_kernel.proposal p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.status IN ('approved', 'executed', 'rejected')
          AND p.decided_at >= pg_catalog.now() - pg_catalog.make_interval(days => 30)
          AND ${proposalMatch}
          AND ${proposalAppFilter}`.execute(ctx.trx);

      let tasksDone7d = 0;
      let tasksDone30d = 0;
      if (positionIds.length > 0) {
        const { rows: taskKpiRows } = await sql<{ done_7d: number; done_30d: number }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE t.done_at >= pg_catalog.now() - pg_catalog.make_interval(days => 7))::int AS done_7d,
            pg_catalog.count(*)::int AS done_30d
          FROM ludy_kernel.task t
          WHERE t.org_id = ${ctx.orgId}::uuid
            AND t.status = 'done'
            AND t.done_at >= pg_catalog.now() - pg_catalog.make_interval(days => 30)
            AND t.assignee_position_id = ANY(${positionIds}::uuid[])`.execute(ctx.trx);
        tasksDone7d = Number(taskKpiRows[0]?.done_7d ?? 0);
        tasksDone30d = Number(taskKpiRows[0]?.done_30d ?? 0);
      }

      // 10. Transparent Activity Audit Log (merged vy_activity_step + proposals + ai_runs + playbook activity).
      const activityItems: AgentProfileActivityItem[] = [];

      const stepNullFallbackConditions = [
        sql<boolean>`(s.subject_type = 'proposal' AND EXISTS (
          SELECT 1 FROM ludy_kernel.proposal p
          WHERE p.org_id = s.org_id
            AND p.id = s.subject_id
            AND ${proposalMatch}
            AND ${proposalAppFilter}
        ))`,
      ];
      if (positionIds.length > 0) {
        stepNullFallbackConditions.push(
          sql<boolean>`(s.subject_type = 'task' AND EXISTS (
            SELECT 1 FROM ludy_kernel.task t
            WHERE t.org_id = s.org_id
              AND t.id = s.subject_id
              AND t.assignee_position_id = ANY(${positionIds}::uuid[])
          ))`,
        );
      }

      const { rows: stepRows } = await sql<{
        id: string;
        subject_type: string;
        subject_id: string;
        kind: string;
        status: string;
        summary: string;
        occurred_at: Date;
      }>`
        SELECT s.id, s.subject_type, s.subject_id, s.kind, s.status, s.summary, s.occurred_at
        FROM ludy_kernel.vy_activity_step s
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND (
            s.coworker_key = ${coworkerKey}
            OR (s.coworker_key IS NULL AND (${sql.join(stepNullFallbackConditions, sql` OR `)}))
          )
        ORDER BY s.occurred_at DESC
        LIMIT 20`.execute(ctx.trx);

      for (const s of stepRows) {
        activityItems.push({
          id: `step:${s.id}`,
          category: 'step',
          kind: s.kind,
          status: s.status,
          summary: s.summary,
          occurredAt: s.occurred_at.toISOString(),
          subjectType: s.subject_type,
          subjectId: s.subject_id,
        });
      }

      const { rows: recentProposalRows } = await sql<{
        id: string;
        kind: string;
        status: string;
        title: string;
        occurred_at: Date;
      }>`
        SELECT p.id, p.kind, p.status, p.title, COALESCE(p.decided_at, p.created_at) AS occurred_at
        FROM ludy_kernel.proposal p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND ${proposalMatch}
          AND ${proposalAppFilter}
        ORDER BY COALESCE(p.decided_at, p.created_at) DESC
        LIMIT 15`.execute(ctx.trx);
      for (const p of recentProposalRows) {
        activityItems.push({
          id: `proposal:${p.id}`,
          category: 'proposal',
          kind: p.kind,
          status: p.status,
          summary: vyLyDraftTitleForRole(p.kind, p.title, ctx.role),
          occurredAt: p.occurred_at.toISOString(),
          subjectType: 'proposal',
          subjectId: p.id,
        });
      }

      const { rows: recentRunRows } = await sql<{
        id: string;
        module: string;
        feature: string | null;
        status: string;
        started_at: Date;
      }>`
        SELECT r.id, r.module, r.feature, r.status, r.started_at
        FROM ludy_kernel.ai_run r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND ${runFilterSql}
        ORDER BY r.started_at DESC
        LIMIT 15`.execute(ctx.trx);
      for (const r of recentRunRows) {
        activityItems.push({
          id: `run:${r.id}`,
          category: 'run',
          kind: r.feature ?? `ai_run.${r.module}`,
          status: r.status,
          summary: r.feature ? `${r.module} (${r.feature})` : r.module,
          occurredAt: r.started_at.toISOString(),
          subjectType: 'ai_run',
          subjectId: r.id,
        });
      }

      if (playbookRow) {
        const playbookActs = await ctx.trx
          .selectFrom('ludy_kernel.activity')
          .select(['id', 'kind', 'summary', 'occurred_at'])
          .where('org_id', '=', ctx.orgId)
          .where('record_type', '=', 'kernel.agent_playbook')
          .where('record_id', '=', playbookRow.id)
          .orderBy('occurred_at', 'desc')
          .limit(10)
          .execute();
        for (const act of playbookActs) {
          activityItems.push({
            id: `playbook:${act.id}`,
            category: 'playbook',
            kind: act.kind,
            status: 'completed',
            summary: act.summary,
            occurredAt: act.occurred_at.toISOString(),
            subjectType: 'kernel.agent_playbook',
            subjectId: playbookRow.id,
          });
        }
      }

      activityItems.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0));
      const trimmedActivity = activityItems.slice(0, ACTIVITY_LIMIT);

      // 11. AI Budget Meter (all roles, aggregated across org + all coworker modules + agent-scoped budgets)
      // & Detailed Budget Rows (owner/admin only).
      const meterCore = await readAiMeterStatus(ctx, meterModule ?? undefined, options.billingSnapshot);
      const { rows: allScopeBudgetRows } = await sql<{
        id: string;
        scope: AgentScope;
        target: string;
        monthly_limit: string;
        warn_percent: number;
        hard_stop: boolean;
        updated_at: Date;
        spent: string;
        percent: number;
      }>`
        SELECT b.id, b.scope, b.target, b.monthly_limit::text AS monthly_limit, b.warn_percent, b.hard_stop, b.updated_at,
               s.spent::text AS spent,
               CASE WHEN b.monthly_limit = 0 THEN 100 ELSE LEAST(pg_catalog.floor(s.spent * 100 / b.monthly_limit), 100000)::int END AS percent
        FROM ludy_kernel.budget_policy b
        CROSS JOIN LATERAL (SELECT ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target) AS spent) s
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (
            b.scope = 'org'
            OR (b.scope = 'module' AND b.target = ANY(${budgetModuleTargets}::text[]))
            OR (b.scope = 'agent' AND b.target = ANY(${agentIds}::text[]))
          )
        ORDER BY b.scope, b.target`.execute(ctx.trx);

      // readAiMeterStatus already evaluated the org scope (including commercial ceiling & deployment defaults).
      // Fold every coworker module budget and agent-scoped budget into the worst-case meter state without exposing amounts.
      const STATE_RANK: Readonly<Record<AgentProfile['meter']['state'], number>> = {
        none: 0,
        ok: 1,
        warn: 2,
        stop: 3,
      };
      let aggState: AgentProfile['meter']['state'] = meterCore.state;
      let aggPercent: number | null = meterCore.percent;
      let aggScope: AgentProfile['meter']['scope'] = meterCore.scope;
      for (const b of allScopeBudgetRows) {
        if (b.scope === 'org') continue;
        const rawPct = Number(b.percent);
        const pct = Math.min(rawPct, 100);
        const rowState: AgentProfile['meter']['state'] =
          rawPct >= 100 && b.hard_stop ? 'stop' : rawPct >= b.warn_percent ? 'warn' : 'ok';
        if (
          STATE_RANK[rowState] > STATE_RANK[aggState] ||
          (STATE_RANK[rowState] === STATE_RANK[aggState] && (aggPercent === null || pct > aggPercent))
        ) {
          aggState = rowState;
          aggPercent = pct;
          aggScope = b.scope;
        }
      }

      const budgets: AgentProfile['budgets'] = isAdmin
        ? allScopeBudgetRows.map((b) => ({
            id: b.id,
            scope: b.scope,
            target: b.target,
            monthlyLimit: b.monthly_limit,
            warnPercent: b.warn_percent,
            hardStop: b.hard_stop,
            spent: b.spent,
            updatedAt: b.updated_at.toISOString(),
            currency: options.aiPriceCurrency ?? null,
          }))
        : null;

      // 12. Aggregate scope, stopState (running / partial / stopped), safe pauseTarget, and live status.
      const primaryAgent = agentRows[0] ?? null;
      const displayName = primaryAgent?.display_name ?? defaultName;

      let wholeOrgScope = agentRows.length === 0;
      const scopedEntityIds = new Set<string>();
      let dailyRunCap = 0;
      let runsToday = 0;
      let maxRisk: AgentRisk | null = null;
      for (const a of agentRows) {
        dailyRunCap += a.daily_run_cap;
        runsToday += runsTodayByAgent.get(a.id) ?? 0;
        if (maxRisk === null || RISK_ORDER[a.max_risk] > RISK_ORDER[maxRisk]) {
          maxRisk = a.max_risk;
        }
        const leScope = a.le_scope ?? ['*'];
        if (leScope.includes('*')) {
          wholeOrgScope = true;
        } else {
          for (const id of leScope) {
            if (visibleEntityMap.has(id)) scopedEntityIds.add(id);
          }
        }
      }
      const legalEntities = wholeOrgScope
        ? visibleEntities.map((e) => ({ id: e.id, name: e.name }))
        : visibleEntities.filter((e) => scopedEntityIds.has(e.id)).map((e) => ({ id: e.id, name: e.name }));

      const activeModuleSet = new Set(activeModules);
      const activeAgents = agentRows.filter((a) => activeModuleSet.has(a.module));
      const orgStopped = killSwitchRows.some((k) => k.scope === 'org');
      const isModuleStopped = (mod: string) =>
        orgStopped || killSwitchRows.some((k) => k.scope === 'module' && killSwitchTargets(mod).includes(k.target));
      const isAgentStopped = (a: (typeof agentRows)[number]) =>
        a.status === 'paused' ||
        isModuleStopped(a.module) ||
        killSwitchRows.some((k) => k.scope === 'agent' && k.target === a.id);

      const stoppedModules = activeModules.filter(isModuleStopped);
      const stoppedAgentCount = activeAgents.filter(isAgentStopped).length;
      const allModulesStopped = activeModules.length > 0 && stoppedModules.length === activeModules.length;
      const allActiveAgentsStopped =
        activeAgents.length > 0 &&
        stoppedAgentCount === activeAgents.length &&
        activeModules.every((m) => activeAgents.some((a) => a.module === m));
      const allStopped = orgStopped || allModulesStopped || allActiveAgentsStopped;
      const anyStopped =
        allStopped || stoppedModules.length > 0 || stoppedAgentCount > 0 || killSwitchRows.length > 0;
      const stopState: AgentProfileStopState = allStopped ? 'stopped' : anyStopped ? 'partial' : 'running';

      // Never fall back silently to an org-wide kill switch from an individual coworker profile.
      let pauseTarget: AgentProfile['pauseTarget'] = null;
      if (!allStopped) {
        const nextUnpausedAgent = activeAgents.find((a) => !isAgentStopped(a));
        if (nextUnpausedAgent) {
          pauseTarget = { scope: 'agent', target: nextUnpausedAgent.id, label: nextUnpausedAgent.display_name };
        } else {
          const nextUnpausedModule = activeModules.find((m) => !isModuleStopped(m));
          if (nextUnpausedModule) {
            pauseTarget = { scope: 'module', target: moduleKillTarget(nextUnpausedModule), label: null };
          }
        }
      }

      let liveStatus: AgentProfileLiveStatus;
      if (entitlementStatus === 'not_hired') {
        liveStatus = 'not_hired';
      } else if (stopState === 'stopped' || entitlementStatus === 'disabled' || entitlementStatus === 'suspended') {
        liveStatus = 'paused';
      } else if (pendingApprovalsCount > 0) {
        liveStatus = 'waiting_approval';
      } else {
        liveStatus = 'active';
      }

      const playbookUpdater = playbookRow?.updated_by ? profiles.get(playbookRow.updated_by) : undefined;

      return {
        aiOn: false,
        coworkerKey,
        defaultName,
        displayName,
        primaryAgentId: primaryAgent?.id ?? null,
        primaryModule,
        meterModule,
        modules,
        reportsToCoordinator: coworkerKey !== 'gm',
        owners: ownerRows.map((o) => {
          const prof = profiles.get(o.user_id);
          return {
            userId: o.user_id,
            displayName: prof?.displayName ?? null,
            email: prof?.email ?? null,
          };
        }),
        entitlementStatus,
        liveStatus,
        stopState,
        pauseTarget,
        canManage: isOwner,
        canPause: isAdmin,
        canEditPlaybook: isAdmin,
        agents: agentRows.map((a) => {
          const rawScope = a.le_scope ?? ['*'];
          const safeScope = rawScope.includes('*') ? ['*'] : rawScope.filter((id) => visibleEntityMap.has(id));
          return {
            id: a.id,
            templateKey: a.template_key,
            displayName: a.display_name,
            status: a.status,
            maxRisk: a.max_risk,
            dailyRunCap: a.daily_run_cap,
            runsToday: runsTodayByAgent.get(a.id) ?? 0,
            positionId: a.position_id,
            positionTitle: a.position_title,
            module: a.module,
            roleKey: a.role_key,
            reportsToPositionId: a.reports_to_position_id,
            reportsToName: a.reports_to_position_id ? (reportsToNameMap.get(a.reports_to_position_id) ?? null) : null,
            leScope: safeScope,
          };
        }),
        killSwitches: killSwitchRows.map((k) => ({
          id: k.id,
          scope: k.scope,
          target: k.target,
          reason: k.reason,
          engagedAt: k.engaged_at.toISOString(),
        })),
        scope: {
          modules,
          legalEntities,
          wholeOrgScope,
          dailyRunCap,
          runsToday,
          maxRisk,
        },
        meter: {
          aiOn: false,
          state: aggState,
          percent: aggPercent,
          scope: aggScope,
          resetAt: meterCore.resetAt,
        },
        budgets,
        playbook: playbookRow
          ? {
              id: playbookRow.id,
              coworkerKey: playbookRow.coworker_key,
              title: playbookRow.title,
              instructions: playbookRow.instructions,
              version: playbookRow.version,
              updatedBy: playbookRow.updated_by,
              updatedByName: playbookUpdater?.displayName ?? playbookUpdater?.email ?? null,
              createdAt: playbookRow.created_at.toISOString(),
              updatedAt: playbookRow.updated_at.toISOString(),
            }
          : null,
        // Gracefully empty until Flows/Routines tables land in a subsequent slice.
        routines: [],
        kpis: {
          pendingApprovalsCount,
          runs7d: Number(runKpiRows[0]?.runs_7d ?? 0),
          runs30d: Number(runKpiRows[0]?.runs_30d ?? 0),
          proposalsDecided7d: Number(proposalKpiRows[0]?.decided_7d ?? 0),
          proposalsDecided30d: Number(proposalKpiRows[0]?.decided_30d ?? 0),
          tasksDone7d,
          tasksDone30d,
        },
        pendingProposals,
        activity: trimmedActivity,
      };
    },
  });
}

// Lightweight tenant-scoped playbook loader for coworker runtime prompt assembly (#13526, Refs #13379).
// Runs inside the caller's tenant context with ludy_kernel.agent_playbook RLS intact (MEMBER_VY_READS stays false).
export const getAgentPlaybook = defineQuery({
  name: 'kernel.agent.playbook.get',
  input: zAgentProfileInput,
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<AgentPlaybookRuntimeView | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.agent_playbook')
      .select(['id', 'coworker_key', 'title', 'instructions', 'version', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', input.coworkerKey)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      coworkerKey: row.coworker_key,
      title: row.title,
      instructions: row.instructions,
      version: row.version,
      updatedAt: row.updated_at.toISOString(),
    };
  },
});

export const agentProfileCommands = [upsertAgentPlaybook];

export function buildAgentProfileQueries(options: AgentProfileQueryOptions = {}) {
  return [buildAgentProfileQuery(options), getAgentPlaybook];
}

export const agentProfileQueries = buildAgentProfileQueries();
