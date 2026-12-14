// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 24 package B (#8696, closing #8680 and #8638):
//   - sign.envelope.send conflicts under lock (409 SIGN_VERSION_CONFLICT) when expectedVersion mismatches,
//     when requireScheduledSend is true after the schedule was cancelled, or when expectedScheduledSendAt
//     does not match a cleared or rescheduled timestamp, leaving the draft unsent with zero signing events.
//   - sign.envelope.send succeeds with matching expectedVersion + expectedScheduledSendAt (including +07:00
//     offset representation of the same UTC instant) and clears scheduled_send_at, while ordinary unscheduled
//     draft send ({ envelopeId }) continues working unchanged.
//   - sign.template.create with sourceTemplateId and omitted routingMode inherits the live FOR SHARE
//     routing_mode after concurrent updates and clones roles, approvers, and fields under explicit SQL limits.
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  SignEnvelopeCancelScheduledSendResult,
  SignEnvelopeScheduleSendResult,
  zSignEnvelopeSendResult,
  zSignTemplateDetail,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type SignEnvelopeSendResult = z.infer<typeof zSignEnvelopeSendResult>;
type SignTemplateDetail = z.infer<typeof zSignTemplateDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HOUR_MS = 3_600_000;

suite('eSign Wave 24 package B polish bundle (#8696: #8680, #8638)', () => {
  const dbName = `ludy_test_sign_w24b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let memberA = '';
  let member2A = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asWorker = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w24b-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return fileId;
  }

  async function createReadyDraft(actorUserId: string, orgId: string, title: string) {
    const slug = title.replace(/\s+/g, '-').toLowerCase();
    const fileId = await ingestPdf(actorUserId, orgId, slug);
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title, routingMode: 'parallel', sourceKind: 'standalone', sourceFileId: fileId },
      { actor: asUser(actorUserId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: env.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: `Document ${title}` }],
      },
      { actor: asWorker, orgId },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Customer',
        name: 'Signer One',
        email: `signer-${slug}@example.com`,
        deliveryMode: 'email',
      },
      { actor: asUser(actorUserId), orgId },
    );
    const fieldsSet = await runtime.execute<{ version: number }>(
      'sign.field.set',
      {
        envelopeId: env.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.15,
            yNorm: 0.65,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { envelopeId: env.envelopeId, signerId: signer.signerId, version: fieldsSet.version };
  }

  async function envelopeState(envelopeId: string) {
    const { rows } = await adminPool!.query<{
      status: string;
      version: number;
      scheduled_send_at: Date | null;
    }>(
      `SELECT status, version, scheduled_send_at FROM ludy_sign.envelope WHERE id = $1::uuid`,
      [envelopeId],
    );
    return rows[0]!;
  }

  async function sentEventCount(envelopeId: string) {
    const { rows } = await adminPool!.query<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM ludy_sign.signing_event
       WHERE envelope_id = $1::uuid AND event_type = 'envelope_sent'`,
      [envelopeId],
    );
    return Number(rows[0]!.n);
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w24b-app-pw', ludy_worker: 'w24b-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: login('ludy_app', 'w24b-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'w24b-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-w24b',
      subject: 'owner-a',
      email: 'owner-a@w24b.test',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-w24b',
      subject: 'member-a',
      email: 'member-a@w24b.test',
      name: 'Member A',
    });
    member2A = await upsertIdentity(appDb, {
      issuer: 'sign-w24b',
      subject: 'member-2a',
      email: 'member-2a@w24b.test',
      name: 'Member 2A',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org W24B')).orgId;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'member')`,
      [orgA, memberA, member2A],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  }, 60_000);

  it('refuses queue Send now under lock when expectedVersion mismatches or schedule was cancelled/rescheduled concurrently (#8638)', async () => {
    // 1. Concurrent schedule cancellation before queue Send now -> 409 SIGN_VERSION_CONFLICT, stays unsent draft.
    const cancelledDraft = await createReadyDraft(memberA, orgA, 'Queue cancelled race');
    const sched1 = await runtime.execute<SignEnvelopeScheduleSendResult>(
      'sign.envelope.schedule_send',
      {
        envelopeId: cancelledDraft.envelopeId,
        sendAt: new Date(Date.now() + 2 * HOUR_MS).toISOString(),
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    // Another session cancels the scheduled send while the sender's queue view is stale.
    await runtime.execute<SignEnvelopeCancelScheduledSendResult>(
      'sign.envelope.cancel_scheduled_send',
      { envelopeId: cancelledDraft.envelopeId, expectedVersion: sched1.version },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Fails with stale expectedVersion + expectedScheduledSendAt + requireScheduledSend.
    await expect(
      runtime.execute(
        'sign.envelope.send',
        {
          envelopeId: cancelledDraft.envelopeId,
          expectedVersion: sched1.version,
          expectedScheduledSendAt: sched1.scheduledSendAt,
          requireScheduledSend: true,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VERSION_CONFLICT', status: 409 });

    // Even without expectedVersion, requireScheduledSend / expectedScheduledSendAt alone refuses a cleared schedule.
    await expect(
      runtime.execute(
        'sign.envelope.send',
        {
          envelopeId: cancelledDraft.envelopeId,
          requireScheduledSend: true,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VERSION_CONFLICT', status: 409 });

    await expect(
      runtime.execute(
        'sign.envelope.send',
        {
          envelopeId: cancelledDraft.envelopeId,
          expectedScheduledSendAt: sched1.scheduledSendAt,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VERSION_CONFLICT', status: 409 });

    expect((await envelopeState(cancelledDraft.envelopeId)).status).toBe('draft');
    expect(await sentEventCount(cancelledDraft.envelopeId)).toBe(0);

    // Ordinary detail-page Send ({ envelopeId }) on that now-unscheduled draft still dispatches cleanly!
    const ordinarySent = await runtime.execute<SignEnvelopeSendResult>(
      'sign.envelope.send',
      { envelopeId: cancelledDraft.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(ordinarySent.status).toBe('sent');
    expect(await sentEventCount(cancelledDraft.envelopeId)).toBe(1);

    // 2. Concurrent reschedule or draft edit before queue Send now -> 409 SIGN_VERSION_CONFLICT, then succeeds with fresh preconditions.
    const movedDraft = await createReadyDraft(memberA, orgA, 'Queue moved race');
    const initialSlot = new Date(Math.floor((Date.now() + 3 * HOUR_MS) / 60_000) * 60_000);
    const movedSlot = new Date(initialSlot.getTime() + 2 * HOUR_MS);

    const schedInitial = await runtime.execute<SignEnvelopeScheduleSendResult>(
      'sign.envelope.schedule_send',
      {
        envelopeId: movedDraft.envelopeId,
        sendAt: initialSlot.toISOString(),
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    const schedMoved = await runtime.execute<SignEnvelopeScheduleSendResult>(
      'sign.envelope.schedule_send',
      {
        envelopeId: movedDraft.envelopeId,
        sendAt: movedSlot.toISOString(),
        expectedVersion: schedInitial.version,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Stale expectedScheduledSendAt (even without expectedVersion) conflicts under lock and preserves the moved schedule.
    await expect(
      runtime.execute(
        'sign.envelope.send',
        {
          envelopeId: movedDraft.envelopeId,
          expectedScheduledSendAt: schedInitial.scheduledSendAt,
          requireScheduledSend: true,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VERSION_CONFLICT', status: 409 });

    // Stale expectedVersion alone also conflicts under lock.
    await expect(
      runtime.execute(
        'sign.envelope.send',
        {
          envelopeId: movedDraft.envelopeId,
          expectedVersion: schedInitial.version,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VERSION_CONFLICT', status: 409 });

    const preserved = await envelopeState(movedDraft.envelopeId);
    expect(preserved.status).toBe('draft');
    expect(preserved.scheduled_send_at?.toISOString()).toBe(movedSlot.toISOString());
    expect(await sentEventCount(movedDraft.envelopeId)).toBe(0);

    // Equivalent +07:00 offset timestamp and matching version succeed and clear scheduled_send_at atomically.
    const vnMs = movedSlot.getTime() + 7 * HOUR_MS;
    const vnDate = new Date(vnMs);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const movedSlotIctIso = `${String(vnDate.getUTCFullYear())}-${pad2(vnDate.getUTCMonth() + 1)}-${pad2(vnDate.getUTCDate())}T${pad2(vnDate.getUTCHours())}:${pad2(vnDate.getUTCMinutes())}:${pad2(vnDate.getUTCSeconds())}+07:00`;

    const confirmedSend = await runtime.execute<SignEnvelopeSendResult>(
      'sign.envelope.send',
      {
        envelopeId: movedDraft.envelopeId,
        expectedVersion: schedMoved.version,
        expectedScheduledSendAt: movedSlotIctIso,
        requireScheduledSend: true,
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(confirmedSend.status).toBe('sent');
    const afterSend = await envelopeState(movedDraft.envelopeId);
    expect(afterSend.status).toBe('sent');
    expect(afterSend.scheduled_send_at).toBeNull();
    expect(await sentEventCount(movedDraft.envelopeId)).toBe(1);
  });

  it('inherits live FOR SHARE routing_mode when cloning with routingMode omitted and clones bounded child rows (#8680)', async () => {
    const fileId = await ingestPdf(ownerA, orgA, 'live-routing-clone');
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Hop dong khung W24B',
        description: 'Ban goc song song',
        routingMode: 'parallel',
        sourceFileId: fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asWorker, orgId: orgA },
    );

    const rolesRes = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        roles: [
          {
            roleKey: 'ben_b',
            signerRole: 'signer',
            roleLabel: 'Ben B',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            roleKey: 'ben_a',
            signerRole: 'signer',
            roleLabel: 'Ben A',
            routingOrder: 2,
            deliveryMode: 'email',
            requireEmailOtp: false,
            fixedUserId: memberA,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const benBRoleId = rolesRes.roles.find((r) => r.roleKey === 'ben_b')!.id;
    const benARoleId = rolesRes.roles.find((r) => r.roleKey === 'ben_a')!.id;

    // Another writer switches the source template to sequential routing and adds a cross-role sequential condition + approvers.
    await runtime.execute(
      'sign.template.update',
      {
        templateId: created.templateId,
        routingMode: 'sequential',
        status: 'active',
      },
      { actor: asUser(member2A), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        fields: [
          {
            templateRoleId: benBRoleId,
            docIndex: 1,
            fieldKey: 'de_xuat_gia',
            fieldType: 'number',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.25,
            hNorm: 0.05,
            label: 'De xuat gia',
            required: true,
          },
          {
            templateRoleId: benBRoleId,
            docIndex: 1,
            fieldKey: 'chu_ky_b',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
          {
            templateRoleId: benARoleId,
            docIndex: 1,
            fieldKey: 'ghi_chu_duyet',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.2,
            wNorm: 0.3,
            hNorm: 0.05,
            label: 'Ghi chu duyet',
            required: false,
            condition: {
              mode: 'all',
              rules: [{ fieldKey: 'de_xuat_gia', op: 'gt', value: '10000000' }],
            },
          },
          {
            templateRoleId: benARoleId,
            docIndex: 1,
            fieldKey: 'chu_ky_a',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(member2A), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.approvers_set',
      {
        templateId: created.templateId,
        approvalMode: 'sequential',
        approvers: [{ userId: member2A, stepOrder: 1 }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Clone with routingMode omitted (as DuplicateTemplateDialog now submits): inherits live 'sequential'
    // instead of failing cross-role logic validation under stale 'parallel' UI state!
    const cloned = await runtime.execute<{ templateId: string; status: string }>(
      'sign.template.create',
      {
        sourceTemplateId: created.templateId,
        title: 'Hop dong khung W24B (ban sao)',
        description: 'Ke thua routingMode truc tiep',
        copyFieldLogic: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(cloned.status).toBe('active');

    const detail = await runtime.query<SignTemplateDetail>(
      'sign.template.get',
      { templateId: cloned.templateId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.template.routingMode).toBe('sequential');
    expect(detail.roles).toHaveLength(2);
    expect(detail.fields).toHaveLength(4);
    expect(detail.approvers).toHaveLength(1);
    expect(detail.approvers?.[0]?.approverUserId).toBe(member2A);
  });
});
