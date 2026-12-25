// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 53B / Slice 185 (#12994):
//   - Persisting grouped intakeSchema with section, cccd, dropdown (options), checkbox, and showWhen
//   - Rejecting invalid intake schemas at SQL validator level (dropdown without options, non-dropdown with options,
//     self-referencing showWhen, dangling showWhen, chained showWhen)
//   - Server-side public_direct_start evaluating showWhen, strictly stripping stale hidden conditional values
//     so they never leak into envelope_created or template placeholders, and validating cccd/dropdown/checkbox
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
import { DomainError, Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
} from '@ludy/mod-sign';
import { runSignDirectStart, runSignDirectView } from '../src/sign-direct-link.ts';
import type { SignDirectIntakeField } from '@ludy/kernel-contract';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const GROUPED_CONDITIONAL_SCHEMA: SignDirectIntakeField[] = [
  {
    key: 'party_type',
    label: 'Tư cách ký kết',
    type: 'dropdown',
    required: true,
    section: 'Tư cách ký kết',
    options: ['Công ty (MST)', 'Cá nhân (CCCD)'],
  },
  {
    key: 'company_name',
    label: 'Tên công ty',
    type: 'text',
    required: true,
    maxLength: 120,
    section: 'Thông tin công ty (B2B)',
    showWhen: { key: 'party_type', equals: 'Công ty (MST)' },
  },
  {
    key: 'tax_code',
    label: 'Mã số thuế',
    type: 'tax_code',
    required: true,
    maxLength: 20,
    section: 'Thông tin công ty (B2B)',
    showWhen: { key: 'party_type', equals: 'Công ty (MST)' },
  },
  {
    key: 'cccd_number',
    label: 'Số CCCD / CMND',
    type: 'cccd',
    required: true,
    maxLength: 12,
    section: 'Thông tin cá nhân / CTV',
    showWhen: { key: 'party_type', equals: 'Cá nhân (CCCD)' },
  },
  {
    key: 'bank_name',
    label: 'Ngân hàng',
    type: 'dropdown',
    required: true,
    section: 'Tài khoản ngân hàng thanh toán',
    options: ['Vietcombank', 'Techcombank', 'MB Bank'],
  },
  {
    key: 'confirm_terms',
    label: 'Tôi xác nhận thông tin là chính xác',
    type: 'checkbox',
    required: true,
    section: 'Xác nhận',
  },
];

