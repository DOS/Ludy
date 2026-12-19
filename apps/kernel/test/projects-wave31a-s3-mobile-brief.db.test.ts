// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 31A Slice 3 (#10137): Metered @Vy Mobile Daily Brief for Teamwork.
// Covers:
//   - Caller-scoped aggregation from notes.my_work + projects.today (zero private note body leakage to brief,
//     prompt, or org audit_event; zero retainer fees or financial amounts in brief/prompt).
//   - Non-manager redaction & zero private-project existence oracle (member sees only own todos/tasks and zero
//     retainer/budget/cost alerts or private projects).
//   - Viewer AI denial (aiState: 'forbidden', zero LLM calls, empty facts).
//   - AI-off deterministic VI/EN fallback (source: 'deterministic', tainted: false).
//   - AI-on metered path via withAiScope under feature 'projects.mobile_daily_brief' (zero PII in meter).
//   - Org AI kill switch -> aiState: 'paused' (0 LLM calls), AiBudgetExhaustedError -> aiState: 'budget'.
//   - Cross-org RLS isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  teamworkMobileDailyBriefPrompt,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTeamworkMobileDailyBriefResult,
  type MyWork,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectsMobileDailyBriefStatus,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  buildTeamworkMobileDailyBriefSource,
  prepareTeamworkMobileDailyBrief,
  teamworkMobileDailyBriefAi,
} from '../src/teamwork-mobile-brief-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addIsoDays(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + deltaDays));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

