// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the server-side refusal of Vy invite drafts on HR contracts and meeting minutes (#8552 item 8):
// sign.ai.invite_draft_source refuses both confidential kinds with SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN (403) even
// for an owner who may read the envelope, and never reads the signer row for them; a standalone envelope still drafts.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import type { QueryContext } from '@ludy/kernel-runtime';
import { signAiInviteDraftSource } from '../src/queries.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000a10';
const OWNER_ID = '01900000-0000-7000-8000-000000000a11';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000a21';
const MEETING_ID = '01900000-0000-7000-8000-000000000a31';

type EnvelopeKind = 'standalone' | 'hr_contract' | 'meeting_minutes';

function createFakeTrx(kind: EnvelopeKind): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const text = compiled.sql;
      let rows: Array<Record<string, unknown>> = [];
      if (text.includes('global_kill_switch_on')) rows = [{ on: false }];
      else if (text.includes('"ludy_kernel"."tenant"')) rows = [{ name: 'Cong ty Minh Anh' }];
      else if (text.includes('can_access_meeting_minutes_envelope')) rows = [{ allowed: true }];
      else if (text.includes('"ludy_sign"."envelope"')) {
        rows = [
          {
            org_id: ORG_ID,
            id: ENVELOPE_ID,
            title: 'Hop dong bi mat',
            source_kind: kind,
            source_id: kind === 'meeting_minutes' ? MEETING_ID : null,
            created_by: OWNER_ID,
            status: 'draft',
            retained_org_visible: null,
            retained_reader_ids: null,
          },
        ];
      } else if (text.includes('"ludy_sign"."signer"')) {
        rows = [{ role_label: 'Doi tac', passcode_hash: null, passcode_hint: null }];
      }
      return { rows } as QueryResult<R>;
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => conn,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (inst) => new PostgresIntrospector(inst),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries };
}

function makeCtx(trx: Transaction<Database>, role: MemberRole = 'owner'): QueryContext {
  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user', userId: OWNER_ID, aal: 'aal1', sessionId: 'sess-w21' },
    role,
    query: async () => ({ status: 'not_installed', module: 'sign' }),
    reviserOf: () => null,
    agent: null,
    memberVy: null,
    installed: () => true,
    command: () => null,
    open: async () => '',
    openMany: async (items) => items.map(() => ''),
  };
}

describe('sign.ai.invite_draft_source confidential refusal (#8552 item 8)', () => {
  it.each(['hr_contract', 'meeting_minutes'] as const)(
    'refuses a %s envelope with SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN before reading any signer',
    async (kind) => {
      const { trx, queries } = createFakeTrx(kind);
      await expect(
        signAiInviteDraftSource.handler(makeCtx(trx), { envelopeId: ENVELOPE_ID }),
      ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN', status: 403 });
      expect(queries.some((q) => q.sql.includes('"ludy_sign"."signer"'))).toBe(false);
    },
  );

  it('still returns the draft source for a standalone envelope and for a title-only draft', async () => {
    const { trx } = createFakeTrx('standalone');
    const source = await signAiInviteDraftSource.handler(makeCtx(trx), { envelopeId: ENVELOPE_ID });
    expect(source.docTitle).toBe('Hop dong bi mat');
    expect(source.defaultRoleLabel).toBe('Doi tac');

    const { trx: titleOnlyTrx } = createFakeTrx('hr_contract');
    const titleOnly = await signAiInviteDraftSource.handler(makeCtx(titleOnlyTrx), {});
    expect(titleOnly.docTitle).toBeNull();
  });
});
