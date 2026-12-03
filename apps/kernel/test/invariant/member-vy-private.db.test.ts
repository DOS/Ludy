// SPDX-License-Identifier: AGPL-3.0-only
// Vy working for one member, stage A step (a) (ADR-0049 decision 7, issue #2754): what a member's results and memory,
// the member's own Vy agent, its runs and the permission vy.use must hold from the day they exist. Every table, column
// and function that stage A adds is looked up first and its cases run only when it exists, so this file passes on a
// database that has none of them (no it.skip: the invariant job fails on a skipped test) and pins the behavior the
// feature PR must meet. The negative cases hold unconditionally: no member-mode context can be entered before stage B,
// and an org-chart agent context never reads or writes what belongs to a member. Part of the invariant suite; it
// imports package code under test, never helpers from outside test/invariant/. Set CROVE_TEST_ADMIN_URL to a
// superuser URL; each run makes its own database.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@ludy/db";
import { migrate } from "@ludy/db/migrate";
import {
  acquireNoteVyLock,
  createOrg,
  kernelCommands,
  upsertIdentity,
  kernelQueries,
} from "@ludy/kernel";
import { Runtime, defineCommand } from "@ludy/kernel-runtime";
import { financeCommands, financeQueries } from "@ludy/mod-finance";
import { notesCommands, notesQueries } from "@ludy/mod-notes";
import { z } from "zod";
import { TEST_MANIFESTS } from "./fixtures/manifests.ts";
import { contextToken } from "./fixtures/context-token.ts";
import { aiRunFeature, type AiRunFeature } from "./fixtures/ai-run-feature.ts";
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

// The extra column of an ai_run seed once the table has `feature` (#3029); empty before.
let FEAT: AiRunFeature = { cols: "", vals: "" };

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(
  new URL("../../../../supabase/migrations", import.meta.url),
);
const SYSTEM = { type: "system" as const, component: "kernel.agent" };
const suite = ADMIN ? describe : describe.skip;
// The text a member's private note and Vy's answer to it must never reach anyone else with.
const SECRET = "Tóm tắt riêng: khách đề nghị giảm giá 12%";
// The only member-Vy definers a tenant login may call, by exact signature: counts for an owner or admin, the cancellation of a member's live runs by an owner, an admin or the system,
// and ludy_meetings.member_vy_media_files (#2874): returns only the sealed run's own meeting's segment file ids; empty otherwise.
// All return numbers, ids or one boolean, never text, and refuse every other caller (cases below). A name listed here that does not exist yet is harmless: the check walks the functions that exist.
// ludy_meetings.erase_drop_private_results (#5950): the owner's erasure drops the private Vy results of the meetings it rewrote, so the erasure (a tenant context) calls it; it deletes rows and returns a count, never
// text, and refuses every caller but an owner of the org (the case below).
// ludy_meetings.redact_drop_private_results (#6038): the recorder's redaction drops every member's private Vy results of the meeting it rewrote (the member-scoped drop reaches the caller's own alone), so the redaction (a tenant
// context) calls it; it deletes rows, cancels running runs and returns a count, never text, and refuses every caller but the recorder of that meeting (the case below).
const TENANT_CALLABLE = [
  "ludy_kernel.member_vy_private_counts()",
  "ludy_kernel.member_vy_runs_cancel(uuid[],uuid,text,text)",
  "ludy_meetings.member_vy_media_files()",
  "ludy_meetings.erase_drop_private_results(uuid[],uuid[])",
  "ludy_meetings.redact_drop_private_results(uuid)",
];
// The department roles that grant vy.use (ADR-0049 decision 10, #2612) and the one that does not.
const VY_ROLES = [
  "finance.chief_accountant",
  "finance.accountant",
  "external_accountant",
  "social.marketer",
  "crm.sales",
  "desk.agent",
  "hr.manager",
];