suite('Projects Wave 31A Slice 3: Metered @Vy Mobile Daily Brief for Teamwork (#10137)', () => {
  const dbName = `ludy_test_w31a_s3_mobile_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces caller scope, non-manager redaction, private-note silence, viewer AI denial, metered Vy brief, kill switch, budget fallback, and cross-org RLS', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w31as3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w31as3.test`,
      name: 'Owner',
    });
    const ordinaryMember = await upsertIdentity(db, {
      issuer: 'w31as3',
      subject: `member-${tag}`,
      email: `member-${tag}@w31as3.test`,
      name: 'Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w31as3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w31as3.test`,
      name: 'Viewer',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w31as3',
      subject: `other-${tag}`,
      email: `other-${tag}@w31as3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W31A S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W31A S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
      [orgId, ordinaryMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId, mfa = false) =>
      rt.execute<O>(cmd, input, {
        actor: mfa ? asMfa(uid) : asUser(uid),
        orgId: targetOrgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const { rows: clockRows } = await adminPool.query<{ today_vn: string }>(
      `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn`,
    );
    const todayVn = clockRows[0]!.today_vn;
    const yesterdayVn = addIsoDays(todayVn, -1);
    const renewalUrgentOn = addIsoDays(todayVn, 5);
    const timeZone = 'Asia/Ho_Chi_Minh';

    // 1) Owner creates a private note whose secret body MUST NEVER appear in brief, prompt, or org audit.
    const SECRET_NOTE_BODY = 'TOP_SECRET_PRIVATE_NOTE_BODY_999';
    await exec(owner, 'notes.note.create', {
      title: 'Private Founder Reflection',
      body: SECRET_NOTE_BODY,
      visibility: 'private',
    });

    // 2) Owner creates an overdue personal to-do and a today personal to-do.
    await exec(owner, 'notes.todo.create', {
      title: 'Owner Overdue Todo',
      dueOn: yesterdayVn,
      timeZone,
    });
    await exec(owner, 'notes.todo.create', {
      title: 'Owner Today Todo',
      dueOn: todayVn,
      timeZone,
    });

    // 3) Seat for ordinaryMember + member's own personal to-do.
    const { positionId: memberSeatId } = await exec<{ positionId: string }>(
      owner,
      'kernel.position.create',
      { title: 'Operations Specialist', module: 'kernel', roleKey: 'staff' },
      orgId,
      true,
    );
    await exec(
      owner,
      'kernel.position.assign',
      { id: memberSeatId, holder: { type: 'user', userId: ordinaryMember } },
      orgId,
      true,
    );
    await exec(ordinaryMember, 'notes.todo.create', {
      title: 'Member Personal Todo',
      dueOn: yesterdayVn,
      timeZone,
    });

    // 4) Org-visible retainer project with over-cap burn (manager-only alert + fee must never leak).
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Public SME Retainer',
      visibility: 'org',
      billingMode: 'retainer',
    });
    await exec(owner, 'projects.retainer.update_config', {
      projectId: orgProjId,
      cadence: 'monthly',
      hoursCap: '20',
      feeAmount: '15000000',
      feeCurrency: 'VND',
      autoRollover: true,
      renewalOn: renewalUrgentOn,
    });
    const doneTask = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Deliver Retainer Sprint',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.time.log', {
      projectId: orgProjId,
      taskId: doneTask.taskId,
      durationMinutes: 1320, // 22h > 20h cap -> over_100
      billable: true,
      startedAt: `${todayVn}T09:00:00.000+07:00`,
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Member Assigned Task',
      assigneePositionId: memberSeatId,
      due: new Date(`${todayVn}T00:30:00.000+07:00`).toISOString(), // 17:30Z previous UTC day, still todayVn in Asia/Ho_Chi_Minh
      status: 'in_progress',
    });

    // 5) Private retainer project visible ONLY to owner (must never exist as an oracle for member/viewer).
    const { projectId: secretProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Secret Offshore Contract',
      visibility: 'private',
      memberUserIds: [owner],
      billingMode: 'retainer',
    });
    await exec(owner, 'projects.retainer.update_config', {
      projectId: secretProjId,
      cadence: 'monthly',
      hoursCap: '10',
      feeAmount: '2500.5',
      feeCurrency: 'USD',
      autoRollover: true,
      renewalOn: renewalUrgentOn,
    });

    async function loadSourceFor(uid: string, targetOrgId = orgId) {
      const [status, todayItems] = await Promise.all([
        query<ProjectsMobileDailyBriefStatus>(uid, 'projects.mobile.daily_brief_status', {}, targetOrgId),
        query<TodayItem[]>(uid, 'projects.today', {}, targetOrgId),
      ]);
      const myWork = status.aiAllowed
        ? await query<MyWork>(uid, 'notes.my_work', { timeZone, sort: 'manual' }, targetOrgId)
        : null;
      return buildTeamworkMobileDailyBriefSource({
        asOfDate: todayVn,
        timeZone,
        role: status.role,
        aiAllowed: status.aiAllowed,
        aiStopped: status.aiStopped,
        aiBudgetSpent: status.aiBudgetSpent,
        myWork,
        todayItems,
        notesAvailable: myWork !== null,
      });
    }

    // A) Owner deterministic AI-off brief: includes owner todos + manager retainer alert count, zero fees, zero private note body.
    const ownerSource = await loadSourceFor(owner);
    expect(ownerSource.aiAllowed).toBe(true);
    expect(ownerSource.counts.overdueCount).toBeGreaterThanOrEqual(1);
    expect(ownerSource.counts.todayCount).toBeGreaterThanOrEqual(1);
    expect(ownerSource.riskBadges.some((b) => b.kind === 'retainer_alert')).toBe(true);

    const ownerAiOff = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(null, new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 60 })),
      orgId,
      owner,
      ownerSource,
      'vi',
    );
    expect(() => zTeamworkMobileDailyBriefResult.parse(ownerAiOff)).not.toThrow();
    expect(ownerAiOff.aiState).toBe('off');
    expect(ownerAiOff.source).toBe('deterministic');
    expect(ownerAiOff.tainted).toBe(false);
    expect(ownerAiOff.markdown).toContain('Owner Overdue Todo');
    expect(ownerAiOff.markdown).not.toContain('Member Personal Todo');
    expect(ownerAiOff.markdown).not.toContain(SECRET_NOTE_BODY);
    expect(ownerAiOff.markdown).not.toContain('15000000');
    expect(ownerAiOff.markdown).not.toContain('15.000.000');
    expect(ownerAiOff.markdown).not.toContain('2500');
    expect(ownerAiOff.markdown).not.toContain('VND');
    expect(ownerAiOff.markdown).not.toContain('USD');

    const ownerPrompt = teamworkMobileDailyBriefPrompt({
      language: 'vi',
      asOfDate: ownerSource.asOfDate,
      timeZone: ownerSource.timeZone,
      counts: ownerSource.counts,
      topPriorities: ownerSource.topPriorities,
      riskBadges: ownerSource.riskBadges,
    });
    expect(ownerPrompt).not.toContain(SECRET_NOTE_BODY);
    expect(ownerPrompt).not.toContain('15000000');
    expect(ownerPrompt).not.toContain('2500');

    // Verify private note body never landed in ludy_kernel.audit_event.
    const auditLeak = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`,
      [orgId, `%${SECRET_NOTE_BODY}%`],
    );
    expect(Number(auditLeak.rows[0]?.n ?? '0')).toBe(0);

    // B) Ordinary member: sees own todo + assigned task, zero retainer/budget alerts, zero private project oracle.
    const memberSource = await loadSourceFor(ordinaryMember);
    expect(memberSource.aiAllowed).toBe(true);
    expect(memberSource.topPriorities.map((p) => p.title)).toContain('Member Personal Todo');
    expect(memberSource.topPriorities.map((p) => p.title)).toContain('Member Assigned Task');
    expect(memberSource.topPriorities.map((p) => p.title)).not.toContain('Owner Overdue Todo');
    const memberAssigned = memberSource.topPriorities.find((p) => p.title === 'Member Assigned Task');
    expect(memberAssigned?.dueOn).toBe(todayVn);
    expect(memberSource.riskBadges.find((b) => b.kind === 'retainer_alert')).toBeUndefined();
    expect(memberSource.riskBadges.find((b) => b.kind === 'budget_alert')).toBeUndefined();
    expect(memberSource.riskBadges.find((b) => b.kind === 'cost_margin_alert')).toBeUndefined();

    const memberBriefEn = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(null, new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 60 })),
      orgId,
      ordinaryMember,
      memberSource,
      'en',
    );
    expect(memberBriefEn.source).toBe('deterministic');
    expect(memberBriefEn.markdown).not.toContain('Secret Offshore Contract');
    expect(memberBriefEn.markdown).not.toContain('Owner Overdue Todo');
    expect(memberBriefEn.markdown).not.toContain('15000000');

    // C) Viewer: denied AI spend (aiState: 'forbidden', zero LLM calls, empty facts).
    let viewerCalls = 0;
    const viewerReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'test' },
      {
        teamworkMobileDailyBrief: async () => {
          viewerCalls += 1;
          return { output: { bullets: ['a', 'b'] } };
        },
      },
    );
    const viewerSource = await loadSourceFor(viewer);
    expect(viewerSource.aiAllowed).toBe(false);
    expect(viewerSource.topPriorities).toEqual([]);
    expect(viewerSource.riskBadges).toEqual([]);

    const viewerBrief = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(viewerReader, new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 60 })),
      orgId,
      viewer,
      viewerSource,
      'vi',
    );
    expect(viewerCalls).toBe(0);
    expect(viewerBrief.aiState).toBe('forbidden');
    expect(viewerBrief.source).toBe('deterministic');
    expect(viewerBrief.tainted).toBe(false);

    // D) Metered AI-on path under withAiScope records feature 'projects.mobile_daily_brief' with zero PII,
    // and releases the DraftBudget running lock so sequential calls succeed.
    const meterRecords: Array<{ feature: string; orgId: string }> = [];
    const spyMeter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        meterRecords.push({ feature: entry.feature, orgId: entry.orgId });
      },
    };
    const meteredReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'test' },
      {
        teamworkMobileDailyBrief: async () =>
          metered('projects.mobile_daily_brief', async () => ({
            output: {
              bullets: [
                `Hom nay ban co ${ownerSource.counts.overdueCount} viec qua han va ${ownerSource.counts.todayCount} viec hom nay.`,
                `Uu tien xu ly Owner Overdue Todo truoc va kiem tra ${ownerSource.counts.riskAlertCount} canh bao rui ro.`,
              ],
            },
            usage: { inputTokens: 110, outputTokens: 55 },
          })),
      },
    );
    const sharedBudget = new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 60 });
    const aiOnResult = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(meteredReader, sharedBudget),
      orgId,
      owner,
      ownerSource,
      'vi',
      { meter: spyMeter },
    );
    expect(aiOnResult.aiState).toBe('used');
    expect(aiOnResult.source).toBe('ai');
    expect(aiOnResult.tainted).toBe(true);

    const secondAiOnResult = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(meteredReader, sharedBudget),
      orgId,
      owner,
      ownerSource,
      'en',
      { meter: spyMeter },
    );
    expect(secondAiOnResult.aiState).toBe('used');
    expect(secondAiOnResult.source).toBe('ai');
    expect(meterRecords).toEqual([
      { feature: 'projects.mobile_daily_brief', orgId },
      { feature: 'projects.mobile_daily_brief', orgId },
    ]);

    // E) AiBudgetExhaustedError degrades cleanly to deterministic 'budget' fallback.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => undefined,
    };
    const budgetResult = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(meteredReader, sharedBudget),
      orgId,
      owner,
      ownerSource,
      'vi',
      { meter: exhaustedMeter },
    );
    expect(budgetResult.aiState).toBe('budget');
    expect(budgetResult.source).toBe('deterministic');
    expect(budgetResult.tainted).toBe(false);

    // F) Org kill switch -> projects.mobile.daily_brief_status sets aiStopped=true -> aiState: 'paused' (0 LLM calls).
    await exec(
      owner,
      'kernel.agent.kill_switch.engage',
      { scope: 'org', target: '*', reason: 'Wave 31A S3 test pause' },
      orgId,
      true,
    );
    const pausedSource = await loadSourceFor(owner);
    expect(pausedSource.aiStopped).toBe(true);
    let pausedCalls = 0;
    const pausedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'test' },
      {
        teamworkMobileDailyBrief: async () => {
          pausedCalls += 1;
          return { output: { bullets: ['a', 'b'] } };
        },
      },
    );
    const pausedResult = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(pausedReader, sharedBudget),
      orgId,
      owner,
      pausedSource,
      'vi',
      { meter: spyMeter },
    );
    expect(pausedCalls).toBe(0);
    expect(pausedResult.aiState).toBe('paused');
    expect(pausedResult.source).toBe('deterministic');
    expect(pausedResult.tainted).toBe(false);

    // G) Cross-org RLS isolation: otherOrgOwner sees zero Org A items/alerts.
    const otherSource = await loadSourceFor(otherOrgOwner, otherOrgId);
    expect(otherSource.topPriorities).toEqual([]);
    expect(otherSource.riskBadges).toEqual([]);
    expect(otherSource.counts.overdueCount).toBe(0);
    expect(otherSource.counts.riskAlertCount).toBe(0);
    const otherBrief = await prepareTeamworkMobileDailyBrief(
      teamworkMobileDailyBriefAi(meteredReader, sharedBudget),
      otherOrgId,
      otherOrgOwner,
      otherSource,
      'vi',
      { meter: spyMeter },
    );
    expect(otherBrief.aiState).toBe('empty');
    expect(otherBrief.source).toBe('deterministic');
  });
});
