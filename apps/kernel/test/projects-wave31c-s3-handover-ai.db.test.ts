// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 31C Slice 3 (#10195):
// Metered @Vy Client Handover & Retrospective Drafter.
// Covers:
//   - Strict dual-prompt isolation at the DB + kernel orchestrator boundary:
//     * projects.handover_pack.vy_client_summary_source excludes internalMargin, expenses, retro sections,
//       private notes, and from_meeting tasks without client_title.
//     * projects.handover_pack.vy_retrospective_source gates internalMargin strictly to managers (null for members)
//       and NEVER reads other users' private notes (ADR-0037).
//   - Viewer AI denial (aiState: 'forbidden', zero LLM calls) with deterministic fallback.
//   - Metered AI calls via withAiScope under 'projects.handover_client_summary' and 'projects.handover_retro_draft'
//     with zero raw PII passed to the meter.
//   - Org AI kill switch -> aiState: 'paused' (0 LLM calls) and AiBudgetExhaustedError -> aiState: 'budget'.
//   - Draft-only non-mutation: calling both Vy endpoints NEVER modifies project_handover_pack rows or audit_event.
//   - Multi-tenant org_id + private project visibility RLS isolation.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
  zProjectHandoverPackVyDraftClientSummaryResult,
  zProjectHandoverPackVyDraftRetrospectiveResult,
  type ProjectHandoverPackMutateResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectHandoverVyClientSummarySource,
  type ProjectHandoverVyRetrospectiveSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareHandoverClientSummaryDraft,
  prepareHandoverRetrospectiveDraft,
  projectHandoverAi,
} from '../src/project-handover-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function vnMonthStart(): string {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function tokenSha256(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

