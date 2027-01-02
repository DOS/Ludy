// Agents as org members (ADR-0029 Phase 1, issue #79): positions in an org chart shared with humans, agents that
// hold them, tasks with a checkout lease, and wake-ups that run on the outbox and jobs.
//
// Who may do what:
// - The chart and the agents are managed by humans only: position, holder, template, agent, budget and kill-switch
//   commands declare no agent access, so the runtime refuses every agent actor, and the database refuses any write
//   to those tables made in an agent context (refuse_agent_write).
// - Agents work only through tasks: checkout, comment, status, escalate, delegate. Every write is made under the
//   lease the run holds (fencing token checked here, run checked by the database triggers).
// - The worker starts and finishes runs as the system; an agent enters a context only through a live run.
import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { assertAutomationActor } from './automation-flow-actor.ts';
import {
  TASK_COMMENT_MENTIONS_MAX,
  TASK_DONE_COUNT_READ,
  auditValue,
  defaultCoworkerName,
  parseTaskChecklist,
  serializeTaskChecklist,
  tableWrite,
  vietnamToday,
  vyLyDraftTitleForRole,
  zCheck,
  zFilterAstShape,
  zId,
  zSavedViewSortShape,
  zTaskChecklist,
  zTaskDoneCount,
  zTaskDoneCountInput,
  type AiPriceCurrency,
  type Check,
  type FilterAst,
  type TaskChecklistStep,
  type TaskDoneCount,
} from '@ludy/kernel-contract';
import type { AgentScope, Database, MemberRole, TaskStatus } from '@ludy/db';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type AgentActor,
  type AgentGrant,
  type AgentProgram,
  type CommandContext,
  agentRuntime,
  type QueryContext,
  type Runtime,
} from '@ludy/kernel-runtime';
import { decideAgentApproval, eligibleApprovers, type ActorRef } from './approval.ts';
import { refuseWhileReextracting } from './extraction.ts';
import { kernelManifest } from './manifest.ts';
import { emitProposalDecided } from './proposal-decided.ts';
import { preparedEntity } from './proposal-resubmit.ts';
import {
  DEPLOYMENT_DEFAULT_SETTER,
  commercialCeilingSql,
  extractCommercialAiBudget,
  releaseWaitingFiles,
  resolveBillingSnapshotSafe,
  type BillingSnapshotPort,
} from './ai-budget.ts';
import { cancelMemberVyRuns } from './member-vy.ts';
import { offAppsOf } from './org-apps.ts';
import { memberProfiles } from './profiles.ts';
import { lockChartChanges, rerouteStrandedTasks } from './task-reroute.ts';
import { filterCondition, sortTerms } from './saved-view-filter.ts';
import { taskFields, taskSortColumns } from './task-filter.ts';
import { appendVyActivityStepIfAvailable } from './vy-activity.ts';
import { settleRoutineRunForProposal } from './vy-routines.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const OWNER: readonly MemberRole[] = ['owner'];

// A run lives at most this long; a checkout lease never outlives its run.
export const RUN_MINUTES = 15;
export const LEASE_MINUTES = 10;
// request_depth cap (ADR-0029 section 4; also a CHECK on task.request_depth).
export const MAX_REQUEST_DEPTH = 5;
// Reasons kept on a coalesced wake-up.
const MAX_WAKE_REASONS = 50;

// What the task commands agents run write (CommandDef.writes, #1697): kernel collaboration data, never a contact or
// payment column, so the runtime lets agents run them (P04).
const TASK_TABLES = kernelManifest.tables;
const LEASE_COLUMNS = ['status', 'checkout_run_id', 'lock_expires_at'] as const;
const CHILD_TASK_COLUMNS = ['org_id', 'title', 'description', 'kind', 'assignee_position_id', 'parent_task_id', 'source', 'source_ref', 'created_by_type'] as const;
// requestWakeup's upsert.
const WAKEUP_WRITE = tableWrite(TASK_TABLES, 'ludy_kernel', 'agent_wakeup', ['org_id', 'agent_id', 'reasons', 'request_count', 'tainted', 'request_depth', 'updated_at']);
// What the taint triggers write (task_before_update, task_comment_before_insert): a write to a task marks the run that
// claims it tainted, and a comment marks its task tainted (T18, taint both ways). The runtime checks a command's
// writes per table against its declaration (#1710), so a command that writes a task or a comment declares these too.
const RUN_TAINT_WRITE = tableWrite(TASK_TABLES, 'ludy_kernel', 'ai_run', ['tainted']);
const TASK_TAINT_WRITE = tableWrite(TASK_TABLES, 'ludy_kernel', 'task', ['tainted']);
const VY_ACTIVITY_STEP_WRITE = tableWrite(TASK_TABLES, 'ludy_kernel', 'vy_activity_step', [
  'org_id',
  'subject_type',
  'subject_id',
  'step_order',
  'kind',
  'status',
  'coworker_key',
  'actor_type',
  'actor_id',
  'summary',
  'detail',
  'occurred_at',
]);

const zModule = z.string().regex(/^[a-z][a-z0-9_]*$/).max(50);
const zRoleKey = z.string().regex(/^[a-z][a-z0-9_.]*$/).max(100);
const zJobDescription = z.record(z.string(), z.unknown());
const zAgentRisk = z.enum(['R0', 'R1', 'R2']);
const zScope = z.enum(['org', 'module', 'agent']);
// A non-negative amount with up to 6 decimals, as a decimal string (never a JS number for money).
const zAmount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/);
const zFence = z.union([z.string().regex(/^\d{1,18}$/), z.number().int().nonnegative()]).transform((v) => String(v));
// The legal entities a position's agent works in (#1538): every entity ('*' alone) or some of the org's, by id. A new
// position whose owner names none gets the org's default entity (the database trigger position_le_scope).
const zLeScope = z.union([z.tuple([z.literal('*')]), z.array(zId).min(1).max(50)]);

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

function requireAgent(ctx: QueryContext): AgentGrant {
  if (ctx.actor.type !== 'agent' || !ctx.agent) throw new DomainError('FORBIDDEN', 403, 'Chỉ tác tử AI mới thực hiện được việc này');
  return ctx.agent;
}

type Trx = Transaction<Database>;

async function lockPosition(trx: Trx, orgId: string, id: string) {
  const position = await trx.selectFrom('ludy_kernel.position').selectAll().where('org_id', '=', orgId).where('id', '=', id).forUpdate().executeTakeFirst();
  if (!position) throw new DomainError('POSITION_NOT_FOUND', 404, 'Không tìm thấy vị trí này');
  return position;
}

// A scope the owner names: '*' alone, or entities of the org, each once (the database checks it again,
// POSITION_SCOPE_INVALID). Ids in the text form le_scope compares.
async function checkLeScope(trx: Trx, orgId: string, scope: readonly string[]): Promise<string[]> {
  if (scope.length === 1 && scope[0] === '*') return ['*'];
  const ids = [...new Set(scope.map((id) => id.toLowerCase()))];
  const found = await trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', orgId).where('id', 'in', ids).execute();
  if (ids.length !== scope.length || found.length !== ids.length) {
    throw new DomainError('POSITION_SCOPE_INVALID', 422, 'Phạm vi pháp nhân của vị trí phải là mọi pháp nhân hoặc các pháp nhân của tổ chức này');
  }
  return ids;
}

// Whether a position's scope covers a legal entity.
export function scopeCovers(scope: readonly string[], entityId: string): boolean {
  return scope.includes('*') || scope.includes(entityId.toLowerCase());
}

async function lockAgent(trx: Trx, orgId: string, id: string) {
  const agent = await trx
    .selectFrom('ludy_kernel.agent as a')
    .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
    .selectAll('a')
    .select(['t.role_key as template_role_key', 't.module as template_module'])
    .where('a.org_id', '=', orgId)
    .where('a.id', '=', id)
    .forUpdate('a')
    .executeTakeFirst();
  if (!agent) throw new DomainError('AGENT_NOT_FOUND', 404, 'Không tìm thấy tác tử AI này');
  return agent;
}

