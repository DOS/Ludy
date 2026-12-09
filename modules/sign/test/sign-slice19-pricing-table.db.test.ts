// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 19 (#7723):
//   - Interactive pricing_table field placement & schema validation (options_json)
//   - Public view returns pricing config + read-only depositPreview for formula deposits
//   - Server-side Decimal evaluation ignores tampered client prices/totals and recomputes from options_json
//   - Direct SQL bypass without server-computed computedPricingTables is rejected (422)
//   - Dynamic VietQR deposit + EMVCo payload automatically recalculated from pricing_table grandTotal
//   - Sealed PDF field builder renders server-computed summaryText
//   - Existing sign.ai.intake_check_source + buildDeterministicSignIntakeCheck summarize pricing_table with AI off
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { sql } from 'kysely';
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
import {
  evaluateSignFieldLogic,
  parseSignPricingTableComputed,
  type SignFieldAnswerInput,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import { Decimal, bankByCode } from '@ludy/l10n-vn';
import { buildDeterministicSignIntakeCheck } from '@ludy/agent';
import {
  buildPdfSealFields,
  buildVietQrEmvcoPayload,
  hashSigningToken,
  signAiCommands,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
  type SignIntakeCheckSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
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

const VALID_PNG_BASE64 = makePngBuffer().toString('base64');

const PRICING_CONFIG: SignPricingTableConfig = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'standard', name: 'Standard', description: 'Basic SME plan', unitPrice: '5000000', defaultSelected: true },
    { id: 'pro', name: 'Pro', description: 'Growth SME plan', unitPrice: '10000000' },
  ],
  addons: [
    { id: 'seo', name: 'SEO Audit', unitPrice: '2000000', allowQuantity: true, minQty: 0, maxQty: 5 },
  ],
};

function roleUrl(adminUrl: string, role: string, password: string): string {
  const u = new URL(adminUrl);
  u.username = role;
  u.password = password;
  return u.toString();
}

