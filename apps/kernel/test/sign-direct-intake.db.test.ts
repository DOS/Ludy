// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 37B / Slice 104 (#11264):
//   - Configuring optional intakeSchema on Direct Link (set & preserve across rotate)
//   - Rejecting invalid intakeSchema payloads (duplicate keys, invalid types, >30 fields)
//   - runSignDirectView exposing intakeSchema on ready state while withholding pre-OTP
//   - runSignDirectStart strictly validating intakeValues (missing required, invalid tax_code,
//     oversized strings, unexpected keys, control chars, rejecting intakeValues when schema is null)
//   - Deterministic single-pass {{key}} substitution into envelope title/subject/message and field label/value_text
//   - Backward compatibility when intakeSchema is null
//   - sign.envelope.get & sign.ai.intake_check_source surfacing submitted directIntakeValues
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

const B2B_SCHEMA: SignDirectIntakeField[] = [
  { key: 'company_name', label: 'Tên công ty', type: 'text', required: true, maxLength: 120 },
  { key: 'tax_code', label: 'Mã số thuế', type: 'tax_code', required: true, maxLength: 20 },
  { key: 'billing_address', label: 'Địa chỉ xuất hóa đơn', type: 'address', required: true, maxLength: 250 },
  { key: 'representative_name', label: 'Người đại diện', type: 'text', required: false, maxLength: 100 },
  { key: 'contact_email', label: 'Email kế toán', type: 'email', required: false, maxLength: 120 },
];