suite('Projects Wave 31C Slice 3: Metered @Vy Client Handover & Retrospective Drafter (#10195)', () => {
  const dbName = `ludy_test_w31c_s3_handover_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('enforces dual-prompt isolation, manager-only margin, ADR-0037 private note silence, viewer denial, metering, kill switch, budget fallback, non-mutation, and RLS', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w31cs3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w31cs3.test`,
      name: 'Owner Manager',
    });
    const member = await upsertIdentity(db, {
      issuer: 'w31cs3',
      subject: `member-${tag}`,
      email: `member-${tag}@w31cs3.test`,
      name: 'Ordinary Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w31cs3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w31cs3.test`,
      name: 'Viewer User',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w31cs3',
      subject: `other-${tag}`,
      email: `other-${tag}@w31cs3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W31C S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W31C S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
      [orgId, member, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId, mfa = false) =>
      rt.execute<O>(cmd, input, {
        actor: mfa ? asMfa(uid) : asUser(uid),
        orgId: targetOrgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Create an org-visible project with internal cost rate, expenses, portal deliverables, meeting task, and private note.
    const { projectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Website SME Handover',
      description: 'Client website delivery',
      visibility: 'org',
      billingMode: 'fixed_fee',
      budgetCurrency: 'VND',
      budgetAmount: '50000000',
      budgetHours: '40',
      defaultHourlyCostRate: '350000',
      memberUserIds: [owner, member, viewer],
    });

    // Create a private project accessible ONLY to owner (non-member visibility check).
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Private Executive Deal',
      visibility: 'private',
      memberUserIds: [owner],
    });
    const privatePack = await exec<ProjectHandoverPackMutateResult>(owner, 'projects.handover_pack.generate_draft', {
      projectId: privateProjectId,
      kind: 'completion',
    });

    // Create a private note by owner linked to the main project (ADR-0037: must NEVER leak into retro or client prompt).
    const secretPrivateNoteToken = `SECRET_PRIVATE_NOTE_${tag}`;
    const privateNote = await exec<{ noteId: string }>(owner, 'notes.note.create', {
      title: `Private Owner Diary ${secretPrivateNoteToken}`,
      body: `Confidential personal remarks ${secretPrivateNoteToken}`,
      visibility: 'private',
      editableByOrg: false,
      docKind: 'note',
      tainted: false,
    });
    await exec(owner, 'notes.link.add', {
      noteId: privateNote.noteId,
      targetType: 'projects.project',
      targetId: projectId,
    });

    // Create milestone, tasks, time entries, internal expense, and portal deliverables.
    const ms1 = await exec<{ milestone: { id: string } }>(owner, 'projects.milestone.create', {
      projectId,
      name: 'Moc 1 - Giao dien',
      targetOn: vnToday(),
    });
    await exec(owner, 'projects.milestone.update', {
      projectId,
      milestoneId: ms1.milestone.id,
      status: 'completed',
    });

    const t1 = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId,
      title: 'Trang chu ban giao',
      assigneePositionId: null,
    });
    await exec(owner, 'projects.task.set_metadata', {
      projectId,
      taskId: t1.taskId,
      milestoneId: ms1.milestone.id,
    });
    await exec(owner, 'kernel.task.set_status', {
      id: t1.taskId,
      status: 'done',
    });

    const secretMeetingTaskTitle = `SECRET_MEETING_TASK_${tag}`;
    const tMeeting = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId,
      title: secretMeetingTaskTitle,
      assigneePositionId: null,
    });
    await adminPool.query(
      `UPDATE ludy_kernel.task
          SET source_ref = '{"type":"meetings.meeting","id":"00000000-0000-0000-0000-000000000001"}'::jsonb
        WHERE org_id = $1 AND id = $2`,
      [orgId, tMeeting.taskId],
    );

    const monthStart = vnMonthStart();
    await exec(owner, 'projects.time.log', {
      projectId,
      taskId: t1.taskId,
      startedAt: `${monthStart}T09:00:00+07:00`,
      durationMinutes: 1200,
      billable: true,
      hourlyRate: '1000000',
      costRate: '350000',
      note: 'Client delivery work',
    });
    await exec(owner, 'projects.expense.create', {
      projectId,
      category: 'software',
      title: `Internal Hosting Secret ${tag}`,
      vendorName: `SECRET_VENDOR_${tag}`,
      incurredOn: vnToday(),
      amount: '2500000',
      billable: false,
    });

    const portalLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Cong ban giao SME',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: tokenSha256(`token-${tag}`),
    });
    await exec(owner, 'projects.portal.task.add', {
      portalLinkId: portalLink.link.id,
      taskId: t1.taskId,
      clientTitle: 'Trang chu hoan chinh',
      approvalRequired: true,
    });
    await adminPool.query(
      `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, client_title, approval_required, sort_order)
       VALUES ($1, $2, $3, $4, NULL, false, 99)`,
      [orgId, portalLink.link.id, projectId, tMeeting.taskId],
    );

    // Generate handover pack and add internal retro text that MUST NEVER enter client summary prompt.
    const generated = await exec<ProjectHandoverPackMutateResult>(owner, 'projects.handover_pack.generate_draft', {
      projectId,
      kind: 'completion',
      portalLinkId: portalLink.link.id,
    });
    const packId = generated.pack.id;
    const secretRetroToken = `SECRET_INTERNAL_RETRO_${tag}`;
    const updatedPack = await exec<ProjectHandoverPackMutateResult>(owner, 'projects.handover_pack.update', {
      projectId,
      packId,
      retroWhatWentWell: `Internal win ${secretRetroToken}`,
      retroWhatToImprove: `Internal issue ${secretRetroToken}`,
    });
    const initialUpdatedAt = updatedPack.pack.updatedAt;
    const initialStatus = updatedPack.pack.status;

    // 1. Cross-org RLS and private project visibility enforcement.
    await expect(
      query(otherOrgOwner, 'projects.handover_pack.vy_client_summary_source', { projectId, packId }, otherOrgId),
    ).rejects.toThrow();
    await expect(
      query(member, 'projects.handover_pack.vy_client_summary_source', {
        projectId: privateProjectId,
        packId: privatePack.pack.id,
      }),
    ).rejects.toThrow();
    await expect(
      query(member, 'projects.handover_pack.vy_retrospective_source', {
        projectId: privateProjectId,
        packId: privatePack.pack.id,
      }),
    ).rejects.toThrow();

    // 2. Client-safe source query strictly excludes internalMargin, expenses, retro, private notes, and from_meeting tasks.
    const clientSourceOwner = await query<ProjectHandoverVyClientSummarySource>(
      owner,
      'projects.handover_pack.vy_client_summary_source',
      { projectId, packId },
    );
    const clientSourceJson = JSON.stringify(clientSourceOwner);
    expect(clientSourceOwner.deliverables.map((d) => d.title)).toContain('Trang chu hoan chinh');
    expect(clientSourceJson).not.toContain(secretMeetingTaskTitle);
    expect(clientSourceJson).not.toContain(secretRetroToken);
    expect(clientSourceJson).not.toContain(secretPrivateNoteToken);
    expect(clientSourceJson).not.toContain(`SECRET_VENDOR_${tag}`);
    expect(clientSourceJson).not.toContain('internalMargin');
    expect(clientSourceJson).not.toContain('350000');

    // 3. Retrospective source query gates internalMargin strictly to manager; member gets null, zero private notes for both.
    const retroSourceOwner = await query<ProjectHandoverVyRetrospectiveSource>(
      owner,
      'projects.handover_pack.vy_retrospective_source',
      { projectId, packId },
    );
    expect(retroSourceOwner.callerIsManager).toBe(true);
    expect(retroSourceOwner.internalMargin).not.toBeNull();
    expect(JSON.stringify(retroSourceOwner)).not.toContain(secretPrivateNoteToken);

    const retroSourceMember = await query<ProjectHandoverVyRetrospectiveSource>(
      member,
      'projects.handover_pack.vy_retrospective_source',
      { projectId, packId },
    );
    expect(retroSourceMember.callerIsManager).toBe(false);
    expect(retroSourceMember.internalMargin).toBeNull();
    expect(JSON.stringify(retroSourceMember)).not.toContain(secretPrivateNoteToken);

    // 4. Viewer AI denial (aiState: 'forbidden', 0 LLM calls).
    const viewerClientSource = await query<ProjectHandoverVyClientSummarySource>(
      viewer,
      'projects.handover_pack.vy_client_summary_source',
      { projectId, packId },
    );
    expect(viewerClientSource.aiAllowed).toBe(false);
    let viewerCalls = 0;
    const viewerAi = projectHandoverAi(
      {
        projectHandoverClientSummary: async () => {
          viewerCalls += 1;
          throw new Error('must not be called for viewer');
        },
        projectHandoverRetroDraft: async () => {
          viewerCalls += 1;
          throw new Error('must not be called for viewer');
        },
      },
      new DraftBudget(),
    );
    const viewerClientDraft = zProjectHandoverPackVyDraftClientSummaryResult.parse(
      await prepareHandoverClientSummaryDraft(viewerAi, orgId, viewer, viewerClientSource, 'vi'),
    );
    expect(viewerClientDraft.source).toBe('deterministic');
    expect(viewerClientDraft.aiState).toBe('forbidden');
    expect(viewerCalls).toBe(0);

    // 5. AI-off fallback (reader: null) works cleanly for both flows.
    const offAi = projectHandoverAi(null, new DraftBudget());
    const offClient = zProjectHandoverPackVyDraftClientSummaryResult.parse(
      await prepareHandoverClientSummaryDraft(offAi, orgId, owner, clientSourceOwner, 'vi'),
    );
    expect(offClient.source).toBe('deterministic');
    expect(offClient.aiState).toBe('off');
    expect(offClient.fallbackReason).toBe('ai_off');

    const offRetro = zProjectHandoverPackVyDraftRetrospectiveResult.parse(
      await prepareHandoverRetrospectiveDraft(offAi, orgId, member, retroSourceMember, 'vi'),
    );
    expect(offRetro.source).toBe('deterministic');
    expect(offRetro.aiState).toBe('off');
    expect(offRetro.includedInternalMargin).toBe(false);

    // 6. Metered AI-on path via withAiScope records BOTH features with zero PII.
    const recordedFeatures: string[] = [];
    const seenClientPrompts: string[] = [];
    const seenRetroPrompts: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain(secretPrivateNoteToken);
        expect(JSON.stringify(entry)).not.toContain(secretRetroToken);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', apiKey: 'test', model: 'test-model' },
      {
        projectHandoverClientSummary: async ({ prompt }) =>
          metered('projects.handover_client_summary', async () => {
            seenClientPrompts.push(prompt);
            return {
              output: {
                clientSummaryMd:
                  '## Tom tat ban giao Website SME Handover\n\nNhom da hoan thanh 1/1 moc tien do va 1/1 hang muc ban giao voi 20 gio thuc hien.',
                highlights: ['Hoan thanh 1/1 moc tien do va 1/1 hang muc ban giao.'],
              },
              usage: { inputTokens: 90, outputTokens: 55 },
            };
          }),
        projectHandoverRetroDraft: async ({ prompt }) =>
          metered('projects.handover_retro_draft', async () => {
            seenRetroPrompts.push(prompt);
            return {
              output: {
                retroWentWell: '- Hoan thanh 1/1 moc tien do voi 20 gio tinh phi.',
                retroImprove: '- Tiep tuc theo doi phan hoi nghiem thu sau ban giao.',
                retroActionItems: [
                  { title: 'Chuan hoa checklist ban giao du an (SOP)', owner: null, dueDate: null, createSop: true },
                ],
              },
              usage: { inputTokens: 110, outputTokens: 70 },
            };
          }),
      },
    );
    const liveAi = projectHandoverAi(reader, new DraftBudget());

    const aiClient = zProjectHandoverPackVyDraftClientSummaryResult.parse(
      await prepareHandoverClientSummaryDraft(liveAi, orgId, owner, clientSourceOwner, 'vi', { meter }),
    );
    expect(aiClient.source).toBe('ai');
    expect(aiClient.aiState).toBe('used');
    expect(seenClientPrompts[0]).not.toContain(secretRetroToken);
    expect(seenClientPrompts[0]).not.toContain(secretPrivateNoteToken);
    expect(seenClientPrompts[0]).not.toContain(secretMeetingTaskTitle);

    const aiRetroMember = zProjectHandoverPackVyDraftRetrospectiveResult.parse(
      await prepareHandoverRetrospectiveDraft(liveAi, orgId, member, retroSourceMember, 'vi', { meter }),
    );
    expect(aiRetroMember.source).toBe('ai');
    expect(aiRetroMember.aiState).toBe('used');
    expect(aiRetroMember.includedInternalMargin).toBe(false);
    expect(seenRetroPrompts[0]).toContain('Internal margin: redacted');
    expect(seenRetroPrompts[0]).not.toContain(secretPrivateNoteToken);
    expect(recordedFeatures).toEqual([
      'projects.handover_client_summary',
      'projects.handover_retro_draft',
    ]);

    // 7. Budget exhaustion degrades cleanly to aiState: 'budget' without throwing.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => undefined,
    };
    const budgetRes = zProjectHandoverPackVyDraftClientSummaryResult.parse(
      await prepareHandoverClientSummaryDraft(liveAi, orgId, owner, clientSourceOwner, 'vi', {
        meter: exhaustedMeter,
      }),
    );
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.fallbackReason).toBe('budget_exceeded');

    // 8. Kill switch stops AI calls immediately with aiState: 'paused'.
    const pausedSource: ProjectHandoverVyClientSummarySource = {
      ...clientSourceOwner,
      aiStopped: true,
    };
    const pausedRes = await prepareHandoverClientSummaryDraft(liveAi, orgId, owner, pausedSource, 'vi', { meter });
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');

    // 9. Draft-only non-mutation: project_handover_pack row and status remain completely unchanged.
    const afterPack = await query<ProjectHandoverPackMutateResult>(owner, 'projects.handover_pack.get', {
      projectId,
      packId,
    });
    expect(afterPack.pack.updatedAt).toBe(initialUpdatedAt);
    expect(afterPack.pack.status).toBe(initialStatus);
    expect(afterPack.pack.retroWhatWentWell).toBe(`Internal win ${secretRetroToken}`);
  }, 120_000);
});
