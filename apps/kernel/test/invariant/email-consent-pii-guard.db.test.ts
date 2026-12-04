// SPDX-License-Identifier: AGPL-3.0-only
// Security & PDPL invariant (#6306):
// 1. ludy_email.consent_event (APPEND_ONLY) strictly rejects arbitrary free text and PII in source and evidence
//    (both in Zod contract schemas and PostgreSQL CHECK constraints).
// 2. Mutable operator notes live on ludy_email.subscription.operator_note, classified as free_text/erase in
//    PERSONAL_DATA_COLUMNS and cleared by kernel.personal_data.erase.
// 3. emailSignupFormSubmit preserves SQLSTATE 54000 -> HTTP 429 and 22023 -> HTTP 422 across Runtime.orgless.
// Self-contained under test/invariant/: imports only workspace packages, app source under test, and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, PERSONAL_DATA_COLUMNS, upsertIdentity } from '@ludy/kernel';
import {
  zEmailConsentSource,
  zEmailContactCreateCall,
  zEmailImportAttestation,
  zEmailSignupFormCreateCall,
  zEmailSubscriptionChangeCall,
  type EmailContact,
  type EmailContactList,
  type EmailImportCommitResult,
  type EmailSignupForm,
  type EmailTopic,
  type PersonalDataErasure,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { emailCommands, emailManifest, emailQueries } from '@ludy/mod-email';
import { emailSignupFormSubmit } from '../../src/email-signup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('email consent PII guard classification and contract (#6306)', () => {
  it('classifies ludy_email.subscription.operator_note as pii in manifest and free_text/erase in PERSONAL_DATA_COLUMNS', () => {
    expect(emailManifest.tables.ludy_email.subscription.operator_note).toBe('pii');
    expect(PERSONAL_DATA_COLUMNS['ludy_email.subscription.operator_note']).toMatchObject({
      kind: 'free_text',
      handling: 'erase',
    });
  });

  it('rejects arbitrary free text and PII in consent source and version fields at contract boundary', () => {
    const id = randomUUID();
    expect(
      zEmailContactCreateCall.safeParse({
        email: 'a@example.com',
        consentSource: 'lan@example.com',
        idempotencyKey: id,
      }).success,
    ).toBe(false);

    expect(
      zEmailSubscriptionChangeCall.safeParse({
        contactPointId: id,
        topicId: id,
        action: 'opt_in',
        source: 'Nguyen Van A 0901234567',
        idempotencyKey: id,
      }).success,
    ).toBe(false);

    expect(
      zEmailImportAttestation.safeParse({
        source: 'Customer spreadsheet from lan@example.com',
        basis: 'in_person',
        consentedAt: '2026-12-01T00:00:00.000Z',
        legalConfirmed: true,
      }).success,
    ).toBe(false);

    expect(
      zEmailSignupFormCreateCall.safeParse({
        slug: 'newsletter',
        title: 'Newsletter',
        topicId: id,
        consentText: 'I agree',
        consentTextVersion: 'lan@example.com',
        idempotencyKey: id,
      }).success,
    ).toBe(false);

    expect(
      zEmailSignupFormCreateCall.safeParse({
        slug: 'newsletter',
        title: 'Newsletter',
        topicId: id,
        consentText: 'I agree',
        consentTextVersion: '0901234567',
        idempotencyKey: id,
      }).success,
    ).toBe(false);

    expect(
      zEmailSignupFormCreateCall.safeParse({
        slug: 'newsletter',
        title: 'Newsletter',
        topicId: id,
        consentText: 'I agree',
        consentTextVersion: 'nguyen-van-a-v1',
        idempotencyKey: id,
      }).success,
    ).toBe(false);

    for (const s of ['unsubscribe:one_click', 'unsubscribe:all', 'unsubscribe:preferences', 'unsubscribe:mailto']) {
      expect(zEmailConsentSource.safeParse(s).success, s).toBe(true);
    }
    expect(zEmailConsentSource.safeParse(`form_id:${id}`).success).toBe(true);
    expect(zEmailConsentSource.safeParse(`form:${id}`).success).toBe(false);
    expect(zEmailConsentSource.safeParse('form:user-chosen-slug').success).toBe(false);
  });
});

