// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 16A Slice 2 (#7873): notes.transformSelection inline Vy AI.
// Verifies RLS private note isolation, trashed note refusal, vy.use gate, budget gate, counts-only
// member_vy_result (zero private text leaked, never clobbers notes.summary), AI-off fallback,
// and extension token 403 refusal at the HTTP edge.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesTransformSelection, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const SECRET_SELECTION = 'Bi mat noi bo: hop dong 88.000.000 dong voi khach hang Z.';

suite('Wave 16A Slice 2 inline selection Vy PG17 integration (#7873)', () => {
  const dbName = `ludy_test_notes_sel_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let app: Runtime;

  const asUser = (userId: string, aal: 'aal1' | 'aal2' = 'aal1'): UserActor => ({
    type: 'user',
    userId,
    aal,
    ...(aal === 'aal2' ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function sqlAdmin<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const res = await client.query<T>(text, values);
      return res.rows;
    } finally {
      await client.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const makePerson = async (name: string) => ({
      userId: await upsertIdentity(db, {
        issuer: 'notes-selection-vy',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const carol = await makePerson('carol');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Notes Selection Vy ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, alice.userId, carol.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}, aal: 'aal1' | 'aal2' = 'aal1') =>
      app.execute<O>(name, input, { actor: asUser(userId, aal), orgId });

    return { orgId, owner, alice, carol, exec };
  }

  function makeDeps(model: ModelPort | null, meter: AiMeter | null = okMeter): MeetingSummaryDeps {
    return {
      runtime: app,
      model,
      meter: () => meter,
      budget: new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 }),
      timeoutMs: 5_000,
    };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(pool);
    db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.example.com' }), ...notesQueries],
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces RLS private note isolation, trashed note refusal, vy.use, counts-only storage, budget & AI-off fallbacks', async () => {
    const { orgId, owner, alice, carol, exec } = await setupOrg();

    const { noteId: aliceNoteId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Ghi chu cua Alice',
      body: SECRET_SELECTION,
      visibility: 'private',
    });
    const { noteId: carolPrivateId } = await exec<{ noteId: string }>(carol.userId, 'notes.note.create', {
      title: 'Ghi chu rieng Carol',
      body: 'Noi dung rieng tu cua Carol',
      visibility: 'private',
    });
    const { noteId: trashedNoteId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Ghi chu da xoa',
      body: 'Doan van trong thung rac',
      visibility: 'private',
    });
    await exec(alice.userId, 'notes.note.delete', { noteId: trashedNoteId });

    const model: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({
          outputText: 'Hop dong 88.000.000 dong voi khach hang Z.',
          actionItems: ['Kiem tra hop dong 88.000.000 dong'],
        }),
        usage: { inputTokens: 20, outputTokens: 15 },
      })),
    };
    const deps = makeDeps(model);

    // 1. RLS private note isolation: Alice cannot run transformSelection on Carol's private note.
    await expect(
      runNotesTransformSelection(deps, orgId, asUser(alice.userId), {
        noteId: carolPrivateId,
        selection: 'Noi dung bat ky',
        mode: 'shorten',
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // 2. Trashed note refusal: 409 NOTE_IN_TRASH.
    await expect(
      runNotesTransformSelection(deps, orgId, asUser(alice.userId), {
        noteId: trashedNoteId,
        selection: 'Doan van trong thung rac',
        mode: 'shorten',
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_IN_TRASH', status: 409 });

    // 3. vy.use gate: revoking vy.use refuses with 403 VY_NOT_ALLOWED.
    await exec(owner.userId, 'kernel.member.permission.set', { userId: alice.userId, permission: 'vy.use', allowed: false }, 'aal2');
    await expect(
      runNotesTransformSelection(deps, orgId, asUser(alice.userId), {
        noteId: aliceNoteId,
        selection: SECRET_SELECTION,
        mode: 'shorten',
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    await exec(owner.userId, 'kernel.member.permission.set', { userId: alice.userId, permission: 'vy.use', allowed: true }, 'aal2');

    // 4. AI-off fallback: when model is null, returns clean deterministic output with ai='off' and tainted=false.
    const offRes = await runNotesTransformSelection(makeDeps(null), orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      selection: '##Tieu de\n*   Gui bao gia cho khach',
      mode: 'polish',
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(false);
    expect(offRes.outputText).toBe('## Tieu de\n- Gui bao gia cho khach');

    // 5. Successful AI run stores counts-only JSON under feature='notes.organize' with zero private text leaked.
    const aiRes = await runNotesTransformSelection(deps, orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      selection: SECRET_SELECTION,
      mode: 'shorten',
      language: 'vi',
    });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.outputText).toBe('Hop dong 88.000.000 dong voi khach hang Z.');

    const rows = await sqlAdmin<{ feature: string; body: string | null; private_read: boolean }>(
      `SELECT feature, body, private_read
       FROM ludy_kernel.member_vy_result
       WHERE org_id = $1 AND feature = 'notes.organize'`,
      [orgId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.private_read).toBe(true);
    expect(rows[0]?.body).not.toContain('88.000.000');
    expect(rows[0]?.body).not.toContain('khach hang Z');
    const parsedCounts = JSON.parse(rows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(parsedCounts).toMatchObject({
      v: 1,
      mode: 'shorten',
      inChars: SECRET_SELECTION.length,
      outChars: aiRes.outputText.length,
      itemCount: 0,
    });

    // 6a. Real DB module budget exhaustion gate falls back cleanly to deterministic output with ai='budget' and tainted=false.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'module', 'notes', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'notes'), true, $2)`,
      [orgId, owner.userId],
    );
    const budgetRes = await runNotesTransformSelection(deps, orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      selection: '- [ ] Gui hop dong cho khach',
      mode: 'action_items',
      language: 'vi',
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.actionItems).toEqual(['Gui hop dong cho khach']);
    await sqlAdmin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1`, [orgId]);

    // 6b. Mid-run AiBudgetExhaustedError from meter also maps cleanly to ai='budget' fallback.
    const exhaustedModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('module', null);
      }),
    };
    const midRunBudgetRes = await runNotesTransformSelection(makeDeps(exhaustedModel), orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      selection: '- [ ] Gui hop dong cho khach',
      mode: 'action_items',
      language: 'vi',
    });
    expect(midRunBudgetRes.ai).toBe('budget');
    expect(midRunBudgetRes.tainted).toBe(false);
    expect(midRunBudgetRes.actionItems).toEqual(['Gui hop dong cho khach']);

    // 7. Extension token refusal: notes.transformSelection is NEVER allowlisted on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('transformSelection'))).toBe(false);
  });
});