suite('eSign Wave 53B Direct Link Intake Sections & Conditional showWhen on PostgreSQL 17 (#12994)', () => {
  const dbName = `ludy_test_sign_w53b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';

  const billing = { entitlements: async () => ['sign'] as readonly string[] };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const reqMeta = { ip: '203.0.113.53', userAgent: 'LudyTestAgent/1.0' };

  async function ingestPdf(label: string): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w53b-${label}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${label}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(ownerId), orgId },
    );
    return fileId;
  }

  async function createActiveTemplate(title: string): Promise<{ templateId: string }> {
    const fileId = await ingestPdf(`tpl-${randomUUID().slice(0, 8)}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title,
        subject: 'Bên B: {{company_name}} / {{cccd_number}}',
        sourceFileId: fileId,
      },
      { actor: asUser(ownerId), orgId },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asSystem('extract-worker'), orgId },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        roles: [
          {
            roleKey: 'customer',
            signerRole: 'signer',
            roleLabel: 'Bên B',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        fields: [
          {
            roleKey: 'customer',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Chữ ký',
            required: true,
          },
          {
            roleKey: 'customer',
            fieldKey: 'tax_code',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.5,
            wNorm: 0.3,
            hNorm: 0.05,
            label: 'MST',
            required: true,
          },
          {
            roleKey: 'customer',
            fieldKey: 'cccd_number',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.5,
            wNorm: 0.3,
            hNorm: 0.05,
            label: 'CCCD',
            required: true,
          },
          {
            roleKey: 'customer',
            fieldKey: 'extra_note',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.4,
            hNorm: 0.05,
            label: 'Ghi chú',
            required: false,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: created.templateId, status: 'active' },
      { actor: asUser(ownerId), orgId },
    );
    return { templateId: created.templateId };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await rootPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootPool.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w53b-app-pw', ludy_worker: 'w53b-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'w53b-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'w53b-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    ownerId = await upsertIdentity(appDb, {
      issuer: 'https://auth.example.com',
      subject: `owner-w53b-${randomUUID()}`,
      email: 'owner.w53b@example.com',
      name: 'Owner W53B',
    });
    const org = await createOrg(runtime, asUser(ownerId), 'W53B Sections Co');
    orgId = org.orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootPool.end();
    }
  });

  it('rejects malformed section/options/showWhen schemas in ludy_sign.is_valid_direct_intake_schema', async () => {
    const check = async (schema: unknown): Promise<boolean> => {
      const res = await adminPool!.query<{ ok: boolean }>(
        'SELECT ludy_sign.is_valid_direct_intake_schema($1::jsonb) AS ok',
        [JSON.stringify(schema)],
      );
      return Boolean(res.rows[0]?.ok);
    };

    expect(await check(GROUPED_CONDITIONAL_SCHEMA)).toBe(true);

    // Dropdown without options
    expect(
      await check([{ key: 'bank_name', label: 'Bank', type: 'dropdown', required: true }]),
    ).toBe(false);

    // Non-dropdown with options
    expect(
      await check([{ key: 'cccd', label: 'CCCD', type: 'cccd', required: true, options: ['A'] }]),
    ).toBe(false);

    // Self-referential showWhen
    expect(
      await check([
        {
          key: 'party_type',
          label: 'Party',
          type: 'dropdown',
          required: true,
          options: ['A', 'B'],
          showWhen: { key: 'party_type', equals: 'A' },
        },
      ]),
    ).toBe(false);

    // Dangling showWhen target
    expect(
      await check([
        {
          key: 'tax_code',
          label: 'MST',
          type: 'tax_code',
          required: true,
          showWhen: { key: 'nonexistent', equals: 'B2B' },
        },
      ]),
    ).toBe(false);

    // Chained conditional showWhen
    expect(
      await check([
        { key: 'a', label: 'A', type: 'text', required: true },
        { key: 'b', label: 'B', type: 'text', required: false, showWhen: { key: 'a', equals: '1' } },
        { key: 'c', label: 'C', type: 'text', required: false, showWhen: { key: 'b', equals: '2' } },
      ]),
    ).toBe(false);
  });

  it('validates cccd/dropdown/checkbox server-side and strips stale hidden conditional field values', async () => {
    const { templateId } = await createActiveTemplate('Hợp đồng CTV {{cccd_number}}');
    const enabled = await runtime.execute<{ token: string; intakeSchema: SignDirectIntakeField[] | null }>(
      'sign.template.direct_link_set',
      {
        templateId,
        enabled: true,
        intakeSchema: GROUPED_CONDITIONAL_SCHEMA,
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(enabled.intakeSchema).toHaveLength(GROUPED_CONDITIONAL_SCHEMA.length);

    const view = await runSignDirectView(runtime, billing, { token: enabled.token });
    expect(view.status).toBe('ok');
    if (view.status === 'ok' && view.view.state === 'ready') {
      expect(view.view.intakeSchema?.[1]?.section).toBe('Thông tin công ty (B2B)');
      expect(view.view.intakeSchema?.[1]?.showWhen).toEqual({
        key: 'party_type',
        equals: 'Công ty (MST)',
      });
    } else {
      throw new Error('Expected ready direct link view');
    }

    // Reject invalid CCCD (must be 9 or 12 digits)
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Thị C',
          intakeValues: {
            party_type: 'Cá nhân (CCCD)',
            cccd_number: '12345',
            bank_name: 'Vietcombank',
            confirm_terms: 'true',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Reject invalid dropdown option
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Thị C',
          intakeValues: {
            party_type: 'Cá nhân (CCCD)',
            cccd_number: '001090012345',
            bank_name: 'InvalidBank',
            confirm_terms: 'true',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Reject unchecked required checkbox
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Thị C',
          intakeValues: {
            party_type: 'Cá nhân (CCCD)',
            cccd_number: '001090012345',
            bank_name: 'Vietcombank',
            confirm_terms: 'false',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    const extraNoteFieldId =
      view.status === 'ok' && view.view.state === 'ready'
        ? view.view.formFields?.find((f) => f.fieldKey === 'extra_note')?.id
        : undefined;
    expect(extraNoteFieldId).toBeTruthy();

    // Valid Individual submission with STALE hidden B2B values AND non-empty fieldValues:
    // server must accept (hidden required B2B tax_code field is downgraded to required=false) AND strip stale B2B values!
    const started = await runSignDirectStart(
      runtime,
      billing,
      {
        token: enabled.token,
        name: 'Nguyễn Thị C',
        email: 'c@example.com',
        fieldValues: {
          [extraNoteFieldId!]: { valueText: 'Ký cá nhân' },
        },
        intakeValues: {
          party_type: 'Cá nhân (CCCD)',
          company_name: 'Stale Leaked Company',
          tax_code: '0123456789',
          cccd_number: '001090012345',
          bank_name: 'MB Bank',
          confirm_terms: 'true',
        },
      },
      reqMeta,
    );
    expect(started.status).toBe('ok');
    if (started.status !== 'ok') throw new Error('Expected ok start');

    const detail = await runtime.query<{
      envelope: {
        title: string;
        subject: string | null;
        directIntakeValues?: Record<string, string> | null;
      };
      fields: Array<{ fieldKey: string | null; required: boolean; valueText: string | null }>;
    }>(
      'sign.envelope.get',
      { envelopeId: started.result.envelopeId },
      { actor: asUser(ownerId), orgId },
    );

    expect(detail.envelope.title).toBe('Hợp đồng CTV 001090012345');
    // Stale company_name was stripped, so {{company_name}} stays unexpanded while {{cccd_number}} is substituted.
    expect(detail.envelope.subject).toBe('Bên B: {{company_name}} / 001090012345');
    expect(detail.envelope.directIntakeValues).toEqual({
      party_type: 'Cá nhân (CCCD)',
      cccd_number: '001090012345',
      bank_name: 'MB Bank',
      confirm_terms: 'true',
    });
    expect(detail.envelope.directIntakeValues?.company_name).toBeUndefined();
    expect(detail.envelope.directIntakeValues?.tax_code).toBeUndefined();

    // Hidden required tax_code field must be downgraded to required=false with valueText=null; visible cccd_number is populated.
    const taxField = detail.fields.find((f) => f.fieldKey === 'tax_code');
    expect(taxField?.required).toBe(false);
    expect(taxField?.valueText).toBeNull();
    const cccdField = detail.fields.find((f) => f.fieldKey === 'cccd_number');
    expect(cccdField?.required).toBe(true);
    expect(cccdField?.valueText).toBe('001090012345');
    expect(detail.fields.find((f) => f.fieldKey === 'extra_note')?.valueText).toBe('Ký cá nhân');
  });
});
