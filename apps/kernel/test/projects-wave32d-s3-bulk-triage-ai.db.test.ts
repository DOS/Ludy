// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 32D Slice 3 (#10296):
// Metered @Vy Bulk Triage Helper on Multi-Select Bar.
// Covers:
//   - WRITERS access gate: viewer rejected with 403 FORBIDDEN (zero AI calls)
//   - Archived project rejected with 409 PROJECT_ARCHIVED (zero AI calls)
//   - Cross-org, cross-project, and hidden legal_entity (le_scope) task IDs rejected with 404 TASK_NOT_FOUND
//   - Candidate seats strictly filtered by ludy_kernel.position_reads_legal_entity across all batch legal_entity_ids
//     and strictly omit user email addresses (PII minimization)
//   - checkedOutCount and per-task existingLabelIds/existingLabelCount accuracy; cycles omitted when cycles_enabled = false
//   - Metered AI call via withAiScope under 'projects.bulk_triage_suggest' with zero raw PII passed to meter
//   - Pre-check short-circuits (kill switch -> 'paused', budget exhausted -> 'budget', AI off -> 'off',
//     DraftBudget -> 'busy', refused output -> 'refused') returning valid deterministic fallback
//   - Strictly read-only: zero mutations to ludy_kernel.task, ludy_projects.project_task,
//     ludy_projects.project_task_label, or audit_event
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBulkTriageSuggestResult,
  type ProjectLabelMutateResult,
  type ProjectMilestoneMutateResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectTaskBulkTriageSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareBulkTriageSuggest,
  projectBulkTriageAi,
} from '../src/project-bulk-triage-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 32D Slice 3: Metered @Vy Bulk Triage Helper (#10296)', () => {
  const dbName = `ludy_test_w32d_s3_bulk_triage_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('enforces WRITERS, archived, cross-org/project/le_scope isolation, seat le_scope & PII filtering, metering, pre-checks, and zero mutations', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const ownerEmail = `owner-secret-${tag}@w32ds3.test`;
    const memberEmail = `member-secret-${tag}@w32ds3.test`;
    const viewerEmail = `viewer-secret-${tag}@w32ds3.test`;

    const owner = await upsertIdentity(db, {
      issuer: 'w32ds3',
      subject: `owner-${tag}`,
      email: ownerEmail,
      name: 'Nguyen Minh Owner',
    });
    const branchMember = await upsertIdentity(db, {
      issuer: 'w32ds3',
      subject: `member-${tag}`,
      email: memberEmail,
      name: 'Tran Bao Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w32ds3',
      subject: `viewer-${tag}`,
      email: viewerEmail,
      name: 'Le Hoa Viewer',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w32ds3',
      subject: `other-${tag}`,
      email: `other-${tag}@w32ds3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W32D S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W32D S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
      [orgId, branchMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId, mfa = false) =>
      rt.execute<O>(cmd, input, {
        actor: mfa ? asMfa(uid) : asUser(uid),
        orgId: targetOrgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Seed two legal entities (leA default, leB branch) and positions with distinct le_scope.
    const leA = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgId],
      )
    ).rows[0]?.id as string;
    const leB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Branch B', 'branch', $2) RETURNING id`,
        [orgId, owner],
      )
    ).rows[0]?.id as string;

    // Restrict branchMember to leA only and viewer to leB only via role_assignment.
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4),
              ($1, $5, 'external_accountant', $6, $4)`,
      [orgId, branchMember, leA, owner, viewer, leB],
    );

    const seatAllId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
         VALUES ($1, 'Lead Full Scope', 'projects', 'projects.lead', $2, ARRAY['*']::text[], 'active')
         RETURNING id`,
        [orgId, owner],
      )
    ).rows[0]?.id as string;

    const seatBOnlyId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
         VALUES ($1, 'Seat Branch B Only', 'projects', 'projects.member', $2, ARRAY[$3]::text[], 'active')
         RETURNING id`,
        [orgId, viewer, leB],
      )
    ).rows[0]?.id as string;

    const vacantSeatBOnlyId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
         VALUES ($1, 'Vacant Branch B Seat', 'projects', 'projects.member', NULL, ARRAY[$2]::text[], 'active')
         RETURNING id`,
        [orgId, leB],
      )
    ).rows[0]?.id as string;

    // Create active project (cyclesEnabled = true), second project, and archived project.
    const { projectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Web Ban Hang SME',
      visibility: 'org',
      memberUserIds: [owner, branchMember, viewer],
    });
    await exec(owner, 'projects.project.update', { projectId, cyclesEnabled: true });
    await exec(owner, 'projects.column.init_defaults', { projectId });

    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Other Project',
      visibility: 'org',
    });
    const { taskId: otherProjectTaskId } = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: otherProjectId,
      title: 'Other project task',
      assigneePositionId: null,
    });

    const { projectId: archivedProjectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Archived Project',
      visibility: 'org',
    });
    const { taskId: archivedTaskId } = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: archivedProjectId,
      title: 'Archived task',
      assigneePositionId: null,
    });
    await exec(owner, 'projects.project.archive', { projectId: archivedProjectId });

    const { projectId: noCyclesProjectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'No Cycles Project',
      visibility: 'org',
    });
    const { taskId: noCyclesTaskId } = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: noCyclesProjectId,
      title: 'Task without cycles',
      assigneePositionId: null,
    });

    // Seed tasks in main project: t1 (leA), t2 (leA, checked out), tHidden (leB).
    const insertTask = async (title: string, entityId: string): Promise<string> => {
      const id = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status, tainted)
           VALUES ($1, $2, 'human', 'user', $3, 'todo', true) RETURNING id`,
          [orgId, title, entityId],
        )
      ).rows[0]?.id as string;
      await exec(owner, 'projects.task.add', { projectId, taskId: id });
      return id;
    };

    const t1 = await insertTask('Sua loi thanh toan tren mobile', leA);
    const t2 = await insertTask('Sua loi gio hang bi crash', leA);
    const tHidden = await insertTask('Cong viec chi nhanh B', leB);

    // Check out t2 with an active agent run.
    const agentId = randomUUID();
    const agentPosId = randomUUID();
    const runId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
       VALUES ($1, $2, 'finance.chief_accountant', 'Ly Test Agent', 'org_chart', 'R1', 'active', $3)`,
      [orgId, agentId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, le_scope, status)
       VALUES ($1, $2, 'AI Coworker Seat', 'projects', 'projects.member', $3, ARRAY['*']::text[], 'active')`,
      [orgId, agentPosId, agentId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
       VALUES ($1, $2, $3, 'projects', 'running', false, now(), now() + interval '20 minutes')`,
      [orgId, runId, agentId],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.task
          SET assignee_position_id = $3,
              checkout_run_id = $4,
              lock_expires_at = now() + interval '15 minutes'
        WHERE org_id = $1 AND id = $2`,
      [orgId, t2, agentPosId, runId],
    );

    // Create milestone, completed cycle first (avoid 409 ACTIVE_CYCLE_EXISTS), then active cycle, and labels.
    const { milestone } = await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.create', {
      projectId,
      name: 'Moc 1',
    });
    const { cycle: doneCycle } = await exec<{ cycle: { id: string } }>(owner, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 0',
      startsOn: '2026-11-01',
      endsOn: '2026-11-14',
    });
    await exec(owner, 'projects.cycle.start', { projectId, cycleId: doneCycle.id });
    await exec(owner, 'projects.cycle.complete', {
      projectId,
      cycleId: doneCycle.id,
      carryover: { mode: 'none' },
    });

    const { cycle: activeCycle } = await exec<{ cycle: { id: string } }>(owner, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 1',
      startsOn: '2026-12-01',
      endsOn: '2026-12-14',
    });
    await exec(owner, 'projects.cycle.start', { projectId, cycleId: activeCycle.id });

    const { label: bugLabel } = await exec<ProjectLabelMutateResult>(owner, 'projects.label.create', {
      projectId,
      name: 'loi',
      colorToken: 'destructive',
    });
    const { label: mobileLabel } = await exec<ProjectLabelMutateResult>(owner, 'projects.label.create', {
      projectId,
      name: 'mobile',
      colorToken: 'label-blue',
    });
    await exec(owner, 'projects.task.set_metadata', {
      projectId,
      taskId: t1,
      labelIds: [bugLabel.id],
    });

    // 1. Viewer rejected (403 FORBIDDEN).
    await expect(
      query(viewer, 'projects.task.bulk_triage_source', { projectId, taskIds: [t1] }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Archived project rejected (409 PROJECT_ARCHIVED).
    await expect(
      query(owner, 'projects.task.bulk_triage_source', {
        projectId: archivedProjectId,
        taskIds: [archivedTaskId],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // 3. Cross-org, cross-project, and hidden le_scope task IDs rejected (404 TASK_NOT_FOUND).
    await expect(
      query(otherOrgOwner, 'projects.task.bulk_triage_source', { projectId, taskIds: [t1] }, otherOrgId),
    ).rejects.toThrow();
    await expect(
      query(owner, 'projects.task.bulk_triage_source', { projectId, taskIds: [t1, otherProjectTaskId] }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });
    await expect(
      query(branchMember, 'projects.task.bulk_triage_source', { projectId, taskIds: [t1, tHidden] }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // 4. Source query accuracy: checkedOutCount, existingLabelIds, open cycles only, seat le_scope & zero PII emails.
    const source = await query<ProjectTaskBulkTriageSource>(owner, 'projects.task.bulk_triage_source', {
      projectId,
      taskIds: [t1, t2],
    });
    expect(source.tasks).toHaveLength(2);
    expect(source.checkedOutCount).toBe(1);
    const t1Src = source.tasks.find((t) => t.taskId === t1);
    const t2Src = source.tasks.find((t) => t.taskId === t2);
    expect(t1Src?.existingLabelIds).toEqual([bugLabel.id]);
    expect(t1Src?.existingLabelCount).toBe(1);
    expect(t2Src?.checkedOut).toBe(true);
    expect(source.cycles.map((c) => c.id)).toContain(activeCycle.id);
    expect(source.cycles.map((c) => c.id)).not.toContain(doneCycle.id);

    // Both human and vacant Branch B seats cannot read leA tasks, so both must be excluded from candidate seats.
    expect(source.seats.map((s) => s.id)).toContain(seatAllId);
    expect(source.seats.map((s) => s.id)).not.toContain(seatBOnlyId);
    expect(source.seats.map((s) => s.id)).not.toContain(vacantSeatBOnlyId);

    // Strict PII minimization: zero email addresses in source payload.
    const sourceJson = JSON.stringify(source);
    expect(sourceJson).not.toContain(ownerEmail);
    expect(sourceJson).not.toContain(memberEmail);
    expect(sourceJson).not.toContain(viewerEmail);

    // Cycles omitted when project cycles_enabled = false.
    const noCyclesSource = await query<ProjectTaskBulkTriageSource>(owner, 'projects.task.bulk_triage_source', {
      projectId: noCyclesProjectId,
      taskIds: [noCyclesTaskId],
    });
    expect(noCyclesSource.cyclesEnabled).toBe(false);
    expect(noCyclesSource.cycles).toEqual([]);

    // Snapshot DB rows before AI calls to prove strictly read-only non-mutation.
    const auditBefore = Number(
      (await adminPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId])).rows[0]
        ?.cnt ?? '0',
    );
    const labelCountBefore = Number(
      (
        await adminPool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.project_task_label WHERE org_id = $1',
          [orgId],
        )
      ).rows[0]?.cnt ?? '0',
    );
    const t1UpdatedBefore = (
      await adminPool.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, t1])
    ).rows[0]?.updated_at?.toISOString();

    // 5. Metered AI-on path via withAiScope under 'projects.bulk_triage_suggest'.
    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain(ownerEmail);
      },
    };
    const todoColId = source.columns.find((c) => c.taskStatus === 'todo')?.id ?? source.columns[0]!.id;
    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', apiKey: 'test', model: 'test-model' },
      {
        projectBulkTriageSuggest: async () =>
          metered('projects.bulk_triage_suggest', async () => ({
            output: {
              columnId: todoColId,
              priority: 'high' as const,
              issueType: 'bug' as const,
              assigneePositionId: seatAllId,
              milestoneId: milestone.id,
              cycleId: activeCycle.id,
              addLabelIds: [mobileLabel.id],
              reason: 'Cả hai công việc đều là lỗi cần ưu tiên cao trong chu kỳ hiện tại.',
              mixedTaskWarning: null,
            },
            usage: { inputTokens: 140, outputTokens: 65 },
          })),
      },
    );
    const liveAi = projectBulkTriageAi(reader, new DraftBudget());

    const aiRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(liveAi, orgId, owner, source, 'vi', { meter }),
    );
    expect(aiRes.source).toBe('ai');
    expect(aiRes.aiState).toBe('used');
    expect(aiRes.taskCount).toBe(2);
    expect(aiRes.checkedOutCount).toBe(1);
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(aiRes.proposal.assigneePositionId).toBe(seatAllId);
    expect(aiRes.proposal.addLabelIds).toEqual([mobileLabel.id]);
    expect(recordedFeatures).toEqual(['projects.bulk_triage_suggest']);

    // 6. Pre-check short-circuits (kill switch -> paused, budget spent -> budget, AI off -> off) consume 0 calls.
    let precheckCalls = 0;
    const spyAi = projectBulkTriageAi(
      {
        projectBulkTriageSuggest: async () => {
          precheckCalls += 1;
          throw new Error('must not be invoked when pre-check short-circuits');
        },
      },
      new DraftBudget(),
    );

    const pausedRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(spyAi, orgId, owner, { ...source, aiStopped: true }, 'vi', { meter }),
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');

    const preBudgetRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(spyAi, orgId, owner, { ...source, aiBudgetSpent: true }, 'vi', { meter }),
    );
    expect(preBudgetRes.source).toBe('deterministic');
    expect(preBudgetRes.aiState).toBe('budget');
    expect(preBudgetRes.fallbackReason).toBe('budget_exceeded');
    expect(precheckCalls).toBe(0);

    const offRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(projectBulkTriageAi(null, new DraftBudget()), orgId, owner, source, 'en'),
    );
    expect(offRes.source).toBe('deterministic');
    expect(offRes.aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('ai_off');

    // 7. Meter-level budget exhaustion -> aiState: 'budget'.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => undefined,
    };
    const meterBudgetRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(liveAi, orgId, owner, source, 'vi', { meter: exhaustedMeter }),
    );
    expect(meterBudgetRes.source).toBe('deterministic');
    expect(meterBudgetRes.aiState).toBe('budget');
    expect(meterBudgetRes.fallbackReason).toBe('budget_exceeded');

    // 8. Refused model output (out-of-scope seatBOnlyId) degrades deterministically to aiState: 'refused'.
    const poisonedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', apiKey: 'test', model: 'test-model' },
      {
        projectBulkTriageSuggest: async () => ({
          output: {
            columnId: null,
            priority: 'high',
            issueType: 'bug',
            assigneePositionId: seatBOnlyId,
            milestoneId: null,
            cycleId: null,
            addLabelIds: [],
            reason: 'Giao cho chi nhánh B.',
            mixedTaskWarning: null,
          },
          usage: { inputTokens: 80, outputTokens: 30 },
        }),
      },
    );
    const refusedRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(projectBulkTriageAi(poisonedReader, new DraftBudget()), orgId, owner, source, 'vi'),
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');
    expect(refusedRes.proposal.assigneePositionId).toBeNull();

    // 9. DraftBudget rate limit -> aiState: 'busy'.
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const firstTicket = tightBudget.take(orgId, owner);
    expect(firstTicket.allowed).toBe(true);
    const busyRes = zProjectBulkTriageSuggestResult.parse(
      await prepareBulkTriageSuggest(projectBulkTriageAi(reader, tightBudget), orgId, owner, source, 'vi', { meter }),
    );
    if (firstTicket.allowed) firstTicket.release();
    expect(busyRes.source).toBe('deterministic');
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.fallbackReason).toBe('busy');

    // 10. Strictly read-only: zero mutations to task, project_task_label, or audit_event.
    const auditAfter = Number(
      (await adminPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId])).rows[0]
        ?.cnt ?? '0',
    );
    const labelCountAfter = Number(
      (
        await adminPool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.project_task_label WHERE org_id = $1',
          [orgId],
        )
      ).rows[0]?.cnt ?? '0',
    );
    const t1UpdatedAfter = (
      await adminPool.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, t1])
    ).rows[0]?.updated_at?.toISOString();

    expect(auditAfter).toBe(auditBefore);
    expect(labelCountAfter).toBe(labelCountBefore);
    expect(t1UpdatedAfter).toBe(t1UpdatedBefore);
  }, 120_000);
});
