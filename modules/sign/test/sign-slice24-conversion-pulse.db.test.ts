// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 24 (#7786):
//   - sign.envelope.list({ stuckViewed48h: true }) filters status IN ('sent', 'in_progress') + non-CC viewed >48h
//   - sign.envelope.pulse returns bounded decimal.js conversion %, median/avg turnaround, stuck count,
//     and topStuckDeals sorted by deal value desc (obligation / pricing_table / deposit) then oldest viewed_at
//   - Strictly excludes hr_contract & meeting_minutes from topStuckDeals and enforces org/HR isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  SignEnvelopePulseResult,
  zSignEnvelopeListResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  signCommands,
  signManifest,
  signQueries,
  type SignPipelinePulseBriefSource,
} from '../src/index.ts';

type SignEnvelopeListResult = z.infer<typeof zSignEnvelopeListResult>;
type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 24 conversion pulse & stuck >48h filter on PostgreSQL 17 (#7786)', () => {
  const dbName = `ludy_test_sign_s24_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      Buffer.from(`%PDF-1.4\n% sign-s24-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
    return { fileId, sha256 };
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
    sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes' = 'standalone',
  ): Promise<{ envelopeId: string; fileId: string }> {
    const pdf = await ingestPdf(actorUserId, orgId, `${title.replace(/\s+/g, '-')}-${randomUUID()}`);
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

  async function addSigner(
    actorUserId: string,
    orgId: string,
    envelopeId: string,
    name: string,
    email: string,
    signerRole: 'signer' | 'cc' = 'signer',
  ): Promise<string> {
    const res = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name,
        email,
        signerRole,
        deliveryMode: 'link',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return res.signerId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's24-app-pw', ludy_worker: 's24-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's24-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's24', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's24', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's24', subject: 'ownerB', email: 'ownerb@example.com', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S24 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S24 B')).orgId;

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

  it('filters stuckViewed48h accurately, computes pulse metrics with decimal.js, ranks topStuckDeals, excludes confidential kinds, and isolates orgs', async () => {
    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000).toISOString();

    // 1. Stuck high-value deal via envelope_obligation (50,000,000 VND, viewed 60h ago)
    const highValue = await createEnvelope(ownerA, orgA, 'HD Dich vu Doanh nghiep 50M');
    const highSigner = await addSigner(ownerA, orgA, highValue.envelopeId, 'Nguyen Van An', 'an@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, highValue.envelopeId, hoursAgo(72)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, highSigner, hoursAgo(60)],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, status, contract_value, currency, created_by)
       VALUES ($1, $2, 'confirmed', '50000000.0000', 'VND', $3)`,
      [orgA, highValue.envelopeId, ownerA],
    );

    // 2. Stuck medium-value deal via pricing_table grandTotal (22,000,000 VND, viewed 80h ago)
    const pricingDeal = await createEnvelope(ownerA, orgA, 'Bao gia Goi Pro 22M');
    const pricingSigner = await addSigner(ownerA, orgA, pricingDeal.envelopeId, 'Tran Thi Binh', 'binh@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'in_progress', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, pricingDeal.envelopeId, hoursAgo(96)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, pricingSigner, hoursAgo(80)],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.field (org_id, envelope_id, signer_id, field_type, page_number, x_norm, y_norm, w_norm, h_norm, options_json, value_text)
       VALUES ($1, $2, $3, 'pricing_table', 1, 0.1, 0.2, 0.4, 0.2, $4::jsonb, $5)`,
      [
        orgA,
        pricingDeal.envelopeId,
        pricingSigner,
        JSON.stringify({
          currency: 'VND',
          vatRate: '10',
          packages: [{ id: 'pro', name: 'Pro', unitPrice: '20000000', defaultSelected: true }],
          addons: [],
        }),
        JSON.stringify({
          packageId: 'pro',
          packageName: 'Pro',
          packagePrice: '20000000',
          currency: 'VND',
          subtotal: '20000000',
          vatRate: '10',
          vatAmount: '2000000',
          grandTotal: '22000000',
          summaryText: 'Total: 22,000,000 VND',
        }),
      ],
    );

    // 3. Stuck deposit-value deal via envelope_deposit (10,000,000 VND, viewed 50h ago)
    const depositDeal = await createEnvelope(ownerA, orgA, 'Hop dong Coc 10M');
    const depositSigner = await addSigner(ownerA, orgA, depositDeal.envelopeId, 'Le Van Cuong', 'cuong@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, depositDeal.envelopeId, hoursAgo(60)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, depositSigner, hoursAgo(50)],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit (org_id, envelope_id, amount, currency, memo_token, snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1, $2, '10000000.00', 'VND', 'CK-S24001', '970436', 'Vietcombank', '0123456789', 'CONG TY LUDY', $3)`,
      [orgA, depositDeal.envelopeId, ownerA],
    );

    // 4. Fresh viewed (<48h, 12h ago) - must NOT match stuckViewed48h
    const freshViewed = await createEnvelope(ownerA, orgA, 'HD Moi Xem 12h');
    const freshSigner = await addSigner(ownerA, orgA, freshViewed.envelopeId, 'Pham Thi Dung', 'dung@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, freshViewed.envelopeId, hoursAgo(24)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, freshSigner, hoursAgo(12)],
    );

    // 5. CC-only viewed >48h - must NOT match stuckViewed48h
    const ccOnly = await createEnvelope(ownerA, orgA, 'HD CC Viewed Only');
    await addSigner(ownerA, orgA, ccOnly.envelopeId, 'Main Signer', 'main@example.com', 'signer');
    const ccSigner = await addSigner(ownerA, orgA, ccOnly.envelopeId, 'CC Watcher', 'cc@example.com', 'cc');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, ccOnly.envelopeId, hoursAgo(90)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, ccSigner, hoursAgo(72)],
    );

    // 6. Confidential hr_contract stuck >48h - visible to ownerA in list/count, strictly EXCLUDED from topStuckDeals
    const hrStuck = await createEnvelope(ownerA, orgA, 'HD Lao dong Bao mat', 'hr_contract');
    const hrSigner = await addSigner(ownerA, orgA, hrStuck.envelopeId, 'Nhan vien HR', 'hr-emp@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, hrStuck.envelopeId, hoursAgo(80)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, hrSigner, hoursAgo(70)],
    );

    // 6b. Confidential meeting_minutes stuck >48h - strictly EXCLUDED from topStuckDeals and Vy brief
    const minutesStuck = await createEnvelope(ownerA, orgA, 'Bien ban Hop HDQT Bao mat');
    const minutesSigner = await addSigner(
      ownerA,
      orgA,
      minutesStuck.envelopeId,
      'Thanh vien HDQT',
      'board@example.com',
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET source_kind = 'meeting_minutes',
           source_id = $3,
           source_revision = 'legacy',
           status = 'sent',
           sent_at = $4,
           created_by = $5
       WHERE org_id = $1 AND id = $2`,
      [orgA, minutesStuck.envelopeId, randomUUID(), hoursAgo(75), ownerA],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, minutesSigner, hoursAgo(65)],
    );

    // 7. Two completed envelopes inside 30d window: turnaround 10h and 20h -> median 15.0h, avg 15.0h
    const comp1 = await createEnvelope(ownerA, orgA, 'HD Hoan tat 10h');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, comp1.envelopeId, hoursAgo(50), hoursAgo(40)],
    );
    const comp2 = await createEnvelope(ownerA, orgA, 'HD Hoan tat 20h');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, comp2.envelopeId, hoursAgo(40), hoursAgo(20)],
    );

    // 8. Older completed envelope 45 days ago (outside 30d window, inside 90d window)
    const oldComp = await createEnvelope(ownerA, orgA, 'HD Hoan tat 45 ngay truoc');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', sent_at = $3, completed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, oldComp.envelopeId, daysAgo(45), daysAgo(44)],
    );

    // Verify stuckViewed48h list filter for ownerA (sees 3 standalone + 1 hr_contract = 4)
    const ownerStuckList = await runtime.query<SignEnvelopeListResult>(
      'sign.envelope.list',
      { stuckViewed48h: true, limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const ownerStuckIds = ownerStuckList.items.map((i) => i.id);
    expect(ownerStuckIds).toContain(highValue.envelopeId);
    expect(ownerStuckIds).toContain(pricingDeal.envelopeId);
    expect(ownerStuckIds).toContain(depositDeal.envelopeId);
    expect(ownerStuckIds).toContain(hrStuck.envelopeId);
    expect(ownerStuckIds).not.toContain(freshViewed.envelopeId);
    expect(ownerStuckIds).not.toContain(ccOnly.envelopeId);
    expect(ownerStuckIds).not.toContain(comp1.envelopeId);

    // Verify HR visibility isolation: memberA does NOT see ownerA's hr_contract
    const memberStuckList = await runtime.query<SignEnvelopeListResult>(
      'sign.envelope.list',
      { stuckViewed48h: true, limit: 50 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberStuckList.items.map((i) => i.id)).not.toContain(hrStuck.envelopeId);
    expect(memberStuckList.items).toHaveLength(3);

    // Verify sign.envelope.pulse (30d) for ownerA
    // Sent in 30d: highValue, pricingDeal, depositDeal, freshViewed, ccOnly, hrStuck, comp1, comp2 = 8; completed = 2 -> 25.0%
    const pulse30 = await runtime.query<SignEnvelopePulseResult>(
      'sign.envelope.pulse',
      { windowDays: 30 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pulse30.windowDays).toBe(30);
    expect(pulse30.sentCount).toBe(8);
    expect(pulse30.completedCount).toBe(2);
    expect(pulse30.conversionRatePct).toBe('25.0');
    expect(pulse30.medianTurnaroundHours).toBe('15.0');
    expect(pulse30.avgTurnaroundHours).toBe('15.0');
    expect(pulse30.stuckViewed48hCount).toBe(4);

    // topStuckDeals strictly excludes hr_contract & meeting_minutes and sorts by dealValue desc: 50M -> 22M -> 10M
    expect(pulse30.topStuckDeals).toHaveLength(3);
    expect(pulse30.topStuckDeals.map((d) => d.envelopeId)).toEqual([
      highValue.envelopeId,
      pricingDeal.envelopeId,
      depositDeal.envelopeId,
    ]);
    expect(pulse30.topStuckDeals.map((d) => d.envelopeId)).not.toContain(hrStuck.envelopeId);
    expect(pulse30.topStuckDeals.map((d) => d.envelopeId)).not.toContain(minutesStuck.envelopeId);
    expect(pulse30.topStuckDeals.map((d) => d.dealValue)).toEqual(['50000000', '22000000', '10000000']);
    expect(pulse30.topStuckDeals.every((d) => d.sourceKind !== 'hr_contract' && d.sourceKind !== 'meeting_minutes')).toBe(
      true,
    );

    // Verify 90d window includes oldComp (9 sent, 3 completed -> 33.3%)
    const pulse90 = await runtime.query<SignEnvelopePulseResult>(
      'sign.envelope.pulse',
      { windowDays: 90 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pulse90.windowDays).toBe(90);
    expect(pulse90.sentCount).toBe(9);
    expect(pulse90.completedCount).toBe(3);
    expect(pulse90.conversionRatePct).toBe('33.3');

    // Verify Vy brief source query also excludes confidential source kinds (hr_contract & meeting_minutes)
    const briefSource = await runtime.query<SignPipelinePulseBriefSource>(
      'sign.ai.pipeline_pulse_brief_source',
      { windowDays: 30 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(briefSource.pulse.topStuckDeals.map((d) => d.envelopeId)).not.toContain(hrStuck.envelopeId);
    expect(briefSource.pulse.topStuckDeals.map((d) => d.envelopeId)).not.toContain(minutesStuck.envelopeId);

    // Verify strict tenant isolation for orgB
    const pulseOrgB = await runtime.query<SignEnvelopePulseResult>(
      'sign.envelope.pulse',
      { windowDays: 30 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(pulseOrgB.sentCount).toBe(0);
    expect(pulseOrgB.completedCount).toBe(0);
    expect(pulseOrgB.conversionRatePct).toBeNull();
    expect(pulseOrgB.medianTurnaroundHours).toBeNull();
    expect(pulseOrgB.stuckViewed48hCount).toBe(0);
    expect(pulseOrgB.topStuckDeals).toEqual([]);
  });
});
