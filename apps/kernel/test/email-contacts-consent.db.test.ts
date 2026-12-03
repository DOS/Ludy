// SPDX-License-Identifier: AGPL-3.0-only
// Email E5 integration tests on PostgreSQL 17 (issue #542, email plan docs/plan/email.md sections 3.6 & 3.12):
// contact_point backfill and multi-party sharing, append-only consent_event, subscription_guard derivation invariant,
// hosted signup form (/-/f/:form) & double opt-in confirmation (/-/f/confirm/:token) with org_app_on opaque 404,
// CSV import preview + commit (double opt-in and legally attested modes), and PDPL erasure keeping suppression hashes.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailContact,
  EmailContactList,
  EmailImportCommitResult,
  EmailImportPreviewResult,
  EmailSignupForm,
  EmailTopic,
  PersonalDataErasure,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { emailConfirmMailTemplate } from '../src/email-confirm-mail.ts';
import { emailSignupConfirmCommit, emailSignupConfirmView, emailSignupFormSubmit, emailSignupFormView } from '../src/email-signup.ts';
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
      { email: 'hoa@example.com', name: 'Hoa', topicIds: [topic.id], consentBasis: 'in_person', consentSource: 'event:hcmc' },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(contact.subscriptions[0]?.status).toBe('subscribed');

    const history = await api.query<{ events: Array<{ id: string; action: string; basis: string }> }>(
      'email.consent.history',
      { contactPointId: contact.id },
      { actor: asUser(a.userId), orgId: a.orgId },
    );
    expect(history.events).toHaveLength(1);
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
  });
});
