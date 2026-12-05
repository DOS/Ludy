// A person's data under the PDPL (issue #923), on PostgreSQL 17. Finding: an owner or admin looks up an email address,
// a phone number in any common spelling, or a tax code, and gets every matching row of the org with what an erasure
// would do to it; another org's rows never show; members cannot search; a value that is none of these is refused. A
// legal entity the org keeps books for (a household's 12-digit code is its owner's ID number) is found and kept by law,
// the default entity as the org's own (#1312).
// Erasing (owners, R3): the contact fields go, a party nothing in the books names loses its name and tax code too, a
// party in the books keeps them, the mail recipient goes but its hash stays, a report schedule loses the address (and
// goes when nobody is left), and the audit row holds counts only.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { ACTIVITY_SHORT_NUMBER_REASON, createOrg, EXPORT_FORMAT, kernelCommands, kernelQueries, PERSONAL_DATA_COLUMNS, personalDataProbe, UNTOLD_PRIVATE_REASON, upsertIdentity, type PersonalDataColumn } from '@ludy/kernel';
import type { PersonalDataErasure, PersonalDataNotice, PersonalDataResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { PII_TEXT_CASES } from './pii-text-cases.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finding a person in the org (#923)', () => {
  const dbName = `ludy_test_pdpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  // The worker's login, for the system command that turns a notice into notifications (#1678).
  let workerPool: pg.Pool;
  let workerRt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  let org = { orgId: '', owner: '', admin: '', member: '' };
  let other = { orgId: '', owner: '' };
  let person = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@pdpl.test`, name: null });
  const find = (value: string, user = org.owner, orgId = org.orgId) =>
    rt.execute<PersonalDataResult>('kernel.personal_data.find', { value }, { actor: asUser(user), orgId });
  const columns = (result: PersonalDataResult) => result.matches.map((m) => m.column).sort();
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const erase = (value: string, user = org.owner) =>
    rt.execute<PersonalDataErasure>('kernel.personal_data.erase', { value }, { actor: asMfa(user), orgId: org.orgId, idempotencyKey: randomUUID() });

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) });
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) });

    const owner = await identity('owner');
    org = { orgId: (await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`)).orgId, owner, admin: await identity('admin'), member: await identity('member') };
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [org.orgId, org.admin, org.member]),
    );
    const otherOwner = await identity('other');
    other = { orgId: (await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`)).orgId, owner: otherOwner };

    // A person among the org's parties, a mail sent to them, the org's contact; and the same person in another org.
    for (const orgId of [org.orgId, other.orgId]) {
      const { rows } = await admin((c) =>
        c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, email, phone)
           VALUES ($1, 'person', 'Nguyễn Văn Mẫu', '0101234564', 'Mau.Nguyen@example.vn', '+84 912 345 678') RETURNING id`,
          [orgId],
        ),
      );
      if (orgId === org.orgId) person = String(rows[0]?.id);
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, message_id_header, status)
           VALUES ($1, 'transactional', 'social.report_schedule.run', 'social.report', 'mau.nguyen@example.vn', $2, $3, 'queued')`,
          [orgId, 'a'.repeat(63) + '0', `<pdpl-${randomUUID()}@test>`],
        ),
      );
    }
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET contact_email = 'mau.nguyen@example.vn' WHERE org_id = $1`, [org.orgId]));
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

  it('finds an email address in every column that holds one, case aside, with what an erasure does', async () => {
    const result = await find(' mau.nguyen@EXAMPLE.vn ');
    expect(result.kind).toBe('email');
    expect(columns(result)).toEqual(['ludy_kernel.mail_message.to_address', 'ludy_kernel.party.email', 'ludy_kernel.tenant.contact_email']);
    const party = result.matches.find((m) => m.column === 'ludy_kernel.party.email');
    expect(party).toMatchObject({ handling: 'erase', rowId: person, row: { name: 'Nguyễn Văn Mẫu', phone: '+84 912 345 678' } });
    // Only this org's rows.
    expect(result.matches.every((m) => m.row.org_id === org.orgId)).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('finds a phone number however it is spelled, and a tax code', async () => {
    for (const phone of ['0912345678', '0912.345.678', '+84 912 345 678', '84912345678', '(091) 234 5678']) {
      expect(columns(await find(phone)), phone).toContain('ludy_kernel.party.phone');
    }
    const byCode = await find('0101234564');
    expect(byCode.matches.find((m) => m.column === 'ludy_kernel.party.tax_code')).toMatchObject({ handling: 'keep_legal', rowId: person });
  });

  it('is for owners and admins only, and refuses a value that is not an email, a phone or a code', async () => {
    await expect(find('mau.nguyen@example.vn', org.member)).rejects.toMatchObject({ status: 403 });
    await expect(find('Nguyễn Văn Mẫu')).rejects.toMatchObject({ code: 'PERSONAL_DATA_QUERY', status: 422 });
    expect((await find('nobody@example.vn')).matches).toEqual([]);
  });

  // The shared free-text match (#1678, reused by #1948): whole addresses only, the value never read as a pattern,
  // digits however they are spaced, a phone with or without +84, and the redaction that goes with it.
  it('matches and edits out a value inside free text, and refuses a value of another shape (#1678)', async () => {
    const check = async (text: string | null, kind: string, value: string) =>
      admin(async (c) => (await c.query<{ found: boolean; edited: string | null }>(
        `SELECT ludy_kernel.text_mentions($1, $2, $3) AS found, ludy_kernel.text_redact($1, $2, $3, '[đã xóa]') AS edited`,
        [text, kind, value],
      )).rows[0]);
    // The shared table (pii-text-cases.ts), each value read as the finder reads it.
    for (const c of PII_TEXT_CASES) {
      const probe = personalDataProbe(c.value);
      if (!probe) {
        expect(c.redacted, c.name).toBe(c.text);
        continue;
      }
      const value = probe.kind === 'email' ? probe.email : probe.digits;
      expect(await check(c.text, probe.kind, value), c.name).toEqual({ found: c.redacted !== c.text, edited: c.redacted });
    }
    expect(await check(null, 'email', 'a@x.example')).toEqual({ found: false, edited: null });
    // The mark is taken literally: an & or a backslash in it never brings the value back (#1678 review).
    const marked = await admin(async (c) => (await c.query<{ edited: string }>(`SELECT ludy_kernel.text_redact('mail a@x.example.', 'email', 'a@x.example', $1) AS edited`, ['R&D \\1 \\&'])).rows[0]?.edited);
    expect(marked).toBe('mail R&D \\1 \\&.');
    // A value of another shape, or another kind, raises instead of matching nothing.
    for (const [kind, value] of [['email', 'A@X.example'], ['email', 'not an email'], ['digits', '1234'], ['name', 'Nguyễn']]) {
      await expect(check('x', kind as string, value as string), `${kind} ${value}`).rejects.toMatchObject({ code: '22023' });
    }
  });

  // Notes and to-dos (#1678, notes step N9, ADR-0037 section 5): a value among other words. A shared note is listed with
  // its text; private notes and to-dos (always private) are counted per author and never shown, the finder's own
  // included. The finder searches whole addresses and digits however they are spaced.
  it('finds a value inside shared notes, and counts private notes and to-dos per author without their text (#1678)', async () => {
    const [shared, near] = [randomUUID(), randomUUID()];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body, tags) VALUES
           ($1, $2, $4, 'org', 'Khách hàng mới', 'Liên hệ giám đốc: Giam.Doc@khach.example.', '{}'),
           ($1, $3, $4, 'org', 'Địa chỉ khác', 'xgiam.doc@khach.example và giam.doc@khach.example.test', '{}'),
           ($1, ludy_kernel.uuid_v7(), $5, 'private', 'Riêng một', 'gọi giam.doc@khach.example sau 15h', '{}'),
           ($1, ludy_kernel.uuid_v7(), $5, 'private', 'Riêng hai: giam.doc@khach.example', '', '{}'),
           ($1, ludy_kernel.uuid_v7(), $4, 'private', 'Của chủ', 'không liên quan', '{giam.doc@khach.example}')`,
        [org.orgId, shared, near, org.owner, org.member],
      );
      await c.query(
        `INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, details, checklist, sort_key) VALUES
           ($1, $2, 'Gọi giám đốc', 'Số (000) 777.66.55', '[]', 'a0'),
           ($1, $2, 'Gửi hồ sơ', NULL, '[{"text": "gửi tới giam.doc@khach.example", "done": false}]', 'a1')`,
        [org.orgId, org.member],
      );
    });
    const byAuthor = (result: PersonalDataResult) => [...(result.privateItems ?? [])].sort((a, b) => a.authorUserId.localeCompare(b.authorUserId));
    for (const user of [org.owner, org.admin]) {
      const result = await find('giam.doc@khach.example', user);
      // The shared note that holds the whole address, and not the one with longer addresses around it.
      expect(result.matches.filter((m) => m.column.startsWith('ludy_notes.'))).toEqual([
        expect.objectContaining({ column: 'ludy_notes.note.body', handling: 'erase', rowId: shared, row: expect.objectContaining({ visibility: 'org', title: 'Khách hàng mới' }) }),
      ]);
      // The private counts are for owners only (#1678 review: a probe of a guessed value is an oracle).
      if (user === org.admin) expect(result.privateItems).toBeNull();
      else
        expect(byAuthor(result), user).toEqual(
          [
            { authorUserId: org.member, notes: 2, todos: 1 },
            { authorUserId: org.owner, notes: 1, todos: 0 },
          ].sort((a, b) => a.authorUserId.localeCompare(b.authorUserId)),
        );
      // No private text, not even the owner's own.
      for (const secret of ['Riêng một', 'Riêng hai', 'Của chủ', 'Gửi hồ sơ', 'Gọi giám đốc']) expect(JSON.stringify(result), secret).not.toContain(secret);
    }
    // Every search leaves an audit row with who, the kind and the counts, never the value.
    const audits = (
      await admin((c) =>
        c.query<{ actor_id: string; detail: unknown }>(
          `SELECT actor_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.find' AND outcome = 'ok' ORDER BY id DESC LIMIT 2`,
          [org.orgId],
        ),
      )
    ).rows;
    expect(audits.map((a) => a.actor_id)).toEqual([org.admin, org.owner]);
    expect(audits[0]?.detail).toMatchObject({ kind: 'email', matches: 1, private: null });
    expect(audits[1]?.detail).toMatchObject({ kind: 'email', matches: 1, private: { authors: 2, notes: 3, todos: 1 } });
    expect(JSON.stringify(audits)).not.toContain('giam.doc');
    // A phone written with brackets and dots in a to-do's details, found by any spelling.
    for (const phone of ['0007776655', '+84 007 776 655']) {
      expect((await find(phone)).privateItems, phone).toEqual([{ authorUserId: org.member, notes: 0, todos: 1 }]);
    }
    // Nothing for a value no item holds, and nothing from another org.
    expect((await find('nobody@khach.example')).privateItems).toEqual([]);
    expect((await find('giam.doc@khach.example', other.owner, other.orgId)).privateItems).toEqual([]);
  });

  it('edits the value out of shared notes, and deletes the private items a notice named once their authors were told (#1678)', async () => {
    const value = 'thu.ky@khach.example';
    const shared = randomUUID();
    const memberNotes = [randomUUID(), randomUUID()];
    const [unrelated, later] = [randomUUID(), randomUUID()];
    const [memberTodo, adminTodo] = [randomUUID(), randomUUID()];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body, tags) VALUES
           ($1, $2, $6, 'org', 'Gặp THU.KY@khach.example', 'Thư ký: thu.ky@khach.example, số cũ', '{thu.ky@khach.example,khach}'),
           ($1, $3, $7, 'private', 'Riêng A', 'gửi thu.ky@khach.example', '{}'),
           ($1, $4, $7, 'private', 'Riêng B: thu.ky@khach.example', '', '{}'),
           ($1, $5, $7, 'private', 'Riêng C', 'không liên quan', '{}')`,
        [org.orgId, shared, memberNotes[0], memberNotes[1], unrelated, org.owner, org.member],
      );
      await c.query(
        `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, details, checklist, sort_key) VALUES
           ($1, $2, $4, 'Gọi thư ký', 'thu.ky@khach.example', '[]', 'b0'),
           ($1, $3, $5, 'Hồ sơ', NULL, '[{"text": "gửi thu.ky@khach.example", "done": false}]', 'b1')`,
        [org.orgId, memberTodo, adminTodo, org.member, org.admin],
      );
    });
    const privateLeft = async () =>
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `SELECT id FROM ludy_notes.note WHERE org_id = $1 AND visibility = 'private' AND author_user_id = ANY($2) AND id = ANY($4)
             UNION ALL SELECT id FROM ludy_notes.todo WHERE org_id = $1 AND id = ANY($3)`,
            [org.orgId, [org.member], [memberTodo, adminTodo], [...memberNotes, unrelated, later]],
          ),
        )
      ).rows
        .map((r) => r.id)
        .sort();
    const notify = (user = org.owner) =>
      rt.execute<PersonalDataNotice>('kernel.personal_data.notify', { value }, { actor: asMfa(user), orgId: org.orgId, idempotencyKey: randomUUID() });
    const byAuthor = <T extends { authorUserId: string }>(items: readonly T[]) => [...items].sort((a, b) => a.authorUserId.localeCompare(b.authorUserId));

    // Before any notice the erasure edits the shared note and deletes no private item: it says how many it kept.
    const first = await erase(value);
    expect(Object.fromEntries(first.erased.filter((e) => e.column.startsWith('ludy_notes.')).map((e) => [e.column, e.rows]))).toEqual({
      'ludy_notes.note.title': 1,
      'ludy_notes.note.body': 1,
      'ludy_notes.note.tags': 1,
    });
    expect(first.kept.filter((k) => k.column.startsWith('ludy_notes.'))).toEqual([
      { column: 'ludy_notes.note', rows: 2, reason: UNTOLD_PRIVATE_REASON },
      { column: 'ludy_notes.todo', rows: 2, reason: UNTOLD_PRIVATE_REASON },
    ]);
    const note = (await admin((c) => c.query(`SELECT title, body, tags, revision, search @@ ludy_kernel.search_query('khach.example') AS searchable FROM ludy_notes.note WHERE id = $1`, [shared]))).rows[0];
    expect(note).toEqual({ title: 'Gặp [đã xóa]', body: 'Thư ký: [đã xóa], số cũ', tags: ['khach'], revision: 2, searchable: false });
    expect(await privateLeft()).toEqual([...memberNotes, unrelated, memberTodo, adminTodo].sort());

    // Owners only send the notice; it names ids and counts, never the value or the text.
    await expect(notify(org.admin)).rejects.toMatchObject({ status: 403 });
    await expect(notify(org.member)).rejects.toMatchObject({ status: 403 });
    // The member turned this kind off; the notice reaches them anyway.
    await admin((c) => c.query(`INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, 'kernel.personal_data_notice')`, [org.orgId, org.member]));
    const notice = await rt.execute<PersonalDataNotice>('kernel.personal_data.notify', { value }, { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() });
    expect(notice.told).toBe(2);
    expect(byAuthor(notice.authors)).toEqual(
      byAuthor([
        { authorUserId: org.member, notes: 2, todos: 1, meetings: 0 },
        { authorUserId: org.admin, notes: 0, todos: 1, meetings: 0 },
      ]),
    );
    const audit = (
      await admin((c) =>
        c.query<{ detail: { key: string; notes: string[]; todos: string[]; authors: number; event: string } }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.notify' AND outcome = 'ok'`,
          [org.orgId],
        ),
      )
    ).rows;
    expect(audit).toHaveLength(1);
    // Each item as '<id>:<revision>', and the event whose notifications prove the authors were told.
    expect([...(audit[0]?.detail.notes ?? [])].sort()).toEqual(memberNotes.map((id) => `${id}:1`).sort());
    expect([...(audit[0]?.detail.todos ?? [])].sort()).toEqual([memberTodo, adminTodo].map((id) => `${id}:1`).sort());
    const { rows: events } = await admin((c) =>
      c.query<{ id: string; payload: unknown }>(`SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.personal_data.notified'`, [org.orgId]),
    );
    expect(events).toHaveLength(1);
    expect(audit[0]?.detail.event).toBe(events[0]?.id);
    expect(audit[0]?.detail.key).toMatch(/^k1:[0-9a-f]{64}$/);
    // One key per value however a phone is spelled (with 84 or its leading 0), another per value and per org.
    const keys = (
      await admin((c) =>
        c.query<{ same: boolean; other: boolean; org: boolean }>(
          `SELECT ludy_notes.private_notice_key_of($1, 'digits', '84912345678') = ludy_notes.private_notice_key_of($1, 'digits', '0912345678') AS same,
                  ludy_notes.private_notice_key_of($1, 'email', 'thu.ky@khach.example') = ludy_notes.private_notice_key_of($1, 'email', 'khac@khach.example') AS other,
                  ludy_notes.private_notice_key_of($1, 'email', 'thu.ky@khach.example') = ludy_notes.private_notice_key_of($2, 'email', 'thu.ky@khach.example') AS org`,
          [org.orgId, other.orgId],
        ),
      )
    ).rows[0];
    expect(keys).toEqual({ same: true, other: false, org: false });
    for (const secret of ['thu.ky', 'Riêng', 'Gọi thư ký', 'Hồ sơ']) {
      expect(JSON.stringify(audit), secret).not.toContain(secret);
      expect(JSON.stringify(events), secret).not.toContain(secret);
    }

    // Until the worker has told the authors, the erasure deletes nothing.
    expect((await erase(value)).kept.filter((k) => k.column.startsWith('ludy_notes.'))).toEqual([
      { column: 'ludy_notes.note', rows: 2, reason: UNTOLD_PRIVATE_REASON },
      { column: 'ludy_notes.todo', rows: 2, reason: UNTOLD_PRIVATE_REASON },
    ]);
    // The worker turns the event into one notification per author, with counts only.
    await workerRt.execute('kernel.notification.dispatch', { eventId: events[0]?.id }, { actor: { type: 'system', component: 'test' }, orgId: org.orgId });
    const { rows: notes } = await admin((c) =>
      c.query<{ user_id: string; detail: Record<string, string>; subject_id: string | null }>(
        `SELECT user_id, detail, subject_id FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.personal_data_notice' ORDER BY user_id`,
        [org.orgId],
      ),
    );
    expect(notes).toEqual(
      [
        { user_id: org.member, detail: { notes: '2', todos: '1' }, subject_id: null },
        { user_id: org.admin, detail: { notes: '0', todos: '1' }, subject_id: null },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
    );
    // Told just now: the erasure waits 24 hours, so the authors can read the notice and take their items first.
    expect((await erase(value)).kept.filter((k) => k.column.startsWith('ludy_notes.'))).toEqual([
      { column: 'ludy_notes.note', rows: 2, reason: UNTOLD_PRIVATE_REASON },
      { column: 'ludy_notes.todo', rows: 2, reason: UNTOLD_PRIVATE_REASON },
    ]);
    expect(await privateLeft()).toEqual([...memberNotes, unrelated, memberTodo, adminTodo].sort());
    // A day later: the notice's audit row and its notifications moved 25 hours back (the audit trail is append-only,
    // so its trigger is set aside for this one transaction).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '25 hours' WHERE org_id = $1 AND command = 'kernel.personal_data.notify'`, [org.orgId]);
      await c.query(`UPDATE ludy_kernel.notification SET created_at = created_at - interval '25 hours' WHERE org_id = $1 AND kind = 'kernel.personal_data_notice'`, [org.orgId]);
      await c.query('COMMIT');
    });

    // A private note written after the notice was not named, and a to-do changed since it was named at an older
    // revision: the erasure keeps both, and deletes the others.
    await admin((c) => c.query('UPDATE ludy_notes.todo SET revision = revision + 1 WHERE org_id = $1 AND id = $2', [org.orgId, memberTodo]));
    await admin((c) =>
      c.query(`INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body, tags) VALUES ($1, $2, $3, 'private', 'Riêng D', 'thu.ky@khach.example', '{}')`, [
        org.orgId,
        later,
        org.member,
      ]),
    );
    const second = await erase(value);
    expect(Object.fromEntries(second.erased.filter((e) => e.column.startsWith('ludy_notes.')).map((e) => [e.column, e.rows]))).toEqual({
      'ludy_notes.note': 2,
      'ludy_notes.todo': 1,
    });
    expect(second.kept.filter((k) => k.column.startsWith('ludy_notes.'))).toEqual([
      { column: 'ludy_notes.note', rows: 1, reason: UNTOLD_PRIVATE_REASON },
      { column: 'ludy_notes.todo', rows: 1, reason: UNTOLD_PRIVATE_REASON },
    ]);
    expect(await privateLeft()).toEqual([unrelated, later, memberTodo].sort());
    expect((await find(value)).privateItems).toEqual([{ authorUserId: org.member, notes: 1, todos: 1 }]);
    const erasedAudit = (
      await admin((c) =>
        c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`, [
          org.orgId,
        ]),
      )
    ).rows[0];
    expect(erasedAudit?.detail).toMatchObject({
      erased: { 'ludy_notes.note': 2, 'ludy_notes.todo': 1 },
      kept: { 'ludy_notes.note': 1, 'ludy_notes.todo': 1 },
      // The deleted items, by id only.
      private_deleted: { notes: [...memberNotes].sort(), todos: [adminTodo] },
    });
    expect(JSON.stringify(erasedAudit)).not.toContain('thu.ky');
  });

  it('finds, notifies and erases PII in personal todo_list name, sections and todo.tags after 24h notice (#3558)', async () => {
    const value = 'list-pii@khach.example';
    const [memberList, adminList, survivingTodo, taggedTodo] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.todo_list (org_id, id, owner_user_id, name, sections, sort_key) VALUES
           ($1, $2, $4, 'Danh sách của list-pii@khach.example', '[{"id": "s1", "name": "Bình thường"}]'::jsonb, 'c0'),
           ($1, $3, $5, 'Riêng tư', '[{"id": "s2", "name": "Hỏi list-pii@khach.example"}]'::jsonb, 'c1')`,
        [org.orgId, memberList, adminList, org.member, org.admin],
      );
      await c.query(
        `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, tags, list_id, section_id, sort_key) VALUES
           ($1, $2, $4, 'Việc không chứa PII', '{}'::text[], $5, 's1', 'c0'),
           ($1, $3, $4, 'Việc gắn nhãn PII', ARRAY['list-pii@khach.example'], NULL, NULL, 'c1')`,
        [org.orgId, survivingTodo, taggedTodo, org.member, memberList],
      );
    });

    const found = await find(value);
    expect([...(found.privateItems ?? [])].sort((a, b) => a.authorUserId.localeCompare(b.authorUserId))).toEqual(
      [
        { authorUserId: org.member, notes: 0, todos: 2 },
        { authorUserId: org.admin, notes: 0, todos: 1 },
      ].sort((a, b) => a.authorUserId.localeCompare(b.authorUserId)),
    );

    const notice = await rt.execute<PersonalDataNotice>('kernel.personal_data.notify', { value }, { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() });
    expect(notice.told).toBe(2);
    const audit = (
      await admin((c) =>
        c.query<{ detail: { todo_lists?: string[]; todos?: string[] } }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.notify' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
          [org.orgId],
        ),
      )
    ).rows[0];
    expect([...(audit?.detail.todo_lists ?? [])].sort()).toEqual([`${memberList}:1`, `${adminList}:1`].sort());
    expect(audit?.detail.todos ?? []).toEqual([`${taggedTodo}:1`]);

    await workerRt.execute('kernel.notification.dispatch', { eventId: (await admin((c) => c.query<{ id: string }>(`SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.personal_data.notified' ORDER BY id DESC LIMIT 1`, [org.orgId]))).rows[0]?.id }, { actor: { type: 'system', component: 'test' }, orgId: org.orgId });

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '25 hours' WHERE org_id = $1 AND command = 'kernel.personal_data.notify'`, [org.orgId]);
      await c.query(`UPDATE ludy_kernel.notification SET created_at = created_at - interval '25 hours' WHERE org_id = $1 AND kind = 'kernel.personal_data_notice'`, [org.orgId]);
      await c.query('COMMIT');
    });

    const erased = await erase(value);
    expect(Object.fromEntries(erased.erased.filter((e) => e.column.startsWith('ludy_notes.')).map((e) => [e.column, e.rows]))).toEqual({
      'ludy_notes.todo': 3,
    });
    const remainingLists = await admin((c) => c.query(`SELECT id FROM ludy_notes.todo_list WHERE id = ANY($1::uuid[])`, [[memberList, adminList]]));
    expect(remainingLists.rows).toEqual([]);
    const survivingRow = await admin((c) => c.query<{ list_id: string | null; section_id: string | null }>(`SELECT list_id, section_id FROM ludy_notes.todo WHERE id = $1`, [survivingTodo]));
    expect(survivingRow.rows).toEqual([{ list_id: null, section_id: null }]);
    expect((await admin((c) => c.query(`SELECT id FROM ludy_notes.todo WHERE id = $1`, [taggedTodo]))).rows).toEqual([]);

    // Concurrent private_erase vs todo.update on a matched todo inside a matched todo_list locks todo_list -> todo
    // in the same order without Postgres 40P01 deadlock.
    const raceValue = 'race-pii@khach.example';
    const [raceList, raceTodo] = [randomUUID(), randomUUID()];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.todo_list (org_id, id, owner_user_id, name, sections, sort_key) VALUES
           ($1, $2, $3, 'Danh sách race-pii@khach.example', '[{"id": "s1", "name": "Mục 1"}]'::jsonb, 'd0')`,
        [org.orgId, raceList, org.member],
      );
      await c.query(
        `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, tags, list_id, section_id, sort_key) VALUES
           ($1, $2, $3, 'Việc race', ARRAY['race-pii@khach.example'], $4, 's1', 'd0')`,
        [org.orgId, raceTodo, org.member, raceList],
      );
    });
    await rt.execute<PersonalDataNotice>('kernel.personal_data.notify', { value: raceValue }, { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '25 hours' WHERE org_id = $1 AND command = 'kernel.personal_data.notify'`, [org.orgId]);
      await c.query('COMMIT');
    });
    const [eraseOutcome, updateOutcome] = await Promise.allSettled([
      erase(raceValue),
      rt.execute(
        'notes.todo.update',
        {
          todoId: raceTodo,
          revision: 1,
          title: 'Cập nhật song song',
          details: '',
          checklist: [],
          dueOn: null,
          dueTime: null,
          timeZone: 'Asia/Ho_Chi_Minh',
          listId: raceList,
          sectionId: 's1',
        },
        { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ]);
    expect(eraseOutcome.status).toBe('fulfilled');
    if (updateOutcome.status === 'rejected') {
      expect(updateOutcome.reason).toMatchObject({ status: 404 });
    }
  });

  it("finds the legal entities the org keeps books for, kept by law, and the default one as the org's own (#1312)", async () => {
    const exec = <T>(command: string, input: unknown, user = org.owner) =>
      rt.execute<T>(command, input, { actor: asUser(user), orgId: org.orgId, idempotencyKey: randomUUID() });
    await exec('kernel.org.set_tax_code', { taxCode: '0108888881' });
    const household = await exec<{ id: string }>('kernel.legal_entity.create', { name: 'Hộ kinh doanh Phạm Thị Hộ', kind: 'household', taxCode: '079091001234', parentId: null });
    const client = await exec<{ id: string }>('kernel.legal_entity.create', { name: 'Công ty TNHH Khách', kind: 'company', taxCode: '0317777773', parentId: null }, org.admin);

    // The household's 12-digit code, a person's national ID number, in any spelling: the row carries the name.
    const byId = await find('0790 9100 1234');
    expect(byId.matches).toEqual([
      {
        column: 'ludy_kernel.legal_entity.tax_code',
        handling: 'keep_legal',
        reason: expect.stringContaining('national ID number'),
        rowId: household.id,
        row: expect.objectContaining({ name: 'Hộ kinh doanh Phạm Thị Hộ', kind: 'household', is_default: false, org_id: org.orgId }),
      },
    ]);
    // An admin finds a client company the same way; another org does not.
    expect((await find('0317777773', org.admin)).matches).toEqual([
      expect.objectContaining({ column: 'ludy_kernel.legal_entity.tax_code', handling: 'keep_legal', rowId: client.id, row: expect.objectContaining({ name: 'Công ty TNHH Khách' }) }),
    ]);
    expect((await find('079091001234', other.owner, other.orgId)).matches).toEqual([]);
    // The default entity carries the org's own code, as the tenant row does.
    const own = await find('0108888881');
    expect(own.matches.map((m) => [m.column, m.handling]).sort()).toEqual([
      ['ludy_kernel.legal_entity.tax_code', 'keep_org'],
      ['ludy_kernel.tenant.tax_code', 'keep_org'],
    ]);
    expect(own.matches.find((m) => m.column === 'ludy_kernel.legal_entity.tax_code')).toMatchObject({
      reason: expect.stringContaining('default legal entity'),
      row: expect.objectContaining({ is_default: true }),
    });

    // Erasing by the ID number keeps the entity as it is and says why.
    const erased = await erase('079091001234');
    expect(erased.erased).toEqual([]);
    expect(erased.kept).toEqual([{ column: 'ludy_kernel.legal_entity.tax_code', rows: 1, reason: expect.stringContaining('Kept with its books') }]);
    const row = (await admin((c) => c.query('SELECT name, kind, tax_code FROM ludy_kernel.legal_entity WHERE id = $1', [household.id]))).rows[0];
    expect(row).toEqual({ name: 'Hộ kinh doanh Phạm Thị Hộ', kind: 'household', tax_code: '079091001234' });

    // Every override names a boolean column of its table.
    for (const [key, entry] of Object.entries(PERSONAL_DATA_COLUMNS) as Array<[string, PersonalDataColumn]>) {
      if (!entry.override) continue;
      const [schema, table] = key.split('.');
      const { when } = entry.override;
      const { rows } = await admin((c) =>
        c.query<{ type: string }>(`SELECT data_type AS type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`, [
          schema,
          table,
          when,
        ]),
      );
      expect(rows, key).toEqual([{ type: 'boolean' }]);
    }
  });

  it('erases the contact fields and keeps what the books name, telling which and why', async () => {
    // A second person, in the books: a supplier on a recorded invoice (inserted as the superuser without the posting
    // checks, which this test is not about).
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, email, phone, address)
         VALUES ($1, 'person', 'Trần Thị Sổ', '0309876546', 'so.tran@example.vn', '0987 654 321', '1 Đường Sổ') RETURNING id`,
        [org.orgId],
      ),
    );
    const booked = String(rows[0]?.id);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, 'C26TAA', '1', '2026-09-01', 100, 10, 110)`,
        [org.orgId, booked],
      );
      await c.query('COMMIT');
    });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.report_schedule (org_id, name, cadence, weekday, period, recipients, next_run_at, created_by)
         VALUES ($1, 'Báo cáo tuần', 'weekly', 1, 'previous_week', ARRAY['so.tran@example.vn', 'ke.toan@example.vn'], now(), $2),
                ($1, 'Chỉ một người', 'weekly', 1, 'previous_week', ARRAY['SO.TRAN@example.vn', 'so.tran@example.vn'], now(), $2)`,
        [org.orgId, org.owner],
      ),
    );

    // Owners only, with a fresh second factor (R3); an admin may search but not erase.
    expect(columns(await find('so.tran@example.vn', org.admin))).toContain('ludy_kernel.party.email');
    await expect(erase('so.tran@example.vn', org.admin)).rejects.toMatchObject({ status: 403 });
    await expect(erase('so.tran@example.vn', org.member)).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute('kernel.personal_data.erase', { value: 'so.tran@example.vn' }, { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const result = await erase('So.Tran@example.vn');
    expect(Object.fromEntries(result.erased.map((e) => [e.column, e.rows]))).toEqual({
      'ludy_kernel.party.email': 1,
      'ludy_kernel.party.phone': 1,
      'ludy_kernel.party.address': 1,
      'ludy_social.report_schedule.recipients': 2,
    });
    const party = (await admin((c) => c.query('SELECT name, tax_code, email, phone, address FROM ludy_kernel.party WHERE id = $1', [booked]))).rows[0];
    expect(party).toEqual({ name: 'Trần Thị Sổ', tax_code: '0309876546', email: null, phone: null, address: null });
    const schedules = (await admin((c) => c.query('SELECT name, recipients FROM ludy_social.report_schedule WHERE org_id = $1', [org.orgId]))).rows;
    expect(schedules).toEqual([{ name: 'Báo cáo tuần', recipients: ['ke.toan@example.vn'] }]);
    // Erasing by the tax code now keeps the party's name and code, as the books need them.
    const byCode = await erase('0309876546');
    expect(byCode.erased).toEqual([]);
    expect(byCode.kept).toEqual([{ column: 'ludy_kernel.party.tax_code', rows: 1, reason: expect.stringContaining('accounting records') }]);
  });

  it('finds and erases party job_title and website even when the party is kept for accounting records (#6495)', async () => {
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, email, job_title, website)
         VALUES ($1, 'person', 'Nguyễn Hồ Sơ Sổ', '0319876541', 'hoso.so@example.vn', 'Kế toán trưởng (hoso.so@example.vn)', 'https://example.vn/hoso')
         RETURNING id`,
        [org.orgId],
      ),
    );
    const documented = String(rows[0]?.id);
    // Also a separate party with no email/phone/tax_code whose job_title and website mention the probe directly.
    const { rows: freeTextRows } = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, job_title, website)
         VALUES ($1, 'person', 'Liên hệ Không Email', 'Liên hệ: hoso.so@example.vn', 'https://example.vn/u:hoso.so@example.vn')
         RETURNING id`,
        [org.orgId],
      ),
    );
    const unmatched = String(freeTextRows[0]?.id);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, 'C26TAA', '91', '2026-09-02', 200, 20, 220)`,
        [org.orgId, documented],
      );
      await c.query('COMMIT');
    });

    const found = await find('hoso.so@example.vn', org.admin);
    expect(columns(found)).toEqual([
      'ludy_kernel.party.email',
      'ludy_kernel.party.job_title',
      'ludy_kernel.party.job_title',
      'ludy_kernel.party.website',
    ]);

    const erased = await erase('hoso.so@example.vn');
    expect(Object.fromEntries(erased.erased.map((e) => [e.column, e.rows]))).toEqual({
      'ludy_kernel.party.email': 1,
      'ludy_kernel.party.job_title': 2,
      'ludy_kernel.party.website': 2,
    });
    expect(erased.kept).toEqual([]);

    const docRow = (await admin((c) => c.query('SELECT name, tax_code, email, job_title, website FROM ludy_kernel.party WHERE id = $1', [documented]))).rows[0];
    expect(docRow).toEqual({
      name: 'Nguyễn Hồ Sơ Sổ',
      tax_code: '0319876541',
      email: null,
      job_title: null,
      website: null,
    });
    const unmatchedRow = (await admin((c) => c.query('SELECT name, job_title, website FROM ludy_kernel.party WHERE id = $1', [unmatched]))).rows[0];
    expect(unmatchedRow).toEqual({
      name: 'Liên hệ Không Email',
      job_title: null,
      website: null,
    });
  });

  it('keeps the original files of posted invoices naming the party, and says until when they are held (#1009)', async () => {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, '0');
    const until = '2036-10-20T00:00:00.000Z';
    const fileId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      // Without the posting and guard triggers, which this test is not about.
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const party = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, email) VALUES ($1, 'person', 'Lê Văn Giữ', '0312345678', 'giu.le@example.vn') RETURNING id`,
        [org.orgId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, held_until)
         VALUES ($1, $2, $3, $4, 's3:v1', 'hd.xml', 'application/xml', 1, 'upload', $5)`,
        [org.orgId, fileId, sha256, `org/${org.orgId}/${sha256}`, until],
      );
      const doc = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, source_file_id)
         VALUES ($1, $2, 'C26TAA', '77', '2026-09-02', 100, 10, 110, $3) RETURNING id`,
        [org.orgId, party.rows[0]?.id, fileId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-02', 'HĐ 77', 'finance.purchase_document', $2)`,
        [org.orgId, doc.rows[0]?.id],
      );
      await c.query('COMMIT');
    });
    const result = await erase('giu.le@example.vn');
    expect(result.kept).toContainEqual({ column: 'ludy_kernel.file', rows: 1, reason: expect.stringContaining('held in storage until 2036-10-20') });
    const file = (await admin((c) => c.query('SELECT held_until FROM ludy_kernel.file WHERE id = $1', [fileId]))).rows[0];
    expect(file).toEqual({ held_until: new Date(until) });

    // A second posted file of the party with no hold recorded yet: no date is claimed for the group.
    const sha2 = randomUUID().replaceAll('-', '').padEnd(64, '1');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const party = await c.query<{ id: string }>(`SELECT party_id AS id FROM ludy_finance.purchase_document WHERE source_file_id = $1`, [fileId]);
      const second = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 's3:v2', 'hd2.xml', 'application/xml', 1, 'upload')`,
        [org.orgId, second, sha2, `org/${org.orgId}/${sha2}`],
      );
      const doc = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, source_file_id)
         VALUES ($1, $2, 'C26TAA', '78', '2026-09-03', 100, 10, 110, $3) RETURNING id`,
        [org.orgId, party.rows[0]?.id, second],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-03', 'HĐ 78', 'finance.purchase_document', $2)`,
        [org.orgId, doc.rows[0]?.id],
      );
      await c.query('COMMIT');
    });
    const again = await erase('0312345678');
    expect(again.kept).toContainEqual({ column: 'ludy_kernel.file', rows: 2, reason: expect.stringContaining('kept for the legal period') });
  });

  it('includes attached original e-invoice XMLs in the kept evidence count and hold date (#2334)', async () => {
    const pdfSha = randomUUID().replaceAll('-', '').padEnd(64, '2');
    const xmlSha = randomUUID().replaceAll('-', '').padEnd(64, '3');
    const unheldXmlSha = randomUUID().replaceAll('-', '').padEnd(64, '4');
    const pdfFileId = randomUUID();
    const xmlFileId = randomUUID();
    const unheldXmlFileId = randomUUID();
    const proposalId = randomUUID();
    const untilPdf = '2036-11-20T00:00:00.000Z';
    const untilXml = '2036-10-15T00:00:00.000Z';

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const party = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, email) VALUES ($1, 'person', 'Trần Thị Gốc', '0398765432', 'goc.tran@example.vn') RETURNING id`,
        [org.orgId],
      );
      const entity = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [org.orgId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, held_until)
         VALUES ($1, $2, $3, $4, 's3:v1', 'hd-79.pdf', 'application/pdf', 1, 'upload', $5),
                ($1, $6, $7, $8, 's3:v2', 'hd-79.xml', 'application/xml', 1, 'upload', $9)`,
        [org.orgId, pdfFileId, pdfSha, `org/${org.orgId}/${pdfSha}`, untilPdf, xmlFileId, xmlSha, `org/${org.orgId}/${xmlSha}`, untilXml],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, source_file_id, legal_entity_id)
         VALUES ($1, $2, 'finance.purchase_document.record', 'finance.purchase_document.record', 'executed', 'HĐ 79', '{}'::jsonb, $3, $4)`,
        [org.orgId, proposalId, pdfFileId, entity.rows[0]?.id],
      );
      const doc = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, source_file_id, proposal_id)
         VALUES ($1, $2, 'C26TAB', '79', '2026-09-04', 100, 10, 110, $3, $4) RETURNING id`,
        [org.orgId, party.rows[0]?.id, pdfFileId, proposalId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-04', 'HĐ 79', 'finance.purchase_document', $2)`,
        [org.orgId, doc.rows[0]?.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, version, original_of_proposal_id, original_differs, completed_at)
         VALUES ($1, $2, 'einvoice_xml', 'done', 1, $3, false, now())`,
        [org.orgId, xmlFileId, proposalId],
      );
      await c.query('COMMIT');
    });

    // Both the posted PDF and the attached original XML are counted, with the earliest hold date across them.
    const first = await erase('goc.tran@example.vn');
    expect(first.kept).toContainEqual({ column: 'ludy_kernel.file', rows: 2, reason: expect.stringContaining('held in storage until 2036-10-15') });

    // Adding a second attached original XML without a recorded hold drops the date claim across the group.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 's3:v3', 'hd-79-copy.xml', 'application/xml', 1, 'upload')`,
        [org.orgId, unheldXmlFileId, unheldXmlSha, `org/${org.orgId}/${unheldXmlSha}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, version, original_of_proposal_id, original_differs, completed_at)
         VALUES ($1, $2, 'einvoice_xml', 'done', 1, $3, false, now())`,
        [org.orgId, unheldXmlFileId, proposalId],
      );
      await c.query('COMMIT');
    });

    const second = await erase('0398765432');
    expect(second.kept).toContainEqual({ column: 'ludy_kernel.file', rows: 3, reason: expect.stringContaining('kept for the legal period') });
  });

  it('forgets a party the books do not name, drops the mail recipient but keeps its hash, and audits counts only', async () => {
    const result = await erase('mau.nguyen@example.vn');
    expect(Object.fromEntries(result.erased.map((e) => [e.column, e.rows]))).toEqual({
      'ludy_kernel.party.email': 1,
      'ludy_kernel.party.phone': 1,
      'ludy_kernel.party.name': 1,
      'ludy_kernel.party.tax_code': 1,
      'ludy_kernel.mail_message.to_address': 1,
      'ludy_kernel.tenant.contact_email': 1,
    });
    expect(result.kept).toEqual([]);
    const party = (await admin((c) => c.query('SELECT name, tax_code, email, phone FROM ludy_kernel.party WHERE id = $1', [person]))).rows[0];
    expect(party).toEqual({ name: 'Đã xóa theo yêu cầu', tax_code: null, email: null, phone: null });
    const mail = (await admin((c) => c.query('SELECT to_address, to_hash FROM ludy_kernel.mail_message WHERE org_id = $1', [org.orgId]))).rows[0];
    expect(mail).toEqual({ to_address: null, to_hash: 'a'.repeat(63) + '0' });
    // Nothing is left to find, and the other org still has its copy.
    expect((await find('mau.nguyen@example.vn')).matches).toEqual([]);
    expect((await find('mau.nguyen@example.vn', other.owner, other.orgId)).matches.length).toBeGreaterThan(0);
    // The audit row carries the counts, not the address.
    const audit = (
      await admin((c) =>
        c.query<{ detail: unknown }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
          [org.orgId],
        ),
      )
    ).rows[0];
    expect(JSON.stringify(audit)).not.toContain('mau.nguyen');
    expect(audit?.detail).toMatchObject({ kind: 'email', erased: { 'ludy_kernel.party.email': 1 } });
  });

  it("erases a forwarded mail's text with its sender (#779), and leaves the mails of others", async () => {
    const mail = (from: string) =>
      admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.inbound_message (org_id, message_id, from_address, subject, body_text) VALUES ($1, $2, $3, 'Khuyến mãi', 'Chào chị Mẫu, ưu đãi 20%') RETURNING id`, [org.orgId, `<pdpl-${randomUUID()}@test>`, from]));
    const theirs = String((await mail('ban.hang@shop-mau.example')).rows[0]?.id);
    const others = String((await mail('khac@shop-khac.example')).rows[0]?.id);
    expect(columns(await find('ban.hang@shop-mau.example'))).toContain('ludy_kernel.inbound_message.from_address');
    const erased = await erase('ban.hang@shop-mau.example');
    expect(erased.erased).toEqual(expect.arrayContaining([expect.objectContaining({ column: 'ludy_kernel.inbound_message.from_address', rows: 1 }), expect.objectContaining({ column: 'ludy_kernel.inbound_message.body_text', rows: 1 })]));
    const rows = (await admin((c) => c.query<{ id: string; from_address: string | null; body_text: string | null }>('SELECT id, from_address, body_text FROM ludy_kernel.inbound_message WHERE id = ANY($1)', [[theirs, others]]))).rows;
    expect(rows.find((r) => r.id === theirs)).toMatchObject({ from_address: null, body_text: null });
    expect(rows.find((r) => r.id === others)).toMatchObject({ from_address: 'khac@shop-khac.example', body_text: 'Chào chị Mẫu, ưu đãi 20%' });
  });
  // Free text that quotes a person (#1948): the finder searches activity lines, task comments, journal entry
  // descriptions and the reasons on cash and journal vouchers for the value anywhere inside them. The erasure replaces
  // it in activity lines, and keeps the comments (append-only) and the books (kept by law), listed with their reasons;
  // its audit row holds counts only.
  it('finds a person quoted in free text, redacts it in activity lines and keeps the comments and the books (#1948)', async () => {
    const email = 'Tu.Tran@Example.vn';
    const seeded = await admin(async (c) => {
      const line = async (summary: string) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary) VALUES ($1, 'kernel.party', $2, 'party.note', $3) RETURNING id`,
            [org.orgId, person, summary],
          )
        ).rows[0]?.id as string;
      const byEmail = await line(`Đã gửi hợp đồng cho ${email} hôm nay`);
      const byPhone = await line('Gọi chị Tú ở số 0987.654.321 lúc 9 giờ');
      const longer = await line('Mã đơn 0987654321999 không phải số điện thoại');
      const task = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type) VALUES ($1, 'Liên hệ khách', 'human', 'user') RETURNING id`,
          [org.orgId],
        )
      ).rows[0]?.id as string;
      await c.query(`INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type, author_id) VALUES ($1, $2, $3, 'user', $4)`, [
        org.orgId,
        task,
        `Đã hẹn với tu.tran@example.vn`,
        org.owner,
      ]);
      // An entry, a cash receipt and a journal voucher, each entry with balanced lines, in one transaction (the ledger's
      // and the vouchers' checks run at commit).
      const receipt = randomUUID();
      const voucher = randomUUID();
      const lines = (entry: string, debit: string, credit: string) =>
        c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, $3, 100000, 0), ($1, $2, 2, $4, 0, 100000)`,
          [org.orgId, entry, debit, credit],
        );
      await c.query('BEGIN');
      const advance = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-04', $2, 'test.pdpl', $3) RETURNING id`,
          [org.orgId, `Tạm ứng cho ${email}`, randomUUID()],
        )
      ).rows[0]?.id as string;
      await lines(advance, '141', '1111');
      const entry = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-05', 'PT', 'finance.cash_voucher', $2) RETURNING id`,
          [org.orgId, receipt],
        )
      ).rows[0]?.id as string;
      await lines(entry, '1111', '131');
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, number, voucher_date, cash_account, description, amount)
         VALUES ($1, $2, 'cash_receipt', 1, '2026-09-05', '1111', $3, 100000)`,
        [org.orgId, receipt, `Thu tiền của ${email}`],
      );
      const adjustment = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-06', 'PKT', 'finance.journal_voucher', $2) RETURNING id`,
          [org.orgId, voucher],
        )
      ).rows[0]?.id as string;
      await lines(adjustment, '6422', '331');
      await c.query(`INSERT INTO ludy_finance.journal_voucher (org_id, id, number, voucher_date, description) VALUES ($1, $2, 1, '2026-09-06', $3)`, [
        org.orgId,
        voucher,
        `Điều chỉnh theo thư của ${email}`,
      ]);
      await c.query('COMMIT');
      return { byEmail, byPhone, longer };
    });

    const found = await find(email);
    expect(columns(found)).toEqual([
      'ludy_finance.cash_voucher.description',
      'ludy_finance.journal_entry.description',
      'ludy_finance.journal_voucher.description',
      'ludy_kernel.activity.summary',
      'ludy_kernel.task_comment.body',
    ]);
    expect(found.matches.find((m) => m.column === 'ludy_kernel.activity.summary')).toMatchObject({ handling: 'erase', rowId: seeded.byEmail });
    expect(found.matches.find((m) => m.column === 'ludy_kernel.task_comment.body')?.handling).toBe('keep_record');
    expect(found.matches.filter((m) => m.column.startsWith('ludy_finance.')).map((m) => m.handling)).toEqual(['keep_legal', 'keep_legal', 'keep_legal']);
    // A phone however it is spelled, never inside a longer number.
    const byPhone = await find('+84 987 654 321');
    expect(byPhone.matches.filter((m) => m.column === 'ludy_kernel.activity.summary').map((m) => m.rowId)).toEqual([seeded.byPhone]);

    const erased = await erase(email);
    expect(erased.erased).toContainEqual({ column: 'ludy_kernel.activity.summary', rows: 1 });
    for (const column of ['ludy_kernel.task_comment.body', 'ludy_finance.journal_entry.description', 'ludy_finance.cash_voucher.description', 'ludy_finance.journal_voucher.description']) {
      expect(erased.kept, column).toContainEqual({ column, rows: 1, reason: expect.any(String) });
    }
    await erase('0987654321');
    const summaries = (
      await admin((c) => c.query<{ id: string; summary: string }>('SELECT id, summary FROM ludy_kernel.activity WHERE id = ANY($1)', [[seeded.byEmail, seeded.byPhone, seeded.longer]]))
    ).rows;
    const summary = (id: string) => summaries.find((r) => r.id === id)?.summary;
    expect(summary(seeded.byEmail)).toBe('Đã gửi hợp đồng cho [đã xóa] hôm nay');
    expect(summary(seeded.byPhone)).toBe('Gọi chị Tú ở số [đã xóa] lúc 9 giờ');
    expect(summary(seeded.longer)).toBe('Mã đơn 0987654321999 không phải số điện thoại');
    // The kept rows are still there to find, and nothing else is.
    expect(columns(await find(email))).toEqual([
      'ludy_finance.cash_voucher.description',
      'ludy_finance.journal_entry.description',
      'ludy_finance.journal_voucher.description',
      'ludy_kernel.task_comment.body',
    ]);
    const audits = (
      await admin((c) =>
        c.query<{ detail: unknown }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 2`,
          [org.orgId],
        ),
      )
    ).rows;
    expect(JSON.stringify(audits).toLowerCase()).not.toContain('tu.tran');
    expect(JSON.stringify(audits)).not.toMatch(/987.?654/);
  });

  // A number of 8 or 9 digits (an old ID card number) may as well be an amount or a voucher number in a timeline line:
  // the erasure lists those lines with its reason and leaves them as they are; the definer changes nothing for it
  // either (#1948, the coordinator's review).
  it('lists the activity lines a short number matches and leaves them as they are (#1948)', async () => {
    const line = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary) VALUES ($1, 'kernel.party', $2, 'party.note', 'Mã đối chiếu 23456789 của khách') RETURNING id`,
            [org.orgId, person],
          )
        ).rows[0]?.id as string,
    );
    expect((await find('23456789')).matches.filter((m) => m.column === 'ludy_kernel.activity.summary').map((m) => m.rowId)).toEqual([line]);
    const result = await erase('23456789');
    expect(result.erased.map((e) => e.column)).not.toContain('ludy_kernel.activity.summary');
    expect(result.kept).toContainEqual({ column: 'ludy_kernel.activity.summary', rows: 1, reason: ACTIVITY_SHORT_NUMBER_REASON });
    const summary = (await admin((c) => c.query<{ summary: string }>('SELECT summary FROM ludy_kernel.activity WHERE id = $1', [line]))).rows[0]?.summary;
    expect(summary).toBe('Mã đối chiếu 23456789 của khách');
  });

  // More free text (#1961): a task's title and description are redacted where they quote the person, as the owner,
  // even on a closed, tainted task (the task guards hold agents, and taint and status stay); a bank statement
  // line and a journal line's memo are kept, listed with their reasons. A number under 10 digits leaves tasks as they
  // are too.
  it("redacts a person quoted in tasks and keeps bank lines and journal line memos (#1961)", async () => {
    const email = 'Ha.Le@Example.vn';
    const seeded = await admin(async (c) => {
      const task = async (title: string, description: string | null, closed = false) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, description, source, created_by_type, status, tainted)
             VALUES ($1, $2, $3, 'human', 'user', $4, $5) RETURNING id`,
            [org.orgId, title, description, closed ? 'done' : 'todo', closed],
          )
        ).rows[0]?.id as string;
      const byTitle = await task(`Gọi lại cho ${email}`, null);
      const byDescription = await task('Liên hệ khách', 'Số của chị Hà: 0976 543 210, gọi sau 9 giờ', true);
      const short = await task('Đối chiếu mã 34567890', null);
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])).rows[0]?.id;
      await c.query('BEGIN');
      // A statement line as the bank wrote it, inserted without the import's checks, which this test is not about.
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
         VALUES ($1, '1121', $2, 1, '2026-09-07', $3, 250000, $4)`,
        [org.orgId, randomUUID(), `CK tu ${email} thanh toan`, entity],
      );
      await c.query('COMMIT');
      await c.query('BEGIN');
      const entry = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-08', 'Chi phí', 'test.pdpl', $2) RETURNING id`,
          [org.orgId, randomUUID()],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo) VALUES ($1, $2, 1, '6422', 50000, 0, $3), ($1, $2, 2, '1111', 0, 50000, NULL)`,
        [org.orgId, entry, `Hoàn ứng cho ${email}`],
      );
      await c.query('COMMIT');
      return { byTitle, byDescription, short };
    });

    expect(columns(await find(email))).toEqual(['ludy_finance.bank_line.description', 'ludy_finance.journal_line.memo', 'ludy_kernel.task.title']);
    expect((await find('0976543210')).matches.filter((m) => m.column === 'ludy_kernel.task.description').map((m) => m.rowId)).toEqual([seeded.byDescription]);

    const byEmail = await erase(email);
    expect(byEmail.erased).toContainEqual({ column: 'ludy_kernel.task.title', rows: 1 });
    for (const column of ['ludy_finance.bank_line.description', 'ludy_finance.journal_line.memo']) {
      expect(byEmail.kept, column).toContainEqual({ column, rows: 1, reason: expect.any(String) });
    }
    const byPhone = await erase('+84 976 543 210');
    expect(byPhone.erased).toContainEqual({ column: 'ludy_kernel.task.description', rows: 1 });
    const shortNumber = await erase('34567890');
    expect(shortNumber.erased.map((e) => e.column)).not.toContain('ludy_kernel.task.title');
    expect(shortNumber.kept).toContainEqual({ column: 'ludy_kernel.task.title', rows: 1, reason: ACTIVITY_SHORT_NUMBER_REASON });

    const tasks = (
      await admin((c) =>
        c.query<{ id: string; title: string; description: string | null; status: string; tainted: boolean }>(
          'SELECT id, title, description, status, tainted FROM ludy_kernel.task WHERE id = ANY($1)',
          [[seeded.byTitle, seeded.byDescription, seeded.short]],
        ),
      )
    ).rows;
    const row = (id: string) => tasks.find((t) => t.id === id);
    expect(row(seeded.byTitle)).toMatchObject({ title: 'Gọi lại cho [đã xóa]', description: null });
    // The closed, tainted task keeps its status and taint.
    expect(row(seeded.byDescription)).toMatchObject({ title: 'Liên hệ khách', description: 'Số của chị Hà: [đã xóa], gọi sau 9 giờ', status: 'done', tainted: true });
    expect(row(seeded.short)?.title).toBe('Đối chiếu mã 34567890');
  });

  // Only the erase command reaches the redaction: an owner's own context, never a member's or a raw tenant call.
  it('redacts activity lines only in an owner context (#1948)', async () => {
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    const call = async (user: string) => {
      const c = new pg.Client({ connectionString: app.toString() });
      await c.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, user, org.orgId);
        await c.query(`SELECT ludy_kernel.personal_data_redact_activity('email', 'nobody@example.vn')`);
        return 'answered';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };
    expect(await call(org.owner)).toBe('answered');
    expect(await call(org.admin)).toBe('PERSONAL_DATA_OWNER_ONLY');
    expect(await call(org.member)).toBe('PERSONAL_DATA_OWNER_ONLY');
    // Nobody but the API login may call it at all: the tenant and worker roles hold no EXECUTE.
    const grants = await admin(
      async (c) =>
        (
          await c.query<{ role: string; allowed: boolean }>(
            `SELECT r AS role, pg_catalog.has_function_privilege(r, 'ludy_kernel.personal_data_redact_activity(text, text)', 'EXECUTE') AS allowed
               FROM pg_catalog.unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_worker']) AS r`,
          )
        ).rows,
    );
    expect(grants).toEqual([
      { role: 'ludy_app', allowed: true },
      { role: 'ludy_tenant', allowed: false },
      { role: 'ludy_worker', allowed: false },
    ]);
  });

  // MISA AMIS's own refusal text on a pushed voucher (#4015): the registry lists the column, an erasure clears the whole text of a refused row that quotes the value and keeps the row and its state, leaves the
  // codes of our own and the rows of other states and orgs alone, and lists a short number instead of clearing it.
  it("clears MISA AMIS's refusal text that quotes the person and keeps the row's state (#4015)", async () => {
    const email = 'Chi.Mai@Example.vn';
    const seed = async (orgId: string, owner: string) => {
      const entity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
      const channel = randomUUID();
      const connection = randomUUID();
      await admin(async (c) => {
        await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'accounting_misa_amis', $3, 'AMIS thử', $4)", [orgId, channel, entity, owner]);
        await c.query('INSERT INTO ludy_finance.misa_amis_connection (org_id, id, legal_entity_id, channel_connection_id) VALUES ($1, $2, $3, $4)', [orgId, connection, entity, channel]);
      });
      const row = async (state: string, reason: string | null, no: string) => {
        const id = randomUUID();
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_finance.misa_amis_push (org_id, legal_entity_id, connection_id, source_type, source_id, voucher_type, org_refid, org_refno, payload_digest, state, reason)
             VALUES ($1, $2, $3, 'cash_voucher', $4, 4, $5, $6, $7, $8, $9)`,
            [orgId, entity, connection, randomUUID(), id, no, 'a'.repeat(64), state, reason],
          ),
        );
        return id;
      };
      return { row };
    };
    const mine = await seed(org.orgId, org.owner);
    const theirs = await seed(other.orgId, other.owner);
    const quoted = await mine.row('refused', `Đối tượng ${email} chưa có trong danh mục`, 'PC1');
    const quotedLower = await mine.row('refused', 'Không tìm thấy khách chi.mai@example.vn', 'PC2');
    const unrelated = await mine.row('refused', 'Thiếu mã hàng trong dòng 3', 'PC3');
    const ours = await mine.row('failed', 'NOT_IN_AMIS', 'PC4');
    const accepted = await mine.row('accepted', null, 'PC5');
    // A row that is not refused is not touched even if its text quoted the person (the worker writes MISA's text only on a refusal, so this is what the `refused` filter of the definer guards).
    const queuedQuoting = await mine.row('queued', `Texte ${email}`, 'PC8');
    const otherOrg = await theirs.row('refused', `Đối tượng ${email} chưa có trong danh mục`, 'PC6');
    const stored = async (id: string) =>
      (await admin((c) => c.query<{ state: string; reason: string | null; attempts: number; updated_at: Date }>('SELECT state, reason, attempts, updated_at FROM ludy_finance.misa_amis_push WHERE org_refid = $1', [id]))).rows[0];
    const before = await stored(quoted);

    // The finder reports the column, with what an erasure does to it.
    const found = await find(email);
    // The finder lists the text in every state: the two refused rows and the queued one (an erasure clears only the refused ones).
    expect(found.matches.filter((m) => m.column === 'ludy_finance.misa_amis_push.reason')).toHaveLength(3);
    expect(found.matches.find((m) => m.column === 'ludy_finance.misa_amis_push.reason')).toMatchObject({ handling: 'erase' });

    // A short number is listed, not cleared.
    await mine.row('refused', 'Số tiền 12345678 không hợp lệ', 'PC7');
    const shortNumber = await erase('12345678');
    expect(shortNumber.erased.find((e) => e.column === 'ludy_finance.misa_amis_push.reason')?.rows ?? 0).toBe(0);
    expect(shortNumber.kept.find((k) => k.column === 'ludy_finance.misa_amis_push.reason')?.reason).toMatch(/fewer than 10 digits/);

    const erased = await erase(email);
    expect(erased.erased.find((e) => e.column === 'ludy_finance.misa_amis_push.reason')?.rows).toBe(2);
    // The text goes, the row and its state stay (and nothing else about it moves).
    for (const id of [quoted, quotedLower]) expect(await stored(id)).toMatchObject({ state: 'refused', reason: null, attempts: 1 });
    expect((await stored(quoted))?.updated_at).toEqual(before?.updated_at);
    // What does not quote the person, our own codes, other states and another org are as they were.
    expect(await stored(unrelated)).toMatchObject({ state: 'refused', reason: 'Thiếu mã hàng trong dòng 3' });
    expect(await stored(ours)).toMatchObject({ state: 'failed', reason: 'NOT_IN_AMIS' });
    expect(await stored(accepted)).toMatchObject({ state: 'accepted', reason: null });
    expect(await stored(queuedQuoting)).toMatchObject({ state: 'queued', reason: `Texte ${email}` });
    expect(await stored(otherOrg)).toMatchObject({ state: 'refused', reason: `Đối tượng ${email} chưa có trong danh mục` });
    // Of the rows that quoted the person only the one that is not refused is left.
    expect((await find(email)).matches.filter((m) => m.column === 'ludy_finance.misa_amis_push.reason')).toHaveLength(1);
  });

  // The stored results of a MISA catalogue check (#4112): the finder lists a party's row by its tax code, an erasure deletes the party rows of that tax code in the org and leaves an item row, other tax codes and
  // another org's rows alone.
  it("deletes the stored MISA catalogue results of a party by its tax code and leaves the rest (#4112)", async () => {
    const taxCode = '0101234564';
    const seed = async (orgId: string, owner: string) => {
      const entity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
      // The test before this one may have connected the org's default entity already (one connection per entity): that connection is reused.
      let connection = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_finance.misa_amis_connection WHERE org_id = $1 AND legal_entity_id = $2', [orgId, entity]))).rows[0]?.id;
      if (connection === undefined) {
        const channel = randomUUID();
        connection = randomUUID();
        await admin(async (c) => {
          await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'accounting_misa_amis', $3, 'AMIS thử', $4)", [orgId, channel, entity, owner]);
          await c.query('INSERT INTO ludy_finance.misa_amis_connection (org_id, id, legal_entity_id, channel_connection_id) VALUES ($1, $2, $3, $4)', [orgId, connection, entity, channel]);
        });
      }
      const connectionId = connection;
      // A check that waits (its job may have read the tax code before the erasure).
      await admin((c) =>
        c.query("INSERT INTO ludy_finance.misa_amis_match_check (org_id, legal_entity_id, connection_id, params, state, requested_at) VALUES ($1, $2, $3, '{}'::jsonb, 'requested', pg_catalog.now() - interval '5 minutes') ON CONFLICT (org_id, connection_id) DO NOTHING", [orgId, entity, connectionId]),
      );
      return async (kind: string, key: string) => {
        await admin((c) =>
          c.query("INSERT INTO ludy_finance.misa_amis_match (org_id, legal_entity_id, connection_id, kind, match_key, state) VALUES ($1, $2, $3, $4, $5, 'unknown')", [orgId, entity, connectionId, kind, key]),
        );
      };
    };
    const mine = await seed(org.orgId, org.owner);
    const theirs = await seed(other.orgId, other.owner);
    await mine('party', taxCode);
    await mine('party', '0312345678');
    await mine('item', 'DV_CHUNG');
    await theirs('party', taxCode);
    const count = async (orgId: string) => Number((await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.misa_amis_match WHERE org_id = $1', [orgId]))).rows[0]?.n);
    const askedAt = async (orgId: string) => new Date((await admin((c) => c.query<{ requested_at: Date }>('SELECT requested_at FROM ludy_finance.misa_amis_match_check WHERE org_id = $1', [orgId]))).rows[0]!.requested_at).getTime();
    const mineBefore = await askedAt(org.orgId);
    const theirsBefore = await askedAt(other.orgId);

    const found = await find(taxCode);
    expect(found.matches.filter((m) => m.column === 'ludy_finance.misa_amis_match.match_key')).toHaveLength(1);
    const erased = await erase(taxCode);
    expect(erased.erased.find((e) => e.column === 'ludy_finance.misa_amis_match.match_key')?.rows).toBe(1);
    // Of ours the other party and the item stay; the other org's row is untouched.
    expect(await count(org.orgId)).toBe(2);
    expect(await count(other.orgId)).toBe(1);
    expect((await find(taxCode)).matches.filter((m) => m.column === 'ludy_finance.misa_amis_match.match_key')).toHaveLength(0);
    // The waiting check of the org is moved on (its job's record is then ignored and cannot put the code back); another org's check is not touched.
    expect(await askedAt(org.orgId)).toBeGreaterThan(mineBefore);
    expect(await askedAt(other.orgId)).toBe(theirsBefore);
  });

  // A name is never a probe, so the name a catalogue entry was proposed under is erased with the party it was proposed for (#4124).
  it('deletes the name matches of an erased party, its proposal with the candidate name, and leaves another party\'s; it moves a waiting check on', async () => {
    const orgId = org.orgId;
    const entity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    let connectionId = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_finance.misa_amis_connection WHERE org_id = $1 AND legal_entity_id = $2', [orgId, entity]))).rows[0]?.id;
    if (connectionId === undefined) {
      const channel = randomUUID();
      connectionId = randomUUID();
      await admin(async (c) => {
        await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'accounting_misa_amis', $3, 'AMIS thử', $4)", [orgId, channel, entity, org.owner]);
        await c.query('INSERT INTO ludy_finance.misa_amis_connection (org_id, id, legal_entity_id, channel_connection_id) VALUES ($1, $2, $3, $4)', [orgId, connectionId, entity, channel]);
      });
    }
    const email = `hoa-sen-${randomUUID().slice(0, 8)}@example.vn`;
    const party = async (name: string, mail: string | null) => String((await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, email, source_trust) VALUES ($1, $2, $3, 'external') RETURNING id", [orgId, name, mail]))).rows[0]?.id);
    const erasedParty = await party('Hộ kinh doanh Hoa Sen', email);
    const keptParty = await party('Hộ kinh doanh Hoa Mai', `hoa-mai-${randomUUID().slice(0, 8)}@example.vn`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_finance.misa_amis_match_check (org_id, legal_entity_id, connection_id, params, state, requested_at) VALUES ($1, $2, $3, '{}'::jsonb, 'requested', pg_catalog.now() - interval '5 minutes') ON CONFLICT (org_id, connection_id) DO UPDATE SET state = 'requested', failure = NULL, requested_at = pg_catalog.now() - interval '5 minutes'",
        [orgId, entity, connectionId],
      );
      await c.query("DELETE FROM ludy_finance.misa_amis_match WHERE org_id = $1 AND kind = 'party_name'", [orgId]);
      await c.query("INSERT INTO ludy_finance.misa_amis_match (org_id, legal_entity_id, connection_id, kind, match_key, state, catalogue_code, candidate_name) VALUES ($1, $2, $3, 'party_name', $4, 'name_proposal', 'KH_HS', 'Hoa Sen (HKD)')", [orgId, entity, connectionId, erasedParty]);
      await c.query("INSERT INTO ludy_finance.misa_amis_match (org_id, legal_entity_id, connection_id, kind, match_key, state, catalogue_code, confirmed_at) VALUES ($1, $2, $3, 'party_name', $4, 'confirmed', 'KH_HM', pg_catalog.now())", [orgId, entity, connectionId, keptParty]);
    });
    const askedAt = async () => new Date((await admin((c) => c.query<{ requested_at: Date }>('SELECT requested_at FROM ludy_finance.misa_amis_match_check WHERE org_id = $1', [orgId]))).rows[0]!.requested_at).getTime();
    const before = await askedAt();
    const erased = await erase(email);
    expect(erased.erased.find((e) => e.column === 'ludy_finance.misa_amis_match.candidate_name')?.rows).toBe(1);
    const left = (await admin((c) => c.query<{ match_key: string }>("SELECT match_key FROM ludy_finance.misa_amis_match WHERE org_id = $1 AND kind = 'party_name'", [orgId]))).rows;
    expect(left.map((r) => r.match_key)).toEqual([keptParty]);
    // No row of the org holds the candidate's name any more, and the waiting check is moved on so a job that read the name cannot put it back.
    expect((await admin((c) => c.query("SELECT 1 FROM ludy_finance.misa_amis_match WHERE org_id = $1 AND candidate_name IS NOT NULL", [orgId]))).rows).toEqual([]);
    expect(await askedAt()).toBeGreaterThan(before);

    // A party with NO name match yet is erased while a check waits: the job may have read its name and not recorded a proposal for it, which is what must not land afterwards. The waiting check is moved on all the same.
    const racing = `hoa-cuc-${randomUUID().slice(0, 8)}@example.vn`;
    await party('Hộ kinh doanh Hoa Cúc', racing);
    await admin((c) => c.query("UPDATE ludy_finance.misa_amis_match_check SET requested_at = pg_catalog.now() - interval '5 minutes' WHERE org_id = $1", [orgId]));
    const beforeRace = await askedAt();
    await erase(racing);
    expect(await askedAt()).toBeGreaterThan(beforeRace);
  });

  // Only the erase command reaches the clearing: an owner's own context, never an admin's, a member's or a raw tenant call.
  it("clears MISA AMIS's refusal text only in an owner context (#4015)", async () => {
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    const call = async (user: string) => {
      const c = new pg.Client({ connectionString: app.toString() });
      await c.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, user, org.orgId);
        await c.query(`SELECT ludy_finance.personal_data_clear_misa_amis_push_reason('email', 'nobody@example.vn')`);
        return 'answered';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };
    expect(await call(org.owner)).toBe('answered');
    expect(await call(org.admin)).toBe('PERSONAL_DATA_OWNER_ONLY');
    expect(await call(org.member)).toBe('PERSONAL_DATA_OWNER_ONLY');
    const grants = await admin(
      async (c) =>
        (
          await c.query<{ role: string; allowed: boolean }>(
            `SELECT r AS role, pg_catalog.has_function_privilege(r, 'ludy_finance.personal_data_clear_misa_amis_push_reason(text, text)', 'EXECUTE') AS allowed
               FROM pg_catalog.unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_worker']) AS r`,
          )
        ).rows,
    );
    expect(grants).toEqual([
      { role: 'ludy_app', allowed: true },
      { role: 'ludy_tenant', allowed: false },
      { role: 'ludy_worker', allowed: false },
    ]);
  });

  // On a shared database the migration login that owns the definer is a MEMBER of ludy_tenant (non-superuser, ADMIN OPTION, docs/runbooks/shared-database.md), so the push guard treats it as a tenant (the finding
  // B1 of the security review of #4015). The suite runs as a superuser, which the guard exempts, so this test gives the definer such an owner for one transaction (rolled back) and runs the erasure through it.
  it("clears MISA AMIS's refusal text when the definer's owner is a non-superuser member of ludy_tenant, as on a shared database (#4015)", async () => {
    const email = 'Shared.Db@Example.vn';
    const entity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))).rows[0]?.id);
    // The org has one live MISA connection per entity (channel_connection_live_uq): reuse the one an earlier test made, or make it.
    const existing = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_finance.misa_amis_connection WHERE org_id = $1 AND legal_entity_id = $2', [org.orgId, entity]))).rows[0]?.id;
    const connection = existing ?? randomUUID();
    if (!existing) {
      const channel = randomUUID();
      await admin(async (c) => {
        await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'accounting_misa_amis', $3, 'AMIS thử', $4)", [org.orgId, channel, entity, org.owner]);
        await c.query('INSERT INTO ludy_finance.misa_amis_connection (org_id, id, legal_entity_id, channel_connection_id) VALUES ($1, $2, $3, $4)', [org.orgId, connection, entity, channel]);
      });
    }
    const row = async (state: string, reason: string | null, no: string) => {
      const id = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.misa_amis_push (org_id, legal_entity_id, connection_id, source_type, source_id, voucher_type, org_refid, org_refno, payload_digest, state, reason)
           VALUES ($1, $2, $3, 'cash_voucher', $4, 4, $5, $6, $7, $8, $9)`,
          [org.orgId, entity, connection, randomUUID(), id, no, 'a'.repeat(64), state, reason],
        ),
      );
      return id;
    };
    const quoted = await row('refused', `Đối tượng ${email} chưa có trong danh mục`, 'SD1');
    const unrelated = await row('refused', 'Thiếu mã hàng trong dòng 3', 'SD2');
    const queuedQuoting = await row('queued', `Texte ${email}`, 'SD3');
    const migrationLogin = `pdpl_migration_login_${Math.floor(Math.random() * 1e9)}`;
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      // The shared-database role set-up: a login that is no superuser, created the crove_* roles and so holds ADMIN OPTION on them, and owns what it creates.
      await c.query(`CREATE ROLE ${migrationLogin} NOLOGIN`);
      await c.query(`GRANT ludy_tenant TO ${migrationLogin} WITH ADMIN OPTION`);
      await c.query(`GRANT CREATE ON SCHEMA ludy_finance TO ${migrationLogin}`);
      await c.query(`ALTER FUNCTION ludy_finance.personal_data_clear_misa_amis_push_reason(text, text) OWNER TO ${migrationLogin}`);
      // ... and, as on that database, it owns the table too (what the migration login creates it owns).
      await c.query(`ALTER TABLE ludy_finance.misa_amis_push OWNER TO ${migrationLogin}`);
      const owner = (
        await c.query<{ owner: string; member: boolean; superuser: boolean }>(
          `SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, pg_catalog.pg_has_role(p.proowner, 'ludy_tenant', 'MEMBER') AS member, r.rolsuper AS superuser
             FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
            WHERE p.oid = 'ludy_finance.personal_data_clear_misa_amis_push_reason(text, text)'::regprocedure`,
        )
      ).rows[0];
      expect(owner).toEqual({ owner: migrationLogin, member: true, superuser: false });
      await c.query('SET LOCAL ROLE ludy_app');
      await enterUser(c, org.owner, org.orgId);
      const cleared = await c.query<{ rows: number }>(`SELECT ludy_finance.personal_data_clear_misa_amis_push_reason('email', $1) AS rows`, [email.toLowerCase()]);
      expect(cleared.rows[0]?.rows).toBe(1);
      await c.query('RESET ROLE');
      const states = (
        await c.query<{ org_refid: string; state: string; reason: string | null; attempts: number }>(
          'SELECT org_refid, state, reason, attempts FROM ludy_finance.misa_amis_push WHERE org_refid = ANY($1) ORDER BY org_refno',
          [[quoted, unrelated, queuedQuoting]],
        )
      ).rows;
      expect(states).toEqual([
        { org_refid: quoted, state: 'refused', reason: null, attempts: 1 },
        { org_refid: unrelated, state: 'refused', reason: 'Thiếu mã hàng trong dòng 3', attempts: 1 },
        { org_refid: queuedQuoting, state: 'queued', reason: `Texte ${email}`, attempts: 1 },
      ]);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });

  // The 04/SS notices of a matched e-invoice draft (#6648): a notice has no tax code of its own, so the buyer found on the draft by tax code brings the notice that corrects the buyer's name; an erasure reports the draft's
  // buyer and the notice as kept, in the same org only, and a notice of another draft stays out. The late reason is free text found by a mention.
  it('returns the notices of a matched e-invoice draft, keeps them on erase, and finds a late reason by a mention (#6648)', async () => {
    const orgEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))).rows[0]?.id);
    const matchedDraft = randomUUID();
    const otherDraft = randomUUID();
    const lateDraft = randomUUID();
    const noticeId = randomUUID();
    const otherNoticeId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft (org_id, id, legal_entity_id, state, provider_ref, issued_number, issued_at, submitted_at, invoice_date, sale_date, buyer_kind, buyer_tax_code, buyer_name, subtotal, vat_amount, total, late_reason)
         VALUES ($1, $2, $5, 'issued', 'sbx-notice-1', '0000011', pg_catalog.now(), pg_catalog.now(), '2026-11-10', NULL, 'business', '0401122334', 'Công ty Bên Mua', 100000, 10000, 110000, NULL),
                ($1, $3, $5, 'issued', 'sbx-notice-2', '0000012', pg_catalog.now(), pg_catalog.now(), '2026-11-10', NULL, 'business', '0401122335', 'Công ty Khác', 100000, 10000, 110000, NULL),
                ($1, $4, $5, 'issued', 'sbx-notice-3', '0000013', pg_catalog.now(), pg_catalog.now(), '2026-11-10', '2026-11-01', 'consumer', NULL, NULL, 100000, 10000, 110000, 'Khách báo muộn, liên hệ buyer-late@pdpl.test')`,
        [org.orgId, matchedDraft, otherDraft, lateDraft, orgEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.einvoice_notice (org_id, id, legal_entity_id, draft_id, field, correct_text)
         VALUES ($1, $2, $4, $3, 'buyer_name', 'Công ty Bên Mua Đã Sửa'), ($1, $6, $4, $5, 'buyer_name', 'Công ty Khác Đã Sửa')`,
        [org.orgId, noticeId, matchedDraft, orgEntity, otherDraft, otherNoticeId],
      );
      await c.query('COMMIT');
    });

    const found = await find('0401122334');
    expect(found.matches.map((m) => [m.column, m.rowId]).sort()).toEqual(
      [['ludy_finance.einvoice_draft.buyer_tax_code', matchedDraft], ['ludy_finance.einvoice_notice.correct_text', noticeId]].sort(),
    );
    expect(found.matches.find((m) => m.rowId === noticeId)).toMatchObject({ handling: 'keep_legal', reason: PERSONAL_DATA_COLUMNS['ludy_finance.einvoice_notice.correct_text'].reason, row: expect.objectContaining({ correct_text: 'Công ty Bên Mua Đã Sửa' }) });
    // The other draft's notice is not the searched buyer's.
    expect(found.matches.some((m) => m.rowId === otherNoticeId)).toBe(false);

    // The erasure reports both as kept and changes nothing: no tenant role may update or delete a notice.
    const erased = await erase('0401122334');
    // Nothing of the draft or its notice is erased (other tests of this file leave rows that a probe of this size could reach only by chance, so the list is not asserted empty).
    expect(erased.erased.filter((e) => e.column.startsWith('ludy_finance.einvoice_'))).toEqual([]);
    expect(erased.kept).toEqual(
      expect.arrayContaining([
        { column: 'ludy_finance.einvoice_draft.buyer_tax_code', rows: 1, reason: PERSONAL_DATA_COLUMNS['ludy_finance.einvoice_draft.buyer_tax_code'].reason },
        { column: 'ludy_finance.einvoice_notice.correct_text', rows: 1, reason: PERSONAL_DATA_COLUMNS['ludy_finance.einvoice_notice.correct_text'].reason },
      ]),
    );
    const stored = (await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.einvoice_notice WHERE org_id = $1', [org.orgId]))).rows[0]?.n;
    expect(stored).toBe('2');

    // A late reason is free text: an email it mentions finds the draft, kept by law.
    const late = await find('buyer-late@pdpl.test');
    expect(late.matches).toEqual([expect.objectContaining({ column: 'ludy_finance.einvoice_draft.late_reason', handling: 'keep_legal', rowId: lateDraft })]);
  });

  // Individual buyer's CCCD on a sales e-invoice draft (#3682): findPersonalData matches it by 12 digits (even when
  // either probe or stored value has whitespace/punctuation), and personalDataErase keeps the keep_legal column intact
  // while reporting ludy_finance.einvoice_draft.buyer_identity in kept[].
  it('finds an individual buyer CCCD on an e-invoice draft and reports it in kept on erase (#3682)', async () => {
    const cccdPlain = '079092000111';
    const cccdFormatted = '0790 9200 0222';
    const passportWithDigits = 'B45678901';
    const orgEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))).rows[0]?.id);
    const otherEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [other.orgId]))).rows[0]?.id);
    const issuedId = randomUUID();
    const formattedId = randomUUID();
    const passportId = randomUUID();
    const otherDraftId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft (org_id, id, legal_entity_id, state, provider_ref, issued_number, issued_at, submitted_at, invoice_date, buyer_kind, buyer_name, buyer_identity_kind, buyer_identity, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'issued', 'sbx-cccd-1', '0000001', pg_catalog.now(), pg_catalog.now(), '2026-11-10', 'individual', 'Nguyễn Văn Căn Cước', 'cccd', $4, 100000, 10000, 110000)`,
        [org.orgId, issuedId, orgEntity, cccdPlain],
      );
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft (org_id, id, legal_entity_id, invoice_date, buyer_kind, buyer_name, buyer_identity_kind, buyer_identity, buyer_nationality, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, '2026-11-11', 'individual', 'Trần Thị Khoảng Trắng', 'cccd', $4, NULL, 200000, 20000, 220000),
                ($1, $5, $3, '2026-11-12', 'individual', 'John Passport', 'passport', $6, 'US', 300000, 30000, 330000),
                ($7, $8, $9, '2026-11-10', 'individual', 'Khách Org Khác', 'cccd', $10, NULL, 100000, 10000, 110000)`,
        [org.orgId, formattedId, orgEntity, cccdFormatted, passportId, passportWithDigits, other.orgId, otherDraftId, otherEntity, cccdPlain],
      );
    });

    // Plain and formatted probes both match the stored CCCD (and only in this org); admins can find too.
    for (const probeText of ['079092000111', '0790 9200 0111', '0790-9200-0111']) {
      const found = await find(probeText);
      expect(found.kind, probeText).toBe('digits');
      expect(found.matches, probeText).toEqual([
        expect.objectContaining({
          column: 'ludy_finance.einvoice_draft.buyer_identity',
          handling: 'keep_legal',
          rowId: issuedId,
          row: expect.objectContaining({ org_id: org.orgId, buyer_identity: cccdPlain }),
        }),
      ]);
    }
    expect((await find(cccdPlain, org.admin)).matches.map((m) => m.rowId)).toEqual([issuedId]);
    expect((await find('079092000222')).matches).toEqual([
      expect.objectContaining({ column: 'ludy_finance.einvoice_draft.buyer_identity', handling: 'keep_legal', rowId: formattedId }),
    ]);
    // Alphanumeric passport value containing 8 digits must not match an 8-digit probe.
    expect((await find('45678901')).matches.filter((m) => m.rowId === passportId)).toEqual([]);

    // CCCD-only erase keeps the column intact in the database and reports it in kept[].
    const erased = await erase('0790 9200 0111');
    expect(erased.erased).toEqual([]);
    expect(erased.kept).toEqual([
      {
        column: 'ludy_finance.einvoice_draft.buyer_identity',
        rows: 1,
        reason: PERSONAL_DATA_COLUMNS['ludy_finance.einvoice_draft.buyer_identity'].reason,
      },
    ]);
    const stored = (
      await admin((c) => c.query<{ state: string; buyer_identity_kind: string | null; buyer_identity: string | null }>('SELECT state, buyer_identity_kind, buyer_identity FROM ludy_finance.einvoice_draft WHERE id = $1', [issuedId]))
    ).rows[0];
    expect(stored).toEqual({ state: 'issued', buyer_identity_kind: 'cccd', buyer_identity: cccdPlain });

    const erasedFormatted = await erase('079092000222');
    expect(erasedFormatted.erased).toEqual([]);
    expect(erasedFormatted.kept).toEqual([
      {
        column: 'ludy_finance.einvoice_draft.buyer_identity',
        rows: 1,
        reason: PERSONAL_DATA_COLUMNS['ludy_finance.einvoice_draft.buyer_identity'].reason,
      },
    ]);
    const storedFormatted = (
      await admin((c) => c.query<{ state: string; buyer_identity_kind: string | null; buyer_identity: string | null }>('SELECT state, buyer_identity_kind, buyer_identity FROM ludy_finance.einvoice_draft WHERE id = $1', [formattedId]))
    ).rows[0];
    expect(storedFormatted).toEqual({ state: 'draft', buyer_identity_kind: 'cccd', buyer_identity: cccdFormatted });

    const eraseAudit = (
      await admin((c) =>
        c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`, [
          org.orgId,
        ]),
      )
    ).rows[0];
    expect(eraseAudit?.detail).toMatchObject({ kind: 'digits', kept: { 'ludy_finance.einvoice_draft.buyer_identity': 1 } });
    for (const secret of [cccdPlain, '079092000222', cccdFormatted]) expect(JSON.stringify(eraseAudit)).not.toContain(secret);
  });

  it('reports unexpired sealed org exports (deduplicating rebinds) and omits expired or zero exports (#6048)', async () => {
    const sealedOwner = await identity('sealed-export-owner');
    const sealedOrg = await createOrg(rt, asUser(sealedOwner), `Sealed Export Org ${randomUUID().slice(0, 6)}`);
    const otherSealedOrg = await createOrg(rt, asUser(sealedOwner), `Other Sealed Export Org ${randomUUID().slice(0, 6)}`);
    const targetEmail = 'sealed.export.person@example.vn';
    const eraseSealed = () =>
      rt.execute<PersonalDataErasure>(
        'kernel.personal_data.erase',
        { value: targetEmail },
        { actor: asMfa(sealedOwner), orgId: sealedOrg.orgId, idempotencyKey: randomUUID() },
      );

    // 1. Zero exports: sealedExports is omitted and audit detail does not set sealed_exports.
    const zeroResult = await eraseSealed();
    expect(zeroResult.sealedExports).toBeUndefined();
    expect('sealedExports' in zeroResult).toBe(false);
    const zeroAudit = (
      await admin((c) =>
        c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
          [sealedOrg.orgId],
        ),
      )
    ).rows[0]?.detail;
    expect(zeroAudit?.sealed_exports).toBeUndefined();

    // 2. Expired export, non-system/failed/non-v2 rows, and another org's unexpired export are all ignored.
    const expiredAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const otherOrgFuture = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
    const manifestExpired = `export/${sealedOrg.orgId}/manifest-expired`;
    const manifestOtherOrg = `export/${otherSealedOrg.orgId}/manifest-other`;
    const manifestUserActor = `export/${sealedOrg.orgId}/manifest-user`;
    const manifestFailed = `export/${sealedOrg.orgId}/manifest-failed`;
    const manifestV1 = `export/${sealedOrg.orgId}/manifest-v1`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES
           ($1, 'system', NULL, 'kernel.org.export.record', $3, 'ok', $4, $5::jsonb),
           ($2, 'system', NULL, 'kernel.org.export.record', $6, 'ok', $4, $7::jsonb),
           ($1, 'user', $8, 'kernel.org.export.record', $9, 'ok', $4, $10::jsonb),
           ($1, 'system', NULL, 'kernel.org.export.record', $11, 'failed', $4, $12::jsonb),
           ($1, 'system', NULL, 'kernel.org.export.record', $13, 'ok', $4, $14::jsonb)`,
        [
          sealedOrg.orgId,
          otherSealedOrg.orgId,
          randomUUID(),
          '0'.repeat(64),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestExpired, expires_at: expiredAt }),
          randomUUID(),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestOtherOrg, expires_at: otherOrgFuture }),
          sealedOwner,
          randomUUID(),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestUserActor, expires_at: otherOrgFuture }),
          randomUUID(),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestFailed, expires_at: otherOrgFuture }),
          randomUUID(),
          JSON.stringify({ format: 'crove.org-export.v1', manifest_key: manifestV1, expires_at: otherOrgFuture }),
        ],
      );
    });
    const onlyIgnoredResult = await eraseSealed();
    expect(onlyIgnoredResult.sealedExports).toBeUndefined();
    expect('sealedExports' in onlyIgnoredResult).toBe(false);

    // 3. One unexpired export + a rebind with the same manifest_key deduplicate to count = 1.
    const firstExpiresAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
    const manifestOne = `export/${sealedOrg.orgId}/manifest-one`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES
           ($1, 'system', NULL, 'kernel.org.export.record', $2, 'ok', $3, $4::jsonb),
           ($1, 'system', NULL, 'kernel.org.export.record', $5, 'ok', $3, $6::jsonb)`,
        [
          sealedOrg.orgId,
          randomUUID(),
          '0'.repeat(64),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestOne, expires_at: firstExpiresAt }),
          randomUUID(),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestOne, expires_at: firstExpiresAt, rebind: true }),
        ],
      );
    });
    const rebindResult = await eraseSealed();
    expect(rebindResult.sealedExports).toEqual({ count: 1, latestExpiresAt: firstExpiresAt });

    // 4. A second distinct unexpired export with a later expiry increments count to 2 and updates latestExpiresAt;
    //    audit_event stores count only (sealed_exports: 2) with no manifest keys or PII.
    const latestExpiresAt = new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString();
    const manifestTwo = `export/${sealedOrg.orgId}/manifest-two`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, 'system', NULL, 'kernel.org.export.record', $2, 'ok', $3, $4::jsonb)`,
        [
          sealedOrg.orgId,
          randomUUID(),
          '0'.repeat(64),
          JSON.stringify({ format: EXPORT_FORMAT, manifest_key: manifestTwo, expires_at: latestExpiresAt }),
        ],
      ),
    );
    const twoResult = await eraseSealed();
    expect(twoResult.sealedExports).toEqual({ count: 2, latestExpiresAt });

    const twoAudit = (
      await admin((c) =>
        c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
          [sealedOrg.orgId],
        ),
      )
    ).rows[0]?.detail;
    expect(twoAudit).toMatchObject({ kind: 'email', sealed_exports: 2 });
    const serializedAudit = JSON.stringify(twoAudit);
    for (const secret of [manifestOne, manifestTwo, 'manifest_key', 'export/', targetEmail]) {
      expect(serializedAudit).not.toContain(secret);
    }
  });
  // The invoice reads (#6389): the read of an uploaded invoice, the proposal raised from it and the name of its file copy the seller and the buyer. Counted per column and handling, never listed or changed.
  describe('invoice reads that copy the value (#6389)', () => {
    // Long and distinctive, so a search of the JSON and the audit for them cannot hit by chance inside a random UUID (issue #6381).
    const TAX = '0316524870001';
    const MAIL = 'bao.cao.rare@invoice-read.test';
    const ACCOUNT = '19036524870012';
    const SELLER = 'Công ty Bảo Cao Hiếm';
    const party = (name: string, extra: Record<string, unknown>) => ({ name, taxCode: null, address: 'Số 9 phố Hiếm', email: null, phone: null, ...extra });
    const inv = (seller: Record<string, unknown>, buyer: Record<string, unknown>) => ({ source: 'einvoice_xml', series: 'C26TAB', number: '90', seller, buyer, lines: [] });
    const ids = { postedFile: randomUUID(), plainFile: randomUUID(), otherFile: randomUUID(), postedProposal: randomUUID(), pendingProposal: randomUUID() };
    const counts = (r: PersonalDataResult) => (r.documentReads ?? []).map((d) => `${d.column} ${d.handling} ${d.rows}`).sort();

    beforeAll(async () => {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query("SET LOCAL session_replication_role = 'replica'");
        const entity = (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`, [org.orgId])).rows[0]?.id;
        const sha = (n: string) => randomUUID().replaceAll('-', '').padEnd(64, n);
        // The storage key is the content address of the file (file_storage_key_content_address).
        const file = (orgId: string, id: string, name: string, held: string | null) => {
          const digest = sha('5');
          return c.query(
            `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, held_until) VALUES ($1, $2, $3, $4, 's3:v1', $5, 'application/pdf', 1, 'upload', $6)`,
            [orgId, id, digest, `org/${orgId}/${digest}`, name, held],
          );
        };
        // A posted invoice: its file is held, a purchase document with a journal entry names it, its proposal is executed.
        await file(org.orgId, ids.postedFile, `hoa-don-${TAX}.pdf`, '2036-11-20T00:00:00.000Z');
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, source_file_id, legal_entity_id) VALUES ($1, $2, 'finance.purchase_document.record', 'finance.purchase_document.record', 'executed', 'HĐ 90', $3::jsonb, $4, $5)`,
          [org.orgId, ids.postedProposal, JSON.stringify({ invoice: {}, seller: party(SELLER, { taxCode: TAX, email: MAIL }), buyer: party('Người mua', {}) }), ids.postedFile, entity],
        );
        const doc = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, source_file_id, proposal_id) VALUES ($1, $4, 'C26TAB', '90', '2026-09-05', 100, 10, 110, $2, $3) RETURNING id`,
          [org.orgId, ids.postedFile, ids.postedProposal, randomUUID()],
        );
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-09-05', 'HĐ 90', 'finance.purchase_document', $2)`, [org.orgId, doc.rows[0]?.id]);
        await c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, version, result, completed_at) VALUES ($1, $2, 'einvoice_xml', 'done', 1, $3::jsonb, now())`,
          [org.orgId, ids.postedFile, JSON.stringify(inv(party(SELLER, { taxCode: TAX, email: MAIL }), party('Người mua', {})))],
        );
        // An unposted invoice: nothing holds its file, its proposal is pending, its read names the value as the BUYER, and holds the account number on the seller.
        await file(org.orgId, ids.plainFile, `scan-${TAX}.pdf`, null);
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, source_file_id, legal_entity_id, eligible_approvers, authors) VALUES ($1, $2, 'finance.purchase_document.record', 'finance.purchase_document.record', 'pending', 'HĐ 91', $3::jsonb, $4, $5, ARRAY[]::uuid[], '[]'::jsonb)`,
          [org.orgId, ids.pendingProposal, JSON.stringify({ invoice: {}, seller: party('Người bán', {}), buyer: party(SELLER, { taxCode: TAX }) }), ids.plainFile, entity],
        );
        await c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, version, result, completed_at) VALUES ($1, $2, 'pdf_text_ai', 'done', 1, $3::jsonb, now())`,
          [org.orgId, ids.plainFile, JSON.stringify(inv(party('Người bán', { bankAccount: ACCOUNT }), party(SELLER, { taxCode: TAX })))],
        );
        // Not invoices: a held file with no invoice behind it and a proposal with no invoice in its payload, both naming the value: never counted.
        await file(org.orgId, randomUUID(), `sao-ke-${TAX}.xlsx`, '2036-11-20T00:00:00.000Z');
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, legal_entity_id, eligible_approvers, authors) VALUES ($1, $2, 'other.thing', 'other.thing', 'pending', 'Khác', $3::jsonb, $4, ARRAY[]::uuid[], '[]'::jsonb)`,
          [org.orgId, randomUUID(), JSON.stringify({ seller: party('Không phải hóa đơn', { taxCode: TAX }) }), entity],
        );
        // The same value in ANOTHER org's unposted read, proposal and file name: never found here.
        await file(other.orgId, ids.otherFile, `scan-${TAX}.pdf`, null);
        await c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, version, result, completed_at) VALUES ($1, $2, 'pdf_text_ai', 'done', 1, $3::jsonb, now())`,
          [other.orgId, ids.otherFile, JSON.stringify(inv(party(SELLER, { taxCode: TAX, email: MAIL }), party('Người mua', {})))],
        );
        await c.query('COMMIT');
      });
    });

    const audits = async (command: string) =>
      (await admin((c) => c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok'`, [org.orgId, command]))).rows.map((r) => r.detail);

    it('counts a posted and an unposted read, proposal and file name that hold a tax code, as kept by law or as a record, and never lists them', async () => {
      const found = await find(TAX);
      expect(counts(found)).toEqual([
        'ludy_kernel.extraction.result keep_legal 1',
        'ludy_kernel.extraction.result keep_record 1',
        'ludy_kernel.file.filename keep_legal 1',
        'ludy_kernel.file.filename keep_record 1',
        'ludy_kernel.proposal.payload keep_legal 1',
        'ludy_kernel.proposal.payload keep_record 1',
      ]);
      expect(found.documentReadsSkipped).toBeUndefined();
      // Counts and reasons only: no row, no value, no name.
      expect(found.matches.some((m) => m.column.startsWith('ludy_kernel.extraction') || m.column.startsWith('ludy_kernel.proposal') || m.column === 'ludy_kernel.file.filename')).toBe(false);
      const shown = JSON.stringify(found.documentReads);
      for (const secret of [TAX, MAIL, ACCOUNT, SELLER]) expect(shown).not.toContain(secret);
      expect(found.documentReads?.find((d) => d.handling === 'keep_legal')?.reason).toContain('Accounting Law 88/2015');
      expect(found.documentReads?.find((d) => d.handling === 'keep_record')?.reason).toContain('#61');
    });

    it('finds by an email, a bank account number or a tax code, on the seller or the buyer, and never by a name', async () => {
      // The email is on the posted seller only (the read and its proposal); the other org holds it too.
      expect(counts(await find(MAIL))).toEqual(['ludy_kernel.extraction.result keep_legal 1', 'ludy_kernel.proposal.payload keep_legal 1']);
      // The bank account is on the unposted read's seller only.
      expect(counts(await find(ACCOUNT))).toEqual(['ludy_kernel.extraction.result keep_record 1']);
      // A name is no probe: refused as any other value that is no email, phone or code.
      await expect(find(SELLER)).rejects.toMatchObject({ code: 'PERSONAL_DATA_QUERY' });
    });

    it("never counts another org's reads: the other org's owner finds its own, and this org's value finds nothing there that is not its own", async () => {
      const theirs = await find(MAIL, other.owner, other.orgId);
      expect(counts(theirs)).toEqual(['ludy_kernel.extraction.result keep_record 1']);
      expect((await find(MAIL)).documentReads?.every((d) => d.handling === 'keep_legal')).toBe(true);
    });

    it('says so when the scan is stopped by the statement timeout, and never reports the reads as empty', async () => {
      const slow = new URL(adminUrl);
      slow.username = 'ludy_app';
      slow.password = 'test-app-pw';
      const fastPool = createPool({ connectionString: slow.toString(), max: 2, statementTimeoutMs: 400 });
      const quick = new Runtime(createDb(fastPool), { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) });
      const blocker = new pg.Client({ connectionString: adminUrl });
      await blocker.connect();
      try {
        // A lock on the reads makes the scan wait until the timeout stops it.
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE ludy_kernel.extraction IN ACCESS EXCLUSIVE MODE');
        const found = await quick.execute<PersonalDataResult>('kernel.personal_data.find', { value: TAX }, { actor: asUser(org.owner), orgId: org.orgId });
        expect(found.documentReadsSkipped).toBe(true);
        expect(found.documentReads).toBeUndefined();
        const erased = await quick.execute<PersonalDataErasure>('kernel.personal_data.erase', { value: TAX }, { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() });
        expect(erased.kept).toContainEqual({ column: 'ludy_kernel.extraction.result', rows: 0, reason: expect.stringContaining('too large to search in time') });
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        await blocker.end();
        await fastPool.end();
      }
    });

    it('lists them as kept on an erasure, removes none, and leaves no value or hash in the answer or the audit trail', async () => {
      const before = await admin((c) =>
        c.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM ludy_kernel.extraction WHERE org_id = $1) + (SELECT count(*) FROM ludy_kernel.proposal WHERE org_id = $1) + (SELECT count(*) FROM ludy_kernel.file WHERE org_id = $1) AS n`,
          [org.orgId],
        ),
      );
      const erased = await erase(TAX);
      for (const column of ['ludy_kernel.extraction.result', 'ludy_kernel.proposal.payload', 'ludy_kernel.file.filename']) {
        expect(erased.kept).toContainEqual({ column, rows: 1, reason: expect.stringContaining('Accounting Law 88/2015') });
        expect(erased.kept).toContainEqual({ column, rows: 1, reason: expect.stringContaining('#61') });
        expect(erased.erased.some((e) => e.column === column)).toBe(false);
      }
      const after = await admin((c) =>
        c.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM ludy_kernel.extraction WHERE org_id = $1) + (SELECT count(*) FROM ludy_kernel.proposal WHERE org_id = $1) + (SELECT count(*) FROM ludy_kernel.file WHERE org_id = $1) AS n`,
          [org.orgId],
        ),
      );
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
      const everything = JSON.stringify([erased, await audits('kernel.personal_data.erase'), await audits('kernel.personal_data.find')]);
      for (const secret of [TAX, MAIL, ACCOUNT, SELLER]) expect(everything).not.toContain(secret);
    });

    it('stays for owners and admins only (a member cannot search)', async () => {
      await expect(find(TAX, org.member)).rejects.toMatchObject({ status: 403 });
      expect(counts(await find(TAX, org.admin)).length).toBeGreaterThan(0);
    });
  });
});