// Releases every lease held by the agent's runs and ends its running runs (pause, retire, kill switch).
async function stopAgentRuns(trx: Trx, orgId: string, agentIds: string[], reason: string, now: Date): Promise<number> {
  if (agentIds.length === 0) return 0;
  // The runs of a member's own Vy are hidden from this context by the run policy: a definer ends them, whoever the agent is.
  const memberRuns = await cancelMemberVyRuns({ trx }, { agentIds }, reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_'));
  const runs = await trx
    .selectFrom('ludy_kernel.ai_run')
    .select('id')
    .where('org_id', '=', orgId)
    .where('agent_id', 'in', agentIds)
    .where('status', '=', 'running')
    .execute();
  const runIds = runs.map((r) => r.id);
  if (runIds.length === 0) return memberRuns;
  await trx
    .updateTable('ludy_kernel.task')
    .set({ checkout_run_id: null, lock_expires_at: null })
    .where('org_id', '=', orgId)
    .where('checkout_run_id', 'in', runIds)
    .execute();
  await trx
    .updateTable('ludy_kernel.ai_run')
    .set({ status: 'cancelled', finished_at: now, error: reason })
    .where('org_id', '=', orgId)
    .where('id', 'in', runIds)
    .execute();
  await trx
    .updateTable('ludy_kernel.agent_wakeup')
    .set({ status: 'done', updated_at: now })
    .where('org_id', '=', orgId)
    .where('run_id', 'in', runIds)
    .where('status', '=', 'claimed')
    .execute();
  return runIds.length + memberRuns;
}

// Wakes the active agent holding the position, if any (ADR-0029 section 5). Requests are coalesced per agent: at most
// one pending row, which collects the reasons. The event goes out on every request: the worker's queue keeps at most
// one queued and one active job per agent, so repeats cost nothing, and a pending row whose run was refused earlier
// (daily cap, kill switch, budget) is picked up again. A tainted task makes the wake-up, and so the run that claims
// it, tainted. An agent of a module this deployment does not enable (LUDY_MODULES) keeps its pending request but is
// not woken: no run starts until the module is enabled again, when the sweep finds the request. The same for an app the org switched
// off (ADR-0053, slice e): the task and the pending request are kept, nothing wakes, and no event is lost.
async function requestWakeup(ctx: CommandContext, positionId: string | null, reason: { taskId: string; why: string }, tainted: boolean, depth: number) {
  if (!positionId) return null;
  const holder = await ctx.trx
    .selectFrom('ludy_kernel.position as p')
    .innerJoin('ludy_kernel.agent as a', (j) => j.onRef('a.org_id', '=', 'p.org_id').onRef('a.id', '=', 'p.holder_agent_id'))
    .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
    .select(['a.id', 't.module'])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', positionId)
    .where('p.status', '=', 'active')
    .where('a.status', '=', 'active')
    .executeTakeFirst();
  if (!holder) return null;
  await sql`
    INSERT INTO ludy_kernel.agent_wakeup AS w (org_id, agent_id, reasons, tainted, request_depth)
    VALUES (${ctx.orgId}::uuid, ${holder.id}::uuid, ${JSON.stringify([reason])}::jsonb, ${tainted}, ${depth})
    ON CONFLICT (org_id, agent_id) WHERE status = 'pending' DO UPDATE SET
      reasons = CASE WHEN pg_catalog.jsonb_array_length(w.reasons) >= ${MAX_WAKE_REASONS} THEN w.reasons ELSE w.reasons || EXCLUDED.reasons END,
      request_count = w.request_count + 1,
      tainted = w.tainted OR EXCLUDED.tainted,
      request_depth = GREATEST(w.request_depth, EXCLUDED.request_depth),
      updated_at = pg_catalog.now()`.execute(ctx.trx);
  if (ctx.installed(holder.module) && !(await offAppsOf(ctx.trx, ctx.orgId)).includes(holder.module)) await ctx.emit('kernel.agent.wakeup_requested', { agentId: holder.id });
  return holder.id;
}

// Wakes again the agents (all of the org, or the given ones) whose wake-up is still pending, after a change that may
// let a refused run start: a kill switch released, an agent reactivated or placed, a budget changed.
async function rewakePending(ctx: CommandContext, agentIds?: string[]): Promise<void> {
  if (agentIds && agentIds.length === 0) return;
  let query = ctx.trx
    .selectFrom('ludy_kernel.agent_wakeup as w')
    .innerJoin('ludy_kernel.agent as a', (j) => j.onRef('a.org_id', '=', 'w.org_id').onRef('a.id', '=', 'w.agent_id'))
    .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
    .select(['w.agent_id', 't.module'])
    .where('w.org_id', '=', ctx.orgId)
    .where('w.status', '=', 'pending');
  if (agentIds) query = query.where('w.agent_id', 'in', agentIds);
  const off = await offAppsOf(ctx.trx, ctx.orgId);
  for (const row of await query.execute()) {
    if (ctx.installed(row.module) && !off.includes(row.module)) await ctx.emit('kernel.agent.wakeup_requested', { agentId: row.agent_id });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The chart (owner only, R3: role keys, holders and reporting lines decide what agents may do)
// ---------------------------------------------------------------------------------------------------------------

export const createPosition = defineCommand({
  name: 'kernel.position.create',
  input: z.object({
    title: z.string().trim().min(1).max(200),
    module: zModule,
    roleKey: zRoleKey,
    reportsTo: zId.nullable().optional(),
    jobDescription: zJobDescription.optional(),
    leScope: zLeScope.optional(),
  }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  handler: async (ctx, input) => {
    requireUser(ctx);
    if (input.reportsTo) await lockPosition(ctx.trx, ctx.orgId, input.reportsTo);
    const position = await ctx.trx
      .insertInto('ludy_kernel.position')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        module: input.module,
        role_key: input.roleKey,
        reports_to: input.reportsTo ?? null,
        job_description: JSON.stringify(input.jobDescription ?? {}),
        ...(input.leScope ? { le_scope: await checkLeScope(ctx.trx, ctx.orgId, input.leScope) } : {}),
      })
      .returning(['id', 'le_scope'])
      .executeTakeFirstOrThrow();
    ctx.audit({ position: position.id, role_key: input.roleKey, reports_to: input.reportsTo ?? null, le_scope: position.le_scope });
    await ctx.activity('kernel.position', position.id, 'position.created', `Tạo vị trí ${input.title}`);
    await ctx.emit('kernel.position.created', { positionId: position.id });
    return { positionId: position.id };
  },
});

export const updatePosition = defineCommand({
  name: 'kernel.position.update',
  input: z.object({
    id: zId,
    title: z.string().trim().min(1).max(200).optional(),
    roleKey: zRoleKey.optional(),
    reportsTo: zId.nullable().optional(),
    jobDescription: zJobDescription.optional(),
    status: z.enum(['active', 'paused', 'archived']).optional(),
    leScope: zLeScope.optional(),
  }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  target: (input) => ({ type: 'kernel.position', id: input.id }),
  handler: async (ctx, input) => {
    requireUser(ctx);
    // Before the seat's lock: a change of le_scope re-routes (#1858).
    await lockChartChanges(ctx);
    const before = await lockPosition(ctx.trx, ctx.orgId, input.id);
    const set: Record<string, unknown> = {};
    if (input.title !== undefined) set.title = input.title;
    if (input.roleKey !== undefined) set.role_key = input.roleKey;
    if (input.reportsTo !== undefined) set.reports_to = input.reportsTo;
    if (input.jobDescription !== undefined) set.job_description = JSON.stringify(input.jobDescription);
    if (input.status !== undefined) set.status = input.status;
    // enter_agent_context reads the scope on every entry, so the agent's next command already works in the new one.
    if (input.leScope !== undefined) set.le_scope = await checkLeScope(ctx.trx, ctx.orgId, input.leScope);
    ctx.audit({
      position: input.id,
      previous: { title: before.title, role_key: before.role_key, reports_to: before.reports_to, status: before.status, le_scope: before.le_scope },
      changed: Object.keys(set),
    });
    if (Object.keys(set).length === 0) return { positionId: input.id };
    await ctx.trx.updateTable('ludy_kernel.position').set(set).where('org_id', '=', ctx.orgId).where('id', '=', input.id).execute();
    // A narrower seat scope leaves the agent unable to read some of its open tasks: they go up the chart (#1799).
    if (input.leScope !== undefined) await rerouteStrandedTasks(ctx, [input.id]);
    await ctx.activity('kernel.position', input.id, 'position.updated', `Sửa vị trí ${input.title ?? before.title}`);
    await ctx.emit('kernel.position.updated', { positionId: input.id });
    return { positionId: input.id };
  },
});

const zHolder = z.discriminatedUnion('type', [z.object({ type: z.literal('user'), userId: zId }), z.object({ type: z.literal('agent'), agentId: zId })]).nullable();

// Gives a position to a member or an agent, or vacates it. An agent must be active, hold no other position, and be of
// a template whose role key is the position's. The database releases the leases on the position's tasks.
export const assignPosition = defineCommand({
  name: 'kernel.position.assign',
  input: z.object({ id: zId, holder: zHolder }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  target: (input) => ({ type: 'kernel.position', id: input.id }),
  handler: async (ctx, input) => {
    requireUser(ctx);
    // Before the seat's lock: the new holder's tasks re-route (#1858).
    await lockChartChanges(ctx);
    const position = await lockPosition(ctx.trx, ctx.orgId, input.id);
    let holderUser: string | null = null;
    let holderAgent: string | null = null;
    if (input.holder?.type === 'user') {
      const member = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.holder.userId)
        .executeTakeFirst();
      if (!member) throw new DomainError('MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên này trong tổ chức');
      holderUser = member.user_id;
    } else if (input.holder?.type === 'agent') {
      const agent = await lockAgent(ctx.trx, ctx.orgId, input.holder.agentId);
      if (agent.status !== 'active') throw new DomainError('AGENT_NOT_ACTIVE', 409, 'Tác tử AI này không hoạt động');
      if (agent.template_role_key !== position.role_key) {
        throw new DomainError('AGENT_ROLE_MISMATCH', 422, 'Vai trò của vị trí không khớp với mẫu của tác tử AI');
      }
      const placed = await ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('holder_agent_id', '=', agent.id)
        .where('id', '<>', position.id)
        .executeTakeFirst();
      if (placed) throw new DomainError('AGENT_ALREADY_PLACED', 409, 'Tác tử AI này đang giữ một vị trí khác');
      holderAgent = agent.id;
    }
    ctx.audit({
      position: position.id,
      holder: input.holder,
      previous_holder: position.holder_agent_id
        ? { type: 'agent', agentId: position.holder_agent_id }
        : position.holder_user_id
          ? { type: 'user', userId: position.holder_user_id }
          : null,
    });
    await ctx.trx
      .updateTable('ludy_kernel.position')
      .set({ holder_user_id: holderUser, holder_agent_id: holderAgent })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', position.id)
      .execute();
    // The open tasks the new holder (or the vacant seat's scope) cannot read go up the chart first (#1799).
    await rerouteStrandedTasks(ctx, [position.id]);
    if (holderAgent) {
      // One wake-up for the open tasks, as tainted as the most tainted of them, so the run that takes them over can
      // read every one (an untainted run sees only untainted tasks).
      const open = await ctx.trx
        .selectFrom('ludy_kernel.task')
        .select((eb) => [
          eb.fn.min<string>(sql`id::text`).as('first_id'),
          eb.fn<boolean>('bool_or', ['tainted']).as('tainted'),
          eb.fn.max('request_depth').as('request_depth'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('assignee_position_id', '=', position.id)
        .where('status', 'in', ['todo', 'in_progress'])
        .executeTakeFirst();
      if (open?.first_id) {
        await requestWakeup(ctx, position.id, { taskId: open.first_id, why: 'holder_changed' }, open.tainted === true, Number(open.request_depth ?? 0));
      } else await rewakePending(ctx, [holderAgent]);
    }
    await ctx.activity('kernel.position', position.id, 'position.assigned', `Đổi người giữ vị trí ${position.title}`);
    await ctx.emit('kernel.position.assigned', { positionId: position.id });
    return { positionId: position.id };
  },
});

// Installs a module's agent template: an agent and a position it holds, from the template's data. Refused when this
// deployment does not enable the template's module (LUDY_MODULES, ADR-0031): its program and role keys are not here.
export const installAgentTemplate = defineCommand({
  name: 'kernel.agent.template.install',
  input: z.object({
    templateKey: z.string().min(1).max(100),
    reportsTo: zId.nullable().optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    leScope: zLeScope.optional(),
  }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const template = await ctx.trx.selectFrom('ludy_kernel.agent_template').selectAll().where('key', '=', input.templateKey).executeTakeFirst();
    if (!template) throw new DomainError('TEMPLATE_NOT_FOUND', 404, 'Không có mẫu tác tử AI này');
    // The template of a member's own Vy (ADR-0049) is made by that member's first run, never installed into the chart.
    if (template.key === 'kernel.member_vy') throw new DomainError('TEMPLATE_NOT_FOUND', 404, 'Không có mẫu tác tử AI này');
    if (!ctx.installed(template.module)) {
      throw new DomainError('MODULE_DISABLED', 409, 'Phân hệ của mẫu tác tử AI này chưa được bật', { module: template.module });
    }
    if (input.reportsTo) await lockPosition(ctx.trx, ctx.orgId, input.reportsTo);
    // The module's AI coworker (Vy, Ly, Dy, Uy) names the agent when the installer gives no name (#2410). The screens
    // tell agents apart by name, so a second agent of the same module (two finance templates both give Ly) gets the
    // template's title next to it instead of sharing the name.
    let displayName = input.displayName;
    if (displayName === undefined) {
      const coworker = defaultCoworkerName(template.module);
      const taken = coworker === null ? undefined : await ctx.trx.selectFrom('ludy_kernel.agent').select('id').where('org_id', '=', ctx.orgId).where('display_name', '=', coworker).limit(1).executeTakeFirst();
      displayName = coworker === null ? template.title : taken ? `${coworker} (${template.title})` : coworker;
    }
    const agent = await ctx.trx
      .insertInto('ludy_kernel.agent')
      .values({
        org_id: ctx.orgId,
        template_key: template.key,
        display_name: displayName,
        max_risk: template.max_risk,
        daily_run_cap: template.daily_run_cap,
        created_by: userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const position = await ctx.trx
      .insertInto('ludy_kernel.position')
      .values({
        org_id: ctx.orgId,
        title: template.title,
        module: template.module,
        role_key: template.role_key,
        reports_to: input.reportsTo ?? null,
        holder_agent_id: agent.id,
        job_description: JSON.stringify(template.job_description),
        ...(input.leScope ? { le_scope: await checkLeScope(ctx.trx, ctx.orgId, input.leScope) } : {}),
      })
      .returning(['id', 'le_scope'])
      .executeTakeFirstOrThrow();
    ctx.audit({ template: template.key, agent: agent.id, position: position.id, max_risk: template.max_risk, le_scope: position.le_scope });
    await ctx.activity('kernel.agent', agent.id, 'agent.installed', `Thêm tác tử AI ${template.title}`);
    await ctx.emit('kernel.agent.installed', { agentId: agent.id, positionId: position.id, templateKey: template.key });
    return { agentId: agent.id, positionId: position.id };
  },
});

// Changes an agent's status, max_risk, name or daily run cap. Pausing or retiring stops its runs and releases its
// leases at once; its in-progress tasks wait; retiring also vacates its position.
export const updateAgent = defineCommand({
  name: 'kernel.agent.update',
  input: z.object({
    id: zId,
    status: z.enum(['active', 'paused', 'retired']).optional(),
    maxRisk: zAgentRisk.optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    dailyRunCap: z.number().int().min(1).max(10000).optional(),
  }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  target: (input) => ({ type: 'kernel.agent', id: input.id }),
  handler: async (ctx, input) => {
    requireUser(ctx);
    const agent = await lockAgent(ctx.trx, ctx.orgId, input.id);
    if (agent.status === 'retired' && input.status && input.status !== 'retired') {
      throw new DomainError('AGENT_RETIRED', 409, 'Tác tử AI đã ngừng hẳn, không bật lại được');
    }
    const set: Record<string, unknown> = { updated_at: ctx.now };
    if (input.status !== undefined) set.status = input.status;
    if (input.maxRisk !== undefined) set.max_risk = input.maxRisk;
    if (input.displayName !== undefined) set.display_name = input.displayName;
    if (input.dailyRunCap !== undefined) set.daily_run_cap = input.dailyRunCap;
    ctx.audit({
      agent: agent.id,
      previous: { status: agent.status, max_risk: agent.max_risk, daily_run_cap: agent.daily_run_cap },
      status: input.status ?? agent.status,
      max_risk: input.maxRisk ?? agent.max_risk,
    });
    const stopping = input.status !== undefined && input.status !== 'active' && agent.status === 'active';
    if (stopping) {
      await stopAgentRuns(ctx.trx, ctx.orgId, [agent.id], `agent ${input.status}`, ctx.now);
      const position = await ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('holder_agent_id', '=', agent.id)
        .executeTakeFirst();
      if (position) {
        await ctx.trx
          .updateTable('ludy_kernel.task')
          .set({ status: 'waiting' })
          .where('org_id', '=', ctx.orgId)
          .where('assignee_position_id', '=', position.id)
          .where('status', '=', 'in_progress')
          .execute();
      }
    }
    await ctx.trx.updateTable('ludy_kernel.agent').set(set).where('org_id', '=', ctx.orgId).where('id', '=', agent.id).execute();
    if (input.status === 'retired') {
      await ctx.trx
        .updateTable('ludy_kernel.position')
        .set({ holder_agent_id: null })
        .where('org_id', '=', ctx.orgId)
        .where('holder_agent_id', '=', agent.id)
        .execute();
    }
    if (input.status === 'active' && agent.status !== 'active') await rewakePending(ctx, [agent.id]);
    await ctx.activity('kernel.agent', agent.id, 'agent.updated', `Sửa tác tử AI ${input.displayName ?? agent.display_name}`);
    await ctx.emit('kernel.agent.updated', { agentId: agent.id });
    return { agentId: agent.id };
  },
});

// The canonical target of a scope: '*' for the org, the module id, or the agent id as the database prints it (lowercase),
// so the text comparisons at context entry always match (the tables also refuse any other form).
async function checkScopeTarget(ctx: CommandContext, scope: AgentScope, target: string): Promise<string> {
  if (scope === 'org' ? target !== '*' : scope === 'module' ? !zModule.safeParse(target).success : !zId.safeParse(target).success) {
    throw new DomainError('INVALID_TARGET', 422, 'Phạm vi không hợp lệ');
  }
  if (scope !== 'agent') return target;
  const agent = await ctx.trx.selectFrom('ludy_kernel.agent').select('id').where('org_id', '=', ctx.orgId).where('id', '=', target).executeTakeFirst();
  if (!agent) throw new DomainError('AGENT_NOT_FOUND', 404, 'Không tìm thấy tác tử AI này');
  return agent.id;
}

// Sets the monthly budget of the org, a module or an agent (ai_run cost). A spent hard-stop budget refuses every
// agent context it covers.
export const setAgentBudget = defineCommand({
  name: 'kernel.agent.budget.set',
  input: z.object({ scope: zScope, target: z.string().min(1).max(100), monthlyLimit: zAmount, warnPercent: z.number().int().min(1).max(100).optional(), hardStop: z.boolean().optional() }),
  risk: 'R3',
  // External: a raised budget sends the documents that waited for the model to be read again, and the extract queue reaches the
  // AI endpoint (the egress invariant counts the emitter's side effect, #1653, #2382).
  sideEffect: 'external',
  access: OWNER,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const target = await checkScopeTarget(ctx, input.scope, input.target);
    const row = await ctx.trx
      .insertInto('ludy_kernel.budget_policy')
      .values({
        org_id: ctx.orgId,
        scope: input.scope,
        target,
        monthly_limit: input.monthlyLimit,
        warn_percent: input.warnPercent ?? 80,
        hard_stop: input.hardStop ?? true,
        updated_by: userId,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'scope', 'target']).doUpdateSet((eb) => ({
          monthly_limit: eb.ref('excluded.monthly_limit'),
          warn_percent: eb.ref('excluded.warn_percent'),
          hard_stop: eb.ref('excluded.hard_stop'),
          updated_by: eb.ref('excluded.updated_by'),
          updated_at: ctx.now,
        })),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    await rewakePending(ctx);
    // Documents that waited for the AI budget (#2382) are read again at once when the new limit lets them in.
    const released = await releaseWaitingFiles(ctx);
    ctx.audit({ budget: row.id, scope: input.scope, target, monthly_limit: input.monthlyLimit, hard_stop: input.hardStop ?? true, released_files: released });
    await ctx.activity('kernel.agent', row.id, 'agent.budget_set', `Đặt ngân sách AI (${input.scope} ${target}): ${input.monthlyLimit}`);
    return { budgetId: row.id };
  },
});

// Stops agents at once: every agent of the org, a module or one agent. R1 for owners and admins, so "Stop AI" is
// never behind a second factor; releasing it is R3 and owner only.
export const engageKillSwitch = defineCommand({
  name: 'kernel.agent.kill_switch.engage',
  input: z.object({ scope: zScope, target: z.string().min(1).max(100), reason: z.string().max(500).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const target = await checkScopeTarget(ctx, input.scope, input.target);
    await sql`
      INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
      VALUES (${ctx.orgId}::uuid, ${input.scope}, ${target}, ${input.reason ?? null}, ${userId}::uuid)
      ON CONFLICT (org_id, scope, target) WHERE released_at IS NULL DO NOTHING`.execute(ctx.trx);
    const active = await ctx.trx
      .selectFrom('ludy_kernel.kill_switch')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', input.scope)
      .where('target', '=', target)
      .where('released_at', 'is', null)
      .executeTakeFirstOrThrow();
    let covered = ctx.trx.selectFrom('ludy_kernel.agent as a').select('a.id').where('a.org_id', '=', ctx.orgId);
    if (input.scope === 'agent') covered = covered.where('a.id', '=', target);
    if (input.scope === 'module') {
      covered = covered.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_kernel.position as p')
            .select('p.id')
            .whereRef('p.org_id', '=', 'a.org_id')
            .whereRef('p.holder_agent_id', '=', 'a.id')
            .where('p.module', '=', target),
        ),
      );
    }
    const agents = (await covered.execute()).map((a) => a.id);
    let stopped = await stopAgentRuns(ctx.trx, ctx.orgId, agents, 'kill switch', ctx.now);
    // A module's switch also covers the runs of members' own Vy that are metered under the module (they hold no seat, so no position names it).
    if (input.scope === 'module') stopped += await cancelMemberVyRuns(ctx, { module: target }, 'KILL_SWITCH');
    ctx.audit({ kill_switch: active.id, scope: input.scope, target, stopped_runs: stopped });
    await ctx.activity('kernel.agent', active.id, 'agent.kill_switch_engaged', `Dừng AI (${input.scope} ${target})`);
    return { killSwitchId: active.id, stoppedRuns: stopped };
  },
});

export const releaseKillSwitch = defineCommand({
  name: 'kernel.agent.kill_switch.release',
  input: z.object({ id: zId }),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNER,
  target: (input) => ({ type: 'kernel.kill_switch', id: input.id }),
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const released = await ctx.trx
      .updateTable('ludy_kernel.kill_switch')
      .set({ released_at: ctx.now, released_by: userId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .where('released_at', 'is', null)
      .returning(['scope', 'target'])
      .executeTakeFirst();
    if (!released) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy công tắc dừng AI đang bật');
    ctx.audit({ kill_switch: input.id, scope: released.scope, target: released.target });
    await rewakePending(ctx);
    await ctx.activity('kernel.agent', input.id, 'agent.kill_switch_released', `Bật lại AI (${released.scope} ${released.target})`);
    return { ok: true as const };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------------------------------------------

const zTaskTitle = z.string().trim().min(1).max(300);

// A human gives work to a position (or, with no position, to the owner at the root of the chart).
export const createTask = defineCommand({
  name: 'kernel.task.create',
  input: z.object({
    title: zTaskTitle,
    description: z.string().max(10000).optional(),
    assigneePositionId: zId.nullable(),
    due: z.iso.datetime().optional(),
    checklist: zTaskChecklist.optional(),
    proposalId: zId.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    let sourceRef: Record<string, unknown> | null = null;
    let tainted = false;
    if (input.proposalId !== undefined) {
      // Verify the proposal exists and is visible under caller RLS before linking source_ref (#13279),
      // and inherit its taint flag (including extraction taint) so AI-authored proposals remain tainted.
      const proposal = await ctx.trx
        .selectFrom('ludy_kernel.proposal as p')
        .leftJoin('ludy_kernel.extraction as e', (j) =>
          j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.extraction_id'),
        )
        .select(['p.id', 'p.tainted as proposal_tainted', 'p.extraction_id', 'e.tainted as extraction_tainted'])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.id', '=', input.proposalId)
        .executeTakeFirst();
      if (!proposal) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất liên kết');
      tainted = proposal.proposal_tainted || (proposal.extraction_id !== null ? proposal.extraction_tainted !== false : false);
      sourceRef = { type: 'kernel.proposal', id: proposal.id };
    }
    return insertHumanTask(ctx, {
      title: input.title,
      description: input.description ?? null,
      assigneePositionId: input.assigneePositionId,
      due: input.due ?? null,
      checklist: input.checklist ?? [],
      sourceRef,
      tainted,
    });
  },
});

// A task a person gives, from kernel.task.create or from a module's helper below. source_ref is never the caller's
// input: kernel.task.get attaches the proposal a `kernel.proposal` reference names, so only kernel code chooses it.
function stripSourceRefKeys(sourceRef: unknown, keys: ReadonlySet<string>): Record<string, unknown> | null {
  if (typeof sourceRef !== 'object' || sourceRef === null || Array.isArray(sourceRef)) return null;
  const obj = sourceRef as Record<string, unknown>;
  let stripped = false;
  for (const k of keys) {
    if (k in obj) {
      stripped = true;
      break;
    }
  }
  if (!stripped) return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!keys.has(k)) out[k] = v;
  }
  return out;
}

const SOURCE_COPY_FLAG_KEYS: ReadonlySet<string> = new Set(['noteFromSource', 'titleFromSource']);

async function insertHumanTask(
  ctx: CommandContext,
  input: {
    title: string;
    description: string | null;
    assigneePositionId: string | null;
    due: string | null;
    checklist?: readonly TaskChecklistStep[];
    status?: 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done';
    sourceRef: Record<string, unknown> | null;
    tainted: boolean;
    suppressCreatedEvent?: boolean;
  },
): Promise<{ taskId: string }> {
  if (input.assigneePositionId) {
    const position = await lockPosition(ctx.trx, ctx.orgId, input.assigneePositionId);
    if (position.status === 'archived') throw new DomainError('POSITION_ARCHIVED', 409, 'Vị trí này đã ngừng sử dụng');
  }
  const task = await ctx.trx
    .insertInto('ludy_kernel.task')
    .values({
      org_id: ctx.orgId,
      title: input.title,
      description: input.description,
      assignee_position_id: input.assigneePositionId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      source: 'human',
      source_ref: input.sourceRef === null ? null : JSON.stringify(input.sourceRef),
      created_by_type: 'user',
      due: input.due,
      checklist: serializeTaskChecklist(input.checklist ?? []),
      tainted: input.tainted,
    })
    .returning(['id', 'tainted', 'request_depth'])
    .executeTakeFirstOrThrow();
  if (input.status !== 'done') {
    await requestWakeup(ctx, input.assigneePositionId, { taskId: task.id, why: 'assigned' }, task.tainted, task.request_depth);
  }
  if (!input.suppressCreatedEvent) {
    await ctx.emit('kernel.task.created', { taskId: task.id, positionId: input.assigneePositionId });
  }
  return { taskId: task.id };
}

// A member's own to-do handed over to a position (notes plan docs/plan/notes.md §3.1 and step N5, #1674): the notes
// module runs this inside its notes.todo.hand_over command (ctx.run), so the task and the to-do's change commit
// together, and the task's events and wake-up are the kernel's own. The task takes the text the member confirmed, the
// rules of kernel.task.create (an archived position is refused with POSITION_ARCHIVED) and a `notes.todo` source_ref
// this command sets itself from the to-do's id; the to-do's taint carries over. No RPC route reaches it: the notes
// command reads and locks the to-do under its owner-only row policies first. Called directly it could only name a
// `notes.todo` the kernel attaches nothing to, never a `kernel.proposal`.
export const createTaskFromTodo = defineCommand({
  name: 'kernel.task.create_from_todo',
  input: z.strictObject({
    todoId: zId,
    title: zTaskTitle,
    description: z.string().max(10000).nullable(),
    positionId: zId,
    due: z.iso.datetime().nullable(),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: { type: 'notes.todo', id: input.todoId },
      tainted: input.tainted,
    });
    ctx.audit({ taskId: created.taskId, todoId: input.todoId, positionId: input.positionId });
    return created;
  },
});

// A task made from an action item of a meeting (meetings plan docs/plan/meetings.md section 5.3, issue #2580): the meetings module runs this inside its
// meetings.action_item.accept command (ctx.run), so the task and the item's change commit together. The task takes the title the person confirmed,
// the due date and the seat they picked, the rules of kernel.task.create (an archived seat is refused with POSITION_ARCHIVED) and a `meetings.action_item`
// source_ref this command sets itself from the item's id; `tainted` stays set while the model's text is unedited. The description is always empty: a
// task is read by every member, and the transcript is never copied into it. No RPC route reaches it (the meetings command reads the item, and checks
// that the person may accept it, first).
export const createTaskFromMeeting = defineCommand({
  name: 'kernel.task.create_from_meeting',
  input: z.strictObject({
    itemId: zId,
    title: zTaskTitle,
    positionId: zId,
    due: z.iso.datetime({ offset: true }).nullable(),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: null,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: { type: 'meetings.action_item', id: input.itemId },
      tainted: input.tainted,
    });
    ctx.audit({ taskId: created.taskId, itemId: input.itemId, positionId: input.positionId });
    return created;
  },
});

// A task made from a conversation of the Inbox (conversations plan docs/plan/conversations.md section 4 point 2, issue #3295): the conversation core runs this
// inside its kernel.conversation.follow_up command (ctx.run), after it has read and locked the thread under row-level security, so the task and the thread's
// audit row commit together. The task takes the title the person typed, the seat they picked (none: the owner at the root of the chart, a one-person
// company's default), a due date and a `kernel.conversation` source_ref this command sets itself from the thread's id. The description is always empty and
// the task is not tainted when a person typed the title: a task is read by every member, and neither a customer's words nor a model's text are copied into it by this path.
// It is tainted when the title came from an AI coworker's proposal a person approved (#4148): the follow-up command says so, and the wake-up of the assignee's agent is then tainted too. No RPC
// route reaches it.
export const createTaskFromConversation = defineCommand({
  name: 'kernel.task.create_from_conversation',
  input: z.strictObject({
    conversationId: zId,
    title: zTaskTitle,
    positionId: zId.nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
    // Set only by kernel.conversation.follow_up when it runs under an approved proposal (an AI coworker wrote the title, #4148): the task is then tainted, as a task from a note or a meeting is. Absent: false.
    tainted: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    // The thread must be one the caller may read (row-level security decides): a task linked to a private thread is listed to its readers.
    const thread = await ctx.trx.selectFrom('ludy_kernel.conversation').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.conversationId).executeTakeFirst();
    if (!thread) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: null,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: { type: 'kernel.conversation', id: input.conversationId },
      tainted: input.tainted ?? false,
    });
    ctx.audit({ taskId: created.taskId, conversationId: input.conversationId, positionId: input.positionId });
    return created;
  },
});

// Tasks confirmed from Vy's note proposals (projects plan docs/plan/projects.md step P7, #2598): projects module runs
// this inside its atomic batch confirmation command (ctx.run). Every created task keeps source_ref `notes.note` and
// stays `tainted: true` because its proposed wording started from a private note and a model run (ADR-0029, ADR-0048).
// No RPC route exposes this directly.
export const createTaskFromNote = defineCommand({
  name: 'kernel.task.create_from_note',
  input: z.strictObject({
    noteId: zId,
    title: zTaskTitle,
    positionId: zId.nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: null,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: { type: 'notes.note', id: input.noteId },
      tainted: true,
    });
    ctx.audit({ taskId: created.taskId, noteId: input.noteId, positionId: input.positionId });
    return created;
  },
});

// Tasks confirmed from Vy's note, meeting, or conversation proposals (#2608, ADR-0048, ADR-0049): projects module runs
// this inside its atomic batch confirmation command (ctx.run). Every created task keeps the validated source_ref and
// stays `tainted: true` because its proposed wording started from a caller-readable source and a model run.
// No RPC route exposes this directly.
export const createTaskFromSource = defineCommand({
  name: 'kernel.task.create_from_source',
  input: z.strictObject({
    sourceType: z.enum([
      'notes.note',
      'meetings.meeting',
      'kernel.conversation',
      'messenger.message',
      'crm.rep_mailbox_message',
      'mail.thread',
    ]),
    sourceId: zId,
    channelId: zId.optional(),
    title: zTaskTitle,
    // Optional text for the task's description (the CRM deal update keeps its meeting note here, #6037); absent or null leaves it empty.
    description: z.string().max(10000).nullable().optional(),
    titleFromSource: z.boolean().optional(),
    positionId: zId.nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    if (input.sourceType === 'kernel.conversation') {
      // Re-check conversation RLS so private/direct/restricted threads cannot be linked by a non-reader.
      const thread = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .executeTakeFirst();
      if (!thread) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }
    const hasSourceNote = typeof input.description === 'string' && input.description.length > 0;
    const hasSourceTitle = input.titleFromSource === true;
    const isMessengerMessage = input.sourceType === 'messenger.message';
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description ?? null,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: {
        type: input.sourceType,
        id: input.sourceId,
        ...(isMessengerMessage && input.channelId !== undefined ? { channelId: input.channelId } : {}),
        ...(isMessengerMessage ? { ref: `messenger_message:${input.sourceId}` } : {}),
        ...(hasSourceNote ? { noteFromSource: true } : {}),
        ...(hasSourceTitle ? { titleFromSource: true } : {}),
      },
      tainted: true,
    });
    ctx.audit({
      taskId: created.taskId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      ...(isMessengerMessage && input.channelId !== undefined ? { channelId: input.channelId } : {}),
      positionId: input.positionId,
    });
    return created;
  },
});

// Tasks instantiated from a project template (#2607): projects module calls this via ctx.run inside
// projects.project.create_from_template. Preserves `tainted: true` from AI-proposed tasks stored in custom template
// snapshots while firing the standard kernel.task.created notification. No RPC route exposes this directly.
export const createTaskFromTemplate = defineCommand({
  name: 'kernel.task.create_from_template',
  input: z.strictObject({
    templateId: zId.nullable(),
    title: zTaskTitle,
    description: z.string().max(10000).nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description,
      assigneePositionId: null,
      due: input.due,
      sourceRef: input.templateId ? { type: 'projects.project', id: input.templateId } : null,
      tainted: input.tainted,
    });
    ctx.audit({ taskId: created.taskId, templateId: input.templateId, tainted: input.tainted });
    return created;
  },
});

// Tasks imported from an external tool or file (#11625): projects.project.import invokes this via ctx.run inside
// its atomic transaction. Every imported task is unconditionally marked `tainted: true` because its text originated
// outside Ludy, and audit records IDs/status only (zero PII). Human browser sessions only; zero RPC route exposes this.
export const createTaskFromImport = defineCommand({
  name: 'kernel.task.create_from_import',
  input: z.strictObject({
    title: zTaskTitle,
    description: z.string().max(10000).nullable(),
    assigneePositionId: zId.nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
    checklist: zTaskChecklist.default([]),
    status: z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done']).default('todo'),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    if (
      ctx.actor.type !== 'user' ||
      ctx.actor.mcp !== undefined ||
      ctx.actor.extension !== undefined ||
      ctx.actor.bot !== undefined ||
      ctx.agent !== null ||
      ctx.memberVy !== null ||
      Boolean(ctx.memberBriefing)
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên trình duyệt mới nhập công việc được');
    }
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description,
      assigneePositionId: input.assigneePositionId,
      due: input.due,
      checklist: input.checklist,
      status: input.status,
      // Kernel-owned provenance marker: importedDone marks historically completed tasks so HR
      // completion reports and delivery lead-time analytics never credit import-time timestamps.
      sourceRef:
        input.status === 'done'
          ? { type: 'projects.import', importedDone: true }
          : { type: 'projects.import' },
      tainted: true,
      // Suppress per-task kernel.task.created notifications during bulk migration import so importing
      // up to 200 tasks does not flood assignees or org owners; projects.project.imported summarizes the batch.
      suppressCreatedEvent: true,
    });
    ctx.audit({
      taskId: created.taskId,
      positionId: input.assigneePositionId,
      status: input.status,
      tainted: true,
    });
    return created;
  },
});

// Tasks created when a human converts a public roadmap item into an internal project task (#4399, ADR-0057):
// keeps `tainted: true` and `source_ref` pointing to `projects.roadmap_item`; never copies internal assignees/notes back out.
export const createTaskFromRoadmap = defineCommand({
  name: 'kernel.task.create_from_roadmap',
  input: z.strictObject({
    itemId: zId,
    title: zTaskTitle,
    description: z.string().max(4000).nullable(),
    positionId: zId.nullable(),
    tainted: z.boolean().default(true),
    // Set by the projects convert command when the item has a meeting signal (an org-scoped roadmap_signal row of source type meetings.meeting): the task keeps that meeting origin in source_ref.via, so the
    // Client Portal holds its title back even if the signals change later (an item merge, a deleted signal or item, #6173). The kernel cannot read the projects tables, so it trusts the caller: no RPC route reaches it.
    via: z.literal('meetings.meeting').optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description,
      assigneePositionId: input.positionId,
      due: null,
      sourceRef: { type: 'projects.roadmap_item', id: input.itemId, ...(input.via === undefined ? {} : { via: input.via }) },
      tainted: input.tainted,
    });
    ctx.audit({ taskId: created.taskId, itemId: input.itemId, positionId: input.positionId, tainted: input.tainted, meetingOrigin: input.via !== undefined });
    return created;
  },
});

