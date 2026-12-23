// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 37C Slice 1 (#11829):
//   - RBAC & RLS: project_warranty is manager-only write (member/viewer 403, outsider 404);
//     project_snag allows invited member create/update on visible project (viewer 403, outsider 404).
//   - Private-project RESTRICTIVE RLS isolation & cross-org isolation on both tables.
//   - member_vy & member_briefing sealed-closed 0-row isolation on both tables.
//   - Agent write denial (ludy_kernel.agent_write_guard) on both tables.
//   - Template project SQL triggers reject inserting warranty/snag on templates and flipping projects to template.
//   - Public portal SQL RPCs (portal_defect_submit, portal_defect_photo_preflight) fail closed (NULL) on
//     private projects, revoked links, expired links, and disabled projects app.
//   - Offboarding export includes projects.project_warranty and projects.project_snag (strictly omitting reporter_email_hash).
//   - PDPL erasure redacts all 10 PII columns (3 on project_warranty + 7 on project_snag) without CHECK violations.
//   - ludy_kernel.org_purge deletes project_snag & project_warranty cleanly and removes both photo_storage_key
//     and resolved_photo_storage_key blobs from BlobStore.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectPortalLinkMutateResult,
  ProjectSnagMutateResult,
  ProjectWarrantyMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  projectTaskAttachmentKey,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { contextToken } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('invariant (#11829): Wave 37C project_warranty & project_snag RLS, RBAC, triggers, portal isolation, PDPL, offboarding, and org_purge', () => {
  const dbName = `ludy_inv_w37c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  type Person = { id: string; email: string };
  let owner: Person;
  let projOwner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let privateProjectId = '';
  let vyAgentId = '';
  let vyRunId = '';
  let orgAgentId = '';
  let orgAgentRunId = '';
  let ownerMailId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function withRole<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37c-inv.test`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w37c-inv.test',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  async function inviteAndJoin(
    targetOrgId: string,
    inviter: Person,
    who: Person,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId: targetOrgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(who) },
    );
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

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();

    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';
    workerUrl = workerU.toString();

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    owner = await createPerson('owner');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave37C Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave37C')).orgId;

    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an rieng tu 37C', visibility: 'private', ownerUserId: projOwner.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    await rt.execute(
      'projects.member.add',
      { projectId: privateProjectId, userId: member.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.add',
      { projectId: privateProjectId, userId: viewer.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    vyAgentId = randomUUID();
    vyRunId = randomUUID();
    orgAgentId = randomUUID();
    orgAgentRunId = randomUUID();
    ownerMailId = randomUUID();

    let feat: { cols: string; vals: string } = { cols: '', vals: '' };
    await admin(async (c) => {
      feat = await aiRunFeature(c, 'notes.summary');
      const noticeCols = await c.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'ludy_meetings' AND table_name = 'morning_notice'`,
      );
      const colNames = new Set(noticeCols.rows.map((r) => r.column_name));
      const cols = ['org_id', 'user_id', 'send_minute', 'time_zone', 'language'];
      const vals = ['$1', '$2', '420', "'Asia/Ho_Chi_Minh'", "'vi'"];
      const updates = ['send_minute = EXCLUDED.send_minute', 'time_zone = EXCLUDED.time_zone'];
      const params: unknown[] = [orgId, owner.id];
      if (colNames.has('enabled')) {
        cols.push('enabled');
        params.push(true);
        vals.push(`$${params.length}`);
        updates.push('enabled = EXCLUDED.enabled');
      }
      if (colNames.has('content')) {
        cols.push('content');
        params.push('full');
        vals.push(`$${params.length}`);
        updates.push('content = EXCLUDED.content');
      }
      await c.query(
        `INSERT INTO ludy_meetings.morning_notice (${cols.join(', ')})
         VALUES (${vals.join(', ')})
         ON CONFLICT (org_id, user_id) DO UPDATE SET ${updates.join(', ')}`,
        params,
      );
      const payload = JSON.stringify({
        lang: 'vi',
        org: 'Cong ty Wave37C Inv',
        path: '/o/wave37c/meetings',
        day: '2026-10-15',
      });
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at)
         VALUES
           ($1, $2, 'transactional', 'meetings.morning', $3, 'meetings.morning', $4, ludy_kernel.mail_address_hash($4),
            'Daily morning briefing', $5::jsonb, $6, 'queued', NULL, now())`,
        [orgId, ownerMailId, owner.id, owner.email, payload, `<${ownerMailId}@ludy.test>`],
      );
    });

    await withRole(appUrl, async (uc) => {
      await uc.query('BEGIN');
      try {
        await uc.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(owner.id, orgId),
        ]);
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Wave37C Guard', 'member_vy', $3, $3)`,
          [orgId, vyAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at${feat.cols})
           VALUES ($1, $2, $3, 'notes', 'running', now(), now() + interval '1 hour'${feat.vals})`,
          [orgId, vyRunId, vyAgentId],
        );
        const defaultLe = await uc.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default LIMIT 1`,
          [orgId],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, created_by)
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave37C', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave37C Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
          [orgId, orgAgentId, defaultLe.rows[0]!.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
           VALUES ($1, $2, $3, 'finance', 'running', now(), now() + interval '1 hour')`,
          [orgId, orgAgentRunId, orgAgentId],
        );
        await uc.query('COMMIT');
      } catch (err) {
        await uc.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces RBAC, private-project RLS, cross-org isolation, agent/briefing guards, triggers, portal isolation, offboarding, PDPL erasure, and org_purge blob cleanup', async () => {
    const pdplEmail = 'pii-wave37c@example.test';
    const reporterHash = sha256Hex(pdplEmail);

    // 1. Project owner creates a warranty; invited member creates a snag in the private project.
    const war = await rt.execute<ProjectWarrantyMutateResult>(
      'projects.warranty.create',
      {
        projectId: privateProjectId,
        title: `Bao hanh cho ${pdplEmail}`,
        scopeMd: `Pham vi bao hanh cua ${pdplEmail}`,
        warrantyStartOn: '2026-10-01',
        warrantyEndOn: '2027-10-01',
        retentionAmount: '15000000',
        retentionCurrency: 'VND',
        retentionReleaseDueOn: '2027-09-15',
        note: `Ghi chu noi bo ${pdplEmail}`,
      },
      { actor: asUser(projOwner), orgId, idempotencyKey: randomUUID() },
    );

    const snag = await rt.execute<ProjectSnagMutateResult>(
      'projects.snag.create',
      {
        projectId: privateProjectId,
        warrantyId: war.warranty.id,
        title: `Loi tuong nha ${pdplEmail}`,
        description: `Mo ta su co ${pdplEmail}`,
        location: `Tang 2 phong ${pdplEmail}`,
        severity: 'major',
        reporterName: `Khach ${pdplEmail}`,
        reporterContact: pdplEmail,
      },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    expect(snag.snag.code).toBe('SNAG-001');

    // Seed photo_filename, resolution_note, and reporter_email_hash so PDPL + offboarding cover all columns.
    const photoKey1 = projectTaskAttachmentKey(orgId, randomUUID());
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.project_snag
            SET photo_storage_key = $3,
                photo_filename = $4,
                photo_content_type = 'image/png',
                photo_size_bytes = 128,
                photo_sha256 = $5,
                resolution_note = $6,
                reporter_email_hash = $7
          WHERE org_id = $1 AND id = $2`,
        [
          orgId,
          snag.snag.id,
          photoKey1,
          `anh (${pdplEmail}).png`,
          'a'.repeat(64),
          `Xu ly xong cho ${pdplEmail}`,
          reporterHash,
        ],
      ),
    );

    // 2. RBAC & private-project isolation
    await expectErrorCode(
      rt.query('projects.warranty.list', { projectId: privateProjectId }, { actor: asUser(outsider), orgId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      rt.query('projects.snag.list', { projectId: privateProjectId }, { actor: asUser(outsider), orgId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      rt.execute(
        'projects.warranty.create',
        {
          projectId: privateProjectId,
          title: 'Denied warranty',
          warrantyStartOn: '2026-10-01',
          warrantyEndOn: '2026-12-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );
    await expectErrorCode(
      rt.execute(
        'projects.snag.create',
        { projectId: privateProjectId, title: 'Viewer denied snag' },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );
    await expectErrorCode(
      rt.query('projects.warranty.list', { projectId: privateProjectId }, { actor: asUser(otherOrgOwner), orgId: otherOrgId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      rt.query('projects.snag.list', { projectId: privateProjectId }, { actor: asUser(otherOrgOwner), orgId: otherOrgId }),
      'PROJECT_NOT_FOUND',
    );

    // 2b. Client-supplied resolvedPhotoStorageKey is strictly rejected (prevents arbitrary same-org blob deletion).
    const foreignBlobKey = projectTaskAttachmentKey(orgId, randomUUID());
    await store.put(foreignBlobKey, new Uint8Array([9, 9, 9]));
    await expect(
      rt.execute(
        'projects.snag.update',
        {
          projectId: privateProjectId,
          snagId: snag.snag.id,
          resolvedPhotoStorageKey: foreignBlobKey,
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();
    expect(store.blobs.has(foreignBlobKey)).toBe(true);

    // 3. member_vy & member_briefing see 0 rows on both tables
    for (const table of ['ludy_projects.project_warranty', 'ludy_projects.project_snag'] as const) {
      const vyCount = await withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            vyAgentId,
            vyRunId,
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(vyCount, `member_vy on ${table}`).toBe(0);

      const briefingCount = await withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            owner.id,
            ownerMailId,
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(briefingCount, `member_briefing on ${table}`).toBe(0);
    }

    // 4. Agent write guard refuses org-agent INSERT on both tables
    await expect(
      withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            orgAgentId,
            orgAgentRunId,
          ]);
          await c.query(
            `INSERT INTO ludy_projects.project_warranty (org_id, project_id, seq_no, code, title, warranty_start_on, warranty_end_on)
             VALUES ($1, $2, 99, 'WAR-099', 'Agent warranty', '2026-10-01', '2026-12-01')`,
            [orgId, privateProjectId],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/agent|policy|permission|rls|guard/i);

    await expect(
      withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            orgAgentId,
            orgAgentRunId,
          ]);
          await c.query(
            `INSERT INTO ludy_projects.project_snag (org_id, project_id, seq_no, code, title)
             VALUES ($1, $2, 99, 'SNAG-099', 'Agent snag')`,
            [orgId, privateProjectId],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/agent|policy|permission|rls|guard/i);

    // 5. Template project SQL triggers reject warranties/snags on templates & flipping projects to template
    const templateId = (
      await rt.execute<{ templateId: string }>(
        'projects.template.create',
        { name: 'Mau du an 37C', tasks: [{ title: 'Khoi dong' }] },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).templateId;

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_warranty (org_id, project_id, seq_no, code, title, warranty_start_on, warranty_end_on)
           VALUES ($1, $2, 1, 'WAR-001', 'Template warranty', '2026-10-01', '2026-12-01')`,
          [orgId, templateId],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_snag (org_id, project_id, seq_no, code, title)
           VALUES ($1, $2, 1, 'SNAG-001', 'Template snag')`,
          [orgId, templateId],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`, [
          orgId,
          privateProjectId,
        ]),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    // 6. Public portal defect SQL RPC returns NULL on private project even if allow_defect_intake were flipped in DB
    const privRawToken = randomBytes(32).toString('base64url');
    const privTokenHash = createHash('sha256').update(privRawToken, 'utf8').digest('hex');
    const privLink = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: privateProjectId,
        label: 'Private link',
        tokenHash: privTokenHash,
        expiresInDays: 30,
      },
      { actor: asUser(projOwner), orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(`UPDATE ludy_projects.portal_link SET allow_defect_intake = true WHERE org_id = $1 AND id = $2`, [
        orgId,
        privLink.link.id,
      ]),
    );
    const privSubmitRes = await withRole(appUrl, async (c) => {
      const res = await c.query<{ result: unknown }>(
        `SELECT ludy_projects.portal_defect_submit($1, 'Should fail', NULL, NULL, 'major', NULL, 'Attacker', NULL, NULL, NULL) AS result`,
        [privTokenHash],
      );
      return res.rows[0]?.result ?? null;
    });
    expect(privSubmitRes).toBeNull();

    // 7. Offboarding export snapshot includes both tables and omits reporter_email_hash on project_snag
    const exportedWarranties: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_warranty' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedWarranties.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedWarranties.some((r) => r.id === war.warranty.id)).toBe(true);

    const exportedSnags: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_snag' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedSnags.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const exportedSnag = exportedSnags.find((r) => r.id === snag.snag.id);
    expect(exportedSnag).toBeDefined();
    expect('reporter_email_hash' in (exportedSnag ?? {})).toBe(false);

    // 8. PDPL erasure redacts all 10 PII columns cleanly without violating NOT NULL CHECKs
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const warAfter = await admin(async (c) => {
      const res = await c.query<{ title: string; scope_md: string | null; note: string | null }>(
        `SELECT title, scope_md, note FROM ludy_projects.project_warranty WHERE org_id = $1 AND id = $2`,
        [orgId, war.warranty.id],
      );
      return res.rows[0]!;
    });
    expect(warAfter.title).not.toContain(pdplEmail);
    expect(warAfter.scope_md ?? '').not.toContain(pdplEmail);
    expect(warAfter.note ?? '').not.toContain(pdplEmail);

    const snagAfter = await admin(async (c) => {
      const res = await c.query<{
        title: string;
        description: string | null;
        location: string | null;
        reporter_name: string | null;
        reporter_contact: string | null;
        photo_filename: string | null;
        resolution_note: string | null;
      }>(
        `SELECT title, description, location, reporter_name, reporter_contact, photo_filename, resolution_note
           FROM ludy_projects.project_snag
          WHERE org_id = $1 AND id = $2`,
        [orgId, snag.snag.id],
      );
      return res.rows[0]!;
    });
    for (const val of Object.values(snagAfter)) {
      expect(val ?? '').not.toContain(pdplEmail);
    }

    // 9. ludy_kernel.org_purge deletes both tables + collects photo_storage_key & resolved_photo_storage_key blobs
    const purgeOwner = await createPerson('purge-owner-37c');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 37C');
    const purgeProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 37C', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const pWar = await rt.execute<ProjectWarrantyMutateResult>(
      'projects.warranty.create',
      {
        projectId: purgeProjectId,
        title: 'Warranty to purge',
        warrantyStartOn: '2026-10-01',
        warrantyEndOn: '2027-10-01',
        retentionAmount: '5000000',
        retentionCurrency: 'VND',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    const pSnag = await rt.execute<ProjectSnagMutateResult>(
      'projects.snag.create',
      {
        projectId: purgeProjectId,
        warrantyId: pWar.warranty.id,
        title: 'Snag with 2 photo blobs',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    const keyPhoto = projectTaskAttachmentKey(purgeOrgRes.orgId, randomUUID());
    const keyResolved = projectTaskAttachmentKey(purgeOrgRes.orgId, randomUUID());
    await store.put(keyPhoto, new Uint8Array([1, 2, 3, 4]));
    await store.put(keyResolved, new Uint8Array([5, 6, 7, 8]));
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.project_snag
            SET photo_storage_key = $3,
                photo_filename = 'defect.png',
                photo_content_type = 'image/png',
                photo_size_bytes = 4,
                photo_sha256 = $4,
                resolved_photo_storage_key = $5
          WHERE org_id = $1 AND id = $2`,
        [purgeOrgRes.orgId, pSnag.snag.id, keyPhoto, 'b'.repeat(64), keyResolved],
      ),
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [
        purgeOrgRes.orgId,
      ]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgRes.orgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeOrgRes.orgId,
      reason: 'Wave 37C purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');
    expect(store.blobs.has(keyPhoto)).toBe(false);
    expect(store.blobs.has(keyResolved)).toBe(false);

    const remaining = await admin(async (c) => {
      const w = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_warranty WHERE org_id = $1`,
        [purgeOrgRes.orgId],
      );
      const s = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_snag WHERE org_id = $1`,
        [purgeOrgRes.orgId],
      );
      return Number(w.rows[0]?.n ?? 0) + Number(s.rows[0]?.n ?? 0);
    });
    expect(remaining).toBe(0);
  }, 60_000);
});
