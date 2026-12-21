// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15E Slice 1 (#7477, Refs #7475):
//   1) projects.automation.proposal.update_draft clears needsVyGeneration, keeps tainted = true, and unlocks approve
//   2) Rejects update_draft when needsVyGeneration: true, payload > 16384B, or proposal is already approved/rejected
//   3) projects.automation.proposal.list status filter + batched ruleName, taskKey, and taskTitle
//   4) Cross-tenant and private project (#2604) RLS isolation on proposal.list and proposal.update_draft
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectAutomationProposalApproveResult,
  ProjectAutomationProposalView,
  ProjectAutomationProposalsListResult,
  ProjectAutomationRuleView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15E Slice 1: Proposal Draft Editing & Approval Inbox (#7477)', () => {
  const dbName = `ludy_test_proj_w15e_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15e-s1.test`;
    const userId = await upsertIdentity(db, { issuer: 'crove-auth', subject: randomUUID(), email, name: `User ${tag}` });
    return { email, userId };
  }

  async function inviteAndAccept(ownerId: string, orgId: string, email: string, userId: string, role: 'admin' | 'member' | 'viewer') {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15e-s1-app-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15e-s1-app-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('clears needsVyGeneration via update_draft, preserves tainted = true, unlocks approve, and enforces caps & status guards', async () => {
    const owner = await newPerson('w15e-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15E Proposals Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Wave 15E Project',
    });
    const { taskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Implement proposal draft hydration',
      assigneePositionId: null,
    });

    const { rule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Auto draft subtasks',
        triggerEvent: 'task.created',
        conditions: [],
        actions: [{ type: 'vy_draft_subtasks' }],
      },
    );

    const { proposal: placeholder } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        ruleId: rule.id,
        taskId,
        actionType: 'draft_subtasks',
        title: 'Placeholder subtasks draft',
        payload: {
          needsVyGeneration: true,
          triggerEvent: 'task.created',
          taskId,
        },
      },
    );

    // Approving a needsVyGeneration placeholder fails before drafting.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', {
        projectId,
        proposalId: placeholder.id,
      }),
    ).rejects.toThrow(/chưa được @Vy soạn/);

    // update_draft refuses keeping needsVyGeneration: true.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: placeholder.id,
        payload: {
          needsVyGeneration: true,
          taskId,
          subtaskTitles: ['Step 1'],
        },
      }),
    ).rejects.toThrow(/chờ @Vy soạn/);

    // update_draft enforces 16384B payload size cap.
    const hugeSummary = 'x'.repeat(17000);
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: placeholder.id,
        payload: {
          taskId,
          subtaskTitles: [hugeSummary],
        },
      }),
    ).rejects.toThrow();

    // Valid update_draft clears needsVyGeneration and keeps tainted = true.
    const { proposal: drafted } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.update_draft',
      {
        projectId,
        proposalId: placeholder.id,
        title: 'Edited subtasks draft',
        reason: 'Reviewed manually by owner',
        payload: {
          taskId,
          subtaskTitles: ['Write backend validator', 'Add UI inline editor'],
        },
      },
    );
    expect(drafted.tainted).toBe(true);
    expect(drafted.status).toBe('pending');
    expect(drafted.payload).toEqual({
      taskId,
      subtaskTitles: ['Write backend validator', 'Add UI inline editor'],
    });
    expect(drafted.payload.needsVyGeneration).toBeUndefined();

    // Approve now succeeds and creates the 2 subtasks.
    const approved = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      {
        projectId,
        proposalId: placeholder.id,
        decisionNote: 'Looks good',
      },
    );
    expect(approved.proposal.status).toBe('approved');
    expect(approved.appliedCount).toBe(2);

    // update_draft on an already approved proposal fails with 409.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: placeholder.id,
        payload: {
          taskId,
          subtaskTitles: ['Late edit'],
        },
      }),
    ).rejects.toThrow(/đã được xử lý/);

    // Create a second pending proposal and reject it, then verify status filter & batched enrichment.
    const { proposal: pendingProp } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        ruleId: rule.id,
        taskId,
        actionType: 'summarize_thread',
        title: 'Pending summary',
        payload: { taskId, summaryText: 'Initial summary' },
      },
    );

    const { proposal: rejectedProp } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        ruleId: rule.id,
        actionType: 'triage_suggest',
        title: 'Rejected triage',
        payload: { taskId, priority: 'high' },
      },
    );
    await exec(owner.userId, org.orgId, 'projects.automation.proposal.reject', {
      projectId,
      proposalId: rejectedProp.id,
    });

    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: rejectedProp.id,
        payload: { taskId, priority: 'urgent' },
      }),
    ).rejects.toThrow(/đã được xử lý/);

    const pendingList = await query<ProjectAutomationProposalsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.list',
      { projectId, status: 'pending' },
    );
    expect(pendingList.proposals.map((p) => p.id)).toEqual([pendingProp.id]);
    expect(pendingList.proposals[0]?.ruleName).toBe('Auto draft subtasks');
    expect(pendingList.proposals[0]?.taskTitle).toBe('Implement proposal draft hydration');

    const approvedList = await query<ProjectAutomationProposalsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.list',
      { projectId, status: 'approved' },
    );
    expect(approvedList.proposals.map((p) => p.id)).toEqual([placeholder.id]);

    const rejectedList = await query<ProjectAutomationProposalsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.list',
      { projectId, status: 'rejected' },
    );
    expect(rejectedList.proposals.map((p) => p.id)).toEqual([rejectedProp.id]);
    // taskTitle is also hydrated when taskId only lived in payload.
    expect(rejectedList.proposals[0]?.taskTitle).toBe('Implement proposal draft hydration');
  });

  it('enforces cross-tenant and private project RLS isolation on proposal.list and proposal.update_draft', async () => {
    const ownerA = await newPerson('w15e-rls-owner-a');
    const outsiderMember = await newPerson('w15e-rls-member');
    const ownerB = await newPerson('w15e-rls-owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Wave 15E RLS Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Wave 15E RLS Org B');
    await inviteAndAccept(ownerA.userId, orgA.orgId, outsiderMember.email, outsiderMember.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Private Wave 15E Project',
      visibility: 'private',
    });
    const { taskId } = await exec<{ taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId,
      title: 'Private task',
      assigneePositionId: null,
    });

    const { proposal } = await exec<{ proposal: ProjectAutomationProposalView }>(
      ownerA.userId,
      orgA.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId,
        actionType: 'summarize_thread',
        payload: { needsVyGeneration: true, taskId },
      },
    );

    // Non-member of private project in same org is denied.
    await expect(
      query(outsiderMember.userId, orgA.orgId, 'projects.automation.proposal.list', { projectId }),
    ).rejects.toThrow();
    await expect(
      exec(outsiderMember.userId, orgA.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: proposal.id,
        payload: { taskId, summaryText: 'Unauthorized edit' },
      }),
    ).rejects.toThrow();

    // User in another org is denied.
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.automation.proposal.list', { projectId }),
    ).rejects.toThrow();
    await expect(
      exec(ownerB.userId, orgB.orgId, 'projects.automation.proposal.update_draft', {
        projectId,
        proposalId: proposal.id,
        payload: { taskId, summaryText: 'Cross-tenant edit' },
      }),
    ).rejects.toThrow();

    // Viewer in same org on a normal (non-private) project is denied (FORBIDDEN) on both vy_suggest_source and update_draft.
    const viewer = await newPerson('w15e-rls-viewer');
    await inviteAndAccept(ownerA.userId, orgA.orgId, viewer.email, viewer.userId, 'viewer');
    const { projectId: openProjectId } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      { name: 'Open Wave 15E Project' },
    );
    const { taskId: openTaskId } = await exec<{ taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      { projectId: openProjectId, title: 'Open task', assigneePositionId: null },
    );
    const { proposal: openProposal } = await exec<{ proposal: ProjectAutomationProposalView }>(
      ownerA.userId,
      orgA.orgId,
      'projects.automation.proposal.create',
      {
        projectId: openProjectId,
        taskId: openTaskId,
        actionType: 'summarize_thread',
        payload: { needsVyGeneration: true, taskId: openTaskId },
      },
    );

    await expect(
      query(viewer.userId, orgA.orgId, 'projects.automation.vy_suggest_source', {
        projectId: openProjectId,
        taskId: openTaskId,
        actionType: 'summarize_thread',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(viewer.userId, orgA.orgId, 'projects.automation.proposal.update_draft', {
        projectId: openProjectId,
        proposalId: openProposal.id,
        payload: { taskId: openTaskId, summaryText: 'Viewer edit attempt' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('enforces optional expectedUpdatedAt optimistic concurrency on proposal.approve without breaking callers that omit it', async () => {
    const owner = await newPerson('w36e-conc-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 36E Concurrency Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Concurrency Automation Project',
    });
    const { taskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Review optimistic concurrency',
      assigneePositionId: null,
    });

    const { proposal: created } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId,
        actionType: 'summarize_thread',
        title: 'Summary v1',
        payload: { taskId, summaryText: 'Original summary text v1' },
      },
    );

    // Edit draft so updatedAt strictly advances.
    const { proposal: edited } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.update_draft',
      {
        projectId,
        proposalId: created.id,
        title: 'Summary v2',
        payload: { taskId, summaryText: 'Edited summary text v2 with updated commitment' },
      },
    );
    expect(edited.updatedAt).not.toBe(created.updatedAt);

    // Approving with stale expectedUpdatedAt fails with 409 PROJECT_AUTOMATION_PROPOSAL_STALE and leaves status pending.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', {
        projectId,
        proposalId: created.id,
        expectedUpdatedAt: created.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_PROPOSAL_STALE', status: 409 });

    const stillPending = await query<ProjectAutomationProposalsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.list',
      { projectId, proposalId: created.id },
    );
    expect(stillPending.proposals[0]?.status).toBe('pending');

    // Approving with the current expectedUpdatedAt succeeds.
    const approvedWithVersion = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      {
        projectId,
        proposalId: created.id,
        expectedUpdatedAt: edited.updatedAt,
        decisionNote: 'Reviewed v2',
      },
    );
    expect(approvedWithVersion.proposal.status).toBe('approved');
    expect(approvedWithVersion.appliedCount).toBe(1);

    // Existing callers that omit expectedUpdatedAt remain backward compatible.
    const { proposal: legacyProposal } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId,
        actionType: 'summarize_thread',
        title: 'Legacy caller summary',
        payload: { taskId, summaryText: 'Approved without expectedUpdatedAt' },
      },
    );
    const approvedLegacy = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      {
        projectId,
        proposalId: legacyProposal.id,
      },
    );
    expect(approvedLegacy.proposal.status).toBe('approved');
    expect(approvedLegacy.appliedCount).toBe(1);
  });
});