suite('email consent_event SQL PII guard, PDPL operator_note erasure, and signup error mapping (#6306)', () => {
  const dbName = `ludy_test_inv_6306_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let api: Runtime;
  let userId = '';
  let orgId = '';

  const asUser = (uid: string) => ({ type: 'user' as const, userId: uid, aal: 'aal1' as const });
  const asMfa = (uid: string) => ({
    type: 'user' as const,
    userId: uid,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const db = createDb(appPool);
    api = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    });
    const tag = `inv6306-${randomUUID().slice(0, 8)}`;
    userId = await upsertIdentity(db, { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), 'Công ty PDPL Email', randomUUID());
    orgId = org.orgId;
  });

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('blocks free-text PII in consent_event and opt_in_token, erases subscription.operator_note, and maps signup 429/422', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin PDPL', preferenceText: 'Tin sản phẩm', isDefault: true },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );

    const createIdemKey = randomUUID();
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      {
        email: 'subject@example.com',
        name: 'Subject',
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
        note: 'Ghi chú cần xóa theo PDPL',
      },
      { actor: asUser(userId), orgId, idempotencyKey: createIdemKey },
    );
    expect(JSON.stringify(contact)).not.toContain('Ghi chú cần xóa theo PDPL');
    expect(contact.subscriptions.every((s) => s.operatorNote === undefined)).toBe(true);

    const bystander = await api.execute<EmailContact>(
      'email.contact.create',
      {
        email: 'bystander@example.com',
        name: 'Bystander',
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'trade_show',
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    const changeIdemKey = randomUUID();
    const changed = await api.execute<Record<string, unknown>>(
      'email.subscription.change',
      {
        contactPointId: bystander.id,
        topicId: topic.id,
        action: 'opt_in',
        basis: 'in_person',
        source: 'phone_call',
        note: 'Giới thiệu bởi subject@example.com',
      },
      { actor: asUser(userId), orgId, idempotencyKey: changeIdemKey },
    );
    expect(changed).not.toHaveProperty('operatorNote');

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'subject@example.com', '{"channel":"manual"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_source_structured_ck/);

      // Legacy form:<uuid> as well as form:<slug> must both be rejected by consent_event_source_structured_ck.
      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', $4, '{"channel":"web_form"}'::jsonb)`,
          [orgId, contact.id, topic.id, `form:${randomUUID().toLowerCase()}`],
        ),
      ).rejects.toThrow(/consent_event_source_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'form:user-chosen-slug', '{"channel":"web_form"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_source_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'origin:front_desk', '{"channel":"manual","note":"raw pii"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_evidence_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'origin:front_desk', '{"consentTextVersion":"0901234567"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_evidence_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'origin:front_desk', '{"consentTextVersion":"nguyen-van-a-v1"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_evidence_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'import_attested', 'import:system', '{"attestedSource":"Nguyen Van A"}'::jsonb)`,
          [orgId, contact.id, topic.id],
        ),
      ).rejects.toThrow(/consent_event_evidence_structured_ck/);

      await expect(
        admin.query(
          `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, expires_at)
           VALUES ($1, $2, $3, $4, 'arbitrary-pii@example.com', now() + interval '1 day')`,
          [orgId, contact.id, topic.id, 'f'.repeat(64)],
        ),
      ).rejects.toThrow(/opt_in_token_source_structured_ck/);

      // Structured E6 (#543) unsubscribe sources and digests are accepted by consent_event constraints.
      await admin.query(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
         VALUES ($1, $2, $3, 'opt_out', 'form', 'unsubscribe:preferences', $4::jsonb)`,
        [orgId, contact.id, topic.id, JSON.stringify({ mailId: randomUUID(), preferenceTextSha256: 'a'.repeat(64) })],
      );
      await admin.query(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
         VALUES ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:mailto', $4::jsonb)`,
        [orgId, contact.id, topic.id, JSON.stringify({ mailId: randomUUID() })],
      );

      // Clean install validates both consent_event constraints and drops the temporary legacy partial index.
      const idxCheck = await admin.query(
        `SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'ludy_email' AND indexname = 'consent_event_legacy_unstructured_idx'`,
      );
      expect(idxCheck.rows).toHaveLength(0);
    } finally {
      await admin.end();
    }

    // Running kernel.personal_data.find with an idempotencyKey before erase must not cache operator_note text in idempotency_key.response.
    const findIdemKey = randomUUID();
    const foundBeforeErase = await api.execute<{ matches: Array<{ column: string; row: Record<string, unknown> }> }>(
      'kernel.personal_data.find',
      { value: 'subject@example.com' },
      { actor: asUser(userId), orgId, idempotencyKey: findIdemKey },
    );
    const subNoteMatches = foundBeforeErase.matches.filter((m) => m.column === 'ludy_email.subscription.operator_note');
    expect(subNoteMatches).toHaveLength(2);
    expect(JSON.stringify(foundBeforeErase)).not.toContain('Ghi chú cần xóa theo PDPL');
    expect(JSON.stringify(foundBeforeErase)).not.toContain('Giới thiệu bởi subject@example.com');

    const erasure = await api.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'subject@example.com' },
      { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(erasure.erased).toContainEqual({ column: 'ludy_email.subscription.operator_note', rows: 2 });

    const findReplayed = await api.execute<{ matches: Array<{ column: string; row: Record<string, unknown> }> }>(
      'kernel.personal_data.find',
      { value: 'subject@example.com' },
      { actor: asUser(userId), orgId, idempotencyKey: findIdemKey },
    );
    expect(JSON.stringify(findReplayed)).not.toContain('Ghi chú cần xóa theo PDPL');
    expect(JSON.stringify(findReplayed)).not.toContain('Giới thiệu bởi subject@example.com');

    const replayedCreate = await api.execute<EmailContact>(
      'email.contact.create',
      {
        email: 'subject@example.com',
        name: 'Subject',
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
        note: 'Ghi chú cần xóa theo PDPL',
      },
      { actor: asUser(userId), orgId, idempotencyKey: createIdemKey },
    );
    expect(JSON.stringify(replayedCreate)).not.toContain('Ghi chú cần xóa theo PDPL');
    expect(replayedCreate.subscriptions.every((s) => s.operatorNote === undefined)).toBe(true);

    const replayed = await api.execute<Record<string, unknown>>(
      'email.subscription.change',
      {
        contactPointId: bystander.id,
        topicId: topic.id,
        action: 'opt_in',
        basis: 'in_person',
        source: 'phone_call',
        note: 'Giới thiệu bởi subject@example.com',
      },
      { actor: asUser(userId), orgId, idempotencyKey: changeIdemKey },
    );
    expect(replayed).not.toHaveProperty('operatorNote');

    const bystanderAfter = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'bystander@example.com' },
      { actor: asUser(userId), orgId },
    );
    expect(bystanderAfter.contacts[0]?.subscriptions[0]?.operatorNote).toBeNull();

    // Short-number probe (< 10 digits) preserves operator_note and counts all kept rows directly.
    await api.execute(
      'email.subscription.change',
      {
        contactPointId: bystander.id,
        topicId: topic.id,
        action: 'opt_in',
        basis: 'in_person',
        source: 'phone_call',
        note: 'Mã tham chiếu 090123456',
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    const shortErase = await api.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: '090123456' },
      { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(shortErase.kept).toContainEqual(
      expect.objectContaining({
        column: 'ludy_email.subscription.operator_note',
        rows: 1,
      }),
    );

    // A 9-digit 84-prefixed code (e.g. bank account) never matches or erases an unrelated 0-prefixed phone contact_point.
    const adminAcctCheck = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminAcctCheck.connect();
    try {
      const acctParty = await adminAcctCheck.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, source_trust) VALUES ($1, 'person', 'Khách 8 Số', 'user') RETURNING id`,
        [orgId],
      );
      await adminAcctCheck.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, 'phone', '01234567', 'user')`,
        [orgId, acctParty.rows[0]!.id],
      );
      const acctFind = await api.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
        'kernel.personal_data.find',
        { value: '841234567' },
        { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(acctFind.matches.filter((m) => m.column === 'ludy_kernel.contact_point.value_norm')).toHaveLength(0);
      const acctErase = await api.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: '841234567' },
        { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(acctErase.erased.filter((e) => e.column === 'ludy_kernel.contact_point.value_norm')).toHaveLength(0);
      const keptCp = await adminAcctCheck.query<{ value_norm: string | null; erased_at: Date | null }>(
        `SELECT value_norm, erased_at FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2`,
        [orgId, acctParty.rows[0]!.id],
      );
      expect(keptCp.rows[0]).toEqual({ value_norm: '01234567', erased_at: null });
    } finally {
      await adminAcctCheck.end();
    }

    const slug = `inv-${randomUUID().slice(0, 8)}`;
    await api.execute(
      'email.signup_form.create',
      { slug, title: 'Inv form', topicId: topic.id, consentText: 'Agree', doubleOptIn: true, enabled: true },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      emailSignupFormSubmit(api, {
        slug,
        email: 'check@example.com',
        name: null,
        metaSha256: 'bad-sha',
        publicUrl: 'https://ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    for (let i = 0; i < 5; i += 1) {
      await emailSignupFormSubmit(api, {
        slug,
        email: 'burst-inv@example.com',
        name: null,
        metaSha256: 'a'.repeat(64),
        publicUrl: 'https://ludy.test',
      });
    }
    await expect(
      emailSignupFormSubmit(api, {
        slug,
        email: 'burst-inv@example.com',
        name: null,
        metaSha256: 'a'.repeat(64),
        publicUrl: 'https://ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
  });

  it('binds email.opt_in_token.issue strictly to the recipient mail_message (#6327)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Bind Inv ${randomUUID().slice(0, 6)}`, preferenceText: 'Binding checks', isDefault: false },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [
          { email: 'bind-alice-inv@example.com', name: 'Alice Inv' },
          { email: 'bind-alice-inv+promo@example.com', name: 'Alice Plus Inv' },
          { email: 'bind-bob-inv@example.com', name: 'Bob Inv' },
        ],
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    const contacts = await api.query<EmailContactList>('email.contact.list', { query: '-inv' }, { actor: asUser(userId), orgId });
    const aliceCp = contacts.contacts.find((c) => c.valueNorm === 'bind-alice-inv@example.com')!;
    const alicePlusCp = contacts.contacts.find((c) => c.valueNorm === 'bind-alice-inv+promo@example.com')!;
    const bobCp = contacts.contacts.find((c) => c.valueNorm === 'bind-bob-inv@example.com')!;
    expect(aliceCp.id).toBeTruthy();
    expect(alicePlusCp.id).toBeTruthy();
    expect(bobCp.id).toBeTruthy();

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    try {
      const worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...emailCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
      });
      const mails = (
        await admin.query<{ id: string; to_address: string }>(
          `SELECT id, to_address FROM ludy_kernel.mail_message
            WHERE org_id = $1 AND source = 'email.import.commit' AND to_address IN ('bind-alice-inv@example.com', 'bind-bob-inv@example.com')`,
          [orgId],
        )
      ).rows;
      const aliceMailId = mails.find((m) => m.to_address === 'bind-alice-inv@example.com')!.id;
      const bobMailId = mails.find((m) => m.to_address === 'bind-bob-inv@example.com')!.id;
      const sysActor = { type: 'system' as const, component: 'email' };

      await expect(
        worker.execute(
          'email.opt_in_token.issue',
          { contactPointId: aliceCp.id, topicId: topic.id, messageId: aliceMailId, wrapKey: 'a'.repeat(64) },
          { actor: sysActor, orgId, idempotencyKey: randomUUID() },
        ),
      ).resolves.toMatchObject({ sealedToken: expect.any(String) });
      await expect(
        worker.execute(
          'email.opt_in_token.issue',
          { contactPointId: bobCp.id, topicId: topic.id, messageId: bobMailId, wrapKey: 'a'.repeat(64) },
          { actor: sysActor, orgId, idempotencyKey: randomUUID() },
        ),
      ).resolves.toMatchObject({ sealedToken: expect.any(String) });

      await expect(
        worker.execute(
          'email.opt_in_token.issue',
          { contactPointId: bobCp.id, topicId: topic.id, messageId: aliceMailId, wrapKey: 'a'.repeat(64) },
          { actor: sysActor, orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
      await expect(
        worker.execute(
          'email.opt_in_token.issue',
          { contactPointId: aliceCp.id, topicId: topic.id, messageId: bobMailId, wrapKey: 'a'.repeat(64) },
          { actor: sysActor, orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });

      // Same to_hash via +tag aliasing still fails closed when exact recipient address differs from contact_point.value_norm.
      await expect(
        worker.execute(
          'email.opt_in_token.issue',
          { contactPointId: alicePlusCp.id, topicId: topic.id, messageId: aliceMailId, wrapKey: 'a'.repeat(64) },
          { actor: sysActor, orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
    } finally {
      await workerPool.end();
      await admin.end();
    }
  });

  it('surfaces pre-upgrade consent_event PII as keep_record without leaking free text in find, kept, or idempotency replay', async () => {
    const upgDbName = `ludy_test_inv_6306_upg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${upgDbName}`);
    await root.end();

    const preRoot = mkdtempSync(join(tmpdir(), 'ludy-inv-6306-before-'));
    const beforeDir = join(preRoot, 'migrations');
    const beforeVariantsDir = join(preRoot, 'shared-variants');
    mkdirSync(beforeDir, { recursive: true });
    mkdirSync(beforeVariantsDir, { recursive: true });
    let upgAppPool: pg.Pool | undefined;
    try {
      const sqlNames = readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql'));
      const guardFile = sqlNames.find((n) => n.endsWith('_ludy_email_consent_pii_guard.sql'));
      if (!guardFile) throw new Error('Missing _ludy_email_consent_pii_guard.sql migration');
      const cutoverVer = guardFile.slice(0, 14);
      const keptMigrations = new Set(sqlNames.filter((n) => n.slice(0, 14) < cutoverVer));
      for (const name of keptMigrations) {
        copyFileSync(join(MIGRATIONS, name), join(beforeDir, name));
      }
      const variantsSource = fileURLToPath(new URL('../../../../supabase/shared-variants', import.meta.url));
      if (existsSync(variantsSource)) {
        for (const name of readdirSync(variantsSource)) {
          if (keptMigrations.has(name)) symlinkSync(join(variantsSource, name), join(beforeVariantsDir, name));
        }
      }

      const upgBase = new URL(ADMIN as string);
      upgBase.pathname = `/${upgDbName}`;
      const upgAdminUrl = upgBase.toString();

      await migrate({ adminUrl: upgAdminUrl, dir: beforeDir, sharedVariantsDir: beforeVariantsDir });
      const upgIds = await resolveDbIdentifiers(upgAdminUrl);
      await setActiveRolePasswords(upgAdminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, upgIds);

      const appU = new URL(upgAdminUrl);
      appU.username = upgIds ? upgIds.roleName('ludy_app') : 'ludy_app';
      appU.password = 'test-app-pw';
      upgAppPool = createDbPool({ connectionString: appU.toString(), max: 2 }, upgIds);
      const preDb = createDb(upgAppPool);
      const registered = {
        commands: [...kernelCommands, ...emailCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
      };
      const upgApi = new Runtime(preDb, { manifests: TEST_MANIFESTS }).register(registered);

      const tag = `invupg-${randomUUID().slice(0, 8)}`;
      const uid = await upsertIdentity(preDb, { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
      const { orgId: upgOrgId } = await createOrg(upgApi, asUser(uid), 'Công ty Di trú PII', randomUUID());
      const upgTopic = await upgApi.execute<EmailTopic>(
        'email.topic.create',
        { name: 'Bản tin cũ', preferenceText: 'Tin tức', isDefault: true },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      const preForm = await upgApi.execute<EmailSignupForm>(
        'email.signup_form.create',
        { slug: `pre-${randomUUID().slice(0, 8)}`, title: 'Pre form', topicId: upgTopic.id, consentText: 'Agree', doubleOptIn: true, enabled: true },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );

      let phoneCpId = '';
      // Create contact_point and consent_event purely via pre-upgrade SQL schema (before subscription.operator_note exists).
      const upgAdmin = createDbClient({ connectionString: upgAdminUrl }, upgIds);
      await upgAdmin.connect();
      try {
        await upgAdmin.query(
          `SELECT ludy_email.signup_form_submit($1, 'legacy-pii@example.com', 'Legacy PII', $2, $3)`,
          [preForm.slug, 'd'.repeat(64), 'e'.repeat(64)],
        );
        const cpRes = await upgAdmin.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1 AND value_norm = 'legacy-pii@example.com' LIMIT 1`,
          [upgOrgId],
        );
        const cpId = cpRes.rows[0]!.id;
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'legacy-pii@example.com', '{"channel":"manual","note":"Legacy note mentioning legacy-pii@example.com"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'origin:front_desk', '{"channel":"manual","comment":"Unknown field comment for legacy-pii@example.com"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'origin:front_desk', '{"channel":"manual","note":"Bà Trần Thị Mẫu"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', '{"channel":"manual","recordedBy":"legacy-pii@example.com"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', '{"channel":"manual","consentTextVersion":"v1234567890"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', '{"channel":"manual","consentedAt":"2026-01-01T00:00:00"}'::jsonb)`,
          [upgOrgId, cpId, upgTopic.id],
        );
        // Phone-only contact_point (party.phone IS NULL) with non-mentioning legacy consent_event and post-upgrade subscription note.
        const phoneParty = await upgAdmin.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, source_trust)
           VALUES ($1, 'person', 'Khách Tổng Đài', 'user') RETURNING id`,
          [upgOrgId],
        );
        const phoneCp = await upgAdmin.query<{ id: string }>(
          `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
           VALUES ($1, $2, 'phone', '0912345678', 'user') RETURNING id`,
          [upgOrgId, phoneParty.rows[0]!.id],
        );
        phoneCpId = phoneCp.rows[0]!.id;
        const phoneCe = await upgAdmin.query<{ id: string }>(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', '{"channel":"manual","note":"Khách gọi tổng đài"}'::jsonb)
           RETURNING id`,
          [upgOrgId, phoneCp.rows[0]!.id, upgTopic.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id)
           VALUES ($1, $2, $3, 'subscribed', $4)`,
          [upgOrgId, phoneCp.rows[0]!.id, upgTopic.id, phoneCe.rows[0]!.id],
        );
        // Documented party with tax_code + legacy consent_event on its contact_point (tested after contact_point erasure).
        const docParty = await upgAdmin.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code, source_trust)
           VALUES ($1, 'person', 'Khách Hóa Đơn', 'doc-party@example.com', '0319876543', 'user') RETURNING id`,
          [upgOrgId],
        );
        const entityRes = await upgAdmin.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id LIMIT 1`,
          [upgOrgId],
        );
        await upgAdmin.query('BEGIN');
        await upgAdmin.query("SET LOCAL session_replication_role = 'replica'");
        await upgAdmin.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'C26TAA', '000999', '2026-01-15', 100000, 0, 100000, 'sale')`,
          [upgOrgId, entityRes.rows[0]!.id, docParty.rows[0]!.id],
        );
        await upgAdmin.query('COMMIT');
        const docCp = await upgAdmin.query<{ id: string }>(
          `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
           VALUES ($1, $2, 'email', 'doc-party@example.com', 'user') RETURNING id`,
          [upgOrgId, docParty.rows[0]!.id],
        );
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', '{"channel":"manual","note":"Ghi chú khách MST"}'::jsonb)`,
          [upgOrgId, docCp.rows[0]!.id, upgTopic.id],
        );
        // Legacy JSON string containing newline / tab escapes before another person's email must still match via decoded string values.
        await upgAdmin.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1, $2, $3, 'opt_in', 'in_person', 'manual', $4::jsonb),
                  ($1, $2, $3, 'opt_in', 'in_person', 'manual', $5::jsonb)`,
          [
            upgOrgId,
            cpId,
            upgTopic.id,
            JSON.stringify({ channel: 'manual', consentTextVersion: 'v1\nnewline-pii@example.com' }),
            JSON.stringify({ channel: 'manual', consentTextVersion: 'v1\ttab-pii@example.com' }),
          ],
        );
      } finally {
        await upgAdmin.end();
      }

      await upgAppPool.end();
      upgAppPool = undefined;
      await migrate({ adminUrl: upgAdminUrl, dir: MIGRATIONS });
      upgAppPool = createDbPool({ connectionString: appU.toString(), max: 2 }, upgIds);
      const postApi = new Runtime(createDb(upgAppPool), { manifests: TEST_MANIFESTS }).register(registered);

      const postAdmin = createDbClient({ connectionString: upgAdminUrl }, upgIds);
      await postAdmin.connect();
      try {
        // When legacy consent_event rows keep constraints NOT VALID, the partial index stays in place for O(1) scans.
        const keptIdx = await postAdmin.query(
          `SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'ludy_email' AND indexname = 'consent_event_legacy_unstructured_idx'`,
        );
        expect(keptIdx.rows).toHaveLength(1);

        await postAdmin.query(
          `UPDATE ludy_email.subscription s
              SET operator_note = 'Đăng ký qua tổng đài'
             FROM ludy_kernel.contact_point cp
            WHERE s.org_id = $1 AND cp.org_id = s.org_id AND cp.id = s.contact_point_id AND cp.value_norm = '0912345678'`,
          [upgOrgId],
        );
      } finally {
        await postAdmin.end();
      }

      const legacyFindKey = randomUUID();
      const foundLegacy = await postApi.execute<{ matches: Array<{ column: string; handling: string; row: Record<string, unknown> }> }>(
        'kernel.personal_data.find',
        { value: 'legacy-pii@example.com' },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: legacyFindKey },
      );
      const ceMatches = foundLegacy.matches.filter((m) => m.column === 'ludy_email.consent_event');
      expect(ceMatches).toHaveLength(9);
      expect(ceMatches.every((m) => m.handling === 'keep_record')).toBe(true);
      expect(JSON.stringify(ceMatches)).not.toContain('Legacy note mentioning legacy-pii@example.com');
      expect(JSON.stringify(ceMatches)).not.toContain('Unknown field comment for legacy-pii@example.com');
      expect(JSON.stringify(ceMatches)).not.toContain('Bà Trần Thị Mẫu');
      expect(JSON.stringify(ceMatches)).not.toContain('legacy-pii@example.com');
      expect(JSON.stringify(foundLegacy)).not.toContain('Legacy note mentioning legacy-pii@example.com');
      expect(JSON.stringify(foundLegacy)).not.toContain('Unknown field comment for legacy-pii@example.com');
      expect(JSON.stringify(foundLegacy)).not.toContain('Bà Trần Thị Mẫu');

      const erasedLegacy = await postApi.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: 'legacy-pii@example.com' },
        { actor: asMfa(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      expect(erasedLegacy.kept).toContainEqual(
        expect.objectContaining({
          column: 'ludy_email.consent_event',
          rows: 9,
        }),
      );

      // Phone-only contact_point (party.phone IS NULL) find + erase cleans contact_point + operator_note and reports legacy consent_event.
      const foundPhone = await postApi.execute<{ matches: Array<{ column: string; handling: string; rowId: string | null; row: Record<string, unknown> }> }>(
        'kernel.personal_data.find',
        { value: '0912345678' },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      expect(foundPhone.matches.some((m) => m.column === 'ludy_kernel.contact_point.value_norm' && m.rowId === phoneCpId)).toBe(true);
      expect(foundPhone.matches.filter((m) => m.column === 'ludy_email.subscription.operator_note')).toHaveLength(1);
      expect(foundPhone.matches.filter((m) => m.column === 'ludy_email.consent_event')).toHaveLength(1);
      expect(JSON.stringify(foundPhone)).not.toContain('Đăng ký qua tổng đài');
      expect(JSON.stringify(foundPhone)).not.toContain('Khách gọi tổng đài');

      const erasedPhone = await postApi.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: '0912345678' },
        { actor: asMfa(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      expect(erasedPhone.erased).toContainEqual({ column: 'ludy_kernel.contact_point.value_norm', rows: 1 });
      expect(erasedPhone.erased).toContainEqual({ column: 'ludy_email.subscription.operator_note', rows: 1 });
      expect(erasedPhone.kept).toContainEqual(
        expect.objectContaining({
          column: 'ludy_email.consent_event',
          rows: 1,
        }),
      );

      // Erase documented party's email contact_point first, then search + erase by tax_code:
      // retained legacy consent_event on the erased contact_point must still be surfaced via party tax_code.
      await postApi.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: 'doc-party@example.com' },
        { actor: asMfa(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      const foundDocByTax = await postApi.execute<{ matches: Array<{ column: string; handling: string }> }>(
        'kernel.personal_data.find',
        { value: '0319876543' },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      const docTaxCe = foundDocByTax.matches.filter((m) => m.column === 'ludy_email.consent_event');
      expect(docTaxCe).toHaveLength(1);
      expect(docTaxCe[0]?.handling).toBe('keep_record');
      expect(JSON.stringify(foundDocByTax)).not.toContain('Ghi chú khách MST');

      const erasedDocByTax = await postApi.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: '0319876543' },
        { actor: asMfa(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
      );
      expect(erasedDocByTax.kept).toContainEqual(
        expect.objectContaining({
          column: 'ludy_email.consent_event',
          rows: 1,
        }),
      );

      for (const escapedEmail of ['newline-pii@example.com', 'tab-pii@example.com']) {
        const escapedFind = await postApi.execute<{ matches: Array<{ column: string; handling: string }> }>(
          'kernel.personal_data.find',
          { value: escapedEmail },
          { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
        );
        const ceEscaped = escapedFind.matches.filter((m) => m.column === 'ludy_email.consent_event');
        expect(ceEscaped).toHaveLength(1);
        expect(ceEscaped[0]?.handling).toBe('keep_record');
        expect(JSON.stringify(escapedFind)).not.toContain(escapedEmail);

        const escapedErase = await postApi.execute<PersonalDataErasure>(
          'kernel.personal_data.erase',
          { value: escapedEmail },
          { actor: asMfa(uid), orgId: upgOrgId, idempotencyKey: randomUUID() },
        );
        expect(escapedErase.kept).toContainEqual(
          expect.objectContaining({
            column: 'ludy_email.consent_event',
            rows: 1,
          }),
        );
      }

      const replayedLegacyFind = await postApi.execute<{ matches: Array<{ column: string; handling: string; row: Record<string, unknown> }> }>(
        'kernel.personal_data.find',
        { value: 'legacy-pii@example.com' },
        { actor: asUser(uid), orgId: upgOrgId, idempotencyKey: legacyFindKey },
      );
      const replayedCeMatches = replayedLegacyFind.matches.filter((m) => m.column === 'ludy_email.consent_event');
      expect(JSON.stringify(replayedCeMatches)).not.toContain('Legacy note mentioning legacy-pii@example.com');
      expect(JSON.stringify(replayedCeMatches)).not.toContain('Unknown field comment for legacy-pii@example.com');
      expect(JSON.stringify(replayedCeMatches)).not.toContain('Bà Trần Thị Mẫu');
      expect(JSON.stringify(replayedCeMatches)).not.toContain('legacy-pii@example.com');
      expect(JSON.stringify(replayedLegacyFind)).not.toContain('Legacy note mentioning legacy-pii@example.com');
      expect(JSON.stringify(replayedLegacyFind)).not.toContain('Unknown field comment for legacy-pii@example.com');
      expect(JSON.stringify(replayedLegacyFind)).not.toContain('Bà Trần Thị Mẫu');
    } finally {
      await upgAppPool?.end();
      rmSync(preRoot, { recursive: true, force: true });
      const dropRoot = new pg.Client({ connectionString: ADMIN });
      await dropRoot.connect();
      await dropRoot.query(`DROP DATABASE IF EXISTS ${upgDbName} WITH (FORCE)`);
      await dropRoot.end();
    }
  }, 120_000);
});
