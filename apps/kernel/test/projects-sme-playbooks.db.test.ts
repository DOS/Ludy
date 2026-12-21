// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 18A Slice 2 (#8533, parent #8531):
// 1) Vietnamese SME Playbook launch with Notes ON creates project, tasks, milestones, and linked org Wiki SOP notes (idempotent on retry).
// 2) includeStarterSops: false skips SOP creation cleanly while still creating milestones & tasks.
// 3) Turning Notes OFF via kernel.org.set_app degrades gracefully (project + milestones succeed, createdSopNotes: []).
// 4) Private playbook projects create private SOP notes (never leaking to other org members); branch-scoped callers degrade gracefully on org projects.
// 5) notes/starterTemplates returns all 9 read-only Vietnamese/English SME SOP templates without affecting custom notes/templates/list.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  Note,
  NoteRecordPanel,
  NoteStarterTemplatesResult,
  NoteTemplate,
  ProjectBoard,
  ProjectCreateFromTemplateResult,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore, sha256Hex } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-sme-playbooks-8533-0123456';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('SME Playbooks, bundled SOP notes & Notes SOP starter templates on PostgreSQL (#8533)', () => {
  const dbName = `ludy_test_playbooks8533_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function newPerson(tag: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@playbooks8533.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { subject, email, userId };
  }

  async function tokenFor(person: { subject: string; email: string }) {
    return new SignJWT({ role: 'authenticated', email: person.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(person.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    path: string,
    person: { subject: string; email: string },
    input: unknown,
    orgSlug?: string,
  ) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(person)}`,
        'content-type': 'application/json',
        ...(orgSlug ? { 'x-ludy-org': orgSlug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> | null };
  }

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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
    db = createDb(pool);

    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries, ...notesQueries],
    });
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('launches SME playbook with Notes ON: creates milestones, tasks, and linked org Wiki SOP notes idempotently', async () => {
    const owner = await newPerson('pb-owner');
    const teammate = await newPerson('pb-member');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Minh Phát');

    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: teammate.email, role: 'member' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(teammate.userId) },
    );

    const idemKey = randomUUID();
    const res = await rpc(
      'projects/createFromTemplate',
      owner,
      {
        builtinKey: 'employee-onboarding',
        name: 'Hội nhập nhân sự T12 - Nguyễn An',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        idempotencyKey: idemKey,
      },
      org.slug,
    );
    expect(res.status).toBe(200);
    const created = res.body as unknown as ProjectCreateFromTemplateResult;
    expect(created.taskIds).toHaveLength(5);
    expect(created.createdMilestonesCount).toBe(3);
    expect(created.createdSopNoteIds).toHaveLength(2);
    expect(created.createdSopNotes).toHaveLength(2);

    const board = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: created.projectId });
    expect(board.milestones).toHaveLength(3);
    expect(board.milestones?.map((m) => m.targetOn)).toEqual(['2026-12-02', '2026-12-15', '2026-12-31']);

    // Verify each SOP note is a shared org Wiki Active SOP linked to the newly created project.
    for (const sop of created.createdSopNotes!) {
      const note = await query<Note>(teammate.userId, org.orgId, 'notes.note.get', { noteId: sop.id });
      expect(note.visibility).toBe('org');
      expect(note.editableByOrg).toBe(true);
      expect(note.docKind).toBe('sop');
      expect(note.sopStatus).toBe('active');
      expect(note.reviewDueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(note.tags).toContain('sop');
      expect(note.tags).toContain('employee-onboarding');
      expect(note.links.some((l) => l.targetType === 'projects.project' && l.targetId === created.projectId)).toBe(true);
    }

    const panel = await query<NoteRecordPanel>(owner.userId, org.orgId, 'notes.record.panel', {
      targetType: 'projects.project',
      targetId: created.projectId,
    });
    expect(panel.latest).toHaveLength(2);

    // Retry with identical idempotencyKey creates zero duplicates.
    const retryRes = await rpc(
      'projects/createFromTemplate',
      owner,
      {
        builtinKey: 'employee-onboarding',
        name: 'Hội nhập nhân sự T12 - Nguyễn An',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        idempotencyKey: idemKey,
      },
      org.slug,
    );
    expect(retryRes.status).toBe(200);
    const retried = retryRes.body as unknown as ProjectCreateFromTemplateResult;
    expect(retried.projectId).toBe(created.projectId);
    expect(retried.createdSopNoteIds).toEqual(created.createdSopNoteIds);

    const panelAfterRetry = await query<NoteRecordPanel>(owner.userId, org.orgId, 'notes.record.panel', {
      targetType: 'projects.project',
      targetId: created.projectId,
    });
    expect(panelAfterRetry.latest).toHaveLength(2);

    // Opting out with includeStarterSops: false skips SOP creation cleanly.
    const noSopRes = await rpc(
      'projects/createFromTemplate',
      owner,
      {
        builtinKey: 'branch-opening',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        includeStarterSops: false,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(noSopRes.status).toBe(200);
    const noSop = noSopRes.body as unknown as ProjectCreateFromTemplateResult;
    expect(noSop.createdMilestonesCount).toBe(3);
    expect(noSop.createdSopNoteIds).toEqual([]);
    expect(noSop.createdSopNotes).toEqual([]);
  });

  it('degrades gracefully with createdSopNotes: [] when Notes app is turned OFF for the org', async () => {
    const owner = await newPerson('notes-off-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Tắt Ghi Chú');

    await rt.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: false },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const res = await rpc(
      'projects/createFromTemplate',
      owner,
      {
        builtinKey: 'client-contract-delivery',
        name: 'Hợp đồng khách hàng ABC',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        includeStarterSops: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(res.status).toBe(200);
    const created = res.body as unknown as ProjectCreateFromTemplateResult;
    expect(created.taskIds).toHaveLength(5);
    expect(created.createdMilestonesCount).toBe(3);
    expect(created.createdSopNoteIds).toEqual([]);
    expect(created.createdSopNotes).toEqual([]);

    const board = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: created.projectId });
    expect(board.project.name).toBe('Hợp đồng khách hàng ABC');
    expect(board.milestones).toHaveLength(3);
  });

  it('keeps private playbook SOP notes private and degrades gracefully for branch-scoped callers on org playbooks', async () => {
    const owner = await newPerson('scope-owner');
    const branchMember = await newPerson('scope-branch');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Đa Chi Nhánh');

    const le = await rt.execute<{ id: string }>(
      'kernel.legal_entity.create',
      { name: 'Chi nhánh Hà Nội', kind: 'branch', taxCode: null, parentId: null },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: branchMember.email, role: 'member', legalEntityIds: [le.id] },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(branchMember.userId) },
    );

    // 1) Private project creates private SOP note invisible to other org members.
    const privRes = await rpc(
      'projects/createFromTemplate',
      owner,
      {
        builtinKey: 'branch-opening',
        visibility: 'private',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(privRes.status).toBe(200);
    const privCreated = privRes.body as unknown as ProjectCreateFromTemplateResult;
    expect(privCreated.createdSopNoteIds).toHaveLength(1);
    const ownerNote = await query<Note>(owner.userId, org.orgId, 'notes.note.get', {
      noteId: privCreated.createdSopNoteIds![0]!,
    });
    expect(ownerNote.visibility).toBe('private');
    expect(ownerNote.editableByOrg).toBe(false);
    await expect(
      query<Note>(branchMember.userId, org.orgId, 'notes.note.get', {
        noteId: privCreated.createdSopNoteIds![0]!,
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND' });

    // 2) Branch-scoped member launching an org playbook degrades gracefully without creating org-wide SOP notes.
    const branchOrgRes = await rpc(
      'projects/createFromTemplate',
      branchMember,
      {
        builtinKey: 'branch-opening',
        startDate: '2026-12-01',
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(branchOrgRes.status).toBe(200);
    const branchCreated = branchOrgRes.body as unknown as ProjectCreateFromTemplateResult;
    expect(branchCreated.taskIds).toHaveLength(5);
    expect(branchCreated.createdMilestonesCount).toBe(3);
    expect(branchCreated.createdSopNoteIds).toEqual([]);
    expect(branchCreated.createdSopNotes).toEqual([]);
  });

  it('exposes 9 read-only Vietnamese & English SME SOP templates via notes/starterTemplates without changing custom notes/templates/list', async () => {
    const owner = await newPerson('sop-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty SOP');

    const viRes = await rpc('notes/starterTemplates', owner, { language: 'vi' }, org.slug);
    expect(viRes.status).toBe(200);
    const viData = viRes.body as unknown as NoteStarterTemplatesResult;
    expect(viData.templates.map((t) => t.key)).toEqual([
      'sop-standard',
      'handover-checklist',
      'decision-record',
      'team-policy',
      'employee-onboarding',
      'weekly-team-meeting',
      'contract-signing-handover',
      'incident-complaint-handling',
      'expense-advance-approval',
    ]);
    expect(viData.templates.every((t) => t.readOnly === true && t.docKind === 'sop' && t.defaultReviewCycleDays > 0)).toBe(true);

    const enRes = await rpc('notes/starterTemplates', owner, { language: 'en' }, org.slug);
    expect(enRes.status).toBe(200);
    const enData = enRes.body as unknown as NoteStarterTemplatesResult;
    expect(enData.templates).toHaveLength(9);
    expect(enData.templates[0]?.name).toBe('Standard Operating Procedure (SOP)');

    // Custom templates list stays an empty array (zero breaking change).
    const customRes = await rpc('notes/templates/list', owner, {}, org.slug);
    expect(customRes.status).toBe(200);
    expect(customRes.body as unknown as NoteTemplate[]).toEqual([]);
  });
});
