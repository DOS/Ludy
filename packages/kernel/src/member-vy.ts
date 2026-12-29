// SPDX-License-Identifier: AGPL-3.0-only
// Vy working for one member, stage A (ADR-0049 decisions 0 to 4 and 6, issue #2782): the member's own commands, in the member's own
// user context. A run is started here and its text is stored here, and nothing else writes what Vy produced:
//   kernel.member_vy.run.start     the member asks for one feature on one subject: checks vy.use, the kill switches and the budget,
//                                  makes the member's Vy (once) and one run and one result row in status running;
//   kernel.member_vy.result.store  the single writer of the text (no transaction is held across the model call): re-checks vy.use, the
//                                  kill switches and that the run is still live, then writes the text, tainted, with the private-read
//                                  flag computed here and never taken from the caller;
//   kernel.member_vy.memory.save / .delete   what Vy keeps about the member: only what the member typed, never model output;
//   kernel.member_vy.result.get / kernel.member_vy.memory.list   the member's own rows.
// Audit rows, activity and events carry ids, an enum and numbers, never text (decision 4): no body, title or subject text reaches them.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { parseStoredSections, tableWrite, zId, zMeetingSummaryTemplate, type MeetingSummaryTemplate, type TemplateSection } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { acquireNoteVyLock } from './advisory-lock.ts';
import {
  DEPLOYMENT_DEFAULT_SETTER,
  commercialCeilingSql,
  deleteAiBudgetReservation,
  extractCommercialAiBudget,
  lockAiBudgetOrg,
  recordAiUsageWithOverage,
  reserveAiBudget,
  resolveBillingSnapshotSafe,
  type AiBudgetReserve,
  type BillingSnapshotPort,
  type CommercialAiBudget,
} from './ai-budget.ts';
import { kernelManifest } from './manifest.ts';
import { offAppsOf } from './org-apps.ts';

const MEMBER_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

// What the store command writes, declared (P04, #1710): the result's text and state, and in the member's own session the run it closes. In the
// background (Vy in member mode) it writes the result alone; the worker closes the run afterwards (ludy_kernel.member_vy_run_finish).
const STORE_WRITES = [
  tableWrite(kernelManifest.tables, 'ludy_kernel', 'member_vy_result', ['status', 'body', 'error_code', 'source_revision', 'private_read']),
  tableWrite(kernelManifest.tables, 'ludy_kernel', 'ai_run', ['status', 'finished_at', 'error', 'private_read']),
];

