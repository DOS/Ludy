// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign Slice 7b-2 (#5695):
//   - Server truth for formula fields: client formula values in p_fields are ignored in favor of p_server_eval
//   - Conditionally hidden fail-closed check: hiddenFieldIds cannot hide unconditional/signature fields
//   - Stale dependencyHash & missing p_server_eval fail closed on logic envelopes
//   - Backward-compatible 8-arg ludy_sign.public_submit passes plain envelopes and rejects logic envelopes
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  DEFAULT_MESSAGE_ID_DOMAIN,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { evaluateSignFieldLogic } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildPdfSealFields,
  buildPdfSealSigners,
  hashSigningToken,
  signCommands,
  signManifest,
  signQueries,
  type SignFieldForSeal,
  type SignSignerForSeal,
} from '../../src/index.ts';
import { resolveDbIdentifiers, roleUrl, setActiveRolePasswords, wrapPool } from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function makePngBase64(width = 120, height = 40): string {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    Buffer.from(data).copy(out, 8);
    let crc = 0xffffffff;
    for (const byte of out.subarray(4, 8 + data.length)) {
      crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawBytes = Buffer.alloc(height * (1 + width * 4), 0);
  const idat = chunk('IDAT', deflateSync(rawBytes));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    idat,
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const VALID_PNG_BASE64 = makePngBase64();

suite('eSign Slice 7b-2 server-truth formula & condition security invariants (#5695)', () => {
  const dbName = `ludy_test_sign_inv7b2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;

  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let userA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string): Promise<{ fileId: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-inv7b2-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
    return { fileId };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv7b2-app-pw', ludy_worker: 'inv7b2-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 2 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 'inv7b2-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(
      createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 'inv7b2-worker-pw', ids), max: 3 }),
      ids,
    );

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    userA = await upsertIdentity(appDb, {
      issuer: 'sign-inv7b2',
      subject: 'user-a',
      email: 'usera@sign-inv7b2.test',
      name: 'User A',
    });
    orgA = (await createOrg(runtime, asUser(userA), 'Cong ty Inv 7b2')).orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('ignores client-tampered formula values, blocks invalid hiddenFieldIds and stale dependencyHash, and enforces 8-arg compat rules', async () => {
    // 1. Plain envelope passes 8-arg public_submit
    const plainFile = await ingestPdf(userA, orgA, `plain-${randomUUID()}`);
    const plainEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Plain Legacy Envelope', sourceFileId: plainFile.fileId, routingMode: 'parallel' },
      { actor: asUser(userA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: plainEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const plainSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: plainEnv.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Plain Signer',
        email: 'plain@sign-inv7b2.test',
        deliveryMode: 'link',
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: plainEnv.envelopeId,
        fields: [
          {
            signerId: plainSigner.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    const plainDetail = await runtime.query<{ fields: Array<{ id: string }> }>(
      'sign.envelope.get',
      { envelopeId: plainEnv.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const plainSent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: plainEnv.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const plainToken = plainSent.links[0]!.token;

    const plainRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; completed: boolean } }>`
        SELECT ludy_sign.public_submit(
          ${hashSigningToken(plainToken)},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: plainDetail.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(plainRes).toMatchObject({ status: 'ok', completed: true });

    // 2. Logic envelope: rejects 8-arg public_submit, stale dependencyHash, invalid hiddenFieldIds, and stores server formula truth
    const logicFile = await ingestPdf(userA, orgA, `logic-${randomUUID()}`);
    const logicEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Logic Server Truth Envelope', sourceFileId: logicFile.fileId, routingMode: 'parallel' },
      { actor: asUser(userA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: logicEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const logicSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: logicEnv.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Logic Signer',
        email: 'logic@sign-inv7b2.test',
        deliveryMode: 'link',
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: logicEnv.envelopeId,
        fields: [
          {
            signerId: logicSigner.signerId,
            fieldType: 'number',
            fieldKey: 'so_tien',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.04,
            required: true,
          },
          {
            signerId: logicSigner.signerId,
            fieldType: 'checkbox',
            fieldKey: 'co_mst',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.04,
            hNorm: 0.04,
            required: false,
          },
          {
            signerId: logicSigner.signerId,
            fieldType: 'text',
            fieldKey: 'mst',
            condition: { mode: 'all', rules: [{ fieldKey: 'co_mst', op: 'is_checked' }] },
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.3,
            wNorm: 0.2,
            hNorm: 0.04,
            required: true,
          },
          {
            signerId: logicSigner.signerId,
            fieldType: 'attachment',
            fieldKey: 'tep_hoa_don',
            condition: { mode: 'all', rules: [{ fieldKey: 'co_mst', op: 'is_checked' }] },
            pageNumber: 1,
            xNorm: 0.45,
            yNorm: 0.3,
            wNorm: 0.2,
            hNorm: 0.04,
            label: 'Giay DKKD',
            required: true,
          },
          {
            signerId: logicSigner.signerId,
            fieldType: 'formula',
            fieldKey: 'tong_vat',
            formula: { expression: 'so_tien + VAT(so_tien, 10)', decimals: 0, currency: 'VND' },
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.2,
            hNorm: 0.04,
            required: false,
          },
          {
            signerId: logicSigner.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const logicFields = await runtime.query<{ fields: Array<{ id: string; fieldKey: string | null }> }>(
      'sign.envelope.get',
      { envelopeId: logicEnv.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );

    const fAmount = logicFields.fields.find((f) => f.fieldKey === 'so_tien')!.id;
    const fChk = logicFields.fields.find((f) => f.fieldKey === 'co_mst')!.id;
    const fMst = logicFields.fields.find((f) => f.fieldKey === 'mst')!.id;
    const fAtt = logicFields.fields.find((f) => f.fieldKey === 'tep_hoa_don')!.id;
    const fTotal = logicFields.fields.find((f) => f.fieldKey === 'tong_vat')!.id;
    const fSig = logicFields.fields.find((f) => f.fieldKey === 'chu_ky')!.id;

    const logicSent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: logicEnv.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const logicTokenHash = hashSigningToken(logicSent.links[0]!.token);

    // Upload an attachment into fAtt before unchecking co_mst; on submit with co_mst=false,
    // public_submit_evaluated must wipe all attachment_* columns and omit it from sealing.
    const attBytes = Uint8Array.from(Buffer.from('%PDF-1.4\n% hidden-att\n%%EOF\n', 'utf8'));
    const attSha = sha256Hex(attBytes);
    const attRecorded = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_record_attachment(
          ${logicTokenHash},
          ${fAtt}::uuid,
          'dkkd.pdf',
          'application/pdf',
          ${attBytes.byteLength}::integer,
          ${attSha},
          ${fileKey(orgA, attSha)},
          ${contentGeneration(attSha)},
          NULL,
          'InvTest/1.0'
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(attRecorded).toMatchObject({ status: 'ok' });

    // 2a. Legacy 8-arg call MUST fail closed on a logic envelope
    const legacyOnLogic = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code: string } }>`
        SELECT ludy_sign.public_submit(
          ${logicTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: fAmount, valueText: '1000000' },
            { fieldId: fSig, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(legacyOnLogic).toMatchObject({ status: 'error', code: 'SIGN_INVALID_FIELD' });

    const ctx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        v: {
          dependencyHash: string;
          dependencyValues: Record<string, { valueText: string | null; valueChecked: boolean | null; fieldType: string; filled: boolean }>;
          fields: Array<{
            id: string;
            fieldKey: string | null;
            fieldType: string;
            required: boolean;
            condition: unknown;
            formula: unknown;
          }>;
        };
      }>`SELECT ludy_sign.public_submit_context(${logicTokenHash}) AS v`.execute(db);
      return rows[0]!.v;
    });

    // 2b. Stale / mismatched dependencyHash MUST fail closed
    const staleRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code: string; httpStatus: number } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${logicTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: fAmount, valueText: '1000000' },
            { fieldId: fSig, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: '0'.repeat(64),
            hiddenFieldIds: [fMst],
            computedFormulas: { [fTotal]: '1100000' },
          })}::jsonb
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(staleRes).toMatchObject({ status: 'error', code: 'STALE_DEPENDENCY', httpStatus: 409 });

    // 2c. Trying to smuggle an unconditional field (chu_ky signature) into hiddenFieldIds MUST fail closed
    const badHiddenRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code: string } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${logicTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: fAmount, valueText: '1000000' }])}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: ctx.dependencyHash,
            hiddenFieldIds: [fSig],
            computedFormulas: { [fTotal]: '1100000' },
          })}::jsonb
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(badHiddenRes).toMatchObject({ status: 'error', code: 'SIGN_INVALID_FIELD' });

    // 2d. Valid submission: even if attacker passes tampered fTotal='999' & fMst='INJECTED' in p_fields,
    //     server_eval stores '1100000' on fTotal and clears fMst to NULL.
    const evalRes = evaluateSignFieldLogic({
      Decimal,
      fields: ctx.fields.map((f) => ({
        id: f.id,
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        required: f.required,
        condition: f.condition as never,
        formula: f.formula as never,
      })),
      answers: {
        [fAmount]: { valueText: '1000000' },
        [fChk]: { valueChecked: false },
        [fSig]: { signaturePngBase64: VALID_PNG_BASE64 },
      },
      dependencyValues: ctx.dependencyValues,
    });
    expect(evalRes.computedFormulas[fTotal]).toBe('1100000');

    const submitOk = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; completed: boolean } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${logicTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: fAmount, valueText: '1000000' },
            { fieldId: fChk, valueChecked: false },
            { fieldId: fMst, valueText: 'INJECTED-MST' },
            { fieldId: fTotal, valueText: '999' },
            { fieldId: fSig, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: ctx.dependencyHash,
            hiddenFieldIds: evalRes.hiddenFieldIds,
            computedFormulas: evalRes.computedFormulas,
          })}::jsonb
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(submitOk).toMatchObject({ status: 'ok', completed: true });

    const stored = await adminPool!.query<{
      id: string;
      value_text: string | null;
      filled_at: Date | null;
      attachment_file_id: string | null;
      attachment_filename: string | null;
      attachment_content_type: string | null;
      attachment_size_bytes: number | null;
      attachment_sha256: string | null;
    }>(
      'SELECT id, value_text, filled_at, attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256 FROM ludy_sign.field WHERE envelope_id = $1::uuid',
      [logicEnv.envelopeId],
    );
    const totalRow = stored.rows.find((r) => r.id === fTotal);
    const mstRow = stored.rows.find((r) => r.id === fMst);
    const attRow = stored.rows.find((r) => r.id === fAtt);
    expect(totalRow?.value_text).toBe('1100000');
    expect(totalRow?.filled_at).not.toBeNull();
    expect(mstRow?.value_text).toBeNull();
    expect(mstRow?.filled_at).toBeNull();
    expect(attRow?.attachment_file_id).toBeNull();
    expect(attRow?.attachment_filename).toBeNull();
    expect(attRow?.attachment_content_type).toBeNull();
    expect(attRow?.attachment_size_bytes).toBeNull();
    expect(attRow?.attachment_sha256).toBeNull();
    expect(attRow?.filled_at).toBeNull();

    const sealData = await workerRuntime.query<{
      signers: SignSignerForSeal[];
      fields: SignFieldForSeal[];
    } | null>(
      'sign.envelope.seal_job_data',
      { envelopeId: logicEnv.envelopeId },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(sealData).not.toBeNull();
    expect(buildPdfSealFields(1, sealData!.fields).some((f) => f.type === 'text' && f.text === 'INJECTED-MST')).toBe(false);
    expect(buildPdfSealSigners(sealData!.signers, sealData!.fields)[0]?.attachments).toBeUndefined();

    // 3. Re-querying public_submit_context on a used token returns { status: 'already_used' } (409 parity, not 404).
    const usedCtx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_submit_context(${logicTokenHash}) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(usedCtx).toEqual({ status: 'already_used' });

    // 4. Direct SQL CHECK constraint blocks reserved formula keywords as field_key (23514).
    await expect(
      adminPool!.query("UPDATE ludy_sign.field SET field_key = 'vat' WHERE id = $1::uuid", [fAmount]),
    ).rejects.toMatchObject({ code: '23514' });

    // 5. Pre-OTP oracle check: public_submit_context on an OTP-gated signer returns strictly { status: 'otp_required' }
    //    with NO fields, NO dependencyValues, and NO dependencyHash.
    const otpFile = await ingestPdf(userA, orgA, `otp-${randomUUID()}`);
    const otpEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'OTP Gate Context Check', sourceFileId: otpFile.fileId, routingMode: 'parallel' },
      { actor: asUser(userA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: otpEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const otpSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: otpEnv.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'OTP Signer',
        email: 'otp@sign-inv7b2.test',
        deliveryMode: 'link',
        requireEmailOtp: true,
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: otpEnv.envelopeId,
        fields: [
          {
            signerId: otpSigner.signerId,
            fieldType: 'number',
            fieldKey: 'so_tien',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.04,
            required: true,
          },
          {
            signerId: otpSigner.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    const otpSent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: otpEnv.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const otpTokenHash = hashSigningToken(otpSent.links[0]!.token);
    const preOtpCtx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_submit_context(${otpTokenHash}) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(preOtpCtx).toEqual({ status: 'otp_required' });
    expect(preOtpCtx).not.toHaveProperty('fields');
    expect(preOtpCtx).not.toHaveProperty('dependencyValues');
    expect(preOtpCtx).not.toHaveProperty('dependencyHash');
  });
});
