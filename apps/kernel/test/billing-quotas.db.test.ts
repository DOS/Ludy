// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB tests for Slice 1E monthly eSign, outbound email, and active storage quota hooks
// (Issue #12738, docs/plan/ludy-cloud-billing-entitlements.md Section 4.4).
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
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
  upsertIdentity,
  type ResourceQuotaSnapshotReader,
  type ResourceQuotaSnapshotResult,
} from '@ludy/kernel';
import { DomainError, Runtime, fileKey } from '@ludy/kernel-runtime';
import { buildEmailCommands, emailQueries } from '@ludy/mod-email';
import { buildSignCommands, signQueries } from '@ludy/mod-sign';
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

    const kernelBillingSnapshot = async (orgId: string) => {
      const res = await billingSnapshot(orgId);
      if (res.kind === 'fresh') {
        return {
          kind: 'fresh' as const,
          snapshot: {
            ...res.snapshot,
            quotas: { seats: { hard: null }, ...res.snapshot.quotas },
          },
        };
      }
      if (res.kind === 'stale') {
        return {
          kind: 'stale' as const,
          snapshot: {
            ...res.snapshot,
            quotas: { seats: { hard: null }, ...res.snapshot.quotas },
          },
        };
      }
      return res;
    };

    const commands = [
      ...buildKernelCommands({ billingSnapshot: kernelBillingSnapshot }),
      ...buildEmailCommands({ billingSnapshot }),
      ...buildSignCommands({ billingSnapshot }),
    ];
    const queries = [
      ...kernelQueries({ inboundDomain: null }),
      ...emailQueries,
      ...signQueries,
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

    // Content-addressed duplicate of an existing active file still succeeds without hitting hard cap.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.file SET size_bytes = 2500 WHERE org_id = $1 AND sha256 = $2`,
        [orgId, activeHash],
      );
    });
    const dup = await runtime.execute<{ counted: boolean }>(
      'kernel.file.upload.admit',
      { sizeBytes: 2_500, sha256: activeHash },
      { actor: asUser(owner.id), orgId },
    );
    expect(dup.counted).toBe(false);

    // Presigned grant (kernel.file.upload.begin) refuses when org is already >= hard (2500 + 1000 = 3500).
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
});