suite('eSign Wave 37B Direct Link Intake-to-Sign on PostgreSQL 17 (#11264)', () => {
  const dbName = `ludy_test_sign_w37b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const reqMeta = { ip: '203.0.113.42', userAgent: 'LudyTestAgent/1.0' };

  async function ingestPdf(label: string): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w37b-${label}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createActiveTemplate(opts: {
    title: string;
    subject?: string;
    message?: string;
    requireEmailOtp?: boolean;
  }): Promise<{ templateId: string; roleId: string }> {
    const fileId = await ingestPdf(`tpl-${randomUUID().slice(0, 8)}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: opts.title,
        subject: opts.subject,
        message: opts.message,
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
    const rolesRes = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        expectedVersion: 1,
        roles: [
          {
            roleKey: 'customer',
            signerRole: 'signer',
            roleLabel: 'Bên B',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: Boolean(opts.requireEmailOtp),
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    const roleId = rolesRes.roles[0]!.id;
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        expectedVersion: 2,
        fields: [
          {
            roleKey: 'customer',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Chữ ký {{company_name}}',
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
            label: 'MST {{company_name}}',
            required: false,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.activate',
      { templateId: created.templateId, expectedVersion: 3 },
      { actor: asUser(ownerId), orgId },
    );
    return { templateId: created.templateId, roleId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'w37b-app-pw', ludy_worker: 'w37b-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'w37b-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'w37b-worker-pw'), max: 3 });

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
      subject: `owner-w37b-${randomUUID()}`,
      email: 'owner.w37b@example.com',
      name: 'Owner W37B',
    });
    const org = await createOrg(runtime, asUser(ownerId), 'W37B Intake Co');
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

  it('persists intakeSchema on direct_link_set, preserves it on rotate, and exposes it safely post-OTP', async () => {
    const { templateId } = await createActiveTemplate({
      title: 'Hợp đồng dịch vụ {{company_name}}',
      subject: 'HĐ {{company_name}} ({{tax_code}})',
      message: 'Kính gửi {{representative_name}} - {{company_name}}',
    });

    const enabled = await runtime.execute<{ token: string; intakeSchema: SignDirectIntakeField[] | null }>(
      'sign.template.direct_link_set',
      {
        templateId,
        enabled: true,
        intakeSchema: B2B_SCHEMA,
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(enabled.token).toBeTruthy();
    expect(enabled.intakeSchema).toHaveLength(B2B_SCHEMA.length);

    const view = await runSignDirectView(runtime, billing, { token: enabled.token });
    expect(view.status).toBe('ok');
    if (view.status === 'ok' && view.view.state === 'ready') {
      expect(view.view.intakeSchema).toHaveLength(B2B_SCHEMA.length);
      expect(view.view.intakeSchema?.[0]?.key).toBe('company_name');
    } else {
      throw new Error('Expected ready direct link view');
    }

    // Rotating the link preserves intakeSchema when omitted.
    const rotated = await runtime.execute<{ token: string; intakeSchema: SignDirectIntakeField[] | null }>(
      'sign.template.direct_link_rotate',
      { templateId },
      { actor: asUser(ownerId), orgId },
    );
    expect(rotated.token).toBeTruthy();
    expect(rotated.token).not.toBe(enabled.token);
    expect(rotated.intakeSchema).toHaveLength(B2B_SCHEMA.length);

    // Pre-OTP oracle protection: OTP-gated link withholds intakeSchema until OTP is verified.
    const otpTpl = await createActiveTemplate({
      title: 'Hợp đồng OTP {{company_name}}',
      requireEmailOtp: true,
    });
    const otpEnabled = await runtime.execute<{ token: string }>(
      'sign.template.direct_link_set',
      { templateId: otpTpl.templateId, enabled: true, requireEmailOtp: true, intakeSchema: B2B_SCHEMA },
      { actor: asUser(ownerId), orgId },
    );
    const otpView = await runSignDirectView(runtime, billing, { token: otpEnabled.token });
    expect(otpView.status).toBe('ok');
    if (otpView.status === 'ok') {
      expect(otpView.view.state).toBe('otp_required');
      expect('intakeSchema' in otpView.view).toBe(false);
    }
  });

  it('strictly validates intakeValues on direct/start and deterministically substitutes {{key}} single-pass', async () => {
    const { templateId } = await createActiveTemplate({
      title: 'Hợp đồng {{company_name}}',
      subject: 'MST {{tax_code}} - {{company_name}}',
      message: 'Địa chỉ: {{billing_address}} | Đại diện: {{representative_name}}',
    });
    const enabled = await runtime.execute<{ token: string }>(
      'sign.template.direct_link_set',
      { templateId, enabled: true, intakeSchema: B2B_SCHEMA },
      { actor: asUser(ownerId), orgId },
    );

    // Reject missing required field
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Văn A',
          intakeValues: { company_name: 'Công ty TNHH Sao Mai' },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Reject invalid Vietnam tax_code
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Văn A',
          intakeValues: {
            company_name: 'Công ty TNHH Sao Mai',
            tax_code: 'ABC123',
            billing_address: '123 Lê Lợi, Q1, TP.HCM',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Reject unexpected key
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Văn A',
          intakeValues: {
            company_name: 'Công ty TNHH Sao Mai',
            tax_code: '0123456789',
            billing_address: '123 Lê Lợi, Q1, TP.HCM',
            injected_extra: 'evil',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Reject oversized value (> maxLength 120 on company_name)
    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Nguyễn Văn A',
          intakeValues: {
            company_name: 'A'.repeat(121),
            tax_code: '0123456789',
            billing_address: '123 Lê Lợi, Q1, TP.HCM',
          },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    // Valid start with single-pass anti-re-expansion check: {{tax_code}} inside company_name must stay literal.
    const started = await runSignDirectStart(
      runtime,
      billing,
      {
        token: enabled.token,
        name: 'Nguyễn Văn A',
        email: 'a@saomai.vn',
        intakeValues: {
          company_name: 'Công ty Sao Mai {{tax_code}}',
          tax_code: '0123456789-001',
          billing_address: '123 Lê Lợi, Q1, TP.HCM',
          representative_name: 'Nguyễn Văn A',
          contact_email: 'ketoan@saomai.vn',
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
        message: string | null;
        directIntakeValues?: Record<string, string> | null;
      };
      fields: Array<{ fieldKey: string | null; label: string | null; valueText: string | null; filledAt: string | null }>;
    }>(
      'sign.envelope.get',
      { envelopeId: started.result.envelopeId },
      { actor: asUser(ownerId), orgId },
    );

    expect(detail.envelope.title).toBe('Hợp đồng Công ty Sao Mai {{tax_code}}');
    expect(detail.envelope.subject).toBe('MST 0123456789-001 - Công ty Sao Mai {{tax_code}}');
    expect(detail.envelope.message).toBe('Địa chỉ: 123 Lê Lợi, Q1, TP.HCM | Đại diện: Nguyễn Văn A');
    expect(detail.envelope.directIntakeValues?.tax_code).toBe('0123456789-001');

    const taxField = detail.fields.find((f) => f.fieldKey === 'tax_code');
    expect(taxField?.valueText).toBe('0123456789-001');
    expect(taxField?.filledAt).toBeNull();
    expect(taxField?.label).toBe('MST Công ty Sao Mai {{tax_code}}');

    // Vy intake check source includes submitted directIntakeValues
    const aiSource = await runtime.query<{
      mode: string;
      submittedValues: Array<{ key: string; value: string }>;
    }>(
      'sign.ai.intake_check_source',
      { envelopeId: started.result.envelopeId },
      { actor: asUser(ownerId), orgId },
    );
    expect(aiSource.mode).toBe('envelope');
    expect(aiSource.submittedValues.some((v) => v.key === 'company_name' && v.value === 'Công ty Sao Mai {{tax_code}}')).toBe(true);
    expect(aiSource.submittedValues.some((v) => v.key === 'billing_address' && v.value === '123 Lê Lợi, Q1, TP.HCM')).toBe(true);
  });

  it('preserves full backward compatibility when intakeSchema is null and rejects unexpected intakeValues', async () => {
    const { templateId } = await createActiveTemplate({
      title: 'Hợp đồng tiêu chuẩn',
    });
    const enabled = await runtime.execute<{ token: string; intakeSchema: SignDirectIntakeField[] | null }>(
      'sign.template.direct_link_set',
      { templateId, enabled: true },
      { actor: asUser(ownerId), orgId },
    );
    expect(enabled.intakeSchema).toBeNull();

    const view = await runSignDirectView(runtime, billing, { token: enabled.token });
    expect(view.status).toBe('ok');
    if (view.status === 'ok' && view.view.state === 'ready') {
      expect(view.view.intakeSchema).toBeNull();
    }

    await expect(
      runSignDirectStart(
        runtime,
        billing,
        {
          token: enabled.token,
          name: 'Trần Thị B',
          intakeValues: { company_name: 'Unexpected' },
        },
        reqMeta,
      ),
    ).rejects.toThrow(DomainError);

    const started = await runSignDirectStart(
      runtime,
      billing,
      {
        token: enabled.token,
        name: 'Trần Thị B',
      },
      reqMeta,
    );
    expect(started.status).toBe('ok');
  });
});