suite("Vy working for one member, stage A invariants (ADR-0049, #2754)", () => {
  const dbName = `ludy_test_member_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = "";
  let dbIds: DbIdentifiers | undefined;
  let appUrl = "";
  let workerUrl = "";
  const pools: pg.Pool[] = [];
  let orgId = "";
  let apiRuntime: Runtime | undefined;
  let branch = "";
  const users = {
    owner: "",
    admin: "",
    author: "",
    vyUser: "",
    member: "",
    viewer: "",
    limited: "",
  };
  let agent = { agentId: "", runId: "" };
  // What the database has of stage A, looked up once in beforeAll.
  const has = {
    results: false,
    memory: false,
    override: false,
    kind: false,
    permission: false,
    memberEntry: false,
    resultBind: false,
    catalog: false,
  };
  const asUser = (userId: string) => ({
    type: "user" as const,
    userId,
    aal: "aal1" as const,
  });
  const asMfa = (userId: string) => ({
    type: "user" as const,
    userId,
    aal: "aal2" as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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

  interface Actor {
    name: string;
    url: () => string;
    enter: (c: pg.Client) => Promise<unknown>;
  }
  // Runs fn as a login role in a context, rolled back unless commit is set.
  async function inContext<T>(
    url: string,
    enter: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query("BEGIN");
      await enter(c);
      const out = await fn(c);
      if (commit) await c.query("COMMIT");
      return out;
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.end();
    }
  }
  const member = (name: string, userId: () => string): Actor => ({
    name,
    url: () => appUrl,
    enter: (c) =>
      c.query("SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)", [
        orgId,
        contextToken(userId(), orgId),
      ]),
  });
  const system: Actor = {
    name: "the system context",
    url: () => workerUrl,
    enter: (c) =>
      c.query("SELECT ludy_kernel.enter_system_context($1::uuid)", [orgId]),
  };
  const agentActor: Actor = {
    name: "an org-chart agent context",
    url: () => workerUrl,
    enter: (c) =>
      c.query(
        "SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)",
        [orgId, agent.agentId, agent.runId],
      ),
  };
  const author = member("the member", () => users.author);
  // The member whose own Vy agent the agent cases create, so they never meet the agent seeded for `author` with their result.
  const vyUser = member("the Vy member", () => users.vyUser);
  // Everyone but the member whose Vy it is.
  const others: Actor[] = [
    member("another member", () => users.member),
    member("an owner", () => users.owner),
    member("an admin", () => users.admin),
    member("a viewer", () => users.viewer),
    member("a member limited to a branch", () => users.limited),
    agentActor,
    system,
  ];
  const run = <T>(actor: Actor, fn: (c: pg.Client) => Promise<T>) =>
    inContext(actor.url(), actor.enter, fn);
  const outcome = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: { code?: string; message: string; hint?: string }) => ({
        ok: false as const,
        code: error.code ?? "",
        message: error.message,
        hint: error.hint ?? "",
      }),
    );
  const permitted = async (user: string, permission: string) =>
    (
      await admin((c) =>
        c.query<{ ok: boolean }>(
          "SELECT ludy_kernel.member_has_permission($1::uuid, $2::uuid, $3::text) AS ok",
          [orgId, user, permission],
        ),
      )
    ).rows[0]?.ok;
  let hasSystemFeature = false;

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
    FEAT = await admin((c) => aiRunFeature(c));
    await setActiveRolePasswords(adminUrl, {
      ludy_app: "test-app-pw",
      ludy_worker: "test-worker-pw",
    }, dbIds);
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = login("ludy_app", "test-app-pw");
    workerUrl = login("ludy_worker", "test-worker-pw");
    const runtimeFor = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      const db = createDb(pool);
      return {
        db,
        runtime: new Runtime(db, { manifests: TEST_MANIFESTS }).register({
          commands: [...kernelCommands, ...financeCommands],
          queries: [
            ...kernelQueries({ inboundDomain: "in.test" }),
            ...financeQueries,
          ],
        }),
      };
    };
    const api = runtimeFor(appUrl);
    apiRuntime = api.runtime;
    const worker = runtimeFor(workerUrl).runtime;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(api.db, {
        issuer: "member-vy",
        subject: key,
        email: `${key}@member-vy.test`,
        name: null,
      });
    }
    orgId = (await createOrg(api.runtime, asUser(users.owner), "Vy riêng"))
      .orgId;
    await admin(async (c) => {
      branch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`,
          [orgId, users.owner],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer'), ($1, $6, 'member'), ($1, $7, 'member')`,
        [
          orgId,
          users.admin,
          users.author,
          users.member,
          users.viewer,
          users.limited,
          users.vyUser,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, users.limited, branch, users.owner],
      );
      const found = await c.query<{ r: string; w: boolean }>(`
        SELECT 'results' AS r, to_regclass('ludy_kernel.member_vy_result') IS NOT NULL AS w
        UNION ALL SELECT 'memory', to_regclass('ludy_kernel.member_vy_memory') IS NOT NULL
        UNION ALL SELECT 'override', to_regclass('ludy_kernel.member_permission_override') IS NOT NULL
        UNION ALL SELECT 'kind', EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'ludy_kernel.agent'::regclass AND attname = 'kind' AND NOT attisdropped)
        UNION ALL SELECT 'permission', to_regprocedure('ludy_kernel.member_has_permission(uuid,uuid,text)') IS NOT NULL
        UNION ALL SELECT 'memberEntry', to_regprocedure('ludy_kernel.enter_member_vy_context(uuid,uuid,uuid)') IS NOT NULL
        UNION ALL SELECT 'resultBind', EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('ludy_kernel.member_vy_result') AND tgname = 'member_vy_result_bind' AND NOT tgisinternal)
        UNION ALL SELECT 'catalog', to_regclass('ludy_kernel.permission_catalog') IS NOT NULL AND to_regclass('ludy_kernel.permission_default') IS NOT NULL`);
      for (const row of found.rows) has[row.r as keyof typeof has] = row.w;
      hasSystemFeature =
        (
          await c.query<{ w: boolean }>(
            "SELECT to_regclass('ludy_kernel.member_vy_system_feature') IS NOT NULL AS w",
          )
        ).rows[0]?.w === true;
    });
    const installed = await api.runtime.execute<{
      agentId: string;
      positionId: string;
    }>(
      "kernel.agent.template.install",
      { templateKey: "finance.chief_accountant", reportsTo: null },
      { actor: asMfa(users.owner), orgId },
    );
    await api.runtime.execute(
      "kernel.task.create",
      { title: "Việc thử", assigneePositionId: installed.positionId },
      { actor: asUser(users.owner), orgId },
    );
    const started = await worker.execute<{ runId: string | null }>(
      "kernel.agent.run.start",
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId },
    );
    agent = { agentId: installed.agentId, runId: started.runId as string };
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // Unconditional: before stage B no member-mode context exists, and from then on only the worker login enters it.

  // The presence pin (#2822): what member Vy rests on is there, so none of the cases below can pass by finding nothing to check. These cases once skipped when an
  // object was missing (the file was written before stage A merged); they now run unconditionally, and this one names what is absent.
  it("finds every object the cases below rest on: results, memory, the override table, the agent kind, the permission function, the member entry, the result binding and the catalog", () => {
    expect(has, "the objects looked up in beforeAll").toEqual({ results: true, memory: true, override: true, kind: true, permission: true, memberEntry: true, resultBind: true, catalog: true });
  });

  it("has no member-mode context before stage B, and only the worker enters it after", async () => {
    const { rows } = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT p.oid::regprocedure::text AS n FROM pg_proc p WHERE p.pronamespace = 'ludy_kernel'::regnamespace AND p.proname LIKE 'enter\\_member\\_vy%'`,
      ),
    );
    expect(
      rows.map((r) => r.n),
      "enter_member_vy_context arrives with stage B, with its own invariant step first",
    ).toEqual(["ludy_kernel.enter_member_vy_context(uuid,uuid,uuid)"]);
    // The same ids that a worker would pass: the API login, the system and an org-chart agent context all refuse them.
    for (const actor of [author, ...others.filter((o) => o !== system)]) {
      const entered = await outcome(
        run(actor, (c) =>
          c.query(
            "SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)",
            [orgId, agent.agentId, agent.runId],
          ),
        ),
      );
      expect(entered.ok, `${actor.name} entering a member-mode context`).toBe(
        false,
      );
    }
    // An org-chart agent is refused by it: it is no member's Vy.
    const refused = await outcome(
      inContext(
        workerUrl,
        async () => {},
        (c) =>
          c.query(
            "SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)",
            [orgId, agent.agentId, agent.runId],
          ),
      ),
    );
    expect(
      refused.ok,
      "a worker entering a member-mode context for an org-chart agent",
    ).toBe(false);
  });

  it("keeps every member-mode function pinned and out of PUBLIC reach", async () => {
    // Every function named for member Vy, and every SECURITY DEFINER anywhere whose body reads the member-keyed tables.
    const { rows } = await admin((c) =>
      c.query<{
        fn: string;
        definer: boolean;
        config: string[] | null;
        public_exec: boolean;
        tenant_exec: boolean;
      }>(
        `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, p.proconfig AS config,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec
         FROM pg_proc p
         WHERE p.proname LIKE '%member\\_vy%' OR p.proname = 'member_has_permission'
            OR (p.prosecdef AND p.prosrc ~ 'member_vy_(result|memory)')`,
      ),
    );
    // The permission function has one signature, so the guarded cases below cannot go quiet on a renamed one; override and permission arrive together.
    const permFns = rows
      .filter((f) => f.fn.startsWith("ludy_kernel.member_has_permission("))
      .map((f) => f.fn);
    expect(
      permFns,
      "member_has_permission has exactly the signature the cases call",
    ).toEqual(["ludy_kernel.member_has_permission(uuid,uuid,text)"]);
    expect(
      has.permission,
      "member_has_permission and member_permission_override arrive together",
    ).toBe(has.override);
    for (const f of rows) {
      // A function that decides who holds a permission is no definer once the tenant role may call it: it would answer for any org.
      if (
        f.fn.startsWith("ludy_kernel.member_has_permission(") &&
        f.tenant_exec
      )
        expect(
          f.definer,
          `${f.fn} is executable by the tenant role, so it is not a SECURITY DEFINER`,
        ).toBe(false);
      expect(
        f.config,
        `${f.fn} sets search_path to pg_catalog, pg_temp`,
      ).toContain("search_path=pg_catalog, pg_temp");
      expect(f.public_exec, `${f.fn} is not executable by PUBLIC`).toBe(false);
      // A definer that touches member text is never callable by the tenant role (the worker login reaches it in the system context), except the one counts function below (an owner or admin's removal warning: ids and numbers, never text).
      if (f.definer && !TENANT_CALLABLE.includes(f.fn))
        expect(
          f.tenant_exec,
          `${f.fn} is not executable by the tenant role`,
        ).toBe(false);
    }

    // Trigger-only note-discard Vy cleanup (#3453, #4725): must stay SECURITY DEFINER, search_path pinned, and out of every runtime role's EXECUTE reach.
    const { rows: discardRows } = await admin((c) =>
      c.query<{
        definer: boolean;
        config: string[] | null;
        public_exec: boolean;
        tenant_exec: boolean;
        app_exec: boolean;
        worker_exec: boolean;
        definer_tenant_exec: boolean;
      }>(
        `SELECT p.prosecdef AS definer,
                p.proconfig AS config,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
                pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
                pg_catalog.has_function_privilege('ludy_definer_tenant', p.oid, 'EXECUTE') AS definer_tenant_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure('ludy_notes.note_discard_vy()')`,
      ),
    );
    expect(discardRows, 'ludy_notes.note_discard_vy() exists').toHaveLength(1);
    expect(discardRows[0]).toEqual({
      definer: true,
      config: ['search_path=pg_catalog, pg_temp'],
      public_exec: false,
      tenant_exec: false,
      app_exec: false,
      worker_exec: false,
      definer_tenant_exec: false,
    });
  });

  // From here on, only what exists: the member's rows. Seeded as the superuser (RLS and the binding triggers are set aside for the setup).
  describe("the member-keyed tables", () => {
    const ids = {
      result: randomUUID(),
      memory: randomUUID(),
      subject: randomUUID(),
    };
    beforeAll(async () => {
      await admin(async (c) => {
        // The run behind the result is the member's own Vy run when the agent kind exists (seeded with the binding triggers set aside), an org-chart agent's before.
        let agentId = agent.agentId;
        if (has.kind) {
          await c.query("SET session_replication_role = replica");
          agentId = randomUUID();
          await c.query(
            `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
            [orgId, agentId, users.author],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, finished_at${FEAT.cols})
           VALUES ($1, $2, $3, 'notes', 'succeeded', true, now() - interval '10 minutes', now() - interval '5 minutes', now() - interval '6 minutes'${FEAT.vals})`,
          [orgId, ids.subject, agentId],
        );
        await c.query("SET session_replication_role = DEFAULT");
        await c.query(
          `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
           VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, 'ready', $6, true, true, now() + interval '30 days')`,
          [orgId, ids.result, users.author, ids.subject, randomUUID(), SECRET],
        );
        await c.query(
          `INSERT INTO ludy_kernel.member_vy_memory (org_id, id, member_user_id, body) VALUES ($1, $2, $3, 'Tóm tắt ngắn')`,
          [orgId, ids.memory, users.author],
        );
      });
    });

    it("shows the member their own result and memory", async () => {
      const seen = await run(author, async (c) => ({
        results: (
          await c.query<{ id: string }>(
            "SELECT id FROM ludy_kernel.member_vy_result",
          )
        ).rows.map((r) => r.id),
        memory: (
          await c.query<{ id: string }>(
            "SELECT id FROM ludy_kernel.member_vy_memory",
          )
        ).rows.map((r) => r.id),
      }));
      expect(seen).toEqual({ results: [ids.result], memory: [ids.memory] });
    });

    it("lets no other member, owner, admin, viewer, entity-limited member, org-chart agent or the system read a result or a memory", async () => {
      for (const actor of others) {
        const seen = await run(actor, async (c) => ({
          results: (
            await c.query("SELECT id FROM ludy_kernel.member_vy_result")
          ).rowCount,
          byId: (
            await c.query(
              "SELECT body FROM ludy_kernel.member_vy_result WHERE id = $1",
              [ids.result],
            )
          ).rowCount,
          memory: (
            await c.query("SELECT id FROM ludy_kernel.member_vy_memory")
          ).rowCount,
          memoryById: (
            await c.query(
              "SELECT body FROM ludy_kernel.member_vy_memory WHERE id = $1",
              [ids.memory],
            )
          ).rowCount,
        }));
        expect(seen, `${actor.name}'s reads`).toEqual({
          results: 0,
          byId: 0,
          memory: 0,
          memoryById: 0,
        });
      }
    });

    it("lets no one else change, delete or write a row for the member", async () => {
      for (const actor of others) {
        const changes = await run(actor, async (c) => {
          const update = await outcome(
            c.query(
              `UPDATE ludy_kernel.member_vy_result SET body = 'đổi' WHERE id = $1`,
              [ids.result],
            ),
          );
          await c.query("ROLLBACK");
          await c.query("BEGIN");
          await actor.enter(c);
          const remove = await outcome(
            c.query("DELETE FROM ludy_kernel.member_vy_memory WHERE id = $1", [
              ids.memory,
            ]),
          );
          await c.query("ROLLBACK");
          await c.query("BEGIN");
          await actor.enter(c);
          const insert = await outcome(
            c.query(
              `INSERT INTO ludy_kernel.member_vy_memory (org_id, id, member_user_id, body) VALUES ($1, $2, $3, 'Ghi hộ người khác')`,
              [orgId, randomUUID(), users.author],
            ),
          );
          return { update, remove, insert };
        });
        // An update or a delete sees no row; an insert for another member's name is refused (privilege or policy), never accepted.
        const touched = (r: { ok: boolean; value?: unknown }) =>
          r.ok ? ((r.value as pg.QueryResult).rowCount ?? 0) : 0;
        expect(
          touched(changes.update),
          `${actor.name} updating the result`,
        ).toBe(0);
        expect(
          touched(changes.remove),
          `${actor.name} deleting the memory`,
        ).toBe(0);
        expect(
          changes.insert,
          `${actor.name} writing a memory for the member`,
        ).toMatchObject({ ok: false, code: "42501" });
      }
      // Positive control: the member writes their own memory in the same shape, so the refusals above are about who writes, not the shape.
      const own = await outcome(
        run(author, (c) =>
          c.query(
            `INSERT INTO ludy_kernel.member_vy_memory (org_id, id, member_user_id, body) VALUES ($1, $2, $3, 'Gọi khách là anh')`,
            [orgId, randomUUID(), users.author],
          ),
        ),
      );
      expect(own.ok, "the member writing their own memory").toBe(true);
      const kept = await admin((c) =>
        c.query("SELECT id FROM ludy_kernel.member_vy_memory WHERE id = $1", [
          ids.memory,
        ]),
      );
      expect(kept.rowCount, "the memory is untouched").toBe(1);
      const after = await admin((c) =>
        c.query<{ body: string }>(
          "SELECT body FROM ludy_kernel.member_vy_result WHERE id = $1",
          [ids.result],
        ),
      );
      expect(after.rows[0]?.body, "the result is untouched").toBe(SECRET);
    });
  });

  // private_read goes from false to true and never back, on the result and on the run (ADR-0049 decision 4 and ruling 3).
  describe("the private-read flag", () => {
    it("is never cleared by the member, and false to true is allowed", async () => {
      const rid = randomUUID();
      const runId = randomUUID();
      await admin(async (c) => {
        await c.query("SET session_replication_role = replica");
        const agentId = randomUUID();
        if (has.kind) {
          await c.query(
            `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
            [orgId, agentId, users.limited],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, finished_at${FEAT.cols})
           VALUES ($1, $2, $3, 'notes', 'succeeded', true, now() - interval '10 minutes', now() - interval '5 minutes', now() - interval '6 minutes'${FEAT.vals})`,
          [orgId, runId, agentId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
           VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, 'ready', 'Ghi chú', true, false, now() + interval '30 days')`,
          [orgId, rid, users.limited, runId, randomUUID()],
        );
        await c.query("SET session_replication_role = DEFAULT");
      });
      const limited = member(
        "a member limited to a branch",
        () => users.limited,
      );
      const raise = await outcome(
        run(limited, (c) =>
          c.query(
            "UPDATE ludy_kernel.member_vy_result SET private_read = true WHERE id = $1",
            [rid],
          ),
        ),
      );
      expect(
        raise.ok && raise.value.rowCount,
        "the member raising the flag (positive control)",
      ).toBe(1);
      const result = await outcome(
        inContext(limited.url(), limited.enter, async (c) => {
          await c.query(
            "UPDATE ludy_kernel.member_vy_result SET private_read = true WHERE id = $1",
            [rid],
          );
          const clear = await outcome(
            c.query(
              "UPDATE ludy_kernel.member_vy_result SET private_read = false WHERE id = $1",
              [rid],
            ),
          );
          return clear;
        }),
      );
      expect(
        result.ok && result.value,
        "the member clearing the flag",
      ).toMatchObject({ ok: false, code: "42501" });
      // The run's own flag, when the column exists: the trigger holds for any writer.
      const column = await admin((c) =>
        c.query(
          `SELECT 1 FROM pg_attribute WHERE attrelid = 'ludy_kernel.ai_run'::regclass AND attname = 'private_read' AND NOT attisdropped`,
        ),
      );
      if (column.rowCount) {
        const cleared = await admin(async (c) => {
          const raised = await c.query(
            "UPDATE ludy_kernel.ai_run SET private_read = true WHERE org_id = $1 AND id = $2",
            [orgId, runId],
          );
          expect(
            raised.rowCount,
            "raising the flag of the run seeded for this case (positive control)",
          ).toBe(1);
          return outcome(
            c.query(
              "UPDATE ludy_kernel.ai_run SET private_read = false WHERE org_id = $1 AND id = $2",
              [orgId, runId],
            ),
          );
        });
        expect(cleared, "anyone clearing the flag of a run").toMatchObject({
          ok: false,
          code: "42501",
        });
      }
    });
  });

  // The one member-Vy definer a tenant login may call: counts for an owner or admin, never text.
  it("answers member_vy_private_counts to owners and admins only, with ids and numbers", async () => {
    const found = await admin((c) =>
      c.query<{ fn: string; result: string }>(
        `SELECT p.oid::regprocedure::text AS fn, pg_get_function_result(p.oid) AS result FROM pg_proc p WHERE p.pronamespace = 'ludy_kernel'::regnamespace AND p.proname = 'member_vy_private_counts'`,
      ),
    );
    expect(
      found.rows.map((r) => r.fn),
      "one counts function, with no arguments",
    ).toEqual(["ludy_kernel.member_vy_private_counts()"]);
    if (!found.rows[0]) return;
    const columns = [
      ...found.rows[0].result.matchAll(
        /\b(?:\w+)\s+(uuid|bigint|text|integer|boolean|[a-z ]+)(?:,|\)|$)/g,
      ),
    ].map((m) => m[1]);
    expect(
      columns.every((t) => t === "uuid" || t === "bigint"),
      `the counts return only uuid and bigint columns: ${found.rows[0].result}`,
    ).toBe(true);
    for (const actor of [
      member("an owner", () => users.owner),
      member("an admin", () => users.admin),
    ]) {
      const ok = await outcome(
        run(actor, (c) =>
          c.query("SELECT * FROM ludy_kernel.member_vy_private_counts()"),
        ),
      );
      expect(
        ok.ok,
        `${actor.name} asking for the counts (positive control)`,
      ).toBe(true);
    }
    for (const actor of [
      member("another member", () => users.member),
      member("a viewer", () => users.viewer),
      agentActor,
    ]) {
      const refused = await outcome(
        run(actor, (c) =>
          c.query("SELECT * FROM ludy_kernel.member_vy_private_counts()"),
        ),
      );
      expect(refused, `${actor.name} asking for the counts`).toMatchObject({
        ok: false,
        code: "42501",
      });
    }
  });

  // The owner's erasure drops the private results of the meetings it rewrote (#5950): a count and nothing else, for an owner of the org alone.
  it("lets only an owner of the org call erase_drop_private_results, and returns a count", async () => {
    const found = await admin((c) =>
      c.query<{ fn: string; result: string }>(
        `SELECT p.oid::regprocedure::text AS fn, pg_get_function_result(p.oid) AS result FROM pg_proc p WHERE p.pronamespace = 'ludy_meetings'::regnamespace AND p.proname = 'erase_drop_private_results'`,
      ),
    );
    // The function arrives with the change that follows this one: until then there is nothing to call.
    if (!found.rows[0]) return;
    expect(
      found.rows.map((r) => r.fn),
      "one erase function with this signature",
    ).toEqual(["ludy_meetings.erase_drop_private_results(uuid[],uuid[])"]);
    expect(found.rows[0].result, "it answers a count and nothing else").toBe("integer");
    const call = "SELECT ludy_meetings.erase_drop_private_results(ARRAY[]::uuid[], ARRAY[]::uuid[]) AS n";
    const ok = await outcome(run(member("an owner", () => users.owner), (c) => c.query(call)));
    expect(ok.ok, "an owner calling it with nothing to drop (positive control)").toBe(true);
    for (const actor of [
      member("an admin", () => users.admin),
      member("another member", () => users.member),
      member("a viewer", () => users.viewer),
      agentActor,
      system,
    ]) {
      const refused = await outcome(run(actor, (c) => c.query(call)));
      expect(refused, `${actor.name} calling it`).toMatchObject({
        ok: false,
        code: "42501",
      });
    }
  });

  // The recorder's redaction drops every member's private results of the meeting it rewrote (#6038): a count and nothing else, for the recorder of that meeting alone. The positive control (a real recorder with
  // a real meeting) is the db test of the change that adds the function; here the guard is pinned: no one of this fixture records the meeting asked about, and the owner is no exception.
  it("lets only the recorder of the meeting call redact_drop_private_results, and returns a count", async () => {
    const found = await admin((c) =>
      c.query<{ fn: string; result: string }>(
        `SELECT p.oid::regprocedure::text AS fn, pg_get_function_result(p.oid) AS result FROM pg_proc p WHERE p.pronamespace = 'ludy_meetings'::regnamespace AND p.proname = 'redact_drop_private_results'`,
      ),
    );
    // The function arrives with the change that follows this one: until then there is nothing to call.
    if (!found.rows[0]) return;
    expect(
      found.rows.map((r) => r.fn),
      "one redact function with this signature",
    ).toEqual(["ludy_meetings.redact_drop_private_results(uuid)"]);
    expect(found.rows[0].result, "it answers a count and nothing else").toBe("integer");
    const call = "SELECT ludy_meetings.redact_drop_private_results(gen_random_uuid()) AS n";
    for (const actor of [
      member("an owner", () => users.owner),
      member("an admin", () => users.admin),
      member("another member", () => users.member),
      member("a viewer", () => users.viewer),
      agentActor,
      system,
    ]) {
      const refused = await outcome(run(actor, (c) => c.query(call)));
      expect(refused, `${actor.name} calling it for a meeting it does not record`).toMatchObject({
        ok: false,
        code: "42501",
      });
    }
  });

  // Ending a member's live runs: an owner, an admin or the system may ask; nobody else, whoever the target is.
  it("lets only an owner, an admin or the system end a member's live runs, and returns a number", async () => {
    const found = await admin((c) =>
      c.query<{ fn: string; result: string }>(
        `SELECT p.oid::regprocedure::text AS fn, pg_get_function_result(p.oid) AS result FROM pg_proc p WHERE p.pronamespace = 'ludy_kernel'::regnamespace AND p.proname = 'member_vy_runs_cancel'`,
      ),
    );
    expect(
      found.rows.map((r) => r.fn),
      "one cancel function with this signature",
    ).toEqual(["ludy_kernel.member_vy_runs_cancel(uuid[],uuid,text,text)"]);
    if (!found.rows[0]) return;
    expect(found.rows[0].result, "it answers a count and nothing else").toBe(
      "bigint",
    );
    const call = (actor: Actor) =>
      outcome(
        run(actor, (c) =>
          c.query(
            "SELECT ludy_kernel.member_vy_runs_cancel(NULL, $1::uuid, NULL, $2::text)",
            [users.author, "TEST"],
          ),
        ),
      );
    for (const actor of [
      member("an owner", () => users.owner),
      member("an admin", () => users.admin),
      system,
    ]) {
      expect(
        (await call(actor)).ok,
        `${actor.name} ending a member's runs (positive control)`,
      ).toBe(true);
    }
    for (const actor of [
      member("another member", () => users.member),
      member("the member", () => users.author),
      member("a viewer", () => users.viewer),
      agentActor,
    ]) {
      // The refusal is the definer's own (MEMBER_VY_FORBIDDEN), not an entry refusal that also carries 42501, whichever filter the call names.
      const filters: Array<[string, unknown[]]> = [
        [
          "NULL::uuid[], $1::uuid, NULL::text, $2::text",
          [users.author, "TEST"],
        ],
        [
          "ARRAY[$1::uuid], NULL::uuid, NULL::text, $2::text",
          [users.author, "TEST"],
        ],
        ["NULL::uuid[], NULL::uuid, $1::text, $2::text", ["notes", "TEST"]],
      ];
      for (const [args, values] of filters) {
        const refused = await outcome(
          run(actor, (c) =>
            c.query(
              `SELECT ludy_kernel.member_vy_runs_cancel(${args})`,
              values,
            ),
          ),
        );
        expect(
          refused,
          `${actor.name} ending runs with the arguments ${args}`,
        ).toMatchObject({
          ok: false,
          code: "42501",
          message: expect.stringContaining("MEMBER_VY_FORBIDDEN"),
        });
      }
    }
    // The reason is a fixed code, never text.
    const badReason = await outcome(
      run(
        member("an owner", () => users.owner),
        (c) =>
          c.query(
            `SELECT ludy_kernel.member_vy_runs_cancel(NULL, $1::uuid, NULL, 'free text')`,
            [users.author],
          ),
      ),
    );
    expect(badReason.ok, "a reason that is text").toBe(false);
    // Another org's owner ends nothing of this org, whatever ids they name: a live run of a member's Vy here stays running.
    if (!apiRuntime) return;
    const seeded = await admin(async (c) => {
      await c.query("SET session_replication_role = replica");
      const agentId = randomUUID();
      const runId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [orgId, agentId, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at${FEAT.cols}) VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes'${FEAT.vals})`,
        [orgId, runId, agentId],
      );
      return { agentId, runId };
    });
    const otherOrg = (
      await createOrg(apiRuntime, asUser(users.viewer), "Vy khác")
    ).orgId;
    const ended = await inContext(
      appUrl,
      (c) =>
        c.query("SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)", [
          otherOrg,
          contextToken(users.viewer, otherOrg),
        ]),
      (c) =>
        c.query<{ n: string }>(
          "SELECT ludy_kernel.member_vy_runs_cancel(ARRAY[$1::uuid], NULL, $2::text, $3::text) AS n",
          [seeded.agentId, "notes", "TEST"],
        ),
    );
    expect(ended.rows[0]?.n, "the other org ended no run of this one").toBe(
      "0",
    );
    const still = await admin((c) =>
      c.query<{ status: string }>(
        "SELECT status FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2",
        [orgId, seeded.runId],
      ),
    );
    expect(still.rows[0]?.status, "the live run is untouched").toBe("running");
  });

  describe("the member_vy agent and its runs", () => {
    // A member's own agent, inserted in their own user context and committed, so the worker login can be asked to enter it.
    const insertAgent = (
      actor: Actor,
      memberUser: string,
      template = "kernel.member_vy",
    ) =>
      outcome(
        inContext(
          actor.url(),
          actor.enter,
          (c) =>
            c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, $3, 'Vy', 'member_vy', $4, $5) RETURNING id`,
              [orgId, randomUUID(), template, memberUser, memberUser],
            ),
          false,
        ),
      );

    it("inserts a member_vy agent only for the member in their own context, with the fixed template", async () => {
      expect(
        (await insertAgent(vyUser, users.vyUser)).ok,
        "the member for themselves",
      ).toBe(true);
      for (const actor of [
        member("another member", () => users.member),
        member("an owner", () => users.owner),
        member("an admin", () => users.admin),
      ]) {
        expect(
          (await insertAgent(actor, users.vyUser)).ok,
          `${actor.name} making the member's Vy`,
        ).toBe(false);
      }
      expect(
        (await insertAgent(vyUser, users.member)).ok,
        "the member naming another member",
      ).toBe(false);
      expect(
        (await insertAgent(vyUser, users.vyUser, "finance.chief_accountant"))
          .ok,
        "an org-chart template",
      ).toBe(false);
      expect(
        (await insertAgent(agentActor, users.vyUser)).ok,
        `${agentActor.name} making a member's Vy`,
      ).toBe(false);
      if (hasSystemFeature) {
        expect(
          (await insertAgent(system, users.vyUser)).ok,
          `${system.name} making a member's Vy for an active vy.use member`,
        ).toBe(true);
        expect(
          (await insertAgent(system, users.viewer)).ok,
          `${system.name} making a member's Vy for a viewer without vy.use`,
        ).toBe(false);
        expect(
          (await insertAgent(system, randomUUID())).ok,
          `${system.name} making a member's Vy for a non-member`,
        ).toBe(false);
        expect(
          (await insertAgent(system, users.vyUser, "finance.chief_accountant")).ok,
          `${system.name} making a member's Vy with a non-member_vy template`,
        ).toBe(false);
      } else {
        expect(
          (await insertAgent(system, users.vyUser)).ok,
          `${system.name} making a member's Vy before member_vy_system_feature`,
        ).toBe(false);
      }
    });

    it("never turns an org-chart agent into a member_vy one, or the reverse, and keeps one per member", async () => {
      const retag = await outcome(
        admin((c) =>
          c.query(
            `UPDATE ludy_kernel.agent SET kind = 'member_vy', member_user_id = $3 WHERE org_id = $1 AND id = $2`,
            [orgId, agent.agentId, users.vyUser],
          ),
        ),
      );
      expect(retag.ok, "an org-chart agent turned into a member_vy one").toBe(
        false,
      );
      // kind and member_user_id never change after insert; one agent per (org, member): committed in the member's own context.
      const committed = await outcome(
        inContext(
          vyUser.url(),
          vyUser.enter,
          async (c) => {
            const id = randomUUID();
            await c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, id, users.vyUser],
            );
            const second = await outcome(
              c.query(
                `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy hai', 'member_vy', $3, $3)`,
                [orgId, randomUUID(), users.vyUser],
              ),
            );
            await c.query("ROLLBACK");
            await c.query("BEGIN");
            await vyUser.enter(c);
            await c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, id, users.vyUser],
            );
            const flip = await outcome(
              c.query(
                `UPDATE ludy_kernel.agent SET kind = 'org_chart' WHERE org_id = $1 AND id = $2`,
                [orgId, id],
              ),
            );
            await c.query("ROLLBACK");
            await c.query("BEGIN");
            await vyUser.enter(c);
            await c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, id, users.vyUser],
            );
            const move = await outcome(
              c.query(
                `UPDATE ludy_kernel.agent SET member_user_id = $3 WHERE org_id = $1 AND id = $2`,
                [orgId, id, users.member],
              ),
            );
            return { second, flip, move };
          },
          false,
        ),
      );
      expect(committed.ok).toBe(true);
      if (!committed.ok) return;
      expect(committed.value.second.ok, "a second Vy for the same member").toBe(
        false,
      );
      expect(committed.value.flip.ok, "changing kind after insert").toBe(false);
      expect(
        committed.value.move.ok,
        "changing member_user_id after insert",
      ).toBe(false);
    });

    it("lets a member_vy agent hold no seat, enter no org-chart context, and keeps its runs to its member", async () => {
      // Committed, so the worker login can be asked to enter the agent and the readers can look for its run.
      const made = await outcome(
        inContext(
          vyUser.url(),
          vyUser.enter,
          async (c) => {
            const agentId = randomUUID();
            const runId = randomUUID();
            await c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, agentId, users.vyUser],
            );
            await c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at${FEAT.cols}) VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes'${FEAT.vals})`,
              [orgId, runId, agentId],
            );
            return { agentId, runId };
          },
          true,
        ),
      );
      expect(made.ok, "the member starting their own Vy and a run").toBe(true);
      if (!made.ok) return;
      const { agentId, runId } = made.value;
      try {
        // enter_agent_context refuses it: it is no org-chart agent (ADR-0049 decision 1).
        const entered = await outcome(
          inContext(
            workerUrl,
            async () => {},
            (c) =>
              c.query(
                "SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)",
                [orgId, agentId, runId],
              ),
          ),
        );
        expect(entered.ok, "enter_agent_context for a member_vy agent").toBe(
          false,
        );
        // Not merely "no seat": a member_vy agent has none by design, so the refusal must come from its kind.
        expect(
          entered.ok ? "" : entered.message,
          "refused for its kind, not for lacking a position",
        ).not.toMatch(/AGENT_NO_POSITION/);
        // A run of the member's Vy is read by that member alone: no owner, admin, member, viewer, agent or system.
        const mine = await run(
          vyUser,
          async (c) =>
            (
              await c.query(
                "SELECT id FROM ludy_kernel.ai_run WHERE id = $1",
                [runId],
              )
            ).rowCount,
        );
        expect(mine, "the member reading their run").toBe(1);
        for (const actor of others) {
          const seen = await run(
            actor,
            async (c) =>
              (
                await c.query(
                  "SELECT id FROM ludy_kernel.ai_run WHERE id = $1",
                  [runId],
                )
              ).rowCount,
          );
          expect(seen, `${actor.name} reading the member's run`).toBe(0);
        }
        // A run of a member_vy agent is inserted only in that member's context.
        for (const actor of [
          member("an owner", () => users.owner),
          member("an admin", () => users.admin),
          member("another member", () => users.member),
          member("a viewer", () => users.viewer),
          agentActor,
          system,
        ]) {
          const forged = await outcome(
            inContext(actor.url(), actor.enter, (c) =>
              c.query(
                `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at${FEAT.cols}) VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes'${FEAT.vals})`,
                [orgId, randomUUID(), agentId],
              ),
            ),
          );
          expect(
            forged.ok,
            `${actor.name} writing a run for the member's Vy`,
          ).toBe(false);
        }
        // position refuses a member_vy agent as its holder (an org-chart agent holds one seat, position_agent_uq, so the refusal must be named by the kind guard, not that index).
        const seat = await outcome(
          admin((c) =>
            c.query(
              `INSERT INTO ludy_kernel."position" (org_id, id, title, module, role_key, holder_agent_id) VALUES ($1, $2, 'Ghế thử', 'finance', 'finance.chief_accountant', $3)`,
              [orgId, randomUUID(), agentId],
            ),
          ),
        );
        expect(seat.ok, "a member_vy agent holding a seat").toBe(false);
        expect(
          seat.ok ? "" : seat.message,
          "refused by the kind guard, not by a unique index",
        ).not.toMatch(/position_agent_uq|duplicate key/);
      } finally {
        await admin(async (c) => {
          await c.query("SET session_replication_role = replica");
          await c.query(
            "DELETE FROM ludy_kernel.ai_run WHERE org_id = $1 AND agent_id = $2",
            [orgId, agentId],
          );
          await c.query(
            "DELETE FROM ludy_kernel.agent WHERE org_id = $1 AND id = $2",
            [orgId, agentId],
          );
        });
      }
    });
  });

  // The permission vy.use (ADR-0049 decision 10): one resolution for every caller.
  describe("the permission vy.use", () => {
    it("gives owners, admins and members vy.use and a viewer none by default, and a deny beats the default", async () => {
      for (const [user, expected] of [
        [users.owner, true],
        [users.admin, true],
        [users.author, true],
        [users.viewer, false],
      ] as const) {
        expect(
          await permitted(user, "vy.use"),
          `default for ${user === users.viewer ? "a viewer" : "a member"}`,
        ).toBe(expected);
      }
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by) VALUES ($1, $2, 'vy.use', false, $3)`,
          [orgId, users.member, users.owner],
        ),
      );
      try {
        expect(
          await permitted(users.member, "vy.use"),
          "a member with a deny",
        ).toBe(false);
        // A deny beats a role that grants it too, and an entity-scoped role still counts for vy.use (the permission has no entity meaning).
        expect(
          await permitted(users.limited, "vy.use"),
          "a member whose only role is limited to one entity",
        ).toBe(true);
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'crm.sales', $3)`,
            [orgId, users.member, users.owner],
          ),
        );
        expect(
          await permitted(users.member, "vy.use"),
          "a deny against a granting role",
        ).toBe(false);
      } finally {
        await admin((c) =>
          c.query(
            `DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2 AND role_key = 'crm.sales'`,
            [orgId, users.member],
          ),
        );
        await admin((c) =>
          c.query(
            `DELETE FROM ludy_kernel.member_permission_override WHERE org_id = $1 AND user_id = $2`,
            [orgId, users.member],
          ),
        );
      }
    });

    it("lets a viewer hold vy.use through a grant or a department role and no other permission, and finance.viewer grants none", async () => {
      const viewerRoles = async (roles: string[]) => {
        const out: Record<string, boolean | undefined> = {};
        for (const role of roles) {
          // external_accountant is an entity role: its assignment names the branch.
          await admin((c) =>
            c.query(
              `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, $3, $4, $5)`,
              [
                orgId,
                users.viewer,
                role,
                role === "external_accountant" ? branch : null,
                users.owner,
              ],
            ),
          );
          try {
            out[role] = await permitted(users.viewer, "vy.use");
          } finally {
            await admin((c) =>
              c.query(
                `DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2 AND role_key = $3`,
                [orgId, users.viewer, role],
              ),
            );
          }
        }
        return out;
      };
      // A role that grants vy.use and a real permission gives a viewer vy.use and nothing else.
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'finance.chief_accountant', $3)`,
          [orgId, users.viewer, users.owner],
        ),
      );
      try {
        expect(
          await permitted(users.viewer, "vy.use"),
          "a viewer with a department role",
        ).toBe(true);
        expect(
          await permitted(users.viewer, "finance.period.unlock"),
          "the same viewer, the role's other permission",
        ).toBe(false);
      } finally {
        await admin((c) =>
          c.query(
            `DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2`,
            [orgId, users.viewer],
          ),
        );
      }
      expect(await viewerRoles([...VY_ROLES, "finance.viewer"])).toEqual({
        ...Object.fromEntries(VY_ROLES.map((r) => [r, true])),
        "finance.viewer": false,
      });
      // #2612: social.marketer grants only vy.use (grantable_to_viewer), so role_assignment_check admits a viewer org-wide,
      // refuses a legal-entity scope, and grants no non-grantable permission.
      await expect(
        admin((c) =>
          c.query(
            "SELECT ludy_kernel.role_assignment_check($1::uuid, $2::uuid, 'viewer', 'social.marketer', NULL)",
            [orgId, users.viewer],
          ),
        ),
      ).resolves.toBeDefined();
      await expect(
        admin((c) =>
          c.query(
            "SELECT ludy_kernel.role_assignment_check($1::uuid, $2::uuid, 'viewer', 'social.marketer', $3::uuid)",
            [orgId, users.viewer, branch],
          ),
        ),
      ).rejects.toThrow(/ROLE_SCOPE_NOT_ALLOWED/);
      await admin((c) =>
        c.query(
          "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'social.marketer', $3)",
          [orgId, users.viewer, users.owner],
        ),
      );
      try {
        expect(
          await permitted(users.viewer, "finance.period.unlock"),
          "a viewer with social.marketer holds no finance permission",
        ).toBe(false);
        expect(
          await permitted(users.viewer, "kernel.conversation.direct.read"),
          "a viewer with social.marketer holds no direct-message permission",
        ).toBe(false);
      } finally {
        await admin((c) =>
          c.query(
            "DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2 AND role_key = 'social.marketer'",
            [orgId, users.viewer],
          ),
        );
      }
      // A viewer holds no other permission, whatever a grant says.
      if (has.override) {
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by) VALUES ($1, $2, 'vy.use', true, $3)`,
            [orgId, users.viewer, users.owner],
          ),
        );
        try {
          expect(
            await permitted(users.viewer, "vy.use"),
            "a viewer with a grant of vy.use",
          ).toBe(true);
          expect(
            await permitted(users.viewer, "finance.period.unlock"),
            "the same viewer, a permission no grant of vy.use gives",
          ).toBe(false);
        } finally {
          await admin((c) =>
            c.query(
              `DELETE FROM ludy_kernel.member_permission_override WHERE org_id = $1 AND user_id = $2`,
              [orgId, users.viewer],
            ),
          );
        }
      }
    });

    it("answers no permission to the system or an org-chart agent context through ctx_has_permission", async () => {
      // Unconditional: neither holds a permission today, and vy.use must not change that.
      for (const actor of [system, agentActor]) {
        const held = await run(
          actor,
          async (c) =>
            (
              await c.query<{ ok: boolean | null }>(
                `SELECT ludy_kernel.ctx_has_permission('vy.use') AS ok`,
              )
            ).rows[0]?.ok,
        );
        expect(held === true, `${actor.name} holding vy.use`).toBe(false);
      }
    });
  });

  // A result belongs to its member's own run and lives at most 31 days (ADR-0049 decisions 3 and 4). The cases run once the
  // BEFORE INSERT trigger member_vy_result_bind exists; they insert as the admin login so the trigger, not the policy, is what refuses.
  describe("a result is bound to its member's own run", () => {
    const DAY = 24 * 60 * 60;
    // Seeds an agent and a run with the binding triggers set aside, then inserts a result with the triggers on.
    async function insertResult(opts: {
      agentKind: "member_vy" | "org_chart";
      agentMember?: string;
      resultMember: string;
      expiresInSeconds: number;
      // Seconds from now for the written created_at (default 0): the writer sets it, so the cap must not trust it.
      createdOffsetSeconds?: number;
    }) {
      return admin(async (c) => {
        const runId = randomUUID();
        let agentId = agent.agentId;
        await c.query("SET session_replication_role = replica");
        try {
          if (opts.agentKind === "member_vy") {
            agentId = randomUUID();
            await c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, agentId, opts.agentMember as string],
            );
          }
          await c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, finished_at${opts.agentKind === "member_vy" ? FEAT.cols : ""})
             VALUES ($1, $2, $3, 'notes', 'succeeded', true, now() - interval '10 minutes', now() - interval '5 minutes', now() - interval '6 minutes'${opts.agentKind === "member_vy" ? FEAT.vals : ""})`,
            [orgId, runId, agentId],
          );
        } finally {
          await c.query("SET session_replication_role = DEFAULT");
        }
        const resultId = randomUUID();
        const inserted = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, created_at, expires_at)
             VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, 'ready', 'x', true, true, now() + make_interval(secs => $7), now() + make_interval(secs => $6))`,
            [
              orgId,
              resultId,
              opts.resultMember,
              runId,
              randomUUID(),
              opts.expiresInSeconds,
              opts.createdOffsetSeconds ?? 0,
            ],
          ),
        );
        await c.query("SET session_replication_role = replica");
        try {
          await c.query(
            "DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2",
            [orgId, resultId],
          );
          await c.query(
            "DELETE FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2",
            [orgId, runId],
          );
          if (opts.agentKind === "member_vy")
            await c.query(
              "DELETE FROM ludy_kernel.agent WHERE org_id = $1 AND id = $2",
              [orgId, agentId],
            );
        } finally {
          await c.query("SET session_replication_role = DEFAULT");
        }
        return inserted;
      });
    }

    it("takes a result only for the member whose own Vy made the run", async () => {
      // Positive control: the same shape for the run's own member is accepted, so the refusals below are about the binding.
      expect(
        (
          await insertResult({
            agentKind: "member_vy",
            agentMember: users.vyUser,
            resultMember: users.vyUser,
            expiresInSeconds: 30 * DAY,
          })
        ).ok,
        "the run's own member",
      ).toBe(true);
      const refusedMismatch = {
        ok: false,
        code: "42501",
        hint: "MEMBER_VY_RESULT_RUN_MISMATCH",
      };
      expect(
        await insertResult({
          agentKind: "member_vy",
          agentMember: users.vyUser,
          resultMember: users.member,
          expiresInSeconds: 30 * DAY,
        }),
        "another member named on the result",
      ).toMatchObject(refusedMismatch);
      expect(
        await insertResult({
          agentKind: "org_chart",
          resultMember: users.vyUser,
          expiresInSeconds: 30 * DAY,
        }),
        "a run of an org-chart agent",
      ).toMatchObject(refusedMismatch);
    });

    it("caps a result at 31 days from the earlier of its written creation and now", async () => {
      const base = {
        agentKind: "member_vy" as const,
        agentMember: users.vyUser,
        resultMember: users.vyUser,
      };
      const tooLong = { ok: false, code: "23514" };
      expect(
        (await insertResult({ ...base, expiresInSeconds: 31 * DAY })).ok,
        "exactly 31 days",
      ).toBe(true);
      expect(
        await insertResult({ ...base, expiresInSeconds: 31 * DAY + 60 }),
        "a minute past 31 days",
      ).toMatchObject(tooLong);
      expect(
        await insertResult({ ...base, expiresInSeconds: 3650 * DAY }),
        "ten years",
      ).toMatchObject(tooLong);
      // A writer-set created_at in the future buys no extra time.
      expect(
        await insertResult({
          ...base,
          createdOffsetSeconds: 100 * 365 * DAY,
          expiresInSeconds: 100 * 365 * DAY + DAY,
        }),
        "a created_at a century ahead",
      ).toMatchObject(tooLong);
      expect(
        await insertResult({
          ...base,
          createdOffsetSeconds: 60,
          expiresInSeconds: 31 * DAY + 30,
        }),
        "a created_at a minute ahead, expiring past 31 days from now",
      ).toMatchObject(tooLong);
      // A created_at in the past counts from itself: ten days back allows 21 more, not 31.
      expect(
        (
          await insertResult({
            ...base,
            createdOffsetSeconds: -10 * DAY,
            expiresInSeconds: 21 * DAY - 60,
          })
        ).ok,
        "ten days back, expiring inside its 31 days",
      ).toBe(true);
      expect(
        await insertResult({
          ...base,
          createdOffsetSeconds: -10 * DAY,
          expiresInSeconds: 25 * DAY,
        }),
        "ten days back, expiring after its 31 days",
      ).toMatchObject(tooLong);
    });
  });

  // The two tables that say who may hold vy.use hold exactly the rows of ADR-0049 decision 10 (absent before slice 2).
  describe("the permission catalog and its defaults", () => {
    it("hold exactly vy.use and its three base-role defaults, and no tenant login may write them", async () => {
      const rows = await admin(async (c) => ({
        catalog: (
          await c.query<{
            permission: string;
            grantable_to_viewer: boolean;
            entity_roles_count: boolean;
          }>(
            "SELECT permission, grantable_to_viewer, entity_roles_count FROM ludy_kernel.permission_catalog ORDER BY 1",
          )
        ).rows,
        defaults: (
          await c.query<{ base_role: string; permission: string }>(
            "SELECT base_role, permission FROM ludy_kernel.permission_default ORDER BY 1, 2",
          )
        ).rows,
      }));
      expect(rows.catalog, "the catalog").toEqual([
        {
          permission: "vy.use",
          grantable_to_viewer: true,
          entity_roles_count: true,
        },
      ]);
      expect(rows.defaults, "the defaults").toEqual([
        { base_role: "admin", permission: "vy.use" },
        { base_role: "member", permission: "vy.use" },
        { base_role: "owner", permission: "vy.use" },
      ]);
      for (const actor of [author, ...others]) {
        for (const sql of [
          `INSERT INTO ludy_kernel.permission_catalog (permission, grantable_to_viewer, entity_roles_count) VALUES ('x.y', true, true)`,
          `UPDATE ludy_kernel.permission_catalog SET grantable_to_viewer = false`,
          `INSERT INTO ludy_kernel.permission_default (base_role, permission) VALUES ('viewer', 'vy.use')`,
          `DELETE FROM ludy_kernel.permission_default`,
        ]) {
          const r = await outcome(run(actor, (c) => c.query(sql)));
          expect(r.ok, `${actor.name}: ${sql}`).toBe(false);
        }
      }
    });
  });

  // The store command of stage A is the only writer of what Vy produced (decision 0, the stage A write boundary).
  it("declares the member_vy commands at R0 or R1 only, the store command among them, and none with memberVy before stage B", () => {
    const mine = kernelCommands.filter((c) =>
      c.name.startsWith("kernel.member_vy."),
    );
    for (const c of mine)
      expect(["R0", "R1"], `${c.name} risk`).toContain(c.risk);
    const store = kernelCommands.find(
      (c) => c.name === "kernel.member_vy.result.store",
    );
    if (store)
      expect(["R0", "R1"], "the store command risk").toContain(store.risk);
    // No command is declared for a member-mode run before stage B (the entry function). With it, only the commands listed here are: the member's
    // background store, which writes the result alone. A new one is a decision for the invariant suite, never a side effect of a feature.
    const memberMode = kernelCommands
      .filter((c) => "memberVy" in c && (c as { memberVy?: unknown }).memberVy)
      .map((c) => c.name)
      .sort();
    const allowed = ["kernel.member_vy.meeting_audio.open", "kernel.member_vy.result.store"];
    expect(
      memberMode.filter((n) => !allowed.includes(n)),
      "commands that declare memberVy outside the allowed list",
    ).toEqual([]);
  });

  it("serializes concurrent note hard-delete against kernel.member_vy.run.start without orphaned Vy rows (#4725)", async () => {
    const deferred = <T = void>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const notesPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    const holdPool = createDbPool({ connectionString: appUrl, max: 2 }, dbIds);
    try {
      const notesDb = createDb(notesPool);
      const notesRt = new Runtime(notesDb, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...notesCommands],
        queries: [...kernelQueries({ inboundDomain: "in.test" }), ...notesQueries],
      });
      const lockMember = await upsertIdentity(notesDb, {
        issuer: "member-vy",
        subject: `lock-${randomUUID()}`,
        email: `lock-${randomUUID()}@member-vy.test`,
        name: null,
      });
      await admin((c) =>
        c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [
          orgId,
          lockMember,
        ]),
      );

      // Private note of owner stays unreadable to another member calling kernel.member_vy.run.start directly (RLS).
      const ownerPrivateNote = await notesRt.execute<{ noteId: string }>(
        "notes.note.create",
        { title: "Ghi chú riêng tư của chủ sở hữu", body: "Chỉ chủ sở hữu đọc được.", visibility: "private" },
        { actor: asUser(users.owner), orgId },
      );
      await expect(
        notesRt.execute(
          "kernel.member_vy.run.start",
          { feature: "notes.summary", subjectType: "notes.note", subjectId: ownerPrivateNote.noteId },
          { actor: asUser(lockMember), orgId },
        ),
      ).rejects.toMatchObject({ code: "NOTE_NOT_FOUND", status: 404 });
      await expect(
        notesRt.execute(
          "kernel.member_vy.run.start",
          { feature: "notes.summary", subjectType: "member", subjectId: ownerPrivateNote.noteId },
          { actor: asUser(lockMember), orgId },
        ),
      ).rejects.toMatchObject({ code: "VALIDATION", status: 422 });
      await expect(
        notesRt.execute(
          "kernel.member_vy.run.start",
          { feature: "projects.tasks_from_source", subjectType: "member", subjectId: ownerPrivateNote.noteId },
          { actor: asUser(lockMember), orgId },
        ),
      ).rejects.toMatchObject({ code: "VALIDATION", status: 422 });

      const observeRejection = (promise: Promise<unknown>) => {
        let error: unknown = null;
        let hasError = false;
        void promise.catch((err) => {
          error = err;
          hasError = true;
        });
        return () => {
          if (hasError) throw error;
        };
      };

      // Case A: hard DELETE acquires exclusive note_vy lock first; concurrent run.start waits until commit, then fails NOTE_NOT_FOUND.
      const deleteFirstNote = await notesRt.execute<{ noteId: string }>(
        "notes.note.create",
        { title: "Ghi chú khóa xóa trước (invariant)", body: "Nội dung dùng chung.", visibility: "org" },
        { actor: asUser(users.owner), orgId },
      );
      const delClientA = createDbClient({ connectionString: adminUrl }, dbIds);
      await delClientA.connect();
      let runStartSettled = false;
      let startPromise: Promise<unknown> | null = null;
      try {
        const delPidA = (await delClientA.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]!.pid;
        await delClientA.query("BEGIN");
        await delClientA.query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, deleteFirstNote.noteId]);

        startPromise = notesRt.execute(
          "kernel.member_vy.run.start",
          { feature: "notes.summary", subjectType: "notes.note", subjectId: deleteFirstNote.noteId },
          { actor: asUser(lockMember), orgId },
        );
        const throwIfStartA = observeRejection(startPromise);
        void startPromise.then(
          () => {
            runStartSettled = true;
          },
          () => {
            runStartSettled = true;
          },
        );

        await vi.waitFor(
          async () => {
            throwIfStartA();
            const blocked = await admin((c) =>
              c.query<{ pid: number }>(
                `SELECT a.pid
                 FROM pg_catalog.pg_stat_activity AS a
                 JOIN pg_catalog.pg_locks AS l ON l.pid = a.pid
                 WHERE a.datname = current_database()
                   AND l.locktype = 'advisory'
                   AND NOT l.granted
                   AND $1 = ANY(pg_catalog.pg_blocking_pids(a.pid))`,
                [delPidA],
              ),
            );
            expect(blocked.rows.length).toBeGreaterThan(0);
          },
          { timeout: 5_000, interval: 10 },
        );
        expect(runStartSettled, "run.start waits on ludy.note_vy advisory lock while DELETE is open").toBe(false);

        await delClientA.query("COMMIT");
        await expect(startPromise).rejects.toMatchObject({ code: "NOTE_NOT_FOUND", status: 404 });
      } finally {
        await delClientA.query("ROLLBACK").catch(() => undefined);
        if (startPromise) await startPromise.catch(() => undefined);
        await delClientA.end().catch(() => undefined);
      }

      const orphanResultsA = await admin((c) =>
        c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2",
          [orgId, deleteFirstNote.noteId],
        ),
      );
      expect(orphanResultsA.rows[0]?.n).toBe(0);

      // Case B: run.start acquires shared note_vy lock first; concurrent DELETE blocks until commit, then cancels, audits, and purges.
      const startFirstNote = await notesRt.execute<{ noteId: string }>(
        "notes.note.create",
        { title: "Ghi chú khóa start trước (invariant)", body: "Khởi chạy Vy trước khi xóa cứng.", visibility: "org" },
        { actor: asUser(users.owner), orgId },
      );
      const startedInTx = deferred<string>();
      const allowCommit = deferred<void>();
      const holdStartCmd = defineCommand({
        name: "kernel.test_invariant_hold_note_vy_start",
        input: z.object({ noteId: z.string().uuid() }),
        risk: "R1",
        sideEffect: "internal",
        access: ["owner", "admin", "member"],
        handler: async (ctx, input): Promise<{ runId: string }> => {
          const started = await ctx.run<{ runId: string }>("kernel.member_vy.run.start", {
            feature: "notes.todo_suggest",
            subjectType: "notes.note",
            subjectId: input.noteId,
          });
          startedInTx.resolve(started.runId);
          await allowCommit.promise;
          return { runId: started.runId };
        },
      });
      const holdRt = new Runtime(createDb(holdPool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...notesCommands, holdStartCmd],
        queries: [...kernelQueries({ inboundDomain: "in.test" }), ...notesQueries],
      });

      const delClientB = createDbClient({ connectionString: adminUrl }, dbIds);
      await delClientB.connect();
      const holdPromise = holdRt.execute<{ runId: string }>(
        "kernel.test_invariant_hold_note_vy_start",
        { noteId: startFirstNote.noteId },
        { actor: asUser(lockMember), orgId },
      );
      const throwIfHoldB = observeRejection(holdPromise);
      let deleteSettled = false;
      let deletePromise: Promise<unknown> | null = null;
      let throwIfDeleteB: () => void = () => undefined;
      let startedRunId = "";
      try {
        const delPidB = (await delClientB.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]!.pid;
        startedRunId = await Promise.race([startedInTx.promise, holdPromise.then((r) => r.runId)]);

        deletePromise = delClientB
          .query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, startFirstNote.noteId])
          .finally(() => {
            deleteSettled = true;
          });
        throwIfDeleteB = observeRejection(deletePromise);

        await vi.waitFor(
          async () => {
            throwIfHoldB();
            throwIfDeleteB();
            const blocked = await admin((c) =>
              c.query<{ pid: number }>(
                `SELECT l.pid
                 FROM pg_catalog.pg_locks AS l
                 WHERE l.pid = $1
                   AND l.locktype = 'advisory'
                   AND NOT l.granted
                   AND cardinality(pg_catalog.pg_blocking_pids(l.pid)) > 0`,
                [delPidB],
              ),
            );
            expect(blocked.rows.length).toBeGreaterThan(0);
          },
          { timeout: 5_000, interval: 10 },
        );
        expect(deleteSettled, "DELETE waits on ludy.note_vy lock held by run.start").toBe(false);

        allowCommit.resolve();
        await expect(holdPromise).resolves.toEqual({ runId: startedRunId });
        await deletePromise;
      } finally {
        allowCommit.resolve();
        await holdPromise.catch(() => undefined);
        if (deletePromise) await deletePromise.catch(() => undefined);
        await delClientB.end().catch(() => undefined);
      }

      const orphanResultsB = await admin((c) =>
        c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2",
          [orgId, startFirstNote.noteId],
        ),
      );
      expect(orphanResultsB.rows[0]?.n).toBe(0);
      const cancelledRunB = await admin((c) =>
        c.query<{ status: string; error: string | null }>(
          "SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2",
          [orgId, startedRunId],
        ),
      );
      expect(cancelledRunB.rows[0]).toEqual({ status: "cancelled", error: "NOTE_REMOVED" });
      const auditB = await admin((c) =>
        c.query<{ command: string; detail: Record<string, unknown> }>(
          "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.vy.run_cancelled' AND target_id = $2",
          [orgId, startedRunId],
        ),
      );
      expect(auditB.rows).toEqual([
        {
          command: "notes.vy.run_cancelled",
          detail: {
            runId: startedRunId,
            noteId: startFirstNote.noteId,
            feature: "notes.todo_suggest",
            reason: "NOTE_REMOVED",
          },
        },
      ]);

      // Non-READ-COMMITTED isolation fails closed on both lock holders when rows are deleted, while empty DELETE stays a no-op.
      const isoNote = await notesRt.execute<{ noteId: string }>(
        "notes.note.create",
        { title: "Ghi chú kiểm tra mức cô lập", body: "Không được phép xóa dưới REPEATABLE READ.", visibility: "org" },
        { actor: asUser(users.owner), orgId },
      );
      await admin(async (c) => {
        await c.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await c.query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, randomUUID()]);
        await c.query("COMMIT");
      });
      await expect(
        admin(async (c) => {
          await c.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          try {
            await c.query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, isoNote.noteId]);
            await c.query("COMMIT");
          } catch (error) {
            await c.query("ROLLBACK");
            throw error;
          }
        }),
      ).rejects.toMatchObject({ code: "25001" });
      const stillLive = await admin((c) =>
        c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, isoNote.noteId]),
      );
      expect(stillLive.rows[0]?.n).toBe(1);
      await expect(
        notesDb.transaction().setIsolationLevel("repeatable read").execute((trx) => acquireNoteVyLock(trx, orgId)),
      ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });

      // Mixed-version rollout & rollback guard (#4725): simulate an older kernel binary inserting ai_run + member_vy_result
      // WITHOUT calling acquireNoteVyLock(); DB trigger note_member_vy_guard still prevents orphans & lock-order deadlocks.
      const oldStartedInTx = deferred<string>();
      const allowOldCommit = deferred<void>();
      const oldLockedSupersedeInTx = deferred<void>();
      const allowOldInsertAfterSupersede = deferred<void>();
      const oldKernelStartCmd = defineCommand({
        name: "kernel.test_invariant_old_note_vy_start",
        input: z.object({ noteId: z.string().uuid(), hold: z.boolean(), supersedeRunId: z.string().uuid().optional() }),
        risk: "R1",
        sideEffect: "internal",
        access: ["owner", "admin", "member"],
        handler: async (ctx, input): Promise<{ runId: string }> => {
          const memberUserId = ctx.actor.type === "user" ? ctx.actor.userId : "";
          const agentRow = await ctx.trx
            .selectFrom("ludy_kernel.agent")
            .select("id")
            .where("org_id", "=", ctx.orgId)
            .where("kind", "=", "member_vy")
            .where("member_user_id", "=", memberUserId)
            .executeTakeFirstOrThrow();
          if (input.supersedeRunId) {
            await ctx.trx
              .updateTable("ludy_kernel.ai_run")
              .set({ status: "cancelled", finished_at: ctx.now, error: "RUN_SUPERSEDED" })
              .where("org_id", "=", ctx.orgId)
              .where("id", "=", input.supersedeRunId)
              .execute();
            oldLockedSupersedeInTx.resolve();
            await allowOldInsertAfterSupersede.promise;
          }
          const run = await ctx.trx
            .insertInto("ludy_kernel.ai_run")
            .values({
              org_id: ctx.orgId,
              agent_id: agentRow.id,
              module: "notes",
              feature: "notes.summary",
              status: "running",
              tainted: true,
              started_at: ctx.now,
              expires_at: new Date(ctx.now.getTime() + 30 * 60_000),
            })
            .returning("id")
            .executeTakeFirstOrThrow();
          await ctx.trx
            .insertInto("ludy_kernel.member_vy_result")
            .values({
              org_id: ctx.orgId,
              member_user_id: memberUserId,
              run_id: run.id,
              feature: "notes.summary",
              subject_type: "notes.note",
              subject_id: input.noteId,
              status: "running",
              expires_at: new Date(ctx.now.getTime() + 30 * 86_400_000),
              created_at: ctx.now,
            })
            .execute();
          if (input.hold) {
            oldStartedInTx.resolve(run.id);
            await allowOldCommit.promise;
          }
          return { runId: run.id };
        },
      });
      const oldKernelPool = createDbPool({ connectionString: appUrl, max: 2 }, dbIds);
      try {
        const oldRt = new Runtime(createDb(oldKernelPool), { manifests: TEST_MANIFESTS }).register({
          commands: [...kernelCommands, ...notesCommands, oldKernelStartCmd],
          queries: [...kernelQueries({ inboundDomain: "in.test" }), ...notesQueries],
        });

        // Old-kernel C1a: old-kernel supersedes ai_run first (locking ai_run row) while DELETE acquires note_vy exclusive lock
        // and waits on that ai_run row; blocking note_member_vy_guard creates a 2-session lock cycle that PG resolves cleanly via deadlock detector (40P01) with zero orphans.
        const oldSupersededNote = await notesRt.execute<{ noteId: string }>(
          "notes.note.create",
          { title: "Ghi chú kiểm tra tránh deadlock kernel cũ", body: "Deadlock detector vẫn xử lý gọn khi kernel cũ đảo thứ tự khóa.", visibility: "org" },
          { actor: asUser(users.owner), orgId },
        );
        const { runId: oldPriorRunId } = await oldRt.execute<{ runId: string }>(
          "kernel.test_invariant_old_note_vy_start",
          { noteId: oldSupersededNote.noteId, hold: false },
          { actor: asUser(lockMember), orgId },
        );
        const delClientC1a = createDbClient({ connectionString: adminUrl }, dbIds);
        await delClientC1a.connect();
        let oldSupersedePromise: Promise<{ runId: string }> | null = null;
        let delPromiseC1a: Promise<unknown> | null = null;
        let throwIfOldSupersedeC1a: () => void = () => undefined;
        let throwIfDelC1a: () => void = () => undefined;
        try {
          const delPidC1a = (await delClientC1a.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]!.pid;
          oldSupersedePromise = oldRt.execute<{ runId: string }>(
            "kernel.test_invariant_old_note_vy_start",
            { noteId: oldSupersededNote.noteId, hold: false, supersedeRunId: oldPriorRunId },
            { actor: asUser(lockMember), orgId },
          );
          throwIfOldSupersedeC1a = observeRejection(oldSupersedePromise);
          await Promise.race([oldLockedSupersedeInTx.promise, oldSupersedePromise]);

          delPromiseC1a = delClientC1a.query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [
            orgId,
            oldSupersededNote.noteId,
          ]);
          throwIfDelC1a = observeRejection(delPromiseC1a);
          await vi.waitFor(
            async () => {
              throwIfOldSupersedeC1a();
              throwIfDelC1a();
              const blocked = await admin((c) =>
                c.query<{ pid: number }>(
                  `SELECT pid
                   FROM pg_catalog.pg_stat_activity
                   WHERE datname = current_database()
                     AND pid = $1
                     AND cardinality(pg_catalog.pg_blocking_pids(pid)) > 0`,
                  [delPidC1a],
                ),
              );
              expect(blocked.rows.length).toBeGreaterThan(0);
            },
            { timeout: 5_000, interval: 10 },
          );

          allowOldInsertAfterSupersede.resolve();
          const [supRes, delRes] = await Promise.allSettled([oldSupersedePromise, delPromiseC1a]);
          expect(supRes.status === "rejected" || delRes.status === "rejected", "PG breaks 2-session cycle without hanging").toBe(true);
          if (supRes.status === "rejected") {
            expect(supRes.reason).toMatchObject({ code: "RETRY", status: 409 });
            expect(delRes.status).toBe("fulfilled");
          } else {
            expect(delRes.status).toBe("rejected");
            if (delRes.status === "rejected") expect(delRes.reason).toMatchObject({ code: "40P01" });
          }
        } finally {
          allowOldInsertAfterSupersede.resolve();
          if (oldSupersedePromise) await oldSupersedePromise.catch(() => undefined);
          if (delPromiseC1a) await delPromiseC1a.catch(() => undefined);
          await delClientC1a.end().catch(() => undefined);
        }
        const liveNoteC1a = await admin((c) =>
          c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [
            orgId,
            oldSupersededNote.noteId,
          ]),
        );
        const orphanC1a = await admin((c) =>
          c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2", [
            orgId,
            oldSupersededNote.noteId,
          ]),
        );
        const priorRunRowC1a = await admin((c) =>
          c.query<{ status: string; error: string | null }>("SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2", [
            orgId,
            oldPriorRunId,
          ]),
        );
        if (liveNoteC1a.rows[0]?.n === 0) {
          expect(orphanC1a.rows[0]?.n).toBe(0);
          expect(priorRunRowC1a.rows[0]).toEqual({ status: "cancelled", error: "NOTE_REMOVED" });
          const auditPrior = await admin((c) =>
            c.query<{ command: string; detail: unknown }>(
              "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.vy.run_cancelled' AND target_id = $2",
              [orgId, oldPriorRunId],
            ),
          );
          expect(auditPrior.rows).toHaveLength(1);
          expect(auditPrior.rows[0]?.detail).toMatchObject({
            runId: oldPriorRunId,
            noteId: oldSupersededNote.noteId,
            feature: "notes.summary",
            reason: "NOTE_REMOVED",
          });
        } else {
          expect(priorRunRowC1a.rows[0]).toEqual({ status: "cancelled", error: "RUN_SUPERSEDED" });
        }
        // Clear any remaining running notes.summary run from C1a before C1b runs on the same member (#4725).
        await admin((c) =>
          c.query(
            `UPDATE ludy_kernel.ai_run
             SET status = 'cancelled', finished_at = pg_catalog.now(), error = 'TEST_CLEANUP'
             WHERE org_id = $1
               AND status = 'running'
               AND feature = 'notes.summary'
               AND agent_id IN (SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND member_user_id = $2)`,
            [orgId, lockMember],
          ),
        );

        // Old-kernel C1b: uncommitted DELETE blocks old-kernel insert on blocking note_vy advisory lock; committed DELETE maps P0002 NOTE_NOT_FOUND to 404.
        const oldDelNote = await notesRt.execute<{ noteId: string }>(
          "notes.note.create",
          { title: "Ghi chú kiểm tra kernel cũ xóa trước", body: "Trigger DB phải chặn.", visibility: "org" },
          { actor: asUser(users.owner), orgId },
        );
        const delClientC1b = createDbClient({ connectionString: adminUrl }, dbIds);
        await delClientC1b.connect();
        let oldStartSettledC1b = false;
        let oldStartPromiseC1b: Promise<unknown> | null = null;
        try {
          const delPidC1b = (await delClientC1b.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]!.pid;
          await delClientC1b.query("BEGIN");
          await delClientC1b.query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, oldDelNote.noteId]);

          oldStartPromiseC1b = oldRt.execute(
            "kernel.test_invariant_old_note_vy_start",
            { noteId: oldDelNote.noteId, hold: false },
            { actor: asUser(lockMember), orgId },
          );
          const throwIfOldStartC1b = observeRejection(oldStartPromiseC1b);
          void oldStartPromiseC1b.then(
            () => {
              oldStartSettledC1b = true;
            },
            () => {
              oldStartSettledC1b = true;
            },
          );

          await vi.waitFor(
            async () => {
              throwIfOldStartC1b();
              const blocked = await admin((c) =>
                c.query<{ pid: number }>(
                  `SELECT a.pid
                   FROM pg_catalog.pg_stat_activity AS a
                   JOIN pg_catalog.pg_locks AS l ON l.pid = a.pid
                   WHERE a.datname = current_database()
                     AND l.locktype = 'advisory'
                     AND NOT l.granted
                     AND $1 = ANY(pg_catalog.pg_blocking_pids(a.pid))`,
                  [delPidC1b],
                ),
              );
              expect(blocked.rows.length).toBeGreaterThan(0);
            },
            { timeout: 5_000, interval: 10 },
          );
          expect(oldStartSettledC1b, "old-kernel insert blocks on ludy.note_vy lock while DELETE is uncommitted").toBe(false);

          await delClientC1b.query("COMMIT");

          await expect(oldStartPromiseC1b).rejects.toMatchObject({ code: "NOTE_NOT_FOUND", status: 404 });
        } finally {
          await delClientC1b.query("ROLLBACK").catch(() => undefined);
          if (oldStartPromiseC1b) await oldStartPromiseC1b.catch(() => undefined);
          await delClientC1b.end().catch(() => undefined);
        }
        const orphanC1b = await admin((c) =>
          c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2", [
            orgId,
            oldDelNote.noteId,
          ]),
        );
        expect(orphanC1b.rows[0]?.n).toBe(0);

        // Old-kernel C2: old-kernel insert acquires shared lock in DB trigger first; DELETE blocks until commit then cancels & purges.
        const oldStartFirstNote = await notesRt.execute<{ noteId: string }>(
          "notes.note.create",
          { title: "Ghi chú kiểm tra kernel cũ chạy trước", body: "Trigger DB phải giữ khóa đến commit.", visibility: "org" },
          { actor: asUser(users.owner), orgId },
        );
        const delClientC2 = createDbClient({ connectionString: adminUrl }, dbIds);
        await delClientC2.connect();
        const oldHoldPromise = oldRt.execute<{ runId: string }>(
          "kernel.test_invariant_old_note_vy_start",
          { noteId: oldStartFirstNote.noteId, hold: true },
          { actor: asUser(lockMember), orgId },
        );
        const throwIfOldHoldC2 = observeRejection(oldHoldPromise);
        let oldDelSettled = false;
        let oldDelPromise: Promise<unknown> | null = null;
        let throwIfOldDelC2: () => void = () => undefined;
        let oldRunId = "";
        try {
          const delPidC2 = (await delClientC2.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]!.pid;
          oldRunId = await Promise.race([oldStartedInTx.promise, oldHoldPromise.then((r) => r.runId)]);

          oldDelPromise = delClientC2
            .query("DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2", [orgId, oldStartFirstNote.noteId])
            .finally(() => {
              oldDelSettled = true;
            });
          throwIfOldDelC2 = observeRejection(oldDelPromise);

          await vi.waitFor(
            async () => {
              throwIfOldHoldC2();
              throwIfOldDelC2();
              const blocked = await admin((c) =>
                c.query<{ pid: number }>(
                  `SELECT l.pid
                   FROM pg_catalog.pg_locks AS l
                   WHERE l.pid = $1
                     AND l.locktype = 'advisory'
                     AND NOT l.granted
                     AND cardinality(pg_catalog.pg_blocking_pids(l.pid)) > 0`,
                  [delPidC2],
                ),
              );
              expect(blocked.rows.length).toBeGreaterThan(0);
            },
            { timeout: 5_000, interval: 10 },
          );
          expect(oldDelSettled, "DELETE waits on shared lock taken by note_member_vy_guard").toBe(false);

          allowOldCommit.resolve();
          await expect(oldHoldPromise).resolves.toEqual({ runId: oldRunId });
          await oldDelPromise;
        } finally {
          allowOldCommit.resolve();
          await oldHoldPromise.catch(() => undefined);
          if (oldDelPromise) await oldDelPromise.catch(() => undefined);
          await delClientC2.end().catch(() => undefined);
        }
        const orphanC2 = await admin((c) =>
          c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2", [
            orgId,
            oldStartFirstNote.noteId,
          ]),
        );
        expect(orphanC2.rows[0]?.n).toBe(0);
        const cancelledOld = await admin((c) =>
          c.query<{ status: string; error: string | null }>("SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2", [
            orgId,
            oldRunId,
          ]),
        );
        expect(cancelledOld.rows[0]).toEqual({ status: "cancelled", error: "NOTE_REMOVED" });
      } finally {
        await oldKernelPool.end().catch(() => undefined);
      }
    } finally {
      await holdPool.end().catch(() => undefined);
      await notesPool.end().catch(() => undefined);
    }
  });
});
