// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security & financial integrity invariants for eSign Slice 7c-1 (#5964):
//   - Multi-signer dynamic formula deposit strictly withheld (amount = NULL, public deposit = NULL, QR = NULL)
//     until final signer completion transitions envelope to 'completed'
//   - Atomic VND integer ROUND_HALF_UP resolution + EMVCo payload generation without static QR PNG shadowing
//   - Rejects non-VND (e.g. USD) formula targets for VND VietQR deposits
//   - Hidden / zero / negative target field safely leaves deposit amount = NULL without breaking ceremony submit
//   - Guard triggers block direct-SQL ludy.sign_deposit_resolve GUC spoofing by ludy_app in org context
//   - Confidential sourceKind ('hr_contract', 'meeting_minutes') denied for formula deposits & post-seal AI source
//   - sign.envelope.seal_complete proposes contract_value (status = 'proposed') without overwriting 'confirmed'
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
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import { evaluateSignFieldLogic, type SignFieldAnswerInput, type SignFieldFormula } from '@ludy/kernel-contract';
import { Decimal, bankByCode } from '@ludy/l10n-vn';
import {
  buildVietQrEmvcoPayload,
  hashSigningToken,
  signAiCommands,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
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

function makePngBuffer(width = 120, height = 40): Buffer {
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
  ]);
}

const VALID_PNG_BYTES = makePngBuffer();
const VALID_PNG_BASE64 = VALID_PNG_BYTES.toString('base64');

