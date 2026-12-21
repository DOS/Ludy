// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 tests for Wave 29B Slice 1 (#9786, Refs #9785):
// Deliverable Approval Lifecycle, Resolution Audit Trail & Safe Portal Branding Backend.
// Verifies SVG/URL/oversized logo rejection, hex accent validation, portal_link_open_v2 brand projection
// + v1 brand:null parity (#8758), approvalSummary counts, feedback reply metadata, resolve/reopen audit trail
// + outbox events + RBAC + pair CHECK, convert_to_task linked_task_id idempotency + ON DELETE SET NULL,
// cross-org/private RLS isolation, and PDPL erasure of brand_name & resolution_note.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES,
  type ProjectPortalFeedbackConvertToTaskResult,
  type ProjectPortalFeedbackListResult,
  type ProjectPortalFeedbackReplyResult,
  type ProjectPortalFeedbackResolutionResult,
  type ProjectPortalLinkListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalTaskMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { portalFeedbackSubmit, portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_WEBP_DATA_URI =
  'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const SVG_DATA_URI =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjxzY3JpcHQ+YWxlcnQoMSk8L3NjcmlwdD48L3N2Zz4=';

suite('Wave 29B Slice 1: Deliverable Approval, Resolution Audit & Safe Portal Branding (#9786)', () => {
  const dbName = `ludy_test_w29b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let otherOrgProjectId = '';
  let task1Id = '';
  let task2Id = '';
  let task3Id = '';
  let privateFeedbackId = '';
  let archivedFeedbackId = '';
  const users: Record<string, string> = {};
  const sessionKey = Buffer.alloc(32, 9);

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown, targetOrgId = orgId, idempotencyKey = randomUUID()) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey });
  const ask = <O = unknown>(who: string, name: string, input: unknown, targetOrgId = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrgId });

  const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  }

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
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);

    db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    });

    for (const key of ['owner', 'member', 'outsiderMember', 'viewer', 'otherOrgOwner']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'w29b-s1-test',
        subject: key,
        email: `${key}@w29b.test`,
        name: `User ${key}`,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Cong ty Studio Wave 29B')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOrgOwner'), 'Cong ty Ngoai Wave 29B')).orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1, $2, 'member'),
         ($1, $3, 'member'),
         ($1, $4, 'viewer')`,
      [orgId, users.member, users.outsiderMember, users.viewer],
    );

    projectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Brand & Approval',
        visibility: 'org',
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Rieng Tu 29B',
        visibility: 'private',
      })
    ).projectId;

    archivedProjectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Luu Tru 29B',
        visibility: 'org',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(
        'otherOrgOwner',
        'projects.project.create',
        { name: 'Du an Org Khac 29B', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;

    await exec('owner', 'projects.column.init_defaults', { projectId });

    task1Id = (
      await exec<{ taskId: string }>('owner', 'projects.task.create', {
        projectId,
        title: 'Hang muc 1 - Trang chu',
        assigneePositionId: null,
      })
    ).taskId;
    task2Id = (
      await exec<{ taskId: string }>('owner', 'projects.task.create', {
        projectId,
        title: 'Hang muc 2 - Bo nhan dien',
        assigneePositionId: null,
      })
    ).taskId;
    task3Id = (
      await exec<{ taskId: string }>('owner', 'projects.task.create', {
        projectId,
        title: 'Hang muc 3 - Noi bo khong can duyet',
        assigneePositionId: null,
      })
    ).taskId;

    const ghConnectionId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection
         (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'github_pat', $3, 'Test GitHub 29B', $4)`,
      [orgId, ghConnectionId, `gh-pat-${ghConnectionId.slice(0, 8)}`, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_projects.github_project_binding
         (org_id, project_id, channel_connection_id, github_enabled, task_key_prefix, next_task_number, created_by)
       VALUES ($1, $2, $3, true, 'REV', 1, $4)`,
      [orgId, projectId, ghConnectionId, users.owner],
    );

    // Seed private project feedback for RLS checks
    const privToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: privateProjectId,
      label: 'Cong Rieng Tu 29B',
      allowClientFeedback: true,
      tokenHash: tokenSha256(privToken),
    });
    const privFb = await portalFeedbackSubmit(
      runtime,
      {
        token: privToken,
        verdict: 'changes_requested',
        authorName: 'Khach Rieng Tu',
        body: 'Can chinh sua muc rieng tu',
      },
      undefined,
      sessionKey,
    );
    if (privFb.status !== 'ok') throw new Error('Failed to seed private feedback');
    privateFeedbackId = privFb.result.feedback.id;

    // Seed archived project feedback before archiving
    const archToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: archivedProjectId,
      label: 'Cong Luu Tru 29B',
      allowClientFeedback: true,
      tokenHash: tokenSha256(archToken),
    });
    const archFb = await portalFeedbackSubmit(
      runtime,
      {
        token: archToken,
        verdict: 'comment',
        authorName: 'Khach Luu Tru',
        body: 'Ghi chu truoc khi luu tru',
      },
      undefined,
      sessionKey,
    );
    if (archFb.status !== 'ok') throw new Error('Failed to seed archived feedback');
    archivedFeedbackId = archFb.result.feedback.id;
    await exec('owner', 'projects.project.archive', { projectId: archivedProjectId });
  }, 60_000);

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    if (ADMIN && dbName) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end();
      }
    }
  });

  it('rejects SVG, external URL, oversized logo, and invalid hex accent at command and DB CHECK levels, and never writes raw logo or brandName PII to audit_event', async () => {
    const baseInput = () => ({
      projectId,
      label: 'Cong test branding',
      tokenHash: tokenSha256(randomBytes(32).toString('base64url')),
    });

    // Zod/command validation rejects SVG, external URLs, oversized base64, and bad hex colors.
    await expect(
      exec('owner', 'projects.portal.link.create', { ...baseInput(), brandLogo: SVG_DATA_URI }),
    ).rejects.toThrow();

    await expect(
      exec('owner', 'projects.portal.link.create', {
        ...baseInput(),
        brandLogo: 'https://evil.example/logo.png',
      }),
    ).rejects.toThrow();

    const oversizedLogo = `data:image/png;base64,${'A'.repeat(PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES)}`;
    await expect(
      exec('owner', 'projects.portal.link.create', { ...baseInput(), brandLogo: oversizedLogo }),
    ).rejects.toThrow();

    for (const badAccent of ['red', '#fff', '#12345g', 'rgb(0,0,0)', '#1234567']) {
      await expect(
        exec('owner', 'projects.portal.link.create', { ...baseInput(), brandAccent: badAccent }),
      ).rejects.toThrow();
    }

    // Valid branded portal link succeeds.
    const validToken = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong thuong hieu hop le',
      tokenHash: tokenSha256(validToken),
      brandName: 'Studio Minh PII-BRAND-01',
      brandAccent: '#2563EB',
      brandLogo: TINY_PNG_DATA_URI,
      hideBrandFooter: true,
    });
    expect(created.link.brand).toEqual({
      name: 'Studio Minh PII-BRAND-01',
      logo: TINY_PNG_DATA_URI,
      accent: '#2563EB',
      hideCrove: true,
    });

    // Direct SQL CHECK constraints enforce the exact same anti-XSS invariants at DB layer.
    await expect(
      sqlAdmin(`UPDATE ludy_projects.portal_link SET brand_logo = $1 WHERE org_id = $2 AND id = $3`, [
        SVG_DATA_URI,
        orgId,
        created.link.id,
      ]),
    ).rejects.toThrow(/portal_link_brand_logo_chk/);

    await expect(
      sqlAdmin(`UPDATE ludy_projects.portal_link SET brand_logo = $1 WHERE org_id = $2 AND id = $3`, [
        'https://cdn.example/evil.png',
        orgId,
        created.link.id,
      ]),
    ).rejects.toThrow(/portal_link_brand_logo_chk/);

    await expect(
      sqlAdmin(`UPDATE ludy_projects.portal_link SET brand_logo = $1 WHERE org_id = $2 AND id = $3`, [
        oversizedLogo,
        orgId,
        created.link.id,
      ]),
    ).rejects.toThrow(/portal_link_brand_logo_chk/);

    await expect(
      sqlAdmin(`UPDATE ludy_projects.portal_link SET brand_accent = $1 WHERE org_id = $2 AND id = $3`, [
        'expression(alert(1))',
        orgId,
        created.link.id,
      ]),
    ).rejects.toThrow(/portal_link_brand_accent_chk/);

    // Partial update updates only accent & logo (WebP) while keeping brandName; then clears brand fields.
    const updated = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.update', {
      portalLinkId: created.link.id,
      brandAccent: '#10B981',
      brandLogo: TINY_WEBP_DATA_URI,
    });
    expect(updated.link.brand).toEqual({
      name: 'Studio Minh PII-BRAND-01',
      logo: TINY_WEBP_DATA_URI,
      accent: '#10B981',
      hideCrove: true,
    });

    // Audit rows must never contain raw logo base64 or raw brandName PII.
    const auditRows = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command IN ('projects.portal.link.create', 'projects.portal.link.update')`,
      [orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('PII-BRAND-01');
      expect(serialized).not.toContain('iVBORw0KGgo');
      expect(serialized).not.toContain('UklGRh4A');
    }

    // Clearing all brand fields makes link.brand === null again.
    const cleared = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.update', {
      portalLinkId: created.link.id,
      brandName: null,
      brandAccent: null,
      brandLogo: null,
      hideBrandFooter: false,
    });
    expect(cleared.link.brand).toBeNull();
  });

  it('projects populated brand JSON in portal_link_open_v2 (open and OTP-gated) while keeping v1 portal_link_open brand: null (#8758 parity)', async () => {
    // 1. Unbranded link -> brand: null in both v2 and v1.
    const unbrandedToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong khong branding',
      tokenHash: tokenSha256(unbrandedToken),
    });
    const unbrandedV2 = await portalView(runtime, { token: unbrandedToken });
    const unbrandedV1 = await portalViewLegacyV1(runtime, { token: unbrandedToken });
    expect(unbrandedV2?.brand).toBeNull();
    expect(unbrandedV1?.brand).toBeNull();

    // 2. Open branded link -> v2 returns populated brand, v1 keeps brand: null.
    const brandedToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong co branding',
      tokenHash: tokenSha256(brandedToken),
      brandName: 'Agency Sang Tao',
      brandAccent: '#0F172A',
      brandLogo: TINY_PNG_DATA_URI,
      hideBrandFooter: true,
    });

    const openV2 = await portalView(runtime, { token: brandedToken });
    expect(openV2).not.toBeNull();
    expect(openV2?.requiresEmailOtp).toBe(false);
    expect(openV2?.brand).toEqual({
      name: 'Agency Sang Tao',
      logo: TINY_PNG_DATA_URI,
      accent: '#0F172A',
      hideCrove: true,
    });

    const openV1 = await portalViewLegacyV1(runtime, { token: brandedToken });
    expect(openV1).not.toBeNull();
    expect(openV1?.requiresEmailOtp).toBe(false);
    expect(openV1?.brand).toBeNull();

    // 3. OTP-gated branded link -> v2 returns populated brand on OTP prompt AND after verification; v1 keeps brand: null.
    const otpEmail = 'brand-client@w29b.test';
    const otpToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong OTP co branding',
      allowedEmails: [otpEmail],
      tokenHash: tokenSha256(otpToken),
      brandName: 'Studio OTP',
      brandAccent: '#7C3AED',
      hideBrandFooter: false,
    });

    const otpPromptV2 = await portalView(runtime, { token: otpToken });
    expect(otpPromptV2).toMatchObject({
      requiresEmailOtp: true,
      brand: {
        name: 'Studio OTP',
        logo: null,
        accent: '#7C3AED',
        hideCrove: false,
      },
    });

    const otpPromptV1 = await portalViewLegacyV1(runtime, { token: otpToken });
    expect(otpPromptV1).toMatchObject({
      requiresEmailOtp: true,
      brand: null,
    });

    const otpOpenV2 = await portalView(runtime, { token: otpToken }, tokenSha256(otpEmail));
    expect(otpOpenV2?.requiresEmailOtp).toBe(false);
    expect(otpOpenV2?.brand).toEqual({
      name: 'Studio OTP',
      logo: null,
      accent: '#7C3AED',
      hideCrove: false,
    });
  });

  it('tracks approvalRequired, approvalSummary lifecycle, reply_count/reply_updated_at, resolve/reopen audit + events, and idempotent convert_to_task linked_task_id', async () => {
    const token = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong duyet hang muc',
      allowClientFeedback: true,
      tokenHash: tokenSha256(token),
    });
    const linkId = created.link.id;

    // Add 3 tasks: task1 approvalRequired=true, task2 default false (then toggled true), task3 false.
    const pt1 = await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.add', {
      portalLinkId: linkId,
      taskId: task1Id,
      clientTitle: 'Ban giao 1',
      approvalRequired: true,
    });
    expect(pt1.portalTask.approvalRequired).toBe(true);

    const pt2 = await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.add', {
      portalLinkId: linkId,
      taskId: task2Id,
      clientTitle: 'Ban giao 2',
    });
    expect(pt2.portalTask.approvalRequired).toBe(false);

    const pt2Updated = await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.update', {
      portalTaskId: pt2.portalTask.id,
      approvalRequired: true,
    });
    expect(pt2Updated.portalTask.approvalRequired).toBe(true);

    await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.add', {
      portalLinkId: linkId,
      taskId: task3Id,
      clientTitle: 'Thong tin tham khao',
      approvalRequired: false,
    });

    const readLink = async () => {
      const res = await ask<ProjectPortalLinkListResult>('member', 'projects.portal.link.list', { projectId });
      const found = res.links.find((l) => l.id === linkId);
      if (!found) throw new Error('Expected portal link in list');
      return found;
    };

    // Initial summary: 2 approvalRequired tasks, both pending.
    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 0,
      changesRequested: 0,
      pending: 2,
    });

    // A plain comment on pt1 does not change approvalSummary from pending.
    const commentRes = await portalFeedbackSubmit(
      runtime,
      {
        token,
        portalTaskId: pt1.portalTask.id,
        verdict: 'comment',
        authorName: 'Chi Hoa',
        body: 'Cho hoi kich thuoc banner?',
      },
      undefined,
      sessionKey,
    );
    expect(commentRes.status).toBe('ok');
    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 0,
      changesRequested: 0,
      pending: 2,
    });

    // Client submits changes_requested on pt1 -> changesRequested: 1, pending: 1.
    const changesRes = await portalFeedbackSubmit(
      runtime,
      {
        token,
        portalTaskId: pt1.portalTask.id,
        verdict: 'changes_requested',
        authorName: 'Chi Hoa',
        body: 'Can tang kich thuoc logo len 20%',
      },
      undefined,
      sessionKey,
    );
    expect(changesRes.status).toBe('ok');
    if (changesRes.status !== 'ok') throw new Error('Expected changes_requested ok');
    const changesFbId = changesRes.result.feedback.id;

    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 0,
      changesRequested: 1,
      pending: 1,
    });

    // Reply twice -> replyCount increments 1 -> 2, repliedAt stays first reply time, replyUpdatedAt updates.
    const reply1 = await exec<ProjectPortalFeedbackReplyResult>('owner', 'projects.portal.feedback.reply', {
      feedbackId: changesFbId,
      replyBody: 'Da nhan yeu cau, doi thiet ke dang sua.',
    });
    expect(reply1.feedback.replyCount).toBe(1);
    expect(reply1.feedback.repliedAt).toBeTruthy();
    expect(reply1.feedback.replyUpdatedAt).toBe(reply1.feedback.repliedAt);

    const reply2 = await exec<ProjectPortalFeedbackReplyResult>('owner', 'projects.portal.feedback.reply', {
      feedbackId: changesFbId,
      replyBody: 'Da cap nhat ban sua v2, moi anh chi xem lai.',
    });
    expect(reply2.feedback.replyCount).toBe(2);
    expect(reply2.feedback.repliedAt).toBe(reply1.feedback.repliedAt);
    expect(reply2.feedback.replyUpdatedAt).toBeTruthy();

    // convert_to_task persists linked_task_id atomically and is idempotent across distinct idempotency keys.
    const conv1 = await exec<ProjectPortalFeedbackConvertToTaskResult>(
      'member',
      'projects.portal.feedback.convert_to_task',
      { projectId, feedbackId: changesFbId },
      orgId,
      randomUUID(),
    );
    expect(conv1.taskKey).toBe('REV-1');

    const conv2 = await exec<ProjectPortalFeedbackConvertToTaskResult>(
      'owner',
      'projects.portal.feedback.convert_to_task',
      { projectId, feedbackId: changesFbId, title: 'Tieu de khac khong tao task moi' },
      orgId,
      randomUUID(),
    );
    expect(conv2).toEqual(conv1);

    const taskCountAfterConvert = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2`,
      [orgId, projectId],
    );
    // 3 seeded tasks + exactly 1 revision task (no duplicate).
    expect(taskCountAfterConvert.rows[0]?.cnt).toBe(4);

    // feedback.list projects linkedTaskId and linkedTaskKey.
    const fbListAfterConvert = await ask<ProjectPortalFeedbackListResult>('member', 'projects.portal.feedback.list', {
      portalLinkId: linkId,
    });
    const convertedFbItem = fbListAfterConvert.feedback.find((f) => f.id === changesFbId);
    expect(convertedFbItem?.linkedTaskId).toBe(conv1.taskId);
    expect(convertedFbItem?.linkedTaskKey).toBe('REV-1');
    expect(convertedFbItem?.replyCount).toBe(2);

    // Resolve feedback (member allowed, R1) with resolution note -> zero PII in idempotency_key & audit_event.
    const resolveIdemKey = randomUUID();
    const resolved = await exec<ProjectPortalFeedbackResolutionResult>(
      'member',
      'projects.portal.feedback.resolve',
      {
        feedbackId: changesFbId,
        resolutionNote: 'Da hoan thanh chinh sua cho Chi Hoa PII-RES-NOTE-01',
      },
      orgId,
      resolveIdemKey,
    );
    expect(resolved).toMatchObject({
      feedbackId: changesFbId,
      portalLinkId: linkId,
      projectId,
      resolutionStatus: 'resolved',
      resolvedBy: users.member,
    });
    expect(resolved.resolvedAt).toBeTruthy();

    // Resolving changes_requested moves deliverable back to pending client re-approval.
    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 0,
      changesRequested: 0,
      pending: 2,
    });

    const fbListResolved = await ask<ProjectPortalFeedbackListResult>('member', 'projects.portal.feedback.list', {
      portalLinkId: linkId,
    });
    const resolvedItem = fbListResolved.feedback.find((f) => f.id === changesFbId);
    expect(resolvedItem?.resolutionStatus).toBe('resolved');
    expect(resolvedItem?.resolvedBy).toBe(users.member);
    expect(resolvedItem?.resolvedByName).toBe('User member');
    expect(resolvedItem?.resolvedAt).toBeTruthy();
    expect(resolvedItem?.resolutionNote).toBe('Da hoan thanh chinh sua cho Chi Hoa PII-RES-NOTE-01');

    // Verify zero PII in idempotency_key.response and audit_event.detail.
    const resolveIdemRow = await sqlAdmin<{ response: unknown }>(
      `SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2`,
      [orgId, resolveIdemKey],
    );
    expect(JSON.stringify(resolveIdemRow.rows[0]?.response)).not.toContain('PII-RES-NOTE-01');

    const resolveAuditRow = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'projects.portal.feedback.resolve'`,
      [orgId],
    );
    expect(resolveAuditRow.rows.length).toBeGreaterThanOrEqual(1);
    for (const row of resolveAuditRow.rows) {
      expect(JSON.stringify(row.detail)).not.toContain('PII-RES-NOTE-01');
    }

    // Reopen feedback -> clears resolution fields and moves deliverable back to changesRequested: 1.
    const reopened = await exec<ProjectPortalFeedbackResolutionResult>(
      'owner',
      'projects.portal.feedback.reopen',
      { feedbackId: changesFbId },
    );
    expect(reopened).toEqual({
      feedbackId: changesFbId,
      portalLinkId: linkId,
      projectId,
      resolutionStatus: 'open',
      resolvedBy: null,
      resolvedAt: null,
    });
    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 0,
      changesRequested: 1,
      pending: 1,
    });

    // Outbox emitted both resolved and reopened events.
    const outboxEvents = await sqlAdmin<{ type: string }>(
      `SELECT type FROM ludy_kernel.outbox_event
        WHERE org_id = $1
          AND type IN ('projects.portal.feedback.resolved', 'projects.portal.feedback.reopened')`,
      [orgId],
    );
    const eventTypes = outboxEvents.rows.map((r) => r.type);
    expect(eventTypes).toContain('projects.portal.feedback.resolved');
    expect(eventTypes).toContain('projects.portal.feedback.reopened');

    // Client approves pt1, then leaves a follow-up comment -> approvalSummary stays approved: 1!
    const approveRes = await portalFeedbackSubmit(
      runtime,
      {
        token,
        portalTaskId: pt1.portalTask.id,
        verdict: 'approved',
        authorName: 'Chi Hoa',
        body: 'Ban v2 rat dep, da duyet.',
      },
      undefined,
      sessionKey,
    );
    expect(approveRes.status).toBe('ok');

    const followUpComment = await portalFeedbackSubmit(
      runtime,
      {
        token,
        portalTaskId: pt1.portalTask.id,
        verdict: 'comment',
        authorName: 'Chi Hoa',
        body: 'Cam on team nhieu!',
      },
      undefined,
      sessionKey,
    );
    expect(followUpComment.status).toBe('ok');

    expect((await readLink()).approvalSummary).toEqual({
      total: 2,
      approved: 1,
      changesRequested: 0,
      pending: 1,
    });

    // DB pair CHECK constraint rejects inconsistent resolution_status / resolved_at states.
    await expect(
      sqlAdmin(
        `UPDATE ludy_projects.portal_feedback
            SET resolution_status = 'resolved', resolved_at = NULL
          WHERE org_id = $1 AND id = $2`,
        [orgId, changesFbId],
      ),
    ).rejects.toThrow(/portal_feedback_resolution_pair_chk/);

    await expect(
      sqlAdmin(
        `UPDATE ludy_projects.portal_feedback
            SET resolution_status = 'open', resolved_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgId, changesFbId],
      ),
    ).rejects.toThrow(/portal_feedback_resolution_pair_chk/);

    // Removing the linked task via projects.task.remove clears linked_task_id via ON DELETE SET NULL
    // (and passes #1710 declared-writes guard) without deleting the feedback row.
    const removedLinked = await exec<{ removed: boolean }>('owner', 'projects.task.remove', {
      projectId,
      taskId: conv1.taskId,
    });
    expect(removedLinked.removed).toBe(true);
    const fbAfterTaskDelete = await sqlAdmin<{ linked_task_id: string | null }>(
      `SELECT linked_task_id FROM ludy_projects.portal_feedback WHERE org_id = $1 AND id = $2`,
      [orgId, changesFbId],
    );
    expect(fbAfterTaskDelete.rows).toHaveLength(1);
    expect(fbAfterTaskDelete.rows[0]?.linked_task_id).toBeNull();
  });

  it('enforces RBAC, agent guard, archived 409, private-project 404, and cross-org RLS on resolve/reopen', async () => {
    const token = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong RBAC 29B',
      allowClientFeedback: true,
      tokenHash: tokenSha256(token),
    });
    const fb = await portalFeedbackSubmit(
      runtime,
      {
        token,
        verdict: 'changes_requested',
        authorName: 'Khach RBAC',
        body: 'Can kiem tra quyen',
      },
      undefined,
      sessionKey,
    );
    if (fb.status !== 'ok') throw new Error('Expected feedback ok');
    const fbId = fb.result.feedback.id;

    // Viewer -> 403 FORBIDDEN
    await expect(
      exec('viewer', 'projects.portal.feedback.resolve', { feedbackId: fbId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec('viewer', 'projects.portal.feedback.reopen', { feedbackId: fbId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Agent actor -> 403 FORBIDDEN
    await expect(
      runtime.execute(
        'projects.portal.feedback.resolve',
        { feedbackId: fbId },
        { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Archived project -> 409 PROJECT_ARCHIVED
    await expect(
      exec('owner', 'projects.portal.feedback.resolve', { feedbackId: archivedFeedbackId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
    await expect(
      exec('owner', 'projects.portal.feedback.reopen', { feedbackId: archivedFeedbackId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // Private project non-member -> 404 PORTAL_FEEDBACK_NOT_FOUND
    await expect(
      exec('outsiderMember', 'projects.portal.feedback.resolve', { feedbackId: privateFeedbackId }),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });
    await expect(
      exec('outsiderMember', 'projects.portal.feedback.reopen', { feedbackId: privateFeedbackId }),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });

    // Cross-org isolation -> 404 PORTAL_FEEDBACK_NOT_FOUND
    await expect(
      exec('otherOrgOwner', 'projects.portal.feedback.resolve', { feedbackId: fbId }, otherOrgId),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });
    await expect(
      exec('otherOrgOwner', 'projects.portal.feedback.reopen', { feedbackId: fbId }, otherOrgId),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });

    // Sanity check: otherOrgProjectId exists and is isolated.
    expect(otherOrgProjectId).toBeTruthy();
  });

  it('redacts portal_link.brand_name and portal_feedback.resolution_note on PDPL personal_data.erase', async () => {
    const targetEmail = 'pdpl-brand-subject@w29b.test';
    const token = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong PDPL 29B',
      allowClientFeedback: true,
      tokenHash: tokenSha256(token),
      brandName: `Studio cua ${targetEmail}`,
      brandAccent: '#2563EB',
    });

    const fb = await portalFeedbackSubmit(
      runtime,
      {
        token,
        verdict: 'changes_requested',
        authorName: 'Khach PDPL',
        body: 'Can chinh sua trang dich vu',
      },
      undefined,
      sessionKey,
    );
    if (fb.status !== 'ok') throw new Error('Expected PDPL feedback ok');

    await exec<ProjectPortalFeedbackResolutionResult>('owner', 'projects.portal.feedback.resolve', {
      feedbackId: fb.result.feedback.id,
      resolutionNote: `Da gui ban sua cho ${targetEmail}`,
    });

    await runtime.execute(
      'kernel.personal_data.erase',
      { value: targetEmail },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );

    const linkAfter = await sqlAdmin<{ brand_name: string | null }>(
      `SELECT brand_name FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2`,
      [orgId, created.link.id],
    );
    expect(linkAfter.rows[0]?.brand_name).toBeTruthy();
    expect(linkAfter.rows[0]?.brand_name).not.toContain(targetEmail);

    const fbAfter = await sqlAdmin<{ resolution_note: string | null }>(
      `SELECT resolution_note FROM ludy_projects.portal_feedback WHERE org_id = $1 AND id = $2`,
      [orgId, fb.result.feedback.id],
    );
    expect(fbAfter.rows[0]?.resolution_note).toBeTruthy();
    expect(fbAfter.rows[0]?.resolution_note).not.toContain(targetEmail);
  });
});
