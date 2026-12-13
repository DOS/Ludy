// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for eSign Slice 81 (#8503), scheduled send ("send later"):
//   - schedule columns, the shape CHECK and the worker-only due lookup
//   - sign.envelope.schedule_send / cancel_scheduled_send: writers only, time window, drafts only, RLS
//   - sign.envelope.scheduled_send_run sends once through the send path and clears the schedule in
//     the same transaction, also with two runs at the same time
//   - a content change or a removed sender refuses the send; scheduled_send_fail clears the schedule
//     and notifies the member who scheduled it with no free text; when that member lost access it
//     notifies the creator, else the owners and admins who can see the envelope
//   - a minutes envelope the member cannot see is not found before it is unsupported
//   - a manual send clears a pending schedule
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  SignEnvelopeApprovalStateResult,
  SignEnvelopeCancelScheduledSendResult,
  SignEnvelopeScheduleSendResult,
  SignEnvelopeScheduledSendFailResult,
  SignEnvelopeScheduledSendRunResult,
  zSignEnvelopeDetail,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import {
  computeEnvelopeScheduledSendHash,
  legacyV1ScheduleRemindersUntouched,
  signCommands,
  signManifest,
  signQueries,
  withScheduledSendClock,
} from '../src/index.ts';
import { computeEnvelopeApprovalContentHash } from '../src/shared.ts';

type Pool = ReturnType<typeof createPool>;
type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

