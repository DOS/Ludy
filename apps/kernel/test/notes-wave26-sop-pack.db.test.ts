// SPDX-License-Identifier: AGPL-3.0-only
// Wave 26 Slice 1 (#9587, Refs #9586): PostgreSQL 17 integration, idempotency, RBAC, and scope-safety tests
// for the 9 curated VI/EN SME SOP starter templates (`notes.template.starters`) and the 1-click Starter SOP Hub
// pack installer (`notes.note.install_sop_pack`).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  addCalendarDaysIso,
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  DEFAULT_TIME_ZONE,
  zonedDate,
  type Note,
  type NoteInstallSopPackResult,
  type NoteStarterTemplatesResult,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 26 Slice 1 (#9587): 9 SME SOP Starter Templates & 1-Click Starter SOP Hub on PG17', () => {
  const dbName = `ludy_test_notes_sop_pack_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function catchDomain(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
    try {
      await fn();
      throw new Error('Expected DomainError');
    } catch (error) {
      if (error instanceof DomainError) return { code: error.code, status: error.status };
      throw error;
    }
  }

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(pools[0] as pg.Pool);
    const user = (name: string, displayName: string) =>
      upsertIdentity(db, {
        issuer: 'notes-sop-pack',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@sop-pack.test`,
        name: displayName,
      });

    const owner = await user('owner', 'Anh Chủ');
    const member = await user('member', 'Minh Vận Hành');
    const viewer = await user('viewer', 'Khách Xem');
    const limited = await user('limited', 'Kế Toán Chi Nhánh');
    const outsider = await user('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(app, asUser(owner), `SME SOP Hub ${tag}`);
    const { orgId: otherOrgId } = await createOrg(app, asUser(outsider), `Other SOP Hub ${tag}`);

    await admin(async (c) => {
      const branch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Hà Nội', 'branch', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]?.id as string;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer'), ($1, $4, 'member')`,
        [orgId, member, viewer, limited],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, limited, branch, owner],
      );
    });

    const exec = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });

    return { orgId, otherOrgId, owner, member, viewer, limited, outsider, exec, query };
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
    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = 'test-app-pw';
    const appPool = createPool({ connectionString: u.toString(), max: 4 });
    pools.push(appPool);
    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs the 9 curated SME SOPs idempotently into Kho SOP công ty with docKind=sop, sopStatus=draft, and reviewDueOn', async () => {
    const o = await seedOrg();

    const starters = await o.query<NoteStarterTemplatesResult>(o.owner, 'notes.template.starters', { language: 'vi' });
    expect(starters.templates).toHaveLength(9);
    expect(starters.templates.map((t) => t.key)).toEqual([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]);
    expect(starters.templates.every((t) => t.docKind === 'sop' && t.defaultReviewCycleDays > 0)).toBe(true);

    const todayBefore = zonedDate(DEFAULT_TIME_ZONE, Date.now());

    // 1. Install a 2-SOP subset first.
    const partial = await o.exec<NoteInstallSopPackResult>(o.owner, 'notes.note.install_sop_pack', {
      keys: ['employee-onboarding', 'expense-advance-approval'],
      language: 'vi',
    });
    expect(partial.createdIds).toHaveLength(2);
    expect(partial.skippedKeys).toEqual([]);

    const todayAfter = zonedDate(DEFAULT_TIME_ZONE, Date.now());

    const notebooksAfterPartial = await o.query<NotebooksResponse>(o.owner, 'notes.notebook.list', {});
    const hub = notebooksAfterPartial.notebooks.find((nb) => nb.id === partial.notebookId);
    expect(hub).toBeDefined();
    expect(hub?.name).toBe('Kho SOP công ty');
    expect(hub?.visibility).toBe('org');
    expect(hub?.noteCount).toBe(2);

    const onboardingNote = await o.query<Note>(o.member, 'notes.note.get', { noteId: partial.createdIds[0] });
    expect(onboardingNote).toMatchObject({
      notebookId: partial.notebookId,
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
      sopStatus: 'draft',
      tainted: false,
      title: 'Quy trình Onboarding nhân viên mới',
    });
    expect([
      addCalendarDaysIso(todayBefore, 180),
      addCalendarDaysIso(todayAfter, 180),
    ]).toContain(onboardingNote.reviewDueOn);

    const expenseNote = await o.query<Note>(o.member, 'notes.note.get', { noteId: partial.createdIds[1] });
    expect(expenseNote.docKind).toBe('sop');
    expect(expenseNote.sopStatus).toBe('draft');
    expect([
      addCalendarDaysIso(todayBefore, 90),
      addCalendarDaysIso(todayAfter, 90),
    ]).toContain(expenseNote.reviewDueOn);

    // 2. Whole-org member installs all 9 SOPs: reuses the SAME hub notebook, creates 7 new, skips 2 existing.
    const full = await o.exec<NoteInstallSopPackResult>(o.member, 'notes.note.install_sop_pack', {
      language: 'vi',
    });
    expect(full.notebookId).toBe(partial.notebookId);
    expect(full.createdIds).toHaveLength(7);
    expect(full.skippedKeys).toEqual(['employee-onboarding', 'expense-advance-approval']);

    // 3. Re-running full install is 100% idempotent (0 created, 9 skipped).
    const repeat = await o.exec<NoteInstallSopPackResult>(o.owner, 'notes.note.install_sop_pack', {
      language: 'vi',
    });
    expect(repeat.notebookId).toBe(partial.notebookId);
    expect(repeat.createdIds).toEqual([]);
    expect(repeat.skippedKeys).toEqual([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]);

    // 4. Trashing one SOP allows re-install to recreate only the trashed one.
    await o.exec(o.owner, 'notes.note.delete', { noteId: partial.createdIds[0] });
    const afterTrash = await o.exec<NoteInstallSopPackResult>(o.owner, 'notes.note.install_sop_pack', {
      language: 'vi',
    });
    expect(afterTrash.notebookId).toBe(partial.notebookId);
    expect(afterTrash.createdIds).toHaveLength(1);
    expect(afterTrash.skippedKeys).toHaveLength(8);
    expect(afterTrash.skippedKeys).not.toContain('employee-onboarding');

    // 5. Cross-locale EN call with default hub name reuses the SAME "Kho SOP công ty" notebook without creating a duplicate hub.
    const enAliasReuse = await o.exec<NoteInstallSopPackResult>(o.member, 'notes.note.install_sop_pack', {
      keys: ['sop-standard'],
      language: 'en',
      notebookName: 'Company SOP Hub',
    });
    expect(enAliasReuse.notebookId).toBe(partial.notebookId);
    const hubsAfterEn = await o.query<NotebooksResponse>(o.owner, 'notes.notebook.list', {});
    expect(hubsAfterEn.notebooks).toHaveLength(1);

    // 6. All installed SOPs in the hub appear in shared docKind='sop' list.
    const sharedSops = await o.query<NoteSummary[]>(o.member, 'notes.note.list', {
      view: 'shared',
      docKind: 'sop',
      notebookId: partial.notebookId,
    });
    expect(sharedSops).toHaveLength(10);
    expect(sharedSops.every((n) => n.docKind === 'sop' && n.sopStatus === 'draft' && n.reviewDueOn !== null)).toBe(true);
  });

  it('denies viewers (403) and keeps branch-restricted members strictly private without elevating permissions or leaking across orgs', async () => {
    const o = await seedOrg();

    // 1. Viewer cannot install SOP pack.
    const viewerErr = await catchDomain(() =>
      o.exec(o.viewer, 'notes.note.install_sop_pack', {
        keys: ['sop-standard'],
        language: 'vi',
      }),
    );
    expect(viewerErr.status).toBe(403);
    expect(viewerErr.code).toBe('FORBIDDEN');

    const ownerNotebooksBefore = await o.query<NotebooksResponse>(o.owner, 'notes.notebook.list', {});
    expect(ownerNotebooksBefore.notebooks).toHaveLength(0);

    // 2. Owner installs org SOP Hub first.
    const orgInstall = await o.exec<NoteInstallSopPackResult>(o.owner, 'notes.note.install_sop_pack', {
      keys: ['sop-standard', 'weekly-team-meeting'],
      language: 'vi',
    });
    expect(orgInstall.createdIds).toHaveLength(2);

    // 3. Branch-restricted member installs pack: falls back cleanly to PRIVATE notebook and PRIVATE SOPs.
    const branchInstall = await o.exec<NoteInstallSopPackResult>(o.limited, 'notes.note.install_sop_pack', {
      keys: ['sop-standard', 'weekly-team-meeting'],
      language: 'vi',
    });
    expect(branchInstall.notebookId).not.toBe(orgInstall.notebookId);
    expect(branchInstall.createdIds).toHaveLength(2);
    expect(branchInstall.skippedKeys).toEqual([]);

    const branchNotebooks = await o.query<NotebooksResponse>(o.limited, 'notes.notebook.list', {});
    const branchHub = branchNotebooks.notebooks.find((nb) => nb.id === branchInstall.notebookId);
    expect(branchHub).toBeDefined();
    expect(branchHub?.visibility).toBe('private');
    expect(branchHub?.mine).toBe(true);

    const branchNote = await o.query<Note>(o.limited, 'notes.note.get', { noteId: branchInstall.createdIds[0] });
    expect(branchNote).toMatchObject({
      notebookId: branchInstall.notebookId,
      visibility: 'private',
      editableByOrg: false,
      docKind: 'sop',
      sopStatus: 'draft',
    });
    expect(branchNote.reviewDueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Owner cannot read the branch-restricted member's private SOP or private notebook.
    const ownerReadBranchErr = await catchDomain(() =>
      o.query(o.owner, 'notes.note.get', { noteId: branchInstall.createdIds[0] }),
    );
    expect(ownerReadBranchErr.status).toBe(404);
    expect(ownerReadBranchErr.code).toBe('NOTE_NOT_FOUND');

    // Re-running as branch-restricted member is idempotent on their private notebook.
    const branchRepeat = await o.exec<NoteInstallSopPackResult>(o.limited, 'notes.note.install_sop_pack', {
      keys: ['sop-standard', 'weekly-team-meeting'],
      language: 'vi',
    });
    expect(branchRepeat.notebookId).toBe(branchInstall.notebookId);
    expect(branchRepeat.createdIds).toEqual([]);
    expect(branchRepeat.skippedKeys).toEqual(['sop-standard', 'weekly-team-meeting']);

    // Audit row for branch-restricted private install redacts notebookId (stores notebook: 'private').
    const auditRows = await admin(async (c) => {
      const res = await c.query<{ detail: Record<string, unknown> | null }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'notes.note.install_sop_pack' AND outcome = 'ok'
         ORDER BY id ASC`,
        [o.orgId],
      );
      return res.rows.map((r) => r.detail);
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const privateAudit = auditRows.find((f) => f?.visibility === 'private');
    expect(privateAudit).toBeDefined();
    expect(privateAudit?.notebook).toBe('private');
    expect(privateAudit?.notebookId).toBeUndefined();

    // 4. Cross-org isolation: outsider in otherOrgId installs independently with zero cross-tenant visibility.
    const otherInstall = await o.exec<NoteInstallSopPackResult>(
      o.outsider,
      'notes.note.install_sop_pack',
      { keys: ['sop-standard'], language: 'en' },
      o.otherOrgId,
    );
    expect(otherInstall.createdIds).toHaveLength(1);
    const otherNotebooks = await o.query<NotebooksResponse>(o.outsider, 'notes.notebook.list', {}, o.otherOrgId);
    expect(otherNotebooks.notebooks[0]?.name).toBe('Company SOP Hub');
  });
});
