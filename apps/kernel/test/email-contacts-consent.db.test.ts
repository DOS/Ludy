// SPDX-License-Identifier: AGPL-3.0-only
// Email E5 integration tests on PostgreSQL 17 (issue #542, email plan docs/plan/email.md sections 3.6 & 3.12):
// contact_point backfill and multi-party sharing, append-only consent_event, subscription_guard derivation invariant,
// hosted signup form (/-/f/:form) & double opt-in confirmation (/-/f/confirm/:token) with org_app_on opaque 404,
// CSV import preview + commit (double opt-in and legally attested modes), and PDPL erasure keeping suppression hashes.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { ERASED_PARTY_NAME, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailContact,
  EmailContactList,
  EmailImportCommitResult,
  EmailImportPreviewResult,
  EmailSignupForm,
  EmailTopic,
  PersonalDataErasure,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, generateVaultKey, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { EMAIL_SIGNUP_CONFIRM_TEMPLATE, emailConfirmMailTemplate } from '../src/email-confirm-mail.ts';
import {
  computeSignupFormVersion,
  emailSignupConfirmCommit,
  emailSignupConfirmView,
  emailSignupFormSubmit,
  emailSignupFormView,
  renderSignupFormPage,
} from '../src/email-signup.ts';
import { createHttpApp } from '../src/http.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email' };

interface Owner {
  userId: string;
  orgId: string;
}

