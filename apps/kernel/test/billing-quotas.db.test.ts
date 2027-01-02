// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB tests for Slice 1E monthly eSign, outbound email, and active storage quota hooks
// (Issue #12738, docs/plan/ludy-cloud-billing-entitlements.md Section 4.4).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  QUOTA_SOFT_REACHED_EVENT,
  QUOTA_WARNING,
  SIGN_QUOTA_SOFT_REACHED_EVENT,
  buildKernelCommands,
  createOrg,
  kernelQueries,
  mapBillingQuotaPgError,
  releaseOrgStorageReservationById,
  upsertIdentity,
  type ResourceQuotaSnapshotReader,
  type ResourceQuotaSnapshotResult,
} from '@ludy/kernel';
import {
  BlobNotFoundError,
  DomainError,
  Runtime,
  conversationKey,
  coworkerAttachmentKey,
  fileKey,
  messengerAttachmentKey,
  newConversationBlobId,
  noteAttachmentKey,
  projectTaskAttachmentKey,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { buildEmailCommands, emailQueries } from '@ludy/mod-email';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { buildSignCommands, signQueries } from '@ludy/mod-sign';
import { handleProjectDrawingRevisionUpload } from '../src/project-attachments.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

suite('billing Section 4.4 monthly eSign / email / storage quotas on PostgreSQL (#12738 Slice 1E)', () => {
  const dbName = `ludy_test_billing_quotas_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const snapshotsByOrg = new Map<string, ResourceQuotaSnapshotResult>();

  const billingSnapshot: ResourceQuotaSnapshotReader = async (orgId) =>
    snapshotsByOrg.get(orgId) ?? { kind: 'self_host' };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = { type: 'system' as const, component: 'billing-quotas-test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    const email = `${name}-${randomUUID().slice(0, 8)}@quotas.test`;
    const id = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email, name: null });
    return { id, email };
  }

  async function orgOf(owner: { id: string }, snapshot: ResourceQuotaSnapshotResult): Promise<string> {
    const { orgId } = await createOrg(runtime, asUser(owner.id), `Org ${randomUUID().slice(0, 6)}`);
    snapshotsByOrg.set(orgId, snapshot);
    return orgId;
  }

  async function dispatchQuotaOutbox(orgId: string): Promise<number> {
    const eventIds = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT e.id
           FROM ludy_kernel.outbox_pending p
           JOIN ludy_kernel.outbox_event e ON e.org_id = p.org_id AND e.id = p.event_id
          WHERE e.org_id = $1 AND e.type = ANY($2::text[])
          ORDER BY e.created_at ASC`,
        [orgId, [QUOTA_SOFT_REACHED_EVENT, SIGN_QUOTA_SOFT_REACHED_EVENT]],
      );
      return rows.map((r) => r.id);
    });
    let totalSent = 0;
    for (const eventId of eventIds) {
      const res = await workerRuntime.execute<{ sent: number }>(
        'kernel.notification.dispatch',
        { eventId },
        { actor: asSystem, orgId },
      );
      totalSent += res.sent;
    }
    return totalSent;
  }

  async function quotaWarningsOf(orgId: string): Promise<Array<{ user_id: string; dedupe_key: string; detail: Record<string, string> }>> {
    return admin(async (c) => {
      const { rows } = await c.query<{ user_id: string; dedupe_key: string; detail: Record<string, string> }>(
        `SELECT user_id, dedupe_key, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $2 ORDER BY created_at ASC`,
        [orgId, QUOTA_WARNING],
      );
      return rows;
    });
  }

  beforeAll(async () => {
    const u = new URL(ADMIN!);
    const rootClient = new pg.Client({ connectionString: ADMIN! });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE "${dbName}"`);
    await rootClient.end();

    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'app_pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'worker_pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(pool);

    const commands = [
      ...buildKernelCommands({ billingSnapshot }),
      ...buildEmailCommands({ billingSnapshot }),
      ...buildSignCommands({ billingSnapshot }),
      ...messengerCommands,
      ...notesCommands,
      ...projectsCommands,
    ];
    const queries = [
      ...kernelQueries({ inboundDomain: null }),
      ...emailQueries,
      ...signQueries,
      ...messengerQueries,
      ...notesQueries,
      ...projectsQueries,
    ];

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await rootClient.end();
    }
  }, 60_000);

  it('enforces storageBytes soft warning (once/month) and hard refusal while allowing duplicates, purged rows, and self_host fail-open', async () => {
    const owner = await person('storage-owner');
    const orgId = await orgOf(owner, {
      kind: 'fresh',
      snapshot: {
        quotas: {
          storageBytes: { soft: 1_000, hard: 2_000 },
        },
      },
    });

    // Seed 900 active bytes + 5_000 purged bytes (original_deleted_at IS NOT NULL must NOT count).
    const activeHash = sha256(`active-${orgId}`);
    const purgedHash = sha256(`purged-${orgId}`);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, original_deleted_at)
         VALUES ($1, $2, $3, 'content:' || $2, 'a.pdf', 'application/pdf', 900, 'upload', $4, NULL),
                ($1, $5, $6, 'content:' || $5, 'old.pdf', 'application/pdf', 5000, 'upload', $4, pg_catalog.now())`,
        [orgId, activeHash, fileKey(orgId, activeHash), owner.id, purgedHash, fileKey(orgId, purgedHash)],
      );
    });

    // Upload 500 bytes -> projected 1400 >= soft (1000) and <= hard (2000): admitted + emits soft warning once.
    const admitted = await runtime.execute<{ counted: boolean }>(
      'kernel.file.upload.admit',
      { sizeBytes: 500, sha256: sha256(`new-1-${orgId}`) },
      { actor: asUser(owner.id), orgId },
    );
    expect(admitted.counted).toBe(true);

    const sent = await dispatchQuotaOutbox(orgId);
    expect(sent).toBe(1);
    const warnings = await quotaWarningsOf(orgId);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.detail.resource).toBe('storage_bytes');

    // A second upload still above soft (900 active + 500 reserved + 100 = 1500 <= 2000) succeeds without duplicate warning.
    await runtime.execute(
      'kernel.file.upload.admit',
      { sizeBytes: 100, sha256: sha256(`new-2-${orgId}`) },
      { actor: asUser(owner.id), orgId },
    );
    await dispatchQuotaOutbox(orgId);
    expect(await quotaWarningsOf(orgId)).toHaveLength(1);

    // Concurrent-admit reservation check: 900 active + 600 reserved = 1500; another 600 bytes before ingest
    // would push projected total to 2100 > hard (2000), so it is refused with 403 QUOTA_EXCEEDED!
    await expect(
      runtime.execute(
        'kernel.file.upload.admit',
        { sizeBytes: 600, sha256: sha256(`too-big-${orgId}`) },
        { actor: asUser(owner.id), orgId },
      ),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'storage_bytes', limit: 2_000, current: 1_500, requested: 600 },
    });

    // Clear reservations and verify RLS-independent ludy_kernel.org_active_storage_bytes(): a plain member who
    // cannot see owner's meeting_audio file still sees the org's full 1900 active bytes and is refused on 200 bytes.
    const member = await person('storage-member');
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.org_storage_reservation WHERE org_id = $1`, [orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, member.id],
      );
      const meetingHash = sha256(`meeting-audio-${orgId}`);
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, 'content:' || $2, 'm.webm', 'audio/webm', 1000, 'meeting_audio', $4)`,
        [orgId, meetingHash, fileKey(orgId, meetingHash), owner.id],
      );
    });
    // Org now has 900 + 1000 = 1900 active bytes; member trying to upload 200 bytes (projected 2100 > 2000) is refused!
    await expect(
      runtime.execute(
        'kernel.file.upload.admit',
        { sizeBytes: 200, sha256: sha256(`member-over-${orgId}`) },
        { actor: asUser(member.id), orgId },
      ),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'storage_bytes', limit: 2_000, current: 1_900, requested: 200 },
    });

    // Content-addressed duplicate of an existing active file still succeeds without hitting hard cap
    // even when active storage is already above hard (900 + 1000 + 1600 = 3500 >= 2000).
    const overHash = sha256(`over-${orgId}`);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, 'content:' || $2, 'over.pdf', 'application/pdf', 1600, 'upload', $4)`,
        [orgId, overHash, fileKey(orgId, overHash), owner.id],
      );
    });
    const dup = await runtime.execute<{ counted: boolean }>(
      'kernel.file.upload.admit',
      { sizeBytes: 900, sha256: activeHash },
      { actor: asUser(owner.id), orgId },
    );
    expect(dup.counted).toBe(false);

    // Presigned grant (kernel.file.upload.begin) refuses when org is already >= hard (900 + 1000 + 1600 = 3500).
    await expect(
      runtime.execute('kernel.file.upload.begin', {}, { actor: asUser(owner.id), orgId }),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'storage_bytes', limit: 2_000, current: 3_500 },
    });

    // Self-host / unavailable snapshots fail open.
    snapshotsByOrg.set(orgId, { kind: 'self_host' });
    const selfHostGrant = await runtime.execute<{ uploadId: string }>(
      'kernel.file.upload.begin',
      {},
      { actor: asUser(owner.id), orgId },
    );
    expect(selfHostGrant.uploadId).toBeTruthy();

    snapshotsByOrg.set(orgId, { kind: 'unavailable', reason: 'timeout' });
    const unavailableGrant = await runtime.execute<{ uploadId: string }>(
      'kernel.file.upload.begin',
      {},
      { actor: asUser(owner.id), orgId },
    );
    expect(unavailableGrant.uploadId).toBeTruthy();
  });

  it('enforces outboundEmailsPerMonth soft warning and hard cap in kernel.mail.queue.begin while exempting system and OTP emails', async () => {
    const owner = await person('mail-owner');
    const orgId = await orgOf(owner, {
      kind: 'fresh',
      snapshot: {
        quotas: {
          outboundEmailsPerMonth: { soft: 1, hard: 2 },
        },
      },
    });

    const queueMail = async (opts: { stream: 'system' | 'transactional' | 'marketing'; templateKey: string; source: string }) => {
      const id = randomUUID();
      const addr = `dest-${id.slice(0, 8)}@example.com`;
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message
             (org_id, id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
           VALUES ($1, $2, $3, $4, $5, $6, ludy_kernel.mail_address_hash($6), 'Subj', '{}'::jsonb, $7, 'queued')`,
          [orgId, id, opts.stream, opts.source, opts.templateKey, addr, `<${id}@ludy.invalid>`],
        );
      });
      return id;
    };

    const begin = (messageId: string) =>
      workerRuntime.execute<{ action: string; reason?: string }>(
        'kernel.mail.queue.begin',
        { messageId, provider: 'log', safety: 'safe' },
        { actor: asSystem, orgId },
      );

    // Mail #1 (transactional) -> crosses soft (1), allowed, emits kernel.quota_warning once.
    const m1 = await queueMail({ stream: 'transactional', templateKey: 'crm.quote', source: 'crm.quote.send' });
    expect((await begin(m1)).action).toBe('send');
    const warnings1 = await quotaWarningsOf(orgId);
    expect(warnings1).toHaveLength(1);
    expect(warnings1[0]?.detail.resource).toBe('outbound_emails');

    // Mail #2 (marketing) -> count before = 1 < hard (2), allowed, no duplicate warning.
    const m2 = await queueMail({ stream: 'marketing', templateKey: 'email.campaign', source: 'email.campaign' });
    expect((await begin(m2)).action).toBe('send');
    expect(await quotaWarningsOf(orgId)).toHaveLength(1);

    // Mail #3 (transactional) -> count before = 2 >= hard (2), refused with QUOTA_EXCEEDED.
    const m3 = await queueMail({ stream: 'transactional', templateKey: 'email.api_v1', source: 'email.api_v1' });
    const res3 = await begin(m3);
    expect(res3).toEqual({ action: 'none', reason: 'QUOTA_EXCEEDED' });

    // Security-critical system mail, OTP mail, and in-flight signing ceremony mail are EXEMPT even when over hard cap!
    const mSys = await queueMail({ stream: 'system', templateKey: 'kernel.member.invite', source: 'kernel.member.invite.create' });
    expect((await begin(mSys)).action).toBe('send');

    const mOtp = await queueMail({ stream: 'transactional', templateKey: 'sign.otp', source: 'sign.public.request_otp' });
    expect((await begin(mOtp)).action).toBe('send');

    const mSignInvite = await queueMail({ stream: 'transactional', templateKey: 'sign.invite', source: 'sign.envelope.send' });
    expect((await begin(mSignInvite)).action).toBe('send');
  });

  it('enforces esignEnvelopesPerMonth soft warning and hard refusal on create/send while failing open on self_host', async () => {
    const owner = await person('sign-owner');
    const orgId = await orgOf(owner, {
      kind: 'fresh',
      snapshot: {
        quotas: {
          esignEnvelopesPerMonth: { soft: 1, hard: 2 },
        },
      },
    });

    // Seed a valid PDF file row in ludy_kernel.file for envelope creation.
    const pdfHash = sha256(`sign-pdf-${orgId}`);
    const fileId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, 'content:' || $2, 'contract.pdf', 'application/pdf', 1024, 'sign_document', $4)
         RETURNING id`,
        [orgId, pdfHash, fileKey(orgId, pdfHash), owner.id],
      );
      return rows[0]!.id;
    });

    // Create draft #1 when 0 sent -> succeeds.
    const env1 = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Contract 1', sourceFileId: fileId },
      { actor: asUser(owner.id), orgId },
    );
    expect(env1.envelopeId).toBeTruthy();

    // Mark 2 envelopes sent in the current month (including an hr_contract hidden from plain members by RLS)
    // to reach hard limit (2).
    const env2 = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Contract 2', sourceFileId: fileId },
      { actor: asUser(owner.id), orgId },
    );
    const signMember = await person('sign-member');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, signMember.id],
      );
      await c.query(
        `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = pg_catalog.now(), source_kind = 'hr_contract' WHERE org_id = $1 AND id IN ($2, $3)`,
        [orgId, env1.envelopeId, env2.envelopeId],
      );
    });

    // Even a plain member who cannot see owner's hr_contract envelopes is refused at hard limit (2/2)!
    await expect(
      runtime.execute(
        'sign.envelope.create',
        { title: 'Member Contract 3', sourceFileId: fileId },
        { actor: asUser(signMember.id), orgId },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DomainError &&
        err.code === 'QUOTA_EXCEEDED' &&
        err.status === 403 &&
        err.details?.resource === 'esign_envelopes' &&
        err.details?.limit === 2 &&
        err.details?.current === 2
      );
    });

    // Creating a new envelope at hard limit (2/2) is refused with 403 QUOTA_EXCEEDED.
    await expect(
      runtime.execute(
        'sign.envelope.create',
        { title: 'Contract 3', sourceFileId: fileId },
        { actor: asUser(owner.id), orgId },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DomainError &&
        err.code === 'QUOTA_EXCEEDED' &&
        err.status === 403 &&
        err.details?.resource === 'esign_envelopes' &&
        err.details?.limit === 2 &&
        err.details?.current === 2
      );
    });

    // Trigger-level atomic eSign quota gate (used by ludy_app orgless edge routes) refuses with P0001 QUOTA_EXCEEDED
    // mapped to 403 QUOTA_EXCEEDED, and public mode redacts limit/current numbers.
    const triggerErr = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT pg_catalog.set_config('ludy_billing.esign_quota_hard', '2', true)`);
        await c.query(`SELECT pg_catalog.set_config('ludy_billing.esign_quota_public', '1', true)`);
        await c.query(
          `INSERT INTO ludy_sign.envelope (org_id, title, status, source_file_id, source_storage_key, source_generation, source_sha256, sent_at)
           VALUES ($1, 'Public Edge', 'sent', $2, $3, 'content:' || $4, $4, pg_catalog.now())`,
          [orgId, fileId, fileKey(orgId, pdfHash), pdfHash],
        );
        await c.query('COMMIT');
        return null;
      } catch (err) {
        await c.query('ROLLBACK');
        return err;
      }
    });
    const mappedPublic = mapBillingQuotaPgError(triggerErr);
    expect(mappedPublic).toBeInstanceOf(DomainError);
    expect(mappedPublic?.code).toBe('QUOTA_EXCEEDED');
    expect(mappedPublic?.status).toBe(403);
    expect(mappedPublic?.details).toEqual({ resource: 'esign_envelopes' });

    // kernel.quota.warn notifies owner once per month for esign_envelopes and dedupes on repeat.
    const period = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
    })
      .formatToParts(new Date())
      .reduce(
        (acc, part) => (part.type === 'year' ? `${part.value}${acc}` : part.type === 'month' ? `${acc}-${part.value}` : acc),
        '',
      );
    const warn1 = await workerRuntime.execute<{ sent: number }>(
      'kernel.quota.warn',
      { resource: 'esign_envelopes', period, limit: 1, current: 2 },
      { actor: asSystem, orgId },
    );
    expect(warn1.sent).toBe(1);
    const warn2 = await workerRuntime.execute<{ sent: number }>(
      'kernel.quota.warn',
      { resource: 'esign_envelopes', period, limit: 1, current: 2 },
      { actor: asSystem, orgId },
    );
    expect(warn2.sent).toBe(0);

    // Self-host fails open and allows creating Contract 3 with a fresh non-confidential source PDF.
    const pdfHash3 = sha256(`sign-pdf-3-${orgId}`);
    const fileId3 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, 'content:' || $2, 'contract-3.pdf', 'application/pdf', 1024, 'sign_document', $4)
         RETURNING id`,
        [orgId, pdfHash3, fileKey(orgId, pdfHash3), owner.id],
      );
      return rows[0]!.id;
    });
    snapshotsByOrg.set(orgId, { kind: 'self_host' });
    const env3 = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Contract 3', sourceFileId: fileId3 },
      { actor: asUser(owner.id), orgId },
    );
    expect(env3.envelopeId).toBeTruthy();
  });

  it('releases storage reservation atomically on Messenger and Inbox outbound attachment commit (#13918)', async () => {
    const MiB = 1024 * 1024;
    const SIX_MIB = 6 * MiB;
    const FIFTEEN_MIB = 15 * MiB;

    const owner = await person('res-rel-owner');
    const messengerOrg = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: FIFTEEN_MIB } } },
    });

    const channel = await runtime.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: `quota-${randomUUID().slice(0, 6)}` },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );

    const reservationCount = async (orgId: string) =>
      admin(async (c) => {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.org_storage_reservation WHERE org_id = $1`,
          [orgId],
        );
        return Number(rows[0]?.n ?? 0);
      });

    // Consecutive 6 MiB Messenger uploads with 15 MiB hard cap succeed immediately (no 60s double-counting).
    const msgAdmit1 = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: SIX_MIB },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(msgAdmit1.counted).toBe(true);
    expect(msgAdmit1.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await reservationCount(messengerOrg)).toBe(1);

    const att1Id = randomUUID();
    await runtime.execute(
      'messenger.attachment.create',
      {
        attachmentId: att1Id,
        channelId: channel.id,
        filename: 'part1.pdf',
        contentType: 'application/pdf',
        sizeBytes: SIX_MIB,
        sha256: sha256(`msg-1-${messengerOrg}`),
        storageKey: messengerAttachmentKey(messengerOrg, att1Id),
        storageReservationId: msgAdmit1.storageReservationId!,
      },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(await reservationCount(messengerOrg)).toBe(0);

    const msgAdmit2 = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: SIX_MIB },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(msgAdmit2.counted).toBe(true);
    expect(msgAdmit2.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);

    const att2Id = randomUUID();
    await runtime.execute(
      'messenger.attachment.create',
      {
        attachmentId: att2Id,
        channelId: channel.id,
        filename: 'part2.pdf',
        contentType: 'application/pdf',
        sizeBytes: SIX_MIB,
        sha256: sha256(`msg-2-${messengerOrg}`),
        storageKey: messengerAttachmentKey(messengerOrg, att2Id),
        storageReservationId: msgAdmit2.storageReservationId!,
      },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(await reservationCount(messengerOrg)).toBe(0);

    // Third 6 MiB upload pushes 12 MiB + 6 MiB = 18 MiB > 15 MiB -> refused with 403 QUOTA_EXCEEDED.
    await expect(
      runtime.execute(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: messengerOrg },
      ),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 403 });

    // Failed Messenger commit (archived channel) leaves the reservation row intact to expire cleanly.
    const archivedChannel = await runtime.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: `arch-${randomUUID().slice(0, 6)}` },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    await runtime.execute(
      'messenger.channel.archive',
      { channelId: archivedChannel.id, archived: true },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    const failAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 1024 },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(failAdmit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
    const failAttId = randomUUID();
    await expect(
      runtime.execute(
        'messenger.attachment.create',
        {
          attachmentId: failAttId,
          channelId: archivedChannel.id,
          filename: 'nope.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          sha256: sha256(`msg-fail-${messengerOrg}`),
          storageKey: messengerAttachmentKey(messengerOrg, failAttId),
          storageReservationId: failAdmit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: messengerOrg },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    expect(await reservationCount(messengerOrg)).toBe(1);

    // Direct call to kernel.file.upload.release_reservation (outside messenger.attachment.create) is forbidden.
    await expect(
      runtime.execute(
        'kernel.file.upload.release_reservation',
        { reservationId: failAdmit.storageReservationId!, sizeBytes: 1024 },
        { actor: asUser(owner.id), orgId: messengerOrg },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await reservationCount(messengerOrg)).toBe(1);

    // sha256 admits never expose storageReservationId (they release by sha256 via releaseOrgStorageReservation).
    const hashedAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 512, sha256: sha256(`hashed-${messengerOrg}`) },
      { actor: asUser(owner.id), orgId: messengerOrg },
    );
    expect(hashedAdmit).toEqual({ counted: true });

    // Consecutive 6 MiB Inbox outbound staging uploads with 15 MiB hard cap succeed immediately.
    const inboxOrg = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: FIFTEEN_MIB } } },
    });
    const connectionId = randomUUID();
    const convId = randomUUID();
    const identityId = randomUUID();
    const partyId = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Customer')`, [inboxOrg, partyId]);
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, scopes)
         VALUES ($1, $2, 'facebook_page', $3, 'FB test', 'active', $4, '{}')`,
        [inboxOrg, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, account_scope, external_user_id, display_name, party_id)
         VALUES ($1, $2, 'facebook_page', $3, $4, 'Customer', $5)`,
        [inboxOrg, identityId, connectionId, `cust-${randomUUID().slice(0, 8)}`, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, last_seq, last_inbound_at, reply_window_until)
         VALUES ($1, $2, $3, 'direct', $4, $5, $6, false, 1, now(), now() + interval '24 hours')`,
        [inboxOrg, convId, connectionId, `th-${randomUUID().slice(0, 8)}`, identityId, partyId],
      );
    });

    for (const i of [1, 2]) {
      const admit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: inboxOrg },
      );
      expect(admit.counted).toBe(true);
      expect(admit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
      const sha = sha256(`inbox-${i}-${inboxOrg}`);
      await runtime.execute(
        'kernel.conversation.outbound_staging_insert',
        {
          conversationId: convId,
          channelConnectionId: connectionId,
          kind: 'direct',
          mediaKind: 'file',
          fileName: `doc-${i}.pdf`,
          storageKey: conversationKey(inboxOrg, newConversationBlobId()),
          generation: `content:${sha}`,
          sha256: sha,
          contentType: 'application/pdf',
          sizeBytes: SIX_MIB,
          width: null,
          height: null,
          storageReservationId: admit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: inboxOrg },
      );
      expect(await reservationCount(inboxOrg)).toBe(0);
    }

    // Third 6 MiB Inbox upload exceeds 15 MiB -> refused with 403 QUOTA_EXCEEDED.
    await expect(
      runtime.execute(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: inboxOrg },
      ),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 403 });

    // Failed Inbox staging commit leaves the reservation row intact.
    const inboxFailAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 1024 },
      { actor: asUser(owner.id), orgId: inboxOrg },
    );
    expect(inboxFailAdmit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
    const failSha = sha256(`inbox-fail-${inboxOrg}`);
    await expect(
      runtime.execute(
        'kernel.conversation.outbound_staging_insert',
        {
          conversationId: randomUUID(),
          channelConnectionId: connectionId,
          kind: 'direct',
          mediaKind: 'file',
          fileName: 'fail.pdf',
          storageKey: conversationKey(inboxOrg, newConversationBlobId()),
          generation: `content:${failSha}`,
          sha256: failSha,
          contentType: 'application/pdf',
          sizeBytes: 1024,
          width: null,
          height: null,
          storageReservationId: inboxFailAdmit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: inboxOrg },
      ),
    ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', status: 404 });
    expect(await reservationCount(inboxOrg)).toBe(1);

    // releaseOrgStorageReservationById rejects mismatched org, mismatched size, and hashed rows (with RLS entered),
    // and succeeds on the exact matching (org_id, id, sha256 IS NULL, size_bytes).
    const hashedRowId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id::text AS id FROM ludy_kernel.org_storage_reservation WHERE org_id = $1 AND sha256 IS NOT NULL LIMIT 1`,
        [messengerOrg],
      );
      return rows[0]!.id;
    });
    const inboxPendingRowId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id::text AS id FROM ludy_kernel.org_storage_reservation WHERE org_id = $1 AND sha256 IS NULL AND size_bytes = 1024 LIMIT 1`,
        [inboxOrg],
      );
      return rows[0]!.id;
    });
    await db.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_user_context(${inboxOrg}::uuid, ${contextToken(owner.id, inboxOrg)}::text)`.execute(trx);
      expect(await releaseOrgStorageReservationById(trx, inboxOrg, failAdmit.storageReservationId!, 1024)).toBe(false);
      expect(await releaseOrgStorageReservationById(trx, inboxOrg, inboxPendingRowId, 2048)).toBe(false);
      expect(await releaseOrgStorageReservationById(trx, inboxOrg, inboxPendingRowId, 1024)).toBe(true);
    });
    await db.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_user_context(${messengerOrg}::uuid, ${contextToken(owner.id, messengerOrg)}::text)`.execute(trx);
      expect(await releaseOrgStorageReservationById(trx, messengerOrg, hashedRowId, 512)).toBe(false);
    });
    expect(await reservationCount(inboxOrg)).toBe(0);
    expect(await reservationCount(messengerOrg)).toBe(2);

    // Self-host admits return exact { counted: true } with no storageReservationId.
    snapshotsByOrg.set(inboxOrg, { kind: 'self_host' });
    const selfHostAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 128 },
      { actor: asUser(owner.id), orgId: inboxOrg },
    );
    expect(selfHostAdmit).toEqual({ counted: true });
  });

  it('releases storage reservation atomically on note, coworker chat, and project task attachment commits (#13918)', async () => {
    const MiB = 1024 * 1024;
    const SIX_MIB = 6 * MiB;
    const FIFTEEN_MIB = 15 * MiB;
    const owner = await person('res-rel-rem-owner');

    const reservationCount = async (orgId: string) =>
      admin(async (c) => {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.org_storage_reservation WHERE org_id = $1`,
          [orgId],
        );
        return Number(rows[0]?.n ?? 0);
      });

    // 1. Notes attachments (notes.attachment.create)
    const notesOrg = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: FIFTEEN_MIB } } },
    });
    const { noteId } = await runtime.execute<{ noteId: string }>(
      'notes.note.create',
      { title: 'Quota note', body: 'Body', visibility: 'org' },
      { actor: asUser(owner.id), orgId: notesOrg },
    );
    for (const i of [1, 2]) {
      const admit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: notesOrg },
      );
      expect(admit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
      const attachmentId = randomUUID();
      await runtime.execute(
        'notes.attachment.create',
        {
          attachmentId,
          noteId,
          filename: `note-${i}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: SIX_MIB,
          sha256: sha256(`note-${i}-${notesOrg}`),
          storageKey: noteAttachmentKey(notesOrg, attachmentId),
          extractStatus: 'skipped',
          storageReservationId: admit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: notesOrg },
      );
      expect(await reservationCount(notesOrg)).toBe(0);
    }
    await expect(
      runtime.execute('kernel.file.upload.admit', { sizeBytes: SIX_MIB }, { actor: asUser(owner.id), orgId: notesOrg }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 403 });

    const noteFailAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 1024 },
      { actor: asUser(owner.id), orgId: notesOrg },
    );
    const noteFailId = randomUUID();
    await expect(
      runtime.execute(
        'notes.attachment.create',
        {
          attachmentId: noteFailId,
          noteId: randomUUID(),
          filename: 'missing.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          sha256: sha256(`note-fail-${notesOrg}`),
          storageKey: noteAttachmentKey(notesOrg, noteFailId),
          extractStatus: 'skipped',
          storageReservationId: noteFailAdmit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: notesOrg },
      ),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
    expect(await reservationCount(notesOrg)).toBe(1);

    // 2. Coworker chat attachments (kernel.coworker.attachment.create)
    const vyOrg = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: FIFTEEN_MIB } } },
    });
    const thread = await runtime.execute<{ id: string }>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-${randomUUID()}`,
        title: 'Quota thread',
      },
      { actor: asUser(owner.id), orgId: vyOrg, idempotencyKey: randomUUID() },
    );
    for (const i of [1, 2]) {
      const admit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: vyOrg },
      );
      expect(admit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
      const sha = sha256(`vy-${i}-${vyOrg}`);
      await runtime.execute(
        'kernel.coworker.attachment.create',
        {
          threadId: thread.id,
          storageKey: coworkerAttachmentKey(vyOrg, sha),
          generation: '1',
          sha256: sha,
          filename: `vy-${i}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: SIX_MIB,
          extractionKind: 'pdf_text',
          extractionStatus: 'ready',
          extractedText: 'ok',
          extractedMeta: {},
          storageReservationId: admit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: vyOrg, idempotencyKey: randomUUID() },
      );
      expect(await reservationCount(vyOrg)).toBe(0);
    }
    await expect(
      runtime.execute('kernel.file.upload.admit', { sizeBytes: SIX_MIB }, { actor: asUser(owner.id), orgId: vyOrg }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 403 });

    const vyFailAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 1024 },
      { actor: asUser(owner.id), orgId: vyOrg },
    );
    const vyFailSha = sha256(`vy-fail-${vyOrg}`);
    await expect(
      runtime.execute(
        'kernel.coworker.attachment.create',
        {
          threadId: randomUUID(),
          storageKey: coworkerAttachmentKey(vyOrg, vyFailSha),
          generation: '1',
          sha256: vyFailSha,
          filename: 'missing.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          extractionKind: 'pdf_text',
          extractionStatus: 'ready',
          extractedText: 'ok',
          extractedMeta: {},
          storageReservationId: vyFailAdmit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: vyOrg, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(await reservationCount(vyOrg)).toBe(1);

    // 3. Project task attachments (projects.task.attachment.create)
    const projOrg = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: FIFTEEN_MIB } } },
    });
    const { projectId } = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Quota Project' },
      { actor: asUser(owner.id), orgId: projOrg },
    );
    const { taskId } = await runtime.execute<{ projectId: string; taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Quota Task', assigneePositionId: null },
      { actor: asUser(owner.id), orgId: projOrg },
    );
    const projectTaskId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id::text AS id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
        [projOrg, projectId, taskId],
      );
      return rows[0]!.id;
    });
    for (const i of [1, 2]) {
      const admit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
        'kernel.file.upload.admit',
        { sizeBytes: SIX_MIB },
        { actor: asUser(owner.id), orgId: projOrg },
      );
      expect(admit.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
      const attachmentId = randomUUID();
      await runtime.execute(
        'projects.task.attachment.create',
        {
          attachmentId,
          projectId,
          projectTaskId,
          filename: `proj-${i}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: SIX_MIB,
          sha256: sha256(`proj-${i}-${projOrg}`),
          storageKey: projectTaskAttachmentKey(projOrg, attachmentId),
          storageReservationId: admit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: projOrg },
      );
      expect(await reservationCount(projOrg)).toBe(0);
    }
    await expect(
      runtime.execute('kernel.file.upload.admit', { sizeBytes: SIX_MIB }, { actor: asUser(owner.id), orgId: projOrg }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 403 });

    const projFailAdmit = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: 1024 },
      { actor: asUser(owner.id), orgId: projOrg },
    );
    const projFailId = randomUUID();
    await expect(
      runtime.execute(
        'projects.task.attachment.create',
        {
          attachmentId: projFailId,
          projectId,
          projectTaskId: randomUUID(),
          filename: 'missing.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          sha256: sha256(`proj-fail-${projOrg}`),
          storageKey: projectTaskAttachmentKey(projOrg, projFailId),
          storageReservationId: projFailAdmit.storageReservationId!,
        },
        { actor: asUser(owner.id), orgId: projOrg },
      ),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });
    expect(await reservationCount(projOrg)).toBe(1);
  });

  it('releases drawing upload storage reservations on post-admit failure and replay race with strict org scoping (#14406)', async () => {
    const owner = await person('draw-res-rel-owner');
    const otherOwner = await person('draw-res-rel-other');
    const samplePdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    const capBytes = samplePdf.byteLength;

    const orgA = await orgOf(owner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: capBytes * 2 } } },
    });
    const orgB = await orgOf(otherOwner, {
      kind: 'fresh',
      snapshot: { quotas: { storageBytes: { soft: null, hard: capBytes * 2 } } },
    });

    const reservationCount = async (orgId: string) =>
      admin(async (c) => {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.org_storage_reservation WHERE org_id = $1`,
          [orgId],
        );
        return Number(rows[0]?.n ?? 0);
      });

    // Guard rails on kernel.file.upload.release_failed_reservation: org scope, size match, hashed row immunity,
    // extension refusal, and idempotent release.
    const admitA = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
      'kernel.file.upload.admit',
      { sizeBytes: capBytes },
      { actor: asUser(owner.id), orgId: orgA },
    );
    expect(admitA.storageReservationId).toMatch(/^[0-9a-f-]{36}$/);
    const resIdA = admitA.storageReservationId!;
    expect(await reservationCount(orgA)).toBe(1);

    // Extension actor is rejected (real active token so the runtime reaches the 403 scope check).
    const extTokenId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, client, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Test device', $5::text[], 'extension', now(), now() + interval '30 days', $3)`,
        [orgA, extTokenId, owner.id, createHash('sha256').update(randomBytes(32)).digest(), ['meetings']],
      ),
    );
    await expect(
      runtime.execute(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: resIdA, sizeBytes: capBytes, releaseCause: 'commit_failed' },
        {
          actor: {
            type: 'user',
            userId: owner.id,
            aal: 'aal1',
            mfaAt: null,
            extension: { tokenId: extTokenId, scopes: ['meetings'], client: 'extension' },
          },
          orgId: orgA,
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org call cannot release orgA's reservation.
    expect(
      await runtime.execute<{ released: boolean }>(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: resIdA, sizeBytes: capBytes, releaseCause: 'commit_failed' },
        { actor: asUser(otherOwner.id), orgId: orgB },
      ),
    ).toEqual({ released: false });
    expect(await reservationCount(orgA)).toBe(1);

    // Mismatched sizeBytes cannot release orgA's reservation.
    expect(
      await runtime.execute<{ released: boolean }>(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: resIdA, sizeBytes: capBytes + 1, releaseCause: 'commit_failed' },
        { actor: asUser(owner.id), orgId: orgA },
      ),
    ).toEqual({ released: false });
    expect(await reservationCount(orgA)).toBe(1);

    // Hashed reservation (sha256 IS NOT NULL) is never deleted by release_failed_reservation.
    await runtime.execute(
      'kernel.file.upload.admit',
      { sizeBytes: capBytes, sha256: sha256(`hashed-draw-${orgB}`) },
      { actor: asUser(otherOwner.id), orgId: orgB },
    );
    const hashedIdB = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id::text AS id FROM ludy_kernel.org_storage_reservation WHERE org_id = $1 AND sha256 IS NOT NULL LIMIT 1`,
        [orgB],
      );
      return rows[0]!.id;
    });
    expect(
      await runtime.execute<{ released: boolean }>(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: hashedIdB, sizeBytes: capBytes, releaseCause: 'commit_failed' },
        { actor: asUser(otherOwner.id), orgId: orgB },
      ),
    ).toEqual({ released: false });
    expect(await reservationCount(orgB)).toBe(1);

    // Matching call releases orgA's reservation; repeat call is an idempotent no-op.
    expect(
      await runtime.execute<{ released: boolean }>(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: resIdA, sizeBytes: capBytes, releaseCause: 'commit_failed' },
        { actor: asUser(owner.id), orgId: orgA },
      ),
    ).toEqual({ released: true });
    expect(await reservationCount(orgA)).toBe(0);
    expect(
      await runtime.execute<{ released: boolean }>(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: resIdA, sizeBytes: capBytes, releaseCause: 'commit_failed' },
        { actor: asUser(owner.id), orgId: orgA },
      ),
    ).toEqual({ released: false });

    // End-to-end handleProjectDrawingRevisionUpload: store.put failure releases reservation immediately.
    const { projectId } = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Drawing Quota Project' },
      { actor: asUser(owner.id), orgId: orgA },
    );
    const { drawing } = await runtime.execute<{ drawing: { id: string } }>(
      'projects.drawing.create',
      { projectId, drawingNumber: 'DWG-14406', title: 'Reservation Release Sheet', discipline: 'structural' },
      { actor: asUser(owner.id), orgId: orgA },
    );
    const authUser = {
      userId: owner.id,
      email: owner.email,
      name: null,
      aal: 'aal1' as const,
      sessionId: randomUUID(),
      mfaAt: null,
    };
    const makeDrawingReq = (revisionCode: string) => {
      const form = new FormData();
      form.append('file', new File([new Uint8Array(samplePdf)], 'sheet.pdf', { type: 'application/pdf' }));
      form.append('revisionCode', revisionCode);
      return new Request('https://ludy.test/api/projects/drawings/revisions', { method: 'POST', body: form });
    };
    const failingStore: BlobStore = {
      async put() {
        throw new Error('storage unavailable');
      },
      async get(key) {
        throw new BlobNotFoundError(key);
      },
      async delete() {},
    };
    await expect(
      handleProjectDrawingRevisionUpload({
        runtime,
        store: failingStore,
        user: authUser,
        orgId: orgA,
        projectId,
        drawingId: drawing.id,
        req: makeDrawingReq('R1'),
      }),
    ).rejects.toThrow('storage unavailable');
    expect(await reservationCount(orgA)).toBe(0);

    // End-to-end handleProjectDrawingRevisionUpload: commit failure (duplicate revisionCode) rolls back blob and releases reservation immediately.
    const blobs = new Map<string, Uint8Array>();
    const memoryStore: BlobStore = {
      async put(key, bytes) {
        blobs.set(key, new Uint8Array(bytes));
        return `content:${sha256(Buffer.from(bytes).toString('hex'))}`;
      },
      async get(key) {
        const found = blobs.get(key);
        if (!found) throw new BlobNotFoundError(key);
        return found;
      },
      async delete(key) {
        blobs.delete(key);
      },
    };
    const first = await handleProjectDrawingRevisionUpload({
      runtime,
      store: memoryStore,
      user: authUser,
      orgId: orgA,
      projectId,
      drawingId: drawing.id,
      req: makeDrawingReq('R1'),
    });
    expect(first.replayed).toBe(false);
    expect(blobs.size).toBe(1);
    expect(await reservationCount(orgA)).toBe(0);

    await expect(
      handleProjectDrawingRevisionUpload({
        runtime,
        store: memoryStore,
        user: authUser,
        orgId: orgA,
        projectId,
        drawingId: drawing.id,
        req: makeDrawingReq('R1'),
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN', status: 409 });
    expect(blobs.size).toBe(1);
    expect(await reservationCount(orgA)).toBe(0);
  });
});
