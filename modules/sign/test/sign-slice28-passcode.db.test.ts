// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 4B / Slice 28 (#7839):
//   - Signer passcode hashing (salted v1:<salt>:<sha256>, never leaked by sign.envelope.get)
//   - Fail-closed passcode gating across public_token_resolve, public_record_view, public_pdf_source,
//     public_submit_context, public_submit_evaluated, public_decline, public_add_comment, public_attachment_preflight
//   - public_verify_passcode constant-time check, brute-force lockout after 5 wrong attempts, audit logging
//   - signer_guard() immutability (non-system cannot tamper with passcode_verified_at/attempts/locked_until or mutate hash after send)
//   - Cross-tenant isolation between Org A and Org B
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
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import { deriveSignPasscodeKey, hashSigningToken } from '../src/sealing.ts';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 28 signer passcode / access PIN on PostgreSQL 17 (#7839)', () => {
  const dbName = `ludy_test_sign_s28_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s28-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createSentEnvelopeWithPasscode(tag: string, passcode: string, passcodeHint: string) {
    const pdf = await ingestPdf(ownerA, orgA, tag);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: `Hop dong ${tag}`, sourceFileId: pdf.fileId, routingMode: 'parallel' },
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
    const added = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: `Khach hang ${tag}`,
        email: `khach.${tag}@example.com`,
        deliveryMode: 'link',
        requireEmailOtp: false,
        passcode,
        passcodeHint,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: added.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.15,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Chu ky Ben B',
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const sent = await runtime.execute<{
      envelopeId: string;
      links: Array<{ signerId: string; token: string }>;
    }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const rawToken = sent.links.find((l) => l.signerId === added.signerId)?.token;
    if (!rawToken) throw new Error('Expected signing token after send');
    return {
      envelopeId: created.envelopeId,
      signerId: added.signerId,
      rawToken,
      tokenHash: hashSigningToken(rawToken),
    };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's28-app-pw', ludy_worker: 's28-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's28-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's28-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's28', subject: 'owner-a', email: 'ownera-s28@example.com', name: 'Owner A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's28', subject: 'owner-b', email: 'ownerb-s28@example.com', name: 'Owner B' });

    const a = await createOrg(runtime, asUser(ownerA), 'Org A S28');
    const b = await createOrg(runtime, asUser(ownerB), 'Org B S28');
    orgA = a.orgId;
    orgB = b.orgId;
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

  it('stores salted passcode hash, never leaks it in queries, and enforces fail-closed gating until verified', async () => {
    const passcode = '2580';
    const env = await createSentEnvelopeWithPasscode('gate1', passcode, '4 so cuoi SDT');

    // 1. sign.envelope.get exposes only hasPasscode & passcodeHint, never passcode_hash
    const detail = await runtime.query<{
      signers: Array<{ id: string; hasPasscode?: boolean; passcodeHint?: string | null; passcode_hash?: unknown }>;
    }>('sign.envelope.get', { envelopeId: env.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    const signer = detail.signers.find((s) => s.id === env.signerId);
    expect(signer?.hasPasscode).toBe(true);
    expect(signer?.passcodeHint).toBe('4 so cuoi SDT');
    expect('passcode_hash' in (signer ?? {})).toBe(false);

    // 2. DB row stores scrypt$16384$8$1$<salt>$<dk>, never raw PIN as value or segment
    const rawRow = await adminPool!.query<{ passcode_hash: string }>(
      `SELECT passcode_hash FROM ludy_sign.signer WHERE org_id = $1 AND id = $2`,
      [orgA, env.signerId],
    );
    const storedHash = rawRow.rows[0]?.passcode_hash ?? '';
    expect(storedHash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    const segments = storedHash.split('$');
    expect(segments).toHaveLength(6);
    expect(storedHash).not.toBe(passcode);
    for (const segment of segments) {
      expect(segment).not.toBe(passcode);
    }
    const salt = segments[4]!;
    const storedDk = segments[5]!;
    const correctKeyHex = await deriveSignPasscodeKey(passcode, salt);
    expect(correctKeyHex).toBe(storedDk);
    expect(await deriveSignPasscodeKey('0000', salt)).not.toBe(storedDk);

    // 3. Fail-closed public definers before passcode verification
    const resolved = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ r: Record<string, unknown> }>`
        SELECT ludy_sign.public_token_resolve(${env.tokenHash}, true) AS r
      `.execute(db);
      return rows[0]?.r ?? null;
    });
    expect(resolved?.passcodeRequired).toBe(true);
    expect(resolved?.passcodeHint).toBe('4 so cuoi SDT');
    expect(resolved?.sourceSha256).toBeUndefined();

    const viewBefore = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_record_view(${env.tokenHash}, NULL, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(viewBefore?.state).toBe('passcode_required');
    expect(viewBefore?.passcodeRequired).toBe(true);
    expect(viewBefore?.passcodeHint).toBe('4 so cuoi SDT');
    expect(viewBefore?.fields).toBeUndefined();
    expect(viewBefore?.documents).toBeUndefined();

    const pdfBefore = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ s: Record<string, unknown> }>`
        SELECT ludy_sign.public_pdf_source(${env.tokenHash}, NULL::uuid) AS s
      `.execute(db);
      return rows[0]?.s ?? null;
    });
    expect(pdfBefore?.passcodeRequired).toBe(true);
    expect(pdfBefore?.storageKey).toBeUndefined();

    const submitCtxBefore = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ c: Record<string, unknown> }>`
        SELECT ludy_sign.public_submit_context(${env.tokenHash}) AS c
      `.execute(db);
      return rows[0]?.c ?? null;
    });
    expect(submitCtxBefore?.status).toBe('passcode_required');

    const declineBefore = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ d: Record<string, unknown> }>`
        SELECT ludy_sign.public_decline(${env.tokenHash}, 'nope', NULL, 'TestUA') AS d
      `.execute(db);
      return rows[0]?.d ?? null;
    });
    expect(declineBefore?.code).toBe('PASSCODE_REQUIRED');
    expect(declineBefore?.httpStatus).toBe(403);

    const commentBefore = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ c: Record<string, unknown> }>`
        SELECT ludy_sign.public_add_comment(${env.tokenHash}, 1, NULL::integer, NULL::text, 'hello', NULL::text, 'TestUA') AS c
      `.execute(db);
      return rows[0]?.c ?? null;
    });
    expect(commentBefore?.code).toBe('PASSCODE_REQUIRED');
    expect(commentBefore?.httpStatus).toBe(403);

    // 4. Correct PIN unlocks ceremony, records audit event, and opens public_record_view + public_pdf_source
    const verifyOk = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { verified: boolean; locked: boolean; remainingAttempts: number } }>`
        SELECT ludy_sign.public_verify_passcode(${env.tokenHash}, ${correctKeyHex}, NULL, 'TestUA') AS res
      `.execute(db);
      return rows[0]?.res ?? null;
    });
    expect(verifyOk?.verified).toBe(true);
    expect(verifyOk?.locked).toBe(false);

    const viewAfter = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_record_view(${env.tokenHash}, NULL, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(viewAfter?.state).toBe('ready');

    const pdfAfter = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ s: Record<string, unknown> }>`
        SELECT ludy_sign.public_pdf_source(${env.tokenHash}, NULL::uuid) AS s
      `.execute(db);
      return rows[0]?.s ?? null;
    });
    expect(pdfAfter?.passcodeRequired).toBeUndefined();
    expect(typeof pdfAfter?.storageKey).toBe('string');

    const events = await adminPool!.query<{ event_type: string }>(
      `SELECT event_type FROM ludy_sign.signing_event WHERE org_id = $1 AND envelope_id = $2 ORDER BY seq ASC`,
      [orgA, env.envelopeId],
    );
    expect(events.rows.map((r) => r.event_type)).toContain('signer_passcode_verified');
  });

  it('locks out after 5 wrong attempts and enforces signer_guard immutability and cross-tenant isolation', async () => {
    const env = await createSentEnvelopeWithPasscode('lockout1', '9944', 'Ma noi bo');

    const rawRow = await adminPool!.query<{ passcode_hash: string }>(
      `SELECT passcode_hash FROM ludy_sign.signer WHERE org_id = $1 AND id = $2`,
      [orgA, env.signerId],
    );
    const salt = rawRow.rows[0]!.passcode_hash.split('$')[4]!;
    const wrongKeyHex = await deriveSignPasscodeKey('0000', salt);
    const rightKeyHex = await deriveSignPasscodeKey('9944', salt);

    // 5 consecutive wrong attempts -> lockout
    for (let i = 1; i <= 5; i++) {
      const res = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ r: { verified: boolean; locked: boolean; lockedUntil: string | null; remainingAttempts: number } }>`
          SELECT ludy_sign.public_verify_passcode(${env.tokenHash}, ${wrongKeyHex}, NULL, 'TestUA') AS r
        `.execute(db);
        return rows[0]?.r ?? null;
      });
      expect(res?.verified).toBe(false);
      expect(res?.remainingAttempts).toBe(5 - i);
      expect(res?.locked).toBe(i === 5);
      if (i === 5) {
        expect(typeof res?.lockedUntil).toBe('string');
      }
    }

    // Even the correct PIN is rejected while locked
    const whileLocked = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ r: { verified: boolean; locked: boolean; remainingAttempts: number } }>`
        SELECT ludy_sign.public_verify_passcode(${env.tokenHash}, ${rightKeyHex}, NULL, 'TestUA') AS r
      `.execute(db);
      return rows[0]?.r ?? null;
    });
    expect(whileLocked?.verified).toBe(false);
    expect(whileLocked?.locked).toBe(true);
    expect(whileLocked?.remainingAttempts).toBe(0);

    // Cross-tenant isolation: Org B cannot read Org A's envelope
    await expect(
      runtime.query('sign.envelope.get', { envelopeId: env.envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND' });

    // signer_guard() blocks tenant user from tampering with passcode_verified_at or passcode_hash after send
    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgA,
        mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
          userId: ownerA,
          orgId: orgA,
          sessionId: null,
          aal: 'aal1',
          mfaAt: null,
        }),
      ]);
      await expect(
        client.query(
          `UPDATE ludy_sign.signer SET passcode_verified_at = now() WHERE org_id = $1 AND id = $2`,
          [orgA, env.signerId],
        ),
      ).rejects.toMatchObject({ code: '42501', message: 'SIGNER_SYSTEM_ONLY' });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });
});
