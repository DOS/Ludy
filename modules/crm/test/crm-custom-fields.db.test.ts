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
    const { partyId: contactId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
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
    expect(saved.values.find((v) => v.fieldId === fDec.id)?.value).toBe('12500.5');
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

    // Provenance guard: AI-originated write cannot silently overwrite a human-verified value,
    // and a same-value AI write preserves human_verified_at.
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
    const sameValAi = await exec<CrmCustomFieldValuesGetOutput>(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: contactId,
      source: 'ai_accepted',
      values: [{ fieldId: fText.id, value: 'F&B' }],
    });
    expect(sameValAi.values.find((v) => v.fieldId === fText.id)?.source).toBe('human');
    expect(sameValAi.values.find((v) => v.fieldId === fText.id)?.humanVerifiedAt).not.toBeNull();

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

    await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    const stages = await query<PipelineStage[]>(o, 'crm.stage.list', {});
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
    const zaloDeals = await query<{ items: Deal[] }>(o, 'crm.deal.list', {
      filters: {
        v: 1,
        all: [
          { field: `cf:${cfDealSource.id}`, op: 'is', value: 'zalo' },
          { field: `cf:${cfDealScore.id}`, op: 'gte', value: '8' },
        ],
      },
    });
    expect(zaloDeals.items.map((d) => d.title)).toEqual(['Deal Zalo']);

    const cfContactBudget = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Ngân sách CSV',
      fieldType: 'decimal',
    });

    // Stage and commit contact CSV import with custom fields (including an ambiguous decimal that must be reported in customFieldRejects).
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
      customFields: [
        { rowNo: 1, values: { [cfContactNote.id]: 'Hồ Chí Minh', [cfContactBudget.id]: '12.500,50' } },
        { rowNo: 2, values: { [cfContactBudget.id]: '1.500' } },
      ],
    });
    expect(committed.batch.createdRows).toBe(2);
    expect(committed.customFieldRejects).toEqual([{ rowNo: 2, fieldId: cfContactBudget.id, code: 'ambiguous_decimal' }]);

    const hcmContacts = await query<{ items: Array<{ name: string }> }>(o, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: `cf:${cfContactNote.id}`, op: 'contains', value: 'ho chi minh' }] },
    });
    expect(hcmContacts.items.map((c) => c.name)).toEqual(['Lê Nam']);

    const emptyContacts = await query<{ items: Array<{ name: string }> }>(o, 'crm.contact.list', {
      filters: {
        v: 1,
        all: [
          { field: 'kind', op: 'is', value: 'person' },
          { field: `cf:${cfContactNote.id}`, op: 'is_empty' },
        ],
      },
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

    await exec(o, 'kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, asUser(o.admin));
    const afterApprove = await query<CrmCustomFieldValuesGetOutput>(o, 'crm.custom_field.values_get', {
      entityType: 'deal',
      entityId: targetDealId,
    });
    const filled = afterApprove.values.find((v) => v.fieldId === cfDealNote.id);
    expect(filled?.value).toBe('Khách cần triển khai tháng 3');
    expect(filled?.source).toBe('ai_accepted');
    expect(filled?.humanVerifiedAt).toBeNull();

    // A follow-up proposal overwriting an existing unverified value shows `current -> new` in the inbox card.
    const updateProposal = await exec<{ proposalId: string }>(
      o,
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'deal',
          entityId: targetDealId,
          values: [{ fieldId: cfDealNote.id, value: 'Khách dời triển khai sang tháng 4', citation: 'Tin nhắn mới của khách' }],
        },
      },
      mcpActor,
    );
    const updateInbox = await query<{ engage: { about: Array<{ label: string; value: string }> } | null }>(
      o,
      'kernel.inbox.get',
      { id: updateProposal.proposalId },
      asUser(o.admin),
    );
    const updateLine = updateInbox.engage?.about.find((a) => a.label === 'customFieldUpdates')?.value ?? '';
    expect(updateLine).toContain('Khách cần triển khai tháng 3 -> Khách dời triển khai sang tháng 4');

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
      exec(o, 'kernel.proposal.approve', { id: verifiedProposal.proposalId, revision: 1 }, asUser(o.admin)),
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
    const { partyId: contactId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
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

    const found = await exec<{ matches: Array<{ table: string; count: number }> }>(o, 'kernel.personal_data.find', {
      value: 'hoa.pdpl@example.test',
    });
    expect(found.matches.some((m) => m.table === 'ludy_crm.custom_field_value' && m.count >= 1)).toBe(true);

    // A party holding custom field values cannot flip its kind (would orphan contact/company values and bypass PDPL erase).
    await expectDomainError(
      exec(o, 'kernel.party.update', {
        partyId: contactId,
        version: 1,
        name: 'Phạm Hoa',
        taxCode: null,
        address: null,
        email: 'hoa.pdpl@example.test',
        phone: null,
        kind: 'organization',
      }),
      'PARTY_KIND_LOCKED',
      409,
    );

    await exec(o, 'kernel.personal_data.erase', {
      value: 'hoa.pdpl@example.test',
    });

    const afterErase = await adminPool.query<{ field_id: string; text_value: string | null }>(
      'SELECT field_id::text, text_value FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, contactId],
    );
    // PII value must be deleted; non-PII value stays unless redaction matched.
    expect(afterErase.rows.some((r) => r.field_id === cfPii.id)).toBe(false);

    // org_purge cleans both custom_field_definition and custom_field_value cleanly under ludy_worker.
    const dayMs = 86_400_000;
    const cAdmin = await adminPool.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          o.orgId,
          new Date(Date.now() - 36 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await cAdmin.query('COMMIT');
    } finally {
      cAdmin.release();
    }
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 1 });
    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_crm.custom_field_definition']).toBe(2);
      expect(r.rows[0]?.counts.deleted['ludy_crm.custom_field_value']).toBe(1);
      await wc.query('COMMIT');
    } finally {
      wc.release();
      await workerPool.end();
    }
    const defsLeft = await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_crm.custom_field_definition WHERE org_id = $1', [o.orgId]);
    const valsLeft = await adminPool.query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1', [o.orgId]);
    expect(defsLeft.rows[0]?.c).toBe('0');
    expect(valsLeft.rows[0]?.c).toBe('0');
  });

  it('refuses custom field writes on deals with an erased party and serializes against concurrent erase and kind changes', async () => {
    const o = await createTestOrg();
    const cfContact = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Ghi chú nội bộ',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const cfDeal = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Thông tin hợp đồng',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const stages = await query<{ stages: PipelineStage[] }>(o, 'crm.pipeline.list', {});
    const stageId = stages.stages[0]!.id;

    // 1. Deal whose linked party has been erased must refuse new custom field values (409 PARTY_ERASED).
    const { partyId: erasedPartyId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyễn Văn Xóa',
      email: 'deal-erased@example.test',
    });
    const deal = await exec<Deal>(o, 'crm.deal.create', {
      title: 'Cơ hội gắn khách bị xóa',
      stageId,
      partyId: erasedPartyId,
    });
    await exec(o, 'kernel.personal_data.erase', { value: 'deal-erased@example.test' });
    await expectDomainError(
      exec(o, 'crm.custom_field.set_values', {
        entityType: 'deal',
        entityId: deal.id,
        values: [{ fieldId: cfDeal.id, value: 'Không được lưu sau khi xóa' }],
      }),
      'PARTY_ERASED',
      409,
    );

    // 2. Two-connection lock check: set_values blocks on party FOR SHARE while an erase UPDATE is uncommitted,
    // then sees erased_at IS NOT NULL once committed and fails with 404 PARTY_NOT_FOUND without inserting a row.
    const { partyId: raceEraseId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Thị Đua Xóa',
      email: 'race-erase@example.test',
    });
    const blockerErase = await adminPool.connect();
    let eraseTxOpen = false;
    try {
      await blockerErase.query('BEGIN');
      eraseTxOpen = true;
      await blockerErase.query(
        `UPDATE ludy_kernel.party SET erased_at = now(), name = 'Erased' WHERE org_id = $1 AND id = $2`,
        [o.orgId, raceEraseId],
      );
      let settled = false;
      const writeOutcome = exec(o, 'crm.custom_field.set_values', {
        entityType: 'contact',
        entityId: raceEraseId,
        values: [{ fieldId: cfContact.id, value: 'PII sau xóa' }],
      }).then(
        () => {
          settled = true;
          return { ok: true as const };
        },
        (error: unknown) => {
          settled = true;
          return { ok: false as const, error };
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settled).toBe(false);
      await blockerErase.query('COMMIT');
      eraseTxOpen = false;
      const res = await writeOutcome;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBeInstanceOf(DomainError);
        expect((res.error as DomainError).code).toBe('PARTY_NOT_FOUND');
        expect((res.error as DomainError).status).toBe(404);
      }
    } finally {
      if (eraseTxOpen) await blockerErase.query('ROLLBACK').catch(() => {});
      blockerErase.release();
    }
    const eraseRows = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, raceEraseId],
    );
    expect(eraseRows.rows[0]?.c).toBe('0');

    // 3. Two-connection lock check: set_values blocks on party FOR SHARE while a kind change is uncommitted,
    // then sees kind = 'organization' once committed and fails with 404 PARTY_NOT_FOUND without orphaning a row.
    const { partyId: raceKindId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Lê Đổi Loại',
      email: 'race-kind@example.test',
    });
    const blockerKind = await adminPool.connect();
    let kindTxOpen = false;
    try {
      await blockerKind.query('BEGIN');
      kindTxOpen = true;
      await blockerKind.query(
        `UPDATE ludy_kernel.party SET kind = 'organization' WHERE org_id = $1 AND id = $2`,
        [o.orgId, raceKindId],
      );
      let settled = false;
      const writeOutcome = exec(o, 'crm.custom_field.set_values', {
        entityType: 'contact',
        entityId: raceKindId,
        values: [{ fieldId: cfContact.id, value: 'Orphaned contact value' }],
      }).then(
        () => {
          settled = true;
          return { ok: true as const };
        },
        (error: unknown) => {
          settled = true;
          return { ok: false as const, error };
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settled).toBe(false);
      await blockerKind.query('COMMIT');
      kindTxOpen = false;
      const res = await writeOutcome;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBeInstanceOf(DomainError);
        expect((res.error as DomainError).code).toBe('PARTY_NOT_FOUND');
        expect((res.error as DomainError).status).toBe(404);
      }
    } finally {
      if (kindTxOpen) await blockerKind.query('ROLLBACK').catch(() => {});
      blockerKind.release();
    }
    const kindRows = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, raceKindId],
    );
    expect(kindRows.rows[0]?.c).toBe('0');
  });

  it('stages and commits 2000 contacts x 25 custom fields in sub-1MiB chunks', async () => {
    const o = await createTestOrg();
    const fieldIds: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const def = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
        entityType: 'contact',
        name: `Trường nhập ${i}`,
        fieldType: 'text',
      });
      fieldIds.push(def.id);
    }

    const ROW_COUNT = 2000;
    const rows = Array.from({ length: ROW_COUNT }, (_, idx) => ({
      kind: 'person',
      name: `Khách Nhập ${idx + 1}`,
      taxCode: null,
      email: `bulk-${idx + 1}@example.test`,
      phone: null,
      address: null,
    }));
    const staged = await exec<ImportPreview>(o, 'crm.import.stage', {
      filename: 'bulk-2000x25.csv',
      rows,
    });

    const CHUNK_BYTE_BUDGET = 400_000;
    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(JSON.stringify({ batchId: staged.batch.id, fieldIds, rows: [] })).byteLength;
    let chunk: Array<{ rowNo: number; values: string[] }> = [];
    let chunkBytes = headerBytes;
    let chunkCount = 0;

    const flushChunk = async () => {
      if (chunk.length === 0) return;
      const payload = { batchId: staged.batch.id, fieldIds, rows: chunk };
      expect(encoder.encode(JSON.stringify(payload)).byteLength).toBeLessThan(1024 * 1024);
      const res = await exec<{ batchId: string; stagedRows: number }>(o, 'crm.import.stage_custom_fields', payload);
      expect(res.stagedRows).toBe(chunk.length);
      chunkCount++;
      chunk = [];
      chunkBytes = headerBytes;
    };

    for (let rowNo = 1; rowNo <= ROW_COUNT; rowNo++) {
      const values = fieldIds.map((_, fIdx) => `v_${rowNo}_${fIdx + 1}`);
      const entry = { rowNo, values };
      const entryBytes = encoder.encode(JSON.stringify(entry)).byteLength + 1;
      if (chunk.length > 0 && chunkBytes + entryBytes > CHUNK_BYTE_BUDGET) {
        await flushChunk();
      }
      chunk.push(entry);
      chunkBytes += entryBytes;
    }
    await flushChunk();
    expect(chunkCount).toBeGreaterThanOrEqual(2);

    const committed = await exec<ImportCommitted>(o, 'crm.import.commit', {
      batchId: staged.batch.id,
      onDuplicate: 'skip',
      createCompanies: false,
    });
    expect(committed.batch.createdRows).toBe(ROW_COUNT);
    expect(committed.customFieldRejects ?? []).toEqual([]);

    const valueCount = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1',
      [o.orgId],
    );
    expect(valueCount.rows[0]?.c).toBe(String(ROW_COUNT * 25));

    const stagedLeft = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.import_row WHERE org_id = $1 AND batch_id = $2',
      [o.orgId, staged.batch.id],
    );
    expect(stagedLeft.rows[0]?.c).toBe('0');
  }, 60_000);

  it('erases PII custom fields and sweeps fill_approved proposals for a documented person matched only by a contact point', async () => {
    const o = await createTestOrg();
    const cfContactPii = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'CCCD khách hàng',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const cfDealPii = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Số tài khoản cá nhân',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const stages = await query<{ stages: PipelineStage[] }>(o, 'crm.pipeline.list', {});
    const stageId = stages.stages[0]!.id;

    // Create a person with NO email/phone/address on party, linked ONLY via contact_point,
    // and referenced on a purchase_document so PDPL erasure keeps the party row (documentedCpPartyIds) with erased_at NULL.
    const { partyId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyễn Văn Sổ Sách',
    });
    const deal = await exec<Deal>(o, 'crm.deal.create', {
      title: 'Cơ hội khách trên sổ sách',
      stageId,
      partyId,
    });
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: partyId,
      values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-001' }],
    });

    const contactPropId = randomUUID();
    const dealPropId = randomUUID();
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm)
         VALUES ($1, $2, 'email', 'doc-cp-only@example.test')`,
        [o.orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, 'C26TAA', '901', '2026-09-01', 100, 10, 110)`,
        [o.orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, title, payload, eligible_approvers, authors, status)
         VALUES ($1, $2, 'crm.custom_field.fill', 'crm.custom_field.fill_approved', 'Đề xuất điền trường tùy chỉnh', $3::jsonb, ARRAY[$4]::uuid[], '[]'::jsonb, 'pending'),
                ($1, $5, 'crm.custom_field.fill', 'crm.custom_field.fill_approved', 'Đề xuất điền trường tùy chỉnh', $6::jsonb, ARRAY[$4]::uuid[], '[]'::jsonb, 'pending')`,
        [
          o.orgId,
          contactPropId,
          JSON.stringify({
            entityType: 'contact',
            entityId: partyId,
            values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-002', citation: 'Mã hồ sơ mới SYNTH-ID-002' }],
          }),
          o.owner,
          dealPropId,
          JSON.stringify({
            entityType: 'deal',
            entityId: deal.id,
            values: [{ fieldId: cfDealPii.id, value: 'SYNTH-ACCT-001', citation: 'Mã tài khoản SYNTH-ACCT-001' }],
          }),
        ],
      );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      c.release();
    }

    await exec(o, 'kernel.personal_data.erase', { value: 'doc-cp-only@example.test' });

    // Party row stays kept for books (erased_at NULL), while PII custom field values and BOTH pending proposals are erased & rejected.
    const partyAfter = await adminPool.query<{ name: string; erased_at: Date | null }>(
      'SELECT name, erased_at FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [o.orgId, partyId],
    );
    expect(partyAfter.rows[0]?.name).toBe('Nguyễn Văn Sổ Sách');
    expect(partyAfter.rows[0]?.erased_at).toBeNull();

    const piiLeft = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, partyId],
    );
    expect(piiLeft.rows[0]?.c).toBe('0');

    const propsAfter = await adminPool.query<{ id: string; status: string; payload: unknown; decision_note: string | null }>(
      'SELECT id, status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
      [o.orgId, [contactPropId, dealPropId]],
    );
    expect(propsAfter.rows).toHaveLength(2);
    for (const row of propsAfter.rows) {
      expect(row.status).toBe('rejected');
      expect(row.payload).toEqual({ erased: true });
      expect(row.decision_note).toBe('party erased');
    }

    // Merged duplicate person: PII custom field values on the duplicate row are also found and erased when the kept party is erased.
    const { partyId: keptId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Khách Giữ',
      email: 'kept-merge@example.test',
    });
    const { partyId: dupId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Khách Trùng',
      email: 'dup-other@example.test',
    });
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: dupId,
      values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-003' }],
    });
    await exec(o, 'kernel.party.mark_duplicate', {
      partyId: dupId,
      keepId: keptId,
    });
    await exec(o, 'kernel.personal_data.erase', { value: 'kept-merge@example.test' });
    const dupPiiLeft = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, dupId],
    );
    expect(dupPiiLeft.rows[0]?.c).toBe('0');

    // Approved fill proposal on a contact that also holds a PII custom field must never persist raw values in
    // proposal.result or idempotency_key.response, and PDPL erasure clears proposal.payload and proposal.result.
    const cfContactInternal = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Nhóm ưu tiên',
      fieldType: 'text',
      dataClass: 'internal',
    });
    const { partyId: approvedPartyId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Phạm Khách Duyệt',
      email: 'approved-fill-erase@example.test',
    });
    const secretPiiMarker = 'PII-SECRET-DO-NOT-PERSIST-9988';
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: approvedPartyId,
      values: [{ fieldId: cfContactPii.id, value: secretPiiMarker }],
    });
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
    const proposedFill = await exec<{ proposalId: string }>(
      o,
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'contact',
          entityId: approvedPartyId,
          values: [{ fieldId: cfContactInternal.id, value: 'VIP', citation: 'Khách VIP' }],
        },
      },
      mcpActor,
    );
    const approveKey = randomUUID();
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposedFill.proposalId, revision: 1 },
      { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: approveKey },
    );

    const idemRow = await adminPool.query<{ response: unknown }>(
      'SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2',
      [o.orgId, approveKey],
    );
    expect(JSON.stringify(idemRow.rows[0]?.response ?? null)).not.toContain(secretPiiMarker);

    const propBeforeErase = await adminPool.query<{ result: unknown }>(
      'SELECT result FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
      [o.orgId, proposedFill.proposalId],
    );
    expect(JSON.stringify(propBeforeErase.rows[0]?.result ?? null)).not.toContain(secretPiiMarker);

    await exec(o, 'kernel.personal_data.erase', { value: 'approved-fill-erase@example.test' });
    const propAfterErase = await adminPool.query<{ payload: unknown; result: unknown }>(
      'SELECT payload, result FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
      [o.orgId, proposedFill.proposalId],
    );
    expect(propAfterErase.rows[0]?.payload).toEqual({ erased: true });
    expect(propAfterErase.rows[0]?.result).toBeNull();
  });
});
