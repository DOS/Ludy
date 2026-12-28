// SPDX-License-Identifier: AGPL-3.0-only
// What an extension token can reach once it is past the HTTP edge (issue #2582, ADR-0047 point 10, meetings plan M8), on
// PostgreSQL 17, through the runtime that every command and query runs on:
// - a user actor made from a token reaches a command or query only if that definition declares one of the token's scopes
//   (`extension`), and the set of definitions that do is pinned here, so a new one is a change to this protected file;
// - everything else is refused FORBIDDEN (rule extension_scope) and the refusal is audited with the token's id, org-less
//   work is refused outright, and a token cannot list, revoke or mint tokens;
// - the token's standing is read in the transaction of every call, with no session check configured: a revoked or
//   expired token, one whose member was removed, demoted to viewer or disabled, one used for another org or for another
//   member's id is refused 401 on the very next call;
// - the meetings scope reaches only the meetings its own token created, reads a meeting's status and never anything of its
//   content, and its upload grants are for a meeting's audio and video only;
// - every audit row of a token's request names the token.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, EXTENSION_SCOPES, Runtime, fileKey, type UserActor } from '@ludy/kernel-runtime';
import { EXTENSION_SCOPE_IDS, NOTES_BODY_MAX } from '@ludy/kernel-contract';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { matchExtensionRoute } from '../../src/auth-extension.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Every command and query an extension token may run, with its scope. Adding one is a security change.
const REACHABLE = [
  'kernel.file.upload.admit:meetings',
  'kernel.file.upload.begin:meetings',
  'kernel.file.upload.claim:meetings',
  'kernel.extension.token.exchanged:meetings',
  'meetings.media.record:meetings',
  'meetings.meeting.create:meetings',
  'meetings.meeting.extension_status:meetings',
  // Landed one step at a time and now all present, so each is pinned exactly like the rest: live notes' pieces (L4a-1, #3109, ADR-0052), the next-meetings read of B2
  // (#3166, the `agenda` scope), the report that a recording ended with no media (#3196), and Notes v2 E4 (#3560, the `notes` scope, write-only).
  'meetings.live.chunk:meetings',
  'meetings.agenda.next:agenda',
  'meetings.meeting.recording_stopped:meetings',
  // The heartbeat (and the end) of a running capture, ADR-0055 slice 1 (#4123, #4335): keeps the one-meeting rule's record alive from the extension; pinned exactly like the rest.
  'meetings.capture.heartbeat:meetings',
  // Ludy Desktop's confirmed calendar event (#5830, ADR-0055 section 3.1 item 3): the start window reads the member's own near events (agenda scope; refused to a browser extension token in the handler), and the recorder takes a
  // wrong event off their own open capture (meetings scope, only a meeting this token created). Step 2 of 2: listed pending by #5841 first.
  'meetings.capture.suggest:agenda',
  'meetings.capture.detach_event:meetings',
  // Quick project and customer pre-tagging (#8723, ADR-0047 point 10): least-privilege id+name picker query and internal Projects projection (Step 1 of 2; pre-registered by #8727).
  'meetings.meeting.link_targets:meetings',
  'projects.project.extension_link_targets:meetings',
  // Write-only live quick notes and timestamp bookmarks during recording (#8827, ADR-0047 point 10; pre-registered by #8829).
  'meetings.notes.append:meetings',
  // Read-only, sensitive-audited pre-meeting prep card (#8914, ADR-0047 point 10; pre-registered by #8922): up to 3 published prior decisions and 3 open actions per upcoming event in the calling member's 30-minute window.
  'meetings.agenda.prep:agenda',
  'notes.note.clip:notes',
  'notes.todo.quick_capture:notes',
  'notes.extension.exchanged:notes',
  'kernel.notification.desktop_feed:notifications',
  // Self-revoke on sign-out (#4586): scope is null on the command so even a zero-scope desktop token may revoke strictly itself.
  'kernel.extension.token.revoke_self:null',
];

// Commands or queries an open PR adds. CI runs the base branch's copy of this suite on a PR, so a new entry is listed
// here first in a PR of its own; the PR that adds the command or query moves it into REACHABLE and empties this list.
const PENDING_REACHABLE: readonly string[] = [
  // Extension Slice 2 fast auto-finalize (#13450, Epic #13392; Step 0 pre-registration): server-side only via
  // POST /api/meetings/:id/live-assemble, never exposed on /api/rpc/*, and strictly bound to meetings created by the calling extension_token_id.
  'meetings.live.assemble_plan:meetings',
  'meetings.live.assemble_record:meetings',
];

const CREATE = { title: 'Họp tuần', consentMethod: 'told_at_start' as const, visibility: 'attendees' as const, language: 'vi' as const, keepVideo: false };

