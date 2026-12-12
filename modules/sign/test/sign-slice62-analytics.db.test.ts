// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 13 Package AV / Slice 62 (#8144):
//   - sign.analytics.summary enforces org_id, HR contract, and meeting-minutes visibility isolation
//   - Attributes envelopes by staff (created_by -> member display name) and by template
//     (signing_event envelope_created payload_json.templateId, direct-link event, and standalone bucket)
//   - Computes exact decimal.js completionRatePct, avgTurnaroundHours, medianTurnaroundHours,
//     and status buckets across 30d / 90d / 365d windows.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignAnalyticsSummaryResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 62 completion rate & turnaround analytics on PostgreSQL 17 (#8144)', () => {
  const dbName = `ludy_test_sign_s62_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s62-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ): Promise<{ envelopeId: string; fileId: string }> {
    const pdf = await ingestPdf(
      actorUserId,
      orgId,
      `${title.replace(/\s+/g, '-')}-${randomUUID()}`,
    );
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'parallel',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { envelopeId: created.envelopeId, fileId: pdf.fileId };
  }

  async function insertTemplate(
    actorUserId: string,
    orgId: string,
    title: string,
  ): Promise<string> {
    const pdf = await ingestPdf(actorUserId, orgId, `tpl-${randomUUID()}`);
    const tplId = randomUUID();
    await adminReplica(
      `INSERT INTO ludy_sign.template (
         org_id, id, title, routing_mode, source_file_id, source_storage_key,
         source_generation, source_sha256, inspect_status, page_count, status, created_by
       ) VALUES ($1, $2, $3, 'parallel', $4, $5, $6, $7, 'passed', 1, 'active', $8)`,
      [orgId, tplId, title, pdf.fileId, pdf.storageKey, pdf.generation, pdf.sha256, actorUserId],
    );
    return tplId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's62-app-pw', ludy_worker: 's62-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's62-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 's62',
      subject: 'ownerA',
      email: 'ownera@example.com',
      name: 'Nguyen Minh Anh',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 's62',
      subject: 'memberA',
      email: 'membera@example.com',
      name: 'Tran Bao Chau',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 's62',
      subject: 'ownerB',
      email: 'ownerb@example.com',
      name: 'Le Quoc Bao',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S62 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S62 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('computes staff and template analytics with exact decimal math and enforces org, HR, and meeting-minutes visibility isolation', async () => {
    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000).toISOString();

    const tplSalesId = await insertTemplate(ownerA, orgA, 'Hop dong Dich vu Chuan');
    const tplDirectId = await insertTemplate(ownerA, orgA, 'Mau NDA Direct Link');

    // 1. ownerA: completed template envelope (turnaround 10h)
    const e1 = await createEnvelope(ownerA, orgA, 'HD Dich vu Khach A');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, e1.envelopeId, hoursAgo(30), hoursAgo(20)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signing_event
       SET payload_json = payload_json || $3::jsonb
       WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_created'`,
      [orgA, e1.envelopeId, JSON.stringify({ templateId: tplSalesId })],
    );

    // 2. ownerA: completed direct-link template envelope (turnaround 20h)
    const e2 = await createEnvelope(ownerA, orgA, 'NDA Khach B');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, e2.envelopeId, hoursAgo(40), hoursAgo(20)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signing_event
       SET payload_json = payload_json || $3::jsonb
       WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_created'`,
      [
        orgA,
        e2.envelopeId,
        JSON.stringify({ templateId: tplDirectId, directLinkId: randomUUID() }),
      ],
    );

    // 3. ownerA: declined template envelope (tplSalesId)
    const e3 = await createEnvelope(ownerA, orgA, 'HD Dich vu Bi Tu Choi');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'declined', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, e3.envelopeId, hoursAgo(48)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signing_event
       SET payload_json = payload_json || $3::jsonb
       WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_created'`,
      [orgA, e3.envelopeId, JSON.stringify({ templateId: tplSalesId })],
    );

    // 4. memberA: standalone completed envelope (turnaround 30h)
    const e4 = await createEnvelope(memberA, orgA, 'Phu luc Le Khach C');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, e4.envelopeId, hoursAgo(60), hoursAgo(30)],
    );

    // 5. memberA: standalone in_progress envelope
    const e5 = await createEnvelope(memberA, orgA, 'Thoa thuan Le Dang Ky');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'in_progress', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, e5.envelopeId, hoursAgo(12)],
    );

    // 6. ownerA: confidential hr_contract (expired) - visible to ownerA, HIDDEN from memberA
    const hrEnv = await createEnvelope(ownerA, orgA, 'HD Lao dong Bao mat', 'hr_contract');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'expired', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, hrEnv.envelopeId, hoursAgo(72)],
    );

    // 7. ownerA: confidential completed meeting_minutes retained ONLY for ownerA - HIDDEN from memberA
    const minutesEnv = await createEnvelope(ownerA, orgA, 'Bien ban Hop HDQT');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET source_kind = 'meeting_minutes',
           source_id = $3,
           source_revision = 'legacy',
           status = 'completed',
           sent_at = $4,
           completed_at = $5,
           retained_org_visible = false,
           retained_reader_ids = ARRAY[$6::uuid]
       WHERE org_id = $1 AND id = $2`,
      [orgA, minutesEnv.envelopeId, randomUUID(), hoursAgo(26), hoursAgo(20), ownerA],
    );

    // 8. ownerA: older completed envelope 60 days ago (outside 30d, inside 90d and 365d)
    const oldEnv = await createEnvelope(ownerA, orgA, 'HD Cu 60 Ngay');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, oldEnv.envelopeId, daysAgo(60), daysAgo(59)],
    );

    // --- Verify memberA (30d): sees e1..e5 only (5 sent, 3 completed, 1 inProgress, 1 declined, 0 expired) ---
    // Turnarounds for memberA view: 10h, 20h, 30h -> avg 20.0, median 20.0; rate 3/5 = 60.0%
    const memberSummary = await runtime.query<SignAnalyticsSummaryResult>(
      'sign.analytics.summary',
      { windowDays: 30 },
      { actor: asUser(memberA), orgId: orgA },
    );

    expect(memberSummary.windowDays).toBe(30);
    expect(memberSummary.truncated).toBe(false);
    expect(memberSummary.scannedCount).toBe(5);
    expect(memberSummary.overall).toEqual({
      sentCount: 5,
      completedCount: 3,
      inProgressCount: 1,
      declinedCount: 1,
      expiredCount: 0,
      completionRatePct: '60.0',
      avgTurnaroundHours: '20.0',
      medianTurnaroundHours: '20.0',
    });

    // Staff breakdown for memberA: ownerA (3 sent, 2 completed -> 66.7%), memberA (2 sent, 1 completed -> 50.0%)
    expect(memberSummary.byStaff).toHaveLength(2);
    expect(memberSummary.byStaff[0]).toMatchObject({
      userId: ownerA,
      displayName: 'Nguyen Minh Anh',
      sentCount: 3,
      completedCount: 2,
      declinedCount: 1,
      completionRatePct: '66.7',
      avgTurnaroundHours: '15.0',
      medianTurnaroundHours: '15.0',
    });
    expect(memberSummary.byStaff[1]).toMatchObject({
      userId: memberA,
      displayName: 'Tran Bao Chau',
      sentCount: 2,
      completedCount: 1,
      inProgressCount: 1,
      completionRatePct: '50.0',
      avgTurnaroundHours: '30.0',
      medianTurnaroundHours: '30.0',
    });

    // Template breakdown for memberA: tplSales (2 sent), standalone (2 sent), tplDirect (1 sent)
    expect(memberSummary.byTemplate).toHaveLength(3);
    const salesRow = memberSummary.byTemplate.find((t) => t.templateId === tplSalesId);
    const directRow = memberSummary.byTemplate.find((t) => t.templateId === tplDirectId);
    const standaloneRow = memberSummary.byTemplate.find((t) => t.kind === 'standalone');
    expect(salesRow).toMatchObject({
      kind: 'template',
      templateTitle: 'Hop dong Dich vu Chuan',
      sentCount: 2,
      completedCount: 1,
      declinedCount: 1,
      completionRatePct: '50.0',
      avgTurnaroundHours: '10.0',
      medianTurnaroundHours: '10.0',
    });
    expect(directRow).toMatchObject({
      kind: 'template',
      templateTitle: 'Mau NDA Direct Link',
      sentCount: 1,
      completedCount: 1,
      completionRatePct: '100.0',
      avgTurnaroundHours: '20.0',
      medianTurnaroundHours: '20.0',
    });
    expect(standaloneRow).toMatchObject({
      templateId: null,
      kind: 'standalone',
      templateTitle: null,
      sentCount: 2,
      completedCount: 1,
      inProgressCount: 1,
      completionRatePct: '50.0',
    });

    // --- Verify ownerA (30d): ALSO sees hrEnv (expired) and minutesEnv (completed, 6h) => 7 sent ---
    const ownerSummary30 = await runtime.query<SignAnalyticsSummaryResult>(
      'sign.analytics.summary',
      { windowDays: 30 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerSummary30.scannedCount).toBe(7);
    expect(ownerSummary30.overall.sentCount).toBe(7);
    expect(ownerSummary30.overall.completedCount).toBe(4);
    expect(ownerSummary30.overall.expiredCount).toBe(1);
    expect(ownerSummary30.overall.completionRatePct).toBe('57.1');

    // --- Verify ownerA (90d): includes oldEnv (60 days ago) => 8 sent ---
    const ownerSummary90 = await runtime.query<SignAnalyticsSummaryResult>(
      'sign.analytics.summary',
      { windowDays: 90 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerSummary90.windowDays).toBe(90);
    expect(ownerSummary90.overall.sentCount).toBe(8);
    expect(ownerSummary90.overall.completedCount).toBe(5);

    // --- Verify cross-org isolation: orgB sees 0 envelopes ---
    const orgBSummary = await runtime.query<SignAnalyticsSummaryResult>(
      'sign.analytics.summary',
      { windowDays: 365 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBSummary.windowDays).toBe(365);
    expect(orgBSummary.scannedCount).toBe(0);
    expect(orgBSummary.overall.sentCount).toBe(0);
    expect(orgBSummary.overall.completionRatePct).toBeNull();
    expect(orgBSummary.byStaff).toEqual([]);
    expect(orgBSummary.byTemplate).toEqual([]);
  });
});