suite('email contacts, consent, forms, csv import, and PDPL erasure (#542)', () => {
  const dbName = `ludy_test_e5_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let a: Owner;
  let b: Owner;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function newOwner(label: string): Promise<Owner> {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    a = await newOwner('a');
    b = await newOwner('b');
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('treats a followup suppression (a stop reply to a follow-up email, #12178) as no bar to opting in, while a manual marketing suppression still is', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Theo dõi ${randomUUID().slice(0, 6)}`, preferenceText: 'Kiểm thử phạm vi followup', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('fu-optin@example.com'), 'followup', 'manual'), ($1, ludy_kernel.mail_address_hash('fu-blocked@example.com'), 'marketing', 'manual')",
      [a.orgId],
    );
    const create = (email: string) =>
      api.execute<EmailContact>('email.contact.create', { email, name: 'Khách Theo Dõi', topicIds: [topic.id], consentBasis: 'in_person' }, { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
    await expect(create('fu-optin@example.com')).resolves.toMatchObject({ valueNorm: 'fu-optin@example.com' });
    await expect(create('fu-blocked@example.com')).rejects.toMatchObject({ code: 'CONTACT_SUPPRESSED' });
    // The double opt-in token of a contact is issued too (opt_in_token_put ignores a followup row), while a manual marketing row on another address still refuses it (OPT_IN_SUPERSEDED).
    const pending = async (email: string) => {
      await api.execute<EmailImportCommitResult>(
        'email.import.commit',
        { topicId: topic.id, consentMode: 'double_opt_in', rows: [{ email, name: 'Khách Mã Xác Nhận' }] },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const contact = (await api.query<EmailContactList>('email.contact.list', { query: email }, { actor: asUser(a.userId), orgId: a.orgId })).contacts[0]!;
      const mails = await admin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2) AND template_key = 'email.signup_confirm' ORDER BY created_at DESC, id DESC`,
        [a.orgId, email],
      );
      return { contact, mailId: mails[0]!.id };
    };
    const issue = (p: { contact: { id: string }; mailId: string }) =>
      worker.execute('email.opt_in_token.issue', { contactPointId: p.contact.id, topicId: topic.id, messageId: p.mailId, wrapKey: 'd'.repeat(64) }, { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() });
    const stopped = await pending('fu-token@example.com');
    const held = await pending('fu-token-blocked@example.com');
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('fu-token@example.com'), 'followup', 'manual'), ($1, ludy_kernel.mail_address_hash('fu-token-blocked@example.com'), 'marketing', 'manual')",
      [a.orgId],
    );
    await expect(issue(stopped)).resolves.toMatchObject({ sealedToken: expect.any(String) });
    await expect(issue(held)).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
  });

  it('lists a contact whose only suppression is a followup stop (#12178) as not suppressed and previews its import as mailable, while a marketing suppression still counts (#12195)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Danh sách ${randomUUID().slice(0, 6)}`, preferenceText: 'Kiểm thử phạm vi followup', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const create = (email: string) =>
      api.execute<EmailContact>('email.contact.create', { email, name: 'Khách Danh Sách', topicIds: [topic.id], consentBasis: 'in_person' }, { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
    await create('fu-list@example.com');
    await create('mk-list@example.com');
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('fu-list@example.com'), 'followup', 'manual'), ($1, ludy_kernel.mail_address_hash('mk-list@example.com'), 'marketing', 'manual')",
      [a.orgId],
    );
    const listed = async (email: string) => (await api.query<EmailContactList>('email.contact.list', { query: email }, { actor: asUser(a.userId), orgId: a.orgId })).contacts[0]!;
    expect(await listed('fu-list@example.com')).toMatchObject({ suppressed: false, suppressionScope: null });
    expect(await listed('mk-list@example.com')).toMatchObject({ suppressed: true, suppressionScope: 'marketing' });
    // The import preview counts only the marketing one as suppressed.
    const preview = await api.query<EmailImportPreviewResult>(
      'email.import.preview',
      { topicId: topic.id, rows: [{ email: 'fu-list@example.com', name: 'Một' }, { email: 'mk-list@example.com', name: 'Hai' }] },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(preview.suppressedCount).toBe(1);
  });

  it('syncs contact_point from party edits and allows SME non-unique addresses across parties', async () => {
    const p1 = await api.execute<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Lan Một', email: 'shared@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    const p2 = await api.execute<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Lan Hai', email: 'SHARED@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(p1.partyId).not.toBe(p2.partyId);

    const contacts = await api.query<EmailContactList>('email.contact.list', { query: 'shared@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(contacts.contacts.filter((c) => c.valueNorm === 'shared@example.com')).toHaveLength(2);

    const otherOrgContacts = await api.query<EmailContactList>('email.contact.list', { query: 'shared@example.com' }, { actor: asUser(b.userId), orgId: b.orgId });
    expect(otherOrgContacts.contacts).toHaveLength(0);
  });

  it('enforces append-only consent_event and derived subscription_guard invariants', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin tháng', preferenceText: 'Tổng hợp tin sản phẩm hàng tháng', isDefault: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      api.execute('email.topic.create', { name: 'bản tin tháng', preferenceText: 'Trùng tên' }, { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'TOPIC_EXISTS', status: 409 });

    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'hoa@example.com', name: 'Hoa', topicIds: [topic.id], consentBasis: 'in_person', consentSource: 'trade_show' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(contact.subscriptions[0]?.status).toBe('subscribed');

    const history = await api.query<{ events: Array<{ id: string; action: string; basis: string; source: string }> }>(
      'email.consent.history',
      { contactPointId: contact.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(history.events).toHaveLength(1);
    expect(history.events[0]?.source).toBe('origin:trade_show');
    const eventId = history.events[0]!.id;

    // Append-only ledger rejects direct UPDATE and DELETE even from superuser/admin.
    await expect(admin("UPDATE ludy_email.consent_event SET action = 'opt_out' WHERE id = $1", [eventId])).rejects.toThrow(/APPEND_ONLY/);
    await expect(admin('DELETE FROM ludy_email.consent_event WHERE id = $1', [eventId])).rejects.toThrow(/APPEND_ONLY/);

    // subscription_guard refuses updating status without advancing latest_event_id or mismatching the event's derived status.
    await expect(
      admin("UPDATE ludy_email.subscription SET status = 'unsubscribed' WHERE contact_point_id = $1 AND topic_id = $2", [contact.id, topic.id]),
    ).rejects.toThrow(/SUBSCRIPTION_EVENT_REQUIRED/);
    await expect(
      admin('UPDATE ludy_email.subscription SET status = $1 WHERE contact_point_id = $2 AND topic_id = $3', ['pending', contact.id, topic.id]),
    ).rejects.toThrow(/SUBSCRIPTION_EVENT_REQUIRED|SUBSCRIPTION_STATUS_MISMATCH/);
  });

  it('serves hosted signup forms, completes double opt-in confirmation, and respects app-off opaque 404', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi', preferenceText: 'Ưu đãi dành riêng cho hội viên', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const slug = `uu-dai-${randomUUID().slice(0, 8)}`;
    const form = await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      {
        slug,
        title: 'Nhận ưu đãi',
        topicId: topic.id,
        consentText: 'Tôi đồng ý nhận email ưu đãi từ Công ty A.',
        doubleOptIn: true,
        enabled: true,
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(form.doubleOptIn).toBe(true);

    const view = await emailSignupFormView(api, slug);
    expect(view).toMatchObject({ slug, title: 'Nhận ưu đãi', topicName: 'Khuyến mãi', doubleOptIn: true });

    const sentMails: OutboundMail[] = [];
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (mail) => {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: 'smtp-doi-1' };
      },
    };

    const submit = await emailSignupFormSubmit(api, {
      slug,
      email: 'khachmoi@example.com',
      name: 'Khách Mới',
      metaSha256: 'a'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(submit).toMatchObject({ status: 'pending_confirmation', doubleOptIn: true });
    expect(sentMails).toHaveLength(1);
    const linkMatch = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[0]!.text);
    expect(linkMatch?.[1]).toBeTruthy();
    const rawToken = linkMatch![1]!;

    // Subscription starts pending until confirmation.
    const pendingList = await api.query<EmailContactList>('email.contact.list', { query: 'khachmoi@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(pendingList.contacts[0]?.subscriptions.find((s) => s.topicId === topic.id)?.status).toBe('pending');

    // App off hides both the signup form and the pending confirmation token behind opaque false/null (404).
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
    expect(await emailSignupFormView(api, slug)).toBeNull();
    expect(await emailSignupConfirmView(api, rawToken)).toBe(false);
    expect(await emailSignupConfirmCommit(api, rawToken)).toBeNull();

    // Turning email back on restores the confirmation link.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
    expect(await emailSignupConfirmView(api, rawToken)).toBe(true);
    const confirmed = await emailSignupConfirmCommit(api, rawToken);
    expect(confirmed).toMatchObject({ confirmed: true, topic_name: 'Khuyến mãi' });

    // Single-use token: replay returns null.
    expect(await emailSignupConfirmCommit(api, rawToken)).toBeNull();

    const activeList = await api.query<EmailContactList>('email.contact.list', { query: 'khachmoi@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(activeList.contacts[0]?.subscriptions.find((s) => s.topicId === topic.id)?.status).toBe('subscribed');
    expect(activeList.contacts[0]?.verifiedAt).not.toBeNull();
  });

  it('imports CSV with preview, attested consent legal gate, worker double opt-in token sealing, and PDPL erasure keeping suppression hash', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Sản phẩm mới', preferenceText: 'Cập nhật tính năng mới', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    const preview = await api.query<EmailImportPreviewResult>(
      'email.import.preview',
      {
        topicId: topic.id,
        rows: [
          { email: 'doi@example.com', name: 'Người Một' },
          { email: 'doi@example.com', name: 'Trùng lặp' },
          { email: 'bad-email', name: 'Lỗi' },
        ],
      },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(preview).toMatchObject({ newCount: 1, duplicateInFileCount: 1, invalidCount: 1 });

    // import_attested without attestation is refused.
    await expect(
      api.execute(
        'email.import.commit',
        { topicId: topic.id, consentMode: 'import_attested', rows: [{ email: 'attested@example.com', name: 'Attested' }] },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ATTESTATION_REQUIRED', status: 422 });

    // Double opt-in import queues email.signup_confirm and issues single-use token only in worker RAM.
    const doiCommit = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'doi@example.com', name: 'Người Một' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(doiCommit).toMatchObject({ createdContacts: 1, pendingConfirmCount: 1, subscribedCount: 0 });

    const queued = await admin<{ id: string; payload: Record<string, unknown>; subject: string }>(
      "SELECT id, payload, subject FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'email.signup_confirm' AND to_address = 'doi@example.com'",
      [a.orgId],
    );
    expect(queued).toHaveLength(1);
    const rendered = await emailConfirmMailTemplate.render({
      orgId: a.orgId,
      messageId: queued[0]!.id,
      subject: queued[0]!.subject,
      payload: queued[0]!.payload,
      publicUrl: 'https://ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: (cmd, inp) => worker.execute(cmd, inp, { actor: SYSTEM, orgId: a.orgId }),
    });
    expect(rendered).not.toBeNull();
    const doiToken = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(rendered!.text)![1]!;
    expect(await emailSignupConfirmCommit(api, doiToken)).toMatchObject({ confirmed: true, topic_name: 'Sản phẩm mới' });

    // PDPL erasure clears contact_point.value_norm, revokes tokens, appends 'erasure' opt_out, and keeps non-liftable suppression hash.
    const erasure = await api.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'doi@example.com' },
      { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(erasure.erased).toContainEqual({ column: 'ludy_kernel.contact_point.value_norm', rows: 1 });

    // Mail suppression keeps live 'erasure' hash and refuses manual lift.
    await expect(
      api.execute(
        'kernel.mail.suppression.lift',
        { email: 'doi@example.com', scope: 'marketing', reason: 'test lift' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_ERASURE_LIFT', status: 409 });

    // Re-importing erased address skips it as suppressed.
    const afterErasePreview = await api.query<EmailImportPreviewResult>(
      'email.import.preview',
      { topicId: topic.id, rows: [{ email: 'doi@example.com', name: 'Thử lại' }] },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(afterErasePreview.suppressedCount).toBe(1);

    // Manually re-subscribing erased email is blocked.
    await expect(
      api.execute(
        'email.contact.create',
        { email: 'doi@example.com', topicIds: [topic.id] },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'CONTACT_ERASED_SUPPRESSED', status: 409 });

    // includeErased masks partyName of erased contact points.
    const erasedView = await api.query<EmailContactList>(
      'email.contact.list',
      { includeErased: true },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    const erasedRow = erasedView.contacts.find((c) => c.erasedAt !== null);
    expect(erasedRow).toBeDefined();
    expect(erasedRow?.partyName).toBe(ERASED_PARTY_NAME);
  });

  it('enforces mail_suppression_lifted SQL constraint, subscription_guard no-rewind, concurrent form upserts, opaque 404, no-basis CSV, and sanitization', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Bảo mật ${randomUUID().slice(0, 6)}`, preferenceText: 'Kiểm thử bảo mật E5', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    // 1. mail_suppression_lifted CHECK constraint regressions.
    const supHashRows = await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('erased-check@example.com') AS h");
    const supHash = supHashRows[0]!.h;
    const bounceHashRows = await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('bounce-check@example.com') AS h");
    const bounceHash = bounceHashRows[0]!.h;
    const unsubHashRows = await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('unsub-check@example.com') AS h");
    const unsubHash = unsubHashRows[0]!.h;

    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, $2, 'marketing', 'erasure'), ($1, $3, 'all', 'hard_bounce'), ($1, $4, 'marketing', 'unsubscribe_all')",
      [a.orgId, supHash, bounceHash, unsubHash],
    );
    await expect(
      admin("UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = $2, lift_reason = 'manual' WHERE org_id = $1 AND to_hash = $3", [
        a.orgId,
        a.userId,
        supHash,
      ]),
    ).rejects.toThrow(/mail_suppression_lifted/);
    await expect(
      admin('UPDATE ludy_kernel.mail_suppression SET lifted_by = $2 WHERE org_id = $1 AND to_hash = $3', [a.orgId, a.userId, unsubHash]),
    ).rejects.toThrow(/mail_suppression_lifted/);
    await expect(
      admin("UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = NULL, lift_reason = 'double_opt_in' WHERE org_id = $1 AND to_hash = $2", [
        a.orgId,
        bounceHash,
      ]),
    ).rejects.toThrow(/mail_suppression_lifted/);
    await admin("UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = NULL, lift_reason = 'double_opt_in' WHERE org_id = $1 AND to_hash = $2", [
      a.orgId,
      unsubHash,
    ]);

    // 2. subscription_guard rejects rewinding latest_event_id to an older opt_in after opt_out.
    const guardContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'rewind@example.com', name: '\t=SUM(1,1)', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(guardContact.partyName).toBe("'=SUM(1,1)");
    await api.execute(
      'email.subscription.change',
      { contactPointId: guardContact.id, topicId: topic.id, action: 'opt_out', basis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const guardHistory = await api.query<{ events: Array<{ id: string; action: string }> }>(
      'email.consent.history',
      { contactPointId: guardContact.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    const oldOptInId = guardHistory.events.find((e) => e.action === 'opt_in')!.id;
    await expect(
      admin("UPDATE ludy_email.subscription SET status = 'subscribed', latest_event_id = $1 WHERE contact_point_id = $2 AND topic_id = $3", [
        oldOptInId,
        guardContact.id,
        topic.id,
      ]),
    ).rejects.toThrow(/SUBSCRIPTION_EVENT_REQUIRED/);

    // 3. Opaque 404 before email validation on disabled/unknown form, plus concurrent submissions across two forms sharing one topic.
    expect(
      await emailSignupFormSubmit(api, {
        slug: 'no-such-form',
        email: 'not-an-email',
        name: null,
        metaSha256: 'b'.repeat(64),
        publicUrl: 'https://ludy.test',
      }),
    ).toBeNull();

    const slug1 = `shared-a-${randomUUID().slice(0, 6)}`;
    const slug2 = `shared-b-${randomUUID().slice(0, 6)}`;
    await api.execute(
      'email.signup_form.create',
      { slug: slug1, title: 'Form A', topicId: topic.id, consentText: 'Đồng ý nhận tin', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute(
      'email.signup_form.create',
      { slug: slug2, title: 'Form B', topicId: topic.id, consentText: 'Đồng ý nhận tin', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const [res1, res2] = await Promise.all([
      emailSignupFormSubmit(api, { slug: slug1, email: 'race@example.com', name: '+CMD', metaSha256: 'c'.repeat(64), publicUrl: 'https://ludy.test' }),
      emailSignupFormSubmit(api, { slug: slug2, email: 'race@example.com', name: '@evil', metaSha256: 'd'.repeat(64), publicUrl: 'https://ludy.test' }),
    ]);
    expect(res1?.status).toBe('pending_confirmation');
    expect(res2?.status).toBe('pending_confirmation');

    // 4. CSV import without consent basis (contact-only) + attested import with consentTextVersion + formula sanitization.
    const noBasisPreview = await api.query<EmailImportPreviewResult>(
      'email.import.preview',
      { rows: [{ email: 'contactonly@example.com', name: '-evil' }] },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(noBasisPreview.newCount).toBe(1);
    const noBasisCommit = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      { consentMode: 'none', rows: [{ email: 'contactonly@example.com', name: '-evil' }] },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(noBasisCommit).toMatchObject({ createdContacts: 1, contactOnlyCount: 1, subscribedCount: 0, pendingConfirmCount: 0 });
    const contactOnlyRows = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'contactonly@example.com' },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(contactOnlyRows.contacts[0]?.partyName).toBe("'-evil");
    expect(contactOnlyRows.contacts[0]?.subscriptions).toHaveLength(0);

    const attestedCommit = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'import_attested',
        attestation: {
          source: 'checkout',
          basis: 'in_person',
          consentedAt: '2026-12-01T00:00:00.000Z',
          consentTextVersion: 'pos-v2',
          legalConfirmed: true,
        },
        rows: [
          { email: 'attested2@example.com', name: 'Hợp lệ' },
          { email: 'contactonly2@example.com', name: 'Chỉ lưu', basis: 'none' },
        ],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(attestedCommit).toMatchObject({ createdContacts: 2, contactOnlyCount: 1, subscribedCount: 1, pendingConfirmCount: 0 });
    const attestedList = await api.query<EmailContactList>('email.contact.list', { query: 'attested2@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    const attestedHistory = await api.query<{ events: Array<{ evidence: Record<string, unknown> }> }>(
      'email.consent.history',
      { contactPointId: attestedList.contacts[0]!.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(attestedHistory.events[0]?.evidence).toMatchObject({ consentTextVersion: 'pos-v2', attestedBasis: 'in_person', attestedOrigin: 'checkout' });
    expect(attestedHistory.events[0]?.evidence).not.toHaveProperty('attestedSource');

    // 5. PDPL erasure via secondary contact_point also anonymizes undocumented party.name when no PII remains.
    const cpOnlyPartyId = randomUUID();
    await admin(
      "INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust) VALUES ($1, $2, 'person', 'Tên bí mật', NULL, 'user')",
      [a.orgId, cpOnlyPartyId],
    );
    await api.execute(
      'email.contact.create',
      { partyId: cpOnlyPartyId, email: 'cp-only@example.com', topicIds: [topic.id] },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute('kernel.personal_data.erase', { value: 'cp-only@example.com' }, { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
    const cpOnlyPartyRows = await admin<{ name: string }>('SELECT name FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [a.orgId, cpOnlyPartyId]);
    expect(cpOnlyPartyRows[0]?.name).toBe(ERASED_PARTY_NAME);

    // 6. CSV import followed immediately (same mocked ctx.now timestamp) by opt_out and PDPL erase succeeds without 23514 SUBSCRIPTION_EVENT_REQUIRED,
    // and opt_out/erase with ctx.now lagging PostgreSQL now() also succeeds (clock_timestamp ordering).
    const frozenNow = new Date();
    vi.useFakeTimers({ now: frozenNow, toFake: ['Date'] });
    try {
      const sameTsCommit = await api.execute<EmailImportCommitResult>(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'front_desk',
            basis: 'in_person',
            consentedAt: frozenNow.toISOString(),
            legalConfirmed: true,
          },
          rows: [
            { email: 'same-ts-optout@example.com', name: 'Same TS OptOut' },
            { email: 'same-ts-erase@example.com', name: 'Same TS Erase' },
          ],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(sameTsCommit.subscribedCount).toBe(2);

      const optOutList = await api.query<EmailContactList>('email.contact.list', { query: 'same-ts-optout@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
      const optOutRes = await api.execute(
        'email.subscription.change',
        { contactPointId: optOutList.contacts[0]!.id, topicId: topic.id, action: 'opt_out', basis: 'in_person' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(optOutRes).toMatchObject({ status: 'unsubscribed' });

      const eraseRes = await api.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: 'same-ts-erase@example.com' },
        { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(eraseRes.erased).toContainEqual({ column: 'ludy_kernel.contact_point.value_norm', rows: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects free-text PII in consent_event, erases subscription.operator_note under PDPL, and maps signup 54000/22023 to 429/422 (#6306)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `PDPL ${randomUUID().slice(0, 6)}`, preferenceText: 'Kiểm thử PDPL', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Contract rejects arbitrary free-text / PII in consentSource, source, attestation.source, and consentTextVersion,
    // and email.contact.create refuses note without topicIds.
    await expect(
      api.execute(
        'email.contact.create',
        { email: 'guard@example.com', topicIds: [topic.id], consentSource: 'lan@example.com' as never },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      api.execute(
        'email.contact.create',
        { email: 'no-topic-note@example.com', topicIds: [], note: 'Ghi chú bị mồ côi' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      api.execute(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'Nguyễn Văn A - 0901234567' as never,
            basis: 'in_person',
            consentedAt: '2026-12-01T00:00:00.000Z',
            consentTextVersion: '0901234567',
            legalConfirmed: true,
          },
          rows: [{ email: 'blocked@example.com' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      api.execute(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'checkout',
            basis: 'in_person',
            consentedAt: '2026-12-01T00:00:00.000Z',
            consentTextVersion: 'nguyen-van-a-v1',
            legalConfirmed: true,
          },
          rows: [{ email: 'blocked-prefix@example.com' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // 2. Operator notes live on mutable ludy_email.subscription.operator_note, never in append-only consent_event or idempotency_key.response, and are erased by PDPL.
    const primary = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'primary-note@example.com', name: 'Primary', topicIds: [topic.id], consentBasis: 'in_person', consentSource: 'front_desk', note: 'Đăng ký tại quầy' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(primary.subscriptions[0]?.operatorNote).toBeUndefined();
    const primaryListed = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'primary-note@example.com' },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(primaryListed.contacts[0]?.subscriptions[0]?.operatorNote).toBe('Đăng ký tại quầy');

    const secondary = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'secondary-note@example.com', name: 'Secondary', topicIds: [topic.id], consentBasis: 'in_person', consentSource: 'trade_show' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const changeIdemKey = randomUUID();
    const changed = await api.execute<Record<string, unknown>>(
      'email.subscription.change',
      {
        contactPointId: secondary.id,
        topicId: topic.id,
        action: 'opt_in',
        basis: 'in_person',
        source: 'phone_call',
        note: 'Giới thiệu bởi primary-note@example.com',
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: changeIdemKey },
    );
    expect(changed).not.toHaveProperty('operatorNote');

    const secondaryListed = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'secondary-note@example.com' },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(secondaryListed.contacts[0]?.subscriptions[0]?.operatorNote).toBe('Giới thiệu bởi primary-note@example.com');

    const secHistory = await api.query<{ events: Array<{ source: string; evidence: Record<string, unknown> }> }>(
      'email.consent.history',
      { contactPointId: secondary.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(secHistory.events[0]?.source).toBe('origin:phone_call');
    expect(secHistory.events[0]?.evidence).not.toHaveProperty('note');

    // Erasing primary-note@example.com clears BOTH primary's own subscription note AND secondary's note mentioning primary-note@example.com.
    const erasePrimary = await api.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'primary-note@example.com' },
      { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(erasePrimary.erased).toContainEqual({ column: 'ludy_email.subscription.operator_note', rows: 2 });

    // Replaying original idempotencyKey after erasure never leaks the erased note.
    const replayed = await api.execute<Record<string, unknown>>(
      'email.subscription.change',
      {
        contactPointId: secondary.id,
        topicId: topic.id,
        action: 'opt_in',
        basis: 'in_person',
        source: 'phone_call',
        note: 'Giới thiệu bởi primary-note@example.com',
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: changeIdemKey },
    );
    expect(replayed).not.toHaveProperty('operatorNote');

    const secondaryAfter = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'secondary-note@example.com' },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(secondaryAfter.contacts[0]?.subscriptions[0]?.operatorNote).toBeNull();

    // 3. Hosted signup form submission records system form_id:<id> (UUID), and maps SQL 22023 -> HTTP 422 and SQL 54000 -> HTTP 429 through Runtime.orgless.
    //    (SQL-level CHECK constraint invariants live in apps/kernel/test/invariant/email-consent-pii-guard.db.test.ts.)
    const slug = `limit-${randomUUID().slice(0, 8)}`;
    const limitForm = await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      { slug, title: 'Rate limit form', topicId: topic.id, consentText: 'Đồng ý nhận tin', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    await expect(
      emailSignupFormSubmit(api, {
        slug,
        email: 'valid-check@example.com',
        name: 'Test',
        metaSha256: 'not-a-sha256',
        publicUrl: 'https://ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    for (let i = 0; i < 5; i += 1) {
      await emailSignupFormSubmit(api, {
        slug,
        email: 'burst@example.com',
        name: 'Burst',
        metaSha256: 'e'.repeat(64),
        publicUrl: 'https://ludy.test',
      });
    }
    const burstContacts = await api.query<EmailContactList>(
      'email.contact.list',
      { query: 'burst@example.com' },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    const burstHistory = await api.query<{ events: Array<{ source: string }> }>(
      'email.consent.history',
      { contactPointId: burstContacts.contacts[0]!.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(burstHistory.events[0]?.source).toBe(`form_id:${limitForm.id}`);

    await expect(
      emailSignupFormSubmit(api, {
        slug,
        email: 'burst@example.com',
        name: 'Burst',
        metaSha256: 'e'.repeat(64),
        publicUrl: 'https://ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });

    // 5. When form B's slug equals form A's UUID, 120 events from form A (form_id:<A.id>) do not trip form B's rate limit.
    const formA = await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      { slug: `form-a-${randomUUID().slice(0, 8)}`, title: 'Form A', topicId: topic.id, consentText: 'Đồng ý nhận tin', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const formB = await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      { slug: formA.id, title: 'Form B (UUID slug of A)', topicId: topic.id, consentText: 'Đồng ý nhận tin', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const seedContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'rate-seed@example.com', name: 'Seed', topicIds: [topic.id] },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await admin(
      `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
       SELECT $1, $2, $3, 'opt_in', 'form', $4, '{"channel":"web_form","consentTextVersion":"v1"}'::jsonb
         FROM generate_series(1, 120)`,
      [a.orgId, seedContact.id, topic.id, `form_id:${formA.id}`],
    );
    await expect(
      emailSignupFormSubmit(api, {
        slug: formB.slug,
        email: 'form-b-ok@example.com',
        name: 'Form B User',
        metaSha256: 'f'.repeat(64),
        publicUrl: 'https://ludy.test',
      }),
    ).resolves.toEqual({ status: 'pending_confirmation', doubleOptIn: true });
    const formBEvents = await admin<{ source: string }>(
      `SELECT ce.source
         FROM ludy_email.consent_event ce
         JOIN ludy_kernel.contact_point cp ON cp.org_id = ce.org_id AND cp.id = ce.contact_point_id
        WHERE ce.org_id = $1 AND cp.value_norm = 'form-b-ok@example.com'
        ORDER BY ce.created_at DESC
        LIMIT 1`,
      [a.orgId],
    );
    expect(formBEvents[0]?.source).toBe(`form_id:${formB.id}`);
  });

  it('enforces CSV import_attested recency vs opt_out, hard_bounce/complaint signup guards, token supersession, and formVersion binding (#6327)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Followups ${randomUUID().slice(0, 6)}`, preferenceText: 'Review follow-up checks', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    // 1. CSV import_attested recency vs per-topic opt_out occurred_at.
    const optedOutContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'csv-recency@example.com', name: 'CSV Recency', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute(
      'email.subscription.change',
      { contactPointId: optedOutContact.id, topicId: topic.id, action: 'opt_out', basis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const optOutHistory = await api.query<{ events: Array<{ action: string; occurredAt: string }> }>(
      'email.consent.history',
      { contactPointId: optedOutContact.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    const optOutAt = new Date(optOutHistory.events.find((e) => e.action === 'opt_out')!.occurredAt);
    const olderAt = new Date(optOutAt.getTime() - 60_000).toISOString();
    const newerPastAt = new Date(optOutAt.getTime() + 60_000).toISOString();
    const futureAt = new Date(optOutAt.getTime() + 86_400_000).toISOString();

    for (const staleTs of [olderAt, optOutAt.toISOString()]) {
      const skippedRes = await api.execute<EmailImportCommitResult>(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'front_desk',
            basis: 'in_person',
            consentedAt: staleTs,
            legalConfirmed: true,
          },
          rows: [{ email: 'csv-recency@example.com' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(skippedRes).toMatchObject({ updatedContacts: 0, subscribedCount: 0, skippedSuppressed: 1 });
    }
    await expect(
      api.execute(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'front_desk',
            basis: 'in_person',
            consentedAt: futureAt,
            legalConfirmed: true,
          },
          rows: [{ email: 'csv-recency@example.com' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    const stillUnsub = await api.query<EmailContactList>('email.contact.list', { query: 'csv-recency@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(stillUnsub.contacts[0]?.subscriptions.find((s) => s.topicId === topic.id)?.status).toBe('unsubscribed');

    vi.useFakeTimers({ now: new Date(optOutAt.getTime() + 120_000), toFake: ['Date'] });
    try {
      const newerRes = await api.execute<EmailImportCommitResult>(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'front_desk',
            basis: 'in_person',
            consentedAt: newerPastAt,
            legalConfirmed: true,
          },
          rows: [{ email: 'csv-recency@example.com' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(newerRes).toMatchObject({ updatedContacts: 1, subscribedCount: 1, skippedSuppressed: 0 });
    } finally {
      vi.useRealTimers();
    }
    const resubscribed = await api.query<EmailContactList>('email.contact.list', { query: 'csv-recency@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(resubscribed.contacts[0]?.subscriptions.find((s) => s.topicId === topic.id)?.status).toBe('subscribed');

    // Global unsubscribe_all (even after being lifted by another topic's DOI) blocks older import_attested
    // CSV consent on a different topic and on newly imported +alias addresses sharing to_hash.
    const topicB = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Followups B ${randomUUID().slice(0, 6)}`, preferenceText: 'Second topic', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'global-unsub-csv@example.com', name: 'Global Unsub CSV', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const unsubGlobalAt = new Date();
    const unsubGlobalHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('global-unsub-csv@example.com') AS h"))[0]!.h;
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, created_at, last_unsubscribed_at, lifted_at, lift_reason)
       SELECT $1, $2, 'marketing', 'unsubscribe_all', $3, $3, NULL, NULL`,
      [a.orgId, unsubGlobalHash, unsubGlobalAt],
    );
    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET lifted_at = $3, lifted_by = $4, lift_reason = 'double_opt_in'
        WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NULL`,
      [a.orgId, unsubGlobalHash, new Date(unsubGlobalAt.getTime() + 1000), a.userId],
    );
    const blockedByGlobalUnsub = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topicB.id,
        consentMode: 'import_attested',
        attestation: {
          source: 'front_desk',
          basis: 'in_person',
          consentedAt: new Date(unsubGlobalAt.getTime() - 60_000).toISOString(),
          legalConfirmed: true,
        },
        rows: [
          { email: 'global-unsub-csv@example.com' },
          { email: 'global-unsub-csv+alias@example.com', name: 'Alias Global Unsub' },
        ],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(blockedByGlobalUnsub).toMatchObject({
      createdContacts: 0,
      updatedContacts: 0,
      subscribedCount: 0,
      skippedSuppressed: 2,
    });
    const blockedAliasCps = await admin<{ id: string }>(
      `SELECT id FROM ludy_kernel.contact_point
        WHERE org_id = $1 AND value_norm = 'global-unsub-csv+alias@example.com'`,
      [a.orgId],
    );
    expect(blockedAliasCps).toHaveLength(0);

    // Second complaint mail_event (logged after an earlier marketing suppression existed and later lifted)
    // must also block older import_attested CSV consent via mail_event recency.
    const repeatComplaintContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'repeat-complaint-csv@example.com', name: 'Repeat Complaint CSV', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const repeatCsvCompHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('repeat-complaint-csv@example.com') AS h"))[0]!.h;
    const tFirstSup = new Date(Date.now() - 120_000);
    const tSecondComplaint = new Date(Date.now() - 60_000);
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, created_at)
       VALUES ($1, $2, 'marketing', 'unsubscribe_all', $3)`,
      [a.orgId, repeatCsvCompHash, tFirstSup],
    );
    const repeatMsgId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
       VALUES ($1, $2, 'transactional', 'kernel.conversation.reply', $3, 'email.campaign', 'repeat-complaint-csv@example.com', $4, 'Campaign', '{}'::jsonb, $5, 'sending', $6, $6)`,
      [a.orgId, repeatMsgId, randomUUID(), repeatCsvCompHash, `<${repeatMsgId}@ludy.test>`, tFirstSup],
    );
    await admin(
      `UPDATE ludy_kernel.mail_message
          SET status = 'sent', sent_at = $3
        WHERE org_id = $1 AND id = $2`,
      [a.orgId, repeatMsgId, tFirstSup],
    );
    await admin(
      `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at, created_at, detail)
       VALUES ($1, $2, 'smtp', $3, 'complaint', $4, $4, '{}'::jsonb)`,
      [a.orgId, repeatMsgId, `ev-${repeatMsgId}`, tSecondComplaint],
    );
    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET lifted_at = $3, lifted_by = $4, lift_reason = 'double_opt_in'
        WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NULL`,
      [a.orgId, repeatCsvCompHash, new Date(tSecondComplaint.getTime() + 1000), a.userId],
    );
    const blockedByRepeatComplaint = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topicB.id,
        consentMode: 'import_attested',
        attestation: {
          source: 'front_desk',
          basis: 'in_person',
          consentedAt: new Date(tSecondComplaint.getTime() - 10_000).toISOString(),
          legalConfirmed: true,
        },
        rows: [{ email: 'repeat-complaint-csv@example.com' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(blockedByRepeatComplaint).toMatchObject({
      createdContacts: 0,
      updatedContacts: 0,
      subscribedCount: 0,
      skippedSuppressed: 1,
    });
    expect(repeatComplaintContact.id).toBeTruthy();
    expect(repeatComplaintContact.id).toBeTruthy();

    // Direct invalid_recipient hard_bounce from kernel.mail.queue.record (without any mail_event)
    // updates last_blocked_at even on conflict and blocks older import_attested CSV consent after admin lifts it.
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'direct-bounce-csv@example.com', name: 'Direct Bounce CSV', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const directBounceHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('direct-bounce-csv@example.com') AS h"))[0]!.h;
    const directBounceMailId = randomUUID();
    const directBounceMailId2 = randomUUID();
    const tPreDirectBounce = new Date(Date.now() - 5_000);
    await admin(
      `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status, attempts, created_at, updated_at)
       VALUES ($1, $2, 'transactional', 'email.test', 'email.test', 'direct-bounce-csv@example.com', $3, 'Direct Bounce 1', '{}'::jsonb, $4, 'sending', 1, $5, $5),
              ($1, $6, 'transactional', 'email.test', 'email.test', 'direct-bounce-csv@example.com', $3, 'Direct Bounce 2', '{}'::jsonb, $7, 'sending', 1, $5, $5)`,
      [
        a.orgId,
        directBounceMailId,
        directBounceHash,
        `<${directBounceMailId}@ludy.test>`,
        tPreDirectBounce,
        directBounceMailId2,
        `<${directBounceMailId2}@ludy.test>`,
      ],
    );
    expect(
      await worker.execute(
        'kernel.mail.queue.record',
        { messageId: directBounceMailId, attempt: 1, outcome: 'failed', errorKind: 'invalid_recipient', errorCode: 'SMTP_550' },
        { actor: SYSTEM, orgId: a.orgId },
      ),
    ).toEqual({ recorded: true });
    const tBetweenDirectBounces = new Date();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(
      await worker.execute(
        'kernel.mail.queue.record',
        { messageId: directBounceMailId2, attempt: 1, outcome: 'failed', errorKind: 'invalid_recipient', errorCode: 'SMTP_550' },
        { actor: SYSTEM, orgId: a.orgId },
      ),
    ).toEqual({ recorded: true });
    await api.execute(
      'kernel.mail.suppression.lift',
      { email: 'direct-bounce-csv@example.com', scope: 'all', reason: 'Transient bounce cleared' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const blockedByDirectBounce = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topicB.id,
        consentMode: 'import_attested',
        attestation: {
          source: 'front_desk',
          basis: 'in_person',
          consentedAt: tBetweenDirectBounces.toISOString(),
          legalConfirmed: true,
        },
        rows: [{ email: 'direct-bounce-csv@example.com' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(blockedByDirectBounce).toMatchObject({
      createdContacts: 0,
      updatedContacts: 0,
      subscribedCount: 0,
      skippedSuppressed: 1,
    });

    // 2. signup_form_submit hard_bounce suppression guard (including scope='marketing') & complaint DOI re-subscription for subscribed contacts.
    const doiSlug = `guard-doi-${randomUUID().slice(0, 6)}`;
    const soiSlug = `guard-soi-${randomUUID().slice(0, 6)}`;
    await api.execute(
      'email.signup_form.create',
      { slug: doiSlug, title: 'DOI Guard', topicId: topic.id, consentText: 'Tôi đồng ý nhận email', doubleOptIn: true, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute(
      'email.signup_form.create',
      { slug: soiSlug, title: 'SOI Guard', topicId: topic.id, consentText: 'Tôi đồng ý nhận email', doubleOptIn: false, enabled: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    const sentMails: OutboundMail[] = [];
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (mail) => {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: `msg-${sentMails.length}` };
      },
    };

    const mktBounceHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('mkt-bounce@example.com') AS h"))[0]!.h;
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, $2, 'marketing', 'hard_bounce')",
      [a.orgId, mktBounceHash],
    );
    const bounceSubmit = await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'mkt-bounce@example.com',
      name: 'Mkt Bounce',
      metaSha256: '1'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(bounceSubmit).toEqual({ status: 'pending_confirmation', doubleOptIn: true });
    expect(sentMails).toHaveLength(0);

    // Token issued before hard_bounce cannot be confirmed after hard_bounce is recorded.
    const lateBounceSubmit = await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'late-bounce@example.com',
      name: 'Late Bounce',
      metaSha256: '2'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(lateBounceSubmit).toEqual({ status: 'pending_confirmation', doubleOptIn: true });
    expect(sentMails).toHaveLength(1);
    const lateBounceTok = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[0]!.text)![1]!;
    const lateBounceHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('late-bounce@example.com') AS h"))[0]!.h;
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, $2, 'all', 'hard_bounce')",
      [a.orgId, lateBounceHash],
    );
    expect(await emailSignupConfirmCommit(api, lateBounceTok)).toBeNull();

    // Already-subscribed contact with marketing complaint suppression: SOI blocked, DOI queues confirmation & lifts complaint.
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'complained-sub@example.com', name: 'Complained Sub', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const complaintHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('complained-sub@example.com') AS h"))[0]!.h;
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, $2, 'marketing', 'complaint')",
      [a.orgId, complaintHash],
    );
    const soiComplaintRes = await emailSignupFormSubmit(api, {
      slug: soiSlug,
      email: 'complained-sub@example.com',
      name: 'Complained Sub',
      metaSha256: '3'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(soiComplaintRes).toEqual({ status: 'subscribed', doubleOptIn: false });
    const liveCompBefore = await admin<{ id: string }>(
      "SELECT id FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NULL",
      [a.orgId, complaintHash],
    );
    expect(liveCompBefore).toHaveLength(1);

    const doiComplaintRes = await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'complained-sub@example.com',
      name: 'Complained Sub',
      metaSha256: '4'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(doiComplaintRes).toEqual({ status: 'pending_confirmation', doubleOptIn: true });
    expect(sentMails).toHaveLength(2);
    const complaintTok = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[1]!.text)![1]!;
    expect(await emailSignupConfirmCommit(api, complaintTok)).toMatchObject({ confirmed: true });
    const liveCompAfter = await admin<{ lift_reason: string | null }>(
      "SELECT lift_reason FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NOT NULL",
      [a.orgId, complaintHash],
    );
    expect(liveCompAfter[0]?.lift_reason).toBe('double_opt_in');

    // Repeat complaint recorded via mail_event after re-subscription request still blocks confirm
    // even when mail_suppression ON CONFLICT DO NOTHING preserves the older suppression created_at.
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'repeat-complaint@example.com', name: 'Repeat Complaint', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const repeatCompHash = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('repeat-complaint@example.com') AS h"))[0]!.h;
    const repeatMailId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, message_id_header, status, created_at, updated_at)
       VALUES ($1, $2, 'marketing', 'email.test', 'email.test', $3, $4, 'sending', now() - interval '1 hour', now() - interval '1 hour')`,
      [a.orgId, repeatMailId, repeatCompHash, `<${repeatMailId}@ludy.test>`],
    );
    await admin(
      `UPDATE ludy_kernel.mail_message
          SET status = 'sent', sent_at = now() - interval '1 hour'
        WHERE org_id = $1 AND id = $2`,
      [a.orgId, repeatMailId],
    );
    await admin(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, created_at) VALUES ($1, $2, 'marketing', 'complaint', now() - interval '1 hour')",
      [a.orgId, repeatCompHash],
    );
    const repeatSubmit = await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'repeat-complaint@example.com',
      name: 'Repeat Complaint',
      metaSha256: 'b'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    expect(repeatSubmit).toEqual({ status: 'pending_confirmation', doubleOptIn: true });
    const repeatTok = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[sentMails.length - 1]!.text)![1]!;
    await worker.execute(
      'kernel.mail.event.record',
      {
        messageId: repeatMailId,
        provider: 'ses',
        providerEventId: `evt-repeat-${randomUUID()}`,
        kind: 'complaint',
        occurredAt: new Date(Date.now() + 5_000).toISOString(),
        detail: { reason: 'spam' },
      },
      { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(await emailSignupConfirmCommit(api, repeatTok)).toBeNull();
    const repeatSupAfter = await admin<{ lifted_at: Date | null }>(
      "SELECT lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = $2 AND scope = 'marketing'",
      [a.orgId, repeatCompHash],
    );
    expect(repeatSupAfter[0]?.lifted_at).toBeNull();

    // 3. Supersede unused prior opt_in_token on re-issue and topic opt_out.
    await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'supersede-tok@example.com',
      name: 'Supersede One',
      metaSha256: '5'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    const tok1 = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[sentMails.length - 1]!.text)![1]!;
    await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'supersede-tok@example.com',
      name: 'Supersede Two',
      metaSha256: '6'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    const tok2 = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[sentMails.length - 1]!.text)![1]!;
    expect(await emailSignupConfirmCommit(api, tok1)).toBeNull();
    expect(await emailSignupConfirmCommit(api, tok2)).toMatchObject({ confirmed: true });

    // Token superseded by topic opt_out cannot be redeemed afterwards.
    await emailSignupFormSubmit(api, {
      slug: doiSlug,
      email: 'optout-supersede@example.com',
      name: 'OptOut Supersede',
      metaSha256: '7'.repeat(64),
      mailer: fakeMailer,
      publicUrl: 'https://ludy.test',
    });
    const tokBeforeOptOut = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[sentMails.length - 1]!.text)![1]!;
    const optOutTarget = await api.query<EmailContactList>('email.contact.list', { query: 'optout-supersede@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
    await api.execute(
      'email.subscription.change',
      { contactPointId: optOutTarget.contacts[0]!.id, topicId: topic.id, action: 'opt_out', basis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(await emailSignupConfirmCommit(api, tokBeforeOptOut)).toBeNull();

    // CSV double_opt_in + worker token issue supersedes prior token and marks newly-issued token consumed if opt_out intervened.
    const csvDoiCommit = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'worker-supersede@example.com', name: 'Worker Supersede' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(csvDoiCommit.pendingConfirmCount).toBe(1);
    const workerCp = (await api.query<EmailContactList>('email.contact.list', { query: 'worker-supersede@example.com' }, { actor: asUser(a.userId), orgId: a.orgId })).contacts[0]!;
    const workerMail = (
      await admin<{ id: string; payload: Record<string, unknown>; subject: string }>(
        "SELECT id, payload, subject FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'email.signup_confirm' AND to_address = 'worker-supersede@example.com' ORDER BY created_at DESC LIMIT 1",
        [a.orgId],
      )
    )[0]!;
    // Retrying render/delivery of the same queued messageId keeps attempt 1's token valid alongside attempt 2's.
    const retryRender1 = await emailConfirmMailTemplate.render({
      orgId: a.orgId,
      messageId: workerMail.id,
      subject: workerMail.subject,
      payload: workerMail.payload,
      publicUrl: 'https://ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: (cmd, inp) => worker.execute(cmd, inp, { actor: SYSTEM, orgId: a.orgId }),
    });
    const retryRender2 = await emailConfirmMailTemplate.render({
      orgId: a.orgId,
      messageId: workerMail.id,
      subject: workerMail.subject,
      payload: workerMail.payload,
      publicUrl: 'https://ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: (cmd, inp) => worker.execute(cmd, inp, { actor: SYSTEM, orgId: a.orgId }),
    });
    expect(retryRender1).not.toBeNull();
    expect(retryRender2).not.toBeNull();
    const unconsumedRetries = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.opt_in_token WHERE org_id = $1 AND contact_point_id = $2 AND mail_id = $3 AND consumed_at IS NULL`,
      [a.orgId, workerCp.id, workerMail.id],
    );
    expect(unconsumedRetries[0]?.n).toBe('2');

    await api.execute(
      'email.subscription.change',
      { contactPointId: workerCp.id, topicId: topic.id, action: 'opt_out', basis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: workerCp.id, topicId: topic.id, messageId: workerMail.id, wrapKey: 'c'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
    const retryTok1 = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(retryRender1!.text)![1]!;
    expect(await emailSignupConfirmCommit(api, retryTok1)).toBeNull();
    const unconsumedAfterOptOut = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.opt_in_token WHERE org_id = $1 AND contact_point_id = $2 AND consumed_at IS NULL`,
      [a.orgId, workerCp.id],
    );
    expect(unconsumedAfterOptOut[0]?.n).toBe('0');

    // mail-queue must record OPT_IN_SUPERSEDED (not TEMPLATE_DATA) when an already-queued confirmation mail is superseded before send.
    const supersededJobOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: fakeMailer,
        templates: { [EMAIL_SIGNUP_CONFIRM_TEMPLATE]: emailConfirmMailTemplate },
        publicUrl: 'https://ludy.test',
        bounceDomain: null,
      },
      { orgId: a.orgId, messageId: workerMail.id },
    );
    expect(supersededJobOutcome).toEqual({ action: 'recorded', outcome: 'failed', code: 'OPT_IN_SUPERSEDED' });

    // Pre-upgrade queued CSV confirmation mails (lacking consentEventId) created <1s apart reject the older mail
    // via newer mail_message ordering while letting the latest mail issue its token.
    await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'rapid-legacy-doi@example.com', name: 'Rapid Legacy 1' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'rapid-legacy-doi@example.com', name: 'Rapid Legacy 2' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const rapidCp = (
      await api.query<EmailContactList>('email.contact.list', { query: 'rapid-legacy-doi@example.com' }, { actor: asUser(a.userId), orgId: a.orgId })
    ).contacts[0]!;
    const rapidMails = await admin<{ id: string }>(
      `SELECT id FROM ludy_kernel.mail_message
        WHERE org_id = $1 AND template_key = 'email.signup_confirm' AND to_address = 'rapid-legacy-doi@example.com'
        ORDER BY created_at ASC, id ASC`,
      [a.orgId],
    );
    expect(rapidMails).toHaveLength(2);
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: rapidCp.id, topicId: topic.id, messageId: rapidMails[0]!.id, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: rapidCp.id, topicId: topic.id, messageId: rapidMails[1]!.id, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).resolves.toMatchObject({ sealedToken: expect.any(String) });

    // True legacy pre-upgrade queued CSV mails (source_id = topic.id, no consentEventId):
    // ambiguous when 2+ unconfirmed double_opt_in events exist -> BOTH rejected cleanly.
    const legacyAmbiguousMailId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
       VALUES ($1, $2, 'transactional', 'email.import.commit', $3, 'email.signup_confirm', 'rapid-legacy-doi@example.com',
               ludy_kernel.mail_address_hash('rapid-legacy-doi@example.com'), 'Legacy', $4::jsonb, $5, 'sending', now(), now())`,
      [
        a.orgId,
        legacyAmbiguousMailId,
        topic.id,
        JSON.stringify({
          contactPointId: rapidCp.id,
          topicId: topic.id,
          orgName: 'Legacy',
          topicName: topic.name,
          preferenceText: topic.preferenceText,
          source: 'import:system',
          consentTextVersion: 'v1',
        }),
        `<${legacyAmbiguousMailId}@ludy.test>`,
      ],
    );
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: rapidCp.id, topicId: topic.id, messageId: legacyAmbiguousMailId, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });

    // Single unambiguous legacy CSV mail (source_id = topic.id, 1 unconfirmed double_opt_in event) succeeds.
    await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'single-legacy-doi@example.com', name: 'Single Legacy' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const singleLegacyCp = (
      await api.query<EmailContactList>('email.contact.list', { query: 'single-legacy-doi@example.com' }, { actor: asUser(a.userId), orgId: a.orgId })
    ).contacts[0]!;
    const singleLegacyMailId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
       VALUES ($1, $2, 'transactional', 'email.import.commit', $3, 'email.signup_confirm', 'single-legacy-doi@example.com',
               ludy_kernel.mail_address_hash('single-legacy-doi@example.com'), 'Legacy Single', $4::jsonb, $5, 'sending', now(), now())`,
      [
        a.orgId,
        singleLegacyMailId,
        topic.id,
        JSON.stringify({
          contactPointId: singleLegacyCp.id,
          topicId: topic.id,
          orgName: 'Legacy',
          topicName: topic.name,
          preferenceText: topic.preferenceText,
          source: 'import:system',
          consentTextVersion: 'v1',
        }),
        `<${singleLegacyMailId}@ludy.test>`,
      ],
    );
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: singleLegacyCp.id, topicId: topic.id, messageId: singleLegacyMailId, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).resolves.toMatchObject({ sealedToken: expect.any(String) });

    // Swapping messageId across two recipients who both have valid pending DOI requests rejects with OPT_IN_SUPERSEDED.
    await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'other-recipient-bind@example.com', name: 'Other Bind' }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const otherContact = (
      await api.query<EmailContactList>(
        'email.contact.list',
        { query: 'other-recipient-bind@example.com' },
        { actor: asUser(a.userId), orgId: a.orgId },
      )
    ).contacts[0]!;
    const otherMailId = (
      await admin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.import.commit' AND to_address = 'other-recipient-bind@example.com'
          ORDER BY created_at DESC LIMIT 1`,
        [a.orgId],
      )
    )[0]!.id;
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: otherContact.id, topicId: topic.id, messageId: otherMailId, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).resolves.toMatchObject({ sealedToken: expect.any(String) });
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: otherContact.id, topicId: topic.id, messageId: singleLegacyMailId, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: singleLegacyCp.id, topicId: topic.id, messageId: otherMailId, wrapKey: 'd'.repeat(64) },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });

    // Passing an older messageId together with a newer registration's expectedEventId must still reject.
    const rapidHistory = await api.query<{ events: Array<{ id: string }> }>(
      'email.consent.history',
      { contactPointId: rapidCp.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        {
          contactPointId: rapidCp.id,
          topicId: topic.id,
          messageId: rapidMails[0]!.id,
          expectedEventId: rapidHistory.events[0]!.id,
          wrapKey: 'd'.repeat(64),
        },
        { actor: SYSTEM, orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });

    // 4. Form/consent version binding across GET /-/f/:form and POST /-/f/:form.
    const formRow = (await api.query<{ forms: EmailSignupForm[] }>('email.signup_form.list', {}, { actor: asUser(a.userId), orgId: a.orgId })).forms.find(
      (f) => f.slug === doiSlug,
    )!;
    const initialView = (await emailSignupFormView(api, doiSlug))!;
    const initialHtml = renderSignupFormPage({ form: initialView, brand: 'Ludy' });
    const expectedVer = computeSignupFormVersion(initialView);
    expect(initialHtml).toContain(`name="formVersion" value="${expectedVer}"`);

    const webDist = mkdtempSync(join(tmpdir(), 'ludy-e5-signup-web-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
      const cfg = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'e5-unit-test-jwt-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'jwt',
        PUBLIC_URL: 'https://api.ludy-test.example',
        PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
        WEB_DIST: webDist,
      });
      const httpRt = new Runtime(createDb(pool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        entitlements: async () => ['full'],
      }).register({ commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] });
      const blobs = new Map<string, Uint8Array>();
      const memStore: BlobStore = {
        async put(k: string, b: Uint8Array) {
          blobs.set(k, b);
          return `content:${sha256Hex(b)}`;
        },
        async get(k: string) {
          const bytes = blobs.get(k);
          if (!bytes) throw new Error(`missing ${k}`);
          return bytes;
        },
        async delete(k: string) {
          blobs.delete(k);
        },
      };
      const app = createHttpApp({
        config: cfg,
        runtime: httpRt,
        store: memStore,
        authenticate: createAuthenticator(cfg, createDb(pool)),
        pool,
        aiEnabled: false,
        mailer: fakeMailer,
        broker: new CredentialVault([parseVaultKey(generateVaultKey())]),
      });

      const getFormRes = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`);
      expect(getFormRes.status).toBe(200);
      const getFormHtml = await getFormRes.text();
      const renderedVer = /name="formVersion" value="([0-9a-f]{32})"/.exec(getFormHtml)?.[1];
      expect(renderedVer).toBe(expectedVer);

      // Updating consentText without bumping consentTextVersion (omitted or unchanged) is rejected (422).
      await expect(
        api.execute(
          'email.signup_form.update',
          { id: formRow.id, consentText: 'Nội dung đồng ý mới chưa tăng phiên bản' },
          { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(
        api.execute(
          'email.signup_form.update',
          { id: formRow.id, consentText: 'Nội dung đồng ý mới giữ nguyên v1', consentTextVersion: formRow.consentTextVersion },
          { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

      // Admin updates consentText + consentTextVersion while user holds old page open.
      await api.execute(
        'email.signup_form.update',
        { id: formRow.id, consentText: 'Nội dung đồng ý mới v2', consentTextVersion: 'v2' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );

      const staleHtmlPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=stale-form%40example.com&name=Stale&formVersion=${renderedVer}`,
      });
      expect(staleHtmlPost.status).toBe(409);
      const staleHtmlText = await staleHtmlPost.text();
      expect(staleHtmlText).toContain('Form consent text or settings changed');
      expect(staleHtmlText).toContain('Nội dung đồng ý mới v2');
      const updatedVer = /name="formVersion" value="([0-9a-f]{32})"/.exec(staleHtmlText)?.[1];
      expect(updatedVer).toMatch(/^[0-9a-f]{32}$/);
      expect(updatedVer).not.toBe(renderedVer);

      const staleJsonPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'stale-json@example.com', formVersion: renderedVer }),
      });
      expect(staleJsonPost.status).toBe(409);
      expect(await staleJsonPost.json()).toMatchObject({ code: 'SIGNUP_FORM_VERSION_CHANGED' });

      // Omitting formVersion on HTML POST /-/f/:form fails closed with 409, while documented JSON API callers
      // that omit formVersion succeed (and JSON callers sending empty/non-string/stale formVersion fail with 409).
      const omittedHtmlPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'email=omitted-html%40example.com&name=Omitted',
      });
      expect(omittedHtmlPost.status).toBe(409);
      const omittedJsonPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'omitted-json@example.com' }),
      });
      expect(omittedJsonPost.status).toBe(202);
      const emptyJsonPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'empty-json@example.com', formVersion: '' }),
      });
      expect(emptyJsonPost.status).toBe(409);
      expect(await emptyJsonPost.json()).toMatchObject({ code: 'SIGNUP_FORM_VERSION_CHANGED' });

      // Swapping to a new topic with identical name & preferenceText changes topicId and invalidates updatedVer.
      await api.execute('email.topic.update', { id: topic.id, archived: true }, { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
      const replacementTopic = await api.execute<EmailTopic>(
        'email.topic.create',
        { name: topic.name, preferenceText: topic.preferenceText, isDefault: false },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      await api.execute(
        'email.signup_form.update',
        { id: formRow.id, topicId: replacementTopic.id },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const swappedTopicPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=swapped-topic%40example.com&name=Swapped&formVersion=${updatedVer}`,
      });
      expect(swappedTopicPost.status).toBe(409);
      const swappedTopicVer = /name="formVersion" value="([0-9a-f]{32})"/.exec(await swappedTopicPost.text())?.[1];
      expect(swappedTopicVer).toMatch(/^[0-9a-f]{32}$/);
      expect(swappedTopicVer).not.toBe(updatedVer);

      // Editing only title/description also changes formVersion and invalidates swappedTopicVer.
      await api.execute(
        'email.signup_form.update',
        { id: formRow.id, description: 'New scope description' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const descChangedPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=desc-changed%40example.com&name=Desc&formVersion=${swappedTopicVer}`,
      });
      expect(descChangedPost.status).toBe(409);
      const descChangedVer = /name="formVersion" value="([0-9a-f]{32})"/.exec(await descChangedPost.text())?.[1];
      expect(descChangedVer).toMatch(/^[0-9a-f]{32}$/);
      expect(descChangedVer).not.toBe(swappedTopicVer);

      // Renaming the org (displayed on the signup page) also changes formVersion and invalidates descChangedVer.
      await admin(`UPDATE ludy_kernel.tenant SET name = 'Ludy Renamed Org' WHERE org_id = $1`, [a.orgId]);
      const orgRenamedPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=org-renamed%40example.com&name=Renamed&formVersion=${descChangedVer}`,
      });
      expect(orgRenamedPost.status).toBe(409);
      const orgRenamedVer = /name="formVersion" value="([0-9a-f]{32})"/.exec(await orgRenamedPost.text())?.[1];
      expect(orgRenamedVer).toMatch(/^[0-9a-f]{32}$/);
      expect(orgRenamedVer).not.toBe(descChangedVer);

      // Toggling doubleOptIn also changes formVersion and invalidates orgRenamedVer.
      await api.execute(
        'email.signup_form.update',
        { id: formRow.id, doubleOptIn: false },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const doiToggledPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=doi-toggled%40example.com&name=DoiToggled&formVersion=${orgRenamedVer}`,
      });
      expect(doiToggledPost.status).toBe(409);
      await api.execute(
        'email.signup_form.update',
        { id: formRow.id, doubleOptIn: true },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );

      // Submitting with current formVersion succeeds and binds v2.
      const freshPost = await app.request(`http://api.ludy-test.example/-/f/${doiSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=fresh-form%40example.com&name=Fresh&formVersion=${orgRenamedVer}`,
      });
      expect(freshPost.status).toBe(202);
      const freshContacts = await api.query<EmailContactList>('email.contact.list', { query: 'fresh-form@example.com' }, { actor: asUser(a.userId), orgId: a.orgId });
      const freshHist = await api.query<{ events: Array<{ evidence: Record<string, unknown> }> }>(
        'email.consent.history',
        { contactPointId: freshContacts.contacts[0]!.id },
        { actor: asUser(a.userId), orgId: a.orgId },
      );
      expect(freshHist.events[0]?.evidence).toMatchObject({ consentTextVersion: 'v2' });
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }

    // 5. Concurrent CSV import vs PDPL erasure on a brand-new email serializes via mail_suppression bucket locks
    //    so zero unerased PII survives regardless of which transaction runs first.
    const raceTopic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Race Topic ${randomUUID().slice(0, 6)}`, preferenceText: 'Race checks', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const raceEmail = `race-pdpl-${randomUUID().slice(0, 8)}@example.com`;
    const [raceImportRes, raceEraseRes] = await Promise.all([
      api.execute<EmailImportCommitResult>(
        'email.import.commit',
        {
          topicId: raceTopic.id,
          consentMode: 'import_attested',
          attestation: {
            source: 'front_desk',
            basis: 'in_person',
            consentedAt: new Date().toISOString(),
            legalConfirmed: true,
          },
          rows: [{ email: raceEmail, name: 'Race PDPL Target' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
      api.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: raceEmail },
        { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ]);
    expect(raceImportRes).toBeDefined();
    expect(raceEraseRes).toBeDefined();
    const raceRemainingParties = await admin<{ id: string }>(
      `SELECT id FROM ludy_kernel.party
        WHERE org_id = $1 AND ((email IS NOT NULL AND pg_catalog.lower(email) = $2) OR name = 'Race PDPL Target')`,
      [a.orgId, raceEmail],
    );
    expect(raceRemainingParties).toHaveLength(0);
    const raceRemainingCps = await admin<{ id: string }>(
      `SELECT id FROM ludy_kernel.contact_point
        WHERE org_id = $1 AND erased_at IS NULL AND pg_catalog.lower(value_norm) = $2`,
      [a.orgId, raceEmail],
    );
    expect(raceRemainingCps).toHaveLength(0);
    const raceSuppressions = await admin<{ reason: string; lifted_at: Date | null }>(
      `SELECT reason, lifted_at FROM ludy_kernel.mail_suppression
        WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2) AND lifted_at IS NULL`,
      [a.orgId, raceEmail],
    );
    expect(raceSuppressions).toHaveLength(1);
    expect(raceSuppressions[0]?.reason).toBe('erasure');
  });

  it('migrates pre-upgrade form:<uuid-slug> opt_in_token and consent_event rows to form_id:<id> without colliding with form A (#6306)', async () => {
    const upgDbName = `ludy_test_e5_upg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${upgDbName}`);
    await root.end();

    const preRoot = mkdtempSync(join(tmpdir(), 'ludy-email-6306-before-'));
    const beforeDir = join(preRoot, 'migrations');
    const beforeVariantsDir = join(preRoot, 'shared-variants');
    mkdirSync(beforeDir, { recursive: true });
    mkdirSync(beforeVariantsDir, { recursive: true });
    let upgAppPool: pg.Pool | undefined;
    let upgWorkerPool: pg.Pool | undefined;
    try {
      const sqlNames = readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql'));
      const guardFile = sqlNames.find((n) => n.endsWith('_ludy_email_consent_pii_guard.sql'));
      if (!guardFile) throw new Error('Missing _ludy_email_consent_pii_guard.sql migration');
      const cutoverVer = guardFile.slice(0, 14);
      const keptMigrations = new Set(sqlNames.filter((n) => n.slice(0, 14) < cutoverVer));
      for (const name of keptMigrations) {
        copyFileSync(join(MIGRATIONS, name), join(beforeDir, name));
      }
      const variantsSource = fileURLToPath(new URL('../../../supabase/shared-variants', import.meta.url));
      if (existsSync(variantsSource)) {
        for (const name of readdirSync(variantsSource)) {
          if (keptMigrations.has(name)) symlinkSync(join(variantsSource, name), join(beforeVariantsDir, name));
        }
      }
      const upgBase = new URL(ADMIN as string);
      upgBase.pathname = `/${upgDbName}`;
      const upgAdminUrl = upgBase.toString();

      await migrate({ adminUrl: upgAdminUrl, dir: beforeDir, sharedVariantsDir: beforeVariantsDir });
      await setRolePasswords(upgAdminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

      const appU = new URL(upgAdminUrl);
      appU.username = 'ludy_app';
      appU.password = 'test-app-pw';
      const workerU = new URL(upgAdminUrl);
      workerU.username = 'ludy_worker';
      workerU.password = 'test-worker-pw';
      upgAppPool = createPool({ connectionString: appU.toString(), max: 2 });
      upgWorkerPool = createPool({ connectionString: workerU.toString(), max: 2 });
      const registered = { commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
      const upgApi = new Runtime(createDb(upgAppPool), { manifests: TEST_MANIFESTS }).register(registered);
      const upgWorker = new Runtime(createDb(upgWorkerPool), { manifests: TEST_MANIFESTS }).register(registered);

      const tag = `upg-${randomUUID().slice(0, 8)}`;
      const uid = await upsertIdentity(createDb(upgAppPool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
      const { orgId } = await createOrg(upgApi, asUser(uid), 'Công ty Nâng cấp', randomUUID());
      const topic = await upgApi.execute<EmailTopic>(
        'email.topic.create',
        { name: 'Bản tin', preferenceText: 'Tin tức', isDefault: true },
        { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
      );
      const formA = await upgApi.execute<EmailSignupForm>(
        'email.signup_form.create',
        { slug: `form-a-${randomUUID().slice(0, 8)}`, title: 'Form A', topicId: topic.id, consentText: 'Đồng ý', doubleOptIn: true, enabled: true },
        { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
      );
      const formB = await upgApi.execute<EmailSignupForm>(
        'email.signup_form.create',
        { slug: formA.id, title: 'Form B', topicId: topic.id, consentText: 'Đồng ý', doubleOptIn: true, enabled: true },
        { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
      );
      const formC = await upgApi.execute<EmailSignupForm>(
        'email.signup_form.create',
        { slug: `form-c-${randomUUID().slice(0, 8)}`, title: 'Form C', topicId: topic.id, consentText: 'Đồng ý', doubleOptIn: true, enabled: true },
        { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
      );

      const upgAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
        const client = new pg.Client({ connectionString: upgAdminUrl });
        await client.connect();
        try {
          return (await client.query<T>(text, params)).rows;
        } finally {
          await client.end();
        }
      };

      await upgAdmin(
        `UPDATE ludy_email.signup_form SET consent_text_version = 'summer-2026' WHERE org_id = $1 AND id = $2`,
        [orgId, formB.id],
      );
      // Submit twice under 'summer-2026' (legacy form:<formA.id>, i.e. form B's slug) before the form is updated to 'v2'.
      const tokenHash = 'b'.repeat(64);
      const tokenHash2 = 'd'.repeat(64);
      const metaHash = 'c'.repeat(64);
      await upgAdmin(
        `SELECT ludy_email.signup_form_submit($1, 'legacy-b@example.com', 'Legacy B', $2, $3)`,
        [formB.slug, tokenHash, metaHash],
      );
      await upgAdmin(
        `SELECT ludy_email.signup_form_submit($1, 'legacy-b2@example.com', 'Legacy B2', $2, $3)`,
        [formB.slug, tokenHash2, metaHash],
      );
      // Even if form B's version is updated to 'v2' (and forms A & C stay on legacy non-conforming versions) before upgrade,
      // existing tokens/events must map consistently per org+original version and never be rewritten to the newer 'v2' text version.
      await upgAdmin(
        `UPDATE ludy_email.signup_form SET consent_text_version = 'v2' WHERE org_id = $1 AND id = $2`,
        [orgId, formB.id],
      );
      await upgAdmin(
        `UPDATE ludy_email.signup_form SET consent_text_version = '2026-12' WHERE org_id = $1 AND id = $2`,
        [orgId, formA.id],
      );
      await upgAdmin(
        `UPDATE ludy_email.signup_form SET consent_text_version = 'fall-2026' WHERE org_id = $1 AND id = $2`,
        [orgId, formC.id],
      );

      // Seed a pre-upgrade CSV double_opt_in contact with two retry opt_in_token_put rows sharing the same
      // consent_event (and mail_id IS NULL); backfill must preserve both unconsumed retry tokens across upgrade.
      const csvRetryCpId = randomUUID();
      const csvRetryPartyId = randomUUID();
      const csvRetryEventId = randomUUID();
      const csvRetryTok1 = 'f'.repeat(64);
      const csvRetryTok2 = '0'.repeat(64);
      await upgAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', 'CSV Retry', 'csv-retry-legacy@example.com', 'external')`,
        [orgId, csvRetryPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'csv-retry-legacy@example.com', 'external')`,
        [orgId, csvRetryCpId, csvRetryPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
         VALUES ($1, $2, $3, $4, 'opt_in', 'double_opt_in', 'import:system', '{"consentTextVersion":"v1"}'::jsonb, now() - interval '3 minutes', now() - interval '3 minutes')`,
        [orgId, csvRetryEventId, csvRetryCpId, topic.id],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
         VALUES ($1, $2, $3, $4, 'import:system', 'v1', now() + interval '1 day', now() - interval '2 minutes'),
                ($1, $2, $3, $5, 'import:system', 'v1', now() + interval '1 day', now() - interval '1 minute')`,
        [orgId, csvRetryCpId, topic.id, csvRetryTok1, csvRetryTok2],
      );

      // Seed a pre-upgrade ambiguous multi-import history (import #1 -> opt_out -> import #2 -> legacy token
      // emitted later without consent_event_id); backfill must invalidate it instead of binding it to import #2.
      const csvAmbCpId = randomUUID();
      const csvAmbPartyId = randomUUID();
      const csvAmbTok = 'a'.repeat(64);
      await upgAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', 'CSV Ambiguous', 'csv-ambig-legacy@example.com', 'external')`,
        [orgId, csvAmbPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'csv-ambig-legacy@example.com', 'external')`,
        [orgId, csvAmbCpId, csvAmbPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
         VALUES ($1, $2, $3, 'opt_in', 'double_opt_in', 'import:system', '{"consentTextVersion":"v1"}'::jsonb, now() - interval '6 minutes', now() - interval '6 minutes'),
                ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:one_click', '{}'::jsonb, now() - interval '5 minutes', now() - interval '5 minutes'),
                ($1, $2, $3, 'opt_in', 'double_opt_in', 'import:system', '{"consentTextVersion":"v1"}'::jsonb, now() - interval '4 minutes', now() - interval '4 minutes')`,
        [orgId, csvAmbCpId, topic.id],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
         VALUES ($1, $2, $3, $4, 'import:system', 'v1', now() + interval '1 day', now() - interval '30 seconds')`,
        [orgId, csvAmbCpId, topic.id, csvAmbTok],
      );

      // Seed a pre-upgrade CSV token issued AFTER the contact later signed up via formC:
      // pre-upgrade opt_in_token_put copied formC's source onto the CSV token (no email.signup.confirm mail_message),
      // so backfill and signup_form_confirm must invalidate it instead of matching formC.
      const csvMislabeledCpId = randomUUID();
      const csvMislabeledPartyId = randomUUID();
      const csvMislabeledTok = '9'.repeat(64);
      await upgAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', 'CSV Mislabeled', 'csv-mislabeled-legacy@example.com', 'external')`,
        [orgId, csvMislabeledPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'csv-mislabeled-legacy@example.com', 'external')`,
        [orgId, csvMislabeledCpId, csvMislabeledPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
         VALUES ($1, $2, $3, 'opt_in', 'double_opt_in', 'import:system', '{"consentTextVersion":"v1"}'::jsonb, now() - interval '6 minutes', now() - interval '6 minutes'),
                ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:one_click', '{}'::jsonb, now() - interval '5 minutes', now() - interval '5 minutes'),
                ($1, $2, $3, 'opt_in', 'double_opt_in', $4, '{"consentTextVersion":"fall-2026"}'::jsonb, now() - interval '4 minutes', now() - interval '4 minutes')`,
        [orgId, csvMislabeledCpId, topic.id, `form:${formC.slug}`],
      );
      await upgAdmin(
        `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, 'fall-2026', now() + interval '1 day', now() - interval '30 seconds')`,
        [orgId, csvMislabeledCpId, topic.id, csvMislabeledTok, `form:${formC.slug}`],
      );

      // Seed a pre-upgrade contact suppressed at T-10m, hit by a repeat complaint mail_event,
      // and lifted strictly after the complaint; plus a manual-suppressed contact with an unsubscribe:all
      // event lifted strictly after unsubscribe. Backfill migration 20270421100000 must populate
      // last_blocked_at and last_unsubscribed_at on lifted rows so CSV import_attested with an earlier consentedAt is skipped.
      const upgTopicB = await upgApi.execute<EmailTopic>(
        'email.topic.create',
        { name: 'Bản tin phụ Nâng cấp', preferenceText: 'Tin phụ', isDefault: false },
        { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
      );
      const upgRepeatPartyId = randomUUID();
      const upgRepeatCpId = randomUUID();
      await upgAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', 'Upg Repeat Comp', 'upg-repeat-comp@example.com', 'user')`,
        [orgId, upgRepeatPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'upg-repeat-comp@example.com', 'user')`,
        [orgId, upgRepeatCpId, upgRepeatPartyId],
      );
      const upgRepeatHash = (await upgAdmin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('upg-repeat-comp@example.com') AS h"))[0]!.h;
      const upgRepeatMailId = randomUUID();
      await upgAdmin(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, created_at)
         VALUES ($1, $2, 'marketing', 'unsubscribe_all', now() - interval '10 minutes')`,
        [orgId, upgRepeatHash],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
         VALUES ($1, $2, 'marketing', 'email.test', 'email.test', 'upg-repeat-comp@example.com', $3, 'Upg Comp', '{}'::jsonb, $4, 'sending', now() - interval '9 minutes', now() - interval '9 minutes')`,
        [orgId, upgRepeatMailId, upgRepeatHash, `<${upgRepeatMailId}@ludy.test>`],
      );
      await upgAdmin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent', sent_at = now() - interval '9 minutes'
          WHERE org_id = $1 AND id = $2`,
        [orgId, upgRepeatMailId],
      );
      const [upgRepeatEv] = await upgAdmin<{ created_at: Date }>(
        `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at, created_at, detail)
         VALUES ($1, $2, 'smtp', $3, 'complaint', now() - interval '6 minutes', now() - interval '6 minutes', '{}'::jsonb)
         RETURNING created_at`,
        [orgId, upgRepeatMailId, `upg-ev-${upgRepeatMailId}`],
      );
      const upgRepeatCompAtMs = upgRepeatEv!.created_at.getTime();
      await upgAdmin(
        `UPDATE ludy_kernel.mail_suppression
            SET lifted_at = $4, lifted_by = $3, lift_reason = 'double_opt_in'
          WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NULL`,
        [orgId, upgRepeatHash, uid, new Date(upgRepeatCompAtMs + 1000)],
      );

      const upgManualPartyId = randomUUID();
      const upgManualCpId = randomUUID();
      const upgManualMailId = randomUUID();
      await upgAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', 'Upg Manual Unsub', 'upg-manual-unsub@example.com', 'user')`,
        [orgId, upgManualPartyId],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'upg-manual-unsub@example.com', 'user')`,
        [orgId, upgManualCpId, upgManualPartyId],
      );
      const upgManualHash = (await upgAdmin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('upg-manual-unsub@example.com') AS h"))[0]!.h;
      await upgAdmin(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, created_at)
         VALUES ($1, $2, 'marketing', 'manual', now() - interval '10 minutes')`,
        [orgId, upgManualHash],
      );
      await upgAdmin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
         VALUES ($1, $2, 'marketing', 'email.test', 'email.test', 'upg-manual-unsub@example.com', $3, 'Upg Manual', '{}'::jsonb, $4, 'sending', now() - interval '9 minutes', now() - interval '9 minutes')`,
        [orgId, upgManualMailId, upgManualHash, `<${upgManualMailId}@ludy.test>`],
      );
      await upgAdmin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent', sent_at = now() - interval '9 minutes'
          WHERE org_id = $1 AND id = $2`,
        [orgId, upgManualMailId],
      );
      const [upgManualEv] = await upgAdmin<{ created_at: Date }>(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
         VALUES ($1, $2, $3, 'opt_out', 'form', 'unsubscribe:all', pg_catalog.jsonb_build_object('mailId', $4::text), now() - interval '6 minutes', now() - interval '6 minutes')
         RETURNING created_at`,
        [orgId, upgManualCpId, topic.id, upgManualMailId],
      );
      const upgManualUnsubAtMs = upgManualEv!.created_at.getTime();
      await upgAdmin(
        `UPDATE ludy_kernel.mail_suppression
            SET lifted_at = $4, lifted_by = $3, lift_reason = 'double_opt_in'
          WHERE org_id = $1 AND to_hash = $2 AND lifted_at IS NULL`,
        [orgId, upgManualHash, uid, new Date(upgManualUnsubAtMs + 1000)],
      );

      await upgAppPool.end();
      upgAppPool = undefined;

      // Step 1 (guard DDL migration only, before backfill/validate migration runs):
      // submitting or disabling an un-backfilled form ('2026-12') and confirming a pre-upgrade token ('form:<slug>', 'summer-2026') succeed.
      copyFileSync(join(MIGRATIONS, guardFile), join(beforeDir, guardFile));
      await migrate({ adminUrl: upgAdminUrl, dir: beforeDir, sharedVariantsDir: beforeVariantsDir });

      await expect(
        upgAdmin(`SELECT ludy_email.signup_form_submit($1, 'mid-a@example.com', 'Mid A', $2, $3)`, [formA.slug, 'e'.repeat(64), metaHash]),
      ).resolves.toHaveLength(1);
      await expect(
        upgAdmin(`UPDATE ludy_email.signup_form SET enabled = false WHERE org_id = $1 AND id = $2`, [orgId, formA.id]),
      ).resolves.toBeDefined();
      await expect(upgAdmin(`SELECT ludy_email.signup_form_confirm($1)`, [tokenHash])).resolves.toHaveLength(1);
      const [midConfirmEvent] = await upgAdmin<{ source: string; version: string }>(
        `SELECT ce.source, ce.evidence ->> 'consentTextVersion' AS version
           FROM ludy_email.consent_event ce
          WHERE ce.org_id = $1 AND ce.action = 'confirm'
          ORDER BY ce.created_at DESC
          LIMIT 1`,
        [orgId],
      );
      expect(midConfirmEvent?.source).toBe(`form_id:${formB.id}`);
      expect(midConfirmEvent?.version).toMatch(/^legacy-[0-9a-f]{16}$/);

      // Step 2 (backfill + validate migration): finishes normalizing remaining un-consumed tokens and untouched forms, and drops temp trigger.
      await migrate({ adminUrl: upgAdminUrl, dir: MIGRATIONS });

      const [migratedFormA] = await upgAdmin<{ consent_text_version: string }>(
        `SELECT consent_text_version FROM ludy_email.signup_form WHERE org_id = $1 AND id = $2`,
        [orgId, formA.id],
      );
      expect(migratedFormA?.consent_text_version).toMatch(/^legacy-[0-9a-f]{16}$/);

      const [migratedFormC] = await upgAdmin<{ consent_text_version: string }>(
        `SELECT consent_text_version FROM ludy_email.signup_form WHERE org_id = $1 AND id = $2`,
        [orgId, formC.id],
      );
      expect(migratedFormC?.consent_text_version).toMatch(/^legacy-[0-9a-f]{16}$/);

      const tempTriggers = await upgAdmin(
        `SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'a_signup_form_legacy_version_norm' AND NOT tgisinternal`,
      );
      expect(tempTriggers).toHaveLength(0);

      const [migratedFormB] = await upgAdmin<{ consent_text_version: string }>(
        `SELECT consent_text_version FROM ludy_email.signup_form WHERE org_id = $1 AND id = $2`,
        [orgId, formB.id],
      );
      expect(migratedFormB?.consent_text_version).toBe('v2');

      const [migratedToken] = await upgAdmin<{ source: string; consent_text_version: string; contact_point_id: string }>(
        `SELECT source, consent_text_version, contact_point_id
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND token_sha256 = $2`,
        [orgId, tokenHash],
      );
      const [migratedToken2] = await upgAdmin<{
        id: string;
        source: string;
        consent_text_version: string;
        contact_point_id: string;
        consent_event_id: string | null;
        mail_id: string | null;
      }>(
        `SELECT id, source, consent_text_version, contact_point_id, consent_event_id, mail_id
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND token_sha256 = $2`,
        [orgId, tokenHash2],
      );
      const [expectedPreUpgradeMail] = await upgAdmin<{ id: string }>(
        `SELECT id
           FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.signup.confirm' AND source_id = $2`,
        [orgId, migratedToken2!.id],
      );
      expect(migratedToken?.source).toBe(`form_id:${formB.id}`);
      expect(migratedToken?.consent_text_version).toBe(midConfirmEvent?.version);
      expect(migratedToken2?.source).toBe(`form_id:${formB.id}`);
      expect(migratedToken2?.consent_text_version).toBe(midConfirmEvent?.version);
      expect(migratedToken2?.consent_text_version).not.toBe('v2');
      expect(migratedToken2?.consent_event_id).toBeTruthy();
      expect(migratedToken2?.mail_id).toBe(expectedPreUpgradeMail?.id);

      const csvRetryRowsAfterUpgrade = await upgAdmin<{ token_sha256: string; consent_event_id: string | null; consumed_at: Date | null }>(
        `SELECT token_sha256, consent_event_id, consumed_at
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND contact_point_id = $2
          ORDER BY created_at ASC`,
        [orgId, csvRetryCpId],
      );
      expect(csvRetryRowsAfterUpgrade).toHaveLength(2);
      expect(csvRetryRowsAfterUpgrade[0]?.consent_event_id).toBe(csvRetryEventId);
      expect(csvRetryRowsAfterUpgrade[1]?.consent_event_id).toBe(csvRetryEventId);
      expect(csvRetryRowsAfterUpgrade[0]?.consumed_at).toBeNull();
      expect(csvRetryRowsAfterUpgrade[1]?.consumed_at).toBeNull();

      const [csvAmbAfterUpgrade] = await upgAdmin<{ consent_event_id: string | null; consumed_at: Date | null }>(
        `SELECT consent_event_id, consumed_at
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND token_sha256 = $2`,
        [orgId, csvAmbTok],
      );
      expect(csvAmbAfterUpgrade?.consent_event_id).toBeNull();
      expect(csvAmbAfterUpgrade?.consumed_at).not.toBeNull();

      // Even before backfill consumes it, signup_form_confirm rejects an un-backfilled import:% token
      // whenever 2+ prior double_opt_in events exist for (org, contact_point, topic).
      const csvAmbLiveTok = '1'.repeat(64);
      await upgAdmin(
        `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
         VALUES ($1, $2, $3, $4, 'import:system', 'v1', now() + interval '1 day', now())`,
        [orgId, csvAmbCpId, topic.id, csvAmbLiveTok],
      );
      const [ambConfirmResult] = await upgAdmin<{ signup_form_confirm: unknown }>(
        `SELECT ludy_email.signup_form_confirm($1)`,
        [csvAmbLiveTok],
      );
      expect(ambConfirmResult?.signup_form_confirm).toBeNull();

      const [csvMislabeledAfterUpgrade] = await upgAdmin<{ consent_event_id: string | null; consumed_at: Date | null }>(
        `SELECT consent_event_id, consumed_at
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND token_sha256 = $2`,
        [orgId, csvMislabeledTok],
      );
      expect(csvMislabeledAfterUpgrade?.consent_event_id).toBeNull();
      expect(csvMislabeledAfterUpgrade?.consumed_at).not.toBeNull();

      // Without an email.signup.confirm mail_message pointing at ot.id, signup_form_confirm rejects
      // an un-backfilled form_id:* token rather than matching the newer form signup event.
      const csvMislabeledLiveTok = '8'.repeat(64);
      await upgAdmin(
        `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 day', now())`,
        [orgId, csvMislabeledCpId, topic.id, csvMislabeledLiveTok, `form_id:${formC.id}`, migratedFormC!.consent_text_version],
      );
      const [mislabeledConfirmResult] = await upgAdmin<{ signup_form_confirm: unknown }>(
        `SELECT ludy_email.signup_form_confirm($1)`,
        [csvMislabeledLiveTok],
      );
      expect(mislabeledConfirmResult?.signup_form_confirm).toBeNull();

      // Retrying the same pre-upgrade CSV request post-upgrade (mail_id now set, source_id = consent_event_id)
      // keeps pre-upgrade attempt 1 valid alongside the post-upgrade retry token.
      const postUpgradeCsvMailId = randomUUID();
      await upgAdmin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
         VALUES ($1, $2, 'transactional', 'email.import.commit', $3, 'email.signup_confirm', 'csv-retry-legacy@example.com',
                 ludy_kernel.mail_address_hash('csv-retry-legacy@example.com'), 'Retry', $4::jsonb, $5, 'sending', now(), now())`,
        [
          orgId,
          postUpgradeCsvMailId,
          csvRetryEventId,
          JSON.stringify({
            contactPointId: csvRetryCpId,
            topicId: topic.id,
            orgName: 'Legacy',
            topicName: topic.name,
            preferenceText: topic.preferenceText,
            source: 'import:system',
            consentTextVersion: 'v1',
          }),
          `<${postUpgradeCsvMailId}@ludy.test>`,
        ],
      );
      await expect(
        upgWorker.execute(
          'email.opt_in_token.issue',
          {
            contactPointId: csvRetryCpId,
            topicId: topic.id,
            messageId: postUpgradeCsvMailId,
            wrapKey: 'e'.repeat(64),
          },
          { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
        ),
      ).resolves.toMatchObject({ sealedToken: expect.any(String) });

      // Confirming via the FIRST pre-upgrade retry token succeeds cleanly (not invalidated by pre/post-upgrade retries).
      const [confirmFirstRetry] = await upgAdmin<{ res: Record<string, unknown> | null }>(
        `SELECT ludy_email.signup_form_confirm($1) AS res`,
        [csvRetryTok1],
      );
      expect(confirmFirstRetry?.res).toMatchObject({ topicName: topic.name });
      // After confirm, opt_in_token_put refuses issuing another token because latest action is no longer pending opt_in/double_opt_in.
      await expect(
        upgWorker.execute(
          'email.opt_in_token.issue',
          {
            contactPointId: csvRetryCpId,
            topicId: topic.id,
            messageId: postUpgradeCsvMailId,
            wrapKey: 'e'.repeat(64),
          },
          { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
      const [csvRetrySub] = await upgAdmin<{ status: string }>(
        `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
        [orgId, csvRetryCpId, topic.id],
      );
      expect(csvRetrySub?.status).toBe('subscribed');

      // Re-issuing an opt-in token post-upgrade from the pre-upgrade consent_event resolves form:<formA.id> (formB's slug)
      // to form_id:<formB.id> and produces the exact same org-scoped keyed surrogate as midConfirmEvent and migratedToken2.
      await upgWorker.execute(
        'email.opt_in_token.issue',
        { contactPointId: migratedToken2!.contact_point_id, topicId: topic.id, wrapKey: 'a'.repeat(64) },
        { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
      );
      const [reissued] = await upgAdmin<{ source: string; consent_text_version: string }>(
        `SELECT source, consent_text_version
           FROM ludy_email.opt_in_token
          WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3
          ORDER BY created_at DESC
          LIMIT 1`,
        [orgId, migratedToken2!.contact_point_id, topic.id],
      );
      expect(reissued?.source).toBe(`form_id:${formB.id}`);
      expect(reissued?.consent_text_version).toBe(migratedToken2?.consent_text_version);

      // Verify pre-upgrade lifted repeat-complaint and manual+unsubscribe:all rows had last_blocked_at /
      // last_unsubscribed_at backfilled so older CSV import_attested consent is skipped.
      const [upgRepeatMsRow] = await upgAdmin<{ last_blocked_at: Date | null; last_unsubscribed_at: Date | null }>(
        `SELECT last_blocked_at, last_unsubscribed_at
           FROM ludy_kernel.mail_suppression
          WHERE org_id = $1 AND to_hash = $2`,
        [orgId, upgRepeatHash],
      );
      expect(upgRepeatMsRow?.last_blocked_at?.getTime()).toBe(upgRepeatCompAtMs);
      expect(upgRepeatMsRow?.last_unsubscribed_at).not.toBeNull();

      const [upgManualMsRow] = await upgAdmin<{ last_unsubscribed_at: Date | null }>(
        `SELECT last_unsubscribed_at
           FROM ludy_kernel.mail_suppression
          WHERE org_id = $1 AND to_hash = $2`,
        [orgId, upgManualHash],
      );
      expect(upgManualMsRow?.last_unsubscribed_at?.getTime()).toBe(upgManualUnsubAtMs);

      const upgPostAppPool = createPool({ connectionString: appU.toString(), max: 2 });
      try {
        const postUpgApi = new Runtime(createDb(upgPostAppPool), { manifests: TEST_MANIFESTS }).register(registered);
        const skippedUpgRepeat = await postUpgApi.execute<EmailImportCommitResult>(
          'email.import.commit',
          {
            topicId: upgTopicB.id,
            consentMode: 'import_attested',
            attestation: {
              source: 'front_desk',
              basis: 'in_person',
              consentedAt: new Date(upgRepeatCompAtMs - 10_000).toISOString(),
              legalConfirmed: true,
            },
            rows: [{ email: 'upg-repeat-comp@example.com' }],
          },
          { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
        );
        expect(skippedUpgRepeat).toMatchObject({
          createdContacts: 0,
          updatedContacts: 0,
          subscribedCount: 0,
          skippedSuppressed: 1,
        });

        const skippedUpgManual = await postUpgApi.execute<EmailImportCommitResult>(
          'email.import.commit',
          {
            topicId: upgTopicB.id,
            consentMode: 'import_attested',
            attestation: {
              source: 'front_desk',
              basis: 'in_person',
              consentedAt: new Date(upgManualUnsubAtMs - 10_000).toISOString(),
              legalConfirmed: true,
            },
            rows: [{ email: 'upg-manual-unsub@example.com' }],
          },
          { actor: asUser(uid), orgId, idempotencyKey: randomUUID() },
        );
        expect(skippedUpgManual).toMatchObject({
          createdContacts: 0,
          updatedContacts: 0,
          subscribedCount: 0,
          skippedSuppressed: 1,
        });
      } finally {
        await upgPostAppPool.end();
      }
    } finally {
      await upgAppPool?.end();
      await upgWorkerPool?.end();
      rmSync(preRoot, { recursive: true, force: true });
      const dropRoot = new pg.Client({ connectionString: ADMIN });
      await dropRoot.connect();
      await dropRoot.query(`DROP DATABASE IF EXISTS ${upgDbName} WITH (FORCE)`);
      await dropRoot.end();
    }
  }, 120_000);

  it('uses PUBLIC_URL (API origin) rather than APP_URL for /-/f/confirm/:token links in split-origin deploys (#6326)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi Split', preferenceText: 'Ưu đãi split-origin', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const slug = `split-${randomUUID().slice(0, 8)}`;
    await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      {
        slug,
        title: 'Đăng ký Split Origin',
        topicId: topic.id,
        consentText: 'Tôi đồng ý nhận email ưu đãi.',
        doubleOptIn: true,
        enabled: true,
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    const webDistDir = mkdtempSync(join(tmpdir(), 'ludy-e5-split-web-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Ludy</title>');
    try {
      const apiOrigin = 'https://api.ludy-test.example';
      const webOrigin = 'https://app.ludy-test.example';
      const cfg = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'e5-split-origin-test-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'jwt',
        PUBLIC_URL: apiOrigin,
        APP_URL: webOrigin,
        CORS_ALLOWED_ORIGINS: webOrigin,
        PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        WEB_DIST: webDistDir,
      });

      const sentMails: OutboundMail[] = [];
      const fakeMailer: MailProvider = {
        name: 'smtp',
        enabled: true,
        sendRetrySafety: 'idempotent',
        send: async (mail) => {
          sentMails.push(mail);
          return { status: 'accepted', providerMessageId: `smtp-split-${sentMails.length}` };
        },
      };

      const app = createHttpApp({
        config: cfg,
        runtime: api,
        store: {} as BlobStore,
        authenticate: createAuthenticator(cfg, createDb(pool)),
        pool,
        aiEnabled: false,
        mailer: fakeMailer,
      });

      // 1. Hosted signup form HTTP POST uses PUBLIC_URL (API origin) rather than APP_URL.
      const submitRes = await app.request(`/-/f/${slug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'split-form@example.com', name: 'Split Form' }),
      });
      expect(submitRes.status).toBe(202);
      expect(await submitRes.json()).toEqual({ status: 'pending_confirmation', doubleOptIn: true });
      expect(sentMails).toHaveLength(1);
      const formMail = sentMails[0]!;
      const formConfirmMatch = /https:\/\/api\.ludy-test\.example\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(formMail.text);
      expect(formConfirmMatch?.[1]).toBeTruthy();
      expect(formMail.html).toContain(`${apiOrigin}/-/f/confirm/${formConfirmMatch![1]!}`);
      expect(formMail.text).not.toContain(webOrigin);
      expect(formMail.html).not.toContain(webOrigin);

      const formToken = formConfirmMatch![1]!;
      const formGetConfirm = await app.request(`/-/f/confirm/${formToken}`);
      expect(formGetConfirm.status).toBe(200);
      const formPostConfirm = await app.request(`/-/f/confirm/${formToken}`, {
        method: 'POST',
        headers: { accept: 'application/json' },
      });
      expect(formPostConfirm.status).toBe(200);
      expect(await formPostConfirm.json()).toMatchObject({ confirmed: true, topic_name: 'Khuyến mãi Split' });

      // 2. Worker queued double opt-in confirmation mail uses apiPublicUrl (PUBLIC_URL) while keeping publicUrl on APP_URL.
      const doiCommit = await api.execute<EmailImportCommitResult>(
        'email.import.commit',
        {
          topicId: topic.id,
          consentMode: 'double_opt_in',
          rows: [{ email: 'split-import@example.com', name: 'Split Import' }],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      expect(doiCommit).toMatchObject({ createdContacts: 1, pendingConfirmCount: 1 });

      const queued = await admin<{ id: string }>(
        "SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'email.signup_confirm' AND to_address = 'split-import@example.com'",
        [a.orgId],
      );
      expect(queued).toHaveLength(1);

      let seenPublicUrl: string | undefined;
      let seenApiPublicUrl: string | undefined;
      const runRes = await runMailJob(
        {
          runtime: worker,
          mailer: fakeMailer,
          templates: {
            ...MAIL_TEMPLATES,
            'email.signup_confirm': {
              async render(input) {
                seenPublicUrl = input.publicUrl;
                seenApiPublicUrl = input.apiPublicUrl;
                return MAIL_TEMPLATES['email.signup_confirm']!.render(input);
              },
            },
          },
          publicUrl: webOrigin,
          apiPublicUrl: apiOrigin,
          bounceDomain: null,
          workerDb,
        },
        { orgId: a.orgId, messageId: queued[0]!.id },
      );
      expect(runRes).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(seenPublicUrl).toBe(webOrigin);
      expect(seenApiPublicUrl).toBe(apiOrigin);
      expect(sentMails).toHaveLength(2);
      const importMail = sentMails[1]!;
      const importConfirmMatch = /https:\/\/api\.ludy-test\.example\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(importMail.text);
      expect(importConfirmMatch?.[1]).toBeTruthy();
      expect(importMail.html).toContain(`${apiOrigin}/-/f/confirm/${importConfirmMatch![1]!}`);
      expect(importMail.text).not.toContain(webOrigin);
      expect(importMail.html).not.toContain(webOrigin);

      const importToken = importConfirmMatch![1]!;
      const importGetConfirm = await app.request(`/-/f/confirm/${importToken}`);
      expect(importGetConfirm.status).toBe(200);
      const importPostConfirm = await app.request(`/-/f/confirm/${importToken}`, {
        method: 'POST',
        headers: { accept: 'application/json' },
      });
      expect(importPostConfirm.status).toBe(200);
      expect(await importPostConfirm.json()).toMatchObject({ confirmed: true, topic_name: 'Khuyến mãi Split' });
    } finally {
      rmSync(webDistDir, { recursive: true, force: true });
    }
  });

  it('counts a suppressed subscribed contact in skippedSuppressed and erases an email probe under all 32 suppression bucket locks (#6399)', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: `Review6399 ${randomUUID().slice(0, 6)}`, preferenceText: 'Review follow-up checks', isDefault: false },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    // Item 3: an already subscribed contact whose address is suppressed is reported, not silently skipped.
    const subscribedEmail = 'sub-suppressed-6399@example.com';
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: subscribedEmail, name: 'Sub Suppressed', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'marketing', 'manual')`,
      [a.orgId, subscribedEmail],
    );
    const suppressedRes = await api.execute<EmailImportCommitResult>(
      'email.import.commit',
      {
        topicId: topic.id,
        consentMode: 'import_attested',
        attestation: { source: 'front_desk', basis: 'in_person', consentedAt: new Date(Date.now() - 86_400_000).toISOString(), legalConfirmed: true },
        rows: [{ email: subscribedEmail }],
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(suppressedRes).toMatchObject({ createdContacts: 0, updatedContacts: 0, subscribedCount: 0, skippedSuppressed: 1 });

    // Item 1: an email erasure takes every suppression bucket lock up front, in ascending order, so a pass-2 re-query
    // never needs a lock below one already held. A bucket the probe address does not use must still be waited on.
    const probeEmail = 'lock-order-6399@example.com';
    await api.execute<EmailContact>(
      'email.contact.create',
      { email: probeEmail, name: 'Lock Order', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    const [hashRow] = await admin<{ h: string }>('SELECT ludy_kernel.mail_address_hash($1) AS h', [probeEmail]);
    const otherBucket = ((Number.parseInt(hashRow!.h.slice(0, 2), 16) & 31) + 1) % 32;
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let holderOpen = true;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_kernel.mail_suppression:' || $1::text || ':b' || $2::text, 0))`, [
        a.orgId,
        otherBucket,
      ]);
      const erasing = api.execute<PersonalDataErasure>('kernel.personal_data.erase', { value: probeEmail }, { actor: asMfa(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() });
      const settled = await Promise.race([erasing.then(() => 'done'), new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 1500))]);
      expect(settled).toBe('waiting');
      await holder.query('COMMIT');
      holderOpen = false;
      await erasing;
    } finally {
      if (holderOpen) await holder.query('ROLLBACK');
      await holder.end();
    }
    const probeHash = hashRow!.h;
    const supRows = await admin<{ reason: string }>(
      "SELECT reason FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = $2 AND scope = 'marketing' AND lifted_at IS NULL",
      [a.orgId, probeHash],
    );
    expect(supRows.map((r) => r.reason)).toEqual(['erasure']);
  });
});