// Tasks accepted from the Projects Triage Inbox (#4493, ADR-0058): projects.triage.accept invokes this via ctx.run
// before locking ludy_projects.project FOR SHARE (`position -> project` canonical lock order). Re-checks conversation
// RLS when sourceType is `kernel.conversation`. No RPC route exposes this directly.
export const createTaskFromTriage = defineCommand({
  name: 'kernel.task.create_from_triage',
  input: z.strictObject({
    sourceType: z.enum(['projects.roadmap_item', 'kernel.conversation', 'meetings.meeting', 'projects.project_triage_item']),
    sourceId: zId,
    title: zTaskTitle,
    description: z.string().max(10000).nullable(),
    positionId: zId.nullable(),
    due: z.iso.datetime({ offset: true }).nullable(),
    tainted: z.boolean(),
    // For a roadmap item that has a meeting signal, as for kernel.task.create_from_roadmap (#6173): the caller (projects.triage.accept) checks the signal and passes it; no RPC route reaches this.
    via: z.literal('meetings.meeting').optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    if (input.sourceType === 'kernel.conversation') {
      const thread = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .executeTakeFirst();
      if (!thread) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }
    const created = await insertHumanTask(ctx, {
      title: input.title,
      description: input.description,
      assigneePositionId: input.positionId,
      due: input.due,
      sourceRef: { type: input.sourceType, id: input.sourceId, ...(input.via === undefined || input.sourceType !== 'projects.roadmap_item' ? {} : { via: input.via }) },
      tainted: input.tainted,
    });
    ctx.audit({
      taskId: created.taskId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      positionId: input.positionId,
      tainted: input.tainted,
    });
    return created;
  },
});

// Nightly keeping duty (#4399, ADR-0053, ADR-0057): prunes expired/invalidated public roadmap OTP challenges via definer even if Projects is switched off.
export const roadmapOtpCleanup = defineCommand({
  name: 'kernel.projects_roadmap.otp_cleanup',
  input: z.strictObject({
    cutoff: z.iso.datetime({ offset: true }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ deleted: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới dọn mã OTP bảng lộ trình');
    }
    const { rows } = await sql<{ deleted: number }>`
      SELECT ludy_projects.cleanup_roadmap_otp_org(${input.cutoff}::timestamptz) AS deleted`.execute(ctx.trx);
    const deleted = Number(rows[0]?.deleted ?? 0);
    ctx.audit({ deleted });
    return { deleted };
  },
});

// Nightly keeping duty (#5894, ADR-0053, ADR-0062): prunes expired/invalidated client portal OTP challenges via definer even if Projects is switched off.
export const portalOtpCleanup = defineCommand({
  name: 'kernel.projects_portal.otp_cleanup',
  input: z.strictObject({
    cutoff: z.iso.datetime({ offset: true }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ deleted: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới dọn mã OTP cổng khách hàng');
    }
    const { rows } = await sql<{ deleted: number }>`
      SELECT ludy_projects.cleanup_portal_otp_org(${input.cutoff}::timestamptz) AS deleted`.execute(ctx.trx);
    const deleted = Number(rows[0]?.deleted ?? 0);
    ctx.audit({ deleted });
    return { deleted };
  },
});

// Nightly keeping duty (#8344, Wave 17A Slice 2, ADR-0053): prunes expired/invalidated note share link OTP challenges via definer even if Notes is switched off.
export const noteShareOtpCleanup = defineCommand({
  name: 'kernel.notes_share.otp_cleanup',
  input: z.strictObject({
    cutoff: z.iso.datetime({ offset: true }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ deleted: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới dọn mã OTP chia sẻ ghi chú');
    }
    const { rows: noteRows } = await sql<{ deleted: number }>`
      SELECT ludy_notes.cleanup_note_share_otp_org(${input.cutoff}::timestamptz) AS deleted`.execute(ctx.trx);
    const { rows: notebookRows } = await sql<{ deleted: number }>`
      SELECT ludy_notes.cleanup_notebook_share_otp_org(${input.cutoff}::timestamptz) AS deleted`.execute(ctx.trx);
    const deleted = Number(noteRows[0]?.deleted ?? 0) + Number(notebookRows[0]?.deleted ?? 0);
    ctx.audit({ deleted });
    return { deleted };
  },
});

// A person edits a task's title, description, due date or seat (projects plan docs/plan/projects.md step P1, #2588).
// Refused while an agent's run holds a live lease on the task (TASK_CHECKED_OUT), when the new seat is archived
// (POSITION_ARCHIVED) or when the new seat's holder cannot read the task's legal entity (OUTSIDE_LEGAL_ENTITY).
const TASK_TABLE = kernelManifest.tables.ludy_kernel.task;
export const updateTask = defineCommand({
  name: 'kernel.task.update',
  input: z.object({
    id: zId,
    title: zTaskTitle.optional(),
    description: z.string().max(10000).nullable().optional(),
    assigneePositionId: zId.nullable().optional(),
    due: z.iso.datetime().nullable().optional(),
    checklist: zTaskChecklist.optional(),
    expectedRevision: z.number().int().positive().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    requireUser(ctx);
    // Serialize with chart and role changes when moving the task to another seat (#1858).
    if (input.assigneePositionId !== undefined) await lockChartChanges(ctx);
    const before = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
    if (before.checkout_run_id && before.lock_expires_at && before.lock_expires_at.getTime() > ctx.now.getTime()) {
      throw new DomainError('TASK_CHECKED_OUT', 409, 'Việc này đang được xử lý');
    }
    if (input.expectedRevision !== undefined && before.revision !== input.expectedRevision) {
      throw new DomainError(
        'TASK_STALE_REVISION',
        409,
        'Việc này vừa được người khác cập nhật; hãy tải lại để xem bản mới',
        { revision: before.revision },
      );
    }
    const nextPositionId = input.assigneePositionId !== undefined ? input.assigneePositionId : before.assignee_position_id;
    const seatChanged = nextPositionId !== before.assignee_position_id;
    if (seatChanged && nextPositionId !== null) {
      const position = await lockPosition(ctx.trx, ctx.orgId, nextPositionId);
      if (position.status === 'archived') throw new DomainError('POSITION_ARCHIVED', 409, 'Vị trí này đã ngừng sử dụng');
      if (!(await userHolderCovers(ctx.trx, ctx.orgId, position, before.legal_entity_id))) {
        throw new DomainError('OUTSIDE_LEGAL_ENTITY', 422, 'Vị trí nhận việc không được xem pháp nhân của việc này', { rule: 'task_legal_entity' });
      }
    }
    const nextTitle = input.title !== undefined ? input.title : before.title;
    const titleChanged = nextTitle !== before.title;
    const nextDescription = input.description !== undefined ? input.description : before.description;
    const descriptionChanged = nextDescription !== before.description;
    const beforeSourceRef =
      typeof before.source_ref === 'object' && before.source_ref !== null && !Array.isArray(before.source_ref)
        ? (before.source_ref as Record<string, unknown>)
        : null;
    // Once a person edits a task's description or title, the edited field becomes their own text rather than raw meeting copy (#6245, #9313).
    const keysToStrip = new Set<string>();
    if (descriptionChanged && beforeSourceRef?.noteFromSource === true) keysToStrip.add('noteFromSource');
    if (titleChanged && beforeSourceRef?.titleFromSource === true) keysToStrip.add('titleFromSource');
    const clearSourceFlags = keysToStrip.size > 0;
    const nextSourceRef = clearSourceFlags ? stripSourceRefKeys(beforeSourceRef, keysToStrip) : null;
    const nextDue = input.due !== undefined ? input.due : before.due?.toISOString() ?? null;
    const beforeDue = before.due?.toISOString() ?? null;
    const beforeChecklist = parseTaskChecklist(before.checklist);
    const nextChecklist = input.checklist !== undefined ? input.checklist : beforeChecklist;
    const beforeChecklistJson = serializeTaskChecklist(beforeChecklist);
    const nextChecklistJson = serializeTaskChecklist(nextChecklist);
    const changed = [
      ...(nextTitle !== before.title ? ['title'] : []),
      ...(descriptionChanged ? ['description'] : []),
      ...(seatChanged ? ['assigneePositionId'] : []),
      ...(nextDue !== beforeDue ? ['due'] : []),
      ...(beforeChecklistJson !== nextChecklistJson ? ['checklist'] : []),
    ];
    let nextRevision = before.revision;
    if (changed.length > 0) {
      const updated = await ctx.trx
        .updateTable('ludy_kernel.task')
        .set({
          title: nextTitle,
          description: nextDescription,
          assignee_position_id: nextPositionId,
          due: nextDue,
          checklist: nextChecklistJson,
          ...(clearSourceFlags ? { source_ref: JSON.stringify(nextSourceRef) } : {}),
          // A stale lease left after its run expired is cleared when the seat moves.
          ...(seatChanged ? { checkout_run_id: null, lock_expires_at: null } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', before.id)
        .returning(['revision'])
        .executeTakeFirstOrThrow();
      nextRevision = updated.revision;
    }
    if (seatChanged && !['done', 'cancelled'].includes(before.status)) {
      await requestWakeup(ctx, nextPositionId, { taskId: before.id, why: 'assigned' }, before.tainted, before.request_depth);
      await ctx.emit('kernel.task.assigned', { taskId: before.id, positionId: nextPositionId });
    }
    ctx.audit({
      taskId: before.id,
      changed,
      revision: nextRevision,
      title: auditValue(TASK_TABLE, 'title', nextTitle),
      description: auditValue(TASK_TABLE, 'description', nextDescription),
      assigneePositionId: nextPositionId,
      previousAssigneePositionId: before.assignee_position_id,
      due: nextDue,
      checklist: auditValue(TASK_TABLE, 'checklist', nextChecklist.length > 0 ? nextChecklist : null),
    });
    return { taskId: before.id, revision: nextRevision };
  },
});

// The task row an agent's run holds the lease on with this fencing token, locked; refused once the lease was lost
// (expired, taken by another run, or released).
async function requireLease(ctx: CommandContext, taskId: string, fence: string) {
  const agent = requireAgent(ctx);
  const task = await ctx.trx
    .selectFrom('ludy_kernel.task')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', taskId)
    .where('assignee_position_id', '=', agent.positionId)
    .forUpdate()
    .executeTakeFirst();
  if (!task) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
  if (task.checkout_run_id !== agent.runId || task.fence !== fence || !task.lock_expires_at || task.lock_expires_at.getTime() <= ctx.now.getTime()) {
    throw new DomainError('LEASE_LOST', 409, 'Tác tử AI không còn giữ việc này');
  }
  return task;
}

// Claims a task of the agent's own position: free or expired leases only; the fencing token increments.
export const checkoutTask = defineCommand({
  name: 'kernel.task.checkout',
  input: z.object({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: [],
  agent: { roles: 'any', taint: 'propagate' },
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', [...LEASE_COLUMNS, 'fence']), RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    const agent = requireAgent(ctx);
    const { rows: runs } = await sql<{ expires_at: Date }>`
      SELECT expires_at FROM ludy_kernel.ai_run WHERE org_id = ${ctx.orgId}::uuid AND id = ${agent.runId}::uuid`.execute(ctx.trx);
    const runEnds = runs[0]?.expires_at;
    if (!runEnds) throw new DomainError('AGENT_RUN_NOT_LIVE', 403, 'Lượt chạy của tác tử AI đã kết thúc');
    const leaseEnds = new Date(Math.min(runEnds.getTime(), ctx.now.getTime() + LEASE_MINUTES * 60_000));
    const claimed = await ctx.trx
      .updateTable('ludy_kernel.task')
      .set(() => ({
        checkout_run_id: agent.runId,
        lock_expires_at: leaseEnds,
        fence: sql<string>`fence + 1`,
        status: sql<TaskStatus>`CASE WHEN status = 'todo' THEN 'in_progress' ELSE status END`,
      }))
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .where('assignee_position_id', '=', agent.positionId)
      .where('status', 'in', ['todo', 'in_progress', 'waiting'])
      .where((eb) => eb.or([eb('checkout_run_id', 'is', null), eb('lock_expires_at', '<=', sql<Date>`now()`)]))
      .returning(['fence', 'lock_expires_at'])
      .executeTakeFirst();
    if (!claimed) {
      const task = await ctx.trx
        .selectFrom('ludy_kernel.task')
        .select(['status', 'checkout_run_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .where('assignee_position_id', '=', agent.positionId)
        .executeTakeFirst();
      if (!task) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
      if (task.checkout_run_id) throw new DomainError('TASK_CHECKED_OUT', 409, 'Việc này đang được xử lý');
      throw new DomainError('TASK_CLOSED', 409, 'Việc này đã kết thúc hoặc đang chờ người khác');
    }
    ctx.audit({ task: input.id, fence: claimed.fence });
    return { fence: claimed.fence, lockExpiresAt: claimed.lock_expires_at?.toISOString() ?? null };
  },
});

export const commentTask = defineCommand({
  name: 'kernel.task.comment',
  input: z.object({
    id: zId,
    body: z.string().trim().min(1).max(10000),
    fence: zFence.optional(),
    mentionedUserIds: z.array(zId).max(TASK_COMMENT_MENTIONS_MAX).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  agent: { roles: 'any', taint: 'propagate' },
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task_comment', ['org_id', 'task_id', 'body', 'author_type', 'mentioned_user_ids']), TASK_TAINT_WRITE, RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    let mentionedUserIds: string[] = [];
    if (ctx.actor.type === 'agent') {
      if ((input.mentionedUserIds?.length ?? 0) > 0) {
        throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không thể gắn thẻ thành viên qua bình luận');
      }
      if (input.fence === undefined) throw new DomainError('LEASE_LOST', 409, 'Tác tử AI không còn giữ việc này');
      await requireLease(ctx, input.id, input.fence);
    } else {
      requireUser(ctx);
      const task = await ctx.trx.selectFrom('ludy_kernel.task').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.id).executeTakeFirst();
      if (!task) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
      mentionedUserIds = [...new Set(input.mentionedUserIds ?? [])];
      if (mentionedUserIds.length > 0) {
        const orgMembers = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', mentionedUserIds)
          .execute();
        if (orgMembers.length !== mentionedUserIds.length) {
          throw new DomainError('TASK_COMMENT_INVALID_MENTION', 422, 'Một số thành viên được nhắc tên không thuộc tổ chức này');
        }
        if (ctx.installed('projects')) {
          const { rows: eligible } = await sql<{ user_id: string }>`
            SELECT tm.user_id
              FROM ludy_kernel.tenant_member tm
             WHERE tm.org_id = ${ctx.orgId}::uuid
               AND tm.user_id = ANY(${mentionedUserIds}::uuid[])
               AND NOT EXISTS (
                 SELECT 1
                   FROM ludy_projects.project_task pt
                   JOIN ludy_projects.project p
                     ON p.org_id = pt.org_id AND p.id = pt.project_id
                  WHERE pt.org_id = ${ctx.orgId}::uuid
                    AND pt.task_id = ${input.id}::uuid
                    AND p.visibility <> 'org'
                    AND tm.role NOT IN ('owner', 'admin')
                    AND tm.user_id IS DISTINCT FROM p.owner_user_id
                    AND NOT EXISTS (
                      SELECT 1
                        FROM ludy_projects.project_member pm
                       WHERE pm.org_id = p.org_id
                         AND pm.project_id = p.id
                         AND pm.user_id = tm.user_id
                    )
               )`.execute(ctx.trx);
          if (eligible.length !== mentionedUserIds.length) {
            throw new DomainError('TASK_COMMENT_INVALID_MENTION', 422, 'Một số thành viên được nhắc tên không có quyền xem dự án này');
          }
        }
      }
    }
    const comment = await ctx.trx
      .insertInto('ludy_kernel.task_comment')
      .values({
        org_id: ctx.orgId,
        task_id: input.id,
        body: input.body,
        author_type: ctx.actor.type,
        mentioned_user_ids: mentionedUserIds,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (ctx.actor.type === 'user' && mentionedUserIds.length > 0) {
      await ctx.emit('kernel.task.comment_mentioned', {
        taskId: input.id,
        commentId: comment.id,
        mentionedUserIds,
      });
    }
    return { commentId: comment.id };
  },
});

// Statuses an agent may set on a task it holds; every one but in_progress ends its lease.
const AGENT_STATUSES = ['in_progress', 'waiting', 'in_review', 'done'] as const;

export const setTaskStatus = defineCommand({
  name: 'kernel.task.set_status',
  input: z.object({ id: zId, status: z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']), fence: zFence.optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  agent: { roles: 'any', taint: 'propagate' },
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', LEASE_COLUMNS), WAKEUP_WRITE, RUN_TAINT_WRITE, VY_ACTIVITY_STEP_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    const release = input.status !== 'in_progress';
    if (ctx.actor.type === 'agent') {
      if (!(AGENT_STATUSES as readonly string[]).includes(input.status)) throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không được đặt trạng thái này');
      if (input.fence === undefined) throw new DomainError('LEASE_LOST', 409, 'Tác tử AI không còn giữ việc này');
      await requireLease(ctx, input.id, input.fence);
    } else {
      requireUser(ctx);
    }
    const existingTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existingTask) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');

    const updated = await ctx.trx
      .updateTable('ludy_kernel.task')
      .set(release ? { status: input.status, checkout_run_id: null, lock_expires_at: null } : { status: input.status })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['assignee_position_id', 'tainted', 'request_depth'])
      .executeTakeFirst();
    if (!updated) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
    ctx.audit({ task: input.id, status: input.status });
    if (ctx.actor.type === 'user' && existingTask.status !== input.status) {
      const stepKind = input.status === 'done' ? 'completed' : input.status === 'cancelled' ? 'failed' : 'checkpoint';
      const stepStatus =
        input.status === 'done'
          ? 'done'
          : input.status === 'cancelled'
            ? 'failed'
            : input.status === 'waiting' || input.status === 'in_review'
              ? 'needs_attention'
              : 'active';
      const statusSummary =
        input.status === 'done'
          ? 'Hoàn thành công việc'
          : input.status === 'cancelled'
            ? 'Đã hủy công việc'
            : input.status === 'in_progress'
              ? 'Bắt đầu xử lý công việc'
              : input.status === 'in_review'
                ? 'Chuyển sang chờ duyệt'
                : input.status === 'waiting'
                  ? 'Chuyển sang chờ phản hồi'
                  : 'Mở lại công việc';
      await appendVyActivityStepIfAvailable(ctx.trx, {
        orgId: ctx.orgId,
        subjectType: 'task',
        subjectId: input.id,
        kind: stepKind,
        status: stepStatus,
        actorType: 'user',
        actorId: ctx.actor.userId,
        summary: statusSummary,
        detail: { from_status: existingTask.status, to_status: input.status },
      });
    }
    if (ctx.actor.type === 'user' && input.status === 'todo') {
      await requestWakeup(ctx, updated.assignee_position_id, { taskId: input.id, why: 'reopened' }, updated.tainted, updated.request_depth);
    }
    if (
      ctx.installed('projects') &&
      existingTask.status !== input.status &&
      (input.status === 'done' || (existingTask.status === 'done' && input.status !== 'cancelled'))
    ) {
      // Check both org apps_off and Cloud billing entitlements via ctx.appEnabled (#5159, ADR-0053)
      // so unentitled orgs do not fail task transitions with 404 MODULE_OFF or emit held outbox events.
      // Keep the offAppsOf fallback (readable by ludy_tenant) while QueryContext.appEnabled remains optional.
      const projectsEnabled = ctx.appEnabled
        ? await ctx.appEnabled('projects')
        : !(await offAppsOf(ctx.trx, ctx.orgId)).includes('projects');
      if (projectsEnabled) {
        if (ctx.actor.type === 'user') {
          // Run projects.github.outbound_enqueue in-tx (aside via its own declared writes) (#5159).
          await ctx.run('projects.github.outbound_enqueue', {
            taskId: input.id,
            previousStatus: existingTask.status,
            nextStatus: input.status,
          });
        } else {
          // Org-chart agents cannot write ludy_projects.github_sync_delivery directly due to agent_write_guard;
          // emit a kernel-prefixed IDs/codes-only outbox event relayed via projects-github-sweep (egress: 'none') as 'system'.
          await ctx.emit('kernel.task.github_transitioned', {
            taskId: input.id,
            previousStatus: existingTask.status,
            nextStatus: input.status,
          });
        }
      }
    }
    if (existingTask.status !== input.status) {
      await ctx.emit('kernel.task.status_changed', {
        taskId: input.id,
        from: existingTask.status,
        to: input.status,
      });
    }
    return { taskId: input.id, status: input.status };
  },
});

// Internal system-only command used by external integrations (Projects GitHub sync, #5158, ADR-0060) to advance a
// task's status without usurping an active AI agent lease (checkout_run_id IS NOT NULL AND lock_expires_at > ctx.now).
export const syncTaskExternalStatus = defineCommand({
  name: 'kernel.task.sync_external_status',
  input: z.object({
    id: zId,
    status: z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', ['status', 'done_at', 'completed_by', 'revision', 'updated_at'])],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input): Promise<{ taskId: string; status: TaskStatus; applied: boolean; deferred: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đồng bộ được trạng thái từ bên ngoài');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'status', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');

    if (
      existing.checkout_run_id !== null &&
      existing.lock_expires_at !== null &&
      new Date(existing.lock_expires_at).getTime() > ctx.now.getTime()
    ) {
      ctx.audit({ task: input.id, status: existing.status, targetStatus: input.status, deferred: true });
      return { taskId: input.id, status: existing.status as TaskStatus, applied: false, deferred: true };
    }

    if (existing.status === input.status) {
      return { taskId: input.id, status: existing.status as TaskStatus, applied: false, deferred: false };
    }

    await ctx.trx
      .updateTable('ludy_kernel.task')
      .set({ status: input.status })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();

    ctx.audit({ task: input.id, from: existing.status, status: input.status, applied: true });
    return { taskId: input.id, status: input.status as TaskStatus, applied: true, deferred: false };
  },
});

// Whether whoever holds a position reads a legal entity (#1788), so a task of that entity handed to the position can be
// listed and checked out (the RESTRICTIVE le_scope policy on task, #1762). An org-level task (null) is read by everyone.
// The rule is the database's (ludy_kernel.position_reads_legal_entity, which the task trigger applies too): a person
// reads what enter_context seals for them, which an agent limited to some entities cannot work out from the role
// assignments it sees; an agent, and a vacant position, read the position's le_scope.
async function holderCovers(trx: Trx, orgId: string, positionId: string, entityId: string | null): Promise<boolean> {
  if (entityId === null) return true;
  const { rows } = await sql<{ covers: boolean }>`
    SELECT ludy_kernel.position_reads_legal_entity(${orgId}::uuid, ${positionId}::uuid, ${entityId}::uuid) AS covers`.execute(trx);
  return rows[0]?.covers === true;
}

// Same rule as holderCovers for a user command (ludy_app): an agent or a vacant seat reads the position's le_scope;
// a member reads the entity when they are an owner or admin, hold an assignment for that entity or the whole org, or
// hold no assignment at all. Under role_assignment_scope, a caller who can read the task's entity also sees every
// org-wide assignment and every assignment for that entity, so the only uncomputable case is a member who has no
// visible assignment here: if the caller is limited to some entities (`ctx_le_scope` without '*'), that member might
// be limited to another entity only, so a conservative false keeps the task from being handed to someone who cannot read it.
async function userHolderCovers(
  trx: Trx,
  orgId: string,
  position: { holder_user_id: string | null; le_scope: readonly string[] },
  entityId: string | null,
): Promise<boolean> {
  if (entityId === null) return true;
  if (!position.holder_user_id) return scopeCovers(position.le_scope, entityId);
  const { rows } = await sql<{ covers: boolean }>`
    SELECT COALESCE((
      SELECT m.role IN ('owner', 'admin')
          OR EXISTS (
               SELECT 1 FROM ludy_kernel.role_assignment a
               WHERE a.org_id = m.org_id AND a.user_id = m.user_id
                 AND (a.legal_entity_id IS NULL OR a.legal_entity_id = ${entityId}::uuid))
          OR ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
              AND NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id))
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = ${orgId}::uuid AND m.user_id = ${position.holder_user_id}::uuid
    ), false) AS covers`.execute(trx);
  return rows[0]?.covers === true;
}

// Where an escalation goes: the nearest active position up the chart held by a human who reads the task's legal entity
// (#1788), otherwise the owner (null), who reads every entity. The database's own target, which the task trigger
// requires. Phase 1 escalates to humans only: an agent-held supervisor would get work no template program handles
// (ADR-0029, Phase 1 as built).
async function escalationTarget(trx: Trx, orgId: string, positionId: string, entityId: string | null): Promise<string | null> {
  const { rows } = await sql<{ id: string | null }>`
    SELECT ludy_kernel.task_escalation_target(${orgId}::uuid, ${positionId}::uuid, ${entityId}::uuid) AS id`.execute(trx);
  return rows[0]?.id ?? null;
}

async function inSubtree(trx: Trx, orgId: string, root: string, candidate: string): Promise<boolean> {
  const { rows } = await sql<{ found: boolean }>`
    WITH RECURSIVE up (id, depth) AS (
      SELECT p.reports_to, 1 FROM ludy_kernel.position p WHERE p.org_id = ${orgId}::uuid AND p.id = ${candidate}::uuid
      UNION ALL
      SELECT p.reports_to, up.depth + 1 FROM up JOIN ludy_kernel.position p ON p.org_id = ${orgId}::uuid AND p.id = up.id
      WHERE up.id IS NOT NULL AND up.depth < 100
    )
    SELECT EXISTS (SELECT 1 FROM up WHERE up.id = ${root}::uuid) AS found`.execute(trx);
  return rows[0]?.found === true;
}

function depthLimit(): DomainError {
  return new DomainError('DEPTH_LIMIT', 422, `Chuỗi giao việc đã quá ${MAX_REQUEST_DEPTH} bước; cần người xử lý`, { rule: 'request_depth' });
}

// An agent hands a task it holds up the chart: a child task for the escalation target, and its own task waits.
export const escalateTask = defineCommand({
  name: 'kernel.task.escalate',
  input: z.object({ id: zId, fence: zFence, title: zTaskTitle, reason: z.string().trim().min(1).max(10000) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: [],
  agent: { roles: 'any', taint: 'propagate' },
  // The child task and the parent's release.
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', [...CHILD_TASK_COLUMNS, ...LEASE_COLUMNS]), WAKEUP_WRITE, RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    const agent = requireAgent(ctx);
    const parent = await requireLease(ctx, input.id, input.fence);
    if (parent.request_depth >= MAX_REQUEST_DEPTH) throw depthLimit();
    const target = await escalationTarget(ctx.trx, ctx.orgId, agent.positionId, parent.legal_entity_id);
    const child = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: input.reason,
        kind: 'escalation',
        assignee_position_id: target,
        parent_task_id: parent.id,
        source: parent.source,
        source_ref: parent.source_ref === null ? null : JSON.stringify(stripSourceRefKeys(parent.source_ref, SOURCE_COPY_FLAG_KEYS) ?? parent.source_ref),
        created_by_type: 'agent',
      })
      .returning(['id', 'tainted', 'request_depth'])
      .executeTakeFirstOrThrow();
    await ctx.trx
      .updateTable('ludy_kernel.task')
      .set({ status: 'waiting', checkout_run_id: null, lock_expires_at: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parent.id)
      .execute();
    await requestWakeup(ctx, target, { taskId: child.id, why: 'escalated' }, child.tainted, child.request_depth);
    ctx.audit({ task: parent.id, escalated_to: target, child: child.id, request_depth: child.request_depth, tainted: child.tainted });
    await ctx.emit('kernel.task.escalated', { taskId: child.id, parentTaskId: parent.id });
    return { taskId: child.id, assigneePositionId: target };
  },
});

// An agent gives part of a task it holds to a position in its own subtree (never up or sideways).
export const delegateTask = defineCommand({
  name: 'kernel.task.delegate',
  input: z.object({ id: zId, fence: zFence, assigneePositionId: zId, title: zTaskTitle, description: z.string().max(10000).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: [],
  agent: { roles: 'any', taint: 'propagate' },
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', CHILD_TASK_COLUMNS), WAKEUP_WRITE, RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    const agent = requireAgent(ctx);
    const parent = await requireLease(ctx, input.id, input.fence);
    if (input.assigneePositionId === agent.positionId || !(await inSubtree(ctx.trx, ctx.orgId, agent.positionId, input.assigneePositionId))) {
      throw new DomainError('OUTSIDE_SUBTREE', 403, 'Tác tử AI chỉ giao việc cho vị trí cấp dưới của mình', { rule: 'delegation_subtree' });
    }
    // Read without a row lock: the run already holds the task, and chart commands lock positions before tasks.
    const target = await ctx.trx
      .selectFrom('ludy_kernel.position')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assigneePositionId)
      .executeTakeFirst();
    if (target?.status === 'archived') throw new DomainError('POSITION_ARCHIVED', 409, 'Vị trí này đã ngừng sử dụng');
    // The child takes the parent's legal entity (#1762): a holder who cannot read it would never see the task (#1788).
    // The task trigger refuses it too (AGENT_DELEGATION_SUBTREE); this says why.
    if (!(await holderCovers(ctx.trx, ctx.orgId, input.assigneePositionId, parent.legal_entity_id))) {
      throw new DomainError('OUTSIDE_LEGAL_ENTITY', 422, 'Vị trí nhận việc không được xem pháp nhân của việc này', { rule: 'delegation_legal_entity' });
    }
    if (parent.request_depth >= MAX_REQUEST_DEPTH) throw depthLimit();
    const child = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: input.description ?? null,
        kind: 'delegation',
        assignee_position_id: input.assigneePositionId,
        parent_task_id: parent.id,
        source: parent.source,
        source_ref: parent.source_ref === null ? null : JSON.stringify(stripSourceRefKeys(parent.source_ref, SOURCE_COPY_FLAG_KEYS) ?? parent.source_ref),
        created_by_type: 'agent',
      })
      .returning(['id', 'tainted', 'request_depth'])
      .executeTakeFirstOrThrow();
    await requestWakeup(ctx, input.assigneePositionId, { taskId: child.id, why: 'delegated' }, child.tainted, child.request_depth);
    ctx.audit({ task: parent.id, delegated_to: input.assigneePositionId, child: child.id, request_depth: child.request_depth });
    await ctx.emit('kernel.task.delegated', { taskId: child.id, parentTaskId: parent.id });
    return { taskId: child.id };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Wake-ups and runs (system, in the worker)
// ---------------------------------------------------------------------------------------------------------------

const zProposalRef = z.object({ type: z.literal('kernel.proposal'), id: zId });
const zNestedFlowProposalRef = z.object({
  type: z.literal('kernel.automation_flow'),
  flowId: zId,
  flowRunId: zId,
  ref: zProposalRef,
});

// Resolve either a direct { type: 'kernel.proposal', id } ref or a Flow-created nested
// { type: 'kernel.automation_flow', ref: { type: 'kernel.proposal', id } } ref (#14146).
export function extractTaskProposalRefId(sourceRef: unknown): string | null {
  const direct = zProposalRef.safeParse(sourceRef);
  if (direct.success) return direct.data.id;
  const nested = zNestedFlowProposalRef.safeParse(sourceRef);
  if (nested.success) return nested.data.ref.id;
  return null;
}

const zChecksPayload = z.object({ checks: z.array(zCheck).max(50) });

// Inbox triage: a subscribed event creates a task for every active agent position whose template subscribes to it,
// and wakes the agent. The event is read from the outbox in the database, never taken from the job payload. Agents
// of a module this deployment does not enable get no task. kernel.proposal.created makes a proposal_review task; any
// other subscribed event (a module's, such as social.post.submitted, #799) makes a general task from the agent_task
// its emitting command wrote into the payload: a title, what it is about and whether it is tainted (taint is the
// default when the event does not say).
const zAgentTask = z.object({
  agent_task: z.object({ title: z.string().trim().min(1).max(300), ref: z.object({ type: z.string().regex(/^[a-z][a-z0-9_.]{1,99}$/), id: zId }), tainted: z.boolean().optional() }),
});
export const dispatchAgentEvent = defineCommand({
  name: 'kernel.agent.dispatch_event',
  input: z.object({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['id', 'type', 'payload'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event) return { tasks: 0 };
    if (event.type !== 'kernel.proposal.created') return dispatchModuleEvent(ctx, event);
    const proposalId = z.object({ proposalId: zId }).safeParse(event.payload);
    if (!proposalId.success) return { tasks: 0 };
    const proposal = await ctx.trx
      .selectFrom('ludy_kernel.proposal as p')
      .leftJoin('ludy_kernel.extraction as e', (j) => j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.extraction_id'))
      .select(['p.id', 'p.title', 'p.status', 'p.extraction_id', 'p.requested_by_agent', 'p.tainted as proposal_tainted', 'p.legal_entity_id', 'e.tainted'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.id', '=', proposalId.data.proposalId)
      .executeTakeFirst();
    if (!proposal || proposal.status !== 'pending') return { tasks: 0 };
    // Content read from a file is tainted; a missing extraction row is treated as tainted too.
    const tainted = proposal.proposal_tainted || (proposal.extraction_id !== null ? proposal.tainted !== false : false);
    const seats = await ctx.trx
      .selectFrom('ludy_kernel.agent as a')
      .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
      .innerJoin('ludy_kernel.position as p', (j) => j.onRef('p.org_id', '=', 'a.org_id').onRef('p.holder_agent_id', '=', 'a.id'))
      .select(['p.id as position_id', 't.module', 'a.id as agent_id', 'p.le_scope'])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.status', '=', 'active')
      .where('p.status', '=', 'active')
      .where(sql<boolean>`t.subscribes @> ARRAY[${event.type}]::text[]`)
      .execute();
    let created = 0;
    // The agent that asked for the proposal never reviews it (its own causal chain, ADR-0029 section 6), and an agent
    // whose position's scope leaves out the proposal's legal entity gets no task (#1538): it could not read the
    // proposal, and the task's title would name it.
    for (const seat of seats.filter(
      (s) => ctx.installed(s.module) && s.agent_id !== proposal.requested_by_agent && scopeCovers(s.le_scope, proposal.legal_entity_id),
    )) {
      const task = await ctx.trx
        .insertInto('ludy_kernel.task')
        .values({
          org_id: ctx.orgId,
          // Not the proposal's title, which names its content (#1538): the task opens the proposal, which le_scope
          // guards. The task takes the proposal's legal entity from its source_ref (trigger task_legal_entity, #1762).
          title: 'Rà soát đề xuất chờ duyệt',
          kind: 'proposal_review',
          assignee_position_id: seat.position_id,
          source: 'event',
          source_ref: JSON.stringify({ type: 'kernel.proposal', id: proposal.id }),
          source_event_id: event.id,
          created_by_type: 'system',
          tainted,
        })
        .onConflict((oc) => oc.columns(['org_id', 'source_event_id', 'assignee_position_id']).where('source_event_id', 'is not', null).doNothing())
        .returning(['id', 'tainted', 'request_depth'])
        .executeTakeFirst();
      if (!task) continue;
      created += 1;
      await requestWakeup(ctx, seat.position_id, { taskId: task.id, why: 'event' }, task.tainted, task.request_depth);
    }
    ctx.audit({ event: event.id, type: event.type, tasks: created });
    return { tasks: created };
  },
});

async function dispatchModuleEvent(ctx: CommandContext, event: { id: string; type: string; payload: unknown }): Promise<{ tasks: number }> {
  const parsed = zAgentTask.safeParse(event.payload);
  if (!parsed.success) return { tasks: 0 };
  const { title, ref } = parsed.data.agent_task;
  const tainted = parsed.data.agent_task.tainted ?? true;
  const seats = await ctx.trx
    .selectFrom('ludy_kernel.agent as a')
    .innerJoin('ludy_kernel.agent_template as t', 't.key', 'a.template_key')
    .innerJoin('ludy_kernel.position as p', (j) => j.onRef('p.org_id', '=', 'a.org_id').onRef('p.holder_agent_id', '=', 'a.id'))
    .select(['p.id as position_id', 't.module'])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.status', '=', 'active')
    .where('p.status', '=', 'active')
    .where(sql<boolean>`t.subscribes @> ARRAY[${event.type}]::text[]`)
    .execute();
  let created = 0;
  // Only the agents of the module the event is about: a template cannot be fed another module's records.
  // The event, too, must be the template's own module's: a template subscribed to another module's event gets nothing.
  for (const seat of seats.filter((s) => ctx.installed(s.module) && ref.type.startsWith(`${s.module}.`) && event.type.startsWith(`${s.module}.`))) {
    const task = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title,
        kind: 'general',
        assignee_position_id: seat.position_id,
        source: 'event',
        source_ref: JSON.stringify(ref),
        source_event_id: event.id,
        created_by_type: 'system',
        tainted,
      })
      .onConflict((oc) => oc.columns(['org_id', 'source_event_id', 'assignee_position_id']).where('source_event_id', 'is not', null).doNothing())
      .returning(['id', 'tainted', 'request_depth'])
      .executeTakeFirst();
    if (!task) continue;
    created += 1;
    await requestWakeup(ctx, seat.position_id, { taskId: task.id, why: 'event' }, task.tainted, task.request_depth);
  }
  ctx.audit({ event: event.id, type: event.type, tasks: created });
  return { tasks: created };
}

export type RunStartResult =
  | { runId: string; templateKey: string; tainted: boolean }
  | { runId: null; reason: 'not_runnable' | 'module_disabled' | 'kill_switch' | 'budget' | 'daily_cap' | 'busy' | 'idle' };

// Starts a run for an agent with pending wake-ups: one running run per agent (the agent row lock here, a unique index
// in the database), within its daily run cap, budgets and kill switches. Runs past their expiry are closed first and
// their leases released. The run is tainted when any wake-up it claims is.
const buildStartAgentRun = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: 'kernel.agent.run.start',
    input: z.object({ agentId: zId }),
    risk: 'R1',
    sideEffect: 'internal',
    access: 'system',
    target: (input) => ({ type: 'kernel.agent', id: input.agentId }),
    handler: async (ctx, input): Promise<RunStartResult> => {
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring the agent row lock.
      const snapshot = await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId);
      const commercial = extractCommercialAiBudget(snapshot);
      const agent = await lockAgent(ctx.trx, ctx.orgId, input.agentId);
    const position = await ctx.trx
      .selectFrom('ludy_kernel.position')
      .select(['id', 'module', 'role_key'])
      .where('org_id', '=', ctx.orgId)
      .where('holder_agent_id', '=', agent.id)
      .where('status', '=', 'active')
      .executeTakeFirst();
    const done = (reason: Exclude<RunStartResult, { runId: string }>['reason']): RunStartResult => {
      ctx.audit({ agent: agent.id, started: false, reason });
      return { runId: null, reason };
    };
    if (agent.status !== 'active' || !position || position.role_key !== agent.template_role_key) return done('not_runnable');
    if (!ctx.installed(agent.template_module) || (await offAppsOf(ctx.trx, ctx.orgId)).includes(agent.template_module)) return done('module_disabled');
    if (snapshot.kind === 'fresh' && commercial !== null) {
      await ctx.trx
        .updateTable('ludy_kernel.budget_policy')
        .set({ hard_stop: false, updated_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('scope', '=', 'org')
        .where('target', '=', '*')
        .where('updated_by', '=', DEPLOYMENT_DEFAULT_SETTER)
        .where('hard_stop', '=', true)
        .execute();
    }
    const { rows: gates } = await sql<{ killed: boolean; spent: boolean; today: number }>`
      SELECT
        EXISTS (SELECT 1 FROM ludy_kernel.kill_switch k WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${position.module}) OR (k.scope = 'agent' AND k.target = ${agent.id})))
          OR ludy_kernel.global_kill_switch_on('ai') AS killed,
        ${
          commercial !== null
            ? sql`(
                EXISTS (
                  SELECT 1 FROM ludy_kernel.budget_policy b
                  WHERE b.org_id = ${ctx.orgId}::uuid AND b.hard_stop
                    AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
                    AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${position.module}) OR (b.scope = 'agent' AND b.target = ${agent.id}::text))
                    AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                      + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
                )
                OR (
                  ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
                  + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
                  >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercial)}
                )
              )`
            : sql`(
                ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${position.module}, ${agent.id}::uuid)
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.budget_policy b
                  WHERE b.org_id = ${ctx.orgId}::uuid
                    AND b.scope = 'org'
                    AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid
                    AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                      + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
                )
              )`
        } AS spent,
        (SELECT count(*)::int FROM ludy_kernel.ai_run r WHERE r.org_id = ${ctx.orgId}::uuid AND r.agent_id = ${agent.id}::uuid
           AND r.started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh') AS today`.execute(ctx.trx);
    const gate = gates[0];
    if (gate?.killed) return done('kill_switch');
    if (gate?.spent) return done('budget');
    if ((gate?.today ?? 0) >= agent.daily_run_cap) return done('daily_cap');

    // Close runs that outlived their expiry (a crashed worker): release their leases, finish their wake-ups.
    const stale = await ctx.trx
      .selectFrom('ludy_kernel.ai_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('agent_id', '=', agent.id)
      .where('status', '=', 'running')
      .where('expires_at', '<=', sql<Date>`now()`)
      .execute();
    if (stale.length > 0) {
      const ids = stale.map((r) => r.id);
      await ctx.trx.updateTable('ludy_kernel.task').set({ checkout_run_id: null, lock_expires_at: null }).where('org_id', '=', ctx.orgId).where('checkout_run_id', 'in', ids).execute();
      await ctx.trx.updateTable('ludy_kernel.ai_run').set({ status: 'expired', finished_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', 'in', ids).execute();
      await ctx.trx.updateTable('ludy_kernel.agent_wakeup').set({ status: 'done', updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('run_id', 'in', ids).where('status', '=', 'claimed').execute();
    }
    const live = await ctx.trx
      .selectFrom('ludy_kernel.ai_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('agent_id', '=', agent.id)
      .where('status', '=', 'running')
      .executeTakeFirst();
    if (live) return done('busy');
    const pending = await ctx.trx
      .selectFrom('ludy_kernel.agent_wakeup')
      .select(['id', 'tainted', 'request_depth'])
      .where('org_id', '=', ctx.orgId)
      .where('agent_id', '=', agent.id)
      .where('status', '=', 'pending')
      .forUpdate()
      .execute();
    if (pending.length === 0) return done('idle');
    const tainted = pending.some((w) => w.tainted);
    const depth = Math.max(...pending.map((w) => w.request_depth));
    const run = await ctx.trx
      .insertInto('ludy_kernel.ai_run')
      .values({
        org_id: ctx.orgId,
        agent_id: agent.id,
        module: position.module,
        tainted,
        request_depth: depth,
        expires_at: sql<Date>`now() + make_interval(mins => ${RUN_MINUTES})`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.trx
      .updateTable('ludy_kernel.agent_wakeup')
      .set({ status: 'claimed', run_id: run.id, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', pending.map((w) => w.id))
      .execute();
    ctx.audit({ agent: agent.id, started: true, run: run.id, tainted, wakeups: pending.length });
    return { runId: run.id, templateKey: agent.template_key, tainted };
  },
  });
export const startAgentRun = buildStartAgentRun();

// Ends a run: its leases are released and its wake-ups done; a wake-up that arrived meanwhile wakes the agent again.
export const finishAgentRun = defineCommand({
  name: 'kernel.agent.run.finish',
  input: z.object({ runId: zId, outcome: z.enum(['succeeded', 'failed']), error: z.string().max(1000).nullable().optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.ai_run', id: input.runId }),
  handler: async (ctx, input) => {
    const run = await ctx.trx
      .updateTable('ludy_kernel.ai_run')
      .set({ status: input.outcome, finished_at: ctx.now, error: input.error ?? null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .where('status', '=', 'running')
      .returning('agent_id')
      .executeTakeFirst();
    const checkedOutTasks = await ctx.trx
      .updateTable('ludy_kernel.task')
      .set({ checkout_run_id: null, lock_expires_at: null })
      .where('org_id', '=', ctx.orgId)
      .where('checkout_run_id', '=', input.runId)
      .returning('id')
      .execute();
    await ctx.trx.updateTable('ludy_kernel.agent_wakeup').set({ status: 'done', updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('run_id', '=', input.runId).where('status', '=', 'claimed').execute();
    if (!run) return { finished: false };
    if (checkedOutTasks.length > 0) {
      const failed = input.outcome === 'failed';
      for (const task of checkedOutTasks) {
        await appendVyActivityStepIfAvailable(ctx.trx, {
          orgId: ctx.orgId,
          subjectType: 'task',
          subjectId: task.id,
          kind: failed ? 'failed' : 'tool_run',
          status: failed ? 'failed' : 'done',
          actorType: 'system',
          summary: failed ? 'Lượt xử lý AI gặp lỗi' : 'Hoàn tất lượt xử lý',
          detail: { run_id: input.runId, outcome: input.outcome },
        });
      }
    }
    // A request that came in during the run wakes the agent again, unless its app is off for the org or the deployment (rewakePending).
    if (run.agent_id) await rewakePending(ctx, [run.agent_id]);
    ctx.audit({ run: input.runId, outcome: input.outcome });
    return { finished: true };
  },
});

const AGENT_SYSTEM = { type: 'system', component: 'kernel.agent' } as const;

// One wake-up job (the worker's agent queue): start a run, run the template's program as the agent, finish the run.
// The program acts only through the runtime as the agent, so every write meets the agent rules above.
export async function runAgentWake(
  deps: { runtime: Runtime; programs: Readonly<Record<string, AgentProgram>> },
  orgId: string,
  agentId: string,
): Promise<RunStartResult & { outcome?: 'succeeded' | 'failed' }> {
  const started = await deps.runtime.execute<RunStartResult>('kernel.agent.run.start', { agentId }, { actor: AGENT_SYSTEM, orgId });
  if (started.runId === null) return started;
  const actor: AgentActor = { type: 'agent', agentId, runId: started.runId };
  let outcome: 'succeeded' | 'failed' = 'succeeded';
  let error: string | null = null;
  try {
    const program = Object.hasOwn(deps.programs, started.templateKey) ? deps.programs[started.templateKey] : undefined;
    if (!program) throw new DomainError('AGENT_PROGRAM_MISSING', 500, `No program for ${started.templateKey}`);
    // The program gets only a facade bound to this run's agent actor, never the Runtime.
    await program(agentRuntime(deps.runtime, orgId, actor));
  } catch (e) {
    outcome = 'failed';
    // Codes only: messages can quote tainted content.
    error = e instanceof DomainError ? e.code : 'INTERNAL';
  }
  await deps.runtime.execute('kernel.agent.run.finish', { runId: started.runId, outcome, error }, { actor: AGENT_SYSTEM, orgId });
  return { ...started, outcome };
}

// ---------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------

// The chart: positions with their holders, the agents, and the kill switches that are on. Positions without
// reports_to report to the owners, who are the root.
export const chartGet = defineQuery({
  name: 'kernel.chart.get',
  input: z.object({}),
  access: ALL,
  handler: async (ctx) => {
    const positions = await ctx.trx
      .selectFrom('ludy_kernel.position as p')
      .leftJoin('ludy_kernel.agent as a', (j) => j.onRef('a.org_id', '=', 'p.org_id').onRef('a.id', '=', 'p.holder_agent_id'))
      .select([
        'p.id',
        'p.title',
        'p.module',
        'p.role_key',
        'p.reports_to',
        'p.status',
        'p.job_description',
        'p.holder_user_id',
        'p.holder_agent_id',
        'p.le_scope',
        'a.display_name as agent_name',
        'a.status as agent_status',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .orderBy('p.created_at')
      .execute();
    // A position's legal entities name only those the reader may see (the legal entities' scope policy keeps the
    // others out of this read), so a member limited to some entities learns no other entity's id (#1763).
    const visible = new Set(
      (await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).execute()).map((e) => e.id),
    );
    const agents = await ctx.trx
      .selectFrom('ludy_kernel.agent')
      .select(['id', 'template_key', 'display_name', 'status', 'max_risk', 'daily_run_cap'])
      .where('org_id', '=', ctx.orgId)
      // A member's own Vy (ADR-0049) is no part of the org's chart or its counts.
      .where('kind', '=', 'org_chart')
      .orderBy('created_at')
      .execute();
    const owners = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('role', '=', 'owner')
      .orderBy('created_at')
      .execute();
    // Names and emails of members come from the control plane through the definer (plan §3.6).
    const profiles = await memberProfiles(ctx.trx, [...owners.map((o) => o.user_id), ...positions.flatMap((p) => (p.holder_user_id ? [p.holder_user_id] : []))]);
    const killSwitches = await ctx.trx
      .selectFrom('ludy_kernel.kill_switch')
      .select(['id', 'scope', 'target', 'reason', 'engaged_at'])
      .where('org_id', '=', ctx.orgId)
      .where('released_at', 'is', null)
      .execute();
    return {
      root: owners.map((o) => ({ userId: o.user_id, email: profiles.get(o.user_id)?.email ?? null, displayName: profiles.get(o.user_id)?.displayName ?? null })),
      positions: positions.map((p) => ({
        id: p.id,
        title: p.title,
        module: p.module,
        roleKey: p.role_key,
        reportsTo: p.reports_to,
        status: p.status,
        jobDescription: p.job_description,
        leScope: p.le_scope.includes('*') ? ['*'] : p.le_scope.filter((id) => visible.has(id)),
        holder: p.holder_agent_id
          ? { type: 'agent' as const, agentId: p.holder_agent_id, name: p.agent_name, status: p.agent_status, ai: true }
          : p.holder_user_id
            ? { type: 'user' as const, userId: p.holder_user_id, email: profiles.get(p.holder_user_id)?.email ?? null, displayName: profiles.get(p.holder_user_id)?.displayName ?? null, ai: false }
            : null,
      })),
      agents: agents.map((a) => ({ id: a.id, templateKey: a.template_key, displayName: a.display_name, status: a.status, maxRisk: a.max_risk, dailyRunCap: a.daily_run_cap })),
      killSwitches: killSwitches.map((k) => ({ id: k.id, scope: k.scope, target: k.target, reason: k.reason, engagedAt: k.engaged_at.toISOString() })),
    };
  },
});

const zTaskStatus = z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']);

const FLOW_REDACTED_SOURCE_REF_KEYS: ReadonlySet<string> = new Set(['triggerActorUserId']);

function taskView(t: {
  id: string;
  title: string;
  kind: string;
  status: string;
  assignee_position_id: string | null;
  parent_task_id: string | null;
  source: string;
  source_ref: unknown;
  request_depth: number;
  tainted: boolean;
  created_by_type: string;
  due: Date | null;
  checklist: unknown;
  revision: number;
  created_at: Date;
}) {
  const isFlowTask =
    typeof t.source_ref === 'object' &&
    t.source_ref !== null &&
    !Array.isArray(t.source_ref) &&
    (t.source_ref as Record<string, unknown>).type === 'kernel.automation_flow';
  const sourceRef = isFlowTask
    ? (stripSourceRefKeys(t.source_ref, FLOW_REDACTED_SOURCE_REF_KEYS) ?? t.source_ref)
    : t.source_ref;
  return {
    id: t.id,
    title: t.title,
    kind: t.kind,
    status: t.status,
    assigneePositionId: t.assignee_position_id,
    parentTaskId: t.parent_task_id,
    source: t.source,
    sourceRef,
    requestDepth: t.request_depth,
    tainted: t.tainted,
    createdByType: t.created_by_type,
    due: t.due?.toISOString() ?? null,
    checklist: parseTaskChecklist(t.checklist),
    revision: t.revision,
    createdAt: t.created_at.toISOString(),
  };
}

// At most this many tasks per list: the oldest first for an agent (its work queue), the newest first for a person.
export const TASK_LIST_LIMIT = 200;

// Tasks of the org; an agent sees only its own position's tasks, and an untainted run only untainted ones (tainted
// content never reaches a run that would write it untainted; a tainted task wakes the agent with a tainted run). mine:
// the positions the user holds, plus the root tasks for an owner.
export const taskList = defineQuery({
  name: 'kernel.task.list',
  input: z.object({
    positionId: zId.optional(),
    mine: z.boolean().optional(),
    status: z.array(zTaskStatus).max(6).optional(),
    filters: zFilterAstShape.optional(),
    sort: zSavedViewSortShape.nullable().optional(),
  }),
  access: ALL,
  agent: { roles: 'any' },
  handler: async (ctx, input) => {
    const order = ctx.agent ? 'asc' : 'desc';
    let query = ctx.trx
      .selectFrom('ludy_kernel.task as t')
      .selectAll('t')
      .where('t.org_id', '=', ctx.orgId)
      .limit(TASK_LIST_LIMIT);
    if (ctx.agent) {
      query = query.where('t.assignee_position_id', '=', ctx.agent.positionId);
      if (!ctx.agent.tainted) query = query.where('t.tainted', '=', false);
    } else if (input.positionId) {
      query = query.where('t.assignee_position_id', '=', input.positionId);
    } else if (input.mine && ctx.actor.type === 'user') {
      const userId = ctx.actor.userId;
      const isOwner = ctx.role === 'owner';
      query = query.where((eb) =>
        eb.or([
          eb(
            't.assignee_position_id',
            'in',
            eb.selectFrom('ludy_kernel.position').select('id').where('org_id', '=', ctx.orgId).where('holder_user_id', '=', userId),
          ),
          ...(isOwner ? [eb('t.assignee_position_id', 'is', null)] : []),
        ]),
      );
    }
    if (input.status && input.status.length > 0) query = query.where('t.status', 'in', input.status);
    if (input.filters !== undefined) {
      const now = new Date();
      const me = ctx.actor.type === 'user' ? ctx.actor.userId : null;
      query = query.where(
        filterCondition('kernel.task', input.filters as FilterAst, taskFields({ isOwner: ctx.role === 'owner' }), {
          me,
          today: vietnamToday(now),
          now,
        }),
      );
    }
    if (input.sort !== undefined && input.sort !== null) {
      const terms = sortTerms('kernel.task', input.sort, taskSortColumns(), sql`t.id`, { field: 'created', dir: order });
      for (const term of terms) query = query.orderBy(term);
    } else {
      query = query.orderBy('t.created_at', order).orderBy('t.id', order);
    }
    return { tasks: (await query.execute()).map(taskView) };
  },
});

// Count of tasks on the member's own seats completed (`done_at`) in a Vietnam calendar window [from, to], inclusive.
// Runs in the caller's transaction so task RLS (`tenant_scope`, `le_scope`, `private_project_scope`) applies.
export const taskDoneCount = defineQuery({
  name: TASK_DONE_COUNT_READ,
  input: zTaskDoneCountInput,
  access: ALL,
  handler: async (ctx, input): Promise<TaskDoneCount> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const userId = ctx.actor.userId;
    const isOwner = ctx.role === 'owner';
    const row = await ctx.trx
      .selectFrom('ludy_kernel.task as t')
      .select(sql<string>`pg_catalog.count(*)::text`.as('count'))
      .where('t.org_id', '=', ctx.orgId)
      .where('t.status', '=', 'done')
      .where('t.done_at', 'is not', null)
      .where(sql<boolean>`t.done_at >= (${input.from}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`)
      .where(sql<boolean>`t.done_at < ((${input.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`)
      .where((eb) =>
        eb.or([
          eb(
            't.assignee_position_id',
            'in',
            eb.selectFrom('ludy_kernel.position').select('id').where('org_id', '=', ctx.orgId).where('holder_user_id', '=', userId),
          ),
          ...(isOwner ? [eb('t.assignee_position_id', 'is', null)] : []),
        ]),
      )
      .executeTakeFirstOrThrow();
    return zTaskDoneCount.parse({ count: Number(row.count) });
  },
});

// One task with its comments and, for a proposal review, what the proposal's deterministic checks found. Agents read
// as in kernel.task.list: their own position's tasks, and untainted runs untainted tasks only.
export const taskGet = defineQuery({
  name: 'kernel.task.get',
  input: z.object({ id: zId }),
  access: ALL,
  agent: { roles: 'any' },
  handler: async (ctx, input) => {
    let query = ctx.trx.selectFrom('ludy_kernel.task').selectAll().where('org_id', '=', ctx.orgId).where('id', '=', input.id);
    if (ctx.agent) {
      query = query.where('assignee_position_id', '=', ctx.agent.positionId);
      if (!ctx.agent.tainted) query = query.where('tainted', '=', false);
    }
    const task = await query.executeTakeFirst();
    if (!task) throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc này');
    const comments = await ctx.trx
      .selectFrom('ludy_kernel.task_comment')
      .select(['id', 'body', 'author_type', 'author_id', 'tainted', 'mentioned_user_ids', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('task_id', '=', task.id)
      .orderBy('created_at')
      .limit(200)
      .execute();
    // checks: null when the payload carries no readable checks (never an empty list, which would read as "all clear").
    let proposal: { id: string; title: string; status: string; checks: Check[] | null } | null = null;
    const proposalId = extractTaskProposalRefId(task.source_ref);
    if (proposalId) {
      let proposalQuery = ctx.trx
        .selectFrom('ludy_kernel.proposal as p')
        .leftJoin('ludy_kernel.extraction as e', (j) => j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.extraction_id'))
        .select([
          'p.id',
          'p.kind',
          'p.title',
          'p.status',
          'p.payload',
          'p.tainted as proposal_tainted',
          'p.extraction_id',
          'e.tainted as extraction_tainted',
        ])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.id', '=', proposalId);
      // Match the task's legal entity when entity-scoped so a flow task in entity A cannot
      // resolve a proposal from entity B even for org-wide readers (#14146).
      if (task.legal_entity_id !== null) {
        proposalQuery = proposalQuery.where('p.legal_entity_id', '=', task.legal_entity_id);
      }
      const row = await proposalQuery.executeTakeFirst();
      if (row) {
        // Untainted agent runs must not receive tainted proposal content even when linked via an untainted flow task (#14146).
        const proposalTainted = row.proposal_tainted || (row.extraction_id !== null ? row.extraction_tainted !== false : false);
        if (!ctx.agent || ctx.agent.tainted || !proposalTainted) {
          const payload = zChecksPayload.safeParse(row.payload);
          proposal = { id: row.id, title: vyLyDraftTitleForRole(row.kind, row.title, ctx.role), status: row.status, checks: payload.success ? payload.data.checks : null };
        }
      }
    }
    return {
      task: { ...taskView(task), description: task.description, fence: task.fence, checkedOut: task.checkout_run_id !== null },
      comments: comments.map((c) => ({
        id: c.id,
        body: c.body,
        authorType: c.author_type,
        authorId: c.author_id,
        tainted: c.tainted,
        mentionedUserIds: c.mentioned_user_ids,
        createdAt: c.created_at.toISOString(),
      })),
      proposal,
    };
  },
});

// The agent templates modules declare, and whether this deployment enables each one's module (LUDY_MODULES,
// ADR-0031): installing a template of a module that is off is refused with MODULE_DISABLED.
export const templateList = defineQuery({
  name: 'kernel.agent.templates.list',
  input: z.object({}),
  access: ALL,
  handler: async (ctx) => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.agent_template')
      .select(['key', 'module', 'title', 'role_key', 'max_risk', 'daily_run_cap', 'job_description'])
      // The template of a member's own Vy (ADR-0049) is no part of the chart's catalog.
      .where('key', '<>', 'kernel.member_vy')
      .orderBy('key')
      .execute();
    return {
      templates: rows.map((t) => ({
        key: t.key,
        module: t.module,
        title: t.title,
        roleKey: t.role_key,
        maxRisk: t.max_risk,
        dailyRunCap: t.daily_run_cap,
        jobDescription: t.job_description,
        moduleEnabled: ctx.installed(t.module),
      })),
    };
  },
});

// The monthly AI budgets with what this month's model calls they cover cost so far (the month in Asia/Ho_Chi_Minh, read
// through ludy_kernel.ai_budget_spent as the run gate and the meter read it). Amounts are decimal strings. Owners and admins: costs are management data.
export function buildBudgetListQuery(aiPriceCurrency: AiPriceCurrency | null = null) {
  return defineQuery({
    name: 'kernel.agent.budgets.list',
    input: z.object({}),
    access: ['owner', 'admin'],
    handler: async (ctx) => {
      const { rows } = await sql<{
        id: string;
        scope: AgentScope;
        target: string;
        monthly_limit: string;
        warn_percent: number;
        hard_stop: boolean;
        updated_at: Date;
        spent: string;
      }>`
        SELECT b.id, b.scope, b.target, b.monthly_limit::text AS monthly_limit, b.warn_percent, b.hard_stop, b.updated_at,
          ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)::text AS spent
        FROM ludy_kernel.budget_policy b
        WHERE b.org_id = ${ctx.orgId}::uuid
        ORDER BY b.scope, b.target`.execute(ctx.trx);
      return {
        budgets: rows.map((b) => ({
          id: b.id,
          scope: b.scope,
          target: b.target,
          monthlyLimit: b.monthly_limit,
          warnPercent: b.warn_percent,
          hardStop: b.hard_stop,
          spent: b.spent,
          updatedAt: b.updated_at.toISOString(),
          currency: aiPriceCurrency,
        })),
      };
    },
  });
}

export const budgetList = buildBudgetListQuery();

// ---------------------------------------------------------------------------------------------------------------
// Agent proposals and approvals (ADR-0029 section 6, issue #260)
// ---------------------------------------------------------------------------------------------------------------
// An agent never writes a proposal: its command, under the lease of the task it works on, records the request (or its
// approval) as an outbox event, and a system command in the worker acts on it after checking everything again from
// the database. The event carries ids and what the agent's run prepared, never a decision.

// What a preparer builds. Only the command and the payload travel: the proposal's kind comes from the command and its
// title from the kernel (#435), so nothing the agent's run supplies is rendered as the proposal's label. A preparer
// may still return a kind and a title (the human path uses them); they are dropped here.
// legalEntityId: the entity the preparer named (preparedEntity), carried to the worker that creates the proposal.
const zPrepared = z.object({ command: z.string().min(1).max(200), payload: z.record(z.string(), z.unknown()), legalEntityId: zId.optional() });
// The request carries ids and codes only (#1949, ADR-0017 section 1): an event outlives every erasure, in the outbox and
// its archive, and a draft names a party. The draft waits on the task (pending_draft) under draftId until the worker
// creates the proposal from it. A request emitted before the switch carried the draft itself and is still read.
const zProposalRequested = z.union([
  z.object({ agentId: zId, runId: zId, taskId: zId, preparer: z.string().min(1).max(200), command: z.string().min(1).max(200), draftId: zId, legalEntityId: zId.optional() }),
  z.object({ agentId: zId, runId: zId, taskId: zId, preparer: z.string().min(1).max(200), draft: zPrepared }),
]);
const zPendingDraft = zPrepared.extend({ id: zId });
const zProposalApproved = z.object({ agentId: zId, runId: zId, taskId: zId, proposalId: zId, revision: z.number().int().positive() });

// The largest draft payload an agent's request carries (UTF-8 bytes of its JSON), checked when it is recorded and
// again when the proposal is created.
export const MAX_DRAFT_PAYLOAD_BYTES = 64 * 1024;

function payloadTooLarge(payload: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_DRAFT_PAYLOAD_BYTES;
}

// Asks for a proposal instead of running R2 or R3 work (P05, P06): the preparer (an R0 module command the agent's role
// key may run, so it writes nothing) builds it in the agent's run, and the task waits for the review. The event carries
// what it built: the worker never runs the preparer again, so nothing the agent names runs as the system. The proposal
// carries the run's and the task's taint.
export const proposeFromTask = defineCommand({
  name: 'kernel.task.propose',
  input: z.object({ id: zId, fence: zFence, preparer: z.string().min(1).max(200), input: z.record(z.string(), z.unknown()) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: [],
  agent: { roles: 'any', taint: 'propagate' },
  // The preparer it runs declares its own.
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', [...LEASE_COLUMNS, 'pending_draft']), RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.task', id: input.id }),
  handler: async (ctx, input) => {
    const agent = requireAgent(ctx);
    const task = await requireLease(ctx, input.id, input.fence);
    // Read-only preparers only. It runs as the agent: it must declare agent access for its role key (the runtime
    // checks it).
    if (ctx.command(input.preparer)?.risk !== 'R0') throw new DomainError('NOT_PROPOSABLE', 422, 'Việc này không tạo được đề xuất', { preparer: input.preparer });
    const draft = zPrepared.safeParse(await ctx.run(input.preparer, input.input));
    const info = draft.success ? ctx.command(draft.data.command) : null;
    if (!draft.success || !info || info.access !== 'proposal') {
      throw new DomainError('NOT_PROPOSABLE', 422, 'Việc này không tạo được đề xuất', { preparer: input.preparer });
    }
    if (payloadTooLarge(draft.data.payload)) {
      throw new DomainError('NOT_PROPOSABLE', 422, 'Đề xuất quá lớn', { preparer: input.preparer, reason: 'payload_too_large' });
    }
    // The draft waits on the task; the event names it (#1949). A later request on the task replaces it, and the worker
    // then finds an older request's draft gone.
    const entity = preparedEntity(draft.data);
    const draftId = randomUUID();
    const pending: z.infer<typeof zPendingDraft> = { id: draftId, command: draft.data.command, payload: draft.data.payload, ...(entity ? { legalEntityId: entity } : {}) };
    await ctx.emit('kernel.agent.proposal_requested', {
      agentId: agent.agentId,
      runId: agent.runId,
      taskId: task.id,
      preparer: input.preparer,
      command: draft.data.command,
      draftId,
      ...(entity ? { legalEntityId: entity } : {}),
    } satisfies z.infer<typeof zProposalRequested>);
    await ctx.trx
      .updateTable('ludy_kernel.task')
      .set({ status: 'waiting', checkout_run_id: null, lock_expires_at: null, pending_draft: JSON.stringify(pending) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', task.id)
      .execute();
    ctx.audit({ task: task.id, preparer: input.preparer, proposal_command: info.name, risk: info.risk, draft: draftId });
    return { requested: true as const, command: info.name };
  },
});

// Records an agent's approval of the proposal its review task is about. R1 without taint propagation, so the runtime
// refuses a tainted run (P03). Only from the review task the dispatch created for its position (system, kind
// 'proposal_review'), never a delegated or escalated copy. The decision is checked here and again by the worker
// before anything executes.
export const approveFromTask = defineCommand({
  name: 'kernel.task.approve_proposal',
  input: z.object({ id: zId, fence: zFence, proposalId: zId, revision: z.number().int().positive() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: [],
  agent: { roles: 'any' },
  writes: [tableWrite(TASK_TABLES, 'ludy_kernel', 'task', LEASE_COLUMNS), RUN_TAINT_WRITE],
  target: (input) => ({ type: 'kernel.proposal', id: input.proposalId }),
  handler: async (ctx, input) => {
    const agent = requireAgent(ctx);
    const task = await requireLease(ctx, input.id, input.fence);
    const ref = zProposalRef.safeParse(task.source_ref);
    if (!ref.success || ref.data.id !== input.proposalId || task.kind !== 'proposal_review' || task.created_by_type !== 'system') {
      throw new DomainError('PROPOSAL_NOT_TASK', 422, 'Việc này không phải để duyệt đề xuất đó');
    }
    const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').selectAll().where('org_id', '=', ctx.orgId).where('id', '=', input.proposalId).executeTakeFirst();
    if (!proposal) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    const decision = await decideAgentApproval(ctx.trx, ctx.orgId, agent, proposal, ctx.command(proposal.command), input.revision);
    if (decision.reason !== 'ok') {
      throw new DomainError('AGENT_NOT_ELIGIBLE', 403, 'Tác tử AI không được duyệt đề xuất này; cần người duyệt', { rule: decision.rule, reason: decision.reason });
    }
    await ctx.emit('kernel.agent.proposal_approved', {
      agentId: agent.agentId,
      runId: agent.runId,
      taskId: task.id,
      proposalId: proposal.id,
      revision: input.revision,
    } satisfies z.infer<typeof zProposalApproved>);
    await ctx.trx
      .updateTable('ludy_kernel.task')
      .set({ status: 'done', checkout_run_id: null, lock_expires_at: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', task.id)
      .execute();
    ctx.audit({ task: task.id, proposal: proposal.id, revision: input.revision });
    return { recorded: true as const };
  },
});

interface AgentEvent<T> {
  id: string;
  data: T;
  commandId: string | null;
  createdAt: Date;
}

async function outboxEvent<T>(ctx: CommandContext, eventId: string, type: string, schema: z.ZodType<T>): Promise<AgentEvent<T> | null> {
  const event = await ctx.trx
    .selectFrom('ludy_kernel.outbox_event')
    .select(['id', 'type', 'payload', 'command_id', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', eventId)
    .executeTakeFirst();
  if (!event || event.type !== type) return null;
  const parsed = schema.safeParse(event.payload);
  return parsed.success ? { id: event.id, data: parsed.data, commandId: event.command_id, createdAt: event.created_at } : null;
}

// Whether the event was emitted by a successful run of `command` by the agent it names, in the run it names, about
// `target` and the task it names, with `detail` in the audit row (#435): the event's command_id is that command's
// audit row. The database stamps an agent's audit rows with the agent and the run of the sealed context
// (agent_write_guard), so the payload cannot name another agent, run or task, and an event that any other command
// emitted, or that was written outside emit(), binds to nothing.
async function emittedBy(
  trx: Trx,
  orgId: string,
  event: AgentEvent<{ agentId: string; runId: string; taskId: string }>,
  command: string,
  target: { type: string; id: string },
  detail: Record<string, unknown>,
  // The audit row must hold no `draft` (#1949): a request of the old shape binds only to a propose made before the switch.
  withoutDraft = false,
): Promise<boolean> {
  if (!event.commandId) return false;
  // The audit row and the event come from one transaction, so they carry the same now(): the time index finds it.
  const { rows } = await sql<{ bound: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.outbox_event e
      JOIN ludy_kernel.audit_event a ON a.org_id = e.org_id AND a.occurred_at = e.created_at AND a.command_id = e.command_id
      WHERE e.org_id = ${orgId}::uuid AND e.id = ${event.id}::uuid AND a.command = ${command} AND a.outcome = 'ok'
        AND a.actor_type = 'agent' AND a.actor_id = ${event.data.agentId}::uuid AND a.detail ->> 'agentRun' = ${event.data.runId}
        AND a.target_type = ${target.type} AND a.target_id = ${target.id}::uuid
        AND a.detail ->> 'task' = ${event.data.taskId}
        AND a.detail @> ${JSON.stringify(detail)}::jsonb
        AND (NOT ${withoutDraft} OR NOT a.detail ? 'draft')
    ) AS bound`.execute(trx);
  return rows[0]?.bound === true;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

// The users who created tasks in the chain up from a task: authors of what the agent proposes (P10: the creator chain
// of a task counts as authors), and whether the chain started from a human (otherwise P07, an untrusted trigger).
// For system-created Ludy Flow tasks (where task_before_insert sets created_by_type = 'system' and clears
// created_by_id), recover every verified human flow author, enabling actor, and triggering user from the trusted
// automation_flow / automation_flow_run / outbox_event lineage plus system-stamped source_ref fallback.
async function taskChain(trx: Trx, orgId: string, taskId: string): Promise<{ users: string[]; humanRoot: boolean }> {
  const { rows } = await sql<{
    created_by_type: string;
    created_by_id: string | null;
    source: string;
    source_ref: unknown;
    parent_task_id: string | null;
  }>`
    WITH RECURSIVE chain (id, created_by_type, created_by_id, source, source_ref, parent_task_id, depth) AS (
      SELECT t.id, t.created_by_type, t.created_by_id, t.source, t.source_ref, t.parent_task_id, 0
      FROM ludy_kernel.task t WHERE t.org_id = ${orgId}::uuid AND t.id = ${taskId}::uuid
      UNION ALL
      SELECT t.id, t.created_by_type, t.created_by_id, t.source, t.source_ref, t.parent_task_id, c.depth + 1
      FROM chain c JOIN ludy_kernel.task t ON t.org_id = ${orgId}::uuid AND t.id = c.parent_task_id
      WHERE c.depth < 20
    )
    SELECT created_by_type, created_by_id, source, source_ref, parent_task_id FROM chain ORDER BY depth`.execute(trx);

  const userIds = new Set<string>();
  const flowIds = new Set<string>();
  const flowRunIds = new Set<string>();

  for (const r of rows) {
    if (r.created_by_type === 'user' && r.created_by_id) {
      userIds.add(r.created_by_id);
      continue;
    }
    if (
      r.created_by_type === 'system' &&
      r.source_ref &&
      typeof r.source_ref === 'object' &&
      !Array.isArray(r.source_ref)
    ) {
      const ref = r.source_ref as Record<string, unknown>;
      if (ref.type === 'kernel.automation_flow') {
        if (isUuidString(ref.flowId)) flowIds.add(ref.flowId);
        if (isUuidString(ref.flowRunId)) flowRunIds.add(ref.flowRunId);
        if (isUuidString(ref.actingUserId)) userIds.add(ref.actingUserId);
        if (isUuidString(ref.triggerActorUserId)) userIds.add(ref.triggerActorUserId);
      }
    }
  }

  if (flowRunIds.size > 0) {
    const runIdList = [...flowRunIds];
    const { rows: runLineage } = await sql<{
      flow_id: string;
      acting_user_id: string;
      trigger_event_id: string;
      causation_root_event_id: string;
    }>`
      WITH RECURSIVE rchain (id, flow_id, acting_user_id, trigger_event_id, causation_root_event_id, causation_parent_run_id, depth) AS (
        SELECT r.id, r.flow_id, r.acting_user_id, r.trigger_event_id, r.causation_root_event_id, r.causation_parent_run_id, 0
        FROM ludy_kernel.automation_flow_run r
        WHERE r.org_id = ${orgId}::uuid AND r.id = ANY(${runIdList}::uuid[])
        UNION ALL
        SELECT p.id, p.flow_id, p.acting_user_id, p.trigger_event_id, p.causation_root_event_id, p.causation_parent_run_id, rc.depth + 1
        FROM rchain rc
        JOIN ludy_kernel.automation_flow_run p ON p.org_id = ${orgId}::uuid AND p.id = rc.causation_parent_run_id
        WHERE rc.depth < 5
      )
      SELECT flow_id, acting_user_id, trigger_event_id, causation_root_event_id FROM rchain`.execute(trx);

    const triggerEventIds = new Set<string>();
    for (const rl of runLineage) {
      flowIds.add(rl.flow_id);
      userIds.add(rl.acting_user_id);
      triggerEventIds.add(rl.trigger_event_id);
      triggerEventIds.add(rl.causation_root_event_id);
    }

    if (triggerEventIds.size > 0) {
      const eventRows = await trx
        .selectFrom('ludy_kernel.outbox_event')
        .select('actor_id')
        .where('org_id', '=', orgId)
        .where('id', 'in', [...triggerEventIds])
        .where('actor_type', '=', 'user')
        .where('actor_id', 'is not', null)
        .execute();
      for (const ev of eventRows) {
        if (ev.actor_id) userIds.add(ev.actor_id);
      }
    }
  }

  if (flowIds.size > 0) {
    const flows = await trx
      .selectFrom('ludy_kernel.automation_flow')
      .select(['created_by', 'updated_by', 'enabled_by', 'logic_author_ids'])
      .where('org_id', '=', orgId)
      .where('id', 'in', [...flowIds])
      .execute();
    for (const f of flows) {
      if (f.created_by) userIds.add(f.created_by);
      if (f.updated_by) userIds.add(f.updated_by);
      if (f.enabled_by) userIds.add(f.enabled_by);
      for (const authorId of f.logic_author_ids ?? []) {
        userIds.add(authorId);
      }
    }
  }

  const users = [...userIds];
  const root = rows.at(-1);
  return { users, humanRoot: root !== undefined && root.parent_task_id === null && root.source === 'human' && root.created_by_type === 'user' };
}

// Creates the proposal an agent asked for (worker, system), from what the agent's run prepared: the event was emitted
// by the agent's kernel.task.propose in that run on that task (#435), the run is the agent's and live, the task is its
// position's, no kill switch covering the agent is engaged or was engaged since the request (#435), the preparer is
// still R0 and the payload within MAX_DRAFT_PAYLOAD_BYTES. The kind comes from the command and the title from the
// kernel. Flags: P03 when the run or the task is tainted; P04 when the command declares a write of a column its
// manifest classifies `contact` or `payment`, or declares no writes (CommandInfo.contactOrPayment, #1697); P05 for R3
// and P06 for R2 (work asked for by a non-user actor); P07 when the chain did not start from a human. Authors: the
// agent and the run, and every user who created a task in the chain. One proposal per event.
export const createAgentProposal = defineCommand({
  name: 'kernel.agent.proposal.create',
  input: z.object({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await outboxEvent(ctx, input.eventId, 'kernel.agent.proposal_requested', zProposalRequested);
    if (!event) return { proposalId: null, reason: 'no_event' as const };
    const { agentId, runId, taskId, preparer } = event.data;
    const command = 'draft' in event.data ? event.data.draft.command : event.data.command;
    const draftId = 'draftId' in event.data ? event.data.draftId : null;
    const bound = await emittedBy(
      ctx.trx,
      ctx.orgId,
      event,
      'kernel.task.propose',
      { type: 'kernel.task', id: taskId },
      { preparer, proposal_command: command, ...(draftId ? { draft: draftId } : {}) },
      draftId === null,
    );
    // Takes this request's draft off its task (#1949): no draft stays on a task once its request is answered, whatever
    // the answer. Only a bound request's, and only while the task holds that draft.
    const dropDraft = async () => {
      if (!bound || !draftId) return;
      await ctx.trx
        .updateTable('ludy_kernel.task')
        .set({ pending_draft: null })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', taskId)
        .where(sql<boolean>`pending_draft ->> 'id' = ${draftId}`)
        .execute();
    };
    const { rows } = bound
      ? await sql<{ run_tainted: boolean; run_status: string; task_tainted: boolean; agent_name: string; stopped: boolean; le_scope: string[] }>`
          SELECT r.tainted AS run_tainted, r.status AS run_status, t.tainted AS task_tainted, a.display_name AS agent_name, p.le_scope,
                 EXISTS (SELECT 1 FROM ludy_kernel.kill_switch k
                         WHERE k.org_id = r.org_id AND (k.released_at IS NULL OR k.engaged_at > ${event.createdAt}::timestamptz)
                           AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN (r.module, p.module))
                                OR (k.scope = 'agent' AND k.target = r.agent_id::text))) AS stopped
          FROM ludy_kernel.ai_run r
          JOIN ludy_kernel.agent a ON a.org_id = r.org_id AND a.id = r.agent_id
          JOIN ludy_kernel.task t ON t.org_id = r.org_id AND t.id = ${taskId}::uuid
          JOIN ludy_kernel.position p ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.holder_agent_id = r.agent_id
          WHERE r.org_id = ${ctx.orgId}::uuid AND r.id = ${runId}::uuid AND r.agent_id = ${agentId}::uuid`.execute(ctx.trx)
      : { rows: [] };
    const facts = rows[0];
    if (!facts) {
      await dropDraft();
      ctx.audit({ event: event.id, created: false, reason: 'chain_mismatch' });
      return { proposalId: null, reason: 'chain_mismatch' as const };
    }
    // The draft the request names, taken off its task here (#1949). Gone or replaced by a later request on the task, it
    // asks for nothing. A request already answered with a proposal is a duplicate, though its draft has left the task.
    const existing = await ctx.trx.selectFrom('ludy_kernel.proposal').select('id').where('org_id', '=', ctx.orgId).where('request_event_id', '=', event.id).executeTakeFirst();
    if (existing) return { proposalId: null, reason: 'duplicate' as const };
    let draft: z.infer<typeof zPrepared>;
    if ('draft' in event.data) {
      draft = event.data.draft;
    } else {
      const row = await ctx.trx
        .selectFrom('ludy_kernel.task')
        .select('pending_draft')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', taskId)
        .forUpdate()
        .executeTakeFirst();
      const pending = zPendingDraft.safeParse(row?.pending_draft);
      const entity = 'legalEntityId' in event.data ? event.data.legalEntityId : undefined;
      if (!pending.success || pending.data.id !== draftId || pending.data.command !== command || pending.data.legalEntityId !== entity) {
        ctx.audit({ event: event.id, created: false, reason: 'draft_replaced' });
        return { proposalId: null, reason: 'draft_replaced' as const };
      }
      await dropDraft();
      const { command: pendingCommand, payload, legalEntityId } = pending.data;
      draft = { command: pendingCommand, payload, ...(legalEntityId ? { legalEntityId } : {}) };
    }
    // A run cancelled by a kill switch or a stop (or failed, or expired) asks for nothing.
    if (facts.run_status !== 'running' && facts.run_status !== 'succeeded') {
      ctx.audit({ event: event.id, created: false, reason: 'run_not_live', run_status: facts.run_status });
      return { proposalId: null, reason: 'run_not_live' as const };
    }
    // Nor does a run a kill switch covers, including one engaged and released since the request (P01).
    if (facts.stopped) {
      ctx.audit({ event: event.id, created: false, reason: 'stopped' });
      return { proposalId: null, reason: 'stopped' as const };
    }
    const info = ctx.command(draft.command);
    if (ctx.command(preparer)?.risk !== 'R0' || !info || info.access !== 'proposal' || payloadTooLarge(draft.payload)) {
      ctx.audit({ event: event.id, created: false, reason: 'not_proposable' });
      return { proposalId: null, reason: 'not_proposable' as const };
    }
    // The Inbox renders a proposal by its kind and title: the command's kind, and a title from the agent's name (set
    // by an owner) and that kind, never text the agent's run supplied.
    // The legal entity it belongs to (#1538): the one the agent's preparer named in the payload, else the org's
    // default. Within its position's scope, as its run saw (the preparer ran under le_scope): checked again here, as
    // the system writes it.
    const entity =
      preparedEntity(draft) ??
      (await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('is_default', '=', true).executeTakeFirst())?.id;
    if (!entity || !scopeCovers(facts.le_scope, entity)) {
      ctx.audit({ event: event.id, created: false, reason: 'out_of_scope' });
      return { proposalId: null, reason: 'out_of_scope' as const };
    }
    const kind = info.proposalKind;
    const title = `Tác tử AI ${facts.agent_name} đề xuất: ${kind}`.slice(0, 300);
    const tainted = facts.run_tainted || facts.task_tainted;
    const chain = await taskChain(ctx.trx, ctx.orgId, taskId);
    const flags = [
      ...(tainted ? ['P03'] : []),
      ...(info.contactOrPayment ? ['P04'] : []),
      ...(info.risk === 'R3' ? ['P05'] : info.risk === 'R2' ? ['P06'] : []),
      ...(chain.humanRoot ? [] : ['P07']),
    ];
    const authors: ActorRef[] = [{ type: 'agent', id: agentId, run: runId }, ...chain.users.map((id) => ({ type: 'user' as const, id }))];
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind,
        command: draft.command,
        title,
        payload: JSON.stringify(draft.payload),
        // P12: the humans who may approve it; agents are judged at approval (decideAgentApproval).
        eligible_approvers: await eligibleApprovers(ctx.trx, ctx.orgId, draft.command),
        authors: JSON.stringify(authors),
        requested_by_agent: agentId,
        requested_by_run: runId,
        source_task_id: taskId,
        request_event_id: event.id,
        tainted,
        policy_flags: flags,
        legal_entity_id: entity,
      })
      .onConflict((oc) => oc.columns(['org_id', 'request_event_id']).where('request_event_id', 'is not', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!proposal) return { proposalId: null, reason: 'duplicate' as const };
    ctx.audit({ event: event.id, proposal_id: proposal.id, proposal_command: draft.command, policy_flags: flags, tainted });
    await ctx.trx
      .insertInto('ludy_kernel.task_comment')
      // The proposal's kind and id, not its title, so a later change to how titles are built cannot carry a party's name
      // here (#1825); the proposal's page shows the title.
      .values({ org_id: ctx.orgId, task_id: taskId, body: `Đã gửi đề xuất chờ duyệt: ${kind} (mã ${proposal.id})`, author_type: 'system' })
      .execute();
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Tác tử AI tạo đề xuất');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind });
    return { proposalId: proposal.id, reason: null };
  },
});

// Executes an agent's approval (worker, system), after deciding it again on the locked proposal: the event was emitted
// by the agent's kernel.task.approve_proposal in that run, from that task, for that proposal and revision (#435); the
// agent, its run, the command's agent approvers, the flags and the causal chain as they are now; and no kill switch
// covering the approver was engaged after the approval was recorded, even one released since (#435). A refusal is
// recorded and ends the
// job; nothing executes. The approved command runs through the proposal gate as the system, and the proposal names the
// agent that decided it.
export const executeAgentApproval = defineCommand({
  name: 'kernel.agent.proposal.approve',
  input: z.object({ eventId: zId }),
  // It runs the approved proposal, an R1 or R2 command, in its transaction (plan §4.7; #1563). A system command, so
  // the worker runs it as before.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await outboxEvent(ctx, input.eventId, 'kernel.agent.proposal_approved', zProposalApproved);
    if (!event) return { approved: false, reason: 'no_event' };
    const { agentId, runId, taskId, proposalId, revision } = event.data;
    if (!(await emittedBy(ctx.trx, ctx.orgId, event, 'kernel.task.approve_proposal', { type: 'kernel.proposal', id: proposalId }, { proposal: proposalId, revision }))) {
      ctx.audit({ event: event.id, proposal: proposalId, agent: agentId, run: runId, decision: 'chain_mismatch' });
      return { approved: false, reason: 'chain_mismatch' };
    }
    // The review task it was recorded from is the dispatch-created review of this proposal (system, kind
    // 'proposal_review', not a delegated or escalated copy) and belongs to a position the agent holds.
    const { rows: reviews } = await sql<{ source_ref: unknown }>`
      SELECT t.source_ref
      FROM ludy_kernel.task t
      JOIN ludy_kernel.position p ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.holder_agent_id = ${agentId}::uuid
      WHERE t.org_id = ${ctx.orgId}::uuid AND t.id = ${taskId}::uuid AND t.kind = 'proposal_review' AND t.created_by_type = 'system'`.execute(ctx.trx);
    const ref = zProposalRef.safeParse(reviews[0]?.source_ref);
    if (!ref.success || ref.data.id !== proposalId) {
      ctx.audit({ event: event.id, proposal: proposalId, agent: agentId, run: runId, decision: 'chain_mismatch' });
      return { approved: false, reason: 'chain_mismatch' };
    }
    const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').selectAll().where('org_id', '=', ctx.orgId).where('id', '=', proposalId).forUpdate().executeTakeFirst();
    if (!proposal) return { approved: false, reason: 'not_found' };
    // A re-extraction in flight would replace the content the agent judged (issue #40); the job retries.
    await refuseWhileReextracting(ctx, proposal.source_file_id, proposal.extraction_id);
    const decision = await decideAgentApproval(ctx.trx, ctx.orgId, { agentId, runId }, proposal, ctx.command(proposal.command), revision, {
      stoppedSince: event.createdAt,
    });
    ctx.audit({ event: event.id, proposal: proposal.id, agent: agentId, run: runId, decision: decision.reason, rule: decision.rule ?? null });
    if (decision.reason !== 'ok') return { approved: false, reason: decision.reason };
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({ status: 'approved', decided_by_agent: agentId, decided_at: ctx.now, executed_command_id: ctx.commandId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();
    const result = await ctx.run<Record<string, unknown>>(proposal.command, { payload: proposal.payload, acceptFailedChecks: false }, { proposalId: proposal.id });
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({ status: 'executed', result: JSON.stringify(result ?? null) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.approved', 'Tác tử AI đã duyệt');
    // A proposal that a connected app made and an org-chart agent approved: the app learns the outcome as it does for a person's approval (#6817).
    await emitProposalDecided(ctx, proposal, 'approved');
    await settleRoutineRunForProposal(ctx.trx, {
      proposalId: proposal.id,
      outcome: 'approved',
      actorType: 'system',
      actorId: null,
    });
    return { approved: true, reason: null };
  },
});

// SystemActor flow action adapter (#13408, docs/plan/ludy-flows.md §6.1): creates an internal kernel task on behalf
// of a live verified actingUserId without calling user-only kernel.task.create. Explicitly persists tainted, status,
// legalEntityId, and sourceRef so downstream agents and RLS honor provenance and entity scope.
export const flowCreateTask = defineCommand({
  name: 'kernel.flow.create_task',
  input: z.strictObject({
    actingUserId: zId,
    triggerActorUserId: zId.nullable().optional(),
    flowId: zId,
    flowRunId: zId,
    title: zTaskTitle,
    description: z.string().max(10000).nullable().optional(),
    assigneePositionId: zId.nullable().optional(),
    due: z.iso.datetime({ offset: true }).nullable().optional(),
    status: z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done']).optional(),
    legalEntityId: zId.nullable().optional(),
    sourceRef: z.record(z.string(), z.unknown()).nullable().optional(),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ taskId: string }> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin', 'member'], input.legalEntityId ?? null);
    const assigneePositionId = input.assigneePositionId ?? null;
    if (assigneePositionId) {
      const position = await lockPosition(ctx.trx, ctx.orgId, assigneePositionId);
      if (position.status === 'archived') {
        throw new DomainError('POSITION_ARCHIVED', 409, 'Vị trí này đã ngừng sử dụng');
      }
    }
    const safeSourceRef: Record<string, unknown> = {
      type: 'kernel.automation_flow',
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
      ...(input.triggerActorUserId ? { triggerActorUserId: input.triggerActorUserId } : {}),
      ...(input.sourceRef ? { ref: input.sourceRef } : {}),
    };
    const task = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: input.description ?? null,
        assignee_position_id: assigneePositionId,
        ...(input.status !== undefined ? { status: input.status } : {}),
        source: 'human',
        source_ref: JSON.stringify(safeSourceRef),
        created_by_type: 'system',
        created_by_id: null,
        due: input.due ?? null,
        legal_entity_id: input.legalEntityId ?? null,
        checklist: serializeTaskChecklist([]),
        tainted: input.tainted,
      })
      .returning(['id', 'tainted', 'request_depth'])
      .executeTakeFirstOrThrow();
    if (input.status !== 'done') {
      await requestWakeup(ctx, assigneePositionId, { taskId: task.id, why: 'assigned' }, task.tainted, task.request_depth);
    }
    await ctx.emit('kernel.task.created', { taskId: task.id, positionId: assigneePositionId });
    ctx.audit({
      taskId: task.id,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
      assigneePositionId,
      tainted: input.tainted,
    });
    return { taskId: task.id };
  },
});

export function buildAgentCommands(options?: { billingSnapshot?: BillingSnapshotPort | undefined }) {
  return [
    createPosition,
    updatePosition,
    assignPosition,
    installAgentTemplate,
    updateAgent,
    setAgentBudget,
    engageKillSwitch,
    releaseKillSwitch,
    createTask,
    flowCreateTask,
    createTaskFromTodo,
    createTaskFromMeeting,
    createTaskFromConversation,
    createTaskFromNote,
    createTaskFromSource,
    createTaskFromTemplate,
    createTaskFromImport,
    createTaskFromRoadmap,
    createTaskFromTriage,
    roadmapOtpCleanup,
    portalOtpCleanup,
    noteShareOtpCleanup,
    updateTask,
    checkoutTask,
    commentTask,
    setTaskStatus,
    syncTaskExternalStatus,
    escalateTask,
    delegateTask,
    dispatchAgentEvent,
    buildStartAgentRun(options?.billingSnapshot),
    finishAgentRun,
    proposeFromTask,
    approveFromTask,
    createAgentProposal,
    executeAgentApproval,
  ];
}

export const agentCommands = buildAgentCommands();

export function buildAgentQueries(options?: { aiPriceCurrency?: AiPriceCurrency | null | undefined }) {
  return [chartGet, taskList, taskDoneCount, taskGet, templateList, buildBudgetListQuery(options?.aiPriceCurrency ?? null)];
}

export const agentQueries = buildAgentQueries();