suite('the extension token past the HTTP edge: scope, standing and meetings (#2582, ADR-0047)', () => {
  const dbName = `ludy_test_ext_scope_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { ownerA: '', member: '', other: '', viewer: '', ownerB: '', memberB: '' };
  const tokens = { member: randomUUID(), memberTwo: randomUUID(), other: randomUUID(), memberB: randomUUID() };

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const ext = (userId: string, tokenId: string, scopes: readonly string[] = ['meetings'], client: 'extension' | 'desktop' = 'extension'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mfaAt: null,
    extension: { tokenId, scopes, client },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function insertToken(
    orgId: string,
    userId: string,
    id: string,
    extra = '',
    scopes: readonly string[] = ['meetings'],
    client: 'extension' | 'desktop' = 'extension',
  ) {
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, client, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Test device', $5::text[], $6, now() ${extra}, now() ${extra} + interval '30 days', $3)`,
        [orgId, id, userId, createHash('sha256').update(randomBytes(32)).digest(), [...scopes], client],
      ),
    );
  }

  async function refusal(promise: Promise<unknown> | (() => Promise<unknown>)): Promise<DomainError> {
    try {
      await (typeof promise === 'function' ? promise() : promise);
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    // No session source: an extension actor's standing is checked whatever the deployment's session mode.
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...meetingsCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries, ...meetingsQueries, ...notesQueries, ...projectsQueries],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'extension-scope', subject: key, email: `${key}@ext-scope.test`, name: null });
    }
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Org B')).orgId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($5, $6, 'member')`,
        [orgA, users.member, users.other, users.viewer, orgB, users.memberB],
      ),
    );
    await insertToken(orgA, users.member, tokens.member);
    await insertToken(orgA, users.member, tokens.memberTwo);
    await insertToken(orgA, users.other, tokens.other);
    await insertToken(orgB, users.memberB, tokens.memberB);
  }, 300_000);

  // Every extension start is a capture, and a recorder has one live capture at a time (ADR-0055, #5917): what a test leaves live must never refuse the next test's start. Ending them touches nothing this suite asserts, and holds under the rule before and after it.
  const endCaptures = () => admin((c) => c.query("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL"));
  beforeEach(endCaptures);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins the commands and queries an extension token may reach, and the scopes the runtime and the database know', () => {
    const defs = [
      ...kernelCommands,
      ...financeCommands,
      ...meetingsCommands,
      ...notesCommands,
      ...projectsCommands,
      ...kernelQueries({ inboundDomain: 'in.test' }),
      ...financeQueries,
      ...meetingsQueries,
      ...notesQueries,
      ...projectsQueries,
    ] as Array<{
      name: string;
      extension?: { scope: string | null };
    }>;
    expect(new Set([...REACHABLE, ...PENDING_REACHABLE]).size).toBe(REACHABLE.length + PENDING_REACHABLE.length);
    const reachable = defs.filter((d) => d.extension !== undefined).map((d) => `${d.name}:${d.extension?.scope}`);
    expect(new Set(reachable).size).toBe(reachable.length);
    const allowed = new Set([...REACHABLE, ...PENDING_REACHABLE]);
    expect(reachable.filter((entry) => !allowed.has(entry))).toEqual([]);
    expect(REACHABLE.filter((entry) => !reachable.includes(entry))).toEqual([]);
    expect([...EXTENSION_SCOPES]).toEqual([...EXTENSION_SCOPE_IDS]);
  });

  it('refuses a scope the registry does not know and an extension on a command that no token may run', () => {
    const base = { input: kernelCommands[0]!.input, risk: 'R1' as const, sideEffect: 'internal' as const, handler: async () => null };
    const queryBase = { input: kernelCommands[0]!.input, handler: async () => null };
    const fresh = () => new Runtime(createDb(pools[0]!), { manifests: TEST_MANIFESTS });
    expect(() => fresh().register({ commands: [{ ...base, name: 'kernel.x.a', access: ['owner'] as never, extension: { scope: 'nope' as never } }] })).toThrow(/scope is one of/);
    expect(() => fresh().register({ commands: [{ ...base, name: 'kernel.x.s', access: ['owner'] as never, extension: { scope: 'null' as never } }] })).toThrow(/scope is one of/);
    expect(() => fresh().register({ queries: [{ ...queryBase, name: 'kernel.x.q', access: ['owner'] as never, extension: { scope: null as never } }] })).toThrow(/scope is one of/);
    expect(() => fresh().register({ commands: [{ ...base, name: 'kernel.x.b', access: 'system' as never, extension: { scope: 'meetings' } }] })).toThrow(/role list/);
    expect(() => fresh().register({ commands: [{ ...base, name: 'kernel.x.c', access: ['owner'] as never, risk: 'R3' as const, sideEffect: 'financial' as const, extension: { scope: 'meetings' } }] })).toThrow(/below R3/);
  });

  it('runs the meetings scope as its member, stamps the meeting with the token and audits with the token', async () => {
    const { meetingId } = await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: ext(users.member, tokens.member), orgId: orgA });
    const row = await admin(async (c) => (await c.query<{ recorder_user_id: string; extension_token_id: string }>('SELECT recorder_user_id, extension_token_id FROM ludy_meetings.meeting WHERE id = $1', [meetingId])).rows[0]);
    expect(row).toEqual({ recorder_user_id: users.member, extension_token_id: tokens.member });
    const audit = await admin(async (c) =>
      (await c.query<{ actor_id: string; detail: Record<string, unknown> }>(`SELECT actor_id, detail FROM ludy_kernel.audit_event WHERE command = 'meetings.meeting.create' AND org_id = $1`, [orgA])).rows,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_id).toBe(users.member);
    expect(audit[0]?.detail.extensionToken).toBe(tokens.member);
    // The status query reads it, audited as a sensitive read that names the token too.
    const status = await runtime.query<Record<string, unknown>>('meetings.meeting.extension_status', { meetingId }, { actor: ext(users.member, tokens.member), orgId: orgA });
    // liveNotes (L4a-1, #3109) is absent before that change and false after it: the meeting did not opt in.
    const { liveNotes, ...statusFields } = status;
    expect([undefined, false]).toContain(liveNotes);
    expect(statusFields).toEqual({ meetingId, status: 'ready', keepVideo: false, hasAudio: false, hasVideo: false, lengthSeconds: null });
    const reads = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE command = 'meetings.meeting.extension_status' AND org_id = $1`, [orgA])).rows);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => r.detail.extensionToken === tokens.member)).toBe(true);
  });

  it('refuses a token every command and query that does not declare its scope, and audits the refusal with the token', async () => {
    const actor = ext(users.member, tokens.member);
    const options = { actor, orgId: orgA };
    const { meetingId } = await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, options);
    const refused = [
      () => runtime.query('meetings.meeting.list', {}, options),
      () => runtime.query('meetings.meeting.get', { meetingId }, options),
      () => runtime.query('meetings.meeting.audio_read', { meetingId }, options),
      () => runtime.query('meetings.meeting.video_read', { meetingId }, options),
      () => runtime.query('meetings.meeting.media_meta', { meetingId, kind: 'audio' }, options),
      () => runtime.query('meetings.settings.get', {}, options),
      () => runtime.query('kernel.extension.token.list', {}, options),
      () => runtime.query('kernel.sessions.list', { userId: users.member }, options),
      () => runtime.query('kernel.notification.list', {}, options),
      () => runtime.execute('kernel.notification.read', { all: true }, options),
      () => runtime.execute('kernel.notification.mute', { kind: 'kernel.approval_waiting', muted: true }, options),
      () => runtime.execute('meetings.meeting.delete', { meetingId }, options),
      () => runtime.execute('meetings.reader.add', { meetingId, userId: users.other }, options),
      () => runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, options),
      () => runtime.execute('kernel.extension.code.issue', { codeHash: '0'.repeat(64), codeChallenge: 'A'.repeat(43), scopes: ['meetings'], deviceName: 'x', extensionId: 'a'.repeat(32) }, options),
      () => runtime.execute('kernel.task.create', { title: 'x' }, options),
      () => runtime.execute('kernel.file.ingest', {}, options),
      () => runtime.query('notes.note.list', { view: 'mine' }, options),
      () => runtime.query('notes.note.get', { noteId: randomUUID() }, options),
      () => runtime.query('notes.todo.list', { view: 'open' }, options),
      () => runtime.execute('notes.note.create', { title: 'x' }, options),
      () => runtime.execute('notes.todo.create', { title: 'x' }, options),
      () => runtime.execute('notes.note.clip', { title: 'x' }, options),
      () => runtime.execute('notes.todo.quick_capture', { title: 'x' }, options),
      () => runtime.execute('notes.extension.exchanged', { codeId: randomUUID() }, options),
    ];
    for (const attempt of refused) {
      const error = await refusal(attempt());
      // The input's shape is parsed before the scope is checked, so an input a command does not take is a VALIDATION
      // answer; every well-formed call is refused for its scope.
      expect(['FORBIDDEN', 'VALIDATION'], error.message).toContain(error.code);
      if (error.code === 'FORBIDDEN') expect(error.details?.rule).toBe('extension_scope');
    }
    for (const attempt of [
      () => runtime.query('meetings.meeting.get', { meetingId }, options),
      () => runtime.query('meetings.meeting.audio_read', { meetingId }, options),
      () => runtime.execute('meetings.meeting.delete', { meetingId }, options),
      () => runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, options),
      () => runtime.query('kernel.extension.token.list', {}, options),
      () => runtime.query('kernel.notification.list', {}, options),
      () => runtime.execute('kernel.notification.read', { all: true }, options),
      () => runtime.execute('kernel.notification.mute', { kind: 'kernel.approval_waiting', muted: true }, options),
      () => runtime.query('notes.note.list', { view: 'mine' }, options),
      () => runtime.query('notes.note.get', { noteId: randomUUID() }, options),
      () => runtime.query('notes.todo.list', { view: 'open' }, options),
      () => runtime.execute('notes.note.create', { title: 'x' }, options),
      () => runtime.execute('notes.todo.create', { title: 'x' }, options),
      () => runtime.execute('notes.note.clip', { title: 'x' }, options),
      () => runtime.execute('notes.todo.quick_capture', { title: 'x' }, options),
      () => runtime.execute('notes.extension.exchanged', { codeId: randomUUID() }, options),
    ]) {
      const error = await refusal(attempt());
      expect(error.code, error.message).toBe('FORBIDDEN');
      expect(error.details?.rule).toBe('extension_scope');
    }
    // A token with no scope that opens the command is refused the commands it would otherwise run.
    const noScope = await refusal(runtime.execute('meetings.meeting.create', CREATE, { actor: ext(users.member, tokens.member, []), orgId: orgA }));
    expect(noScope.details?.rule).toBe('extension_scope');
    const denied = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE outcome = 'denied' AND detail->>'rule' = 'extension_scope' AND org_id = $1`, [orgA])).rows);
    expect(denied.length).toBeGreaterThan(0);
    expect(denied.every((r) => r.detail.extensionToken === tokens.member)).toBe(true);
    // Org-less work (creating an org, the user's org list, sessions) has no org for a token to be bound to.
    const orgless = await refusal(runtime.forUser(actor, async () => 'reached'));
    expect(orgless.details?.rule).toBe('extension_org');
    const created = await refusal(createOrg(runtime, actor, 'Not by a token'));
    expect(created.status).toBeGreaterThanOrEqual(400);
  });

  it('refuses a token on the next call when it is revoked, expired, or its member was removed, demoted or disabled', async () => {
    const standing = async (userId: string, tokenId: string, orgId = orgA) => {
      const attempt = runtime.execute('meetings.meeting.create', CREATE, { actor: ext(userId, tokenId), orgId });
      const outcome = await attempt.then(() => 'ok', (error: unknown) => (error instanceof DomainError ? `${error.status} ${error.code}` : String(error)));
      // A start that went through is a live capture: end it, so the next attempt of this test is judged on the token's standing alone.
      await endCaptures();
      return outcome;
    };
    expect(await standing(users.member, tokens.memberTwo)).toBe('ok');
    // Revoked, with the runtime already holding the token: the next call is refused.
    await admin((c) => c.query('UPDATE ludy_kernel.extension_token SET revoked_at = now() WHERE id = $1', [tokens.memberTwo]));
    expect(await standing(users.member, tokens.memberTwo)).toBe('401 EXTENSION_TOKEN_INVALID');
    // Expired.
    const expired = randomUUID();
    await insertToken(orgA, users.member, expired, "- interval '40 days'");
    expect(await standing(users.member, expired)).toBe('401 EXTENSION_TOKEN_INVALID');
    // The token of another member, or of another org, or an id the member does not own.
    expect(await standing(users.member, tokens.other)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await standing(users.member, tokens.memberB)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await standing(users.memberB, tokens.memberB, orgA)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await standing(users.memberB, tokens.memberB, orgB)).toBe('ok');
    expect(await standing(users.member, randomUUID())).toBe('401 EXTENSION_TOKEN_INVALID');
    // Demoted to viewer, then restored; disabled, then enabled: each applies at once and, from #2740, for good.
    const revokedAt = async (tokenId: string) => (await admin((c) => c.query('SELECT revoked_at FROM ludy_kernel.extension_token WHERE id = $1', [tokenId]))).rows[0]?.revoked_at as Date | null;
    expect(await standing(users.other, tokens.other)).toBe('ok');
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [orgA, users.other]));
    expect(await standing(users.other, tokens.other)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await revokedAt(tokens.other), 'a demotion voids the token for good').not.toBeNull();
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [orgA, users.other]));
    // Step 2 of #2740: the demotion voided the token for good, so restoring the role does not revive it.
    expect(await standing(users.other, tokens.other)).toBe('401 EXTENSION_TOKEN_INVALID');
    // The disable step needs its own live token: the demotion above already voided the first one.
    const disableToken = randomUUID();
    await insertToken(orgA, users.other, disableToken);
    expect(await standing(users.other, disableToken)).toBe('ok');
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [users.other]));
    expect(await standing(users.other, disableToken)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await revokedAt(disableToken), 'disabling the user voids the token for good').not.toBeNull();
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [users.other]));
    expect(await standing(users.other, disableToken)).toBe('401 EXTENSION_TOKEN_INVALID');
    // Removed from the org: void, and still void when the member is added back (a new membership). A live token is
    // made for this step too, so the removal itself is what the assertions test.
    const removalToken = randomUUID();
    await insertToken(orgA, users.other, removalToken);
    expect(await standing(users.other, removalToken)).toBe('ok');
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgA, users.other]));
    expect(await standing(users.other, removalToken)).toBe('401 EXTENSION_TOKEN_INVALID');
    expect(await revokedAt(removalToken), 'removing the member voids the token and records it').not.toBeNull();
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA, users.other]));
    expect(await standing(users.other, removalToken)).toBe('401 EXTENSION_TOKEN_INVALID');
  });

  it('lets a token reach only the meetings it created, and no other member or token reads their status', async () => {
    const mine = ext(users.member, tokens.member);
    const { meetingId } = await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: mine, orgId: orgA });
    // The same member in the app makes another meeting: the token does not reach it.
    const { meetingId: inApp } = await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: browser(users.member), orgId: orgA });
    const status = (actor: UserActor, id: string) => runtime.query('meetings.meeting.extension_status', { meetingId: id }, { actor, orgId: orgA });
    await expect(status(mine, meetingId)).resolves.toMatchObject({ meetingId });
    expect((await refusal(status(mine, inApp))).code).toBe('MEETING_NOT_FOUND');
    // Another token of the same member, a token of another member, and the owner of the org read nothing of it either.
    const anotherToken = randomUUID();
    await insertToken(orgA, users.member, anotherToken);
    expect((await refusal(status(ext(users.member, anotherToken), meetingId))).code).toBe('MEETING_NOT_FOUND');
    const otherToken = randomUUID();
    await insertToken(orgA, users.other, otherToken);
    expect((await refusal(status(ext(users.other, otherToken), meetingId))).code).toBe('MEETING_NOT_FOUND');
    expect((await refusal(status(browser(users.ownerA), meetingId))).code).toBe('MEETING_NOT_FOUND');
    // Finishing an upload is the same: a meeting the token did not create answers as one that does not exist.
    const media = (id: string, actor: UserActor) =>
      runtime.execute(
        'meetings.media.record',
        { meetingId: id, kind: 'audio', keyId: 'k1', wrappedKeyHex: 'a'.repeat(120), storageKey: fileKey(orgA, 'b'.repeat(64)), sizeBytes: 10, sha256: 'b'.repeat(64), contentType: 'audio/webm', lengthSeconds: 5 },
        { actor, orgId: orgA },
      );
    expect((await refusal(media(inApp, mine))).code).toBe('MEETING_NOT_FOUND');
    expect((await refusal(media(meetingId, ext(users.member, anotherToken)))).code).toBe('MEETING_NOT_FOUND');
    // Fast auto-finalize (#13450 Step 0): before Step 1 declares extension scope, extension calls are refused FORBIDDEN;
    // once Step 1 declares extension scope, a token reaches only meetings its own extension_token_id created.
    const assemblePlanHasExt = meetingsQueries.some((q) => q.name === 'meetings.live.assemble_plan' && q.extension !== undefined);
    const assembleRecordHasExt = meetingsCommands.some((c) => c.name === 'meetings.live.assemble_record' && c.extension !== undefined);
    const assemblePlan = (id: string, actor: UserActor) => runtime.query('meetings.live.assemble_plan', { meetingId: id }, { actor, orgId: orgA });
    const assembleRecord = (id: string, actor: UserActor) =>
      runtime.execute(
        'meetings.live.assemble_record',
        { meetingId: id, keyId: 'k1', wrappedKeyHex: 'a'.repeat(120), storageKey: fileKey(orgA, 'b'.repeat(64)), sizeBytes: 10, sha256: 'b'.repeat(64), contentType: 'audio/webm', lengthSeconds: 5, pieces: 1, lastSeq: 0, leftOut: [] },
        { actor, orgId: orgA },
      );
    if (assemblePlanHasExt) {
      expect((await refusal(assemblePlan(inApp, mine))).code).toBe('MEETING_NOT_FOUND');
      expect((await refusal(assemblePlan(meetingId, ext(users.member, anotherToken)))).code).toBe('MEETING_NOT_FOUND');
      expect((await refusal(assemblePlan(meetingId, ext(users.other, otherToken)))).code).toBe('MEETING_NOT_FOUND');
    } else {
      expect((await refusal(assemblePlan(inApp, mine))).code).toBe('FORBIDDEN');
      expect((await refusal(assemblePlan(meetingId, ext(users.member, anotherToken)))).code).toBe('FORBIDDEN');
    }
    if (assembleRecordHasExt) {
      expect((await refusal(assembleRecord(inApp, mine))).code).toBe('MEETING_NOT_FOUND');
      expect((await refusal(assembleRecord(meetingId, ext(users.member, anotherToken)))).code).toBe('MEETING_NOT_FOUND');
      expect((await refusal(assembleRecord(meetingId, ext(users.other, otherToken)))).code).toBe('MEETING_NOT_FOUND');
    } else {
      expect((await refusal(assembleRecord(inApp, mine))).code).toBe('FORBIDDEN');
      expect((await refusal(assembleRecord(meetingId, ext(users.member, anotherToken)))).code).toBe('FORBIDDEN');
    }
    // A non-meeting id is not a meeting either.
    expect((await refusal(status(mine, randomUUID()))).code).toBe('MEETING_NOT_FOUND');
  });

  it('gives a token upload grants for a meeting\'s audio and video only', async () => {
    const mine = ext(users.member, tokens.member);
    const options = { actor: mine, orgId: orgA };
    for (const purpose of [undefined, 'document', 'social', 'import'] as const) {
      const error = await refusal(runtime.execute('kernel.file.upload.begin', purpose === undefined ? {} : { purpose }, options));
      expect(error.code).toBe('FORBIDDEN');
      expect(error.details?.rule).toBe('extension_scope');
    }
    const grant = await runtime.execute<{ uploadId: string }>('kernel.file.upload.begin', { purpose: 'meeting_audio' }, options);
    const claimed = await runtime.execute<{ purpose: string }>('kernel.file.upload.claim', { uploadId: grant.uploadId }, options);
    expect(claimed.purpose).toBe('meeting_audio');
    // A grant the same member made in the app for a document is missing to the token.
    const document = await runtime.execute<{ uploadId: string }>('kernel.file.upload.begin', { purpose: 'document' }, { actor: browser(users.member), orgId: orgA });
    expect((await refusal(runtime.execute('kernel.file.upload.claim', { uploadId: document.uploadId }, options))).code).toBe('NOT_FOUND');
    // Upload cap admission (#7256): meetings-scoped tokens count bytes without sha256, and are refused sha256 hash lookups.
    await expect(runtime.execute('kernel.file.upload.admit', { sizeBytes: 128 }, options)).resolves.toEqual({ counted: true });
    const withHash = await refusal(runtime.execute('kernel.file.upload.admit', { sizeBytes: 128, sha256: 'a'.repeat(64) }, options));
    expect(withHash.code).toBe('FORBIDDEN');
    expect(withHash.details?.rule).toBe('extension_scope');
  });

  it('lets a viewer connect no extension, a member with a stale second factor none, and a token none at all', async () => {
    const issue = { codeHash: createHash('sha256').update(randomBytes(8)).digest('hex'), codeChallenge: 'B'.repeat(43), scopes: ['meetings'], deviceName: 'Laptop', extensionId: 'a'.repeat(32) };
    expect((await refusal(runtime.execute('kernel.extension.code.issue', issue, { actor: browser(users.viewer), orgId: orgA }))).code).toBe('FORBIDDEN');
    const stale = { type: 'user' as const, userId: users.member, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) - 3600 };
    expect((await refusal(runtime.execute('kernel.extension.code.issue', issue, { actor: stale, orgId: orgA }))).code).toBe('STEP_UP_REQUIRED');
    const fresh = { ...stale, mfaAt: Math.floor(Date.now() / 1000) };
    const issued = await runtime.execute<{ codeId: string }>('kernel.extension.code.issue', issue, { actor: fresh, orgId: orgA });
    expect(issued.codeId).toBeTruthy();
    // No code is made without the id of the extension it is for (#2850, step 2 #2855): the input without it is refused before anything runs.
    const withoutId = Object.fromEntries(Object.entries(issue).filter(([key]) => key !== 'extensionId'));
    expect((await refusal(runtime.execute('kernel.extension.code.issue', withoutId, { actor: fresh, orgId: orgA }))).code).toBe('VALIDATION');
    // The audit row names the code's id and scopes and carries neither the hash, the challenge nor the device name.
    const row = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE command = 'kernel.extension.code.issue' AND org_id = $1 AND outcome = 'ok'`, [orgA])).rows[0]);
    const text = JSON.stringify(row?.detail);
    expect(text).not.toContain(issue.codeHash);
    expect(text).not.toContain(issue.codeChallenge);
    expect(text).not.toContain(issue.deviceName);
  });

  it('lists and revokes a member\'s own devices only, and a revoke ends the token on its next call', async () => {
    const own = await runtime.query<Array<{ id: string; deviceName: string }>>('kernel.extension.token.list', {}, { actor: browser(users.member), orgId: orgA });
    expect(own.map((t) => t.id)).toContain(tokens.member);
    expect(own.some((t) => t.id === tokens.other || t.id === tokens.memberB)).toBe(false);
    expect(JSON.stringify(own)).not.toMatch(/token_hash|tokenHash/);
    // Another member, the org's owner and a member of another org cannot revoke it: one answer, 404.
    for (const actor of [browser(users.other), browser(users.ownerA)]) {
      expect((await refusal(runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, { actor, orgId: orgA }))).code).toBe('EXTENSION_TOKEN_NOT_FOUND');
    }
    expect((await refusal(runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, { actor: browser(users.memberB), orgId: orgB }))).code).toBe('EXTENSION_TOKEN_NOT_FOUND');
    await expect(runtime.execute('meetings.meeting.create', CREATE, { actor: ext(users.member, tokens.member), orgId: orgA })).resolves.toBeTruthy();
    await runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, { actor: browser(users.member), orgId: orgA });
    expect((await refusal(runtime.execute('meetings.meeting.create', CREATE, { actor: ext(users.member, tokens.member), orgId: orgA }))).code).toBe('EXTENSION_TOKEN_INVALID');
    // Already revoked: the same single answer.
    expect((await refusal(runtime.execute('kernel.extension.token.revoke', { tokenId: tokens.member }, { actor: browser(users.member), orgId: orgA }))).code).toBe('EXTENSION_TOKEN_NOT_FOUND');
  });

  it('lets a notes-scoped token write private, tainted clips and quick todos while keeping every read closed (#3560)', async () => {
    const notesToken = randomUUID();
    await insertToken(orgA, users.member, notesToken, '', ['notes']);
    const actor = ext(users.member, notesToken, ['notes']);
    const options = { actor, orgId: orgA };

    const clipped = await runtime.execute<{ noteId: string; revision: number }>(
      'notes.note.clip',
      { title: 'Scoped clip', body: 'Hello world', tags: ['clip'], sourceUrl: 'https://example.com/item' },
      options,
    );
    const todo = await runtime.execute<{ todoId: string; revision: number }>(
      'notes.todo.quick_capture',
      { title: 'Scoped todo', details: 'Check contract' },
      options,
    );

    const noteRow = await admin(async (c) =>
      (await c.query<{ visibility: string; tainted: boolean; author_user_id: string }>(
        'SELECT visibility, tainted, author_user_id FROM ludy_notes.note WHERE id = $1',
        [clipped.noteId],
      )).rows[0],
    );
    expect(noteRow).toEqual({ visibility: 'private', tainted: true, author_user_id: users.member });

    const todoRow = await admin(async (c) =>
      (await c.query<{ tainted: boolean; owner_user_id: string }>(
        'SELECT tainted, owner_user_id FROM ludy_notes.todo WHERE id = $1',
        [todo.todoId],
      )).rows[0],
    );
    expect(todoRow).toEqual({ tainted: true, owner_user_id: users.member });

    // Every read and standard note/to-do mutation, as well as meetings/kernel routes, stays closed.
    for (const attempt of [
      () => runtime.query('notes.note.list', { view: 'mine' }, options),
      () => runtime.query('notes.note.get', { noteId: clipped.noteId }, options),
      () => runtime.query('notes.todo.list', { view: 'open' }, options),
      () => runtime.query('notes.todo.get', { todoId: todo.todoId }, options),
      () => runtime.execute('notes.note.create', { title: 'x', visibility: 'org' }, options),
      () => runtime.execute('notes.todo.create', { title: 'x' }, options),
      () => runtime.execute('meetings.meeting.create', CREATE, options),
      () => runtime.execute('kernel.file.upload.admit', { sizeBytes: 128 }, options),
      () => runtime.execute('kernel.extension.token.exchanged', { codeId: randomUUID() }, options),
    ]) {
      const err = await refusal(attempt());
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details?.rule).toBe('extension_scope');
    }
  });

  it('lets a notifications-scoped token read content-free unread feed metadata only while keeping full notification reads and push endpoints closed (#4886)', async () => {
    const notifyToken = randomUUID();
    await insertToken(orgA, users.member, notifyToken, '', ['notifications'], 'desktop');
    const actor = ext(users.member, notifyToken, ['notifications'], 'desktop');
    const options = { actor, orgId: orgA };

    const channelId = randomUUID();
    const convId = randomUUID();
    const otherConvId = randomUUID();
    const convNoticeId = randomUUID();
    const otherUserNoticeId = randomUUID();
    const readNoticeId = randomUUID();
    const staleNoticeId = randomUUID();
    const mutedNoticeId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
         VALUES ($1, $2, 'desk.agent', $3)`,
        [orgA, users.member, users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox', 'ext-scope-sandbox', 'Canary OA', $3)`,
        [orgA, channelId, users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, subject, status, last_message_at, last_inbound_at)
         VALUES
           ($1, $2, $4, 'direct', 't1', 'SECRET_CUSTOMER_NAME', 'new', now(), now()),
           ($1, $3, $4, 'direct', 't2', 'OTHER_CUSTOMER_NAME', 'new', now(), now())`,
        [orgA, convId, otherConvId, channelId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.notification (org_id, id, user_id, kind, dedupe_key, subject_type, subject_id, detail, created_at, read_at)
         VALUES
           ($1, $2, $3, 'kernel.conversation_new', $10, 'kernel.conversation', $4, '{"title":"SECRET_DETAIL_TEXT"}'::jsonb, now(), NULL),
           ($1, $5, $6, 'kernel.conversation_new', $11, 'kernel.conversation', $7, '{"title":"OTHER_USER_SECRET"}'::jsonb, now(), NULL),
           ($1, $8, $3, 'kernel.conversation_new', $12, 'kernel.conversation', $4, '{}'::jsonb, now(), now()),
           ($1, $9, $3, 'kernel.conversation_new', $13, 'kernel.conversation', $4, '{}'::jsonb, now() - interval '25 hours', NULL)`,
        [orgA, convNoticeId, users.member, convId, otherUserNoticeId, users.other, otherConvId, readNoticeId, staleNoticeId, `k:${convNoticeId}`, `k:${otherUserNoticeId}`, `k:${readNoticeId}`, `k:${staleNoticeId}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, 'meetings.morning')`,
        [orgA, users.member],
      );
      await c.query(
        `INSERT INTO ludy_kernel.notification (org_id, id, user_id, kind, dedupe_key, subject_type, subject_id, detail, created_at, read_at)
         VALUES ($1, $2, $3, 'meetings.morning', $4, NULL, NULL, '{}'::jsonb, now(), NULL)`,
        [orgA, mutedNoticeId, users.member, `k:${mutedNoticeId}`],
      );
    });

    const feed = await runtime.query<{ items: Array<Record<string, unknown>> }>('kernel.notification.desktop_feed', {}, options);
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]).toEqual({
      id: convNoticeId,
      kind: 'kernel.conversation_new',
      subjectType: 'kernel.conversation',
      subjectId: convId,
      createdAt: expect.any(String),
      read: false,
    });
    const serialized = JSON.stringify(feed);
    expect(serialized).not.toContain('SECRET_DETAIL_TEXT');
    expect(serialized).not.toContain('SECRET_CUSTOMER_NAME');
    expect(serialized).not.toContain('OTHER_USER_SECRET');
    expect(Object.keys(feed.items[0]!).sort()).toEqual(['createdAt', 'id', 'kind', 'read', 'subjectId', 'subjectType']);

    for (const attempt of [
      () => runtime.query('kernel.notification.list', {}, options),
      () => runtime.execute('kernel.notification.read', { all: true }, options),
      () => runtime.execute('kernel.notification.mute', { kind: 'kernel.approval_waiting', muted: true }, options),
      () => runtime.query('kernel.push.devices', { endpoint: null }, options),
      () => runtime.query('kernel.native_push.devices', {}, options),
      () => runtime.execute('notes.note.clip', { title: 'x' }, options),
      () => runtime.execute('meetings.meeting.create', CREATE, options),
    ]) {
      const err = await refusal(attempt());
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details?.rule).toBe('extension_scope');
    }
  });

  it('lets a zero-scope desktop token revoke strictly itself and refuses browser sessions on revoke_self (#4586)', async () => {
    const desktopOne = randomUUID();
    const desktopTwo = randomUUID();
    await insertToken(orgA, users.member, desktopOne, '', [], 'desktop');
    await insertToken(orgA, users.member, desktopTwo, '', [], 'desktop');
    const actorOne: UserActor = { type: 'user', userId: users.member, aal: 'aal1', mfaAt: null, extension: { tokenId: desktopOne, scopes: [], client: 'desktop' } };
    const actorTwo: UserActor = { type: 'user', userId: users.member, aal: 'aal1', mfaAt: null, extension: { tokenId: desktopTwo, scopes: [], client: 'desktop' } };

    // Zero-scope desktop tokens stay refused on scoped commands and arbitrary token revocation, and browser sessions cannot call revoke_self.
    expect((await refusal(runtime.execute('meetings.meeting.create', CREATE, { actor: actorOne, orgId: orgA }))).details?.rule).toBe('extension_scope');
    expect((await refusal(runtime.execute('kernel.extension.token.revoke', { tokenId: desktopTwo }, { actor: actorOne, orgId: orgA }))).details?.rule).toBe('extension_scope');
    expect((await refusal(runtime.execute('kernel.extension.token.revoke_self', {}, { actor: browser(users.member), orgId: orgA }))).code).toBe('FORBIDDEN');

    const res = await runtime.execute<{ tokenId: string; revoked: true }>('kernel.extension.token.revoke_self', {}, { actor: actorOne, orgId: orgA });
    expect(res).toEqual({ tokenId: desktopOne, revoked: true });

    const rows = await admin(async (c) =>
      (await c.query<{ id: string; revoked_at: Date | null }>('SELECT id, revoked_at FROM ludy_kernel.extension_token WHERE id = ANY($1::uuid[])', [[desktopOne, desktopTwo]])).rows,
    );
    expect(rows.find((r) => r.id === desktopOne)?.revoked_at).not.toBeNull();
    expect(rows.find((r) => r.id === desktopTwo)?.revoked_at).toBeNull();

    // Immediately invalid after self-revoke, while the second desktop token stays active.
    expect((await refusal(runtime.execute('kernel.extension.token.revoke_self', {}, { actor: actorOne, orgId: orgA }))).code).toBe('EXTENSION_TOKEN_INVALID');
    await expect(runtime.execute('kernel.extension.token.revoke_self', {}, { actor: actorTwo, orgId: orgA })).resolves.toEqual({ tokenId: desktopTwo, revoked: true });
  });

  it('scopes meetings.meeting.link_targets and pre-tagged meetings.meeting.create strictly to meetings tokens, caller RLS, and audits every read (#8723)', async () => {
    // Internal Projects projection must never be exposed on the HTTP extension route list.
    expect(matchExtensionRoute('POST', '/api/rpc/projects/extensionLinkTargets')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/linkTargets')).toMatchObject({ scope: 'meetings', write: false });

    const openProject = (await runtime.execute<{ projectId: string }>('projects.project.create', { name: 'Dự án mở', visibility: 'org' }, { actor: browser(users.member), orgId: orgA })).projectId;
    const privateProject = (await runtime.execute<{ projectId: string }>('projects.project.create', { name: 'Dự án kín', visibility: 'private', memberUserIds: [] }, { actor: browser(users.ownerA), orgId: orgA })).projectId;
    const myParty = (await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách quen', 'organization') RETURNING id", [orgA]))).rows[0]!.id;
    const unlinkedParty = (await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách chưa gặp', 'organization') RETURNING id", [orgA]))).rows[0]!.id;
    const foreignParty = (await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách tổ chức khác', 'organization') RETURNING id", [orgB]))).rows[0]!.id;

    // Prior meeting recorded by `member` linked to `myParty`.
    const prior = (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', { ...CREATE, title: 'Buổi cũ', partyId: myParty }, { actor: browser(users.member), orgId: orgA })).meetingId;
    expect(prior).toBeTruthy();

    const meetingsToken = randomUUID();
    await insertToken(orgA, users.member, meetingsToken, '', ['meetings']);
    const extActor = ext(users.member, meetingsToken, ['meetings']);
    const targets = await runtime.query<{ projects: Array<{ id: string; name: string }>; parties: Array<{ id: string; name: string }> }>('meetings.meeting.link_targets', {}, { actor: extActor, orgId: orgA });
    expect(targets.projects).toEqual([{ id: openProject, name: 'Dự án mở' }]);
    expect(targets.parties).toEqual([{ id: myParty, name: 'Khách quen' }]);
    expect(JSON.stringify(targets)).not.toContain('Dự án kín');
    expect(JSON.stringify(targets)).not.toContain('Khách chưa gặp');
    expect(JSON.stringify(targets)).not.toContain(unlinkedParty);

    // Every sensitive read of link_targets writes an audit event stamped with the extension token id.
    const targetAudits = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.meeting.link_targets'", [orgA])).rows,
    );
    expect(targetAudits.length).toBeGreaterThanOrEqual(1);
    expect(targetAudits.some((r) => r.detail.extensionToken === meetingsToken)).toBe(true);

    // Wrong scope (`notes`) is refused on meetings.meeting.link_targets.
    const notesToken = randomUUID();
    await insertToken(orgA, users.member, notesToken, '', ['notes']);
    const wrongScope = await refusal(runtime.query('meetings.meeting.link_targets', {}, { actor: ext(users.member, notesToken, ['notes']), orgId: orgA }));
    expect(wrongScope.code).toBe('FORBIDDEN');
    expect(wrongScope.details?.rule).toBe('extension_scope');

    // Extension token creates a pre-tagged meeting atomically with authorized projectId + partyId.
    const { meetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { ...CREATE, title: 'Họp gắn nhanh', projectId: openProject, partyId: myParty },
      { actor: extActor, orgId: orgA },
    );
    const createdLinks = await admin(async (c) =>
      (await c.query<{ project_id: string | null; party_id: string | null }>('SELECT project_id, party_id FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgA, meetingId])).rows,
    );
    expect(createdLinks.some((r) => r.project_id === openProject)).toBe(true);
    expect(createdLinks.some((r) => r.party_id === myParty)).toBe(true);
    await endCaptures();

    // Unauthorized private project, unlinked same-org party (ADR-0047 point 10), and cross-org party refuse and roll back meeting creation (zero orphan rows).
    const beforeCount = Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgA]))).rows[0]!.n);
    expect((await refusal(runtime.execute('meetings.meeting.create', { ...CREATE, title: 'Họp dự án kín', projectId: privateProject }, { actor: extActor, orgId: orgA }))).code).toBe('LINK_TARGET_NOT_FOUND');
    expect((await refusal(runtime.execute('meetings.meeting.create', { ...CREATE, title: 'Họp khách chưa gắn', partyId: unlinkedParty }, { actor: extActor, orgId: orgA }))).code).toBe('LINK_TARGET_NOT_FOUND');
    expect((await refusal(runtime.execute('meetings.meeting.create', { ...CREATE, title: 'Họp khách lạ', partyId: foreignParty }, { actor: extActor, orgId: orgA }))).code).toBe('LINK_TARGET_NOT_FOUND');
    const afterCount = Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgA]))).rows[0]!.n);
    expect(afterCount).toBe(beforeCount);

    // A customer erased on request keeps its row and its link (#8858): the picker no longer offers it and a pre-tag to it is refused, with no orphan meeting.
    await admin((c) => c.query("UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2", [orgA, myParty]));
    const erasedTargets = await runtime.query<{ parties: Array<{ id: string; name: string }> }>('meetings.meeting.link_targets', {}, { actor: extActor, orgId: orgA });
    expect(erasedTargets.parties).toEqual([]);
    expect((await refusal(runtime.execute('meetings.meeting.create', { ...CREATE, title: 'Họp khách đã xóa', partyId: myParty }, { actor: extActor, orgId: orgA }))).code).toBe('LINK_TARGET_NOT_FOUND');
    const erasedCount = Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgA]))).rows[0]!.n);
    expect(erasedCount).toBe(beforeCount);
  });

  // The pre-tag of a customer on create is a narrow door (ADR-0047 point 10): the SQL names conditions (the member's own meeting, not expired, no duplicate, linked), and each of those is pinned by a party that fails only that
  // one (#8862), so removing one from the create SQL (`modules/meetings/src/meetings.ts`) fails here. The org conditions are also backed by row security, so the foreign-org cases pin the invariant (nothing of another org
  // can be tagged) and not that line of SQL alone. The existing test above pins the unlinked and the foreign-org party; these are the rest, with the project side and the browser branch.
  it('pre-tags a customer by token only when it is linked on one of the member\'s own non-expired meetings and is no duplicate, and refuses every other party, a foreign or template project and a bad browser pre-tag with LINK_TARGET_NOT_FOUND, leaving no meeting (#8862)', async () => {
    const addParty = async (org: string, name: string) => (await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [org, name]))).rows[0]!.id;
    const create = (actor: UserActor, extra: Record<string, unknown>, org = orgA) => runtime.execute<{ meetingId: string }>('meetings.meeting.create', { ...CREATE, ...extra }, { actor, orgId: org });
    const meetingsIn = async (org: string) => Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [org]))).rows[0]!.n);

    // Four parties, each linked on a meeting the browser path made (it checks that the party exists and is no duplicate):
    // `own` on the token member's own live meeting (the one that must pass), `theirs` only on another member's meeting, `lapsed` only on the member's own meeting whose text retention then ended,
    // and `merged` on the member's own live meeting, then marked as a duplicate of `own`.
    const own = await addParty(orgA, 'Khách của tôi (8862)');
    const theirs = await addParty(orgA, 'Khách của người khác (8862)');
    const lapsed = await addParty(orgA, 'Khách hết hạn lưu (8862)');
    const merged = await addParty(orgA, 'Khách trùng (8862)');
    await create(browser(users.member), { title: 'Họp khách của tôi', partyId: own });
    await create(browser(users.other), { title: 'Họp của người khác', partyId: theirs });
    const lapsedMeeting = (await create(browser(users.member), { title: 'Họp đã hết hạn lưu', partyId: lapsed })).meetingId;
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgA, lapsedMeeting]));
    const mergedMeeting = (await create(browser(users.member), { title: 'Họp khách trùng', partyId: merged })).meetingId;
    expect(mergedMeeting).toBeTruthy();
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgA, merged, own]));

    const token = randomUUID();
    await insertToken(orgA, users.member, token, '', ['meetings']);
    const extActor = ext(users.member, token, ['meetings']);

    // The control: the party linked on the member's own live meeting passes, so each refusal below is its own condition and not a broken fixture.
    const passed = await create(extActor, { title: 'Họp gắn khách của tôi', partyId: own });
    expect((await admin((c) => c.query<{ party_id: string | null }>('SELECT party_id FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgA, passed.meetingId]))).rows.map((r) => r.party_id)).toEqual([own]);
    await endCaptures();

    // Projects on the same door: another org's project, and a template of this org, are not in the picker's answer, so the create refuses them too.
    const foreignProject = (await runtime.execute<{ projectId: string }>('projects.project.create', { name: 'Dự án tổ chức khác (8862)', visibility: 'org' }, { actor: browser(users.ownerB), orgId: orgB })).projectId;
    const templateProject = (await runtime.execute<{ projectId: string }>('projects.project.create', { name: 'Dự án mẫu (8862)', visibility: 'org' }, { actor: browser(users.member), orgId: orgA })).projectId;
    await admin((c) => c.query('UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2', [orgA, templateProject]));

    // The control for the project side: an ordinary, non-template project of the token's own org passes and is linked, so the two project refusals below are their own condition and not a broken fixture.
    const ordinaryProject = (await runtime.execute<{ projectId: string }>('projects.project.create', { name: 'Dự án thường (8862)', visibility: 'org' }, { actor: browser(users.member), orgId: orgA })).projectId;
    const projectPassed = await create(extActor, { title: 'Họp gắn dự án thường', projectId: ordinaryProject });
    expect((await admin((c) => c.query<{ project_id: string | null }>('SELECT project_id FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgA, projectPassed.meetingId]))).rows.map((r) => r.project_id)).toEqual([ordinaryProject]);
    await endCaptures();

    const before = await meetingsIn(orgA);
    const refused = async (label: string, actor: UserActor, extra: Record<string, unknown>) => {
      const error = await refusal(create(actor, { title: label, ...extra }));
      expect(error.code, label).toBe('LINK_TARGET_NOT_FOUND');
      expect(error.status, label).toBe(404);
    };
    // The token: a customer linked only on another member's meeting, only on an expired meeting of its own member, a duplicate, a project of another org, a template.
    await refused('Họp khách của người khác', extActor, { partyId: theirs });
    await refused('Họp khách đã hết hạn lưu', extActor, { partyId: lapsed });
    await refused('Họp khách trùng', extActor, { partyId: merged });
    await refused('Họp dự án tổ chức khác', extActor, { projectId: foreignProject });
    await refused('Họp dự án mẫu', extActor, { projectId: templateProject });
    // The browser branch: an id that names no customer, a customer of another org, and a duplicate.
    await refused('Họp khách không có', browser(users.member), { partyId: randomUUID() });
    await refused('Họp khách tổ chức khác', browser(users.member), { partyId: await addParty(orgB, 'Khách tổ chức khác (8862)') });
    await refused('Họp khách trùng trình duyệt', browser(users.member), { partyId: merged });
    // Each refusal rolled back its meeting: none was left behind.
    expect(await meetingsIn(orgA)).toBe(before);
  });

  it('scopes meetings.notes.append to active token-created meetings, sanitizes input, never reads/leaks content, and audits length only (#8827)', async () => {
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/notesAppend')).toMatchObject({ scope: 'meetings', write: true });
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/results/notesGet')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/results/notesSave')).toBeNull();

    const activeToken = randomUUID();
    const secondMemberToken = randomUUID();
    const otherMemberToken = randomUUID();
    const notesScopeToken = randomUUID();
    const agendaScopeToken = randomUUID();
    await insertToken(orgA, users.member, activeToken, '', ['meetings'], 'desktop');
    await insertToken(orgA, users.member, secondMemberToken, '', ['meetings'], 'extension');
    await insertToken(orgA, users.other, otherMemberToken, '', ['meetings'], 'extension');
    await insertToken(orgA, users.member, notesScopeToken, '', ['notes'], 'extension');
    await insertToken(orgA, users.member, agendaScopeToken, '', ['agenda'], 'extension');

    const ownActor = ext(users.member, activeToken, ['meetings'], 'desktop');
    const secondActor = ext(users.member, secondMemberToken, ['meetings'], 'extension');
    const otherActor = ext(users.other, otherMemberToken, ['meetings'], 'extension');
    const notesActor = ext(users.member, notesScopeToken, ['notes'], 'extension');
    const agendaActor = ext(users.member, agendaScopeToken, ['agenda'], 'extension');
    const foreignActor = ext(users.memberB, tokens.memberB, ['meetings'], 'extension');

    // Create an org-visible meeting with activeToken so non-recorders can SELECT it, proving no 403-vs-404 oracle exists.
    const { meetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { ...CREATE, title: 'Họp chốt giá', visibility: 'org' },
      { actor: ownActor, orgId: orgA },
    );
    await endCaptures();
    // Browser-created meeting by the same recorder (extension_token_id IS NULL).
    const { meetingId: browserMeetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { ...CREATE, title: 'Họp tạo trên web', visibility: 'org' },
      { actor: browser(users.member), orgId: orgA },
    );

    // Seed private note content via browser notes.save to verify append NEVER returns existing content.
    const secretLine = 'SECRET_PREEXISTING_NOTE_CONTENT';
    await runtime.execute(
      'meetings.notes.save',
      { meetingId, body: secretLine, basedOn: null },
      { actor: browser(users.member), orgId: orgA },
    );

    // 1. Owning meetings token appends bookmark (omitted text and whitespace-only text -> [mm:ss] ★) and sanitized custom line.
    const res1 = await runtime.execute<Record<string, unknown>>(
      'meetings.notes.append',
      { meetingId, elapsedSeconds: 65 },
      { actor: ownActor, orgId: orgA },
    );
    expect(Object.keys(res1).sort()).toEqual(['meetingId', 'saved', 'updatedAt']);
    expect(res1).toMatchObject({ meetingId, saved: true });
    expect('body' in res1).toBe(false);
    expect(JSON.stringify(res1)).not.toContain(secretLine);

    const secretAppendText = 'Chốt giá\t15tr\r\nkhách đồng ý\u0000\u0007\u007F  ngay';
    const res2 = await runtime.execute<Record<string, unknown>>(
      'meetings.notes.append',
      { meetingId, elapsedSeconds: 3661, text: secretAppendText },
      { actor: ownActor, orgId: orgA },
    );
    expect(Object.keys(res2).sort()).toEqual(['meetingId', 'saved', 'updatedAt']);
    expect(JSON.stringify(res2)).not.toContain('Chốt giá');
    expect(JSON.stringify(res2)).not.toContain(secretLine);

    await runtime.execute(
      'meetings.notes.append',
      { meetingId, elapsedSeconds: 12, text: '   \n\t\u0000  ' },
      { actor: ownActor, orgId: orgA },
    );

    const storedAfterAppend = await runtime.query<{ body: string }>(
      'meetings.notes.get',
      { meetingId },
      { actor: browser(users.member), orgId: orgA },
    );
    expect(storedAfterAppend.body).toBe(
      `${secretLine}\n[01:05] ★\n[1:01:01] Chốt giá 15tr khách đồng ý ngay\n[00:12] ★`,
    );

    // 2. Audit rows record extensionToken + length + elapsedSeconds and NEVER record any note text.
    const appendAudits = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.notes.append' AND outcome = 'ok'",
        [orgA],
      )).rows,
    );
    expect(appendAudits).toHaveLength(3);
    for (const row of appendAudits) {
      expect(row.detail.extensionToken).toBe(activeToken);
      expect(typeof row.detail.length).toBe('number');
      expect(typeof row.detail.elapsedSeconds).toBe('number');
      const raw = JSON.stringify(row.detail);
      expect(raw).not.toContain(secretLine);
      expect(raw).not.toContain('Chốt giá');
      expect(raw).not.toContain('15tr');
    }

    // 3. Uniform 404 MEETING_NOT_FOUND for: other member on org-visible meeting, second token of same member, browser-created meeting, expired text retention, nonexistent ID.
    const { meetingId: expiredMeetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { ...CREATE, title: 'Họp hết hạn chữ' },
      { actor: ownActor, orgId: orgA },
    );
    await endCaptures();
    await admin((c) => c.query(`UPDATE ludy_meetings.meeting SET text_retention_date = '2000-01-01'::date WHERE id = $1`, [expiredMeetingId]));

    for (const attempt of [
      () => runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10, text: 'x' }, { actor: otherActor, orgId: orgA }),
      () => runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10, text: 'x' }, { actor: secondActor, orgId: orgA }),
      () => runtime.execute('meetings.notes.append', { meetingId: browserMeetingId, elapsedSeconds: 10, text: 'x' }, { actor: ownActor, orgId: orgA }),
      () => runtime.execute('meetings.notes.append', { meetingId: expiredMeetingId, elapsedSeconds: 10, text: 'x' }, { actor: ownActor, orgId: orgA }),
      () => runtime.execute('meetings.notes.append', { meetingId: randomUUID(), elapsedSeconds: 10, text: 'x' }, { actor: ownActor, orgId: orgA }),
    ]) {
      const err = await refusal(attempt());
      expect(err.status).toBe(404);
      expect(err.code).toBe('MEETING_NOT_FOUND');
    }

    // 4. Wrong-scope tokens (notes, agenda) are refused FORBIDDEN extension_scope; cross-org token is refused 401; viewer is refused FORBIDDEN.
    for (const actor of [notesActor, agendaActor]) {
      const err = await refusal(runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10 }, { actor, orgId: orgA }));
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details?.rule).toBe('extension_scope');
    }
    const crossOrgErr = await refusal(
      runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10 }, { actor: foreignActor, orgId: orgA }),
    );
    expect(crossOrgErr.status).toBe(401);
    expect(crossOrgErr.code).toBe('EXTENSION_TOKEN_INVALID');

    const crossOrgOwnOrgErr = await refusal(
      runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10 }, { actor: foreignActor, orgId: orgB }),
    );
    expect(crossOrgOwnOrgErr.status).toBe(404);
    expect(crossOrgOwnOrgErr.code).toBe('MEETING_NOT_FOUND');

    const viewerErr = await refusal(
      runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 10 }, { actor: browser(users.viewer), orgId: orgA }),
    );
    expect(viewerErr.code).toBe('FORBIDDEN');

    // Extension tokens remain refused on private note read and overwrite commands.
    for (const attempt of [
      () => runtime.query('meetings.notes.get', { meetingId }, { actor: ownActor, orgId: orgA }),
      () => runtime.execute('meetings.notes.save', { meetingId, body: 'overwrite', basedOn: null }, { actor: ownActor, orgId: orgA }),
    ]) {
      const err = await refusal(attempt());
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details?.rule).toBe('extension_scope');
    }

    // 5. NOTES_TOO_LONG (422) preserves existing notes atomically without leaking existing length or text.
    const almostFull = 'x'.repeat(NOTES_BODY_MAX - 5);
    await runtime.execute(
      'meetings.notes.save',
      { meetingId, body: almostFull, basedOn: (await runtime.query<{ updatedAt: string | null }>('meetings.notes.get', { meetingId }, { actor: browser(users.member), orgId: orgA })).updatedAt },
      { actor: browser(users.member), orgId: orgA },
    );
    const tooLongErr = await refusal(
      runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 20, text: 'overflow' }, { actor: ownActor, orgId: orgA }),
    );
    expect(tooLongErr.status).toBe(422);
    expect(tooLongErr.code).toBe('NOTES_TOO_LONG');
    expect(tooLongErr.details).toBeUndefined();
    expect(tooLongErr.message).not.toContain(String(almostFull.length));
    expect(tooLongErr.message).not.toContain('xxxx');
    const preserved = await runtime.query<{ body: string }>('meetings.notes.get', { meetingId }, { actor: browser(users.member), orgId: orgA });
    expect(preserved.body).toBe(almostFull);

    // 6. Ended meeting (ended_at IS NOT NULL) is refused 409 MEETING_CAPTURE_ENDED.
    await runtime.execute(
      'meetings.meeting.recording_stopped',
      { meetingId, lengthSeconds: 120 },
      { actor: ownActor, orgId: orgA },
    );
    const endedErr = await refusal(
      runtime.execute('meetings.notes.append', { meetingId, elapsedSeconds: 121, text: 'late note' }, { actor: ownActor, orgId: orgA }),
    );
    expect(endedErr.status).toBe(409);
    expect(endedErr.code).toBe('MEETING_CAPTURE_ENDED');
  });

  it('scopes meetings.agenda.prep strictly to agenda tokens, active 30-min window, published non-expired series items, contact scrubbing, caller RLS, and sensitive audit (#8914)', async () => {
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/agenda/prep')).toMatchObject({ scope: 'agenda', write: false });
    expect(matchExtensionRoute('GET', '/api/rpc/meetings/agenda/prep')).toBeNull();

    // Clean any calendar connections left by prior tests in orgA/orgB for deterministic assertions.
    await admin((c) => c.query('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = ANY($1::uuid[])', [[orgA, orgB]]));

    const extAgendaToken = randomUUID();
    const desktopAgendaToken = randomUUID();
    const ownerAgendaToken = randomUUID();
    const otherAgendaToken = randomUUID();
    const foreignAgendaToken = randomUUID();
    const meetingsOnlyToken = randomUUID();
    const notesOnlyToken = randomUUID();
    const notificationsOnlyToken = randomUUID();
    const emptyScopeDesktopToken = randomUUID();
    const revokedAgendaToken = randomUUID();
    const expiredAgendaToken = randomUUID();

    await insertToken(orgA, users.member, extAgendaToken, '', ['agenda'], 'extension');
    await insertToken(orgA, users.member, desktopAgendaToken, '', ['agenda'], 'desktop');
    await insertToken(orgA, users.ownerA, ownerAgendaToken, '', ['agenda'], 'extension');
    await insertToken(orgA, users.other, otherAgendaToken, '', ['agenda'], 'extension');
    await insertToken(orgB, users.memberB, foreignAgendaToken, '', ['agenda'], 'extension');
    await insertToken(orgA, users.member, meetingsOnlyToken, '', ['meetings'], 'extension');
    await insertToken(orgA, users.member, notesOnlyToken, '', ['notes'], 'extension');
    await insertToken(orgA, users.member, notificationsOnlyToken, '', ['notifications'], 'desktop');
    await insertToken(orgA, users.member, emptyScopeDesktopToken, '', [], 'desktop');
    await insertToken(orgA, users.member, revokedAgendaToken, '', ['agenda'], 'extension');
    await admin((c) => c.query('UPDATE ludy_kernel.extension_token SET revoked_at = now() WHERE id = $1', [revokedAgendaToken]));
    await insertToken(orgA, users.member, expiredAgendaToken, "- interval '40 days'", ['agenda'], 'extension');

    const memberConnId = randomUUID();
    const ownerConnId = randomUUID();
    const otherOffConnId = randomUUID();
    const seriesPublished = randomUUID();
    const seriesDraftOnly = randomUUID();
    const seriesExpired = randomUUID();
    const seriesScrubbedEmpty = randomUUID();

    const prevPublishedId = randomUUID();
    const prevDraftOnlyId = randomUUID();
    const prevExpiredId = randomUUID();
    const prevScrubbedEmptyId = randomUUID();

    const agendaInWindowId = randomUUID();
    const agendaDraftOnlyId = randomUUID();
    const agendaExpiredId = randomUUID();
    const agendaScrubbedEmptyId = randomUUID();
    const agendaTooFarId = randomUUID();
    const agendaEndedId = randomUUID();
    const ownerAgendaId = randomUUID();
    const otherOffAgendaId = randomUUID();

    // Create 3 real tasks for linked-task status filtering (open in_progress, done, cancelled).
    const openTaskId = (await runtime.execute<{ taskId: string }>('kernel.task.create', { title: 'Open linked task', assigneePositionId: null }, { actor: browser(users.member), orgId: orgA })).taskId;
    const doneTaskId = (await runtime.execute<{ taskId: string }>('kernel.task.create', { title: 'Done linked task', assigneePositionId: null }, { actor: browser(users.member), orgId: orgA })).taskId;
    const cancelledTaskId = (await runtime.execute<{ taskId: string }>('kernel.task.create', { title: 'Cancelled linked task', assigneePositionId: null }, { actor: browser(users.member), orgId: orgA })).taskId;

    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.task SET status = 'in_progress', due = '2026-12-22T05:00:00Z'::timestamptz WHERE org_id = $1 AND id = $2`, [orgA, openTaskId]);
      await c.query(`UPDATE ludy_kernel.task SET status = 'done' WHERE org_id = $1 AND id = $2`, [orgA, doneTaskId]);
      await c.query(`UPDATE ludy_kernel.task SET status = 'cancelled' WHERE org_id = $1 AND id = $2`, [orgA, cancelledTaskId]);

      // Active readable calendar for member & ownerA; read_events = false for other.
      await c.query(
        `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, status, read_events)
         VALUES
           ($1, $2, $3, 'google', 'member-prep@test', 'Member Cal', ARRAY['https://www.googleapis.com/auth/calendar.events.readonly'], 'active', true),
           ($1, $4, $5, 'google', 'owner-prep@test', 'Owner Cal', ARRAY['https://www.googleapis.com/auth/calendar.events.readonly'], 'active', true),
           ($1, $6, $7, 'google', 'other-prep@test', 'Other Cal', ARRAY['https://www.googleapis.com/auth/calendar.events.readonly'], 'active', false)`,
        [orgA, memberConnId, users.member, ownerConnId, users.ownerA, otherOffConnId, users.other],
      );

      // Previous meetings in series: attendees-only by member (so ownerA cannot read under caller RLS).
      await c.query(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status,
           consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id
         )
         VALUES
           ($1, $2, $10, 'vi', now() - interval '7 days', now() - interval '7 days' + interval '45 minutes', 2700, $3, 'attendees', 'completed',
            'told_at_start', $3, now(), '2026-11-v1', current_date + 20, current_date + 30, $4),
           ($1, $5, 'Họp chỉ có nháp', 'vi', now() - interval '5 days', now() - interval '5 days' + interval '30 minutes', 1800, $3, 'attendees', 'completed',
            'told_at_start', $3, now(), '2026-11-v1', current_date + 20, current_date + 30, $6),
           ($1, $7, 'Họp hết hạn chữ', 'vi', now() - interval '6 days', now() - interval '6 days' + interval '30 minutes', 1800, $3, 'attendees', 'completed',
            'told_at_start', $3, now(), '2026-11-v1', current_date + 20, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $8),
           ($1, $9, 'Họp toàn liên hệ', 'vi', now() - interval '4 days', now() - interval '4 days' + interval '30 minutes', 1800, $3, 'attendees', 'completed',
            'told_at_start', $3, now(), '2026-11-v1', current_date + 20, current_date + 30, $11)`,
        [
          orgA,
          prevPublishedId,
          users.member,
          seriesPublished,
          prevDraftOnlyId,
          seriesDraftOnly,
          prevExpiredId,
          seriesExpired,
          prevScrubbedEmptyId,
          'Họp giao ban \u200B\u202E an@example.com +84 912-345-678 https://meet.google.com/secret-room',
          seriesScrubbedEmpty,
        ],
      );

      // Published + draft meeting_result rows.
      await c.query(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
         VALUES
           ($1, $2, 'SECRET_SUMMARY_NEVER_LEAK', $3::jsonb, 'manual', 'published', false),
           ($1, $2, 'SECRET_DRAFT_SUMMARY', '["SECRET_DRAFT_DECISION_NEVER_LEAK"]'::jsonb, 'manual', 'draft', true),
           ($1, $4, 'DRAFT_ONLY_SUMMARY', '["DRAFT_ONLY_DECISION_NEVER_LEAK"]'::jsonb, 'manual', 'draft', false),
           ($1, $5, 'EXPIRED_SUMMARY', '["EXPIRED_DECISION_NEVER_LEAK"]'::jsonb, 'manual', 'published', false),
           ($1, $6, 'EMPTY_AFTER_SCRUB_SUMMARY', '["only-email@example.com", "+84 909 123 456"]'::jsonb, 'manual', 'published', false)`,
        [
          orgA,
          prevPublishedId,
          JSON.stringify([
            'Chốt giá trước 2026-12-20 liên hệ boss@example.com hoặc (028) 3812-3456 xem acme.vn/quote \u200D',
            'Ký hợp đồng mới với đối tác miền Nam',
            'Mở thêm kho hàng quận 7',
            'Quyết định thứ tư vượt giới hạn ba mục',
          ]),
          prevDraftOnlyId,
          prevExpiredId,
          prevScrubbedEmptyId,
        ],
      );

      // Published + draft action_item rows (including done/cancelled linked tasks and contact PII).
      await c.query(
        `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted, task_id)
         VALUES
           ($1, $2, 'Gọi khách 0912.345.678 hoặc mail lead@example.com tại www.vendor.vn trước 2026-12-20', 'SECRET_WHO_NEVER_LEAK', 'SECRET_WHEN_NEVER_LEAK', '2026-12-20'::date, 10, 'published', 'suggested', '["contact_in_title"]'::jsonb, false, NULL),
           ($1, $2, 'DONE_TASK_EXCLUDED', 'An', 'hôm nay', NULL, 20, 'published', 'accepted', '[]'::jsonb, false, $3),
           ($1, $2, 'CANCELLED_TASK_EXCLUDED', 'An', 'hôm nay', NULL, 30, 'published', 'accepted', '[]'::jsonb, false, $4),
           ($1, $2, 'Hoàn thiện báo giá quý 4', 'An', 'tuần này', NULL, 40, 'published', 'accepted', '[]'::jsonb, false, $5),
           ($1, $2, 'Kiểm tra tiến độ giao hàng', 'Bình', 'thứ sáu', '2026-12-25'::date, 50, 'published', 'suggested', '[]'::jsonb, false, NULL),
           ($1, $2, 'Việc thứ tư vượt giới hạn ba mục', 'Chi', 'thứ bảy', NULL, 60, 'published', 'suggested', '[]'::jsonb, false, NULL),
           ($1, $2, 'SECRET_DRAFT_ACTION_NEVER_LEAK', 'An', 'mai', NULL, 70, 'draft', 'suggested', '[]'::jsonb, true, NULL),
           ($1, $6, 'DRAFT_ONLY_ACTION_NEVER_LEAK', 'An', 'mai', NULL, 10, 'draft', 'suggested', '[]'::jsonb, false, NULL),
           ($1, $7, 'EXPIRED_ACTION_NEVER_LEAK', 'An', 'mai', NULL, 10, 'published', 'suggested', '[]'::jsonb, false, NULL)`,
        [orgA, prevPublishedId, doneTaskId, cancelledTaskId, openTaskId, prevDraftOnlyId, prevExpiredId],
      );

      // Private notes and transcript segments on prevPublishedId must never leak.
      await c.query(
        `INSERT INTO ludy_meetings.meeting_note (org_id, meeting_id, body)
         VALUES ($1, $2, 'SECRET_PRIVATE_NOTE_NEVER_LEAK')`,
        [orgA, prevPublishedId],
      );
      await c.query(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         VALUES ($1, $2, 0, 5, 'Người nói 1', 'SECRET_TRANSCRIPT_NEVER_LEAK', 'published')`,
        [orgA, prevPublishedId],
      );

      // Upcoming and out-of-window calendar_agenda rows (20-26 min ahead so starts_at - 15m > now() and prior tests' recordings at now() do not hide them).
      await c.query(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url, invitee_count, series_id)
         VALUES
           ($1, $2, $3, $4, 'ev-pub', 'Họp tuần này', now() + interval '20 minutes', now() + interval '50 minutes', 'Asia/Ho_Chi_Minh', 'https://meet.google.com/abc-defg-hij?pwd=SECRET_JOIN', 3, $5),
           ($1, $6, $3, $4, 'ev-draft', 'Họp nháp', now() + interval '22 minutes', now() + interval '52 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $7),
           ($1, $8, $3, $4, 'ev-exp', 'Họp hết hạn', now() + interval '24 minutes', now() + interval '54 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $9),
           ($1, $10, $3, $4, 'ev-empty', 'Họp trống sau lọc', now() + interval '26 minutes', now() + interval '56 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $11),
           ($1, $12, $3, $4, 'ev-far', 'Họp quá xa', now() + interval '45 minutes', now() + interval '75 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $5),
           ($1, $13, $3, $4, 'ev-ended', 'Họp đã qua', now() - interval '60 minutes', now() - interval '10 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $5),
           ($1, $14, $15, $16, 'ev-owner', 'Họp owner không có quyền đọc', now() + interval '20 minutes', now() + interval '50 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $5),
           ($1, $17, $18, $19, 'ev-other-off', 'Họp tắt đọc lịch', now() + interval '20 minutes', now() + interval '50 minutes', 'Asia/Ho_Chi_Minh', NULL, 2, $5)`,
        [
          orgA,
          agendaInWindowId,
          memberConnId,
          users.member,
          seriesPublished,
          agendaDraftOnlyId,
          seriesDraftOnly,
          agendaExpiredId,
          seriesExpired,
          agendaScrubbedEmptyId,
          seriesScrubbedEmpty,
          agendaTooFarId,
          agendaEndedId,
          ownerAgendaId,
          ownerConnId,
          users.ownerA,
          otherOffAgendaId,
          otherOffConnId,
          users.other,
        ],
      );
    });

    // 1. Both extension and desktop agenda-scoped tokens receive scrubbed, capped published prep items.
    for (const [tokenId, client] of [
      [extAgendaToken, 'extension'],
      [desktopAgendaToken, 'desktop'],
    ] as const) {
      const actor = ext(users.member, tokenId, ['agenda'], client);
      const prep = await runtime.query<{
        enabled: boolean;
        items: Array<{
          agendaId: string;
          previousMeetingId: string;
          previousMeetingTitle: string;
          previousMeetingDate: string;
          decisions: string[];
          openActions: Array<{ title: string; dueDate: string | null }>;
        }>;
      }>('meetings.agenda.prep', {}, { actor, orgId: orgA });

      expect(prep.enabled).toBe(true);
      expect(prep.items).toHaveLength(1);
      const item = prep.items[0]!;
      expect(Object.keys(item).sort()).toEqual([
        'agendaId',
        'decisions',
        'openActions',
        'previousMeetingDate',
        'previousMeetingId',
        'previousMeetingTitle',
      ]);
      expect(item.agendaId).toBe(agendaInWindowId);
      expect(item.previousMeetingId).toBe(prevPublishedId);
      expect(item.previousMeetingTitle).toBe('Họp giao ban');
      expect(item.decisions).toHaveLength(3);
      expect(item.decisions[0]).toContain('2026-12-20');
      expect(item.openActions).toHaveLength(3);
      for (const action of item.openActions) {
        expect(Object.keys(action).sort()).toEqual(['dueDate', 'title']);
      }
      expect(item.openActions[0]?.title).toContain('2026-12-20');
      expect(item.openActions[0]?.dueDate).toBe('2026-12-20');
      expect(item.openActions[1]).toEqual({ title: 'Hoàn thiện báo giá quý 4', dueDate: '2026-12-22' });
      expect(item.openActions[2]).toEqual({ title: 'Kiểm tra tiến độ giao hàng', dueDate: '2026-12-25' });

      const serialized = JSON.stringify(prep);
      for (const forbidden of [
        'SECRET_SUMMARY_NEVER_LEAK',
        'SECRET_DRAFT_DECISION_NEVER_LEAK',
        'DRAFT_ONLY_DECISION_NEVER_LEAK',
        'EXPIRED_DECISION_NEVER_LEAK',
        'SECRET_DRAFT_ACTION_NEVER_LEAK',
        'DRAFT_ONLY_ACTION_NEVER_LEAK',
        'EXPIRED_ACTION_NEVER_LEAK',
        'SECRET_PRIVATE_NOTE_NEVER_LEAK',
        'SECRET_TRANSCRIPT_NEVER_LEAK',
        'SECRET_JOIN',
        'SECRET_WHO_NEVER_LEAK',
        'SECRET_WHEN_NEVER_LEAK',
        'DONE_TASK_EXCLUDED',
        'CANCELLED_TASK_EXCLUDED',
        'an@example.com',
        'boss@example.com',
        'lead@example.com',
        '0912',
        '912-345-678',
        '3812-3456',
        'meet.google.com',
        'vendor.vn',
        'acme.vn',
        '\u200B',
        '\u200D',
        '\u202E',
        'Quyết định thứ tư',
        'Việc thứ tư',
        agendaTooFarId,
        agendaEndedId,
        agendaDraftOnlyId,
        agendaExpiredId,
        agendaScrubbedEmptyId,
      ]) {
        expect(serialized, `must not leak ${forbidden}`).not.toContain(forbidden);
      }

      // meetings.agenda.next returns id for clean pairing with agendaId.
      const next = await runtime.query<{ enabled: boolean; events: Array<{ id?: string }> }>('meetings.agenda.next', {}, { actor, orgId: orgA });
      expect(next.events.some((e) => e.id === agendaInWindowId)).toBe(true);
    }

    // 2. Sensitive audit rows stamped with extensionToken and ZERO meeting text.
    const prepAudits = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.agenda.prep' AND outcome = 'ok'",
        [orgA],
      )).rows,
    );
    expect(prepAudits.length).toBeGreaterThanOrEqual(2);
    expect(prepAudits.some((r) => r.detail.extensionToken === extAgendaToken)).toBe(true);
    expect(prepAudits.some((r) => r.detail.extensionToken === desktopAgendaToken)).toBe(true);
    const auditRaw = JSON.stringify(prepAudits);
    expect(auditRaw).not.toContain('Họp giao ban');
    expect(auditRaw).not.toContain('Hoàn thiện báo giá');
    expect(auditRaw).not.toContain('miền Nam');

    // 3. Non-reader ownerA (caller RLS on attendees-only meeting), read_events = false (other), and cross-org (memberB) receive zero items.
    const ownerPrep = await runtime.query<{ enabled: boolean; items: unknown[] }>('meetings.agenda.prep', {}, { actor: ext(users.ownerA, ownerAgendaToken, ['agenda'], 'extension'), orgId: orgA });
    expect(ownerPrep).toEqual({ enabled: true, items: [] });

    const otherPrep = await runtime.query<{ enabled: boolean; items: unknown[] }>('meetings.agenda.prep', {}, { actor: ext(users.other, otherAgendaToken, ['agenda'], 'extension'), orgId: orgA });
    expect(otherPrep).toEqual({ enabled: false, items: [] });

    const foreignOwnOrgPrep = await runtime.query<{ enabled: boolean; items: unknown[] }>('meetings.agenda.prep', {}, { actor: ext(users.memberB, foreignAgendaToken, ['agenda'], 'extension'), orgId: orgB });
    expect(foreignOwnOrgPrep).toEqual({ enabled: false, items: [] });

    const crossOrgErr = await refusal(
      runtime.query('meetings.agenda.prep', {}, { actor: ext(users.memberB, foreignAgendaToken, ['agenda'], 'extension'), orgId: orgA }),
    );
    expect(crossOrgErr.status).toBe(401);
    expect(crossOrgErr.code).toBe('EXTENSION_TOKEN_INVALID');

    // 4. Strict zero-input schema refuses arbitrary agendaId probing.
    const probeErr = await refusal(
      runtime.query('meetings.agenda.prep', { agendaId: agendaInWindowId }, { actor: ext(users.member, extAgendaToken, ['agenda'], 'extension'), orgId: orgA }),
    );
    expect(probeErr.code).toBe('VALIDATION');

    // 5. Wrong-scope tokens, viewer, revoked, and expired tokens are refused cleanly.
    for (const actor of [
      ext(users.member, meetingsOnlyToken, ['meetings'], 'extension'),
      ext(users.member, notesOnlyToken, ['notes'], 'extension'),
      ext(users.member, notificationsOnlyToken, ['notifications'], 'desktop'),
      ext(users.member, emptyScopeDesktopToken, [], 'desktop'),
    ]) {
      const err = await refusal(runtime.query('meetings.agenda.prep', {}, { actor, orgId: orgA }));
      expect(err.status).toBe(403);
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details?.rule).toBe('extension_scope');
    }

    const viewerErr = await refusal(runtime.query('meetings.agenda.prep', {}, { actor: browser(users.viewer), orgId: orgA }));
    expect(viewerErr.status).toBe(403);
    expect(viewerErr.code).toBe('FORBIDDEN');

    for (const badToken of [revokedAgendaToken, expiredAgendaToken]) {
      const err = await refusal(runtime.query('meetings.agenda.prep', {}, { actor: ext(users.member, badToken, ['agenda'], 'extension'), orgId: orgA }));
      expect(err.status).toBe(401);
      expect(err.code).toBe('EXTENSION_TOKEN_INVALID');
    }
  });
});
