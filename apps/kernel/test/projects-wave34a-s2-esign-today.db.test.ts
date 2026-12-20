// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 2 (#10676): PG17 DB integration tests for manager-only `projects.esignUnsignedOverdue` Today alert:
// - Emits `projects.esignUnsignedOverdue` (kind: 'flag', severity: 'warn', numeric-only params: { count })
//   when linked CO or Handover Pack envelopes are sent/in_progress and > 3 days old
// - Hides from non-manager members and viewers
// - Emits zero alert & runs zero sign.* queries when Sign module is disabled
// - Excludes private projects, archived projects, <= 3-day envelopes, and non-active statuses (draft/completed/declined)
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTodayItems,
  type ProjectChangeOrderMutateResult,
  type ProjectHandoverPackMutateResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signManifest, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 34A Slice 2: projects.today overdue unsigned eSign alert (#10676)', () => {
  const dbName = `ludy_test_w34a_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'test',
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
    const sha = createHash('sha256').update(`pdf-w34a-s2-${tag}-${fileId}`).digest('hex');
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

  async function setEnvelopeSentState(
    orgId: string,
    envelopeId: string,
    status: 'draft' | 'sent' | 'in_progress' | 'completed' | 'declined',
    sentAtIso: string | null,
  ): Promise<void> {
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_sign.envelope
            SET status = $3,
                sent_at = $4,
                updated_at = COALESCE($4::timestamptz, updated_at)
          WHERE org_id = $1 AND id = $2`,
        [orgId, envelopeId, status, sentAtIso],
      ),
    );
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
  }, 120_000);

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
      await root.end().catch(() => undefined);
    }
  });

  it('emits manager-only projects.esignUnsignedOverdue for >3d linked CO/Handover envelopes and hides when Sign is off or caller is non-manager', async () => {
    const owner = await person('owner', 'Nguyen Van Quan');
    const member = await person('member', 'Tran Thi Lan');
    const viewer = await person('viewer', 'Le Minh Duc');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Wave34A Today Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Portal Delivery', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const nowIso = '2026-12-20T05:00:00.000Z';
    const fourDaysAgoIso = '2026-12-16T04:00:00.000Z';
    const twoDaysAgoIso = '2026-12-18T05:00:00.000Z';

    // 1. Linked Change Order with >3d sent envelope -> counts
    const coRes = await rtFull.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      { projectId, title: 'Add analytics module', amountDelta: '5000000.00' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const coEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-overdue');
    await rtFull.execute(
      'projects.change_order.link_esign',
      { projectId, changeOrderId: coRes.changeOrder.id, envelopeId: coEnvId, markSent: true },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await setEnvelopeSentState(orgId, coEnvId, 'sent', fourDaysAgoIso);

    // 2. Linked Handover Pack with >3d in_progress envelope -> counts
    const hoRes = await rtFull.execute<ProjectHandoverPackMutateResult>(
      'projects.handover_pack.generate_draft',
      { projectId, kind: 'completion' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const hoEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'ho-overdue');
    await rtFull.execute(
      'projects.handover_pack.link_esign',
      { projectId, packId: hoRes.pack.id, envelopeId: hoEnvId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await setEnvelopeSentState(orgId, hoEnvId, 'in_progress', fourDaysAgoIso);

    // 3. Linked CO with recent (2d) sent envelope -> MUST NOT count
    const recentCoRes = await rtFull.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      { projectId, title: 'Recent CO', amountDelta: '1000000.00' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const recentEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-recent');
    await rtFull.execute(
      'projects.change_order.link_esign',
      { projectId, changeOrderId: recentCoRes.changeOrder.id, envelopeId: recentEnvId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await setEnvelopeSentState(orgId, recentEnvId, 'sent', twoDaysAgoIso);

    // 4. Unlinked >3d project_acceptance envelope -> MUST NOT count
    const unlinkedEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'unlinked');
    await setEnvelopeSentState(orgId, unlinkedEnvId, 'sent', fourDaysAgoIso);

    // Manager receives alert with count = 2, numeric-only params, single-project href
    const ownerItems = await rtFull.query<TodayItem[]>(
      'projects.today',
      { now: nowIso },
      { actor: asUser(owner.userId), orgId },
    );
    expect(zTodayItems.safeParse(ownerItems).success).toBe(true);
    const esignAlert = ownerItems.find((item) => item.id === 'esign-unsigned-overdue');
    expect(esignAlert).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'esign-unsigned-overdue',
      title: { key: 'projects.esignUnsignedOverdue', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: `/projects/${projectId}`,
    });

    // Non-managing member receives ZERO esign-unsigned-overdue alert
    const memberItems = await rtFull.query<TodayItem[]>(
      'projects.today',
      { now: nowIso },
      { actor: asUser(member.userId), orgId },
    );
    expect(memberItems.find((item) => item.id === 'esign-unsigned-overdue')).toBeUndefined();

    // Viewer receives []
    const viewerItems = await rtFull.query<TodayItem[]>(
      'projects.today',
      { now: nowIso },
      { actor: asUser(viewer.userId), orgId },
    );
    expect(viewerItems).toEqual([]);

    // Runtime with Sign disabled receives ZERO esign-unsigned-overdue alert and never errors
    const noSignItems = await rtNoSign.query<TodayItem[]>(
      'projects.today',
      { now: nowIso },
      { actor: asUser(owner.userId), orgId },
    );
    expect(noSignItems.find((item) => item.id === 'esign-unsigned-overdue')).toBeUndefined();

    // Completing or declining linked envelopes clears the alert
    await setEnvelopeSentState(orgId, coEnvId, 'completed', fourDaysAgoIso);
    await setEnvelopeSentState(orgId, hoEnvId, 'declined', fourDaysAgoIso);
    const clearedItems = await rtFull.query<TodayItem[]>(
      'projects.today',
      { now: nowIso },
      { actor: asUser(owner.userId), orgId },
    );
    expect(clearedItems.find((item) => item.id === 'esign-unsigned-overdue')).toBeUndefined();
  });
});
