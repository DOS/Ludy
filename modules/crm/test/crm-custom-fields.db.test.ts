// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for CRM custom fields on Contacts, Companies, and Deals (#12122, Wave D2):
// - CRUD for custom field definitions (owner/admin only, 25-active cap, archive/restore frees slot, 6 types).
// - Typed values (text, number, decimal string, date, boolean, select), batch reads, and RBAC guards.
// - Provenance guard: human-verified values refuse silent AI overwrite (409 VERIFIED_VALUE_PROTECTED).
// - Saved View `cf:<uuid>` filtering on `crm.deals.list` and `crm.contacts.list`.
// - CSV import custom fields on `crm.deal.import_csv` and `crm.import.commit`.
// - MCP proposal twin `crm.custom_field.fill_approved` end-to-end (`kernel.inbox.get` + approve + verified refusal).
// - PDPL `data_class = 'pii'` subject find/erase and `ludy_kernel.org_purge` cleanup.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CrmCustomFieldDefinition,
  CrmCustomFieldValuesBatchOutput,
  CrmCustomFieldValuesGetOutput,
  Deal,
  DealImportCsvResult,
  ImportCommitted,
  ImportPreview,
  PipelineStage,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM custom fields on PostgreSQL (#12122)', () => {
  const dbName = `ludy_test_crm_custom_fields_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@crm-cf.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `CRM CF Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Lê Quản Trị');
    const member = await identity('member', 'Trần Nhân Viên');
    const viewer = await identity('viewer', 'Phạm Người Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    return { orgId, owner, admin, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const de = error as DomainError;
      expect(de.code).toBe(code);
      expect(de.status).toBe(status);
      return de;
    }
    throw new Error(`Expected DomainError ${code} (${status})`);
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    try {
      await rootPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await rootPool.end();
    }
  });

  it('enforces RBAC, 25-active-field cap, archive/restore slot reuse, and typed values with verified provenance guard', async () => {
    const o = await createTestOrg();

    // Member and viewer cannot create custom field definitions.
    await expectDomainError(
      exec(o, 'crm.custom_field.create', { entityType: 'contact', name: 'Ngành hàng', fieldType: 'text' }, asUser(o.member)),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      exec(o, 'crm.custom_field.create', { entityType: 'contact', name: 'Ngành hàng', fieldType: 'text' }, asUser(o.viewer)),
      'FORBIDDEN',
      403,
    );

    // Owner & admin can create across all 6 types.
    const fText = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Ngành hàng',
      fieldType: 'text',
    });
    expect(fText.key).toBe('nganh_hang');

    const fNum = await exec<CrmCustomFieldDefinition>(
      o,
      'crm.custom_field.create',
      { entityType: 'contact', name: 'Số nhân sự', fieldType: 'number' },
      asUser(o.admin),
    );
    const fDec = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Hạn mức tín dụng',
      fieldType: 'decimal',
    });
    const fDate = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Ngày gia hạn',
      fieldType: 'date',
    });
    const fBool = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Cần hóa đơn VAT',
      fieldType: 'boolean',
    });
    const fSelect = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Nguồn khách',
      fieldType: 'select',
      options: [
        { key: 'zalo_oa', label: 'Zalo OA', colorToken: 'blue' },
        { key: 'trien_lam', label: 'Triển lãm', colorToken: 'emerald' },
      ],
    });

    // Duplicate active key is refused.
    await expectDomainError(
      exec(o, 'crm.custom_field.create', { entityType: 'contact', name: 'Ngành hàng 2', key: 'nganh_hang', fieldType: 'text' }),
      'CUSTOM_FIELD_KEY_EXISTS',
      409,
    );

    // Fill up to 25 active fields on company to verify 25-active cap + archive frees slot.
    const companyFields: CrmCustomFieldDefinition[] = [];
    for (let i = 1; i <= 25; i++) {
      companyFields.push(
        await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
          entityType: 'company',
          name: `Trường ${i}`,
          key: `field_${i}`,
          fieldType: 'text',
        }),
      );
    }
    await expectDomainError(
      exec(o, 'crm.custom_field.create', { entityType: 'company', name: 'Trường 26', key: 'field_26', fieldType: 'text' }),
      'CUSTOM_FIELD_LIMIT_REACHED',
      409,
    );
    // Archiving one frees a slot.
    await exec(o, 'crm.custom_field.archive', { id: companyFields[0]!.id, archived: true });
    const f26 = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'company',
      name: 'Trường 26',
      key: 'field_26',
      fieldType: 'text',
    });
    expect(f26.key).toBe('field_26');
    // Unarchiving while at 25 active is refused.
    await expectDomainError(
      exec(o, 'crm.custom_field.archive', { id: companyFields[0]!.id, archived: false }),
      'CUSTOM_FIELD_LIMIT_REACHED',
      409,
    );

    // Create a contact and set all 6 field types as member.
    const { id: contactId } = await exec<{ id: string }>(o, 'crm.contact.create', {
      kind: 'person',
      name: 'Nguyễn Minh An',
      email: 'an@example.test',
    });

    // Viewer cannot write values.
    await expectDomainError(
      exec(
        o,
        'crm.custom_field.set_values',
        { entityType: 'contact', entityId: contactId, values: [{ fieldId: fText.id, value: 'F&B' }] },
        asUser(o.viewer),
      ),
      'FORBIDDEN',
      403,
    );

    const saved = await exec<CrmCustomFieldValuesGetOutput>(
      o,
      'crm.custom_field.set_values',
      {
        entityType: 'contact',
        entityId: contactId,
        source: 'human',
        values: [
          { fieldId: fText.id, value: 'F&B' },
          { fieldId: fNum.id, value: '45' },
          { fieldId: fDec.id, value: '12500.50' },
          { fieldId: fDate.id, value: '2027-03-15' },
          { fieldId: fBool.id, value: true },
          { fieldId: fSelect.id, value: 'zalo_oa' },
        ],
      },
      asUser(o.member),
    );
    expect(saved.values).toHaveLength(6);
    expect(saved.values.find((v) => v.fieldId === fDec.id)?.value).toBe('12500.50');
    expect(saved.values.find((v) => v.fieldId === fText.id)?.humanVerifiedAt).not.toBeNull();

    // Viewer can read values_get and values_batch.
    const batch = await query<CrmCustomFieldValuesBatchOutput>(
      o,
      'crm.custom_field.values_batch',
      { entityType: 'contact', entityIds: [contactId] },
      asUser(o.viewer),
    );
    expect(batch.byEntityId[contactId]?.[fSelect.id]).toBe('zalo_oa');
    expect(batch.byEntityId[contactId]?.[fBool.id]).toBe(true);

    // Provenance guard: AI-originated write cannot silently overwrite a human-verified value.
    await expectDomainError(
      exec(o, 'crm.custom_field.set_values', {
        entityType: 'contact',
        entityId: contactId,
        source: 'ai_accepted',
        values: [{ fieldId: fText.id, value: 'Bán lẻ' }],
      }),
      'VERIFIED_VALUE_PROTECTED',
      409,
    );

    // Explicit confirmOverwriteVerified: true allows controlled human-confirmed override.
    const overridden = await exec<CrmCustomFieldValuesGetOutput>(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: contactId,
      source: 'ai_accepted',
      confirmOverwriteVerified: true,
      values: [{ fieldId: fText.id, value: 'Bán lẻ' }],
    });
    expect(overridden.values.find((v) => v.fieldId === fText.id)?.value).toBe('Bán lẻ');
  });

  it('supports Saved View cf:<uuid> filtering on Deals and Contacts, CSV imports, and MCP proposal approval', async () => {
    const o = await createTestOrg();

    const cfDealSource = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Kênh bán',
      fieldType: 'select',
      options: [
        { key: 'zalo', label: 'Zalo OA', colorToken: 'blue' },
        { key: 'web', label: 'Website', colorToken: 'emerald' },
      ],
    });
    const cfDealScore = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Điểm ưu tiên',
      fieldType: 'decimal',
    });
    const cfContactNote = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Khu vực',
      fieldType: 'text',
    });

    const stages = await query<PipelineStage[]>(o, 'crm.pipeline.stages', {});
    const openStage = stages.find((s) => s.kind === 'open')!;

    // Import 2 deals via CSV with custom fields keyed by UUID.
    const dealImport = await exec<DealImportCsvResult>(o, 'crm.deal.import_csv', {
      rows: [
        {
          rowNo: 1,
          title: 'Deal Zalo',
          stageName: openStage.name,
          amount: '15000000',
          expectedClose: '2027-02-01',
          companyName: 'Công ty Zalo',
          contactName: 'Anh A',
          contactEmail: 'a@zalo.test',
          contactPhone: null,
          ownerName: null,
          customFields: { [cfDealSource.id]: 'Zalo OA', [cfDealScore.id]: '9.5' },
        },
        {
          rowNo: 2,
          title: 'Deal Web',
          stageName: openStage.name,
          amount: '10000000',
          expectedClose: '2027-02-10',
          companyName: 'Công ty Web',
          contactName: 'Chị B',
          contactEmail: 'b@web.test',
          contactPhone: null,
          ownerName: null,
          customFields: { [cfDealSource.id]: 'web', [cfDealScore.id]: '4.0' },
        },
      ],
      createMissingParties: true,
      skipDuplicates: true,
    });
    expect(dealImport.createdDeals).toBe(2);

    // Filter deals by cf:<uuid> select and decimal gte.
    const zaloDeals = await query<{ items: Deal[] }>(o, 'crm.deals.list', {
      filter: {
        all: [
          { field: `cf:${cfDealSource.id}`, op: 'is', value: 'zalo' },
          { field: `cf:${cfDealScore.id}`, op: 'gte', value: '8' },
        ],
      },
    });
    expect(zaloDeals.items.map((d) => d.title)).toEqual(['Deal Zalo']);

    // Stage and commit contact CSV import with custom fields.
    const staged = await exec<ImportPreview>(o, 'crm.import.stage', {
      filename: 'contacts.csv',
      rows: [
        { kind: 'person', name: 'Lê Nam', taxCode: null, email: 'nam@example.test', phone: null, address: null },
        { kind: 'person', name: 'Trần Bắc', taxCode: null, email: 'bac@example.test', phone: null, address: null },
      ],
    });
    const committed = await exec<ImportCommitted>(o, 'crm.import.commit', {
      batchId: staged.batch.id,
      onDuplicate: 'skip',
      createCompanies: false,
      customFields: [{ rowNo: 1, values: { [cfContactNote.id]: 'Hồ Chí Minh' } }],
    });
    expect(committed.batch.createdRows).toBe(2);

    const hcmContacts = await query<{ items: Array<{ name: string }> }>(o, 'crm.contacts.list', {
      filter: { all: [{ field: `cf:${cfContactNote.id}`, op: 'contains', value: 'ho chi minh' }] },
    });
    expect(hcmContacts.items.map((c) => c.name)).toEqual(['Lê Nam']);

    const emptyContacts = await query<{ items: Array<{ name: string }> }>(o, 'crm.contacts.list', {
      kind: 'person',
      filter: { all: [{ field: `cf:${cfContactNote.id}`, op: 'is_empty' }] },
    });
    expect(emptyContacts.items.some((c) => c.name === 'Trần Bắc')).toBe(true);
    expect(emptyContacts.items.some((c) => c.name === 'Lê Nam')).toBe(false);

    // MCP proposal twin crm.custom_field.fill_approved: propose via grant -> inspect inbox -> approve.
    const grantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [o.orgId, grantId, o.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    const targetDealId = dealImport.rows[1]!.dealId!;
    const cfDealNote = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Ghi chú triển khai',
      fieldType: 'text',
    });

    const proposed = await exec<{ proposalId: string; status: string }>(
      o,
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'deal',
          entityId: targetDealId,
          values: [{ fieldId: cfDealNote.id, value: 'Khách cần triển khai tháng 3', citation: 'Khách nhắn triển khai tháng 3' }],
          reason: 'Trích xuất từ hội thoại',
        },
      },
      mcpActor,
    );
    expect(proposed.status).toBe('pending');

    const inboxItem = await query<{ engage?: { about: Array<{ label: string; value: string }> } }>(
      o,
      'kernel.inbox.get',
      { id: proposed.proposalId },
    );
    expect(inboxItem.engage?.about.some((a) => a.label === 'customFieldTarget')).toBe(true);
    expect(inboxItem.engage?.about.some((a) => a.label === 'customFieldUpdates')).toBe(true);

    await exec(o, 'kernel.proposal.approve', { id: proposed.proposalId });
    const afterApprove = await query<CrmCustomFieldValuesGetOutput>(o, 'crm.custom_field.values_get', {
      entityType: 'deal',
      entityId: targetDealId,
    });
    const filled = afterApprove.values.find((v) => v.fieldId === cfDealNote.id);
    expect(filled?.value).toBe('Khách cần triển khai tháng 3');
    expect(filled?.source).toBe('ai_accepted');
    expect(filled?.humanVerifiedAt).toBeNull();

    // Proposal targeting an already human-verified field must fail approval with 409 VERIFIED_VALUE_PROTECTED.
    const verifiedProposal = await exec<{ proposalId: string }>(
      o,
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'deal',
          entityId: targetDealId,
          values: [{ fieldId: cfDealSource.id, value: 'zalo', citation: 'Khách bảo dùng Zalo' }],
        },
      },
      mcpActor,
    );
    await expectDomainError(
      exec(o, 'kernel.proposal.approve', { id: verifiedProposal.proposalId }),
      'VERIFIED_VALUE_PROTECTED',
      409,
    );
  });

  it('erases data_class = pii values on PDPL subject erase and purges both tables on org_purge', async () => {
    const o = await createTestOrg();
    const cfPii = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Số CCCD',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const cfInternal = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Nhóm khách',
      fieldType: 'text',
      dataClass: 'internal',
    });
    const { id: contactId } = await exec<{ id: string }>(o, 'crm.contact.create', {
      kind: 'person',
      name: 'Vũ Thị Hoa',
      email: 'hoa.pdpl@example.test',
    });
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: contactId,
      values: [
        { fieldId: cfPii.id, value: '079095001234' },
        { fieldId: cfInternal.id, value: 'SME' },
      ],
    });

    const found = await query<{ tables: Array<{ table: string; count: number }> }>(o, 'kernel.personal_data.find', {
      email: 'hoa.pdpl@example.test',
    });
    expect(found.tables.some((t) => t.table === 'ludy_crm.custom_field_value' && t.count >= 1)).toBe(true);

    await exec(o, 'kernel.personal_data.erase', {
      email: 'hoa.pdpl@example.test',
      reason: 'Yêu cầu xóa dữ liệu cá nhân PDPL',
    });

    const afterErase = await adminPool.query<{ field_id: string; text_value: string | null }>(
      'SELECT field_id::text, text_value FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, contactId],
    );
    // PII value must be deleted; non-PII value stays unless redaction matched.
    expect(afterErase.rows.some((r) => r.field_id === cfPii.id)).toBe(false);

    // org_purge cleans both custom_field_definition and custom_field_value cleanly.
    await adminPool.query('UPDATE ludy_kernel.tenant SET status = $2, purge_after = now() - interval \'1 day\' WHERE org_id = $1', [
      o.orgId,
      'pending_purge',
    ]);
    await adminPool.query('SELECT ludy_kernel.org_purge($1)', [o.orgId]);
    const defsLeft = await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_crm.custom_field_definition WHERE org_id = $1', [o.orgId]);
    const valsLeft = await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1', [o.orgId]);
    expect(defsLeft.rows[0]?.c).toBe('0');
    expect(valsLeft.rows[0]?.c).toBe('0');
  });
});
