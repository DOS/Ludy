// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 7 / Slice 39 (#7962):
//   - Zero-login customer status portal (public_record_view + sentinel UUIDs on public_pdf_source)
//   - Preserves NULL on partial completion and unsealed completed envelopes without deposit/installments
//   - Strict gating on sealed & certificate sentinel UUID downloads:
//     signer_status='signed', envelope_status='completed', seal_status='sealed',
//     in_person_host_user_id IS NULL, source_kind NOT IN ('hr_contract', 'meeting_minutes'),
//     and passcode + OTP verification
//   - Preserves frozen public_pdf_source signatures (no 3-arg overload)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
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
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { hashSigningToken } from '../src/sealing.ts';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SEALED_SENTINEL = '00000000-0000-0000-0000-000000000001';
const CERT_SENTINEL = '00000000-0000-0000-0000-000000000002';

// Minimal valid 1x1 transparent PNG (base64) for signature submission.
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

suite('eSign Slice 39 zero-login customer status portal on PostgreSQL 17 (#7962)', () => {
  const dbName = `ludy_test_sign_s39_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
    source: 'sign_document' | 'sign_sealed' | 'sign_certificate' = 'sign_document',
  ) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s39-${tag}-${source}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const isSystemSource = source === 'sign_sealed' || source === 'sign_certificate';
    const targetRuntime = isSystemSource ? workerRuntime : runtime;
    const actor = isSystemSource ? asSystem('sign-worker') : asUser(actorUserId);
    const { fileId } = await targetRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}-${source}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source,
      },
      { actor, orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function signWithToken(rawToken: string) {
    const tokenHash = hashSigningToken(rawToken);
    const view = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; fields?: Array<{ id: string; fieldType: string }> } | null }>`
        SELECT ludy_sign.public_record_view(${tokenHash}, NULL, 'S39Test/1.0') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    if (!view || view.state !== 'ready' || !view.fields) {
      throw new Error(`Expected ready view before submit, got: ${JSON.stringify(view)}`);
    }
    const sigField = view.fields.find((f) => f.fieldType === 'signature');
    if (!sigField) throw new Error('Missing signature field');

    const res = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ r: { status: string; completed?: boolean } | null }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: sigField.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          NULL,
          'S39Test/1.0',
          'ludy.vn',
          NULL
        ) AS r
      `.execute(db);
      return rows[0]?.r ?? null;
    });
    expect(res?.status).toBe('ok');
    return res!;
  }

  async function sealEnvelope(envelopeId: string, tag: string) {
    const sealed = await ingestPdf(ownerA, orgA, tag, 'sign_sealed');
    const cert = await ingestPdf(ownerA, orgA, tag, 'sign_certificate');
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId,
        outcome: 'sealed',
        certificateCode: `CERT-S39-${tag.toUpperCase()}`,
        sealedFileId: sealed.fileId,
        certificateFileId: cert.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    return { sealed, cert };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's39-app-pw', ludy_worker: 's39-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's39-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's39-worker-pw'), max: 3 });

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
      issuer: 's39',
      subject: 'owner-a',
      email: 'ownera-s39@example.com',
      name: 'Owner A',
    });

    const a = await createOrg(runtime, asUser(ownerA), 'Org A S39');
    orgA = a.orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('preserves frozen public_pdf_source signatures with no 3-arg overload', async () => {
    const { rows } = await adminPool!.query<{ sig: string }>(
      `SELECT p.oid::regprocedure::text AS sig
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_sign' AND p.proname = 'public_pdf_source'
       ORDER BY 1`,
    );
    expect(rows.map((r) => r.sig)).toEqual([
      'ludy_sign.public_pdf_source(text)',
      'ludy_sign.public_pdf_source(text,uuid)',
    ]);
  });

  it('returns NULL before sealing, then exposes safe portal view and sentinel PDF downloads once sealed', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'happy');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong dich vu S39', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben A',
        name: 'Nguyen Van A',
        email: 'secret-a@example.com',
        phone: '0901234567',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const s2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: 'Tran Thi B',
        email: 'secret-b@example.com',
        phone: '0909876543',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { signerId: s2.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.55, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const tok1 = sent.links.find((l) => l.signerId === s1.signerId)!.token;
    const tok2 = sent.links.find((l) => l.signerId === s2.signerId)!.token;
    const hash1 = hashSigningToken(tok1);
    const hash2 = hashSigningToken(tok2);

    // Signer 1 signs -> partial completion (in_progress): MUST return NULL from public_record_view and sentinel downloads.
    await signWithToken(tok1);
    const partialCheck = await runtime.orgless(async (db) => {
      const v = await sql<{ v: unknown }>`SELECT ludy_sign.public_record_view(${hash1}, NULL, 'S39/1.0') AS v`.execute(db);
      const sp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash1}, ${SEALED_SENTINEL}::uuid) AS v`.execute(db);
      const cp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash1}, ${CERT_SENTINEL}::uuid) AS v`.execute(db);
      return { v: v.rows[0]!.v, sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
    });
    expect(partialCheck.v).toBeNull();
    expect(partialCheck.sp).toBeNull();
    expect(partialCheck.cp).toBeNull();

    // Signer 2 signs -> completed, but NOT sealed yet and no deposit/installments: MUST still return NULL!
    await signWithToken(tok2);
    const unsealedCheck = await runtime.orgless(async (db) => {
      const v = await sql<{ v: unknown }>`SELECT ludy_sign.public_record_view(${hash2}, NULL, 'S39/1.0') AS v`.execute(db);
      const sp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash2}, ${SEALED_SENTINEL}::uuid) AS v`.execute(db);
      const cp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash2}, ${CERT_SENTINEL}::uuid) AS v`.execute(db);
      return { v: v.rows[0]!.v, sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
    });
    expect(unsealedCheck.v).toBeNull();
    expect(unsealedCheck.sp).toBeNull();
    expect(unsealedCheck.cp).toBeNull();

    // Seal the envelope -> portal view & sentinel downloads now unlock!
    const { sealed, cert } = await sealEnvelope(created.envelopeId, 'happy');
    const sealedCheck = await runtime.orgless(async (db) => {
      const v = await sql<{
        v: {
          state: string;
          hasSealedPdf: boolean;
          hasCertificate: boolean;
          completedAt: string | null;
          signers: Array<Record<string, unknown>>;
        } | null;
      }>`SELECT ludy_sign.public_record_view(${hash1}, NULL, 'S39/1.0') AS v`.execute(db);
      const sp = await sql<{ v: { storageKey: string; sha256: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash1}, ${SEALED_SENTINEL}::uuid) AS v
      `.execute(db);
      const cp = await sql<{ v: { storageKey: string; sha256: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash1}, ${CERT_SENTINEL}::uuid) AS v
      `.execute(db);
      const orig = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_pdf_source(${hash1}, NULL::uuid) AS v
      `.execute(db);
      return { v: v.rows[0]!.v, sp: sp.rows[0]!.v, cp: cp.rows[0]!.v, orig: orig.rows[0]!.v };
    });

    expect(sealedCheck.v).not.toBeNull();
    expect(sealedCheck.v!.state).toBe('already_completed');
    expect(sealedCheck.v!.hasSealedPdf).toBe(true);
    expect(sealedCheck.v!.hasCertificate).toBe(true);
    expect(sealedCheck.v!.completedAt).toBeTruthy();
    expect(sealedCheck.v!.signers).toHaveLength(2);
    for (const s of sealedCheck.v!.signers) {
      expect(s.status).toBe('signed');
      expect(s.signedAt).toBeTruthy();
      expect('email' in s).toBe(false);
      expect('phone' in s).toBe(false);
    }
    expect(JSON.stringify(sealedCheck.v)).not.toContain('secret-a@example.com');
    expect(JSON.stringify(sealedCheck.v)).not.toContain('secret-b@example.com');
    expect(JSON.stringify(sealedCheck.v)).not.toContain('0901234567');

    expect(sealedCheck.sp?.storageKey).toBe(sealed.storageKey);
    expect(sealedCheck.sp?.sha256).toBe(sealed.sha256);
    expect(sealedCheck.cp?.storageKey).toBe(cert.storageKey);
    expect(sealedCheck.cp?.sha256).toBe(cert.sha256);
    // Source PDF remains blocked on used tokens.
    expect(sealedCheck.orig).toBeNull();
  });

  it('rejects portal view and sentinel downloads for confidential hr_contract and meeting_minutes envelopes', async () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const pdf = await ingestPdf(ownerA, orgA, `conf-${sourceKind}`);
      const created = await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: `Confidential ${sourceKind}`,
          sourceFileId: pdf.fileId,
          ...(sourceKind === 'hr_contract'
            ? { sourceKind: 'hr_contract', sourceId: randomUUID() }
            : { sourceKind: 'standalone' }),
          routingMode: 'parallel',
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await workerRuntime.execute(
        'sign.envelope.inspect_complete',
        {
          envelopeId: created.envelopeId,
          outcome: 'passed',
          pageCount: 1,
          pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        },
        { actor: asSystem('sign-worker'), orgId: orgA },
      );
      const s1 = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId: created.envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: 'Employee',
          name: 'Nhan vien A',
          email: `nv-${sourceKind}@example.com`,
          deliveryMode: 'link',
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await runtime.execute(
        'sign.field.set',
        {
          envelopeId: created.envelopeId,
          fields: [
            { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
        'sign.envelope.send',
        { envelopeId: created.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      );
      const tok = sent.links[0]!.token;
      const hash = hashSigningToken(tok);
      await signWithToken(tok);
      await sealEnvelope(created.envelopeId, `conf-${sourceKind}`);
      if (sourceKind === 'meeting_minutes') {
        const adminClient = await adminPool!.connect();
        try {
          await adminClient.query('BEGIN');
          await adminClient.query('SET LOCAL session_replication_role = replica');
          await adminClient.query(
            `UPDATE ludy_sign.envelope SET source_kind = 'meeting_minutes', source_id = $2::uuid, source_revision = 'legacy' WHERE id = $1::uuid`,
            [created.envelopeId, randomUUID()],
          );
          await adminClient.query('COMMIT');
        } catch (err) {
          await adminClient.query('ROLLBACK');
          throw err;
        } finally {
          adminClient.release();
        }
      }

      const res = await runtime.orgless(async (db) => {
        const v = await sql<{ v: unknown }>`SELECT ludy_sign.public_record_view(${hash}, NULL, 'S39/1.0') AS v`.execute(db);
        const sp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash}, ${SEALED_SENTINEL}::uuid) AS v`.execute(db);
        const cp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash}, ${CERT_SENTINEL}::uuid) AS v`.execute(db);
        return { v: v.rows[0]!.v, sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
      });
      expect(res.v).toBeNull();
      expect(res.sp).toBeNull();
      expect(res.cp).toBeNull();
    }
  });

  it('rejects portal view and sentinel downloads for in-person ceremony tokens', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'inperson');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'In-person S39', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Guest',
        name: 'Khach tai quay',
        email: 'quay@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const inPerson = await runtime.execute<{ token: string }>(
      'sign.signer.start_in_person',
      { envelopeId: created.envelopeId, signerId: s1.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const hash = hashSigningToken(inPerson.token);
    await signWithToken(inPerson.token);
    await sealEnvelope(created.envelopeId, 'inperson');

    const res = await runtime.orgless(async (db) => {
      const v = await sql<{ v: unknown }>`SELECT ludy_sign.public_record_view(${hash}, NULL, 'S39/1.0') AS v`.execute(db);
      const sp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash}, ${SEALED_SENTINEL}::uuid) AS v`.execute(db);
      const cp = await sql<{ v: unknown }>`SELECT ludy_sign.public_pdf_source(${hash}, ${CERT_SENTINEL}::uuid) AS v`.execute(db);
      return { v: v.rows[0]!.v, sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
    });
    expect(res.v).toBeNull();
    expect(res.sp).toBeNull();
    expect(res.cp).toBeNull();
  });

  it('enforces fail-closed passcode and OTP verification gates on sentinel artifact downloads', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'gated');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Gated S39', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Customer',
        name: 'Khach bao mat',
        email: 'gated-s39@example.com',
        deliveryMode: 'link',
        requireEmailOtp: false,
        passcode: '4829',
        passcodeHint: '4 so cuoi',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const tok = sent.links[0]!.token;
    const hash = hashSigningToken(tok);

    // Mark passcode verified as admin so signer can complete signing cleanly, then seal.
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET passcode_verified_at = pg_catalog.now() WHERE id = $1::uuid`,
      [s1.signerId],
    );
    await signWithToken(tok);
    await sealEnvelope(created.envelopeId, 'gated');

    // Clear passcode_verified_at -> sentinel downloads MUST require passcode and NEVER return storageKey.
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET passcode_verified_at = NULL WHERE id = $1::uuid`,
      [s1.signerId],
    );
    const passcodeGate = await runtime.orgless(async (db) => {
      const sp = await sql<{ v: { passcodeRequired?: boolean; storageKey?: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash}, ${SEALED_SENTINEL}::uuid) AS v
      `.execute(db);
      const cp = await sql<{ v: { passcodeRequired?: boolean; storageKey?: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash}, ${CERT_SENTINEL}::uuid) AS v
      `.execute(db);
      return { sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
    });
    expect(passcodeGate.sp?.passcodeRequired).toBe(true);
    expect(passcodeGate.sp?.storageKey).toBeUndefined();
    expect(passcodeGate.cp?.passcodeRequired).toBe(true);
    expect(passcodeGate.cp?.storageKey).toBeUndefined();

    // Re-verify passcode, enable require_email_otp with no OTP verification -> sentinel downloads MUST require OTP.
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET passcode_verified_at = pg_catalog.now(), require_email_otp = true WHERE id = $1::uuid`,
      [s1.signerId],
    );
    const otpGate = await runtime.orgless(async (db) => {
      const sp = await sql<{ v: { otpRequired?: boolean; storageKey?: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash}, ${SEALED_SENTINEL}::uuid) AS v
      `.execute(db);
      const cp = await sql<{ v: { otpRequired?: boolean; storageKey?: string } | null }>`
        SELECT ludy_sign.public_pdf_source(${hash}, ${CERT_SENTINEL}::uuid) AS v
      `.execute(db);
      return { sp: sp.rows[0]!.v, cp: cp.rows[0]!.v };
    });
    expect(otpGate.sp?.otpRequired).toBe(true);
    expect(otpGate.sp?.storageKey).toBeUndefined();
    expect(otpGate.cp?.otpRequired).toBe(true);
    expect(otpGate.cp?.storageKey).toBeUndefined();
  });
});
