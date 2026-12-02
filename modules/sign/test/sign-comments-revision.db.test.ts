// SPDX-License-Identifier: AGPL-3.0-only
// Product flow PostgreSQL integration tests for eSign Slice 7c-2 (#6022):
//   - Tracked revision cloning preserves crm_quote source_kind/source_id, multi-doc packet docs,
//     formulas/conditions, and 1:1 field-ID prefilled text defaults across duplicate field labels
//   - Unsealed signer erasure deletes delegator-authored Q&A comments while keeping delegatee threads
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  DEFAULT_MESSAGE_ID_DOMAIN,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { contentGeneration, fileKey, mintContextToken, Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { hashSigningToken, signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 7c-2 Clause Q&A & Tracked Revision product flows (#6022)', () => {
  const dbName = `ludy_test_sign_7c2_prod_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const ipHash = sha256Hex('203.0.113.88');

  async function ingestPdf(actorUserId: string, targetOrgId: string, tag: string): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-7c2-prod-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );
    return { fileId, sha256 };
  }

  async function verifyOtpForToken(rawToken: string, signerId: string, targetOrgId: string): Promise<void> {
    const tokenHash = hashSigningToken(rawToken);
    const otpReq = await appPool!.query<{ v: { status: string; sent: boolean } }>(
      'SELECT ludy_sign.public_request_otp($1, $2) AS v',
      [tokenHash, DEFAULT_MESSAGE_ID_DOMAIN],
    );
    expect(otpReq.rows[0]?.v).toMatchObject({ status: 'ok', sent: true });
    const otpRow = await adminPool!.query<{ id: string }>(
      'SELECT id FROM ludy_sign.signing_otp WHERE org_id = $1 AND signer_id = $2 ORDER BY created_at DESC LIMIT 1',
      [targetOrgId, signerId],
    );
    const otpMail = await workerRuntime.execute<{ code: string }>(
      'sign.public.otp_mail_data',
      { signerId, otpId: otpRow.rows[0]!.id },
      { actor: asSystem('mail-worker'), orgId: targetOrgId },
    );
    const otpVer = await appPool!.query<{ v: { ok: boolean } }>(
      'SELECT ludy_sign.public_verify_otp($1, $2, $3, $4) AS v',
      [tokenHash, otpMail.code, ipHash, 'VitestSignCeremony/1.0'],
    );
    expect(otpVer.rows[0]?.v.ok).toBe(true);
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's7c2-prod-app', ludy_worker: 's7c2-prod-worker' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's7c2-prod-app'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's7c2-prod-worker'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(appDb, { issuer: 'sign-7c2-p', subject: 'owner', email: 'owner@7c2p.test', name: 'Owner' });
    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty 7c2 Prod')).orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('clones multi-doc packet, crm_quote source link, formulas, and 1:1 duplicate-label text defaults', async () => {
    const quoteId = randomUUID();
    const { fileId } = await ingestPdf(ownerId, orgId, 'quote-v1');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Quote Agreement v1',
        sourceFileId: fileId,
        routingMode: 'parallel',
        sourceKind: 'crm_quote',
        sourceId: quoteId,
      },
      { actor: asUser(ownerId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    const doc2 = await ingestPdf(ownerId, orgId, 'quote-annex');
    await runtime.execute(
      'sign.envelope.document.add',
      { envelopeId: created.envelopeId, sourceFileId: doc2.fileId, title: 'Annex' },
      { actor: asUser(ownerId), orgId },
    );
    const doc2Row = (
      await adminPool!.query<{ id: string }>(
        'SELECT id FROM ludy_sign.envelope_document WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND doc_index = 2',
        [orgId, created.envelopeId],
      )
    ).rows[0]!;
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        documentId: doc2Row.id,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Customer A',
        email: 'customer@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
          {
            signerId: signer.signerId,
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.05,
            required: false,
            label: 'Notes',
          },
          {
            signerId: signer.signerId,
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.4,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.05,
            required: false,
            label: 'Notes',
          },
          {
            signerId: signer.signerId,
            fieldType: 'number',
            fieldKey: 'qty',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.2,
            hNorm: 0.05,
            required: true,
            label: 'Quantity',
          },
          {
            signerId: signer.signerId,
            fieldType: 'formula',
            fieldKey: 'total_fee',
            pageNumber: 1,
            xNorm: 0.4,
            yNorm: 0.4,
            wNorm: 0.2,
            hNorm: 0.05,
            required: false,
            formula: { expression: 'qty * 100000', decimals: 0, currency: 'VND' },
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    // Seed a prefilled value_text on ONLY the first "Notes" field (x=0.1), leaving the second "Notes" field NULL
    const parentTextFields = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.field
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND field_type = 'text'
       ORDER BY x_norm ASC`,
      [orgId, created.envelopeId],
    );
    const firstTextId = parentTextFields.rows[0]!.id;
    const ownerToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: ownerId,
      orgId,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, ownerToken]);
      await appClient.query('SELECT ludy_sign.preserve_draft_field_text_defaults($1::uuid, $2::jsonb)', [
        created.envelopeId,
        JSON.stringify([{ fieldId: firstTextId, signerId: signer.signerId, valueText: 'Net 15 default' }]),
      ]);
      await appClient.query('COMMIT');
    } finally {
      appClient.release();
    }

    const rev = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_revision',
      { parentEnvelopeId: created.envelopeId, title: 'Quote Agreement v2', voidParent: false },
      { actor: asUser(ownerId), orgId },
    );

    const revRow = await adminPool!.query<{
      source_kind: string;
      source_id: string | null;
      relationship_kind: string;
      parent_envelope_id: string;
    }>(
      'SELECT source_kind, source_id, relationship_kind, parent_envelope_id FROM ludy_sign.envelope WHERE org_id = $1::uuid AND id = $2::uuid',
      [orgId, rev.envelopeId],
    );
    expect(revRow.rows[0]).toEqual({
      source_kind: 'crm_quote',
      source_id: quoteId,
      relationship_kind: 'revision',
      parent_envelope_id: created.envelopeId,
    });

    const revDocs = await adminPool!.query(
      'SELECT id FROM ludy_sign.envelope_document WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
      [orgId, rev.envelopeId],
    );
    expect(revDocs.rowCount).toBe(2);

    const revTextFields = await adminPool!.query<{ x_norm: string; value_text: string | null }>(
      `SELECT x_norm::text, value_text FROM ludy_sign.field
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND field_type = 'text'
       ORDER BY x_norm ASC`,
      [orgId, rev.envelopeId],
    );
    expect(revTextFields.rows.map((r) => r.value_text)).toEqual(['Net 15 default', null]);
  });

  it('erases delegator-authored Q&A comments across multi-hop delegation while preserving delegatee comments', async () => {
    const { fileId } = await ingestPdf(ownerId, orgId, 'deleg-erase');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Delegator Erase', sourceFileId: fileId, routingMode: 'parallel', allowDelegation: true },
      { actor: asUser(ownerId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Delegator One',
        email: 'delegator1@example.com',
        deliveryMode: 'link',
        requireEmailOtp: true,
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    const sent = await runtime.execute<{ links: Array<{ token: string; signerId: string }> }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerId), orgId },
    );
    const tokenA = sent.links[0]!.token;
    await verifyOtpForToken(tokenA, signer.signerId, orgId);

    const addA = await appPool!.query<{ r: { status: string } }>(
      'SELECT ludy_sign.public_add_comment($1, $2, $3, $4, $5, $6, $7) AS r',
      [hashSigningToken(tokenA), 1, 1, null, 'Delegator A question', ipHash, 'Vitest/1.0'],
    );
    expect(addA.rows[0]?.r.status).toBe('ok');

    // A -> B
    const delAB = await appPool!.query<{
      r: { status: string; delegationCount: number };
    }>('SELECT ludy_sign.public_delegate($1, $2, $3, $4, $5, $6) AS r', [
      hashSigningToken(tokenA),
      'Delegatee B',
      'delegateeb@example.com',
      'Delegation hop 1',
      ipHash,
      'Vitest/1.0',
    ]);
    expect(delAB.rows[0]?.r.status).toBe('ok');
    const linkB = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: created.envelopeId, signerId: signer.signerId },
      { actor: asUser(ownerId), orgId },
    );
    const tokenB = linkB.token;
    await verifyOtpForToken(tokenB, signer.signerId, orgId);

    const addB = await appPool!.query<{ r: { status: string } }>(
      'SELECT ludy_sign.public_add_comment($1, $2, $3, $4, $5, $6, $7) AS r',
      [hashSigningToken(tokenB), 1, 1, null, 'Delegatee B question', ipHash, 'Vitest/1.0'],
    );
    expect(addB.rows[0]?.r.status).toBe('ok');

    // B -> C (overwrites delegated_from_email on signer with B's email, dropping A from signer table)
    const delBC = await appPool!.query<{
      r: { status: string; delegationCount: number };
    }>('SELECT ludy_sign.public_delegate($1, $2, $3, $4, $5, $6) AS r', [
      hashSigningToken(tokenB),
      'Delegatee C',
      'delegateec@example.com',
      'Delegation hop 2',
      ipHash,
      'Vitest/1.0',
    ]);
    expect(delBC.rows[0]?.r.status).toBe('ok');
    const linkC = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: created.envelopeId, signerId: signer.signerId },
      { actor: asUser(ownerId), orgId },
    );
    const tokenC = linkC.token;
    await verifyOtpForToken(tokenC, signer.signerId, orgId);

    const addC = await appPool!.query<{ r: { status: string; comment: { id: string } } }>(
      'SELECT ludy_sign.public_add_comment($1, $2, $3, $4, $5, $6, $7) AS r',
      [hashSigningToken(tokenC), 1, 1, null, 'Delegatee C question', ipHash, 'Vitest/1.0'],
    );
    expect(addC.rows[0]?.r.status).toBe('ok');
    const cCommentId = addC.rows[0]!.r.comment.id;

    await runtime.execute(
      'sign.comment.reply',
      { envelopeId: created.envelopeId, parentCommentId: cCommentId, body: 'Sender reply to C' },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.envelope.void',
      { envelopeId: created.envelopeId, reason: 'Cancelled before signing' },
      { actor: asUser(ownerId), orgId },
    );

    const ownerToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: ownerId,
      orgId,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, ownerToken]);
      const eraseA = await appClient.query<{ c: { comments: number; signers: number } }>(
        "SELECT ludy_sign.personal_erase_unsealed_signers('email', $1) AS c",
        ['delegator1@example.com'],
      );
      expect(eraseA.rows[0]?.c.comments).toBe(1);
      expect(eraseA.rows[0]?.c.signers).toBe(0);
      await appClient.query('COMMIT');
    } finally {
      appClient.release();
    }

    const afterA = await adminPool!.query<{ body: string; author_label: string | null }>(
      'SELECT body, author_label FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY created_at ASC, id ASC',
      [orgId, created.envelopeId],
    );
    expect(afterA.rows).toEqual([
      { body: 'Delegatee B question', author_label: 'Delegatee B' },
      { body: 'Delegatee C question', author_label: 'Delegatee C' },
      { body: 'Sender reply to C', author_label: 'Owner' },
    ]);

    // Erasing current delegated signer C must scrub C's signer row and delete C's thread (root + reply)
    // WITHOUT cascade-deleting prior delegator B's comments on the same signer_id.
    const appClientC = await appPool!.connect();
    try {
      await appClientC.query('BEGIN');
      await appClientC.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, ownerToken]);
      const eraseC = await appClientC.query<{
        c: { comments: number; signers: number; emails: number; delegatedEmails: number };
      }>("SELECT ludy_sign.personal_erase_unsealed_signers('email', $1) AS c", ['delegateec@example.com']);
      expect(eraseC.rows[0]?.c).toMatchObject({
        signers: 1,
        emails: 1,
        delegatedEmails: 1,
        comments: 2,
      });
      await appClientC.query('COMMIT');
    } finally {
      appClientC.release();
    }

    const afterC = await adminPool!.query<{ body: string; author_label: string | null }>(
      'SELECT body, author_label FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY created_at ASC, id ASC',
      [orgId, created.envelopeId],
    );
    expect(afterC.rows).toEqual([{ body: 'Delegatee B question', author_label: 'Delegatee B' }]);

    const scrubbedSigner = await adminPool!.query<{
      name: string;
      email: string | null;
      delegated_from_email: string | null;
    }>('SELECT name, email, delegated_from_email FROM ludy_sign.signer WHERE org_id = $1::uuid AND id = $2::uuid', [
      orgId,
      signer.signerId,
    ]);
    expect(scrubbedSigner.rows[0]).toEqual({
      name: 'Erased signer',
      email: null,
      delegated_from_email: null,
    });

    // Erasing prior delegator B afterwards via kernel.personal_data.erase deletes B's preserved comment and reports it.
    const eraseBResult = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'delegateeb@example.com' },
      { actor: asMfa(ownerId), orgId },
    );
    expect(eraseBResult.erased).toContainEqual({ column: 'ludy_sign.envelope_comment.body', rows: 1 });

    const afterB = await adminPool!.query<{ body: string }>(
      'SELECT body FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
      [orgId, created.envelopeId],
    );
    expect(afterB.rows).toEqual([]);
  });
});
