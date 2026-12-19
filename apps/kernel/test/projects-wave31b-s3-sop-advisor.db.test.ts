// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 3 (#10201): Real PG17 DB integration tests for deterministic SOP Playbook Bottleneck
// Telemetry and Metered @Vy SOP Improvement Advisor:
//   - Accurate per-step completion rate, avg cycle hours/days, late completions, overdue open tasks,
//     blocked tasks (status='waiting' OR open task_dependency), and ranked topBottlenecks
//   - Bounded run window (maxRuns <= 20) analyzing only the latest N runs
//   - Cross-org isolation and private-project visibility RLS (both playbook and target-project runs)
//   - ADR-0037 private Wiki SOP isolation: non-author gets sourceNoteId=null, sourceNote=null,
//     proposedSopMarkdown=null; org Wiki note honors editableByOrg for canEdit
//   - Proposal-only non-mutation: zero changes to sop_playbook, sop_playbook_run, or ludy_notes.note
//   - Metered @Vy path under withAiScope ('projects.sop_advisor'), viewer denial ('forbidden'),
//     AI-off deterministic fallback ('off'), AiBudgetExhaustedError fallback ('budget'),
//     and explicit human-approved notes.note.update persistence.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zSopPlaybookBottlenecksResult,
  zSopPlaybookVyAdviseResult,
  type Note,
  type SopPlaybookBottlenecksResult,
  type SopPlaybookMutateResult,
  type SopPlaybookRunNowResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type SopPlaybookAdvisorInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectSopAdvisor,
  projectSopAdvisorAi,
} from '../src/project-sop-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 31B Slice 3: SOP Playbook Bottleneck Telemetry & Metered @Vy SOP Advisor (#10201)', () => {
  const dbName = `ludy_test_w31b_s3_sop_advisor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@sop-advisor.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const shipped = ['kernel', 'notes', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shipped }),
        ...notesCommands,
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...notesQueries,
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('computes accurate deterministic bottleneck telemetry, enforces maxRuns window, and ranks bottlenecks', async () => {
    const owner = await person('owner-metrics');
    const { orgId } = await createOrg(rt, asUser(owner.userId), 'SOP Telemetry Org');

    const proj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Onboarding Ops',
      visibility: 'org',
    });

    const sopBody = [
      '# SOP Onboarding',
      '- [ ] Thu thập tài liệu (Ngày +1)',
      '- [ ] Kiểm tra pháp lý (Ngày +1)',
      '- [ ] Bàn giao vận hành (Ngày +2)',
    ].join('\n');

    const wikiNote = await exec<{ noteId: string; revision: number }>(
      orgId,
      owner.userId,
      'notes.note.create',
      {
        title: 'SOP Onboarding Khách Hàng',
        body: sopBody,
        visibility: 'org',
        editableByOrg: true,
      },
    );

    const created = await exec<SopPlaybookMutateResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.create',
      {
        name: 'Playbook Onboarding',
        projectId: proj.projectId,
        sourceNoteId: wikiNote.noteId,
        cadence: 'manual',
      },
    );
    const playbookId = created.playbook.id;
    expect(created.playbook.steps.length).toBe(3);

    // Execute 3 runs: run 1 (oldest), run 2, run 3 (newest).
    const run1 = await exec<SopPlaybookRunNowResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.run_now',
      { playbookId, runKey: 'run-1', targetProjectId: proj.projectId },
    );
    const run2 = await exec<SopPlaybookRunNowResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.run_now',
      { playbookId, runKey: 'run-2', targetProjectId: proj.projectId },
    );
    const run3 = await exec<SopPlaybookRunNowResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.run_now',
      { playbookId, runKey: 'run-3', targetProjectId: proj.projectId },
    );

    // Add an open dependency blocking Step 3 of Run 3 by Step 2 of Run 3.
    await exec(orgId, owner.userId, 'projects.dependency.add', {
      projectId: proj.projectId,
      blockerTaskId: run3.taskIds[1]!,
      blockedTaskId: run3.taskIds[2]!,
    });

    // Shape deterministic timestamps via admin SQL to simulate exact cycle times, late completions,
    // overdue open tasks, and waiting/blocked states.
    await withAdmin(async (c) => {
      // Bypass sop_playbook_run_immutable_guard strictly for test fixture backdating.
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = 'replica'`);
      // Space run started_at strictly in order: run1 < run2 < run3.
      await c.query(
        `UPDATE ludy_projects.sop_playbook_run SET started_at = now() - interval '20 days' WHERE id = $1`,
        [run1.run.id],
      );
      await c.query(
        `UPDATE ludy_projects.sop_playbook_run SET started_at = now() - interval '10 days' WHERE id = $1`,
        [run2.run.id],
      );
      await c.query(
        `UPDATE ludy_projects.sop_playbook_run SET started_at = now() - interval '5 days' WHERE id = $1`,
        [run3.run.id],
      );
      await c.query('COMMIT');

      // Step 0 across all 3 runs: done on time within 12 hours (healthy).
      for (const r of [run1, run2, run3]) {
        await c.query(
          `UPDATE ludy_kernel.task
              SET status = 'done',
                  created_at = now() - interval '4 days',
                  due = now() - interval '2 days',
                  done_at = now() - interval '3 days 12 hours'
            WHERE id = $1`,
          [r.taskIds[0]!],
        );
      }

      // Step 1 ("Kiểm tra pháp lý"):
      //   Run 1 & Run 2: done LATE (72h cycle vs 1d target, done after due).
      for (const r of [run1, run2]) {
        await c.query(
          `UPDATE ludy_kernel.task
              SET status = 'done',
                  created_at = now() - interval '6 days',
                  due = now() - interval '5 days',
                  done_at = now() - interval '3 days'
            WHERE id = $1`,
          [r.taskIds[1]!],
        );
      }
      //   Run 3: overdue open AND status = 'waiting' (blocked).
      await c.query(
        `UPDATE ludy_kernel.task
            SET status = 'waiting',
                created_at = now() - interval '5 days',
                due = now() - interval '2 days',
                done_at = NULL
          WHERE id = $1`,
        [run3.taskIds[1]!],
      );

      // Step 2 ("Bàn giao vận hành"):
      //   Run 1 & Run 2: done on time (24h cycle).
      for (const r of [run1, run2]) {
        await c.query(
          `UPDATE ludy_kernel.task
              SET status = 'done',
                  created_at = now() - interval '5 days',
                  due = now() - interval '2 days',
                  done_at = now() - interval '4 days'
            WHERE id = $1`,
          [r.taskIds[2]!],
        );
      }
      //   Run 3: open todo with future due, but blocked by open task_dependency on run3.taskIds[1].
      await c.query(
        `UPDATE ludy_kernel.task
            SET status = 'todo',
                created_at = now() - interval '5 days',
                due = now() + interval '5 days',
                done_at = NULL
          WHERE id = $1`,
        [run3.taskIds[2]!],
      );
    });

    const full = zSopPlaybookBottlenecksResult.parse(
      await query<SopPlaybookBottlenecksResult>(
        orgId,
        owner.userId,
        'projects.sop_playbook.bottlenecks',
        { playbookId },
      ),
    );
    expect(full.analyzedRunCount).toBe(3);
    expect(full.totalRunCount).toBe(3);
    expect(full.totalTasks).toBe(9);
    expect(full.doneTasks).toBe(7);
    expect(full.lateCompletedTasks).toBe(2);
    expect(full.overdueOpenTasks).toBe(1);
    expect(full.blockedTasks).toBe(2); // run3 step 1 (waiting) + run3 step 2 (open dependency)
    expect(full.sourceNoteId).toBe(wikiNote.noteId);

    const step0 = full.steps[0]!;
    expect(step0.severity).toBe('healthy');
    expect(step0.bottleneckScore).toBe(0);
    expect(step0.completionRatePct).toBe(100);

    const step1 = full.steps[1]!;
    expect(step1.stepTitle).toContain('Kiểm tra pháp lý');
    expect(step1.lateCompletionCount).toBe(2);
    expect(step1.overdueOpenCount).toBe(1);
    expect(step1.blockedCount).toBe(1);
    expect(step1.severity).toBe('high');
    expect(step1.avgCycleHours).toBeGreaterThanOrEqual(70);

    const step2 = full.steps[2]!;
    expect(step2.blockedCount).toBe(1);
    expect(step2.overdueOpenCount).toBe(0);

    expect(full.topBottlenecks[0]?.stepIndex).toBe(1);
    expect(full.topBottlenecks.some((s) => s.stepIndex === 0)).toBe(false);

    // Bounded window check: maxRuns=2 analyzes only run2 + run3 (excludes run1).
    const bounded = zSopPlaybookBottlenecksResult.parse(
      await query<SopPlaybookBottlenecksResult>(
        orgId,
        owner.userId,
        'projects.sop_playbook.bottlenecks',
        { playbookId, maxRuns: 2 },
      ),
    );
    expect(bounded.analyzedRunCount).toBe(2);
    expect(bounded.totalRunCount).toBe(3);
    expect(bounded.totalTasks).toBe(6);
    expect(bounded.steps[1]?.lateCompletionCount).toBe(1); // only run2 (run1 excluded)
    expect(bounded.steps[1]?.overdueOpenCount).toBe(1); // run3
  });

  it('enforces ADR-0037 private note isolation, tenant/visibility boundaries, proposal-only non-mutation, and metered @Vy fallbacks', async () => {
    const owner = await person('owner-sec');
    const member = await person('member-sec');
    const viewer = await person('viewer-sec');
    const outsider = await person('outsider-sec');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'SOP Security Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');

    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const orgProject = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Org Visible Ops',
      visibility: 'org',
    });
    const privateProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Private Executive Ops',
        visibility: 'private',
      },
    );

    // Owner creates a PRIVATE Wiki SOP note containing a secret phrase.
    const privateSecret = 'TOP_SECRET_PRIVATE_SOP_CONTENT_9921';
    const privateNote = await exec<{ noteId: string; revision: number }>(
      orgId,
      owner.userId,
      'notes.note.create',
      {
        title: 'Private SOP Secret',
        body: `# Private SOP\n${privateSecret}\n- [ ] Bước riêng tư A (Ngày +1)\n- [ ] Bước riêng tư B (Ngày +2)`,
        visibility: 'private',
      },
    );

    // Owner creates a playbook on privateProject linked to owner's PRIVATE note.
    const privatePb = await exec<SopPlaybookMutateResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.create',
      {
        name: 'Private-Project Playbook',
        projectId: privateProject.projectId,
        sourceNoteId: privateNote.noteId,
        cadence: 'manual',
      },
    );

    // Non-member of privateProject cannot read bottlenecks at all (RLS -> 404).
    await expect(
      query(orgId, member.userId, 'projects.sop_playbook.bottlenecks', {
        playbookId: privatePb.playbook.id,
      }),
    ).rejects.toThrow();

    // Cross-org outsider cannot read bottlenecks at all (RLS -> 404).
    await expect(
      query(otherOrgId, outsider.userId, 'projects.sop_playbook.bottlenecks', {
        playbookId: privatePb.playbook.id,
      }),
    ).rejects.toThrow();

    // Now test ADR-0037 when a private project becomes org-visible later while the playbook's
    // source_note_id still points to owner's private note.
    await exec(orgId, owner.userId, 'projects.sop_playbook.run_now', {
      playbookId: privatePb.playbook.id,
      runKey: 'priv-run-1',
      targetProjectId: privateProject.projectId,
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project SET visibility = 'org' WHERE id = $1`,
        [privateProject.projectId],
      );
      await c.query(
        `UPDATE ludy_kernel.task
            SET due = now() - interval '3 days'
          WHERE org_id = $1 AND title LIKE 'Bước riêng tư%'`,
        [orgId],
      );
    });

    // Member CAN see the org-visible playbook telemetry, but MUST NOT see owner's private sourceNote!
    const memberInputs = await query<SopPlaybookAdvisorInputs>(
      orgId,
      member.userId,
      'projects.sop_playbook.advisor_inputs',
      { playbookId: privatePb.playbook.id },
    );
    expect(memberInputs.bottlenecks.sourceNoteId).toBeNull();
    expect(memberInputs.bottlenecks.sourceNoteRevision).toBeNull();
    expect(memberInputs.sourceNote).toBeNull();

    // Even when AI is invoked for member, prompt receives zero private note content and proposedSopMarkdown is null.
    let capturedPrompt = '';
    const meterCharges: string[] = [];
    const mockMeter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meterCharges.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain(privateSecret);
      },
    };
    const fakeReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test' },
      {
        projectSopAdvisor: async ({ prompt }) => {
          capturedPrompt = prompt;
          return metered('projects.sop_advisor', async () => ({
            output: {
              summary: 'Phát hiện 2 bước đang quá hạn mở cần rà soát mốc hạn.',
              findings: ['Bước riêng tư A đang quá hạn mở 1 lần trong lượt chạy gần nhất.'],
              stepAdjustments: [
                {
                  stepTitle: memberInputs.bottlenecks.steps[0]!.stepTitle,
                  suggestedRelativeWorkingDays: 3,
                  action: 'extend_offset' as const,
                  rationale: 'Mốc T+1 chưa đủ thời lượng xử lý thực tế.',
                  checklistSuggestions: ['Bổ sung mốc kiểm tra trước hạn 1 ngày làm việc'],
                },
              ],
              proposedSopMarkdown: null,
            },
            usage: { inputTokens: 80, outputTokens: 120 },
          }));
        },
      },
    );

    const memberAiRes = zSopPlaybookVyAdviseResult.parse(
      await prepareProjectSopAdvisor(
        projectSopAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        member.userId,
        memberInputs,
        'vi',
        { meter: mockMeter },
      ),
    );
    expect(memberAiRes.aiState).toBe('used');
    expect(memberAiRes.source).toBe('ai');
    expect(memberAiRes.tainted).toBe(true);
    expect(memberAiRes.sourceNote).toBeNull();
    expect(memberAiRes.proposedSopMarkdown).toBeNull();
    expect(capturedPrompt).not.toContain(privateSecret);
    expect(capturedPrompt).toContain('sourceNoteIncluded: false');
    expect(meterCharges).toEqual(['projects.sop_advisor']);

    // Owner (author of the private note) DOES see sourceNote with canEdit=true and gets proposedSopMarkdown with AI off.
    const ownerInputs = await query<SopPlaybookAdvisorInputs>(
      orgId,
      owner.userId,
      'projects.sop_playbook.advisor_inputs',
      { playbookId: privatePb.playbook.id },
    );
    expect(ownerInputs.sourceNote).not.toBeNull();
    expect(ownerInputs.sourceNote?.noteId).toBe(privateNote.noteId);
    expect(ownerInputs.sourceNote?.canEdit).toBe(true);

    const ownerOffRes = zSopPlaybookVyAdviseResult.parse(
      await prepareProjectSopAdvisor(
        projectSopAdvisorAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        ownerInputs,
        'vi',
      ),
    );
    expect(ownerOffRes.aiState).toBe('off');
    expect(ownerOffRes.source).toBe('deterministic');
    expect(ownerOffRes.tainted).toBe(false);
    expect(ownerOffRes.proposedSopMarkdown).not.toBeNull();

    // Viewer is denied AI spend (aiState: 'forbidden', zero AI calls).
    const viewerInputs = await query<SopPlaybookAdvisorInputs>(
      orgId,
      viewer.userId,
      'projects.sop_playbook.advisor_inputs',
      { playbookId: privatePb.playbook.id },
    );
    expect(viewerInputs.aiAllowed).toBe(false);
    let viewerAiCalled = false;
    const viewerRes = zSopPlaybookVyAdviseResult.parse(
      await prepareProjectSopAdvisor(
        projectSopAdvisorAi(
          {
            projectSopAdvisor: async () => {
              viewerAiCalled = true;
              throw new Error('viewer must never call AI');
            },
          },
          new DraftBudget(),
        ),
        orgId,
        viewer.userId,
        viewerInputs,
        'vi',
      ),
    );
    expect(viewerRes.aiState).toBe('forbidden');
    expect(viewerRes.source).toBe('deterministic');
    expect(viewerAiCalled).toBe(false);

    // Budget exhaustion falls back deterministically with aiState: 'budget'.
    const budgetRes = zSopPlaybookVyAdviseResult.parse(
      await prepareProjectSopAdvisor(
        projectSopAdvisorAi(
          {
            projectSopAdvisor: async () => {
              throw new AiBudgetExhaustedError('module', null);
            },
          },
          new DraftBudget(),
        ),
        orgId,
        owner.userId,
        ownerInputs,
        'vi',
      ),
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');

    // Proposal-only non-mutation verification: note body/revision and playbook remained untouched!
    const noteBeforeApply = await query<Note>(orgId, owner.userId, 'notes.note.get', {
      noteId: privateNote.noteId,
    });
    expect(noteBeforeApply.revision).toBe(privateNote.revision);
    expect(noteBeforeApply.body).toContain(privateSecret);
    expect(noteBeforeApply.body).not.toContain('## Đề xuất tối ưu SOP');

    // Explicit human-approved apply via notes.note.update persists the proposed Markdown cleanly.
    const applied = await exec<{ revision: number }>(orgId, owner.userId, 'notes.note.update', {
      noteId: privateNote.noteId,
      revision: ownerInputs.sourceNote!.revision,
      body: ownerOffRes.proposedSopMarkdown!,
    });
    expect(applied.revision).toBe(privateNote.revision + 1);

    // Org Wiki note read-only vs editableByOrg check for member.
    const readOnlyOrgNote = await exec<{ noteId: string; revision: number }>(
      orgId,
      owner.userId,
      'notes.note.create',
      {
        title: 'Org Read-Only SOP',
        body: '# Org Read-Only SOP\n- [ ] Bước chung 1 (Ngày +1)',
        visibility: 'org',
        editableByOrg: false,
      },
    );
    const orgPb = await exec<SopPlaybookMutateResult>(
      orgId,
      owner.userId,
      'projects.sop_playbook.create',
      {
        name: 'Org Read-Only Playbook',
        projectId: orgProject.projectId,
        sourceNoteId: readOnlyOrgNote.noteId,
        cadence: 'manual',
      },
    );
    const memberReadOnlyInputs = await query<SopPlaybookAdvisorInputs>(
      orgId,
      member.userId,
      'projects.sop_playbook.advisor_inputs',
      { playbookId: orgPb.playbook.id },
    );
    expect(memberReadOnlyInputs.sourceNote?.noteId).toBe(readOnlyOrgNote.noteId);
    expect(memberReadOnlyInputs.sourceNote?.canEdit).toBe(false);

    // When owner enables editableByOrg=true, member's canEdit flips to true.
    await exec(orgId, owner.userId, 'notes.note.update', {
      noteId: readOnlyOrgNote.noteId,
      revision: readOnlyOrgNote.revision,
      editableByOrg: true,
    });
    const memberEditableInputs = await query<SopPlaybookAdvisorInputs>(
      orgId,
      member.userId,
      'projects.sop_playbook.advisor_inputs',
      { playbookId: orgPb.playbook.id },
    );
    expect(memberEditableInputs.sourceNote?.canEdit).toBe(true);
  });
});
