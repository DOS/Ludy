// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's actor (L4b-3, #6081, ADR-0052; the actor model is Option A on the issue): a `bot` facet on the recorder's own
// user actor, as `extension` and `mcp` are facets of it. The facet may reach ONE command, `meetings.bot.chunk`, and no query:
//   - the commands and queries that declare bot access are exactly that command and none (the catalog, walked);
//   - a command and a query that declare no bot access are refused for an actor with the facet, FORBIDDEN with rule 'bot_facet'.
// Step 1 of 2 (test only, this file): until the runtime knows the facet, an actor carrying one is an ordinary user actor, so the
// probes below are not refused; that state is accepted while the pending entry is current (the pending pattern of the RLS matrix
// and of no-idempotency.test.ts). The runtime change (step 2) makes the probes refuse; once the facet exists the refusals are
// required whatever the pending entry says, and step 3 removes the pending branch.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Database, Db } from '@ludy/db';
import { Runtime, defineCommand, defineQuery, type UserActor } from '@ludy/kernel-runtime';
import { loadConfig } from '../../src/config.ts';
import { moduleDefinitions } from '../../src/kernel.ts';

const config = loadConfig({
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
});
const { commands, queries } = moduleDefinitions(config);

const ORG = '01900000-0000-7000-8000-000000000001';
const USER_ID = '01900000-0000-7000-8000-0000000000aa';
const BOT_SESSION_ID = '01900000-0000-7000-8000-0000000000b1';
const MEETING_ID = '01900000-0000-7000-8000-0000000000c1';

// The one command the facet reaches. A name here is a reviewed decision of the Platform PO (the stand-in on #6081).
const BOT_COMMANDS = ['meetings.bot.chunk'] as const;
const BOT_QUERIES: readonly string[] = [];

const PLAIN: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };
const BOT: UserActor = { ...PLAIN, bot: { sessionId: BOT_SESSION_ID, meetingId: MEETING_ID } };

function fakeDb(role: string): Db {
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      const rows = /(?:crove|ludy)_kernel\.enter_(?:user_)?context\(/.test(query.sql)
        ? [{ role }]
        : /pg_attribute/.test(query.sql)
          ? [{ present: true }]
          : /"apps_off"/.test(query.sql)
            ? [{ apps_off: [] }]
            : [];
      return { rows: rows as R[] };
    },
    // oxlint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not supported');
    },
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

// Whether the runtime refused with the facet's rule; any other outcome (a result, or another refusal) is "not refused by the facet".
async function refusedByFacet(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown; details?: { rule?: unknown } };
    return e.code === 'FORBIDDEN' && e.status === 403 && e.details?.rule === 'bot_facet';
  }
}

describe('the meeting bot facet (L4b-3, #6081)', () => {
  it('is declared by exactly the bot chunk command and by no query', () => {
    // The declaration is a `bot` field on a command or query definition, like `extension` and `mcp` (step 2 adds it to the runtime types).
    const declaring = (def: object) => (def as { bot?: unknown }).bot !== undefined;
    const declaringCommands = (commands as ReadonlyArray<{ name: string }>).filter(declaring).map((c) => c.name).sort();
    const declaringQueries = (queries as ReadonlyArray<{ name: string }>).filter(declaring).map((q) => q.name).sort();
    // Before step 2 nothing declares it (the pending state); after it, exactly the reviewed list and no other command or query.
    expect(declaringCommands.filter((name) => !(BOT_COMMANDS as readonly string[]).includes(name))).toEqual([]);
    expect(declaringQueries.filter((name) => !BOT_QUERIES.includes(name))).toEqual([]);
    // Once the command exists it declares the facet: the list cannot name a command that is registered without it.
    const registered = new Set((commands as ReadonlyArray<{ name: string }>).map((c) => c.name));
    for (const name of BOT_COMMANDS) {
      if (registered.has(name)) expect(declaringCommands, `${name} is registered but does not declare bot access`).toContain(name);
    }
    // The bot command is never a bootstrap, system or proposal command: it runs for the recorder's own actor and writes sealed pieces only.
    for (const def of commands as ReadonlyArray<{ name: string; access?: unknown; bootstrap?: unknown }>) {
      if (!(BOT_COMMANDS as readonly string[]).includes(def.name)) continue;
      expect(def.bootstrap, def.name).toBeUndefined();
      expect(def.access, def.name).not.toBe('system');
      expect(def.access, def.name).not.toBe('proposal');
      expect(def.access, def.name).not.toBe('proposal_revision');
    }
  });

  it('refuses a command and a query that declare no bot access, for an actor with the facet', async () => {
    const runtime = new Runtime(fakeDb('owner'), { manifests: [] }).register({
      commands: [
        defineCommand({
          name: 'probe.bot.command',
          input: z.object({}),
          risk: 'R1',
          sideEffect: 'internal',
          access: ['owner'],
          handler: async () => ({ ran: true }),
        }),
      ],
      queries: [
        defineQuery({
          name: 'probe.bot.query',
          input: z.object({}),
          access: ['owner'],
          handler: async () => ({ ran: true }),
        }),
      ],
    });

    // The same probes for the same user without the facet are not refused by it: the facet is what refuses, not the probe.
    expect(await refusedByFacet(() => runtime.execute('probe.bot.command', {}, { actor: PLAIN, orgId: ORG }))).toBe(false);
    expect(await refusedByFacet(() => runtime.query('probe.bot.query', {}, { actor: PLAIN, orgId: ORG }))).toBe(false);

    const commandRefused = await refusedByFacet(() => runtime.execute('probe.bot.command', {}, { actor: BOT, orgId: ORG }));
    const queryRefused = await refusedByFacet(() => runtime.query('probe.bot.query', {}, { actor: BOT, orgId: ORG }));
    expect(commandRefused).toBe(true);
    expect(queryRefused).toBe(true);
  });
});
