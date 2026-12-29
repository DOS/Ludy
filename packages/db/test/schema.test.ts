// The Kysely types in src/schema.ts over the generated ones (issues #48, #266). These are type-level checks: `pnpm
// typecheck` enforces them, including every @ts-expect-error line; the test run only executes the empty expectTypeOf
// calls and compiles (never runs) the queries below.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { Generated, Insertable, Selectable, Updateable } from 'kysely';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as G from '../src/generated/database.ts';
import type { Database, McpCoworkerKey, MemberRole, Refine } from '../src/schema.ts';

describe('Database', () => {
  it('uses the refinements over the generated tables', () => {
    expectTypeOf<Selectable<Database['ludy_kernel.tenant']>['status']>().toEqualTypeOf<'active' | 'offboarding' | 'closed'>();
    // A column ludy_tenant may not write takes no value but undefined (G.NotGranted).
    expectTypeOf<Insertable<Database['ludy_finance.journal_entry']>['created_xact_id']>().toEqualTypeOf<undefined>();
    // A refinement keeps that: tenant_member.role is refined to MemberRole, and ludy_tenant may update but not insert it.
    expectTypeOf<Insertable<Database['ludy_kernel.tenant_member']>['role']>().toEqualTypeOf<undefined>();
    expectTypeOf<Updateable<Database['ludy_kernel.tenant_member']>['role']>().toEqualTypeOf<MemberRole | undefined>();
    // A refinement's never (accepted_at is written only by invite_accept()) becomes NotGranted as well.
    expectTypeOf<Insertable<Database['ludy_kernel.member_invite']>['accepted_at']>().toEqualTypeOf<undefined>();
    // Trigger-managed task.done_at and task.completed_by are readable but never inserted or updated directly by tenant code.
    expectTypeOf<Selectable<Database['ludy_kernel.task']>['done_at']>().toEqualTypeOf<Date | null>();
    expectTypeOf<Insertable<Database['ludy_kernel.task']>['done_at']>().toEqualTypeOf<undefined>();
    expectTypeOf<Updateable<Database['ludy_kernel.task']>['done_at']>().toEqualTypeOf<undefined>();
    expectTypeOf<Selectable<Database['ludy_kernel.task']>['completed_by']>().toEqualTypeOf<string | null>();
    expectTypeOf<Insertable<Database['ludy_kernel.task']>['completed_by']>().toEqualTypeOf<undefined>();
    expectTypeOf<Updateable<Database['ludy_kernel.task']>['completed_by']>().toEqualTypeOf<undefined>();
    // Trigger-stamped proposal.mcp_coworker is read-only for tenant code (#8725).
    expectTypeOf<Selectable<Database['ludy_kernel.proposal']>['mcp_coworker']>().toEqualTypeOf<McpCoworkerKey | null>();
    expectTypeOf<Insertable<Database['ludy_kernel.proposal']>['mcp_coworker']>().toEqualTypeOf<undefined>();
    expectTypeOf<Updateable<Database['ludy_kernel.proposal']>['mcp_coworker']>().toEqualTypeOf<undefined>();
    // A table without a refinement is the generated type as is.
    expectTypeOf<Database['ludy_kernel.idempotency_key']>().toEqualTypeOf<G.KernelIdempotencyKeyTable>();
    expectTypeOf<Selectable<Database['ludy_sign.template_document']>['inspect_status']>().toEqualTypeOf<'pending' | 'passed' | 'failed'>();
  });

  it('has no control-plane or definer-only table', () => {
    type ControlPlane = 'user_account' | 'auth_session' | 'inbound_address' | 'inbound_pending' | 'auth_email_send' | 'mcp_rate_limit';
    // Tables ludy_tenant cannot read: only definers or the worker reach them.
    type DefinerOnly =
      | 'credential'
      | 'context_key'
      | 'context_token_key'
      | 'auth_session_org'
      | 'inbound_drop'
      | 'outbox_pending'
      | 'refusal_tally'
      | 'worker_heartbeat'
      | 'prober_alert_state'
      | 'storage_gc_cursor';
    expectTypeOf<Extract<keyof Database, `ludy_kernel.${ControlPlane | DefinerOnly}`>>().toBeNever();
    expectTypeOf<Extract<keyof G.Database, `ludy_kernel.${ControlPlane | DefinerOnly}`>>().toBeNever();
  });

  it('refinements cannot contradict the database', () => {
    expectTypeOf<Refine<G.KernelPartyTable, { tax_code: string | null }>>().not.toBeNever();
    // @ts-expect-error not a column of the generated table
    expectTypeOf<Refine<G.KernelTenantTable, { no_such_column: string }>>().not.toBeNever();
    // @ts-expect-error the column is nullable in the database
    expectTypeOf<Refine<G.KernelPartyTable, { tax_code: string }>>().not.toBeNever();
    // @ts-expect-error the select type does not fit the database column
    expectTypeOf<Refine<G.KernelTenantTable, { name: number }>>().not.toBeNever();
    // @ts-expect-error a non-null column refined as nullable
    expectTypeOf<Refine<G.KernelTenantTable, { name: string | null }>>().not.toBeNever();
    // @ts-expect-error the column has no default in the database
    expectTypeOf<Refine<G.KernelTenantTable, { name: Generated<string> }>>().not.toBeNever();
    // A column a trigger assigns may be optional on insert when it is listed as such.
    expectTypeOf<Refine<G.KernelExtractionTable, { version: Generated<number> }, 'version'>>().not.toBeNever();
    // @ts-expect-error without the listing it may not
    expectTypeOf<Refine<G.KernelExtractionTable, { version: Generated<number> }>>().not.toBeNever();
  });

  // Write types follow ludy_tenant's privileges (issue #266): a forbidden write does not compile.
  it('rejects writes ludy_tenant may not make', () => {
    // outbox_event and the ledger: ludy_tenant may not insert or update a row (definers write them).
    // @ts-expect-error outbox_event has no column ludy_tenant may insert
    const outbox: Insertable<Database['ludy_kernel.outbox_event']> = { org_id: 'o', type: 'x', payload: '{}' };
    // @ts-expect-error journal entries are written only by ludy_finance.post_journal_entry()
    const entry: Insertable<Database['ludy_finance.journal_entry']> = { org_id: 'o', entry_date: '2026-01-01', description: 'd', source_type: 's', source_id: 'i' };
    // Append-only tables: insert yes, update no.
    const audit: Insertable<Database['ludy_kernel.audit_event']> = { org_id: 'o', actor_type: 'user', command: 'c', command_id: 'i', outcome: 'ok', input_sha256: 'h' };
    // @ts-expect-error audit_event is append-only
    const auditUpdate: Updateable<Database['ludy_kernel.audit_event']> = { outcome: 'denied' };
    // Column grants: tenant_member is never inserted by ludy_tenant and only its role is updated.
    // @ts-expect-error a member row is created by a definer, not inserted
    const member: Insertable<Database['ludy_kernel.tenant_member']> = { org_id: 'o', user_id: 'u', role: 'member' };
    const roleChange: Updateable<Database['ludy_kernel.tenant_member']> = { role: 'admin' };
    // @ts-expect-error user_id may not be updated
    const memberMove: Updateable<Database['ludy_kernel.tenant_member']> = { user_id: 'u' };
    // @ts-expect-error an extraction keeps its file; only the result columns are updated
    const extraction: Updateable<Database['ludy_kernel.extraction']> = { file_id: 'f' };
    // @ts-expect-error an invite's email is fixed; ludy_tenant updates only status, revoked_at and revoked_by
    const invite: Updateable<Database['ludy_kernel.member_invite']> = { email: 'a@b.c' };
    // A file row never changes (trigger file_guard): the refinement keeps the union and drops every update.
    expectTypeOf<Selectable<Database['ludy_kernel.file']>['source']>().toEqualTypeOf<
      'upload' | 'email' | 'social' | 'import' | 'meeting_audio' | 'meeting_video' | 'sign_document' | 'sign_sealed' | 'sign_certificate' | 'sign_attachment' | 'sign_deposit_qr' | 'sign_template_docx' | 'agreement' | 'expense_receipt' | 'hr_evidence' | 'user_avatar' | 'messenger_attachment'
    >();
    // @ts-expect-error ludy_tenant holds UPDATE on file only to lock the row
    const fileUpdate: Updateable<Database['ludy_kernel.file']> = { filename: 'renamed.pdf' };
    expect([outbox, entry, audit, auditUpdate, member, roleChange, memberMove, extraction, invite, fileUpdate]).toHaveLength(10);
  });

  it('rejects them in the query builder too', () => {
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const allowed = db.updateTable('ludy_kernel.file_upload').set({ used_at: new Date(0) }).where('id', '=', 'x').compile();
    expect(allowed.sql).toContain('update "ludy_kernel"."file_upload"');
    // @ts-expect-error a file upload is only ever marked used
    db.updateTable('ludy_kernel.file_upload').set({ max_bytes: '1' }).compile();
    // @ts-expect-error outbox events are written by definers only
    db.insertInto('ludy_kernel.outbox_event').values({ org_id: 'o', type: 'x', payload: '{}' }).compile();
    // @ts-expect-error purchase documents are append-only
    db.updateTable('ludy_finance.purchase_document').set({ total: '1' }).compile();
    // @ts-expect-error completed_by is trigger-managed; tenant updates are rejected
    db.updateTable('ludy_kernel.task').set({ completed_by: 'u' }).compile();
    // @ts-expect-error done_at is trigger-managed; tenant updates are rejected
    db.updateTable('ludy_kernel.task').set({ done_at: new Date(0) }).compile();
    // @ts-expect-error mcp_coworker is trigger-managed; tenant updates are rejected (#8725)
    db.updateTable('ludy_kernel.proposal').set({ mcp_coworker: 'sales' }).compile();
    const taskInsert = db
      .insertInto('ludy_kernel.task')
      .values({
        org_id: 'o',
        title: 't',
        description: null,
        assignee_position_id: null,
        parent_task_id: null,
        source: 'human',
        source_event_id: null,
        created_by_type: 'user',
        created_by_id: 'u',
        created_by_run: null,
        due: null,
        checkout_run_id: null,
        lock_expires_at: null,
        legal_entity_id: null,
      })
      .compile();
    expect(taskInsert.sql).toContain('insert into "ludy_kernel"."task"');
    // @ts-expect-error done_at is trigger-managed; tenant inserts are rejected
    db.insertInto('ludy_kernel.task').values({
      org_id: 'o',
      title: 't',
      description: null,
      assignee_position_id: null,
      parent_task_id: null,
      source: 'human',
      source_event_id: null,
      created_by_type: 'user',
      created_by_id: 'u',
      created_by_run: null,
      due: null,
      checkout_run_id: null,
      lock_expires_at: null,
      legal_entity_id: null,
      done_at: new Date(0),
    }).compile();
    // @ts-expect-error completed_by is trigger-managed; tenant inserts are rejected
    db.insertInto('ludy_kernel.task').values({
      org_id: 'o',
      title: 't',
      description: null,
      assignee_position_id: null,
      parent_task_id: null,
      source: 'human',
      source_event_id: null,
      created_by_type: 'user',
      created_by_id: 'u',
      created_by_run: null,
      due: null,
      checkout_run_id: null,
      lock_expires_at: null,
      legal_entity_id: null,
      completed_by: 'u',
    }).compile();
  });
});
