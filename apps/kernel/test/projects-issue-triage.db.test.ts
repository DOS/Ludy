// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration test wiring projects.issue.triage_suggest_source -> prepareProjectIssueTriageSuggest -> InboxReader + withAiScope (#6341):
// verifies AI-off, mocked-generator valid proposal, budget exhaustion, and zero DB writes.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, withAiScope, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectLabelMutateResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectIssueTriageSuggestSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectIssueTriageSuggest, projectIssueTriageAi } from '../src/project-issue-triage-ai.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Issue Triage AI + DB Integration (#6341)', () => {
  const dbName = `ludy_test_proj_issue_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'proj-issue-ai-app-pw', ludy_worker: 'proj-issue-ai-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-issue-ai-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, projectsManifest.tables], stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('runs prepareProjectIssueTriageSuggest against Postgres source with zero writes, AI-off fallback, and budget exhaustion handling', async () => {
    const userId = await upsertIdentity(db, {
      issuer: 'crove-auth',
      subject: randomUUID(),
      email: `issue-ai-${randomUUID().slice(0, 8)}@projects-s3.test`,
      name: 'Tester S3',
    });
    const org = await createOrg(rt, asUser(userId), 'Org Issue AI');

    const { projectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Billing App' },
      { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { label } = await rt.execute<ProjectLabelMutateResult>(
      'projects.label.create',
      { projectId, name: 'Invoice', colorToken: 'label-blue' },
      { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const dupTask = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Fix PDF invoice header alignment', assigneePositionId: null },
      { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const targetTask = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'PDF invoice page cutoff bug', description: 'Footer vanishes on page 2.', assigneePositionId: null },
      { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const source = await rt.query<ProjectIssueTriageSuggestSource>(
      'projects.issue.triage_suggest_source',
      { projectId, taskId: targetTask.taskId },
      { actor: asUser(userId), orgId: org.orgId },
    );

    const adminClient = await adminPool!.connect();
    let auditBefore = 0;
    let tasksBefore = 0;
    try {
      auditBefore = Number(
        (await adminClient.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1`, [org.orgId])).rows[0]!.n,
      );
      tasksBefore = Number(
        (await adminClient.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.task WHERE org_id = $1`, [org.orgId])).rows[0]!.n,
      );
    } finally {
      adminClient.release();
    }

    // 1. AI off -> graceful state, zero writes.
    const offRes = await prepareProjectIssueTriageSuggest(
      projectIssueTriageAi(null, new DraftBudget()),
      org.orgId,
      userId,
      source,
      'vi',
    );
    expect(offRes).toEqual({ ai: 'off', proposal: null });

    // 2. Real InboxReader + withAiScope -> returns validated hydrated proposal and meters feature key.
    const meterFeatures: string[] = [];
    const okMeter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meterFeatures.push(entry.feature);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test', maxRetries: 0 },
      {
        projectIssueTriageSuggest: async () => ({
          output: {
            issueType: 'bug',
            priority: 'high',
            labelIds: [label.id],
            possibleDuplicateTaskIds: [dupTask.taskId],
            reason: 'Trung trieu chung voi loi dinh dang hoa don PDF.',
          },
          usage: { inputTokens: 80, outputTokens: 25 },
        }),
      },
    );

    const budget = new DraftBudget({ perUserPerMinute: 2, perOrgPerMinute: 2 });
    const usedRes = await withAiScope({ orgId: org.orgId, meter: okMeter }, () =>
      prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: reader.projectIssueTriageSuggest.bind(reader) }, budget),
        org.orgId,
        userId,
        source,
        'vi',
      ),
    );
    expect(usedRes).toEqual({
      ai: 'used',
      proposal: {
        issueType: 'bug',
        priority: 'high',
        labels: [{ id: label.id, name: 'Invoice', colorToken: 'label-blue' }],
        possibleDuplicates: [
          {
            taskId: dupTask.taskId,
            taskKey: null,
            title: 'Fix PDF invoice header alignment',
            status: 'todo',
            tainted: false,
          },
        ],
        reason: 'Trung trieu chung voi loi dinh dang hoa don PDF.',
      },
    });

    // 3. Budget exhaustion inside withAiScope degrades cleanly to { ai: 'budget', proposal: null }.
    const exhaustedReader = new InboxReader(
      { baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test', maxRetries: 0 },
      {
        projectIssueTriageSuggest: async () => {
          throw new AiBudgetExhaustedError('org', '2027-01-01T00:00:00.000Z');
        },
      },
    );
    const budgetRes = await prepareProjectIssueTriageSuggest(
      projectIssueTriageAi(
        { projectIssueTriageSuggest: exhaustedReader.projectIssueTriageSuggest.bind(exhaustedReader) },
        budget,
      ),
      org.orgId,
      userId,
      source,
      'vi',
    );
    expect(budgetRes).toEqual({ ai: 'budget', proposal: null });
    expect(meterFeatures).toEqual([]);

    const adminClientAfter = await adminPool!.connect();
    try {
      const auditAfter = Number(
        (await adminClientAfter.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1`, [org.orgId])).rows[0]!.n,
      );
      const tasksAfter = Number(
        (await adminClientAfter.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.task WHERE org_id = $1`, [org.orgId])).rows[0]!.n,
      );
      expect(auditAfter).toBe(auditBefore);
      expect(tasksAfter).toBe(tasksBefore);
    } finally {
      adminClientAfter.release();
    }
  });
});