// What a member may ask Vy for in stage A, with the module whose budget and kill switch it counts against and how long a run may live
// (the kernel caps it at 4 hours). A feature is added here with the AI_FEATURES key it meters under.
export const MEMBER_VY_FEATURES = {
  'notes.summary': { module: 'notes', expiryMinutes: 30 },
  'notes.todo_suggest': { module: 'notes', expiryMinutes: 30 },
  'notes.todo_plan': { module: 'notes', expiryMinutes: 30 },
  'notes.organize': { module: 'notes', expiryMinutes: 30 },
  // The recorder's Vy transcribing one meeting in the background (#2578, M4b; #13450 post-call auto-start): the longest run, so the 4 hour cap of the kernel.
  'meetings.transcribe': { module: 'meetings', expiryMinutes: 240, systemStartable: true, allowUserStart: true, countsOnly: false },
  // The recorder's Vy summarizing one meeting in the foreground (#2580, M6; #13450 post-call auto-chain): one model call over the transcript, strictly private until copied.
  'meetings.summary': { module: 'meetings', expiryMinutes: 30, systemStartable: true, allowUserStart: true, countsOnly: false },
  // The recorder's Vy taking live notes of one meeting being recorded (#3110, L4a-2): one run per window of one or two pieces (15 to 30 seconds), so a window that
  // fails or is abandoned never holds the next one; its own key, so it never cuts off a transcription or a summary (#3029).
  'meetings.live_notes': { module: 'meetings', expiryMinutes: 30 },
  // The running notes of a live-notes meeting (#3110): one model call over the new preview lines and the previous notes, the recorder's pane waiting for it. A run of its own,
  // because a member's Vy has one live run per feature and a window (meetings.live_notes) may be running.
  'meetings.live_summary': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy translating the summary of a meeting in the foreground (meetings integrations E1, #3184): one model call, the member waiting for it, any reader for what they read; its own key, so it
  // never cuts off a transcription, a summary or live notes (#3029).
  'meetings.translate': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy answering one question across the meetings the member reads, with a citation to a transcript line on every sentence (meetings integrations A3, #3161): one model call over at most 40 lines
  // the member's own search found, the member waiting for it. Its own key, so it never cuts off a transcription, a summary, a translation or live notes (#3029). The run's result row holds counts only, never the answer.
  'meetings.ask': { module: 'meetings', expiryMinutes: 30 },
  'meetings.brief': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy preparing checked daily prep lines for up to five meetings on the morning briefing (#5073): system-started only when opted in, counts-only result row, never supersedes an active run.
  'meetings.brief_daily': { module: 'meetings', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
  'meetings.digest': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy picking which open action items to do first from the first 50 open rows the member's own read found (#8899): one short foreground model call, the member waiting for it, the picks shown and never stored (counts only). Its own key, so it never cuts off a digest, a brief or a question (#3029).
  'meetings.open_focus': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy rolling up what customers keep raising across the customer meetings the member reads in the last 30 days (#9050): one short foreground model call, the member waiting for it, the themes shown and never stored (counts only). Its own key, so it never cuts off a digest, a brief, a question or an open focus (#3029).
  'meetings.customer_voice': { module: 'meetings', expiryMinutes: 30 },
  // The member's Vy writing the status of one project from the published minutes of its meetings in the last 30 days (#9051): one short foreground model call, the member waiting for it, the points shown and never stored (counts only). Its own key, so it never cuts off a digest, a brief, a question or an open focus (#3029).
  'meetings.project_status': { module: 'meetings', expiryMinutes: 30 },
  'meetings.assignee': { module: 'meetings', expiryMinutes: 30 },
  'meetings.adherence': { module: 'meetings', expiryMinutes: 30 },
  'meetings.chapters': { module: 'meetings', expiryMinutes: 30 },
  'meetings.title': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy listing what each speaker of one meeting committed to or decided, from the transcript, in the foreground (#3954): one model call, the member waiting for it, the lines shown and never stored. Its own key, so it never cuts off a transcription, a summary, a translation, a question, a brief, chapters or a title (#3029).
  'meetings.commitments': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy drafting a personal-note follow-up email from the meeting's summary, decisions and action items (#4292): one model call, the member waiting for it, the text edited before send and never stored in vy_result (counts only).
  'meetings.followup_note': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy reading verified inbound email replies to the follow-up mail per published action item (#6299, #6102 step 2): one foreground call, checked quotes only from verified replies, never stored.
  'meetings.followup_reply': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy suggesting the minutes template of one meeting from its transcript when code could not tell, in the foreground (#4772): one model call, the member waiting for it, the answer shown and never stored (counts only). Its own key, so it never cuts off a transcription, a summary, a translation, a question, a brief, chapters, commitments or a title (#3029).
  'meetings.template_suggest': { module: 'meetings', expiryMinutes: 30 },
  'meetings.deal_update': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy listing what a meeting left open, questions asked and not answered and decisions raised and not taken, from the transcript in the foreground (#4768): one model call, the member waiting for it, the lines shown and never stored (counts only). Its own key, so it never cuts off a transcription, a summary, a translation, a question, a brief, chapters, commitments or a title (#3029).
  'meetings.open_points': { module: 'meetings', expiryMinutes: 30 },
  'meetings.decision_conflict': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy checking published decisions and action items for a payment-promise date when code could not extract one (#6098): one foreground call, counts only stored.
  'meetings.pay_promise': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy drafting a written procedure, a title and numbered steps that each cite the transcript lines they rest on, from the transcript in the foreground (#5888): one model call, the recorder waiting for it, the run's subject the meeting; the run's private result (sealed to the recorder) holds the checked proposal and a fingerprint of the transcript lines, which the recorder's explicit save copies into a private note and refuses when the transcript changed since. Its own key, so it never cuts off a transcription, a summary, a translation, a question, a brief, chapters, commitments, a title or the open points (#3029).
  'meetings.procedure': { module: 'meetings', expiryMinutes: 30 },
  // A member's Vy catching them up in a few cited lines on published minutes they missed (#5130, L33): one foreground model call over published minutes only, shown and never stored (counts only).
  'meetings.catch_up': { module: 'meetings', expiryMinutes: 30 },
  // The caller's Vy wording the chat recap of published decisions and action items (#8896): one foreground call over published rows only, shown and never stored (counts only).
  'meetings.chat_recap': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy pointing at the lines of the published minutes an outsider should probably not read before they are shared (#9049): one foreground call over published lines only, shown and never stored (counts only).
  'meetings.share_check': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy drafting minutes (summary, cited decisions, cited action items) from typed notes when a meeting has no audio recording (#5129, L32): one foreground model call, shown as an unapplied draft proposal (counts only stored).
  'meetings.notes_minutes': { module: 'meetings', expiryMinutes: 30 },
  // The recorder's Vy extracting sales call insights (customer concerns, buying signals, agreed next steps with cited transcript line IDs) for a meeting linked to an open deal (#4920): one foreground model call, results returned to the recorder alone and stored as counts only.
  'meetings.sales_insight': { module: 'meetings', expiryMinutes: 30 },
  'meetings.label_suggest': { module: 'meetings', expiryMinutes: 30 },
  'meetings.word_lookalikes': { module: 'meetings', expiryMinutes: 30 },
  'meetings.speaker_guess': { module: 'meetings', expiryMinutes: 30 },
  'meetings.quote_check': { module: 'meetings', expiryMinutes: 30 },
  'projects.tasks_from_note': { module: 'projects', expiryMinutes: 30 },
  'projects.tasks_from_source': { module: 'projects', expiryMinutes: 30 },
  'projects.kickoff_from_note': { module: 'projects', expiryMinutes: 30 },
  // Scheduled & manual Vy Routine runs (#13418, Refs #13366): system-started in the routine owner's member_vy context, counts-only result row, never supersedes an active run.
  'vy.routine_run': { module: 'kernel', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
  // Background Vy triage of private Ludy Mail threads (#13559, Step 0 #13567, Refs #13355, ADR-0071): system-started in the mailbox owner's member_vy context, counts-only result row, never supersedes an active run.
  'mail.triage_and_extract': { module: 'mail', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
} as const;
export type MemberVyFeature = keyof typeof MEMBER_VY_FEATURES;
type MemberVyFeatureDef = (typeof MEMBER_VY_FEATURES)[MemberVyFeature];
function isSystemStartableFeature(
  feature: MemberVyFeatureDef,
): feature is Extract<MemberVyFeatureDef, { readonly systemStartable: true }> {
  return 'systemStartable' in feature && feature.systemStartable === true;
}
function isUserStartableFeature(feature: MemberVyFeatureDef): boolean {
  return !isSystemStartableFeature(feature) || ('allowUserStart' in feature && feature.allowUserStart === true);
}
function isCountsOnlyFeature(feature: MemberVyFeatureDef): boolean {
  return isSystemStartableFeature(feature) && (!('countsOnly' in feature) || feature.countsOnly !== false);
}

const FEATURE_KEYS = Object.keys(MEMBER_VY_FEATURES) as [MemberVyFeature, ...MemberVyFeature[]];
const CLICK_FEATURE_KEYS = FEATURE_KEYS.filter(
  (key) => isUserStartableFeature(MEMBER_VY_FEATURES[key]),
) as [MemberVyFeature, ...MemberVyFeature[]];
const MEETING_SUBJECT_SYSTEM_FEATURES: ReadonlySet<MemberVyFeature> = new Set([
  'meetings.transcribe',
  'meetings.summary',
]);

// Counts-only JSON body check for system-started member-Vy results (ADR-0049 decision 4 amendment, #5073):
// fixed counter keys only, flat JSON object of 1 to 6 non-negative integers (0..9_999_999_999), <= 160 chars, zero sentence or private key text.
const DAILY_BRIEF_COUNT_KEYS = new Set(['v', 'meetings', 'facts', 'sentences', 'lines', 'dropped']);
const COUNTS_ONLY_BODY_RE =
  /^\{\s*"[a-z_]{1,12}"\s*:\s*(?:0|[1-9][0-9]{0,9})(?:\s*,\s*"[a-z_]{1,12}"\s*:\s*(?:0|[1-9][0-9]{0,9}))*\s*\}$/;
function isCountsOnlyResultBody(body: string): boolean {
  if (body.length < 2 || body.length > 160 || !COUNTS_ONLY_BODY_RE.test(body)) return false;
  const rawKeyTokens = body.match(/"[a-z_]{1,12}"\s*:/g);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const entries = Object.entries(parsed);
  return (
    rawKeyTokens !== null &&
    rawKeyTokens.length === entries.length &&
    entries.length >= 1 &&
    entries.length <= DAILY_BRIEF_COUNT_KEYS.size &&
    entries.every(
      ([key, value]) =>
        DAILY_BRIEF_COUNT_KEYS.has(key) &&
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= 9_999_999_999,
    )
  );
}
// Subject-bound Vy features must name a valid target subjectType (preventing 'member' bypass of note locks/RLS).
const FEATURE_ALLOWED_SUBJECT_TYPES: Partial<Record<MemberVyFeature, ReadonlySet<string>>> = {
  'notes.summary': new Set(['note', 'notes.note']),
  'notes.todo_suggest': new Set(['note', 'notes.note']),
  'projects.tasks_from_note': new Set(['note', 'notes.note']),
  'projects.tasks_from_source': new Set(['note', 'notes.note', 'meetings.meeting', 'kernel.conversation']),
  'projects.kickoff_from_note': new Set(['note', 'notes.note']),
};

// How long a result is kept (decision 3).
const RESULT_DAYS = 30;
const MAX_BODY = 100_000;

function requireUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

const aiOff = () =>
  new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');

// A kill switch that covers the org, the module or the member's Vy, or the operator's global switch for AI.
async function stopped(ctx: Pick<CommandContext, 'trx' | 'orgId'>, module: string, agentId: string | null): Promise<boolean> {
  const { rows } = await sql<{ stopped: boolean }>`
    SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
      SELECT 1 FROM ludy_kernel.kill_switch k
      WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL
        AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${module}) OR (k.scope = 'agent' AND k.target = ${agentId}::text))) AS stopped`.execute(ctx.trx);
  return rows[0]?.stopped === true;
}

async function budgetSpent(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  module: string,
  agentId: string | null,
  commercialBudget?: CommercialAiBudget | null,
): Promise<boolean> {
  if (commercialBudget) {
    const { rows } = await sql<{ spent: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM ludy_kernel.budget_policy b
          WHERE b.org_id = ${ctx.orgId}::uuid AND b.hard_stop
            AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
            AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::text))
            AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
              + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
        )
        OR (
          ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
          + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
          >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercialBudget)}
        )
      ) AS spent`.execute(ctx.trx);
    return rows[0]?.spent === true;
  }
  const { rows } = await sql<{ spent: boolean }>`
    SELECT (
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${module}, ${agentId}::uuid)
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.budget_policy b
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND b.scope = 'org'
          AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid
          AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
            + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
      )
    ) AS spent`.execute(ctx.trx);
  return rows[0]?.spent === true;
}

async function mayUseVy(ctx: Pick<CommandContext, 'trx'>): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

async function assertVyNotStoppedOrExhausted(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  module: string,
  agentId: string | null,
  commercialBudget?: CommercialAiBudget | null,
): Promise<void> {
  if ((await stopped(ctx, module, agentId)) || (await budgetSpent(ctx, module, agentId, commercialBudget))) throw aiOff();
}

async function assertVyModuleEnabled(ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'appEnabled'>, module: string): Promise<void> {
  if (!ctx.installed(module)) {
    throw new DomainError('MODULE_OFF', 404, `Ứng dụng ${module} chưa được bật cho công ty này`, { module });
  }
  // Keep the offAppsOf fallback while CommandContext.appEnabled remains optional in kernel-runtime.
  const enabled = ctx.appEnabled
    ? await ctx.appEnabled(module)
    : !(await offAppsOf(ctx.trx, ctx.orgId)).includes(module);
  if (!enabled) {
    throw new DomainError('MODULE_OFF', 404, `Ứng dụng ${module} đã được tắt cho công ty này`, { module });
  }
}

// Finds or creates the member's own Vy agent atomically, recovering cleanly if concurrent click and system runs race on agent_member_vy_uq.
async function ensureMemberVyAgent(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  module: string,
  userId: string,
  forbiddenMessage: string,
  commercialBudget?: CommercialAiBudget | null,
): Promise<{ id: string; status: string }> {
  let agent = await ctx.trx
    .selectFrom('ludy_kernel.agent')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', 'member_vy')
    .where('member_user_id', '=', userId)
    .forShare()
    .executeTakeFirst();
  if (agent && agent.status !== 'active') throw new DomainError('VY_NOT_ALLOWED', 403, forbiddenMessage);
  await assertVyNotStoppedOrExhausted(ctx, module, agent?.id ?? null, commercialBudget);
  if (!agent) {
    await sql`SAVEPOINT member_vy_agent_create`.execute(ctx.trx);
    try {
      agent = await ctx.trx
        .insertInto('ludy_kernel.agent')
        .values({ org_id: ctx.orgId, template_key: 'kernel.member_vy', display_name: 'Vy', kind: 'member_vy', member_user_id: userId, created_by: userId })
        .returning(['id', 'status'])
        .executeTakeFirstOrThrow();
      await sql`RELEASE SAVEPOINT member_vy_agent_create`.execute(ctx.trx);
    } catch (error: unknown) {
      const e = error as { code?: string; constraint?: string };
      if (e.code === '23505' && e.constraint === 'agent_member_vy_uq') {
        await sql`ROLLBACK TO SAVEPOINT member_vy_agent_create`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT member_vy_agent_create`.execute(ctx.trx);
        agent = await ctx.trx
          .selectFrom('ludy_kernel.agent')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('kind', '=', 'member_vy')
          .where('member_user_id', '=', userId)
          .forShare()
          .executeTakeFirstOrThrow();
        if (agent.status !== 'active') throw new DomainError('VY_NOT_ALLOWED', 403, forbiddenMessage);
        await assertVyNotStoppedOrExhausted(ctx, module, agent.id, commercialBudget);
      } else {
        throw error;
      }
    }
  }
  return agent;
}

// Ends the live runs of a member's Vy (the definer checks that the caller is an owner, an admin or the system): on a removal, a loss of
// vy.use, a kill switch and a pause. A model call already in flight finishes, but storing its text needs a live run, so it is discarded.
export async function cancelMemberVyRuns(ctx: Pick<CommandContext, 'trx'>, filter: { agentIds?: readonly string[]; userId?: string; module?: string }, reason: string): Promise<number> {
  const agents = filter.agentIds && filter.agentIds.length > 0 ? `{${filter.agentIds.join(',')}}` : null;
  const { rows } = await sql<{ n: string }>`
    SELECT ludy_kernel.member_vy_runs_cancel(${agents}::uuid[], ${filter.userId ?? null}::uuid, ${filter.module ?? null}::text, ${reason}::text) AS n`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// After a change that can take vy.use away from a member (a deny, a revoked role, a demotion): their live runs end unless they still hold it.
export async function cancelMemberVyRunsUnlessAllowed(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string, reason: string): Promise<number> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.member_has_permission(${ctx.orgId}::uuid, ${userId}::uuid, 'vy.use') AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true ? 0 : cancelMemberVyRuns(ctx, { userId }, reason);
}

const buildMemberVyRunStart = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: 'kernel.member_vy.run.start',
    input: z.object({ feature: z.enum(CLICK_FEATURE_KEYS), subjectType: z.string().min(1).max(100), subjectId: zId }),
    risk: 'R1',
    sideEffect: 'internal',
    access: MEMBER_ROLES,
    handler: async (ctx, input): Promise<{ runId: string; resultId: string; expiresAt: string }> => {
      const userId = requireUser(ctx);
      if (!(await mayUseVy(ctx))) throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      const isNoteSubject = input.subjectType === 'note' || input.subjectType === 'notes.note';
      const allowedSubjectTypes = FEATURE_ALLOWED_SUBJECT_TYPES[input.feature];
      if (allowedSubjectTypes && !allowedSubjectTypes.has(input.subjectType)) {
        throw new DomainError('VALIDATION', 422, 'Loại đối tượng không khớp với tính năng Vy');
      }
      const feature = MEMBER_VY_FEATURES[input.feature];
      if (!isUserStartableFeature(feature)) {
        throw new DomainError('VALIDATION', 422, 'Tính năng Vy này do hệ thống tự khởi chạy');
      }
      if (isNoteSubject) {
        // Enforce org-level app gate and entitlements before acquiring any row/org locks so an entitlement lookup never stalls note deletes or member removal.
        await assertVyModuleEnabled(ctx, 'notes');
      }
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring any row or advisory locks.
      const snapshot = await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId);
      const commercialBudget = extractCommercialAiBudget(snapshot);
      // Serialize with kernel.member.remove (tenant_member FOR UPDATE) before acquiring note_vy / agent / ai_run locks so a removed member
      // can never start a run whose started_at lands after the removal audit row (#8686).
      const memberRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .forShare()
        .executeTakeFirst();
      if (!memberRow) {
        throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      }
      // Re-verifying the readable non-trashed note under the shared note_vy advisory lock prevents orphaned runs after delete:
      //   (note row locks of DELETE) -> adv_lock('ludy.note_vy:<org>') -> ai_run FOR UPDATE -> member_vy_result.
      if (isNoteSubject) {
        await acquireNoteVyLock(ctx.trx, ctx.orgId);
        const note = await ctx.trx
          .selectFrom('ludy_notes.note')
          .select(['id', 'deleted_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.subjectId)
          .executeTakeFirst();
        if (!note) {
          throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú');
        }
        if (note.deleted_at !== null) {
          throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
        }
      }
      if (snapshot.kind === 'fresh' && commercialBudget !== null) {
        // Disarm any legacy deployment-default org hard_stop row on a verified fresh commercial snapshot.
        await ctx.trx
          .updateTable('ludy_kernel.budget_policy')
          .set({ hard_stop: false, updated_at: sql<Date>`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('scope', '=', 'org')
          .where('target', '=', '*')
          .where('updated_by', '=', DEPLOYMENT_DEFAULT_SETTER)
          .where('hard_stop', '=', true)
          .execute();
      } else if (snapshot.kind === 'self_host') {
        await ctx.trx
          .updateTable('ludy_kernel.budget_policy')
          .set({ hard_stop: true, updated_at: sql<Date>`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('scope', '=', 'org')
          .where('target', '=', '*')
          .where('updated_by', '=', DEPLOYMENT_DEFAULT_SETTER)
          .where('hard_stop', '=', false)
          .execute();
      }
      const agent = await ensureMemberVyAgent(ctx, feature.module, userId, 'Bạn chưa được phép làm việc với Vy', commercialBudget);
    // A run abandoned by a crashed request does not block the next one: a member has one live run PER FEATURE (ADR-0049 decision 1, amended 2026-11-12, #3029), so a start
    // supersedes only a running run of the same feature. A run of another feature (a transcription that is still going) is left alone. A run whose result is already stored
    // `ready` (the worker has not closed it yet, or died before it did) is not superseded but closed as succeeded, as the worker's finish would, with the result's private_read
    // carried over (#3058): never a superseded run beside a ready result. The run row is locked first, then its result (the order of the store and the finish), and the result is
    // read in a statement of its own, so a store in progress is waited for and its committed result seen.
    const live = await ctx.trx
      .selectFrom('ludy_kernel.ai_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('agent_id', '=', agent.id)
      .where('feature', '=', input.feature)
      .where('status', '=', 'running')
      .orderBy('id')
      .forUpdate()
      .execute();
    for (const old of live) {
      const stored = await ctx.trx
        .selectFrom('ludy_kernel.member_vy_result')
        .select(['status', 'private_read'])
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', old.id)
        .where('member_user_id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (stored?.status === 'ready') {
        await ctx.trx
          .updateTable('ludy_kernel.ai_run')
          .set({ status: 'succeeded', finished_at: ctx.now, error: null, ...(stored.private_read ? { private_read: true } : {}) })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', old.id)
          .where('status', '=', 'running')
          .execute();
      } else {
        await ctx.trx
          .updateTable('ludy_kernel.ai_run')
          .set({ status: 'cancelled', finished_at: ctx.now, error: 'RUN_SUPERSEDED' })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', old.id)
          .where('status', '=', 'running')
          .execute();
      }
    }
    // Read the post-lock live clock once so started_at and expires_at share one exact base timestamp (preserving the
    // 4-hour MEMBER_VY_RUN_EXPIRY trigger bound for 240-minute features like meetings.transcribe, #8725).
    const runClock = (
      await sql<{ ts: Date }>`SELECT GREATEST(pg_catalog.now(), pg_catalog.clock_timestamp()) AS ts`.execute(ctx.trx)
    ).rows[0]!.ts;
    // Two starts of one feature at the same moment: both see no live run, and the unique index (ai_run_one_running_feature_uq) lets one insert through. The other is told to
    // try again (a savepoint keeps the transaction usable for the refusal), never left with two running runs.
    await sql`SAVEPOINT member_vy_run_start`.execute(ctx.trx);
    let run: { id: string; expires_at: Date };
    try {
      run = await ctx.trx
        .insertInto('ludy_kernel.ai_run')
        .values({
          org_id: ctx.orgId,
          agent_id: agent.id,
          module: feature.module,
          feature: input.feature,
          status: 'running',
          tainted: true,
          started_at: runClock,
          expires_at: sql<Date>`${runClock}::timestamptz + pg_catalog.make_interval(mins => ${feature.expiryMinutes}::int)`,
        })
        .returning(['id', 'expires_at'])
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const e = error as { code?: string; constraint?: string };
      if (e.code === '23505' && (e.constraint === 'ai_run_one_running_feature_uq' || e.constraint === 'ai_run_one_running_agent_uq')) {
        await sql`ROLLBACK TO SAVEPOINT member_vy_run_start`.execute(ctx.trx);
        throw new DomainError('VY_RUN_BUSY', 409, 'Vy đang làm việc này cho bạn; hãy thử lại sau ít giây');
      }
      throw error;
    }
    await sql`RELEASE SAVEPOINT member_vy_run_start`.execute(ctx.trx);
    const result = await ctx.trx
      .insertInto('ludy_kernel.member_vy_result')
      .values({
        org_id: ctx.orgId,
        member_user_id: userId,
        run_id: run.id,
        feature: input.feature,
        subject_type: input.subjectType,
        subject_id: input.subjectId,
        status: 'running',
        expires_at: sql<Date>`${runClock}::timestamptz + pg_catalog.make_interval(days => ${RESULT_DAYS}::int)`,
        created_at: runClock,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ run_id: run.id, result_id: result.id, feature: input.feature, module: feature.module });
    return { runId: run.id, resultId: result.id, expiresAt: run.expires_at.toISOString() };
  },
  });

// Internal worker-only start for system-scheduled member-Vy features declared in MEMBER_VY_FEATURES and ludy_kernel.member_vy_system_feature (#5073, ADR-0049 decisions 1 and 6).
// Never touches click-only features and never supersedes an active run (VY_RUN_BUSY).
const buildMemberVyRunStartDaily = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: 'kernel.member_vy.run.start_daily',
    input: z.strictObject({
      userId: zId,
      feature: z.enum(FEATURE_KEYS),
      subjectId: zId.optional(),
      sourceResultId: zId.optional(),
    }),
    risk: 'R1',
    sideEffect: 'internal',
    access: 'system',
    handler: async (ctx, input): Promise<{ agentId: string; runId: string; resultId: string; expiresAt: string }> => {
      requireSystem(ctx);
      const feature = MEMBER_VY_FEATURES[input.feature];
      if (!isSystemStartableFeature(feature)) {
        throw new DomainError('VALIDATION', 422, 'Tính năng Vy này chỉ bắt đầu khi thành viên bấm');
      }
      const isMeetingSubject = MEETING_SUBJECT_SYSTEM_FEATURES.has(input.feature);
      if (isMeetingSubject && input.subjectId === undefined) {
        throw new DomainError('VALIDATION', 422, 'subjectId is required for meeting system runs');
      }
      if (input.sourceResultId !== undefined && input.feature !== 'meetings.summary') {
        throw new DomainError('VALIDATION', 422, 'sourceResultId is only valid for meetings.summary');
      }
      const catalog = await ctx.trx
        .selectFrom('ludy_kernel.member_vy_system_feature')
        .select(['feature', 'module'])
        .where('feature', '=', input.feature)
        .where('module', '=', feature.module)
        .executeTakeFirst();
      if (!catalog) {
        throw new DomainError('VALIDATION', 422, 'Tính năng Vy này chưa được mở cho lượt chạy hệ thống');
      }
      // Run non-locking tenant status and module availability checks before acquiring any row locks (never hold tenant FOR SHARE across entitlementsOf or ahead of tenant_member).
      const tenantPre = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      if (!tenantPre || tenantPre.status !== 'active') {
        throw new DomainError('TENANT_NOT_ACTIVE', 403, 'Công ty này không còn hoạt động');
      }
      await assertVyModuleEnabled(ctx, feature.module);
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring any row locks.
      const dailySnapshot = await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId);
      const commercialBudget = extractCommercialAiBudget(dailySnapshot);
      // Canonical lock order (#1943, lock-order.test.ts): lock tenant_member FOR SHARE BEFORE tenant FOR SHARE so concurrent member.remove/change_role
      // (tenant_member FOR UPDATE -> chief_accountant_keep_guard -> tenant FOR NO KEY UPDATE) cannot AB-BA deadlock.
      const memberRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .forShare()
        .executeTakeFirst();
      // Read status and apps_off directly from the FOR SHARE locked tenant row (not STABLE org_app_on()) so PostgreSQL EvalPlanQual returns committed updates.
      const { rows: gateRows } = await sql<{ status: string | null; apps_off: readonly string[] | null }>`
        SELECT t.status, t.apps_off
        FROM ludy_kernel.tenant t
        WHERE t.org_id = ${ctx.orgId}::uuid
        FOR SHARE`.execute(ctx.trx);
      const gate = gateRows[0];
      if (!gate || gate.status !== 'active') {
        throw new DomainError('TENANT_NOT_ACTIVE', 403, 'Công ty này không còn hoạt động');
      }
      if (gate.apps_off?.includes(feature.module)) {
        throw new DomainError('MODULE_OFF', 404, `Ứng dụng ${feature.module} đã được tắt cho công ty này`, { module: feature.module });
      }
      if (!memberRow) {
        throw new DomainError('VY_NOT_ALLOWED', 403, 'Thành viên chưa được phép làm việc với Vy');
      }
      const { rows: activeRows } = await sql<{ active: boolean }>`
        SELECT ludy_kernel.member_vy_member_active(${ctx.orgId}::uuid, ${input.userId}::uuid) AS active`.execute(ctx.trx);
      if (activeRows[0]?.active !== true) {
        throw new DomainError('VY_NOT_ALLOWED', 403, 'Thành viên chưa được phép làm việc với Vy');
      }
      if (input.sourceResultId !== undefined) {
        // Acquire FOR SHARE on ludy_meetings.meeting (same meeting lock as meetings.transcript.redact, personal_erase, and delete)
        // before opening the chained meetings.summary run so source_result_id validation sees committed redactions/deletions.
        const { rows: lockRows } = await sql<{ ok: boolean }>`
          SELECT ludy_meetings.meeting_post_call_lock(${ctx.orgId}::uuid, ${input.subjectId!}::uuid, ${input.userId}::uuid) AS ok`.execute(ctx.trx);
        if (lockRows[0]?.ok !== true) {
          throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp không còn tồn tại hoặc đã hết hạn');
        }
      }
      if (dailySnapshot.kind === 'fresh' && commercialBudget !== null) {
        await ctx.trx
          .updateTable('ludy_kernel.budget_policy')
          .set({ hard_stop: false, updated_at: sql<Date>`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('scope', '=', 'org')
          .where('target', '=', '*')
          .where('updated_by', '=', DEPLOYMENT_DEFAULT_SETTER)
          .where('hard_stop', '=', true)
          .execute();
      } else if (dailySnapshot.kind === 'self_host') {
        await ctx.trx
          .updateTable('ludy_kernel.budget_policy')
          .set({ hard_stop: true, updated_at: sql<Date>`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('scope', '=', 'org')
          .where('target', '=', '*')
          .where('updated_by', '=', DEPLOYMENT_DEFAULT_SETTER)
          .where('hard_stop', '=', false)
          .execute();
      }
      const agent = await ensureMemberVyAgent(ctx, feature.module, input.userId, 'Thành viên chưa được phép làm việc với Vy', commercialBudget);
    // System context cannot read member_vy rows on ai_run (member_vy_read checks ctx_acting_user_id()); this worker-only definer rejects active unexpired runs (false -> VY_RUN_BUSY) and closes expired ones so future days are never stranded.
    const { rows: slotRows } = await sql<{ ready: boolean }>`
      SELECT ludy_kernel.member_vy_close_expired_system_run(${agent.id}::uuid, ${input.feature}::text) AS ready`.execute(ctx.trx);
    if (slotRows[0]?.ready !== true) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy đang làm việc này cho bạn; hãy thử lại sau ít giây');
    }
    const runId = randomUUID();
    const resultId = randomUUID();
    const subjectType = isMeetingSubject ? 'meeting' : input.feature;
    const subjectId = input.subjectId ?? randomUUID();
    const runClock = (
      await sql<{ ts: Date }>`SELECT GREATEST(pg_catalog.now(), pg_catalog.clock_timestamp()) AS ts`.execute(ctx.trx)
    ).rows[0]!.ts;
    const expiresAt = new Date(runClock.getTime() + feature.expiryMinutes * 60_000);
    await sql`SAVEPOINT member_vy_run_start_daily`.execute(ctx.trx);
    try {
      await ctx.trx
        .insertInto('ludy_kernel.ai_run')
        .values({
          id: runId,
          org_id: ctx.orgId,
          agent_id: agent.id,
          module: feature.module,
          feature: input.feature,
          status: 'running',
          tainted: true,
          started_at: runClock,
          expires_at: sql<Date>`${runClock}::timestamptz + pg_catalog.make_interval(mins => ${feature.expiryMinutes}::int)`,
        })
        .execute();
      // System context has no SELECT privilege on member_vy_result (member_read uses ctx_acting_user_id()), so use the client-generated id without RETURNING.
      await ctx.trx
        .insertInto('ludy_kernel.member_vy_result')
        .values({
          id: resultId,
          org_id: ctx.orgId,
          member_user_id: input.userId,
          run_id: runId,
          feature: input.feature,
          subject_type: subjectType,
          subject_id: subjectId,
          status: 'running',
          body: null,
          tainted: true,
          private_read: true,
          created_at: runClock,
          expires_at: sql<Date>`${runClock}::timestamptz + pg_catalog.make_interval(days => ${RESULT_DAYS}::int)`,
          source_result_id: input.sourceResultId ?? null,
        })
        .execute();
      await sql`RELEASE SAVEPOINT member_vy_run_start_daily`.execute(ctx.trx);
    } catch (error: unknown) {
      const e = error as { code?: string; constraint?: string; message?: string };
      if (e.code === '23505' && (e.constraint === 'ai_run_one_running_feature_uq' || e.constraint === 'ai_run_one_running_agent_uq')) {
        await sql`ROLLBACK TO SAVEPOINT member_vy_run_start_daily`.execute(ctx.trx);
        throw new DomainError('VY_RUN_BUSY', 409, 'Vy đang làm việc này cho bạn; hãy thử lại sau ít giây');
      }
      if (e.code === '23514' && e.message?.includes('MEMBER_VY_SOURCE_RESULT_GONE')) {
        await sql`ROLLBACK TO SAVEPOINT member_vy_run_start_daily`.execute(ctx.trx);
        throw new DomainError('SOURCE_RESULT_GONE', 409, 'Bản chép lời nguồn không còn tồn tại hoặc đã thay đổi');
      }
      throw error;
    }
    ctx.audit({
      run_id: runId,
      result_id: resultId,
      feature: input.feature,
      module: feature.module,
      user_id: input.userId,
      ...(input.sourceResultId ? { source_result_id: input.sourceResultId } : {}),
    });
    return { agentId: agent.id, runId, resultId, expiresAt: expiresAt.toISOString() };
  },
  });

// The member ends their own running run (#3033): a lost job otherwise holds the member's slot for the feature until the run expires (up to 4 hours for a meeting) and the member
// has no way to free it. Only a running run of the caller's own Vy: another member's run, a finished run and an unknown id all answer `cancelled: false` the same way, so the answer
// tells nothing about a run that is not theirs. It does what the start's supersede and the result store already do in the member's own context (the run is cancelled with the fixed word
// RUN_CANCELLED, its result row fails with the same word); a model call already in flight finishes but cannot store its text, since a store needs a live run.
export const memberVyRunCancel = defineCommand({
  name: 'kernel.member_vy.run.cancel',
  input: z.object({ runId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  target: (input) => ({ type: 'kernel.ai_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ cancelled: boolean }> => {
    const userId = requireUser(ctx);
    const agent = await ctx.trx
      .selectFrom('ludy_kernel.agent')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'member_vy')
      .where('member_user_id', '=', userId)
      .executeTakeFirst();
    if (!agent) return { cancelled: false };
    // The run row is locked first, the same order the result store and the worker's finish take (run, then result), so a store in progress is waited for. A background run's
    // text is stored as `ready` in one transaction and the run is closed in another (the worker's run.finish): in the gap the run still reads `running`, and cancelling it then would
    // leave a cancelled run beside a ready result, which the finish definer says never to record. So the result is read after the lock, in a statement of its own (READ COMMITTED
    // sees what the store committed), and a result that is no longer running leaves the run to the worker's finish: `cancelled: false`.
    const run = await ctx.trx
      .selectFrom('ludy_kernel.ai_run')
      .select(['id', 'feature'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .where('agent_id', '=', agent.id)
      .where('status', '=', 'running')
      .forUpdate()
      .executeTakeFirst();
    if (!run) return { cancelled: false };
    const result = await ctx.trx
      .selectFrom('ludy_kernel.member_vy_result')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', input.runId)
      .where('member_user_id', '=', userId)
      .executeTakeFirst();
    if (result && result.status !== 'running') return { cancelled: false };
    await ctx.trx
      .updateTable('ludy_kernel.ai_run')
      .set({ status: 'cancelled', finished_at: ctx.now, error: 'RUN_CANCELLED' })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .where('agent_id', '=', agent.id)
      .where('status', '=', 'running')
      .execute();
    await ctx.trx
      .updateTable('ludy_kernel.member_vy_result')
      .set({ status: 'failed', error_code: 'RUN_CANCELLED' })
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', input.runId)
      .where('member_user_id', '=', userId)
      .where('status', '=', 'running')
      .execute();
    ctx.audit({ run_id: input.runId, feature: run.feature });
    return { cancelled: true };
  },
});

const zOutcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), body: z.string().min(1).max(MAX_BODY), sourceRevision: z.number().int().min(0).max(2_000_000_000).optional() }),
  z.object({ status: z.literal('failed'), errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/) }),
]);

export const memberVyResultStore = defineCommand({
  name: 'kernel.member_vy.result.store',
  input: z.object({ runId: zId, outcome: zOutcome }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: STORE_WRITES,
  // Also the background run of the member's Vy (ADR-0049 stage B): the worker enters the member's context, and the runtime ran the entry's checks
  // (the member active, vy.use held, no kill switch, no spent budget) before this handler.
  memberVy: { taint: 'propagate' },
  target: (input) => ({ type: 'kernel.ai_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ stored: boolean; status: 'ready' | 'failed' }> => {
    // In member mode the member is the one the context was sealed for; in the member's own session it is the user, who must still hold vy.use.
    const background = ctx.memberVy !== null;
    const userId = ctx.memberVy ? ctx.memberVy.memberUserId : requireUser(ctx);
    // A background run stores into the one run its context was sealed for, never another run of the same member.
    if (ctx.memberVy && input.runId !== ctx.memberVy.runId) throw new DomainError('FORBIDDEN', 403, 'Lượt chạy này không phải của ngữ cảnh hiện tại', { rule: 'member_vy_context' });
    if (!background && !(await mayUseVy(ctx))) throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    // The run must be this member's own Vy run, still running and not expired, and have its result row waiting.
    const run = await ctx.trx
      .selectFrom('ludy_kernel.ai_run as r')
      .innerJoin('ludy_kernel.agent as a', (j) => j.onRef('a.org_id', '=', 'r.org_id').onRef('a.id', '=', 'r.agent_id'))
      .select(['r.id', 'r.module', 'r.feature', 'a.id as agent_id', 'r.status', 'r.expires_at'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.id', '=', input.runId)
      .where('a.kind', '=', 'member_vy')
      .where('a.member_user_id', '=', userId)
      .forUpdate('r')
      .executeTakeFirst();
    const result = run
      ? await ctx.trx
          .selectFrom('ludy_kernel.member_vy_result')
          .select(['id', 'feature', 'subject_type', 'subject_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', '=', input.runId)
          .where('member_user_id', '=', userId)
          .executeTakeFirst()
      : undefined;
    if (!run || !result || run.status !== 'running' || run.expires_at <= ctx.now || result.status !== 'running') {
      throw new DomainError('VY_RUN_NOT_LIVE', 409, 'Lượt làm việc này của Vy đã kết thúc hoặc không còn hiệu lực');
    }
    const featureName = result.feature ?? run.feature;
    if (
      input.outcome.status === 'ready' &&
      featureName &&
      featureName in MEMBER_VY_FEATURES &&
      isCountsOnlyFeature(MEMBER_VY_FEATURES[featureName as MemberVyFeature]) &&
      !isCountsOnlyResultBody(input.outcome.body)
    ) {
      throw new DomainError('VALIDATION', 422, 'Kết quả của lượt chạy hệ thống chỉ được lưu số đếm');
    }
    // #7160: an active kill switch still discards late text (AI_STOPPED), whereas an already-admitted call whose own settled spend
    // pushed the org's budget to its limit keeps its paid result (run.start and the AI meter still enforce budgetSpent and refuse the next call with AI_BUDGET_EXHAUSTED).
    const off = await stopped(ctx, run.module, run.agent_id);
    const outcome = off ? ({ status: 'failed', errorCode: 'AI_STOPPED' } as const) : input.outcome;
    // The flag is the kernel's, never the caller's, and it only ever goes up: a result is inserted private (the member's own text from a
    // subject that is private or whose visibility is unknown) and stays so; a module that can show a subject is org-visible would lower the
    // insert default in its own reviewed change, never here. A run that reads the member's memory or an earlier result inherits the flag.
    const privateRead = true;
    // Each update is guarded by the status it expects and must touch exactly one row: a cancel that committed between the checks above and here
    // (the run row is locked FOR UPDATE, in the order the cancel definer takes its locks: run, then result) leaves nothing to write.
    await sql`SAVEPOINT member_vy_result_store`.execute(ctx.trx);
    let wrote: { numUpdatedRows: bigint };
    try {
      wrote = await ctx.trx
        .updateTable('ludy_kernel.member_vy_result')
        .set(
          outcome.status === 'ready'
            ? { status: 'ready', body: outcome.body, error_code: null, source_revision: outcome.sourceRevision ?? null, private_read: privateRead }
            : { status: 'failed', body: null, error_code: outcome.errorCode, private_read: privateRead },
        )
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', result.id)
        .where('status', '=', 'running')
        .executeTakeFirst();
      await sql`RELEASE SAVEPOINT member_vy_result_store`.execute(ctx.trx);
    } catch (error: unknown) {
      const e = error as { code?: string; message?: string };
      if (e.code === '23514' && e.message?.includes('MEMBER_VY_SOURCE_RESULT_GONE')) {
        await sql`ROLLBACK TO SAVEPOINT member_vy_result_store`.execute(ctx.trx);
        throw new DomainError('SOURCE_RESULT_GONE', 409, 'Bản chép lời nguồn không còn tồn tại hoặc đã thay đổi');
      }
      throw error;
    }
    // In the background the run is closed by the worker afterwards, never here: a member-mode context writes no ai_run row.
    const closed = background
      ? null
      : await ctx.trx
          .updateTable('ludy_kernel.ai_run')
          .set({ status: outcome.status === 'ready' ? 'succeeded' : 'failed', finished_at: ctx.now, error: outcome.status === 'failed' ? outcome.errorCode : null, private_read: privateRead })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', run.id)
          .where('status', '=', 'running')
          .executeTakeFirst();
    if (wrote.numUpdatedRows !== 1n || (closed !== null && closed.numUpdatedRows !== 1n)) {
      throw new DomainError('VY_RUN_NOT_LIVE', 409, 'Lượt làm việc này của Vy đã kết thúc hoặc không còn hiệu lực');
    }
    // Ids, an enum and numbers only. The background context's audit rows are checked by the write guard against exactly these shapes (camel-case keys).
    if (background) ctx.audit({ runId: run.id, resultId: result.id, status: outcome.status, bodyLength: outcome.status === 'ready' ? outcome.body.length : 0 });
    else ctx.audit({ run_id: run.id, result_id: result.id, status: outcome.status, private_read: privateRead, body_length: outcome.status === 'ready' ? outcome.body.length : 0 });
    return { stored: outcome.status === 'ready', status: outcome.status };
  },
});

export const memberVyMemorySave = defineCommand({
  name: 'kernel.member_vy.memory.save',
  input: z.object({ id: zId.optional(), body: z.string().min(1).max(2000) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  target: (input) => ({ type: 'kernel.member_vy_memory', id: input.id ?? '00000000-0000-0000-0000-000000000000' }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const userId = requireUser(ctx);
    if (input.id) {
      const updated = await ctx.trx
        .updateTable('ludy_kernel.member_vy_memory')
        .set({ body: input.body, updated_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .where('member_user_id', '=', userId)
        .returning('id')
        .executeTakeFirst();
      if (!updated) throw new DomainError('MEMORY_NOT_FOUND', 404, 'Không tìm thấy mục ghi nhớ này');
      ctx.audit({ memory_id: updated.id, created: false, body_length: input.body.length });
      return { id: updated.id };
    }
    const created = await ctx.trx
      .insertInto('ludy_kernel.member_vy_memory')
      .values({ org_id: ctx.orgId, member_user_id: userId, body: input.body })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ memory_id: created.id, created: true, body_length: input.body.length });
    return { id: created.id };
  },
});

export const memberVyMemoryDelete = defineCommand({
  name: 'kernel.member_vy.memory.delete',
  input: z.object({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  target: (input) => ({ type: 'kernel.member_vy_memory', id: input.id }),
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    const userId = requireUser(ctx);
    const gone = await ctx.trx
      .deleteFrom('ludy_kernel.member_vy_memory')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .where('member_user_id', '=', userId)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ memory_id: input.id, deleted: gone !== undefined });
    return { deleted: gone !== undefined };
  },
});

export const memberVyResultGet = defineQuery({
  name: 'kernel.member_vy.result.get',
  input: z.object({ runId: zId }),
  access: MEMBER_ROLES,
  handler: async (ctx: QueryContext, input) => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.member_vy_result')
      .select(['id', 'run_id', 'feature', 'subject_type', 'subject_id', 'status', 'error_code', 'source_revision', 'body', 'tainted', 'private_read', 'created_at', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', input.runId)
      .where('member_user_id', '=', userId)
      .executeTakeFirst();
    if (!row) throw new DomainError('RESULT_NOT_FOUND', 404, 'Không tìm thấy kết quả này');
    return {
      id: row.id,
      runId: row.run_id,
      feature: row.feature,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      status: row.status,
      errorCode: row.error_code,
      sourceRevision: row.source_revision,
      body: row.body,
      tainted: row.tainted,
      privateRead: row.private_read,
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
    };
  },
});

// Whether the caller has a run of this feature going (and, with a subject, for that subject): a feature that must not cut off a paid run asks this instead of
// reading the private result rows itself (#2941). The caller's own rows only (the user's own member id is the filter and the rows are sealed to it); no text, no
// id, no subject comes back.
export const memberVyRunLive = defineQuery({
  name: 'kernel.member_vy.run.live',
  input: z.object({ feature: z.enum(FEATURE_KEYS), subjectId: zId.optional() }),
  access: MEMBER_ROLES,
  handler: async (ctx: QueryContext, input): Promise<{ live: boolean }> => {
    const userId = requireUser(ctx);
    let query = ctx.trx
      .selectFrom('ludy_kernel.member_vy_result as v')
      .innerJoin('ludy_kernel.ai_run as r', (j) => j.onRef('r.org_id', '=', 'v.org_id').onRef('r.id', '=', 'v.run_id'))
      .select('v.id')
      .where('v.org_id', '=', ctx.orgId)
      .where('v.member_user_id', '=', userId)
      .where('v.feature', '=', input.feature)
      .where('v.status', '=', 'running')
      .where('r.status', '=', 'running')
      .where('r.expires_at', '>', new Date());
    if (input.subjectId !== undefined) query = query.where('v.subject_id', '=', input.subjectId);
    return { live: (await query.executeTakeFirst()) !== undefined };
  },
});

// The state of the caller's latest run of a feature for one subject, for a screen (#2941): the run id, its state, the fixed error word and when it expires, and
// nothing else (never a body, never a subject). A run that was left running when its run ended or expired shows as failed with RUN_ENDED, never as running for ever.
export const memberVyRunLatest = defineQuery({
  name: 'kernel.member_vy.run.latest',
  input: z.object({ feature: z.enum(FEATURE_KEYS), subjectType: z.string().min(1).max(40), subjectId: zId }),
  access: MEMBER_ROLES,
  handler: async (ctx: QueryContext, input): Promise<{ runId: string; state: 'running' | 'ready' | 'failed'; errorCode: string | null; expiresAt: string } | null> => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.member_vy_result as v')
      .leftJoin('ludy_kernel.ai_run as r', (j) => j.onRef('r.org_id', '=', 'v.org_id').onRef('r.id', '=', 'v.run_id'))
      .select(['v.run_id', 'v.status', 'v.error_code', 'v.expires_at', 'r.status as run_status', 'r.expires_at as run_expires_at'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.member_user_id', '=', userId)
      .where('v.feature', '=', input.feature)
      .where('v.subject_type', '=', input.subjectType)
      .where('v.subject_id', '=', input.subjectId)
      .orderBy('v.created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!row || !['running', 'ready', 'failed'].includes(row.status)) return null;
    const dead = row.status === 'running' && (row.run_status !== 'running' || (row.run_expires_at !== null && row.run_expires_at <= new Date()));
    return {
      runId: row.run_id,
      state: dead ? 'failed' : (row.status as 'running' | 'ready' | 'failed'),
      errorCode: dead ? 'RUN_ENDED' : row.error_code,
      expiresAt: row.expires_at.toISOString(),
    };
  },
});

export const memberVyMemoryList = defineQuery({
  name: 'kernel.member_vy.memory.list',
  input: z.object({}),
  access: MEMBER_ROLES,
  handler: async (ctx: QueryContext) => {
    const userId = requireUser(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.member_vy_memory')
      .select(['id', 'body', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .orderBy('created_at')
      .execute();
    return { entries: rows.map((r) => ({ id: r.id, body: r.body, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() })) };
  },
});

// The meter's two doors for a member-Vy call (decision 6). The agent is the kernel's: the member's own Vy, derived from the sealed user and
// never from the input, so a cap cannot be dodged with another agent id or null, and spend is never charged to another member's agent.
async function ownAgent(ctx: Pick<QueryContext, 'trx' | 'orgId'>, userId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.agent')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', 'member_vy')
    .where('member_user_id', '=', userId)
    .executeTakeFirst();
  return row?.id ?? null;
}

// At most 1e9, six decimals (the cap the Platform PO asked for); anything else is refused by the input check.
const PROJECTED_COST = z.string().regex(/^(?:\d{1,9}(?:\.\d{1,6})?|1000000000(?:\.0{1,6})?)$/);
const ZERO_COST = /^0+(?:\.0+)?$/;

export type MemberVyMeterCheck = { allowed: true } | { allowed: false; scope: 'org' | 'module' | 'agent'; retryAt: string };

async function checkMemberVyKillSwitches(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  module: string,
  agentId: string | null,
): Promise<{ retryAt: string; blocked: { allowed: false; scope: 'org' | 'module' | 'agent'; retryAt: string } | null }> {
  const retryAt = (
    await sql<{ retry_at: Date }>`SELECT ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS retry_at`.execute(ctx.trx)
  ).rows[0]?.retry_at.toISOString() as string;
  // The four kill switches: the org's, the module's, the agent's and the operator's global switch for AI.
  const { rows: switches } = await sql<{ scope: 'org' | 'module' | 'agent' | null; global: boolean }>`
    SELECT (SELECT k.scope FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${module}) OR (k.scope = 'agent' AND k.target = ${agentId}::text))
            ORDER BY CASE k.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
           ludy_kernel.global_kill_switch_on('ai') AS global`.execute(ctx.trx);
  if (switches[0]?.scope) return { retryAt, blocked: { allowed: false, scope: switches[0].scope, retryAt } };
  if (switches[0]?.global) return { retryAt, blocked: { allowed: false, scope: 'org', retryAt } };
  return { retryAt, blocked: null };
}

const buildMemberVyMeterCheck = (billingSnapshot?: BillingSnapshotPort) =>
  defineQuery({
    name: 'kernel.member_vy.meter.check',
    // A call that knows its cost (a transcript translation chunk, #3185) also sends that `projectedCost`, and the check refuses it before the call is made when it would REACH a
    // hard-stop budget: the rule of run.check below (spent + reserved + projected >= the limit), here for the member's own request. A missing or zero projection counts as zero.
    input: z.object({ feature: z.enum(FEATURE_KEYS), projectedCost: PROJECTED_COST.optional() }),
    access: MEMBER_ROLES,
    handler: async (ctx: QueryContext, input): Promise<MemberVyMeterCheck> => {
      const userId = requireUser(ctx);
      if (!(await mayUseVy(ctx))) throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      const module = MEMBER_VY_FEATURES[input.feature].module;
      const agentId = await ownAgent(ctx, userId);
      const { retryAt, blocked } = await checkMemberVyKillSwitches(ctx, module, agentId);
      if (blocked) return blocked;
      const commercial = extractCommercialAiBudget(await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId));
      // The sum is decimal arithmetic in the database (numeric), never a JS number; no projection counts as zero (the entry's own rule: spent + reserved >= limit).
      const projected = input.projectedCost === undefined || ZERO_COST.test(input.projectedCost) ? '0' : input.projectedCost;
      if (commercial !== null) {
        const { rows } = await sql<{ scope: 'org' | 'module' | 'agent' | null; commercial_exhausted: boolean }>`
          SELECT
            (SELECT b.scope FROM ludy_kernel.budget_policy b
             WHERE b.org_id = ${ctx.orgId}::uuid AND b.hard_stop
               AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
               AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::text))
               AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                 + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
                 + ${projected}::numeric >= b.monthly_limit
             ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
            (
              ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
              + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
              + ${projected}::numeric
              >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercial)}
            ) AS commercial_exhausted`.execute(ctx.trx);
        const scope = rows[0]?.scope ?? (rows[0]?.commercial_exhausted ? 'org' : null);
        return scope ? { allowed: false, scope, retryAt } : { allowed: true };
      }
      const { rows } = await sql<{ scope: 'org' | 'module' | 'agent' | null }>`
        SELECT (SELECT b.scope FROM ludy_kernel.budget_policy b
                WHERE b.org_id = ${ctx.orgId}::uuid
                  AND (b.hard_stop OR (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid))
                  AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::text))
                  AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                    + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
                    + ${projected}::numeric >= b.monthly_limit
                ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope`.execute(ctx.trx);
      return rows[0]?.scope ? { allowed: false, scope: rows[0].scope, retryAt } : { allowed: true };
    },
  });

const buildMemberVyMeterReserve = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: 'kernel.member_vy.meter.reserve',
    input: z.strictObject({ feature: z.enum(FEATURE_KEYS), projectedCost: PROJECTED_COST.optional() }),
    risk: 'R1',
    sideEffect: 'internal',
    access: MEMBER_ROLES,
    handler: async (ctx, input): Promise<AiBudgetReserve> => {
      const userId = requireUser(ctx);
      if (!(await mayUseVy(ctx))) throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      const module = MEMBER_VY_FEATURES[input.feature].module;
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring lockAiBudgetOrg.
      const snapshot = await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId);
      const commercialBudget = extractCommercialAiBudget(snapshot);
      // Acquire the per-org AI budget lock before locking the member_vy agent row and reading kill switches so pause/retire and budget checks serialize cleanly.
      await lockAiBudgetOrg(ctx.trx, ctx.orgId);
      const agent = await ctx.trx
        .selectFrom('ludy_kernel.agent')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('kind', '=', 'member_vy')
        .where('member_user_id', '=', userId)
        .forShare()
        .executeTakeFirst();
      if (!agent || agent.status !== 'active') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      const { blocked } = await checkMemberVyKillSwitches(ctx, module, agent.id);
      if (blocked) {
        ctx.audit({ feature: input.feature, module, agent: agent.id, allowed: false, scope: blocked.scope });
        return blocked;
      }
      const projected = input.projectedCost === undefined || ZERO_COST.test(input.projectedCost) ? '0' : input.projectedCost;
      const result = await reserveAiBudget(ctx.trx, {
        orgId: ctx.orgId,
        module,
        agentId: agent.id,
        actorUserId: userId,
        feature: input.feature,
        projectedCost: projected,
        allowDefaultSeed: false,
        commercialBudget,
        snapshotKind: snapshot.kind,
      });
      ctx.audit({
        feature: input.feature,
        module,
        agent: agent.id,
        projectedCost: projected,
        allowed: result.allowed,
        ...(result.allowed ? { reservationId: result.reservationId } : { scope: result.scope }),
      });
      return result;
    },
  });

const buildMemberVyMeterRecord = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: 'kernel.member_vy.meter.record',
    input: z.object({
      feature: z.enum(FEATURE_KEYS),
      inputTokens: z.number().int().min(0).max(100_000_000),
      outputTokens: z.number().int().min(0).max(100_000_000),
      cost: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/),
      reservationId: zId.optional(),
    }),
    risk: 'R1',
    sideEffect: 'internal',
    access: MEMBER_ROLES,
    handler: async (ctx, input): Promise<{ recorded: boolean }> => {
      const userId = requireUser(ctx);
      const agentId = await ownAgent(ctx, userId);
      if (!agentId) throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
      const module = MEMBER_VY_FEATURES[input.feature].module;
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring lockAiBudgetOrg inside recordAiUsageWithOverage.
      const commercialBudget = extractCommercialAiBudget(await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId));
      await recordAiUsageWithOverage(ctx.trx, {
        orgId: ctx.orgId,
        feature: input.feature,
        module,
        agentId,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cost: input.cost,
        reservationId: input.reservationId,
        reservationScope: input.reservationId ? { actorUserId: userId, agentId } : undefined,
        commercialBudget,
      });
      ctx.audit({ feature: input.feature, module, agent: agentId, inputTokens: input.inputTokens, outputTokens: input.outputTokens, cost: input.cost });
      return { recorded: true };
    },
  });

export const memberVyMeterRelease = defineCommand({
  name: 'kernel.member_vy.meter.release',
  input: z.strictObject({ reservationId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  handler: async (ctx, input): Promise<{ released: boolean }> => {
    const userId = requireUser(ctx);
    const agentId = await ownAgent(ctx, userId);
    if (!agentId) {
      ctx.audit({ agent: null, reservationId: input.reservationId, released: false });
      return { released: false };
    }
    const released = await deleteAiBudgetReservation(ctx.trx, ctx.orgId, input.reservationId, { actorUserId: userId, agentId });
    ctx.audit({ agent: agentId, reservationId: input.reservationId, released });
    return { released };
  },
});

// The fixed words a background run of a member's Vy may close under (ai_run.error): the codes its callers emit and nothing else (#2822 part 3b). The database
// holds the same list (ludy_kernel.member_vy_run_error_code_ok, migration 20261215020000) and refuses any other; a unit test ties the two together. A caller maps a
// failure it has no word for to TRANSCRIBE_FAILED (failureCode in apps/kernel/src/meetings-transcribe.ts), never invents one.
export const MEMBER_VY_RUN_ERROR_CODES = [
  'AGENT_FORBIDDEN',
  'AGENT_NOT_ACTIVE',
  'AGENT_NOT_MEMBER_VY',
  'AGENT_RUN_NOT_LIVE',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'AUDIO_NOT_FOUND',
  'FORBIDDEN',
  'MEDIA_KEY_SHREDDED',
  'MEDIA_KEY_UNAVAILABLE',
  'MEETING_NO_AUDIO',
  'MEETING_NOT_FOUND',
  'MEMBER_NOT_ACTIVE',
  'NOT_A_MEMBER',
  'RUN_CANCELLED',
  'TENANT_NOT_ACTIVE',
  'TRANSCRIBE_AUTH',
  'TRANSCRIBE_FAILED',
  'TRANSCRIBE_INVALID_REQUEST',
  'TRANSCRIBE_INVALID_RESPONSE',
  'TRANSCRIBE_NETWORK',
  'TRANSCRIBE_RATE_LIMIT',
  'TRANSCRIBE_TIMEOUT',
  'TRANSCRIBE_UNAVAILABLE',
  'TRANSCRIPT_EMPTY',
  'TRANSCRIPT_RESULT_INVALID',
  'TRANSCRIPT_TOO_LONG',
  'VY_NOT_ALLOWED',
] as const;
export type MemberVyRunErrorCode = (typeof MEMBER_VY_RUN_ERROR_CODES)[number];

// The worker closes the run of a member's background Vy after the member-mode store wrote the result (the context of a member never writes ai_run):
// the system command of the worker login, through ludy_kernel.member_vy_run_finish, which refuses every other caller and answers whether it closed a
// run that was still running. The status and the code are fixed words, never text (the definer checks the code's shape).
export const memberVyRunFinish = defineCommand({
  name: 'kernel.member_vy.run.finish',
  // The status is left out to have it derived from the result (a ready result succeeded, anything else failed); only a cancel says so. The code is one of
  // the definer's fixed words (ludy_kernel.member_vy_run_error_code_ok), which refuses any other.
  input: z.object({ runId: zId, status: z.enum(['succeeded', 'failed', 'cancelled']).optional(), errorCode: z.enum(MEMBER_VY_RUN_ERROR_CODES).nullable() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.ai_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ closed: boolean }> => {
    const { rows } = await sql<{ closed: boolean }>`
      SELECT ludy_kernel.member_vy_run_finish(${input.runId}::uuid, ${input.status ?? null}::text, ${input.errorCode}::text) AS closed`.execute(ctx.trx);
    const closed = rows[0]?.closed === true;
    ctx.audit({ run_id: input.runId, status: input.status ?? 'derived', closed });
    return { closed };
  },
});

// The admit of a background run (ADR-0049 decision 6): entering the member-scoped context re-checks the member, vy.use, the org, module and agent kill
// switches, the global ai switch, the hard-stop budget and that the run is live, so a feature calls this before each model call and the entry is the check.
// It answers nothing but ok.
//
// A call that costs a known amount (a transcription chunk: its measured seconds times the price per second) also sends that `projectedCost`, and the check refuses the call
// before it is made when it would REACH a hard-stop budget (#2863 item 8): spent + projected >= the limit, the entry's own rule (spent >= limit) applied to the spend the call
// would leave, so a run no longer overruns by up to one chunk. A call that would land exactly on the limit is refused too: the budget would then be spent, and the store of the
// run's result (its own entry) would be refused, so the paid text would be thrown away. Only hard stops count, as in ai_budget_exhausted; a soft budget never refuses. The module
// and the agent are the run's own, from the sealed context and never from the input, so a call cannot name another target to dodge a budget. A missing or zero projection is the
// entry's check alone. The sum is decimal arithmetic in the database (numeric), never a JS number. A refusal is the entry's own code, BUDGET_EXHAUSTED, naming the scope as meter.check does.

const buildMemberVyRunCheck = (billingSnapshot?: BillingSnapshotPort) =>
  defineQuery({
    name: 'kernel.member_vy.run.check',
    input: z.object({ projectedCost: PROJECTED_COST.optional() }),
    access: MEMBER_ROLES,
    memberVy: { reads: [] },
    handler: async (ctx: QueryContext, input): Promise<{ ok: true }> => {
      const commercial = extractCommercialAiBudget(await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId));
      const projected = input.projectedCost === undefined || ZERO_COST.test(input.projectedCost) ? '0' : input.projectedCost;
      if (commercial === null && projected === '0') return { ok: true };
      if (!ctx.memberVy) throw new DomainError('FORBIDDEN', 403, 'Chỉ lượt chạy nền của Vy mới kiểm tra được chi phí dự kiến', { rule: 'member_vy_context' });
      const { module, agentId } = ctx.memberVy;
      if (commercial !== null) {
        const { rows } = await sql<{ scope: 'org' | 'module' | 'agent' | null; commercial_exhausted: boolean }>`
          SELECT
            (SELECT b.scope FROM ludy_kernel.budget_policy b
             WHERE b.org_id = ${ctx.orgId}::uuid AND b.hard_stop
               AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
               AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::text))
               AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                 + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
                 + ${projected}::numeric >= b.monthly_limit
             ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
            (
              ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
              + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
              + ${projected}::numeric
              >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercial)}
            ) AS commercial_exhausted`.execute(ctx.trx);
        const scope = rows[0]?.scope ?? (rows[0]?.commercial_exhausted ? 'org' : null);
        if (scope) throw new DomainError('BUDGET_EXHAUSTED', 422, 'Vy đã hết ngân sách tháng này', { scope });
        return { ok: true };
      }
      const { rows } = await sql<{ scope: 'org' | 'module' | 'agent' | null }>`
        SELECT (SELECT b.scope FROM ludy_kernel.budget_policy b
                WHERE b.org_id = ${ctx.orgId}::uuid
                  AND (b.hard_stop OR (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid))
                  AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::text))
                  AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
                    + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
                    + ${projected}::numeric >= b.monthly_limit
                ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope`.execute(ctx.trx);
      const scope = rows[0]?.scope;
      if (scope) throw new DomainError('BUDGET_EXHAUSTED', 422, 'Vy đã hết ngân sách tháng này', { scope });
      return { ok: true };
    },
  });

// The pieces of the recorder's own recording that are going on now, for the recorder's own live notes run (ADR-0052 L4a, #3110). The same shape and the same rules as the
// finished audio below: the database function ludy_meetings.live_for_member_vy is the gate (this run's own context, the meeting its result row names, the run's member the
// recorder and active, the meeting opted into live notes and inside its audio period), each piece carries its own wrapped key (media_key kind live:<seq>, #3109) and never
// plaintext, and the file rows are then read by exactly the ids it returned. An empty answer is not an error: the window simply has nothing new yet.
async function openLivePieces(ctx: CommandContext, meetingId: string, afterSeq: number, limit: number) {
  type Row = { seq: number; length_seconds: number; start_offset_seconds: number; file_id: string; is_english: boolean; key_id: string; wrapped_key: Buffer };
  let rows: Row[];
  try {
    rows = (await sql<Row>`SELECT * FROM ludy_meetings.live_for_member_vy(${ctx.orgId}::uuid, ${meetingId}::uuid, ${afterSeq}::int, ${limit}::int)`.execute(ctx.trx)).rows;
  } catch (error: unknown) {
    const code = /MEETINGS_(RUN_REQUIRED|NOT_RECORDER|KEY_SHREDDED|WORKER_ONLY)/.exec(error instanceof Error ? error.message : '')?.[0];
    if (code === 'MEETINGS_KEY_SHREDDED') throw new DomainError('MEDIA_KEY_SHREDDED', 404, 'Khóa giải mã của bản ghi đã bị hủy');
    if (code) throw new DomainError('FORBIDDEN', 403, 'Lượt chạy này không đọc được bản ghi của cuộc họp này');
    throw error;
  }
  const files = rows.length
    ? await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'storage_key', 'generation', 'size_bytes', 'sha256', 'content_type'])
        .where('org_id', '=', ctx.orgId)
        .where(
          'id',
          'in',
          rows.map((r) => r.file_id),
        )
        .execute()
    : [];
  const byId = new Map(files.map((f) => [f.id, f]));
  ctx.audit({ runId: ctx.memberVy?.runId, subjectId: meetingId, count: rows.length });
  return {
    language: rows[0]?.is_english ? 'en' : 'vi',
    pieces: rows.flatMap((r) => {
      const file = byId.get(r.file_id);
      // A piece whose file row is gone (the final recording landed and the sweep took it) is left out: the window goes on with what is still there.
      if (!file) return [];
      return [
        {
          seq: r.seq,
          lengthSeconds: r.length_seconds,
          startOffsetSeconds: r.start_offset_seconds,
          keyId: r.key_id,
          wrappedKey: r.wrapped_key,
          fileId: r.file_id,
          storageKey: file.storage_key,
          generation: file.generation,
          sizeBytes: Number(file.size_bytes),
          sha256: file.sha256,
          contentType: file.content_type,
        },
      ];
    }),
  };
}

// The recorder's own recording, for the recorder's own transcription run (ADR-0049 decision 8, #2578): the file ids, the order, the offsets and lengths and the
// wrapped key of ONE meeting's audio, never plaintext (the worker fetches and decrypts). The database function ludy_meetings.audio_for_member_vy is the gate:
// it answers only in this run's own context, for the meeting the run's result row names, when the run's member is that meeting's recorder and is active. The
// file rows (visible to every member of the org) are then read by exactly the ids it returned. It is a command, not a query, so that the read is audited (ids and
// a count; the runtime audits no read of a member-scoped context, and a sensitive query is refused to an agent): the one memberVy command beside the store.
export const memberVyMeetingAudioOpen = defineCommand({
  name: 'kernel.member_vy.meeting_audio.open',
  // `live` asks for the pieces of a recording that is going on (ADR-0052 L4a, #3110) instead of the finished audio: the same door, so the audit allowlist and the list of
  // member-mode commands stay as they were. `afterSeq` is the piece the preview has reached and `limit` the window; the run's feature decides which gate answers (the
  // database function of each refuses the other's runs), so a transcription run can never read a live piece nor a live run the finished audio.
  input: z.object({ meetingId: zId, live: z.object({ afterSeq: z.number().int().min(-1).max(100_000), limit: z.number().int().min(1).max(100) }).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  writes: [],
  memberVy: { taint: 'propagate' },
  handler: async (ctx, input) => {
    if (!ctx.memberVy) throw new DomainError('FORBIDDEN', 403, 'Chỉ lượt chạy nền của Vy mới đọc được bản ghi này', { rule: 'member_vy_context' });
    if (input.live) return openLivePieces(ctx, input.meetingId, input.live.afterSeq, input.live.limit);
    type Row = { segment_order: number; start_offset_seconds: number; length_seconds: number; file_id: string; is_english: boolean; key_id: string; wrapped_key: Buffer };
    let rows: Row[];
    try {
      rows = (await sql<Row>`SELECT * FROM ludy_meetings.audio_for_member_vy(${ctx.orgId}::uuid, ${input.meetingId}::uuid)`.execute(ctx.trx)).rows;
    } catch (error: unknown) {
      const code = /MEETINGS_(RUN_REQUIRED|NOT_RECORDER|KEY_SHREDDED|WORKER_ONLY|AUDIO_EXPIRED)/.exec(error instanceof Error ? error.message : '')?.[0];
      if (code === 'MEETINGS_KEY_SHREDDED' || code === 'MEETINGS_AUDIO_EXPIRED') throw new DomainError('MEDIA_KEY_SHREDDED', 404, 'Khóa giải mã của bản ghi đã bị hủy');
      if (code) throw new DomainError('FORBIDDEN', 403, 'Lượt chạy này không đọc được bản ghi của cuộc họp này');
      throw error;
    }
    const first = rows[0];
    if (!first) throw new DomainError('AUDIO_NOT_FOUND', 404, 'Cuộc họp này chưa có âm thanh');
    const files = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'storage_key', 'generation', 'size_bytes', 'sha256', 'content_type'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', rows.map((r) => r.file_id))
      .execute();
    const byId = new Map(files.map((f) => [f.id, f]));
    // The names that may be spoken (#3499): the recorder's own people and the linked party, behind the same gate as the audio (the function runs it again). Raw text people typed: the
    // transcription client cuts and cleans it (normalizeTerms) before anything leaves, and it is never stored or audited here.
    const terms = (await sql<{ term: string }>`SELECT term FROM ludy_meetings.terms_for_member_vy(${ctx.orgId}::uuid, ${input.meetingId}::uuid)`.execute(ctx.trx)).rows.map((r) => r.term);
    // Summary template metadata read strictly under the recorder's member_vy RLS on ludy_meetings.meeting (#13450)
    // so post-call summary chaining uses the meeting's chosen template without adding a text-returning SECURITY DEFINER.
    const meetingMeta = (
      await sql<{
        summary_template: string;
        minutes_template_sections: unknown;
        minutes_template_hash: string | null;
      }>`
        SELECT summary_template, minutes_template_sections, minutes_template_hash
        FROM ludy_meetings.meeting
        WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.meetingId}::uuid
        LIMIT 1
      `.execute(ctx.trx)
    ).rows[0];
    const minutesTemplateSections: TemplateSection[] | null =
      meetingMeta && meetingMeta.minutes_template_sections !== null
        ? parseStoredSections(meetingMeta.minutes_template_sections)
        : null;
    const parsedTemplate = zMeetingSummaryTemplate.safeParse(meetingMeta?.summary_template);
    const summaryTemplate: MeetingSummaryTemplate = parsedTemplate.success ? parsedTemplate.data : 'general';
    ctx.audit({ runId: ctx.memberVy.runId, subjectId: input.meetingId, count: rows.length });
    return {
      language: first.is_english ? 'en' : 'vi',
      terms,
      summaryTemplate,
      minutesTemplateSections,
      minutesTemplateHash: meetingMeta?.minutes_template_hash ?? null,
      keyId: first.key_id,
      wrappedKey: first.wrapped_key,
      segments: rows.map((r) => {
        const file = byId.get(r.file_id);
        if (!file) throw new DomainError('AUDIO_NOT_FOUND', 404, 'Không thấy tệp âm thanh của cuộc họp này');
        return {
          order: r.segment_order,
          startOffsetSeconds: r.start_offset_seconds,
          lengthSeconds: r.length_seconds,
          fileId: r.file_id,
          storageKey: file.storage_key,
          generation: file.generation,
          sizeBytes: Number(file.size_bytes),
          sha256: file.sha256,
          contentType: file.content_type,
        };
      }),
    };
  },
});

// The sweeps of a member's private Vy data (ADR-0049 decision 3, #2822), the system commands of the worker's daily member-vy-sweep job: results past
// their expires_at, and a former member's results and memory. Both reach the rows only through definers that answer a count, never text; the audit
// carries counts and ids. The worker finds the orgs and the users to ask about through ludy_kernel.member_vy_results_due and member_vy_former_members_due.
// The sweep commands run as the worker's system actor only: the access list already says so, and the handler says it again, so a loosened access never opens them to a person.
function requireSystem(ctx: Pick<CommandContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình nền mới dọn được dữ liệu riêng của Vy');
}

const EXPIRE_BATCH = 1000;
// Batches one run removes at most (1,000 results each): the rest wait for the next night, so one org cannot hold the worker.
const EXPIRE_MAX_BATCHES = 50;

export const memberVyResultsExpire = defineCommand({
  name: 'kernel.vy_data.results.expire',
  input: z.strictObject({}),
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  handler: async (ctx): Promise<{ removed: number }> => {
    requireSystem(ctx);
    let removed = 0;
    for (let batch = 0; batch < EXPIRE_MAX_BATCHES; batch += 1) {
      const { rows } = await sql<{ n: string }>`SELECT ludy_kernel.member_vy_results_expire(${EXPIRE_BATCH}::int) AS n`.execute(ctx.trx);
      const n = Number(rows[0]?.n ?? 0);
      removed += n;
      if (n < EXPIRE_BATCH) break;
    }
    ctx.audit({ removed });
    return { removed };
  },
});

export const memberVyMemberDataPurge = defineCommand({
  name: 'kernel.vy_data.member_data.purge',
  input: z.strictObject({ userId: zId }),
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  handler: async (ctx, input): Promise<{ removed: number }> => {
    requireSystem(ctx);
    const { rows } = await sql<{ n: string }>`SELECT ludy_kernel.member_vy_member_data_purge(${ctx.orgId}::uuid, ${input.userId}::uuid) AS n`.execute(ctx.trx);
    const removed = Number(rows[0]?.n ?? 0);
    ctx.audit({ userId: input.userId, removed });
    return { removed };
  },
});

const SUBJECT_DROP_WRITES = [
  tableWrite(kernelManifest.tables, 'ludy_kernel', 'ai_run', ['status', 'finished_at', 'error', 'private_read']),
  tableWrite(kernelManifest.tables, 'ludy_kernel', 'member_vy_result', ['org_id', 'id']),
];

// Drops the calling member's own saved Vy results (and cancels any still-running runs) for one subject,
// e.g. when a draft meeting is redacted so unredacted private results cannot be re-copied later (#4001).
// User-only R1 internal command; holds no memberVy flag and locks ai_run before member_vy_result.
export const memberVySubjectResultsDrop = defineCommand({
  name: 'kernel.member_vy.subject_results.drop',
  input: z.strictObject({
    subjectType: z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/),
    subjectId: zId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: SUBJECT_DROP_WRITES,
  handler: async (ctx, input): Promise<{ subjectType: string; subjectId: string; cancelled: number; removed: number }> => {
    const userId = requireUser(ctx);
    let cancelled = 0;
    let removed = 0;
    const runById = new Map<string, { id: string; status: string }>();
    let maxLockedRunId: string | null = null;
    for (let pass = 0; pass < 5; pass += 1) {
      const seenRunIds = [...runById.keys()];
      const { rows: runs } = await sql<{ id: string; status: string }>`
        SELECT r.id, r.status
        FROM ludy_kernel.ai_run r
        JOIN ludy_kernel.agent a
          ON a.org_id = r.org_id
         AND a.id = r.agent_id
         AND a.kind = 'member_vy'
         AND a.member_user_id = ${userId}::uuid
        WHERE r.org_id = ${ctx.orgId}::uuid
          ${seenRunIds.length > 0 ? sql`AND NOT (r.id = ANY(${sql.val(seenRunIds)}::uuid[]))` : sql``}
          ${maxLockedRunId !== null ? sql`AND r.id > ${maxLockedRunId}::uuid` : sql``}
          AND r.id IN (
            SELECT v.run_id
            FROM ludy_kernel.member_vy_result v
            WHERE v.org_id = ${ctx.orgId}::uuid
              AND v.member_user_id = ${userId}::uuid
              AND v.subject_type = ${input.subjectType}
              AND v.subject_id = ${input.subjectId}::uuid
          )
        ORDER BY r.id
        FOR UPDATE OF r`.execute(ctx.trx);
      for (const r of runs) {
        const normalizedId = r.id.toLowerCase();
        runById.set(normalizedId, { id: normalizedId, status: r.status });
        if (maxLockedRunId === null || normalizedId > maxLockedRunId) {
          maxLockedRunId = normalizedId;
        }
      }

      const { rows: results } = await sql<{ id: string; run_id: string; status: string; private_read: boolean }>`
        SELECT v.id, v.run_id, v.status, v.private_read
        FROM ludy_kernel.member_vy_result v
        WHERE v.org_id = ${ctx.orgId}::uuid
          AND v.member_user_id = ${userId}::uuid
          AND v.subject_type = ${input.subjectType}
          AND v.subject_id = ${input.subjectId}::uuid
        ORDER BY v.id`.execute(ctx.trx);

      const missingRunIds = [...new Set(results.filter((v) => !runById.has(v.run_id.toLowerCase())).map((v) => v.run_id.toLowerCase()))];
      if (missingRunIds.length > 0) {
        if ((maxLockedRunId !== null && missingRunIds.some((id) => id <= maxLockedRunId!)) || pass === 4) {
          throw new DomainError('VY_RUN_BUSY', 409, 'A private Vy run for this item just started; try again');
        }
        continue;
      }

      const eligible = results.filter((v) => runById.has(v.run_id.toLowerCase()));
      if (eligible.length > 0) {
        const resultIds = eligible.map((r) => r.id);
        await sql`
          SELECT v.id
          FROM ludy_kernel.member_vy_result v
          WHERE v.org_id = ${ctx.orgId}::uuid AND v.id = ANY(${sql.val(resultIds)}::uuid[])
          ORDER BY v.id
          FOR UPDATE OF v`.execute(ctx.trx);

        for (const v of eligible) {
          const run = runById.get(v.run_id.toLowerCase());
          if (!run || run.status !== 'running') continue;
          if (v.status === 'ready') {
            await sql`
              UPDATE ludy_kernel.ai_run
              SET status = 'succeeded', finished_at = pg_catalog.now(), error = NULL, private_read = private_read OR ${v.private_read}
              WHERE org_id = ${ctx.orgId}::uuid AND id = ${v.run_id}::uuid AND status = 'running'`.execute(ctx.trx);
            run.status = 'succeeded';
          } else {
            const res = await sql`
              UPDATE ludy_kernel.ai_run
              SET status = 'cancelled', finished_at = pg_catalog.now(), error = 'SUBJECT_REDACTED'
              WHERE org_id = ${ctx.orgId}::uuid AND id = ${v.run_id}::uuid AND status = 'running'`.execute(ctx.trx);
            cancelled += Number(res.numAffectedRows ?? 0);
            run.status = 'cancelled';
          }
        }

        const del = await sql`
          DELETE FROM ludy_kernel.member_vy_result v
          WHERE v.org_id = ${ctx.orgId}::uuid
            AND v.member_user_id = ${userId}::uuid
            AND v.id = ANY(${sql.val(resultIds)}::uuid[])`.execute(ctx.trx);
        removed += Number(del.numAffectedRows ?? 0);
      }
      break;
    }
    ctx.audit({ subjectType: input.subjectType, subjectId: input.subjectId, cancelled, removed });
    return { subjectType: input.subjectType, subjectId: input.subjectId, cancelled, removed };
  },
});

export function buildMemberVyCommands(options?: { billingSnapshot?: BillingSnapshotPort | undefined }) {
  const snap = options?.billingSnapshot;
  return [
    buildMemberVyRunStart(snap),
    buildMemberVyRunStartDaily(snap),
    memberVyRunCancel,
    memberVyResultStore,
    memberVyMemorySave,
    memberVyMemoryDelete,
    buildMemberVyMeterReserve(snap),
    buildMemberVyMeterRecord(snap),
    memberVyMeterRelease,
    memberVyRunFinish,
    memberVyMeetingAudioOpen,
    memberVyResultsExpire,
    memberVyMemberDataPurge,
    memberVySubjectResultsDrop,
  ];
}

export function buildMemberVyQueries(options?: { billingSnapshot?: BillingSnapshotPort | undefined }) {
  const snap = options?.billingSnapshot;
  return [
    memberVyResultGet,
    memberVyMemoryList,
    buildMemberVyMeterCheck(snap),
    buildMemberVyRunCheck(snap),
    memberVyRunLive,
    memberVyRunLatest,
  ];
}

