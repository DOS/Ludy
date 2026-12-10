// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 37 (#7882):
//   - sign.envelope.counterparty_lineage enforces org_id RLS and HR envelope confidentiality
//   - Groups contracts by normalized external signer email (case-insensitive) with name fallback
//   - Builds master -> addendum -> renewal trees with depth and latest effective terms
//   - Supports diacritic-insensitive search by partner name, email, and contract title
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
import type { SignCounterpartyLineageResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 37 counterparty contract lineage on PostgreSQL 17 (#7882)', () => {
  const dbName = `ludy_test_sign_s37_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function ingestPdf(actorUserId: string, orgId: string, tag: string): Promise<{ fileId: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s37-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
    return { fileId };
  }

  async function adminReplica(queryText: string, params: unknown[]): Promise<void> {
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
  ): Promise<string> {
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
    return created.envelopeId;
  }

  async function addSigner(
    actorUserId: string,
    orgId: string,
    envelopeId: string,
    name: string,
    email: string | null,
    signerRole: 'signer' | 'cc' = 'signer',
  ): Promise<void> {
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId,
        name,
        ...(email !== null ? { email } : {}),
        signerRole,
        deliveryMode: 'link',
      },
      { actor: asUser(actorUserId), orgId },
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
    await setRolePasswords(adminUrl, { ludy_app: 's37-app-pw', ludy_worker: 's37-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's37-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's37', subject: 'ownerA', email: 'ownera@s37.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's37', subject: 'memberA', email: 'membera@s37.test', name: 'Member A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's37', subject: 'ownerB', email: 'ownerb@s37.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty S37 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty S37 B')).orgId;

    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')",
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('groups by normalized email, builds master -> addendum -> renewal chains, computes latest terms, and enforces org + HR isolation', async () => {
    // Master -> Addendum -> Renewal for partner Minh Anh (mixed email casing)
    const masterId = await createEnvelope(ownerA, orgA, 'Hop dong dich vu Minh Anh 2026');
    await addSigner(ownerA, orgA, masterId, 'Cong ty Minh Anh', 'MinhAnh@Example.com');
    await addSigner(ownerA, orgA, masterId, 'CC Viewer', 'cc@example.com', 'cc');

    const addendumId = await createEnvelope(ownerA, orgA, 'Phu luc 01 - Dieu chinh pham vi');
    await addSigner(ownerA, orgA, addendumId, 'Minh Anh Co', 'minhanh@example.com');

    const renewalId = await createEnvelope(ownerA, orgA, 'Gia han dich vu Minh Anh 2027');
    await addSigner(ownerA, orgA, renewalId, 'Minh Anh', 'MINHANH@EXAMPLE.COM');

    // Second partner with no email (name-only fallback)
    const nameOnlyId = await createEnvelope(ownerA, orgA, 'Hop dong cung cap Vat tu An Phat');
    await addSigner(ownerA, orgA, nameOnlyId, 'Cong ty An Phat', null);

    // Confidential HR contract in orgA (only ownerA/admin can see; memberA must NOT see it)
    const hrId = await createEnvelope(ownerA, orgA, 'HDLD Bao mat - Nguyen Van B', 'hr_contract');
    await addSigner(ownerA, orgA, hrId, 'Nguyen Van B', 'hr.candidate@example.com');

    // Separate orgB contract (must never leak into orgA)
    const orgBId = await createEnvelope(ownerB, orgB, 'Hop dong rieng cua Org B');
    await addSigner(ownerB, orgB, orgBId, 'Cong ty Org B Partner', 'partner@orgb.test');

    // Link parent_envelope_id, relationship_kind, statuses, timestamps, and obligations
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed', completed_at = '2026-01-10T09:00:00Z', created_at = '2026-01-05T09:00:00Z'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, masterId],
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           parent_envelope_id = $3::uuid,
           relationship_kind = 'addendum',
           completed_at = '2026-04-15T09:00:00Z',
           created_at = '2026-04-10T09:00:00Z'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, addendumId, masterId],
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           parent_envelope_id = $3::uuid,
           relationship_kind = 'renewal',
           completed_at = '2026-12-01T09:00:00Z',
           created_at = '2026-11-25T09:00:00Z'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, renewalId, addendumId],
    );

    await adminReplica(
      `INSERT INTO ludy_sign.envelope_obligation
         (org_id, envelope_id, counterparty_name, effective_date, expiry_date, contract_value, currency, status)
       VALUES
         ($1::uuid, $2::uuid, 'Cong ty Minh Anh', '2026-01-10', '2026-12-31', 100000000, 'VND', 'confirmed'),
         ($1::uuid, $3::uuid, 'Cong ty Minh Anh', '2026-04-15', NULL, 125000000, 'VND', 'confirmed'),
         ($1::uuid, $4::uuid, 'Cong ty Minh Anh', '2027-01-01', '2027-12-31', 150000000, 'VND', 'confirmed')`,
      [orgA, masterId, addendumId, renewalId],
    );

    // 1. Owner A sees Minh Anh, An Phat, and HR contract, but NOT Org B
    const ownerRes = await runtime.query<SignCounterpartyLineageResult>(
      'sign.envelope.counterparty_lineage',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );

    const keys = ownerRes.groups.map((g) => g.counterpartyKey);
    expect(keys).toContain('email:minhanh@example.com');
    expect(keys).toContain('name:cong ty an phat');
    expect(keys).toContain('email:hr.candidate@example.com');
    expect(keys).not.toContain('email:partner@orgb.test');
    expect(keys).not.toContain('email:cc@example.com');

    const minhAnh = ownerRes.groups.find((g) => g.counterpartyKey === 'email:minhanh@example.com');
    expect(minhAnh).toBeDefined();
    expect(minhAnh!.totalContracts).toBe(3);
    expect(minhAnh!.activeCount).toBe(1);
    expect(minhAnh!.chains).toHaveLength(1);

    const chain = minhAnh!.chains[0]!;
    expect(chain.rootEnvelopeId).toBe(masterId);
    expect(chain.nodes.map((n) => ({ id: n.id, depth: n.depth, kind: n.relationshipKind }))).toEqual([
      { id: masterId, depth: 0, kind: null },
      { id: addendumId, depth: 1, kind: 'addendum' },
      { id: renewalId, depth: 2, kind: 'renewal' },
    ]);

    // Latest effective terms come from the completed renewal (Postgres NUMERIC(18,4) string)
    expect(chain.latestTerms.sourceEnvelopeId).toBe(renewalId);
    expect(chain.latestTerms.expiryDate).toBe('2027-12-31');
    expect(chain.latestTerms.contractValue).toBe('150000000.0000');
    expect(chain.latestTerms.currency).toBe('VND');

    // 2. Member A must NOT see confidential hr_contract counterparty
    const memberRes = await runtime.query<SignCounterpartyLineageResult>(
      'sign.envelope.counterparty_lineage',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    const memberKeys = memberRes.groups.map((g) => g.counterpartyKey);
    expect(memberKeys).toContain('email:minhanh@example.com');
    expect(memberKeys).not.toContain('email:hr.candidate@example.com');

    // 3. Org B sees only Org B partner
    const orgBRes = await runtime.query<SignCounterpartyLineageResult>(
      'sign.envelope.counterparty_lineage',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRes.groups.map((g) => g.counterpartyKey)).toEqual(['email:partner@orgb.test']);

    // 4. Search filters by email, partner name, or contract title
    const byEmail = await runtime.query<SignCounterpartyLineageResult>(
      'sign.envelope.counterparty_lineage',
      { search: 'minhanh@example.com' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byEmail.groups).toHaveLength(1);
    expect(byEmail.groups[0]!.counterpartyKey).toBe('email:minhanh@example.com');

    const byTitle = await runtime.query<SignCounterpartyLineageResult>(
      'sign.envelope.counterparty_lineage',
      { search: 'Vat tu An Phat' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byTitle.groups).toHaveLength(1);
    expect(byTitle.groups[0]!.counterpartyKey).toBe('name:cong ty an phat');
  });
});
