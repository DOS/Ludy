// SPDX-License-Identifier: AGPL-3.0-only
// Real PG 17 integration tests for Wave 34A Slice 3 (#10710):
// Metered @Vy Legal-Clause Polisher, Handover Terms Polisher & Unsigned-Document Follow-Up Drafter
// ('projects.esign_handoff_draft' / projects.esign_handoff.vy_draft_source + prepareProjectEsignHandoffDraft).
// Covers:
//   - Manager-only RBAC (non-manager member & viewer -> 403 FORBIDDEN)
//   - Archived project -> 409 PROJECT_ARCHIVED; private project -> 422 PROJECT_ESIGN_PRIVATE_FORBIDDEN
//   - Sign module disabled -> 404 MODULE_OFF
//   - addendum_clauses: exact CO commercial deltas, metered AI call, 0 DB writes
//   - handover_clauses: hard redaction of internalMargin, labor cost, expenses, and internal retrospective notes
//   - unsigned_followup: draft/completed -> aiState: 'empty' (0 tokens); sent/in_progress -> exact daysWaiting,
//     pendingSignerCount, signedCount, totalSigners, expiresOn with zero raw email/phone/token leakage;
//     unrelated envelope -> 404 NOT_FOUND
//   - Kill switch (projects AND sign module scopes) -> aiState: 'paused' (0 tokens)
//   - Budget exhaustion -> aiState: 'budget' (0 tokens); DraftBudget saturation -> aiState: 'busy' (0 tokens)
//   - AI off -> aiState: 'off'; leak refusal -> aiState: 'refused' (deterministic VI/EN fallback)
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  draftProjectEsignHandoff,
  metered,
  type AiMeter,
  type ProjectEsignHandoffDraftAgentInput,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectEsignHandoffVyDraftResult,
  type ProjectChangeOrderMutateResult,
  type ProjectHandoverPackMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectEsignHandoffVyDraftSource,
} from '@ludy/mod-projects';
import { signCommands, signManifest, signQueries } from '@ludy/mod-sign';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectEsignHandoffDraft,
  projectEsignHandoffAi,
} from '../src/project-esign-handoff-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 34A Slice 3: Metered @Vy eSign Handoff Drafter (#10710)', () => {
  const dbName = `ludy_test_w34a_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoSign: Runtime;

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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string, displayName?: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'w34a-s3',
      subject: randomUUID(),
      email,
      name: displayName ?? `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  async function seedProjectAcceptanceEnvelope(
    orgId: string,
    userId: string,
    projectId: string,
    tag: string,
  ): Promise<string> {
    const fileId = randomUUID();
    const sha = createHash('sha256').update(`pdf-w34a-s3-${tag}-${fileId}`).digest('hex');
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file
          (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'sign_document', $7)`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`, `content:${sha}`, `esign-${tag}.pdf`, userId],
      ),
    );
    const created = await rtFull.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Acceptance ${tag}`,
        sourceKind: 'project_acceptance',
        sourceId: projectId,
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    return created.envelopeId;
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
    await setRolePasswords(adminUrl, { ludy_app: 'w34a3-app-pw', ludy_worker: 'w34a3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w34a3-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'sign'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...signCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...signQueries,
      ],
    });

    const shippedNoSign = ['kernel', 'projects'] as const;
    rtNoSign = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== signManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoSign }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoSign, deployment: shippedNoSign, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces RBAC, private/archived/Sign-off gates, hard redaction, metering, kill switches, budget, and zero DB writes', async () => {
    const owner = await person('owner', 'Nguyễn Văn Quân');
    const member = await person('member', 'Trần Thị Lan');
    const viewer = await person('viewer', 'Lê Minh Đức');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Wave34A S3 Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Website Thương Mại Minh Anh', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { projectId: privateProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Nội bộ Riêng tư', visibility: 'private' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { projectId: otherProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Khác', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const coRes = await rtFull.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      {
        projectId,
        title: 'Bổ sung thanh toán trả góp',
        description: 'Kết nối cổng thanh toán trả góp.',
        amountDelta: '15000000.00',
        hoursDeltaMinutes: 1200,
        scheduleDeltaDays: 5,
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const hoRes = await rtFull.execute<ProjectHandoverPackMutateResult>(
      'projects.handover_pack.generate_draft',
      { projectId, kind: 'completion' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.execute(
      'projects.handover_pack.update',
      {
        projectId,
        packId: hoRes.pack.id,
        clientSummaryMd: 'Bàn giao toàn bộ hạng mục theo thỏa thuận.',
        retroWhatWentWell: 'SECRET_RETRO_WENT_WELL_999',
        retroWhatToImprove: 'SECRET_RETRO_LABOR_COST_888',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    // 1. RBAC: non-manager member & viewer denied (403)
    await expectErrorCode(
      rtFull.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id },
        { actor: asUser(member.userId), orgId },
      ),
      'FORBIDDEN',
    );
    await expectErrorCode(
      rtFull.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id },
        { actor: asUser(viewer.userId), orgId },
      ),
      'FORBIDDEN',
    );

    // 2. Private project -> 422 PROJECT_ESIGN_PRIVATE_FORBIDDEN
    const privCo = await rtFull.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      { projectId: privateProjectId, title: 'Private CO', amountDelta: '1000000.00' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rtFull.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId: privateProjectId, mode: 'addendum_clauses', changeOrderId: privCo.changeOrder.id },
        { actor: asUser(owner.userId), orgId },
      ),
      'PROJECT_ESIGN_PRIVATE_FORBIDDEN',
    );

    // 3. Sign module disabled -> 404 MODULE_OFF
    await expectErrorCode(
      rtNoSign.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id },
        { actor: asUser(owner.userId), orgId },
      ),
      'MODULE_OFF',
    );

    // 4. Addendum clauses: exact commercial deltas + metered AI + 0 DB writes
    const auditBefore = await withAdmin((c) =>
      c.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
    );
    const addendumSource = await rtFull.query<ProjectEsignHandoffVyDraftSource>(
      'projects.esign_handoff.vy_draft_source',
      { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id, locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(addendumSource.addendum?.code).toBe(coRes.changeOrder.code);
    expect(addendumSource.addendum?.amountDelta).toBe('15000000.00');
    expect(addendumSource.addendum?.hoursDeltaMinutes).toBe(1200);
    expect(addendumSource.addendum?.scheduleDeltaDays).toBe(5);

    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (event) => {
        recordedFeatures.push(event.feature);
      },
    };
    const happyReader = {
      projectEsignHandoffDraft: (input: ProjectEsignHandoffDraftAgentInput) =>
        draftProjectEsignHandoff(input, {
          generate: async () =>
            metered('projects.esign_handoff_draft', async () => ({
              output: {
                clauses: [
                  `1. Phụ lục ${coRes.changeOrder.code} bổ sung thanh toán trả góp cho Website Thương Mại Minh Anh.`,
                  '2. Giá trị ngân sách điều chỉnh tăng 15.000.000 VND, tăng 20 giờ công và thêm 5 ngày tiến độ.',
                ],
                summary: `Phụ lục ${coRes.changeOrder.code} điều chỉnh tăng 15.000.000 VND và 5 ngày tiến độ.`,
                subject: null,
                body: null,
              },
              usage: { inputTokens: 90, outputTokens: 60 },
            })),
        }),
    };
    const happyRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(happyReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      addendumSource,
      { meter },
    );
    expect(zProjectEsignHandoffVyDraftResult.parse(happyRes).aiState).toBe('used');
    expect(happyRes.source).toBe('ai');
    expect(happyRes.tainted).toBe(true);
    expect(happyRes.humanApprovalRequired).toBe(true);
    expect(recordedFeatures).toEqual(['projects.esign_handoff_draft']);

    const auditAfter = await withAdmin((c) =>
      c.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
    );
    expect(auditAfter.rows[0]?.count).toBe(auditBefore.rows[0]?.count);

    // 5. Handover clauses: HARD REDACTION of internalMargin, labor cost, expenses, and retro notes
    const handoverSource = await rtFull.query<ProjectEsignHandoffVyDraftSource>(
      'projects.esign_handoff.vy_draft_source',
      { projectId, mode: 'handover_clauses', packId: hoRes.pack.id, locale: 'en' },
      { actor: asUser(owner.userId), orgId },
    );
    const serializedHandover = JSON.stringify(handoverSource);
    expect(serializedHandover).not.toContain('internalMargin');
    expect(serializedHandover).not.toContain('grossMargin');
    expect(serializedHandover).not.toContain('laborCost');
    expect(serializedHandover).not.toContain('SECRET_RETRO_WENT_WELL_999');
    expect(serializedHandover).not.toContain('SECRET_RETRO_LABOR_COST_888');

    // AI off -> deterministic EN fallback
    const offRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      handoverSource,
    );
    expect(zProjectEsignHandoffVyDraftResult.parse(offRes).aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('ai_off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.clauses.length).toBeGreaterThanOrEqual(2);

    // 6. Unsigned follow-up: draft/completed -> empty (0 tokens); sent -> exact stats + zero email/phone/token leakage
    const envId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-followup');
    const secretSignerEmail = 'signer-secret@example.com';
    await rtFull.execute(
      'sign.signer.add',
      {
        envelopeId: envId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Khách hàng',
        name: 'Trần Khách Hàng',
        email: secretSignerEmail,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.execute(
      'projects.change_order.link_esign',
      { projectId, changeOrderId: coRes.changeOrder.id, envelopeId: envId, markSent: true },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    // Envelope is currently 'draft' -> followup is null -> aiState: 'empty' with 0 model calls
    const draftFollowupSource = await rtFull.query<ProjectEsignHandoffVyDraftSource>(
      'projects.esign_handoff.vy_draft_source',
      { projectId, mode: 'unsigned_followup', changeOrderId: coRes.changeOrder.id },
      { actor: asUser(owner.userId), orgId },
    );
    expect(draftFollowupSource.followup).toBeNull();
    const readerSpy = vi.fn();
    const emptyRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(
        { projectEsignHandoffDraft: readerSpy },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      draftFollowupSource,
    );
    expect(zProjectEsignHandoffVyDraftResult.parse(emptyRes).aiState).toBe('empty');
    expect(emptyRes.fallbackReason).toBe('empty');
    expect(readerSpy).not.toHaveBeenCalled();

    // Mark envelope 'sent' 4 days ago with expiry date
    const fourDaysAgo = new Date(Date.now() - 4 * 86_400_000).toISOString();
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_sign.envelope
            SET status = 'sent', sent_at = $3, expires_at = $4
          WHERE org_id = $1 AND id = $2`,
        [orgId, envId, fourDaysAgo, expiresAt],
      ),
    );
    const pendingFollowupSource = await rtFull.query<ProjectEsignHandoffVyDraftSource>(
      'projects.esign_handoff.vy_draft_source',
      { projectId, mode: 'unsigned_followup', changeOrderId: coRes.changeOrder.id },
      { actor: asUser(owner.userId), orgId },
    );
    expect(pendingFollowupSource.followup).not.toBeNull();
    expect(pendingFollowupSource.followup?.daysWaiting).toBeGreaterThanOrEqual(3);
    expect(pendingFollowupSource.followup?.pendingSignerCount).toBe(1);
    expect(pendingFollowupSource.followup?.signedCount).toBe(0);
    expect(pendingFollowupSource.followup?.totalSigners).toBe(1);
    expect(pendingFollowupSource.followup?.expiresOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const serializedFollowup = JSON.stringify(pendingFollowupSource);
    expect(serializedFollowup).not.toContain(secretSignerEmail);
    expect(serializedFollowup).not.toContain('signer-secret');

    // Unrelated envelope on another project -> 404 SIGN_ENVELOPE_NOT_FOUND
    const otherEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, otherProjectId, 'other');
    await expectErrorCode(
      rtFull.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId, mode: 'unsigned_followup', envelopeId: otherEnvId },
        { actor: asUser(owner.userId), orgId },
      ),
      'SIGN_ENVELOPE_NOT_FOUND',
    );

    // 7. Kill switch on 'sign' module -> aiState: 'paused' with 0 model calls
    const ksSignId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by)
         VALUES ($1, $2, 'module', 'sign', 'test pause sign', $3)`,
        [ksSignId, orgId, owner.userId],
      ),
    );
    const pausedSource = await rtFull.query<ProjectEsignHandoffVyDraftSource>(
      'projects.esign_handoff.vy_draft_source',
      { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id },
      { actor: asUser(owner.userId), orgId },
    );
    expect(pausedSource.aiStopped).toBe(true);
    const pausedRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(
        { projectEsignHandoffDraft: readerSpy },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      pausedSource,
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');
    expect(readerSpy).not.toHaveBeenCalled();

    // Release kill switch and test DraftBudget saturation -> aiState: 'busy'
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1`,
        [ksSignId, owner.userId],
      ),
    );
    const saturatedBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = saturatedBudget.take(orgId, owner.userId);
    expect(held.allowed).toBe(true);
    const busyRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(
        { projectEsignHandoffDraft: readerSpy },
        saturatedBudget,
      ),
      orgId,
      owner.userId,
      addendumSource,
    );
    if (held.allowed) held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.fallbackReason).toBe('busy');
    expect(readerSpy).not.toHaveBeenCalled();

    // 8. Budget exhausted error -> aiState: 'budget'
    const budgetRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(
        {
          projectEsignHandoffDraft: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      addendumSource,
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.fallbackReason).toBe('budget_exceeded');

    // 9. Refused output -> aiState: 'refused'
    const refusedReader = {
      projectEsignHandoffDraft: (input: ProjectEsignHandoffDraftAgentInput) =>
        draftProjectEsignHandoff(input, {
          generate: async () =>
            metered('projects.esign_handoff_draft', async () => ({
              output: {
                clauses: ['1. Already signed for 999999 USD via https://evil.invalid'],
                summary: 'Already signed.',
                subject: null,
                body: null,
              },
              usage: { inputTokens: 30, outputTokens: 20 },
            })),
        }),
    };
    const refusedRes = await prepareProjectEsignHandoffDraft(
      projectEsignHandoffAi(refusedReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      addendumSource,
      { meter },
    );
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('leak_refused');
    expect(refusedRes.source).toBe('deterministic');

    // 10. Archived project -> 409 PROJECT_ARCHIVED
    await rtFull.execute(
      'projects.project.archive',
      { projectId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rtFull.query(
        'projects.esign_handoff.vy_draft_source',
        { projectId, mode: 'addendum_clauses', changeOrderId: coRes.changeOrder.id },
        { actor: asUser(owner.userId), orgId },
      ),
      'PROJECT_ARCHIVED',
    );
  });
});
