// SPDX-License-Identifier: AGPL-3.0-only
// Database & security tests for Partner Pitch Deck & Company Profile Dossier (#9552 Slice 2b):
// - End-to-end crm.dossier.{access,create,list,get,request_research,apply_to_company} through Runtime.execute();
// - Verified_at protection on 1-click "Apply to Company card" (skips verified fields until explicitly confirmed);
// - Tier 2 MCP tools (crm.mcp.dossier_get + crm.dossier.attach_research) under sealed ludy.engage.write context;
// - Cross-org RLS isolation, REVOKE DELETE, viewer read-only refusal, and DB trigger immutability enforcement.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CRM_DOSSIER_REQUESTED_EVENT,
  type CrmCompanyDossier,
  type CrmDossierApplyToCompanyOutput,
  type CrmDossierAttachResearchOutput,
  type CrmDossierListOutput,
  type CrmMcpDossierGetOutput,
  type Deal,
  type PersonalDataErasure,
  type PersonalDataResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type CompanyDossierAccessResult, type CrmDossierWakeTargetsResult } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.company_dossier on PostgreSQL (#9552)', () => {
  const dbName = `ludy_test_crm_dossier_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const asMcp = (
    userId: string,
    grantId: string,
    scopes: readonly string[],
    kind: 'company' | 'member' = 'company',
  ): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Research Agent', scopes, kind },
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test-dossier',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@dossier.test`,
      name: `User ${name}`,
    });

  async function seedOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Dossier Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    const partyId = randomUUID();
    await adminPool.query(
      "INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'organization', 'Cong ty Doi tac A', 'user')",
      [orgId, partyId],
    );
    return { orgId, owner, member, viewer, partyId };
  }

  async function insertGrant(
    orgId: string,
    userId: string,
    scopes: string[],
    kind: 'company' | 'member' = 'company',
  ): Promise<string> {
    const id = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Research Agent', 'agent.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
      [orgId, id, userId, `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return id;
  }

  const sampleCreateInput = (partyId: string) => ({
    partyId,
    sourceFilename: 'partner-pitch-2026.pptx',
    status: 'ready' as const,
    deckClaims: {
      source: 'deterministic' as const,
      pagesRead: 3,
      totalPages: 3,
      truncated: false,
      detectedCompanyName: 'Cong ty Doi tac A',
      claims: [
        {
          page: 2,
          topic: 'revenue' as const,
          quote: 'Doanh thu nam 2026 dat 50 ty VND',
          basis: 'self_reported' as const,
          needsVerification: true,
        },
      ],
      identifiers: {
        taxCodes: [{ value: '0100109106', kind: 'enterprise' as const, page: 1 }], // mst-guard: allow synthetic checksum-valid enterprise MST for dossier DB test
        websites: [{ url: 'https://doitaca.vn', host: 'doitaca.vn', page: 1 }],
      },
    },
    publicVerified: {
      mst: {
        status: 'verified' as const,
        taxCode: '0100109106', // mst-guard: allow synthetic checksum-valid enterprise MST for dossier DB test
        legalName: 'CONG TY CO PHAN DOI TAC A',
        address: '123 Le Loi, Quan 1, TP Ho Chi Minh',
        operatingStatus: 'Dang hoat dong',
        riskLevel: 'ok' as const,
        source: 'casso',
        checkedAt: '2026-12-17T00:00:00.000Z',
      },
      website: {
        status: 'reachable' as const,
        normalizedUrl: 'https://doitaca.vn/',
        domain: 'doitaca.vn',
        httpStatus: 200,
        title: 'Doi tac A',
        siteName: 'Doi tac A',
        description: 'Giai phap cong nghe B2B',
        logoUrl: null,
        probedAt: '2026-12-17T00:00:00.000Z',
      },
      mcpResearch: [],
    },
    unverifiedAndQuestions: {
      gaps: [
        {
          code: 'revenue_unverified' as const,
          topic: 'revenue' as const,
          reason: 'Doanh thu tu khai trong tai lieu, chua co xac minh cong khai.',
        },
      ],
      questions: [
        {
          topic: 'revenue' as const,
          text: 'Anh/chi co the chia se co cau doanh thu theo nhom khach hang khong?',
        },
      ],
      smeDisclosure: 'Doanh nghiep chua niem yet tai Viet Nam khong cong bo cong khai doanh thu.',
    },
    requestExternalResearch: true,
  });

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 2 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...crmQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...crmQueries],
    });
  }, 180_000);

  afterAll(async () => {
    if (!ADMIN) return;
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    const rootPool = createPool({ connectionString: ADMIN, max: 2 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('creates, lists, emits zero-PII wake event, and protects verified_at on 1-click apply', async () => {
    const { orgId, owner, viewer, partyId } = await seedOrg();

    // Viewer cannot create a dossier.
    await expect(
      rt.execute('crm.dossier.create', sampleCreateInput(partyId), { actor: asUser(viewer), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const createdRef = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      sampleCreateInput(partyId),
      { actor: asUser(owner), orgId },
    );
    const created = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: createdRef.id },
      { actor: asUser(owner), orgId },
    );
    expect(created.partyId).toBe(partyId);
    expect(created.status).toBe('ready');
    expect(created.deckClaims.claims).toHaveLength(1);
    expect(created.publicVerified.mst?.status).toBe('verified');

    // Outbox event crm.dossier_requested carries zero PII (only dossierId + requestedOn).
    const events = (
      await adminPool.query<{ type: string; payload: Record<string, unknown> }>(
        `SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2`,
        [orgId, CRM_DOSSIER_REQUESTED_EVENT],
      )
    ).rows;
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0]!.payload).sort()).toEqual(['dossierId', 'requestedOn']);
    expect(events[0]!.payload.dossierId).toBe(created.id);

    // Viewer can read/list dossiers in the same org.
    const listed = await rt.query<CrmDossierListOutput>(
      'crm.dossier.list',
      { partyId, limit: 10 },
      { actor: asUser(viewer), orgId },
    );
    expect(listed.items.map((i) => i.id)).toEqual([created.id]);

    // 1-click apply fills unverified empty fields on the Company card.
    const applied1 = await rt.execute<CrmDossierApplyToCompanyOutput>(
      'crm.dossier.apply_to_company',
      { dossierId: created.id, partyId, fields: ['tax_code', 'website', 'address'] },
      { actor: asUser(owner), orgId },
    );
    expect(applied1.appliedFields.sort()).toEqual(['address', 'tax_code', 'website']);
    expect(applied1.skippedVerifiedFields).toEqual([]);

    // Mark the party human-verified and alter address; apply without confirmOverwriteVerified must skip it.
    await adminPool.query(
      `UPDATE ludy_kernel.party SET verified_at = now(), address = 'Dia chi da xac minh boi nguoi' WHERE org_id = $1 AND id = $2`,
      [orgId, partyId],
    );
    const applied2 = await rt.execute<CrmDossierApplyToCompanyOutput>(
      'crm.dossier.apply_to_company',
      { dossierId: created.id, partyId, fields: ['address'], confirmOverwriteVerified: false },
      { actor: asUser(owner), orgId },
    );
    expect(applied2.appliedFields).toEqual([]);
    expect(applied2.skippedVerifiedFields).toEqual(['address']);

    // Explicit overwrite confirmation updates the verified field cleanly.
    const applied3 = await rt.execute<CrmDossierApplyToCompanyOutput>(
      'crm.dossier.apply_to_company',
      { dossierId: created.id, partyId, fields: ['address'], confirmOverwriteVerified: true },
      { actor: asUser(owner), orgId },
    );
    expect(applied3.appliedFields).toEqual(['address']);
    expect(applied3.skippedVerifiedFields).toEqual([]);

    // When a company already has a different locked MST (unverified), apply_to_company skips tax_code cleanly and still applies website without rolling back.
    const otherCompany = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Cong ty Co MST San', taxCode: '0300588569' }, // mst-guard: allow synthetic checksum-valid enterprise MST for locked-MST apply test
      { actor: asUser(owner), orgId },
    );
    const otherDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      sampleCreateInput(otherCompany.partyId),
      { actor: asUser(owner), orgId },
    );
    const partialApplied = await rt.execute<CrmDossierApplyToCompanyOutput>(
      'crm.dossier.apply_to_company',
      { dossierId: otherDossier.id, partyId: otherCompany.partyId, fields: ['tax_code', 'website'], confirmOverwriteVerified: true },
      { actor: asUser(owner), orgId },
    );
    expect(partialApplied.appliedFields).toEqual(['website']);
    expect(partialApplied.skippedVerifiedFields).toEqual(['tax_code']);

    // Applying a dossier to an unrelated company or to a person party is refused.
    await expect(
      rt.execute(
        'crm.dossier.apply_to_company',
        { dossierId: created.id, partyId: otherCompany.partyId, fields: ['website'], confirmOverwriteVerified: false },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_TARGET_MISMATCH' });

    const person = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Van Khach' },
      { actor: asUser(owner), orgId },
    );
    await expect(
      rt.execute(
        'crm.dossier.apply_to_company',
        { dossierId: created.id, partyId: person.partyId, fields: ['website'], confirmOverwriteVerified: false },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_TARGET_NOT_COMPANY' });
  });

  it('attaches tainted cited MCP research under ludy.engage.write and enforces cross-org & scope isolation', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();

    const dossierA = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      sampleCreateInput(orgA.partyId),
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const engageGrantA = await insertGrant(orgA.orgId, orgA.owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const readOnlyGrantA = await insertGrant(orgA.orgId, orgA.owner, ['ludy.read'], 'company');
    const memberGrantA = await insertGrant(orgA.orgId, orgA.owner, ['ludy.member.read'], 'member');
    const engageGrantB = await insertGrant(orgB.orgId, orgB.owner, ['ludy.read', 'ludy.engage.write'], 'company');

    // MCP read succeeds for company grant with ludy.engage.write and returns tainted: true summary.
    const mcpRead = await rt.query<CrmMcpDossierGetOutput>(
      'crm.mcp.dossier_get',
      { dossierId: dossierA.id },
      { actor: asMcp(orgA.owner, engageGrantA, ['ludy.read', 'ludy.engage.write']), orgId: orgA.orgId },
    );
    expect(mcpRead).toMatchObject({
      dossierId: dossierA.id,
      taxCodes: ['0100109106'], // mst-guard: allow synthetic checksum-valid enterprise MST for dossier DB test
      websites: ['https://doitaca.vn'],
      verifiedLegalName: 'CONG TY CO PHAN DOI TAC A',
      verifiedDomain: 'doitaca.vn',
      unverifiedGapCodes: ['revenue_unverified'],
      attachedResearchCount: 0,
      tainted: true,
    });

    // Read-only grant, member-bound grant, and browser session are refused crm.mcp.dossier_get.
    await expect(
      rt.query('crm.mcp.dossier_get', { dossierId: dossierA.id }, { actor: asMcp(orgA.owner, readOnlyGrantA, ['ludy.read']), orgId: orgA.orgId }),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      rt.query('crm.mcp.dossier_get', { dossierId: dossierA.id }, { actor: asMcp(orgA.owner, memberGrantA, ['ludy.member.read'], 'member'), orgId: orgA.orgId }),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      rt.query('crm.mcp.dossier_get', { dossierId: dossierA.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId }),
    ).rejects.toBeInstanceOf(DomainError);

    // MCP write attaches cited public research with tainted: true & actorOrigin: 'mcp'.
    const attached = await rt.execute<CrmDossierAttachResearchOutput>(
      'crm.dossier.attach_research',
      {
        dossierId: dossierA.id,
        findings: [
          {
            category: 'press',
            title: 'Doi tac A mo rong thi truong phia Nam',
            summary: 'Thong cao bao chi cong khai ve viec mo chi nhanh moi tai TP.HCM.',
            sourceUrl: 'https://vnexpress.net/doi-tac-a-mo-rong-123456.html',
            sourceName: 'VnExpress',
            publishedOn: '2026-11-20',
          },
        ],
      },
      { actor: asMcp(orgA.owner, engageGrantA, ['ludy.read', 'ludy.engage.write']), orgId: orgA.orgId },
    );
    expect(attached).toEqual({
      dossierId: dossierA.id,
      attachedCount: 1,
      totalResearchCount: 1,
      tainted: true,
      actorOrigin: 'mcp',
    });

    const refreshed = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: dossierA.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(refreshed.publicVerified.mcpResearch).toHaveLength(1);
    expect(refreshed.publicVerified.mcpResearch[0]).toMatchObject({
      category: 'press',
      sourceUrl: 'https://vnexpress.net/doi-tac-a-mo-rong-123456.html',
      actorOrigin: 'mcp',
      grantId: engageGrantA,
      tainted: true,
    });
    // Prior MST & website facts remain intact.
    expect(refreshed.publicVerified.mst?.taxCode).toBe('0100109106'); // mst-guard: allow synthetic checksum-valid enterprise MST for dossier DB test
    expect(refreshed.publicVerified.website?.domain).toBe('doitaca.vn');

    // Cross-org isolation: Org B cannot read or attach research to Org A's dossier.
    await expect(
      rt.query('crm.dossier.get', { dossierId: dossierA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'DOSSIER_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.dossier.attach_research',
        {
          dossierId: dossierA.id,
          findings: [
            {
              category: 'press',
              title: 'Cross org attempt',
              summary: 'Should fail',
              sourceUrl: 'https://cafef.vn/cross-org.chn',
              sourceName: 'CafeF',
            },
          ],
        },
        { actor: asMcp(orgB.owner, engageGrantB, ['ludy.read', 'ludy.engage.write']), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_NOT_FOUND', status: 404 });

    // Private/SSRF sourceUrl refused.
    await expect(
      rt.execute(
        'crm.dossier.attach_research',
        {
          dossierId: dossierA.id,
          findings: [
            {
              category: 'press',
              title: 'SSRF attempt',
              summary: 'Should fail',
              sourceUrl: 'https://127.0.0.1/internal',
              sourceName: 'Internal',
            },
          ],
        },
        { actor: asMcp(orgA.owner, engageGrantA, ['ludy.read', 'ludy.engage.write']), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_SOURCE_URL_INVALID', status: 422 });
  });

  it('finds and erases partner dossiers reached through person-linked deals under kernel.personal_data.* (#9552)', async () => {
    const { orgId, owner, viewer, partyId: companyId } = await seedOrg();
    const personWithCompanyEmail = `pdpl-co-${randomUUID().slice(0, 6)}@dossier.test`;
    const personSoloPhone = '0912345678';

    const personWithCompany = await rt.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Dai Dien', email: personWithCompanyEmail },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'kernel.party.set_company',
      { partyId: personWithCompany.partyId, companyId, version: personWithCompany.version },
      { actor: asUser(owner), orgId },
    );
    const personSolo = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Ca Nhan', phone: personSoloPhone },
      { actor: asUser(owner), orgId },
    );

    const dealWithCompanyPerson = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: personWithCompany.partyId, title: 'Hop dong doi tac co cong ty', amount: '15000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    const dealWithSoloPerson = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: personSolo.partyId, title: 'Hop dong doi tac ca nhan', amount: '9000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );

    const baseInput = sampleCreateInput(companyId);
    const { partyId: _ignoredPartyId, ...dealOnlyFields } = baseInput;

    // Upload via person-linked deals: creation rewrites party_id to companyId (or null) while retaining deal_id.
    const companyDealDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: dealWithCompanyPerson.id, sourceFilename: 'deal-person-company-deck.pdf' },
      { actor: asUser(owner), orgId },
    );
    const soloDealDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: dealWithSoloPerson.id, sourceFilename: 'deal-person-solo-deck.pdf' },
      { actor: asUser(owner), orgId },
    );
    // Control dossier attached directly to the company (not to either person's deal) must remain intact.
    const companyOnlyDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...baseInput, sourceFilename: 'company-only-deck.pdf' },
      { actor: asUser(owner), orgId },
    );

    const storedCompanyDeal = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: companyDealDossier.id },
      { actor: asUser(viewer), orgId },
    );
    expect(storedCompanyDeal.partyId).toBe(companyId);
    expect(storedCompanyDeal.dealId).toBe(dealWithCompanyPerson.id);

    const storedSoloDeal = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: soloDealDossier.id },
      { actor: asUser(viewer), orgId },
    );
    expect(storedSoloDeal.partyId).toBeNull();
    expect(storedSoloDeal.dealId).toBe(dealWithSoloPerson.id);

    // Finder discovers both deal-linked dossiers by the person's email/phone without matching the company-only dossier.
    const foundByEmail = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: personWithCompanyEmail },
      { actor: asUser(owner), orgId },
    );
    expect(foundByEmail.matches.some((m) => m.column === 'ludy_crm.company_dossier.source_filename' && m.rowId === companyDealDossier.id)).toBe(true);
    expect(foundByEmail.matches.some((m) => m.rowId === companyOnlyDossier.id)).toBe(false);

    const foundByPhone = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: personSoloPhone },
      { actor: asUser(owner), orgId },
    );
    expect(foundByPhone.matches.some((m) => m.column === 'ludy_crm.company_dossier.source_filename' && m.rowId === soloDealDossier.id)).toBe(true);
    expect(foundByPhone.matches.some((m) => m.rowId === companyOnlyDossier.id)).toBe(false);

    // Erasure clears both deal-linked dossiers even though neither probe text appears in the deck.
    const erasedEmail = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: personWithCompanyEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(erasedEmail.erased.some((e) => e.column === 'ludy_crm.company_dossier.source_filename' && e.rows >= 1)).toBe(true);

    const erasedPhone = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: personSoloPhone },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(erasedPhone.erased.some((e) => e.column === 'ludy_crm.company_dossier.source_filename' && e.rows >= 1)).toBe(true);

    // Viewers can no longer read the erased filename or extracted payloads, while the company-only dossier stays intact.
    const afterCompanyDeal = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: companyDealDossier.id },
      { actor: asUser(viewer), orgId },
    );
    expect(afterCompanyDeal.sourceFilename).toBe('[đã xóa]');
    expect(afterCompanyDeal.deckClaims.claims).toEqual([]);
    expect(afterCompanyDeal.publicVerified.mst).toBeNull();
    expect(afterCompanyDeal.unverifiedAndQuestions.gaps).toEqual([]);

    const afterSoloDeal = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: soloDealDossier.id },
      { actor: asUser(viewer), orgId },
    );
    expect(afterSoloDeal.sourceFilename).toBe('[đã xóa]');
    expect(afterSoloDeal.deckClaims.claims).toEqual([]);

    const afterCompanyOnly = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: companyOnlyDossier.id },
      { actor: asUser(viewer), orgId },
    );
    expect(afterCompanyOnly.sourceFilename).toBe('company-only-deck.pdf');
    expect(afterCompanyOnly.deckClaims.claims).toHaveLength(1);

    // Finder no longer reports either erased dossier.
    const refoundEmail = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: personWithCompanyEmail },
      { actor: asUser(owner), orgId },
    );
    expect(refoundEmail.matches.some((m) => m.column.startsWith('ludy_crm.company_dossier.'))).toBe(false);

    const refoundPhone = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: personSoloPhone },
      { actor: asUser(owner), orgId },
    );
    expect(refoundPhone.matches.some((m) => m.column.startsWith('ludy_crm.company_dossier.'))).toBe(false);
  });

  it('refuses crm.dossier.create on erased-party deals and refuses request_research/attach_research on erased dossiers or erased-party dossiers (#9552)', async () => {
    const { orgId, owner, partyId: companyId } = await seedOrg();
    const engageGrant = await insertGrant(orgId, owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const baseInput = sampleCreateInput(companyId);
    const { partyId: _ignoredPartyId, ...dealOnlyFields } = baseInput;

    // 1a. Deal linked to a PDPL-erased person must be refused by crm.dossier.create with 404 PARTY_NOT_FOUND.
    const erasedEmail = `pdpl-create-${randomUUID().slice(0, 6)}@dossier.test`;
    const erasedPerson = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pham Da Xoa', email: erasedEmail },
      { actor: asUser(owner), orgId },
    );
    const erasedPersonDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: erasedPerson.partyId, title: 'Deal nguoi da xoa', amount: '5000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: erasedEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute(
        'crm.dossier.create',
        { ...dealOnlyFields, dealId: erasedPersonDeal.id, requestExternalResearch: false },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // 1b. Active person on a deal whose linked organization was erased falls back to partyId = null (matching companyDossierAccess).
    const erasedOrg = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Cong ty Bi Xoa' },
      { actor: asUser(owner), orgId },
    );
    const activePerson = await rt.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      { kind: 'person', name: 'Hoang Hoat Dong' },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'kernel.party.set_company',
      { partyId: activePerson.partyId, companyId: erasedOrg.partyId, version: activePerson.version },
      { actor: asUser(owner), orgId },
    );
    const activePersonDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: activePerson.partyId, title: 'Deal nguoi con song', amount: '8000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    await adminPool.query(
      `UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2`,
      [orgId, erasedOrg.partyId],
    );
    const activePersonDossierRef = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: activePersonDeal.id, requestExternalResearch: false },
      { actor: asUser(owner), orgId },
    );
    const activePersonDossier = await rt.query<CrmCompanyDossier>(
      'crm.dossier.get',
      { dossierId: activePersonDossierRef.id },
      { actor: asUser(owner), orgId },
    );
    expect(activePersonDossier.partyId).toBeNull();
    expect(activePersonDossier.dealId).toBe(activePersonDeal.id);

    // 2a. PDPL-erased dossier ([đã xóa]) is refused cleanly with 404 by request_research (zero wake emitted) and attach_research (never 42501).
    const sampleFinding = {
      category: 'press' as const,
      title: 'Public press item',
      summary: 'Public summary text.',
      sourceUrl: 'https://vnexpress.net/pdpl-erased-test.html',
      sourceName: 'VnExpress',
    };
    const erasedDossierEmail = `pdpl-res-${randomUUID().slice(0, 6)}@dossier.test`;
    const erasedDossierPerson = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Do Bi Xoa Ho So', email: erasedDossierEmail },
      { actor: asUser(owner), orgId },
    );
    const erasedDossierDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: erasedDossierPerson.partyId, title: 'Deal bi xoa ho so', amount: '6000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    const scrubbedDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: erasedDossierDeal.id, requestExternalResearch: false },
      { actor: asUser(owner), orgId },
    );
    await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: erasedDossierEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute('crm.dossier.request_research', { dossierId: scrubbedDossier.id }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'DOSSIER_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.dossier.attach_research',
        { dossierId: scrubbedDossier.id, findings: [sampleFinding] },
        { actor: asMcp(owner, engageGrant, ['ludy.read', 'ludy.engage.write']), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_NOT_FOUND', status: 404 });

    // 2b. Non-scrubbed dossier linked to an erased party_id or deal.party_id is also refused cleanly with 404 PARTY_NOT_FOUND.
    const linkedOrg = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Cong ty Se Bi Xoa' },
      { actor: asUser(owner), orgId },
    );
    const orgDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...sampleCreateInput(linkedOrg.partyId), requestExternalResearch: false },
      { actor: asUser(owner), orgId },
    );
    await adminPool.query(
      `UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2`,
      [orgId, linkedOrg.partyId],
    );
    await expect(
      rt.execute('crm.dossier.request_research', { dossierId: orgDossier.id }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.dossier.attach_research',
        { dossierId: orgDossier.id, findings: [sampleFinding] },
        { actor: asMcp(owner, engageGrant, ['ludy.read', 'ludy.engage.write']), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    const dealOnlyPerson = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Bui Deal Chi Gan' },
      { actor: asUser(owner), orgId },
    );
    const dealOnly = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: dealOnlyPerson.partyId, title: 'Deal se bi xoa party', amount: '7000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    const dealOnlyDossier = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: dealOnly.id, requestExternalResearch: false },
      { actor: asUser(owner), orgId },
    );
    await adminPool.query(
      `UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2`,
      [orgId, dealOnlyPerson.partyId],
    );
    await expect(
      rt.execute('crm.dossier.request_research', { dossierId: dealOnlyDossier.id }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.dossier.attach_research',
        { dossierId: dealOnlyDossier.id, findings: [sampleFinding] },
        { actor: asMcp(owner, engageGrant, ['ludy.read', 'ludy.engage.write']), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // Confirm zero crm.dossier_requested wake events were emitted for any of the refused dossiers.
    const wakeRows = (
      await adminPool.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2`,
        [orgId, CRM_DOSSIER_REQUESTED_EVENT],
      )
    ).rows;
    expect(wakeRows).toHaveLength(0);
  });

  it('validates (partyId, dealId) pairing in crm.dossier.access preflight and drops wake targets for PDPL-erased dossiers (#9689)', async () => {
    const { orgId, owner, partyId: companyA } = await seedOrg();
    const companyB = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Cong ty Khac B' },
      { actor: asUser(owner), orgId },
    );
    const personEmail = `wake-erased-${randomUUID().slice(0, 6)}@dossier.test`;
    const person = await rt.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Dai Dien A', email: personEmail },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'kernel.party.set_company',
      { partyId: person.partyId, companyId: companyA, version: person.version },
      { actor: asUser(owner), orgId },
    );
    const dealA = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: person.partyId, title: 'Co hoi cong ty A', amount: '12000000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );

    // Mismatched (partyId, dealId) fails fast in crm.dossier.access before out-of-tx extraction/network I/O.
    await expect(
      rt.query<CompanyDossierAccessResult>(
        'crm.dossier.access',
        { partyId: companyB.partyId, dealId: dealA.id },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOSSIER_TARGET_MISMATCH', status: 409 });

    // Matching (companyA, dealA) resolves cleanly through person -> companyA.
    const okAccess = await rt.query<CompanyDossierAccessResult>(
      'crm.dossier.access',
      { partyId: companyA, dealId: dealA.id },
      { actor: asUser(owner), orgId },
    );
    expect(okAccess.partyId).toBe(companyA);
    expect(okAccess.dealId).toBe(dealA.id);

    // Enable an active company MCP wake grant, create a deal-linked dossier with external research requested.
    const engageGrant = await insertGrant(orgId, owner, ['ludy.read', 'ludy.engage.write'], 'company');
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant_wake
         (org_id, grant_id, url, enabled, secret_sealed, secret_hint, created_by)
       VALUES ($1, $2, 'https://agent.example.com/wake', true, '{"keyId":"test","envelope":"enc"}'::jsonb, 'whk_deadbeef', $3)`,
      [orgId, engageGrant, owner],
    );
    const baseInput = sampleCreateInput(companyA);
    const { partyId: _ignoredPartyId, ...dealOnlyFields } = baseInput;
    const created = await rt.execute<{ id: string }>(
      'crm.dossier.create',
      { ...dealOnlyFields, dealId: dealA.id, requestExternalResearch: true },
      { actor: asUser(owner), orgId },
    );

    const eventRow = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgId, CRM_DOSSIER_REQUESTED_EVENT],
      )
    ).rows[0];
    expect(eventRow).toBeDefined();

    // Before PDPL erasure: wake_targets resolves the active company grant.
    const systemActor = { type: 'system' as const, component: 'kernel.mcp.wake.dossier' };
    const beforeErase = await workerRt.execute<CrmDossierWakeTargetsResult | null>(
      'crm.dossier.wake_targets',
      { eventId: eventRow!.id, now: new Date().toISOString() },
      { actor: systemActor, orgId },
    );
    expect(beforeErase).toMatchObject({
      dossierId: created.id,
      dropped: false,
      grants: [engageGrant],
    });

    // After PDPL erasure scrubs source_filename to '[đã xóa]', in-flight wake is dropped inside the 24h window.
    await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: personEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await workerRt.execute<CrmDossierWakeTargetsResult | null>(
      'crm.dossier.wake_targets',
      { eventId: eventRow!.id, now: new Date().toISOString() },
      { actor: systemActor, orgId },
    );
    expect(afterErase).toMatchObject({
      dossierId: created.id,
      dropped: true,
      grants: [],
    });

    // Preflight also rejects deals whose linked person was PDPL-erased.
    await expect(
      rt.query<CompanyDossierAccessResult>(
        'crm.dossier.access',
        { dealId: dealA.id },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
  });
});