suite('eSign Slice 81 scheduled send (#8503)', () => {
  const dbName = `ludy_test_sign_81_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let member2A = '';
  let member3A = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asWorker = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-81-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
    const fileId = await ingestPdf(actorUserId, orgId, title.replace(/\s+/g, '-'));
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
        email: `signer-${title.replace(/\s+/g, '-').toLowerCase()}@example.com`,
        deliveryMode: 'email',
      },
      { actor: asUser(actorUserId), orgId },
    );
    await runtime.execute(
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
    return env.envelopeId;
  }

  async function schedule(actorUserId: string, orgId: string, envelopeId: string, sendAt: Date) {
    return runtime.execute<SignEnvelopeScheduleSendResult>(
      'sign.envelope.schedule_send',
      { envelopeId, sendAt: sendAt.toISOString() },
      { actor: asUser(actorUserId), orgId },
    );
  }

  async function envelopeRow(envelopeId: string) {
    const { rows } = await adminPool!.query<{
      status: string;
      scheduled_send_at: Date | null;
      scheduled_by: string | null;
      scheduled_content_hash: string | null;
    }>(
      `SELECT status, scheduled_send_at, scheduled_by, scheduled_content_hash
       FROM ludy_sign.envelope WHERE id = $1::uuid`,
      [envelopeId],
    );
    return rows[0]!;
  }

  async function eventCount(envelopeId: string, eventType: string) {
    const { rows } = await adminPool!.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_sign.signing_event WHERE envelope_id = $1::uuid AND event_type = $2`,
      [envelopeId, eventType],
    );
    return Number(rows[0]!.n);
  }

  async function failNotes(envelopeId: string) {
    const { rows } = await adminPool!.query<{ user_id: string; kind: string; detail: Record<string, unknown> }>(
      `SELECT user_id, kind, detail FROM ludy_kernel.notification
       WHERE org_id = $1::uuid AND subject_id = $2::uuid ORDER BY user_id`,
      [orgA, envelopeId],
    );
    return rows;
  }

  async function failAt(envelopeId: string, scheduledSendAt: string, errorCode: string) {
    return workerRuntime.execute<SignEnvelopeScheduledSendFailResult>(
      'sign.envelope.scheduled_send_fail',
      { envelopeId, scheduledSendAt, errorCode },
      { actor: asWorker, orgId: orgA },
    );
  }

  async function runAt(orgId: string, envelopeId: string, now: Date) {
    return withScheduledSendClock(
      () => now,
      () =>
        workerRuntime.execute<SignEnvelopeScheduledSendRunResult>(
          'sign.envelope.scheduled_send_run',
          { envelopeId },
          { actor: asWorker, orgId },
        ),
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's81-app-pw', ludy_worker: 's81-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's81-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's81-worker-pw'), max: 4 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's81', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's81', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    member2A = await upsertIdentity(appDb, { issuer: 's81', subject: 'member2A', email: 'member2a@example.com', name: 'Member 2A' });
    member3A = await upsertIdentity(appDb, { issuer: 's81', subject: 'member3A', email: 'member3a@example.com', name: 'Member 3A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's81', subject: 'viewerA', email: 'viewera@example.com', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's81', subject: 'ownerB', email: 'ownerb@example.com', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Schedule A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Schedule B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'viewer'),
              ($1::uuid, $5::uuid, 'member')`,
      [orgA, memberA, member2A, viewerA, member3A],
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

  it('adds nullable schedule columns, the shape CHECK and the partial due index', async () => {
    const { rows: cols } = await adminPool!.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'ludy_sign' AND table_name = 'envelope'
         AND column_name IN ('scheduled_send_at', 'scheduled_by', 'scheduled_content_hash')
       ORDER BY column_name`,
    );
    expect(cols).toEqual([
      { column_name: 'scheduled_by', is_nullable: 'YES' },
      { column_name: 'scheduled_content_hash', is_nullable: 'YES' },
      { column_name: 'scheduled_send_at', is_nullable: 'YES' },
    ]);
    const { rows: idx } = await adminPool!.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_catalog.pg_indexes
       WHERE schemaname = 'ludy_sign' AND indexname = 'envelope_scheduled_send_due_idx'`,
    );
    expect(idx).toHaveLength(1);
    expect(idx[0]!.indexdef).toContain('WHERE');

    const envelopeId = await createReadyDraft(ownerA, orgA, 'Shape check');
    // A time with no scheduler or fingerprint breaks the shape CHECK even for the table owner with
    // triggers off.
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await expect(
        client.query(`UPDATE ludy_sign.envelope SET scheduled_send_at = now() WHERE id = $1::uuid`, [envelopeId]),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('keeps the due lookup worker only', async () => {
    await expect(appPool!.query(`SELECT * FROM ludy_sign.scheduled_send_due(10, NULL)`)).rejects.toMatchObject({
      code: '42501',
    });
    const { rows } = await workerPool!.query(`SELECT * FROM ludy_sign.scheduled_send_due(10, NULL)`);
    expect(Array.isArray(rows)).toBe(true);
  });

  it('lets writers schedule, change and cancel within the time window, and refuses viewers and other orgs', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Window check');
    const now = Date.now();

    await expect(schedule(viewerA, orgA, envelopeId, new Date(now + HOUR_MS))).rejects.toMatchObject({ status: 403 });
    await expect(schedule(ownerB, orgB, envelopeId, new Date(now + HOUR_MS))).rejects.toMatchObject({
      code: 'SIGN_ENVELOPE_NOT_FOUND',
    });
    await expect(schedule(memberA, orgA, envelopeId, new Date(now - MINUTE_MS))).rejects.toMatchObject({
      code: 'SIGN_SCHEDULE_TOO_SOON',
      status: 422,
    });
    await expect(schedule(memberA, orgA, envelopeId, new Date(now + 61 * DAY_MS))).rejects.toMatchObject({
      code: 'SIGN_SCHEDULE_TOO_FAR',
      status: 422,
    });

    const first = await schedule(memberA, orgA, envelopeId, new Date(now + HOUR_MS));
    expect(first.rescheduled).toBe(false);
    let row = await envelopeRow(envelopeId);
    expect(row.status).toBe('draft');
    expect(row.scheduled_by).toBe(memberA);
    expect(row.scheduled_content_hash).toMatch(/^[0-9a-f]{16,128}$/);

    const detail = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(detail.envelope.scheduledSendAt).toBe(first.scheduledSendAt);

    const changed = await schedule(memberA, orgA, envelopeId, new Date(now + 2 * HOUR_MS));
    expect(changed.rescheduled).toBe(true);
    expect(changed.version).toBe(first.version + 1);
    expect(await eventCount(envelopeId, 'send_scheduled')).toBe(2);

    // Another org's member cannot see or cancel it.
    await expect(
      runtime.execute('sign.envelope.cancel_scheduled_send', { envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND' });
    const { rows: crossOrg } = await adminPool!.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_sign.envelope WHERE id = $1::uuid AND org_id = $2::uuid`,
      [envelopeId, orgB],
    );
    expect(crossOrg[0]!.n).toBe('0');

    const cancelled = await runtime.execute<SignEnvelopeCancelScheduledSendResult>(
      'sign.envelope.cancel_scheduled_send',
      { envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(cancelled.cancelled).toBe(true);
    row = await envelopeRow(envelopeId);
    expect(row.scheduled_send_at).toBeNull();
    expect(row.scheduled_by).toBeNull();
    expect(row.scheduled_content_hash).toBeNull();
    expect(await eventCount(envelopeId, 'send_schedule_cancelled')).toBe(1);

    const again = await runtime.execute<SignEnvelopeCancelScheduledSendResult>(
      'sign.envelope.cancel_scheduled_send',
      { envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(again.cancelled).toBe(false);
  });

  it('sends a due draft once through the send path and clears the schedule with the send', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Due once');
    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    // Not due yet: nothing happens.
    expect(await runAt(orgA, envelopeId, new Date(Date.now()))).toEqual({ envelopeId, status: 'skipped' });

    const { rows: due } = await workerPool!.query<{ org_id: string; envelope_id: string }>(
      `SELECT org_id, envelope_id FROM ludy_sign.scheduled_send_due(50, $1::timestamptz)`,
      [dueAt.toISOString()],
    );
    expect(due).toContainEqual({ org_id: orgA, envelope_id: envelopeId });

    expect(await runAt(orgA, envelopeId, dueAt)).toEqual({ envelopeId, status: 'sent' });
    const row = await envelopeRow(envelopeId);
    expect(row.status).not.toBe('draft');
    expect(row.scheduled_send_at).toBeNull();
    expect(row.scheduled_by).toBeNull();
    expect(row.scheduled_content_hash).toBeNull();
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(1);

    // A second run after the send does nothing.
    expect(await runAt(orgA, envelopeId, dueAt)).toEqual({ envelopeId, status: 'skipped' });
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(1);
  });

  it('never sends twice when two sweeps run the same envelope at once', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Concurrent');
    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    const results = await Promise.all([runAt(orgA, envelopeId, dueAt), runAt(orgA, envelopeId, dueAt)]);
    expect(results.map((r) => r.status).sort()).toEqual(['sent', 'skipped']);
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(1);
    expect((await envelopeRow(envelopeId)).scheduled_send_at).toBeNull();
  });

  it('refuses the send after a content change, then clears the schedule and notifies the sender without free text', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Content change');
    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    await runtime.execute(
      'sign.envelope.update',
      { envelopeId, title: 'Content change edited' },
      { actor: asUser(memberA), orgId: orgA },
    );

    await expect(runAt(orgA, envelopeId, dueAt)).rejects.toMatchObject({ code: 'SIGN_SCHEDULE_CONTENT_CHANGED' });
    // The refused run rolled back: still a scheduled draft, nothing sent.
    expect((await envelopeRow(envelopeId)).status).toBe('draft');
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);

    // A stale fail (a different time) leaves the schedule alone.
    const stale = await workerRuntime.execute<SignEnvelopeScheduledSendFailResult>(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId,
        scheduledSendAt: new Date(new Date(scheduled.scheduledSendAt).getTime() - HOUR_MS).toISOString(),
        errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      },
      { actor: asWorker, orgId: orgA },
    );
    expect(stale.status).toBe('skipped');
    expect((await envelopeRow(envelopeId)).scheduled_send_at).not.toBeNull();

    const failed = await workerRuntime.execute<SignEnvelopeScheduledSendFailResult>(
      'sign.envelope.scheduled_send_fail',
      { envelopeId, scheduledSendAt: scheduled.scheduledSendAt, errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED' },
      { actor: asWorker, orgId: orgA },
    );
    expect(failed.status).toBe('failed');
    const row = await envelopeRow(envelopeId);
    expect(row.status).toBe('draft');
    expect(row.scheduled_send_at).toBeNull();
    expect(await eventCount(envelopeId, 'scheduled_send_failed')).toBe(1);

    const { rows: notes } = await adminPool!.query<{ user_id: string; kind: string; detail: Record<string, unknown> }>(
      `SELECT user_id, kind, detail FROM ludy_kernel.notification
       WHERE org_id = $1::uuid AND subject_id = $2::uuid`,
      [orgA, envelopeId],
    );
    expect(notes).toEqual([
      {
        user_id: memberA,
        kind: 'sign.scheduled_send_failed',
        detail: { code: 'SIGN_SCHEDULE_CONTENT_CHANGED', scheduledFor: new Date(scheduled.scheduledSendAt).toISOString() },
      },
    ]);
  });

  it('refuses the send when the member who scheduled it left the org', async () => {
    const envelopeId = await createReadyDraft(member2A, orgA, 'Sender left');
    const scheduled = await schedule(member2A, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    await adminPool!.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1::uuid AND user_id = $2::uuid`, [
      orgA,
      member2A,
    ]);
    await expect(runAt(orgA, envelopeId, dueAt)).rejects.toMatchObject({ code: 'SIGN_SCHEDULE_SENDER_INVALID' });
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);

    // The scheduler is also the creator and is gone, so the org owner who can see it is told.
    const failed = await failAt(envelopeId, scheduled.scheduledSendAt, 'SIGN_SCHEDULE_SENDER_INVALID');
    expect(failed.status).toBe('failed');
    expect((await envelopeRow(envelopeId)).scheduled_send_at).toBeNull();
    expect(await failNotes(envelopeId)).toEqual([
      {
        user_id: ownerA,
        kind: 'sign.scheduled_send_failed',
        detail: { code: 'SIGN_SCHEDULE_SENDER_INVALID', scheduledFor: new Date(scheduled.scheduledSendAt).toISOString() },
      },
    ]);
  });

  it('tells the creator, not the scheduler, when the scheduler lost writer access', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Scheduler demoted');
    const scheduled = await schedule(member3A, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
      [orgA, member3A],
    );
    try {
      await expect(runAt(orgA, envelopeId, dueAt)).rejects.toMatchObject({ code: 'SIGN_SCHEDULE_SENDER_INVALID' });
      const failed = await failAt(envelopeId, scheduled.scheduledSendAt, 'SIGN_SCHEDULE_SENDER_INVALID');
      expect(failed.status).toBe('failed');
      expect(await failNotes(envelopeId)).toEqual([
        {
          user_id: memberA,
          kind: 'sign.scheduled_send_failed',
          detail: { code: 'SIGN_SCHEDULE_SENDER_INVALID', scheduledFor: new Date(scheduled.scheduledSendAt).toISOString() },
        },
      ]);
    } finally {
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [orgA, member3A],
      );
    }
  });

  it('answers not found, not unsupported, for a minutes envelope the member cannot see', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Minutes oracle');
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `UPDATE ludy_sign.envelope SET source_kind = 'meeting_minutes', source_id = $2::uuid, source_revision = 'legacy'
         WHERE id = $1::uuid`,
        [envelopeId, randomUUID()],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    const sendAt = new Date(Date.now() + HOUR_MS);
    await expect(schedule(member3A, orgA, envelopeId, sendAt)).rejects.toMatchObject({
      code: 'SIGN_ENVELOPE_NOT_FOUND',
      status: 404,
    });
    // A draft minutes envelope is visible only to readers of meeting minutes that are shared now; this
    // one points at no meeting, so even its creator gets 404 before any 409 unsupported answer.
    await expect(schedule(memberA, orgA, envelopeId, sendAt)).rejects.toMatchObject({
      code: 'SIGN_ENVELOPE_NOT_FOUND',
      status: 404,
    });
  });

  it('refuses a schedule that is far past the grace window', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Missed');
    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const lateAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + 25 * HOUR_MS);
    await expect(runAt(orgA, envelopeId, lateAt)).rejects.toMatchObject({ code: 'SIGN_SCHEDULE_MISSED' });
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);
  });

  it('clears a pending schedule when the member sends now', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Send now');
    await schedule(memberA, orgA, envelopeId, new Date(Date.now() + HOUR_MS));
    await runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(memberA), orgId: orgA });
    const row = await envelopeRow(envelopeId);
    expect(row.status).not.toBe('draft');
    expect(row.scheduled_send_at).toBeNull();
    expect(row.scheduled_by).toBeNull();
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(1);

    // A sent envelope cannot be scheduled again.
    await expect(schedule(memberA, orgA, envelopeId, new Date(Date.now() + HOUR_MS))).rejects.toMatchObject({
      code: 'SIGN_ENVELOPE_NOT_DRAFT',
    });
  });

  it('folds reminder cadence and custom note into scheduled_content_hash without invalidating pre-send approval (#8588)', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Cadence schedule hash');
    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId,
        approvalMode: 'sequential',
        approvers: [{ userId: ownerA, stepOrder: 1 }],
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    await runtime.execute('sign.envelope.approval.request', { envelopeId }, { actor: asUser(memberA), orgId: orgA });
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'approve', note: 'Approved before scheduling' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    const initialStoredHash = (await envelopeRow(envelopeId)).scheduled_content_hash;
    expect(initialStoredHash).toMatch(/^[0-9a-f]{64}$/);

    // Changing reminder cadence and custom note does not invalidate Slice 9 pre-send approval,
    // but must invalidate the scheduled send until the member re-confirms the schedule.
    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 2,
        reminderRepeatDays: 3,
        reminderMaxCount: 4,
        reminderCustomNote: 'Please review and sign before Friday.',
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    const approvalAfterCadence = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(approvalAfterCadence.approvalStatus).toBe('approved');
    expect(approvalAfterCadence.contentChangedSinceApproval).toBe(false);

    await expect(runAt(orgA, envelopeId, dueAt)).rejects.toMatchObject({
      code: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      status: 409,
    });
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);

    // Re-scheduling succeeds without re-running internal approval and updates scheduled_content_hash.
    const rescheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 15 * MINUTE_MS));
    const afterRow = await envelopeRow(envelopeId);
    expect(afterRow.scheduled_content_hash).not.toBe(initialStoredHash);
    const dbTrxCheck = createDb(adminPool!);
    const directHash = await dbTrxCheck.transaction().execute((trx) =>
      computeEnvelopeScheduledSendHash(trx, orgA, envelopeId),
    );
    expect(afterRow.scheduled_content_hash).toBe(directHash);

    const nextDue = new Date(new Date(rescheduled.scheduledSendAt).getTime() + MINUTE_MS);
    expect(await runAt(orgA, envelopeId, nextDue)).toEqual({ envelopeId, status: 'sent' });
    expect(await eventCount(envelopeId, 'envelope_sent')).toBe(1);
  });

  it('accepts legacy v0.3.56 v1 scheduled_content_hash rows when untouched after send_scheduled, and rejects if reminders change later (#8588)', async () => {
    const adminDb = createDb(adminPool!);
    const setLegacyV1Hash = async (envelopeId: string) => {
      const legacyHash = await adminDb.transaction().execute((trx) =>
        computeEnvelopeApprovalContentHash(trx, orgA, envelopeId),
      );
      const client = await adminPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `UPDATE ludy_sign.envelope SET scheduled_content_hash = $2 WHERE id = $1::uuid`,
          [envelopeId, legacyHash],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    };

    // (1) Legacy v1 scheduled envelope (including pre-existing custom reminder settings set before scheduling) sends cleanly.
    const untouchedEnv = await createReadyDraft(memberA, orgA, 'Legacy v1 untouched');
    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId: untouchedEnv,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 2,
        reminderRepeatDays: 3,
        reminderMaxCount: 3,
        reminderCustomNote: 'Existing custom note before v0.3.56 schedule',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    const scheduled1 = await schedule(memberA, orgA, untouchedEnv, new Date(Date.now() + 10 * MINUTE_MS));
    await setLegacyV1Hash(untouchedEnv);

    expect(
      await adminDb.transaction().execute((trx) => legacyV1ScheduleRemindersUntouched(trx, orgA, untouchedEnv)),
    ).toBe(true);
    const due1 = new Date(new Date(scheduled1.scheduledSendAt).getTime() + MINUTE_MS);
    expect(await runAt(orgA, untouchedEnv, due1)).toEqual({ envelopeId: untouchedEnv, status: 'sent' });
    expect(await eventCount(untouchedEnv, 'envelope_sent')).toBe(1);

    // (2) Legacy v1 scheduled envelope whose reminder schedule is edited after send_scheduled is rejected.
    const editedEnv = await createReadyDraft(memberA, orgA, 'Legacy v1 edited reminders');
    const scheduled2 = await schedule(memberA, orgA, editedEnv, new Date(Date.now() + 10 * MINUTE_MS));
    await setLegacyV1Hash(editedEnv);

    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId: editedEnv,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 1,
        reminderRepeatDays: 2,
        reminderMaxCount: 5,
        reminderCustomNote: 'Changed after legacy schedule',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(
      await adminDb.transaction().execute((trx) => legacyV1ScheduleRemindersUntouched(trx, orgA, editedEnv)),
    ).toBe(false);
    const due2 = new Date(new Date(scheduled2.scheduledSendAt).getTime() + MINUTE_MS);
    await expect(runAt(orgA, editedEnv, due2)).rejects.toMatchObject({
      code: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      status: 409,
    });
    expect(await eventCount(editedEnv, 'envelope_sent')).toBe(0);
  });

  it('refuses a scheduled HR contract send when an admin scheduler is demoted to member and notifies only HR-privileged owners (#8588)', async () => {
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
      [orgA, member3A],
    );
    try {
      const fileId = await ingestPdf(ownerA, orgA, 'hr-contract-demote');
      const created = await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Confidential HR Contract',
          routingMode: 'parallel',
          sourceKind: 'hr_contract',
          sourceId: randomUUID(),
          sourceFileId: fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      const envelopeId = created.envelopeId;
      await workerRuntime.execute(
        'sign.envelope.inspect_complete',
        {
          envelopeId,
          outcome: 'passed',
          pageCount: 1,
          pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
          pages: [{ page: 1, text: 'HR contract body' }],
        },
        { actor: asWorker, orgId: orgA },
      );
      const signer = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: 'Employee',
          name: 'Employee One',
          email: 'employee-hr-81@example.com',
          deliveryMode: 'email',
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await runtime.execute(
        'sign.field.set',
        {
          envelopeId,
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
        { actor: asUser(ownerA), orgId: orgA },
      );

      // As an admin, member3A can access and schedule ownerA's hr_contract draft.
      const scheduled = await schedule(member3A, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
      const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

      // Demoted to regular member: still a general writer, but loses visibility on ownerA's hr_contract.
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [orgA, member3A],
      );

      await expect(runAt(orgA, envelopeId, dueAt)).rejects.toMatchObject({
        code: 'SIGN_SCHEDULE_SENDER_INVALID',
        status: 409,
      });
      expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);

      const failed = await failAt(envelopeId, scheduled.scheduledSendAt, 'SIGN_SCHEDULE_SENDER_INVALID');
      expect(failed.status).toBe('failed');
      // Only ownerA (creator & HR-privileged) is notified; demoted member3A receives nothing.
      expect(await failNotes(envelopeId)).toEqual([
        {
          user_id: ownerA,
          kind: 'sign.scheduled_send_failed',
          detail: {
            code: 'SIGN_SCHEDULE_SENDER_INVALID',
            scheduledFor: new Date(scheduled.scheduledSendAt).toISOString(),
          },
        },
      ]);
    } finally {
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [orgA, member3A],
      );
    }
  });

  it('refuses scheduled send when org approval threshold or pre-send approval becomes unsatisfied before due time (#8588)', async () => {
    // (1) Org monetary approval threshold turned on after scheduling refuses at send time.
    const thresholdEnv = await createReadyDraft(memberA, orgA, 'Threshold after schedule');
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: thresholdEnv, preset: '50_50', totalAmount: '60000000' },
      { actor: asUser(memberA), orgId: orgA },
    );
    const scheduledThreshold = await schedule(memberA, orgA, thresholdEnv, new Date(Date.now() + 10 * MINUTE_MS));
    const dueThreshold = new Date(new Date(scheduledThreshold.scheduledSendAt).getTime() + MINUTE_MS);

    try {
      await runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          approvalThresholdEnabled: true,
          approvalThresholdVnd: '50000000',
        },
        { actor: asUser(ownerA), orgId: orgA },
      );

      await expect(runAt(orgA, thresholdEnv, dueThreshold)).rejects.toMatchObject({
        code: 'SIGN_APPROVAL_THRESHOLD_REQUIRED',
        status: 409,
      });
      expect(await eventCount(thresholdEnv, 'envelope_sent')).toBe(0);

      const failedThreshold = await failAt(
        thresholdEnv,
        scheduledThreshold.scheduledSendAt,
        'SIGN_APPROVAL_THRESHOLD_REQUIRED',
      );
      expect(failedThreshold.status).toBe('failed');
      expect(await failNotes(thresholdEnv)).toEqual([
        {
          user_id: memberA,
          kind: 'sign.scheduled_send_failed',
          detail: {
            code: 'SIGN_APPROVAL_THRESHOLD_REQUIRED',
            scheduledFor: new Date(scheduledThreshold.scheduledSendAt).toISOString(),
          },
        },
      ]);
    } finally {
      await runtime.execute('sign.reminder_settings.reset', {}, { actor: asUser(ownerA), orgId: orgA });
    }

    // (2) Reopened or stale pre-send approval at scheduled send time refuses without sending.
    const approvalEnv = await createReadyDraft(memberA, orgA, 'Stale approval at due');
    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId: approvalEnv,
        approvalMode: 'sequential',
        approvers: [{ userId: ownerA, stepOrder: 1 }],
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    await runtime.execute('sign.envelope.approval.request', { envelopeId: approvalEnv }, { actor: asUser(memberA), orgId: orgA });
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId: approvalEnv, decision: 'approve', note: 'Approved' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const firstScheduled = await schedule(memberA, orgA, approvalEnv, new Date(Date.now() + 10 * MINUTE_MS));
    const firstDue = new Date(new Date(firstScheduled.scheduledSendAt).getTime() + MINUTE_MS);

    // Reopening approval without editing draft content leaves scheduled_content_hash intact,
    // and sendDraftEnvelope refuses because configured approvers are no longer approved.
    await runtime.execute('sign.envelope.approval.reopen', { envelopeId: approvalEnv }, { actor: asUser(ownerA), orgId: orgA });
    await expect(runAt(orgA, approvalEnv, firstDue)).rejects.toMatchObject({
      code: 'SIGN_APPROVAL_NOT_APPROVED',
      status: 409,
    });
    expect(await eventCount(approvalEnv, 'envelope_sent')).toBe(0);

    // Re-approve and re-schedule, then mark approval_content_hash stale at send time -> SIGN_APPROVAL_STALE.
    await runtime.execute('sign.envelope.approval.request', { envelopeId: approvalEnv }, { actor: asUser(memberA), orgId: orgA });
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId: approvalEnv, decision: 'approve', note: 'Re-approved' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const secondScheduled = await schedule(memberA, orgA, approvalEnv, new Date(Date.now() + 20 * MINUTE_MS));
    const secondDue = new Date(new Date(secondScheduled.scheduledSendAt).getTime() + MINUTE_MS);

    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `UPDATE ludy_sign.envelope SET approval_content_hash = $2 WHERE id = $1::uuid`,
        [approvalEnv, '0'.repeat(64)],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    await expect(runAt(orgA, approvalEnv, secondDue)).rejects.toMatchObject({
      code: 'SIGN_APPROVAL_STALE',
      status: 409,
    });
    expect(await eventCount(approvalEnv, 'envelope_sent')).toBe(0);
    const staleFailed = await failAt(approvalEnv, secondScheduled.scheduledSendAt, 'SIGN_APPROVAL_STALE');
    expect(staleFailed.status).toBe('failed');
  });

  it('skips without blocking when a member action holds the envelope row lock (SKIP LOCKED) and serializes cleanly (#8588)', async () => {
    const envelopeId = await createReadyDraft(memberA, orgA, 'Member lock race');
    const scheduled = await schedule(memberA, orgA, envelopeId, new Date(Date.now() + 10 * MINUTE_MS));
    const dueAt = new Date(new Date(scheduled.scheduledSendAt).getTime() + MINUTE_MS);

    // Hold FOR UPDATE on the draft row as an in-flight member mutation; SKIP LOCKED returns 'skipped' immediately.
    const lockClient = await adminPool!.connect();
    try {
      await lockClient.query('BEGIN');
      await lockClient.query(
        `SELECT id FROM ludy_sign.envelope WHERE org_id = $1::uuid AND id = $2::uuid FOR UPDATE`,
        [orgA, envelopeId],
      );
      expect(await runAt(orgA, envelopeId, dueAt)).toEqual({ envelopeId, status: 'skipped' });
      expect(await eventCount(envelopeId, 'envelope_sent')).toBe(0);
    } finally {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
    }

    // Also race a real member cancel against the worker sweep: exactly one side wins, never both.
    const [cancelOutcome, runOutcome] = await Promise.allSettled([
      runtime.execute<SignEnvelopeCancelScheduledSendResult>(
        'sign.envelope.cancel_scheduled_send',
        { envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
      runAt(orgA, envelopeId, dueAt),
    ]);
    expect(runOutcome.status).toBe('fulfilled');
    const runStatus = runOutcome.status === 'fulfilled' ? runOutcome.value.status : 'skipped';
    const sentEvents = await eventCount(envelopeId, 'envelope_sent');
    if (runStatus === 'sent') {
      expect(sentEvents).toBe(1);
    } else {
      expect(sentEvents).toBe(0);
      expect(cancelOutcome).toMatchObject({ status: 'fulfilled', value: { cancelled: true } });
    }
    expect((await envelopeRow(envelopeId)).scheduled_send_at).toBeNull();
  });
});
