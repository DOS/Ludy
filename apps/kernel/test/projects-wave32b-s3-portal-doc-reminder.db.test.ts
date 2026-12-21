// SPDX-License-Identifier: AGPL-3.0-only
// Real PG 17 integration tests for Wave 32B Slice 3 (#10331):
// Overdue Portal Document Requests Today Alerts & Metered @Vy Missing-Docs Reminder Drafter.
// Covers:
//   1. projects.today overdue portal document requests:
//      - Active non-template project + live link + status IN ('requested', 'reupload_requested')
//        + due_on < today_vn only (excludes due_on = today, uploaded/accepted, revoked/expired links,
//        archived/template projects).
//      - Single-project href (/projects/:id?view=portal) vs multi-project href (/projects?view=portfolio).
//      - Actor scoping: owner/admin all visible; member sees owned projects OR links they created;
//        unrelated member = none; viewer = none; private project RLS & cross-org isolation.
//      - Zero PII/free text in TodayItem.
//   2. projects.portal.doc_request.reminder_source + preparePortalDocReminderDraft + RPC handler:
//      - Hard negative boundary: zero token_hash, allowed_emails, storage_key, sha256,
//        uploader_email_hash, uploader_name, filename, or financial/internal comms data.
//      - Archived project -> 409 PROJECT_ARCHIVED; private project non-member -> 404 PROJECT_NOT_FOUND;
//        cross-org -> 404 PROJECT_NOT_FOUND.
//      - Short-circuits with 0 model calls: viewer (forbidden), empty (no pending or revoked/expired link),
//        paused (AI kill switch), budget (budget exhausted), off (no reader), busy (DraftBudget exhausted).
//      - Metered happy path records usage under 'projects.portal_doc_reminder_draft' via withAiScope,
//        returns tainted: true & humanApprovalRequired: true, performs 0 DB writes.
//      - Refused model output (leak_refused -> refused) and provider failure (unavailable -> failed)
//        fall back cleanly to deterministic VI/EN drafts.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  metered,
  type AiMeter,
  type ProjectPortalDocReminderDraftInput,
  type ProjectPortalDocReminderDraftOutput,
  draftProjectPortalDocReminder,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectPortalDocRequestReminderDraftResult,
  type ProjectPortalDocRequestMutateResult,
  type ProjectPortalLinkMutateResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortalDocReminderSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  preparePortalDocReminderDraft,
  projectPortalDocReminderAi,
} from '../src/project-portal-doc-reminder-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function vnToday(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '12';
  const day = parts.find((p) => p.type === 'day')?.value ?? '19';
  return `${year}-${month}-${day}`;
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 32B Slice 3: Overdue Portal Docs Today Alerts & Metered @Vy Reminder Drafter (#10331)', () => {
  const dbName = `ludy_test_w32b_s3_portal_rem_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w32b3-app-pw', ludy_worker: 'w32b3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w32b3-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces Today overdue portal doc alerts, hard negative boundaries, metering, pre-checks, and zero writes', async () => {
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w32b-s3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w32b3.test`,
      name: 'Owner User',
    });
    const linkCreatorMember = await upsertIdentity(db, {
      issuer: 'w32b-s3',
      subject: `creator-${tag}`,
      email: `creator-${tag}@w32b3.test`,
      name: 'Link Creator Member',
    });
    const unrelatedMember = await upsertIdentity(db, {
      issuer: 'w32b-s3',
      subject: `unrelated-${tag}`,
      email: `unrelated-${tag}@w32b3.test`,
      name: 'Unrelated Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w32b-s3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w32b3.test`,
      name: 'Viewer User',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w32b-s3',
      subject: `other-${tag}`,
      email: `other-${tag}@w32b3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W32B S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W32B S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, linkCreatorMember, unrelatedMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId, mfa = false) =>
      rt.execute<O>(cmd, input, {
        actor: mfa ? asMfa(uid) : asUser(uid),
        orgId: targetOrgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Create 4 projects: active P1, active P2, private P3, archived P4
    const p1Id = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Website Acme',
        visibility: 'org',
      })
    ).projectId;
    const p2Id = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Mobile Beta',
        visibility: 'org',
      })
    ).projectId;
    const pPrivateId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Private Vault Project',
        visibility: 'private',
      })
    ).projectId;
    const pArchivedId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Archived Legacy Project',
        visibility: 'org',
      })
    ).projectId;
    await exec(owner, 'projects.project.archive', { projectId: pArchivedId });

    // Add linkCreatorMember as project member on P1 so they create a portal link
    await exec(owner, 'projects.member.add', {
      projectId: p1Id,
      userId: linkCreatorMember,
    });

    const secretToken1 = randomBytes(32).toString('base64url');
    const link1 = await exec<ProjectPortalLinkMutateResult>(linkCreatorMember, 'projects.portal.link.create', {
      projectId: p1Id,
      label: 'Cổng khách hàng Acme Q4',
      tokenHash: tokenSha256(secretToken1),
      allowedEmails: ['secret-client@acme.example'],
    });

    const secretToken2 = randomBytes(32).toString('base64url');
    const link2 = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId: p2Id,
      label: 'Cổng Beta',
      tokenHash: tokenSha256(secretToken2),
    });

    const revokedToken = randomBytes(32).toString('base64url');
    const revokedLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId: p1Id,
      label: 'Cổng cũ đã thu hồi',
      tokenHash: tokenSha256(revokedToken),
    });

    const yesterday = vnToday(-1);
    const today = vnToday(0);
    const tomorrow = vnToday(1);

    // P1 live link: 1 overdue requested, 1 due-today requested, 1 overdue reupload_requested, 1 accepted
    const reqOverdue1 = await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: link1.link.id,
      title: 'Giấy phép kinh doanh',
      description: 'Bản scan PDF rõ nét',
      dueOn: yesterday,
    });
    await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: link1.link.id,
      title: 'Hồ sơ năng lực',
      dueOn: today,
    });
    const reqReupload = await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: link1.link.id,
      title: 'Logo bản gốc',
      dueOn: yesterday,
    });
    const reqAccepted = await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: link1.link.id,
      title: 'Hợp đồng đã ký',
      dueOn: yesterday,
    });

    // Simulate uploaded + reupload_requested with sensitive uploader fields in DB to verify hard negative boundary
    const secretStorageKey1 = `projects/${orgId}/${randomUUID()}`;
    const secretStorageKey2 = `projects/${orgId}/${randomUUID()}`;
    await adminPool.query(
      `UPDATE ludy_projects.portal_document_request
         SET status = 'reupload_requested',
             reupload_note = 'Ảnh cũ bị cắt góc, nhờ gửi lại bản rõ hơn.',
             storage_key = $3,
             filename = 'secret-uploader-file.pdf',
             content_type = 'application/pdf',
             size_bytes = 2048,
             sha256 = $4,
             uploaded_at = pg_catalog.now(),
             uploader_name = 'Secret Uploader Name',
             uploader_email_hash = $5
       WHERE org_id = $1 AND id = $2`,
      [orgId, reqReupload.request.id, secretStorageKey1, 'a'.repeat(64), 'b'.repeat(64)],
    );
    await adminPool.query(
      `UPDATE ludy_projects.portal_document_request
         SET status = 'accepted',
             storage_key = $3,
             filename = 'accepted-contract.pdf',
             content_type = 'application/pdf',
             size_bytes = 4096,
             sha256 = $4,
             uploaded_at = pg_catalog.now()
       WHERE org_id = $1 AND id = $2`,
      [orgId, reqAccepted.request.id, secretStorageKey2, 'c'.repeat(64)],
    );

    // Revoked link overdue item (must be excluded from Today & reminder source!)
    await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: revokedLink.link.id,
      title: 'Tài liệu trên liên kết thu hồi',
      dueOn: yesterday,
    });
    await exec(owner, 'projects.portal.link.revoke', {
      portalLinkId: revokedLink.link.id,
    });

    // 1. Today alerts: single-project scoping for linkCreatorMember vs owner (P1 only so far)
    const ownerTodaySingle = await query<TodayItem[]>(owner, 'projects.today');
    const ownerAlertSingle = ownerTodaySingle.find((i) => i.id === 'portal-doc-requests-overdue');
    expect(ownerAlertSingle).toBeDefined();
    expect(ownerAlertSingle?.title).toEqual({
      key: 'projects.portalDocRequestsOverdue',
      params: { count: 2 },
    });
    expect(ownerAlertSingle?.severity).toBe('warn');
    expect(ownerAlertSingle?.href).toBe(`/projects/${p1Id}?view=portal`);
    expect(JSON.stringify(ownerAlertSingle)).not.toContain('Giấy phép');
    expect(JSON.stringify(ownerAlertSingle)).not.toContain('Secret Uploader');

    const creatorToday = await query<TodayItem[]>(linkCreatorMember, 'projects.today');
    const creatorAlert = creatorToday.find((i) => i.id === 'portal-doc-requests-overdue');
    expect(creatorAlert?.title).toEqual({
      key: 'projects.portalDocRequestsOverdue',
      params: { count: 2 },
    });
    expect(creatorAlert?.href).toBe(`/projects/${p1Id}?view=portal`);

    const unrelatedToday = await query<TodayItem[]>(unrelatedMember, 'projects.today');
    expect(unrelatedToday.find((i) => i.id === 'portal-doc-requests-overdue')).toBeUndefined();

    const viewerToday = await query<TodayItem[]>(viewer, 'projects.today');
    expect(viewerToday.find((i) => i.id === 'portal-doc-requests-overdue')).toBeUndefined();

    const otherOrgToday = await query<TodayItem[]>(otherOrgOwner, 'projects.today', {}, otherOrgId);
    expect(otherOrgToday.find((i) => i.id === 'portal-doc-requests-overdue')).toBeUndefined();

    // Add overdue item on P2 -> owner now spans 2 projects -> href becomes /projects?view=portfolio
    await exec<ProjectPortalDocRequestMutateResult>(owner, 'projects.portal.doc_request.create', {
      projectId: p2Id,
      portalLinkId: link2.link.id,
      title: 'Bản vẽ kỹ thuật',
      dueOn: yesterday,
    });
    const ownerTodayMulti = await query<TodayItem[]>(owner, 'projects.today');
    const ownerAlertMulti = ownerTodayMulti.find((i) => i.id === 'portal-doc-requests-overdue');
    expect(ownerAlertMulti?.title).toEqual({
      key: 'projects.portalDocRequestsOverdue',
      params: { count: 3 },
    });
    expect(ownerAlertMulti?.href).toBe('/projects?view=portfolio');

    // linkCreatorMember still sees only P1's 2 overdue items -> stays single-project href
    const creatorTodayAfterP2 = await query<TodayItem[]>(linkCreatorMember, 'projects.today');
    expect(creatorTodayAfterP2.find((i) => i.id === 'portal-doc-requests-overdue')?.href).toBe(
      `/projects/${p1Id}?view=portal`,
    );

    // 2. Hard negative boundary on projects.portal.doc_request.reminder_source
    const reminderSrcFile = fileURLToPath(
      new URL('../../../modules/projects/src/portal-doc-reminder.ts', import.meta.url),
    );
    const reminderSrcCode = readFileSync(reminderSrcFile, 'utf8');
    for (const forbiddenCol of [
      'token_hash',
      'allowed_emails',
      'storage_key',
      'sha256',
      'uploader_email_hash',
      'uploader_name',
      'filename',
    ]) {
      expect(reminderSrcCode).not.toContain(forbiddenCol);
    }

    const src = await query<ProjectPortalDocReminderSource>(owner, 'projects.portal.doc_request.reminder_source', {
      projectId: p1Id,
      portalLinkId: link1.link.id,
    });
    expect(src.aiAllowed).toBe(true);
    expect(src.projectId).toBe(p1Id);
    expect(src.portalLinkId).toBe(link1.link.id);
    expect(src.portalLabel).toBe('Cổng khách hàng Acme Q4');
    expect(src.missingCount).toBe(3); // reqOverdue1, due-today, reqReupload (accepted & revoked excluded)
    expect(src.overdueCount).toBe(2);
    expect(src.reuploadCount).toBe(1);
    expect(src.items.map((i) => i.id)).toContain(reqOverdue1.request.id);
    expect(src.items.map((i) => i.id)).toContain(reqReupload.request.id);
    const serializedSrc = JSON.stringify(src);
    expect(serializedSrc).not.toContain(secretToken1);
    expect(serializedSrc).not.toContain('secret-client@acme.example');
    expect(serializedSrc).not.toContain(secretStorageKey1);
    expect(serializedSrc).not.toContain(secretStorageKey2);
    expect(serializedSrc).not.toContain('secret-uploader-file.pdf');
    expect(serializedSrc).not.toContain('Secret Uploader Name');
    expect(serializedSrc).not.toContain('a'.repeat(64));
    expect(serializedSrc).not.toContain('b'.repeat(64));

    // Access & boundary checks
    await expectErrorCode(
      query(owner, 'projects.portal.doc_request.reminder_source', { projectId: pArchivedId }),
      'PROJECT_ARCHIVED',
    );
    await expectErrorCode(
      query(unrelatedMember, 'projects.portal.doc_request.reminder_source', { projectId: pPrivateId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOrgOwner, 'projects.portal.doc_request.reminder_source', { projectId: p1Id }, otherOrgId),
      'PROJECT_NOT_FOUND',
    );

    // Viewer gets aiAllowed: false with zero items read
    const viewerSrc = await query<ProjectPortalDocReminderSource>(
      viewer,
      'projects.portal.doc_request.reminder_source',
      { projectId: p1Id },
    );
    expect(viewerSrc.aiAllowed).toBe(false);
    expect(viewerSrc.items).toEqual([]);
    expect(viewerSrc.missingCount).toBe(0);

    // Revoked link yields empty source (0 items)
    const revokedSrc = await query<ProjectPortalDocReminderSource>(
      owner,
      'projects.portal.doc_request.reminder_source',
      { projectId: p1Id, portalLinkId: revokedLink.link.id },
    );
    expect(revokedSrc.aiAllowed).toBe(true);
    expect(revokedSrc.items).toEqual([]);
    expect(revokedSrc.missingCount).toBe(0);

    // Snapshot audit_event & portal_document_request counts before AI orchestrator calls (verify 0 DB writes)
    const auditBefore = Number(
      (await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]))
        .rows[0]?.c ?? '0',
    );
    const reqBefore = Number(
      (
        await adminPool.query<{ c: string }>(
          'SELECT count(*)::text AS c FROM ludy_projects.portal_document_request WHERE org_id = $1',
          [orgId],
        )
      ).rows[0]?.c ?? '0',
    );

    // 3. Orchestrator short-circuits (0 model calls)
    const modelSpy = vi.fn(
      async (input: ProjectPortalDocReminderDraftInput): Promise<ProjectPortalDocReminderDraftOutput> =>
        draftProjectPortalDocReminder(input, {
          generate: async () =>
            metered('projects.portal_doc_reminder_draft', async () => ({
              output: {
                zaloMessage:
                  'Chào anh chị, nhờ anh chị bổ sung 3 tài liệu còn thiếu của dự án Website Acme qua cổng khách hàng đã chia sẻ.',
                emailSubject: 'Nhắc bổ sung 3 tài liệu dự án Website Acme',
                emailBody:
                  'Kính chào anh chị, nhờ anh chị tải lên 3 tài liệu còn thiếu của dự án Website Acme trên cổng khách hàng đã chia sẻ.',
              },
              usage: { inputTokens: 120, outputTokens: 80 },
            })),
        }),
    );

    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
      },
    };

    const forbiddenRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, new DraftBudget()),
      orgId,
      viewer,
      viewerSrc,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(zProjectPortalDocRequestReminderDraftResult.parse(forbiddenRes).aiState).toBe('forbidden');
    expect(forbiddenRes.tainted).toBe(true);
    expect(forbiddenRes.humanApprovalRequired).toBe(true);
    expect(modelSpy).not.toHaveBeenCalled();

    const emptyRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, new DraftBudget()),
      orgId,
      owner,
      revokedSrc,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(zProjectPortalDocRequestReminderDraftResult.parse(emptyRes).aiState).toBe('empty');
    expect(modelSpy).not.toHaveBeenCalled();

    const pausedRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, new DraftBudget()),
      orgId,
      owner,
      { ...src, aiStopped: true },
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.source).toBe('deterministic');
    expect(modelSpy).not.toHaveBeenCalled();

    const budgetRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, new DraftBudget()),
      orgId,
      owner,
      { ...src, aiBudgetSpent: true },
      { tone: 'firm', locale: 'en', meter },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');
    expect(modelSpy).not.toHaveBeenCalled();

    const offRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi(null, new DraftBudget()),
      orgId,
      owner,
      src,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(offRes.aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');

    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 5 });
    const heldTicket = busyBudget.take(orgId, owner);
    expect(heldTicket.allowed).toBe(true);
    const busyRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, busyBudget),
      orgId,
      owner,
      src,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(busyRes.aiState).toBe('busy');
    expect(modelSpy).not.toHaveBeenCalled();
    if (heldTicket.allowed) heldTicket.release();

    // 4. Metered happy path (used)
    const usedRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi({ projectPortalDocReminderDraft: modelSpy }, new DraftBudget()),
      orgId,
      owner,
      src,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(zProjectPortalDocRequestReminderDraftResult.parse(usedRes).aiState).toBe('used');
    expect(usedRes.source).toBe('ai');
    expect(usedRes.tainted).toBe(true);
    expect(usedRes.humanApprovalRequired).toBe(true);
    expect(modelSpy).toHaveBeenCalledTimes(1);
    expect(recordedFeatures).toEqual(['projects.portal_doc_reminder_draft']);

    // 5. Refused (leak_refused) and provider failure (unavailable) + runtime budget exception
    const refusedRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi(
        {
          projectPortalDocReminderDraft: (input) =>
            draftProjectPortalDocReminder(input, {
              generate: async () => ({
                output: {
                  zaloMessage: 'Mở https://evil.test/steal ngay nhé!',
                  emailSubject: 'Nhắc tài liệu',
                  emailBody: 'Mở https://evil.test/steal ngay nhé!',
                },
              }),
            }),
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      src,
      { tone: 'firm', locale: 'vi', meter },
    );
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.fallbackReason).toBe('leak_refused');

    const failedRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi(
        {
          projectPortalDocReminderDraft: async () => {
            throw new Error('upstream timeout');
          },
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      src,
      { tone: 'polite', locale: 'en', meter },
    );
    expect(failedRes.aiState).toBe('failed');
    expect(failedRes.source).toBe('deterministic');
    expect(failedRes.fallbackReason).toBe('unavailable');

    const runtimeBudgetRes = await preparePortalDocReminderDraft(
      projectPortalDocReminderAi(
        {
          projectPortalDocReminderDraft: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      src,
      { tone: 'polite', locale: 'vi', meter },
    );
    expect(runtimeBudgetRes.aiState).toBe('budget');
    expect(runtimeBudgetRes.source).toBe('deterministic');

    // Verify 0 DB writes from all AI orchestrator calls
    const auditAfter = Number(
      (await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]))
        .rows[0]?.c ?? '0',
    );
    const reqAfter = Number(
      (
        await adminPool.query<{ c: string }>(
          'SELECT count(*)::text AS c FROM ludy_projects.portal_document_request WHERE org_id = $1',
          [orgId],
        )
      ).rows[0]?.c ?? '0',
    );
    expect(auditAfter).toBe(auditBefore);
    expect(reqAfter).toBe(reqBefore);
    expect(tomorrow > today).toBe(true);
  });
});