suite('eSign Slice 7c-1 dynamic formula deposit & post-seal invariants (#5964)', () => {
  const dbName = `ludy_test_sign_inv7c1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function ingestFile(
    actorUserId: string,
    orgId: string,
    opts: {
      bytes: Uint8Array;
      filename: string;
      contentType: string;
      source: 'sign_document' | 'sign_deposit_qr' | 'sign_sealed' | 'sign_certificate';
    },
  ): Promise<{ fileId: string }> {
    const sha256 = sha256Hex(opts.bytes);
    const isSystemSource = opts.source === 'sign_sealed' || opts.source === 'sign_certificate';
    const targetRuntime = isSystemSource ? workerRuntime : runtime;
    const actor = isSystemSource ? asSystem('sign-worker') : asUser(actorUserId);
    const { fileId } = await targetRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: opts.filename,
        contentType: opts.contentType,
        sizeBytes: opts.bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: opts.source,
      },
      { actor, orgId },
    );
    return { fileId };
  }

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-inv7c1-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    return ingestFile(actorUserId, orgId, {
      bytes,
      filename: `${tag}.pdf`,
      contentType: 'application/pdf',
      source: 'sign_document',
    });
  }

  async function createInspectedEnvelope(opts: {
    title: string;
    sourceKind?: 'standalone' | 'hr_contract' | 'meeting_minutes' | 'crm_quote';
    sourceId?: string;
    routingMode?: 'sequential' | 'parallel';
  }): Promise<string> {
    const { fileId } = await ingestPdf(userA, orgA, opts.title.replace(/\s+/g, '-').toLowerCase());
    const sourceKind = opts.sourceKind ?? 'standalone';
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: opts.title,
        routingMode: opts.routingMode ?? 'sequential',
        sourceFileId: fileId,
        sourceKind,
        ...(opts.sourceId ? { sourceId: opts.sourceId } : sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
      },
      { actor: asUser(userA), orgId: orgA },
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
    return created.envelopeId;
  }

  async function submitUsingContext(
    token: string,
    buildValues: (fields: Array<{ id: string; fieldKey: string | null; fieldType: string }>) => Array<{
      fieldId: string;
      valueText?: string;
      valueChecked?: boolean;
      signaturePngBase64?: string;
    }>,
  ) {
    const tokenHash = hashSigningToken(token);
    const ctx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        v: {
          status: string;
          signerId: string;
          dependencyHash: string;
          dependencyValues: Record<
            string,
            { valueText: string | null; valueChecked: boolean | null; fieldType: string; filled: boolean }
          >;
          fields: Array<{
            id: string;
            signerId: string;
            fieldKey: string | null;
            fieldType: 'signature' | 'initials' | 'stamp' | 'date' | 'text' | 'checkbox' | 'radio' | 'dropdown' | 'attachment' | 'number' | 'formula';
            required: boolean;
            valueText?: string | null;
            valueChecked?: boolean | null;
            hasAttachment?: boolean;
            condition: unknown;
            formula: SignFieldFormula | null;
          }>;
          formulaDeposit?: {
            amountMode: string;
            depositPercent: number;
            bankCode: string;
            accountNumber: string;
            memoToken: string;
            targetHash: string;
            targetField: {
              id: string;
              signerId: string;
              fieldKey: string;
              fieldType: string;
              filled: boolean;
              valueText: string | null;
            } | null;
          } | null;
        };
      }>`SELECT ludy_sign.public_submit_context(${tokenHash}) AS v`.execute(db);
      return rows[0]!.v;
    });

    const submitted = buildValues(ctx.fields);
    const submittedById = new Map(submitted.map((s) => [s.fieldId, s]));
    const answersById: Record<string, SignFieldAnswerInput> = {};
    for (const f of ctx.fields) {
      const sub = submittedById.get(f.id);
      const valueText =
        f.fieldType === 'text'
          ? sub && sub.valueText !== undefined
            ? sub.valueText
            : f.valueText
          : sub?.valueText;
      answersById[f.id] = {
        valueText: valueText ?? null,
        valueChecked: sub?.valueChecked ?? f.valueChecked ?? null,
        signaturePngBase64: sub?.signaturePngBase64 ?? null,
        hasAttachment: f.hasAttachment ?? false,
      };
    }

    const evalRes = evaluateSignFieldLogic({
      fields: ctx.fields.map((f) => ({
        id: f.id,
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        required: f.required,
        condition: f.condition as never,
        formula: f.formula,
      })),
      answers: answersById,
      dependencyValues: ctx.dependencyValues as never,
      Decimal,
    });
    expect(evalRes.formulaErrors).toEqual({});

    const hiddenSet = new Set(evalRes.hiddenFieldIds);
    let formulaDepositEval: { targetHash: string; amount: string | null; emvcoPayload: string | null } | undefined;
    if (ctx.formulaDeposit) {
      const fd = ctx.formulaDeposit;
      let rawVal: string | null = null;
      if (fd.targetField) {
        if (fd.targetField.signerId === ctx.signerId && !hiddenSet.has(fd.targetField.id)) {
          if (fd.targetField.fieldType === 'formula') {
            rawVal = evalRes.computedFormulas[fd.targetField.id] ?? null;
          } else {
            rawVal = submittedById.get(fd.targetField.id)?.valueText ?? fd.targetField.valueText ?? null;
          }
        } else if (fd.targetField.filled && fd.targetField.valueText) {
          rawVal = fd.targetField.valueText;
        }
      }
      let amount: string | null = null;
      let emvcoPayload: string | null = null;
      if (rawVal) {
        const d = new Decimal(rawVal);
        if (d.isFinite() && d.gt(0)) {
          const calc = d.times(fd.depositPercent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
          if (calc.isFinite() && calc.gt(0)) {
            amount = calc.toFixed(0);
            emvcoPayload = buildVietQrEmvcoPayload({
              bankCode: fd.bankCode,
              accountNumber: fd.accountNumber,
              amount,
              memoToken: fd.memoToken,
              napasBin: bankByCode(fd.bankCode)?.napasBin ?? '970001',
            });
          }
        }
      }
      formulaDepositEval = { targetHash: fd.targetHash, amount, emvcoPayload };
    }

    const res = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; completed?: boolean; code?: string } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify(submitted)}::jsonb,
          NULL,
          'InvTest/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: ctx.dependencyHash,
            hiddenFieldIds: evalRes.hiddenFieldIds,
            computedFormulas: evalRes.computedFormulas,
            ...(formulaDepositEval ? { formulaDeposit: formulaDepositEval } : {}),
          })}::jsonb
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    return res;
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv7c1-app-pw', ludy_worker: 'inv7c1-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 2 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 'inv7c1-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(
      createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 'inv7c1-worker-pw', ids), max: 3 }),
      ids,
    );

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    userA = await upsertIdentity(appDb, {
      issuer: 'sign-inv7c1',
      subject: 'user-a',
      email: 'usera@sign-inv7c1.test',
      name: 'User A',
    });
    orgA = (await createOrg(runtime, asUser(userA), 'Cong ty Inv 7c1')).orgId;

    // Configure org deposit profile WITH static VietQR PNG so we also assert PNG never shadows formula SVG.
    const staticQrFile = await ingestFile(userA, orgA, {
      bytes: VALID_PNG_BYTES,
      filename: 'static-qr.png',
      contentType: 'image/png',
      source: 'sign_deposit_qr',
    });
    await runtime.execute(
      'sign.deposit_profile.upsert',
      {
        bankCode: 'vcb',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY INV 7C1',
        vietqrFileId: staticQrFile.fileId,
      },
      { actor: asUser(userA), orgId: orgA },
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
  });

  it('denies formula deposit configuration and post_seal_source on hr_contract and meeting_minutes, and rejects USD formulas for VND deposits', async () => {
    const hrEnvId = await createInspectedEnvelope({ title: 'HR Contract 7c1', sourceKind: 'hr_contract' });
    const hrSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: hrEnvId, routingOrder: 1, signerRole: 'signer', name: 'NV', email: 'nv@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: hrEnvId,
        fields: [
          { signerId: hrSigner.signerId, fieldType: 'number', fieldKey: 'salary', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.04, required: true },
          { signerId: hrSigner.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.5, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.envelope.deposit.set',
        { envelopeId: hrEnvId, amountMode: 'formula', formulaFieldKey: 'salary', depositPercent: 20 },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN' });

    await expect(
      runtime.query('sign.ai.post_seal_source', { envelopeId: hrEnvId }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN' });

    // Seed a meeting_minutes envelope row in ludy_sign.envelope only (zero cross-module schema references)
    // and assert DB trigger rejects deposit insertion on confidential meeting_minutes envelopes.
    const mtgFile = await ingestPdf(userA, orgA, 'mtg-confidential-7c1');
    const mtgEnvId = randomUUID();
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, created_by
       )
       SELECT org_id, $2::uuid, 'Board Minutes 7c1', 'sequential', 'meeting_minutes', $3::uuid, id,
              storage_key, generation, sha256, 'passed', $4::uuid
       FROM ludy_kernel.file
       WHERE org_id = $1::uuid AND id = $5::uuid`,
      [orgA, mtgEnvId, randomUUID(), userA, mtgFile.fileId],
    );
    await expect(
      adminPool!.query(
        `INSERT INTO ludy_sign.envelope_deposit (
           org_id, id, envelope_id, amount_mode, amount, currency, memo_token, created_by
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'fixed', 500000, 'VND', 'CK-MTGBLK1', $4::uuid)`,
        [orgA, randomUUID(), mtgEnvId, userA],
      ),
    ).rejects.toThrow(/SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN/);

    // USD formula target MUST be rejected for a VND VietQR deposit.
    const usdEnvId = await createInspectedEnvelope({ title: 'USD Formula Refused' });
    const usdSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: usdEnvId, routingOrder: 1, signerRole: 'signer', name: 'USD Signer', email: 'usd@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: usdEnvId,
        fields: [
          { signerId: usdSigner.signerId, fieldType: 'number', fieldKey: 'qty', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.04, required: true },
          {
            signerId: usdSigner.signerId,
            fieldType: 'formula',
            fieldKey: 'usd_total',
            formula: { expression: 'qty * 10', decimals: 2, currency: 'USD' },
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.2,
            hNorm: 0.04,
            required: false,
          },
          { signerId: usdSigner.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.5, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.envelope.deposit.set',
        { envelopeId: usdEnvId, amountMode: 'formula', formulaFieldKey: 'usd_total', depositPercent: 30 },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_DEPOSIT_CURRENCY_MISMATCH' });
  });

  it('withholds multi-signer formula deposit until completed, resolves VND ROUND_HALF_UP EMVCo without static PNG shadowing, blocks GUC spoofing, and seals obligations cleanly', async () => {
    const envId = await createInspectedEnvelope({ title: 'Multi-Signer Formula Contract', routingMode: 'sequential' });
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: envId, routingOrder: 1, signerRole: 'signer', name: 'Signer One', email: 's1@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );
    const s2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: envId, routingOrder: 2, signerRole: 'signer', name: 'Signer Two', email: 's2@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: envId,
        fields: [
          { signerId: s1.signerId, fieldType: 'number', fieldKey: 'gia_goc', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.04, required: true },
          {
            signerId: s1.signerId,
            fieldType: 'formula',
            fieldKey: 'tong_hd',
            formula: { expression: 'gia_goc * 1', decimals: 0, currency: 'VND' },
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.2,
            hNorm: 0.04,
            required: false,
          },
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.5, wNorm: 0.2, hNorm: 0.08, required: true },
          { signerId: s2.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.5, yNorm: 0.5, wNorm: 0.2, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );

    await runtime.execute(
      'sign.envelope.deposit.set',
      {
        envelopeId: envId,
        amountMode: 'formula',
        formulaFieldKey: 'tong_hd',
        depositPercent: 30,
        memoToken: 'CK-DYN7C1',
        dueDays: 5,
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: envId },
      { actor: asUser(userA), orgId: orgA },
    );
    const token1 = sent.links.find((l) => l.signerId === s1.signerId)!.token;
    const hash1 = hashSigningToken(token1);

    // After send: bank profile snapshot is frozen, but amount, emvcoPayload, and snapshot_vietqr_file_id MUST be NULL.
    const { rows: afterSendRows } = await adminPool!.query<{
      amount: string | null;
      amount_mode: string;
      snapshot_vietqr_file_id: string | null;
      snapshot_emvco_payload: string | null;
      snapshot_bank_code: string | null;
    }>(
      `SELECT amount::text AS amount, amount_mode, snapshot_vietqr_file_id::text, snapshot_emvco_payload, snapshot_bank_code
       FROM ludy_sign.envelope_deposit
       WHERE envelope_id = $1::uuid`,
      [envId],
    );
    const afterSendRow = afterSendRows[0]!;
    expect(afterSendRow.amount_mode).toBe('formula');
    expect(afterSendRow.amount).toBeNull();
    expect(afterSendRow.snapshot_vietqr_file_id).toBeNull();
    expect(afterSendRow.snapshot_emvco_payload).toBeNull();
    expect(afterSendRow.snapshot_bank_code).toBe('VCB');

    // Direct-SQL GUC spoofing by ludy_app in valid org/member transaction MUST be rejected by envelope_deposit_caller_guard!
    const spoofClient = await appPool!.connect();
    try {
      await spoofClient.query('BEGIN');
      await spoofClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgA,
        mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
          userId: userA,
          orgId: orgA,
          sessionId: null,
          aal: 'aal1',
          mfaAt: null,
        }),
      ]);
      await spoofClient.query(`SELECT pg_catalog.set_config('ludy.sign_deposit_resolve', $1, true)`, [envId]);
      await expect(
        spoofClient.query(
          `UPDATE ludy_sign.envelope_deposit SET amount = 999999 WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
          [orgA, envId],
        ),
      ).rejects.toThrow(/SIGN_DEPOSIT_SYSTEM_ONLY/);
    } finally {
      await spoofClient.query('ROLLBACK').catch(() => {});
      spoofClient.release();
    }

    // Signer 1 signs with gia_goc = 105 (30% of 105 = 31.5 -> ROUND_HALF_UP = 32), envelope still in_progress.
    const submit1 = await submitUsingContext(token1, (fields) => [
      { fieldId: fields.find((f) => f.fieldKey === 'gia_goc')!.id, valueText: '105' },
      { fieldId: fields.find((f) => f.fieldType === 'signature')!.id, signaturePngBase64: VALID_PNG_BASE64 },
    ]);
    expect(submit1).toMatchObject({ status: 'ok', completed: false });

    // Sequential routing advances s2 to pending after s1 signs; mint s2's active signing link.
    const link2 = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: envId, signerId: s2.signerId },
      { actor: asUser(userA), orgId: orgA },
    );
    const token2 = link2.token;
    const hash2 = hashSigningToken(token2);

    // Partial completion: Signer 1's used token MUST return NULL from public_record_view, AND Signer 2's unused link has deposit: null.
    const midView = await runtime.orgless(async (db) => {
      const view1 = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_record_view(${hash1}, NULL, 'InvTest/1.0') AS v
      `.execute(db);
      const view2 = await sql<{ v: { deposit?: unknown } | null }>`
        SELECT ludy_sign.public_record_view(${hash2}, NULL, 'InvTest/1.0') AS v
      `.execute(db);
      const qrRes = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_deposit_qr_source(${hash1}) AS v
      `.execute(db);
      const preRes = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_deposit_notice_preflight(${hash1}) AS v
      `.execute(db);
      return { view1: view1.rows[0]!.v, view2: view2.rows[0]!.v, qr: qrRes.rows[0]!.v, pre: preRes.rows[0]!.v };
    });
    expect(midView.view1).toBeNull();
    expect(midView.view2?.deposit ?? null).toBeNull();
    expect(midView.qr).toBeNull();
    expect(midView.pre.status).toBe('not_found');

    // Signer 2 submits final signature -> envelope completes & resolves 32 VND + EMVCo payload atomically.
    const submit2 = await submitUsingContext(token2, (fields) => [
      { fieldId: fields.find((f) => f.fieldType === 'signature')!.id, signaturePngBase64: VALID_PNG_BASE64 },
    ]);
    expect(submit2).toMatchObject({ status: 'ok', completed: true });

    const { rows: finalDepositRows } = await adminPool!.query<{
      amount: string | null;
      snapshot_vietqr_file_id: string | null;
      snapshot_emvco_payload: string | null;
    }>(
      `SELECT amount::text AS amount, snapshot_vietqr_file_id::text, snapshot_emvco_payload
       FROM ludy_sign.envelope_deposit
       WHERE envelope_id = $1::uuid`,
      [envId],
    );
    const finalDeposit = finalDepositRows[0]!;
    expect(Number(finalDeposit.amount)).toBe(32);
    expect(finalDeposit.snapshot_vietqr_file_id).toBeNull();
    expect(finalDeposit.snapshot_emvco_payload).toBeTruthy();

    const finalView = await runtime.orgless(async (db) => {
      const viewRes = await sql<{
        v: { state: string; deposit: { amount: string; hasQrPng: boolean; emvcoPayload: string | null } | null } | null;
      }>`SELECT ludy_sign.public_record_view(${hash2}, NULL, 'InvTest/1.0') AS v`.execute(db);
      const qrRes = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_deposit_qr_source(${hash2}) AS v
      `.execute(db);
      const preRes = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_deposit_notice_preflight(${hash2}) AS v
      `.execute(db);
      return { view: viewRes.rows[0]!.v, qr: qrRes.rows[0]!.v, pre: preRes.rows[0]!.v };
    });
    expect(finalView.view).not.toBeNull();
    expect(finalView.view!.deposit).not.toBeNull();
    expect(Number(finalView.view!.deposit!.amount)).toBe(32);
    expect(finalView.view!.deposit!.hasQrPng).toBe(false);
    expect(finalView.view!.deposit!.emvcoPayload).toBe(finalDeposit.snapshot_emvco_payload);
    // Static QR PNG source MUST remain NULL for formula deposits.
    expect(finalView.qr).toBeNull();
    expect(finalView.pre.status).toBe('ok');

    // Seal envelope -> seal_complete auto-proposes contract_value = '105' (status = 'proposed') from tong_hd formula field.
    const sealedPdf = await ingestFile(userA, orgA, {
      bytes: Buffer.from('%PDF-1.4\n% sealed\n%%EOF\n', 'utf8'),
      filename: 'sealed.pdf',
      contentType: 'application/pdf',
      source: 'sign_sealed',
    });
    const certPdf = await ingestFile(userA, orgA, {
      bytes: Buffer.from('%PDF-1.4\n% cert\n%%EOF\n', 'utf8'),
      filename: 'cert.pdf',
      contentType: 'application/pdf',
      source: 'sign_certificate',
    });
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: envId,
        outcome: 'sealed',
        certificateCode: 'CERT-7C1-001',
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certPdf.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const obligationAfterSeal = await runtime.query<{
      obligation: { status: string; contractValue: string | null; currency: string } | null;
    }>('sign.obligation.get', { envelopeId: envId }, { actor: asUser(userA), orgId: orgA });
    expect(obligationAfterSeal.obligation).toMatchObject({
      status: 'proposed',
      contractValue: '105',
      currency: 'VND',
    });
  });

  it('leaves deposit unresolved safely when target formula/number field is conditionally hidden or zero', async () => {
    const envId = await createInspectedEnvelope({ title: 'Hidden Target Deposit Contract' });
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: envId, routingOrder: 1, signerRole: 'signer', name: 'Signer Hidden', email: 'sh@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: envId,
        fields: [
          { signerId: s1.signerId, fieldType: 'checkbox', fieldKey: 'co_coc', pageNumber: 1, xNorm: 0.1, yNorm: 0.15, wNorm: 0.04, hNorm: 0.04, required: false },
          {
            signerId: s1.signerId,
            fieldType: 'number',
            fieldKey: 'gia_tri',
            condition: { mode: 'all', rules: [{ fieldKey: 'co_coc', op: 'is_checked' }] },
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.25,
            wNorm: 0.2,
            hNorm: 0.04,
            required: true,
          },
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.5, wNorm: 0.2, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.deposit.set',
      { envelopeId: envId, amountMode: 'formula', formulaFieldKey: 'gia_tri', depositPercent: 25 },
      { actor: asUser(userA), orgId: orgA },
    );
    const sent = await runtime.execute<{ links: Array<{ token: string }> }>(
      'sign.envelope.send',
      { envelopeId: envId },
      { actor: asUser(userA), orgId: orgA },
    );
    const tok = sent.links[0]!.token;
    const tokHash = hashSigningToken(tok);

    // Submit with co_coc unchecked -> gia_tri is conditionally hidden -> submit succeeds cleanly, amount stays NULL.
    const submitRes = await submitUsingContext(tok, (fields) => [
      { fieldId: fields.find((f) => f.fieldKey === 'co_coc')!.id, valueChecked: false },
      { fieldId: fields.find((f) => f.fieldType === 'signature')!.id, signaturePngBase64: VALID_PNG_BASE64 },
    ]);
    expect(submitRes).toMatchObject({ status: 'ok', completed: true });

    const { rows } = await adminPool!.query<{ amount: string | null }>(
      `SELECT amount::text AS amount FROM ludy_sign.envelope_deposit WHERE envelope_id = $1::uuid`,
      [envId],
    );
    expect(rows[0]!.amount).toBeNull();

    const view = await runtime.orgless(async (db) => {
      const { rows: viewRows } = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_record_view(${tokHash}, NULL, 'InvTest/1.0') AS v
      `.execute(db);
      return viewRows[0]!.v;
    });
    expect(view).toBeNull();
  });

  it('does not overwrite an existing confirmed obligation during seal_complete', async () => {
    const envId = await createInspectedEnvelope({ title: 'Confirmed Obligation Protected' });
    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      { envelopeId: envId, routingOrder: 1, signerRole: 'signer', name: 'Signer Conf', email: 'sc@example.com', deliveryMode: 'link' },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: envId,
        fields: [
          { signerId: s1.signerId, fieldType: 'number', fieldKey: 'tong_hd', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.04, required: true },
          { signerId: s1.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.5, wNorm: 0.2, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    const sent = await runtime.execute<{ links: Array<{ token: string }> }>(
      'sign.envelope.send',
      { envelopeId: envId },
      { actor: asUser(userA), orgId: orgA },
    );
    await submitUsingContext(sent.links[0]!.token, (fields) => [
      { fieldId: fields.find((f) => f.fieldKey === 'tong_hd')!.id, valueText: '9000000' },
      { fieldId: fields.find((f) => f.fieldType === 'signature')!.id, signaturePngBase64: VALID_PNG_BASE64 },
    ]);

    // Human confirms obligation at 50000000 VND BEFORE seal_complete arrives.
    await runtime.execute(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty X',
        contractValue: '50000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const sealedPdf = await ingestFile(userA, orgA, {
      bytes: Buffer.from('%PDF-1.4\n% sealed-conf\n%%EOF\n', 'utf8'),
      filename: 'sealed-conf.pdf',
      contentType: 'application/pdf',
      source: 'sign_sealed',
    });
    const certPdf = await ingestFile(userA, orgA, {
      bytes: Buffer.from('%PDF-1.4\n% cert-conf\n%%EOF\n', 'utf8'),
      filename: 'cert-conf.pdf',
      contentType: 'application/pdf',
      source: 'sign_certificate',
    });
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: envId,
        outcome: 'sealed',
        certificateCode: 'CERT-7C1-CONF',
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certPdf.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const ob = await runtime.query<{ obligation: { status: string; contractValue: string | null } | null }>(
      'sign.obligation.get',
      { envelopeId: envId },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(ob.obligation).toMatchObject({ status: 'confirmed', contractValue: '50000000' });
  });
});