suite('eSign Slice 19 interactive pricing table DB & security tests (#7723)', () => {
  const dbName = `ludy_test_sign_s19_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const setupPool = createPool(base.toString());
    try {
      await setupPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await setupPool.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    adminPool = createPool(adminUrl);
    await migrate(adminPool, MIGRATIONS);

    const appPw = `app_${randomUUID().replace(/-/g, '')}`;
    const workerPw = `wrk_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminPool, {
      ludy_app: appPw,
      ludy_worker: workerPw,
    });

    appPool = createPool(roleUrl(adminUrl, 'ludy_app', appPw));
    workerPool = createPool(roleUrl(adminUrl, 'ludy_worker', workerPw));

    const secret = `ctx-secret-${randomUUID()}`;
    const manifests = [kernelManifest, signManifest];
    const commands = [...kernelCommands, ...signCommands, ...signAiCommands];
    const queries = [...kernelQueries, ...signQueries, ...signAiQueries];

    runtime = new Runtime({
      db: createDb(appPool),
      manifests,
      commands,
      queries,
      mintContextToken: (claims) => mintContextToken(secret, claims),
      role: 'ludy_app',
    });
    workerRuntime = new Runtime({
      db: createDb(workerPool),
      manifests,
      commands,
      queries,
      mintContextToken: (claims) => mintContextToken(secret, claims),
      role: 'ludy_worker',
    });

    const idA = await upsertIdentity(runtime, {
      email: 'owner-s19@example.com',
      displayName: 'Owner Slice 19',
    });
    userA = idA.userId;
    const createdOrg = await createOrg(runtime, {
      name: 'Cong ty TNHH Slice 19',
      slug: `s19-${Date.now()}`,
      ownerUserId: userA,
      modules: ['sign'],
    });
    orgA = createdOrg.orgId;

    await runtime.execute(
      'sign.deposit_profile.upsert',
      {
        bankCode: 'VCB',
        bankName: 'Vietcombank',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY TNHH SLICE 19',
        isDefault: true,
      },
      { actor: asUser(userA), orgId: orgA },
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const base = new URL(ADMIN);
      const cleanupPool = createPool(base.toString());
      try {
        await cleanupPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await cleanupPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await cleanupPool.end();
      }
    }
  });

  async function createInspectedEnvelope(title: string): Promise<string> {
    const fileBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
    const sha = sha256Hex(fileBytes);
    const generation = contentGeneration(fileBytes);
    const key = fileKey(orgA, 'sign_source', `${randomUUID()}.pdf`);

    const registered = await runtime.execute<{ fileId: string }>(
      'kernel.file.register',
      {
        source: 'sign_source',
        filename: 'proposal-s19.pdf',
        contentType: 'application/pdf',
        sizeBytes: fileBytes.byteLength,
        storageKey: key,
        generation,
        sha256: sha,
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        sourceFileId: registered.fileId,
        routingMode: 'parallel',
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

  it('recomputes pricing_table strictly from options_json, ignores tampered client prices, resolves dynamic VietQR deposit, seals PDF, and feeds Vy intake check', async () => {
    const envelopeId = await createInspectedEnvelope('Bao gia dich vu Slice 19');

    const { signerId } = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name: 'Tran Minh Khanh',
        email: 'khanh@example.com',
        roleLabel: 'Khach hang',
        signerRole: 'signer',
        routingOrder: 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(userA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId,
        fields: [
          {
            signerId,
            fieldKey: 'pkg_quote',
            fieldType: 'pricing_table',
            pageNumber: 1,
            xNorm: 0.08,
            yNorm: 0.2,
            wNorm: 0.6,
            hNorm: 0.2,
            label: 'Chon goi dich vu',
            required: true,
            options: PRICING_CONFIG,
          },
          {
            signerId,
            fieldKey: 'sig_main',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.6,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.1,
            label: 'Chu ky',
            required: true,
          },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );

    await runtime.execute(
      'sign.deposit.set',
      {
        envelopeId,
        amountMode: 'formula',
        formulaFieldKey: 'pkg_quote',
        depositPercent: 30,
        dueDays: 3,
        note: 'Coc 30% theo goi da chon',
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const sent = await runtime.execute<{ links: Array<{ signerId: string; rawToken: string }> }>(
      'sign.envelope.send',
      { envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const token = sent.links.find((l) => l.signerId === signerId)!.rawToken;
    const tokenHash = hashSigningToken(token);

    // 1. Public record view returns pricing options and read-only depositPreview
    const view = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_record_view(${tokenHash}, NULL, 'vitest') AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(view.state).toBe('ready');
    expect(view.depositPreview).toEqual({
      amountMode: 'formula',
      formulaFieldKey: 'pkg_quote',
      depositPercent: 30,
    });

    // 2. Load public_submit_context and verify options + formulaDeposit target are present
    const submitCtx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        ctx: {
          status: string;
          signerId: string;
          hasLogic: boolean;
          dependencyHash: string;
          dependencyValues: Record<string, { fieldType: string; valueText: string | null; valueChecked: boolean | null; filled: boolean }>;
          fields: Array<{
            id: string;
            fieldKey: string | null;
            fieldType: string;
            required: boolean;
            options: unknown;
            condition: unknown;
            formula: unknown;
          }>;
          formulaDeposit: {
            depositPercent: number;
            bankCode: string;
            accountNumber: string;
            memoToken: string;
            targetHash: string;
            targetField: { id: string; signerId: string; fieldType: string } | null;
          } | null;
        };
      }>`SELECT ludy_sign.public_submit_context(${tokenHash}) AS ctx`.execute(db);
      return rows[0]!.ctx;
    });
    expect(submitCtx.status).toBe('ready');
    expect(submitCtx.hasLogic).toBe(true);
    expect(submitCtx.formulaDeposit?.targetField?.fieldType).toBe('pricing_table');

    const pricingField = submitCtx.fields.find((f) => f.fieldType === 'pricing_table')!;
    const sigField = submitCtx.fields.find((f) => f.fieldType === 'signature')!;

    // 3. Direct SQL submit without computedPricingTables must be rejected (422)
    const directBypass = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: pricingField.id, valueText: '{"grandTotal":"1","summaryText":"Hacked"}' },
            { fieldId: sigField.id, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'vitest',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: submitCtx.dependencyHash,
            hiddenFieldIds: [],
            computedFormulas: {},
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]!.res;
    });
    expect(directBypass.status).toBe('error');
    expect(directBypass.code).toBe('SIGN_FIELD_REQUIRED');
    expect(directBypass.httpStatus).toBe(422);

    // 4. Tampered client selection (unitPrice: '1', grandTotal: '100') is strictly recomputed from server options_json
    const tamperedSelectionJson = JSON.stringify({
      packageId: 'pro',
      addons: { seo: 2 },
      unitPrice: '1',
      subtotal: '1',
      grandTotal: '100',
    });
    const answersById: Record<string, SignFieldAnswerInput> = {
      [pricingField.id]: { valueText: tamperedSelectionJson },
      [sigField.id]: { signaturePngBase64: VALID_PNG_BASE64 },
    };
    const evalRes = evaluateSignFieldLogic({
      fields: submitCtx.fields.map((f) => ({
        id: f.id,
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        required: f.required,
        options: f.options,
        condition: f.condition as never,
        formula: f.formula as never,
      })),
      answers: answersById,
      dependencyValues: submitCtx.dependencyValues,
      Decimal,
    });
    expect(evalRes.pricingTableErrors).toEqual({});
    const computedPricing = evalRes.computedPricingTables[pricingField.id]!;
    // Pro (10,000,000) + 2 x SEO (4,000,000) = 14,000,000; VAT 10% = 1,400,000; Grand Total = 15,400,000
    expect(computedPricing.subtotal).toBe('14000000');
    expect(computedPricing.vatAmount).toBe('1400000');
    expect(computedPricing.grandTotal).toBe('15400000');

    // Dynamic 30% VietQR deposit = 4,620,000 VND
    const fd = submitCtx.formulaDeposit!;
    const depositAmount = new Decimal(computedPricing.grandTotal)
      .times(fd.depositPercent)
      .div(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toFixed(0);
    expect(depositAmount).toBe('4620000');
    const emvcoPayload = buildVietQrEmvcoPayload({
      bankCode: fd.bankCode,
      accountNumber: fd.accountNumber,
      amount: depositAmount,
      memoToken: fd.memoToken,
      napasBin: bankByCode('VCB')?.napasBin ?? null,
    });
    expect(emvcoPayload).toContain('54074620000');

    // 5. Execute evaluated submit (client pricing_table entry stripped from p_fields)
    const submitResult = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        res: {
          status: string;
          completed: boolean;
          deposit?: { amount: string; emvcoPayload: string | null } | null;
        };
      }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: sigField.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          NULL,
          'vitest',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: submitCtx.dependencyHash,
            hiddenFieldIds: evalRes.hiddenFieldIds,
            computedFormulas: evalRes.computedFormulas,
            computedPricingTables: { [pricingField.id]: JSON.stringify(computedPricing) },
            formulaDeposit: {
              targetHash: fd.targetHash,
              amount: depositAmount,
              emvcoPayload,
            },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]!.res;
    });

    expect(submitResult.status).toBe('ok');
    expect(submitResult.completed).toBe(true);
    expect(submitResult.deposit?.amount).toBe('4620000');
    expect(submitResult.deposit?.emvcoPayload).toBe(emvcoPayload);

    // 6. Verify persisted value_text & PDF sealing render
    const detail = await runtime.query<{
      fields: Array<{
        id: string;
        fieldType: string;
        valueText: string | null;
        filledAt: string | null;
        pageNumber: number;
        xNorm: number;
        yNorm: number;
        wNorm: number;
        hNorm: number;
        required: boolean;
        fontSizePt: number | null;
      }>;
    }>('sign.envelope.get', { envelopeId }, { actor: asUser(userA), orgId: orgA });

    const persistedPricing = detail.fields.find((f) => f.id === pricingField.id)!;
    const parsedStored = parseSignPricingTableComputed(persistedPricing.valueText);
    expect(parsedStored?.grandTotal).toBe('15400000');

    const sealFields = buildPdfSealFields(1, [
      {
        id: persistedPricing.id,
        field_type: 'pricing_table',
        page_number: persistedPricing.pageNumber,
        x_norm: String(persistedPricing.xNorm),
        y_norm: String(persistedPricing.yNorm),
        w_norm: String(persistedPricing.wNorm),
        h_norm: String(persistedPricing.hNorm),
        required: persistedPricing.required,
        font_size_pt: persistedPricing.fontSizePt,
        value_text: persistedPricing.valueText,
        value_checked: null,
        signature_png_base64: null,
        filled_at: persistedPricing.filledAt ? new Date(persistedPricing.filledAt) : null,
      },
    ]);
    expect(sealFields).toHaveLength(1);
    expect(sealFields[0]!.type).toBe('text');
    expect((sealFields[0] as { text?: string }).text).toContain('15,400,000 VND');

    // 7. Verify existing sign.ai.intake_check_source + 100% AI-off deterministic fallback
    const intakeSource = await runtime.query<SignIntakeCheckSource>(
      'sign.ai.intake_check_source',
      { envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    const pricingIntakeVal = intakeSource.submittedValues.find((v) => v.value.startsWith('PRICING_TABLE:'));
    expect(pricingIntakeVal?.value).toContain('15,400,000 VND');

    const deterministicCheck = buildDeterministicSignIntakeCheck({
      mode: 'envelope',
      language: 'vi',
      title: intakeSource.title,
      submittedValues: intakeSource.submittedValues,
    });
    expect(deterministicCheck.proposedByAi).toBe(false);
    const pricingFinding = deterministicCheck.findings.find((f) => f.code === 'PRICING_TABLE_SUMMARY');
    expect(pricingFinding).toBeTruthy();
    expect(pricingFinding!.detail).toContain('15,400,000 VND');
  });
});
