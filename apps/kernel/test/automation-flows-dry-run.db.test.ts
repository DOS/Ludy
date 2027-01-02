// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for Ludy Flows dry-run sample loaders (#13486, Refs #13408, #13365):
//   - projects.task.created (project join, assignee position holder, org-level + entity scoping)
//   - crm.booking.scheduled (confirmed status only, fail-closed entity scope, no visitor PII in summary)
//   - finance.payment_collection.received (non-ignored webhook events, entity scoping, decimal conditions, no raw payload)
//   - cross-org isolation and admin-only access guard
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { FlowDryRunResult, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows dry-run sample loaders (#13486)', () => {
  const dbName = `ludy_test_flows_dryrun_13486_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;

  let ownerA = '';
  let memberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let entityA1 = '';
  let entityA2 = '';

  let projectId = '';
  let privateProjectId = '';
  let highTaskEntityA1 = '';
  let lowTaskOrgLevel = '';
  let taskEntityA2 = '';
  let privateTaskId = '';
  let subIssueTaskId = '';

  let eventTypeId = '';
  let personPartyId = '';
  let dealId = '';
  let confirmedBookingWithDeal = '';
  let confirmedBookingNoDeal = '';

  let intentA1Id = '';
  let webhookA1MatchedId = '';
  let webhookA1UnmatchedId = '';
  let webhookA2Id = '';
  let webhookA1IgnoredId = '';
  // Deterministic 128-char hex canary; longer than any UUID segment so substring checks cannot collide with random UUIDs.
  const sig = 'c0ffee0123456789'.repeat(8);

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';

    const pool = createDbPool({ connectionString: url.toString(), max: 6 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries, ...projectsQueries],
    });

    ownerA = await upsertIdentity(db, {
      issuer: 'flows-13486-test',
      subject: randomUUID(),
      email: 'owner-a@flows-13486.test',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(db, {
      issuer: 'flows-13486-test',
      subject: randomUUID(),
      email: 'member-a@flows-13486.test',
      name: 'Member A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'flows-13486-test',
      subject: randomUUID(),
      email: 'owner-b@flows-13486.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Dry Run Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Dry Run Org B'));

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
           VALUES ($1, 'Branch A2', false, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA, memberA],
      );

      // Position held by ownerA for task.assigneeUserId hydration.
      const positionId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id)
           VALUES ($1, 'Lead', 'projects', 'owner', $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      // Projects & tasks (org-visible, entity A1, entity A2, org-level NULL, and private project).
      projectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, owner_user_id, created_by)
           VALUES ($1, 'Delivery', false, 'org', $2, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      privateProjectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, owner_user_id, created_by)
           VALUES ($1, 'Private Exec', false, 'private', $2, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      const insertProjectTask = async (opts: {
        projId: string;
        title: string;
        status: string;
        priority: string;
        issueType: string;
        legalEntityId: string | null;
        assigneePosId: string | null;
      }): Promise<string> => {
        const taskId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (
               org_id, title, source, created_by_type, created_by_id, status, legal_entity_id, assignee_position_id
             ) VALUES ($1, $2, 'human', 'user', $3, $4, $5, $6) RETURNING id`,
            [orgA, opts.title, ownerA, opts.status, opts.legalEntityId, opts.assigneePosId],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, priority, issue_type, added_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orgA, opts.projId, taskId, opts.priority, opts.issueType, ownerA],
        );
        return taskId;
      };

      highTaskEntityA1 = await insertProjectTask({
        projId: projectId,
        title: 'Urgent bug A1',
        status: 'todo',
        priority: 'high',
        issueType: 'bug',
        legalEntityId: entityA1,
        assigneePosId: positionId,
      });
      lowTaskOrgLevel = await insertProjectTask({
        projId: projectId,
        title: 'Org level task',
        status: 'todo',
        priority: 'low',
        issueType: 'task',
        legalEntityId: null,
        assigneePosId: null,
      });
      taskEntityA2 = await insertProjectTask({
        projId: projectId,
        title: 'Branch A2 task',
        status: 'todo',
        priority: 'high',
        issueType: 'bug',
        legalEntityId: entityA2,
        assigneePosId: positionId,
      });
      privateTaskId = await insertProjectTask({
        projId: privateProjectId,
        title: 'Private task',
        status: 'todo',
        priority: 'high',
        issueType: 'task',
        legalEntityId: null,
        assigneePosId: null,
      });
      // Sub-issue (parent_project_task_id set) emits projects.task.sub_issue.created, not projects.task.created.
      const parentProjectTaskId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND task_id = $2`,
          [orgA, highTaskEntityA1],
        )
      ).rows[0]!.id;
      subIssueTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (
             org_id, title, source, created_by_type, created_by_id, status, legal_entity_id, assignee_position_id
           ) VALUES ($1, 'Sub-issue task', 'human', 'user', $2, 'todo', $3, $4) RETURNING id`,
          [orgA, ownerA, entityA1, positionId],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_projects.project_task (
           org_id, project_id, task_id, priority, issue_type, parent_project_task_id, added_by
         ) VALUES ($1, $2, $3, 'high', 'bug', $4, $5)`,
        [orgA, projectId, subIssueTaskId, parentProjectTaskId, ownerA],
      );
      // Standalone kernel task (not in project_task) must NOT be included in projects.task.created samples.
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, created_by_id, status)
         VALUES ($1, 'Standalone kernel task', 'human', 'user', $2, 'todo')`,
        [orgA, ownerA],
      );

      // CRM event type, party, deal, and bookings (confirmed with/without deal, plus pending/cancelled/refused).
      personPartyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name)
           VALUES ($1, 'person', 'Secret Visitor Name') RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;
      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 1) RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;
      const stageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Qualified', 'open', 1) RETURNING id`,
          [orgA, pipelineId],
        )
      ).rows[0]!.id;
      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Consult Deal', '10000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgA, personPartyId, stageId, ownerA],
        )
      ).rows[0]!.id;
      eventTypeId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by)
           VALUES ($1, 'intro-call', 'Intro Call', 30, $2, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      const makeCalEvent = async (startIso: string, endIso: string): Promise<string> =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, title, starts_at, ends_at, time_zone, kind, created_by)
             VALUES ($1, $2, 'Booking Hold', $3, $4, 'Asia/Ho_Chi_Minh', 'booking', $2) RETURNING id`,
            [orgA, ownerA, startIso, endIso],
          )
        ).rows[0]!.id;

      const cal1 = await makeCalEvent('2026-12-30T03:00:00Z', '2026-12-30T03:30:00Z');
      const cal2 = await makeCalEvent('2026-12-30T04:00:00Z', '2026-12-30T04:30:00Z');
      const cal3 = await makeCalEvent('2026-12-30T05:00:00Z', '2026-12-30T05:30:00Z');

      confirmedBookingWithDeal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.booking (
             org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id, deal_id,
             visitor_name, email, phone, note, time_zone
           ) VALUES (
             $1, $2, '2026-12-30T03:00:00Z', '2026-12-30T03:30:00Z', 'confirmed', $3, $4, $5,
             'Private Visitor', 'visitor@example.test', '+84901234567', 'Sensitive note', 'Asia/Ho_Chi_Minh'
           ) RETURNING id`,
          [orgA, eventTypeId, cal1, personPartyId, dealId],
        )
      ).rows[0]!.id;
      confirmedBookingNoDeal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.booking (
             org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id,
             visitor_name, email, time_zone
           ) VALUES (
             $1, $2, '2026-12-30T04:00:00Z', '2026-12-30T04:30:00Z', 'confirmed', $3, NULL,
             'No Deal Visitor', 'nodeal@example.test', 'Asia/Ho_Chi_Minh'
           ) RETURNING id`,
          [orgA, eventTypeId, cal2],
        )
      ).rows[0]!.id;
      // Non-confirmed bookings must be excluded from crm.booking.scheduled samples.
      await c.query(
        `INSERT INTO ludy_crm.booking (
           org_id, event_type_id, starts_at, ends_at, status, time_zone
         ) VALUES ($1, $2, '2026-12-30T06:00:00Z', '2026-12-30T06:30:00Z', 'pending', 'Asia/Ho_Chi_Minh')`,
        [orgA, eventTypeId],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking (
           org_id, event_type_id, starts_at, ends_at, status, refusal, time_zone
         ) VALUES ($1, $2, '2026-12-30T07:00:00Z', '2026-12-30T07:30:00Z', 'refused', 'taken', 'Asia/Ho_Chi_Minh')`,
        [orgA, eventTypeId],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking (
           org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, cancelled_at, time_zone
         ) VALUES ($1, $2, '2026-12-30T05:00:00Z', '2026-12-30T05:30:00Z', 'cancelled', $3, now(), 'Asia/Ho_Chi_Minh')`,
        [orgA, eventTypeId, cal3],
      );

      // Payment collection intents and webhook events (Entity A1 matched, Entity A1 unmatched, Entity A2, and ignored).
      intentA1Id = randomUUID();
      webhookA1MatchedId = randomUUID();
      webhookA1UnmatchedId = randomUUID();
      webhookA2Id = randomUUID();
      webhookA1IgnoredId = randomUUID();
      const proposalId = randomUUID();

      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent (
           org_id, id, provider, reference_kind, reference_id, party_id, amount, currency, status, paid_at, legal_entity_id
         ) VALUES ($1, $2, 'sandbox', 'invoice', $3, $4, '2500000', 'VND', 'paid', now(), $5)`,
        [orgA, intentA1Id, randomUUID(), personPartyId, entityA1],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_webhook_event (
           org_id, id, provider, external_tx_id, intent_id, account_number, amount, currency, paid_at,
           signature_sha512, raw_payload, processing_status, proposal_id, legal_entity_id
         ) VALUES
           ($1, $2, 'sandbox', 'tx-a1-matched', $3, '970400000001', '2500000', 'VND', now(), $4, '{"secret":"pii"}'::jsonb, 'matched', $5, $6),
           ($1, $7, 'sandbox', 'tx-a1-unmatched', NULL, '970400000002', '500000', 'VND', now(), $4, '{"secret":"pii"}'::jsonb, 'unmatched', NULL, $6),
           ($1, $8, 'sandbox', 'tx-a2-matched', NULL, '970400000003', '3500000', 'VND', now(), $4, '{"secret":"pii"}'::jsonb, 'matched', NULL, $9),
           ($1, $10, 'sandbox', 'tx-a1-ignored', NULL, '970400000004', '100000', 'VND', now(), $4, '{"secret":"pii"}'::jsonb, 'ignored', NULL, $6)`,
        [
          orgA,
          webhookA1MatchedId,
          intentA1Id,
          sig,
          proposalId,
          entityA1,
          webhookA1UnmatchedId,
          webhookA2Id,
          entityA2,
          webhookA1IgnoredId,
        ],
      );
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

  it('loads and evaluates projects.task.created samples with project visibility and entity scoping', async () => {
    const orgWide = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerEvent: 'projects.task.created',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'task.projectId', op: 'eq', value: projectId },
            { kind: 'rule', field: 'task.priority', op: 'eq', value: 'high' },
            { kind: 'rule', field: 'task.issueType', op: 'eq', value: 'bug' },
            { kind: 'rule', field: 'task.status', op: 'eq', value: 'todo' },
            { kind: 'rule', field: 'task.assigneeUserId', op: 'eq', value: ownerA },
          ],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    expect(orgWide.checked).toBe(4);
    expect(orgWide.matched).toBe(2);
    const ids = new Set(orgWide.samples.map((s) => s.recordId));
    expect(ids.has(highTaskEntityA1)).toBe(true);
    expect(ids.has(lowTaskOrgLevel)).toBe(true);
    expect(ids.has(taskEntityA2)).toBe(true);
    expect(ids.has(privateTaskId)).toBe(true);
    expect(ids.has(subIssueTaskId)).toBe(false);

    // Entity-scoped dry run includes entity A1 + org-level (NULL) tasks, excluding entity A2.
    const scoped = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerEvent: 'projects.task.created',
        legalEntityId: entityA1,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'task.priority', op: 'eq', value: 'high' }],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const scopedIds = new Set(scoped.samples.map((s) => s.recordId));
    expect(scopedIds.has(highTaskEntityA1)).toBe(true);
    expect(scopedIds.has(lowTaskOrgLevel)).toBe(true);
    expect(scopedIds.has(taskEntityA2)).toBe(false);
    expect(scoped.checked).toBe(3);
    expect(scoped.matched).toBe(2); // highTaskEntityA1 + privateTaskId (NULL entity)
  });

  it('loads and evaluates crm.booking.scheduled samples without visitor PII and fails closed on entity scope', async () => {
    const result = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerEvent: 'crm.booking.scheduled',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'booking.eventTypeId', op: 'eq', value: eventTypeId },
            { kind: 'rule', field: 'booking.hostUserId', op: 'eq', value: ownerA },
            { kind: 'rule', field: 'booking.hasDeal', op: 'eq', value: true },
            { kind: 'rule', field: 'party.id', op: 'eq', value: personPartyId },
            { kind: 'rule', field: 'party.kind', op: 'eq', value: 'person' },
          ],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    expect(result.checked).toBe(2);
    expect(result.matched).toBe(1);
    expect(new Set(result.samples.map((s) => s.recordId))).toEqual(
      new Set([confirmedBookingWithDeal, confirmedBookingNoDeal]),
    );
    for (const sample of result.samples) {
      const serialized = JSON.stringify(sample.summary);
      expect(serialized).not.toContain('Private Visitor');
      expect(serialized).not.toContain('visitor@example.test');
      expect(serialized).not.toContain('+84901234567');
      expect(serialized).not.toContain('Sensitive note');
    }

    // Bookings have no legal_entity_id, so entity-scoped dry runs fail closed.
    const scoped = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerEvent: 'crm.booking.scheduled',
        legalEntityId: entityA1,
        conditions: { combinator: 'and', rules: [] },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(scoped).toMatchObject({ checked: 0, matched: 0, samples: [] });
  });

  it('loads and evaluates finance.payment_collection.received samples with entity scope and no sensitive fields', async () => {
    const orgWide = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerEvent: 'finance.payment_collection.received',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'collection.intentId', op: 'eq', value: intentA1Id },
            { kind: 'rule', field: 'collection.amount', op: 'gte', value: '2000000' },
            { kind: 'rule', field: 'collection.currency', op: 'eq', value: 'VND' },
            { kind: 'rule', field: 'collection.provider', op: 'eq', value: 'sandbox' },
            { kind: 'rule', field: 'collection.hasExistingProposal', op: 'eq', value: true },
          ],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    expect(orgWide.checked).toBe(3);
    expect(orgWide.matched).toBe(1);
    const ids = new Set(orgWide.samples.map((s) => s.recordId));
    expect(ids.has(webhookA1MatchedId)).toBe(true);
    expect(ids.has(webhookA1UnmatchedId)).toBe(true);
    expect(ids.has(webhookA2Id)).toBe(true);
    expect(ids.has(webhookA1IgnoredId)).toBe(false);

    for (const sample of orgWide.samples) {
      const serialized = JSON.stringify(sample.summary);
      expect(serialized).not.toContain('970400000');
      expect(serialized).not.toContain('pii');
      expect(serialized).not.toContain(sig);
      expect(serialized).not.toContain(sig.slice(0, 16));
      expect(sample.summary).not.toHaveProperty('signature_sha512');
      expect(sample.summary).not.toHaveProperty('signatureSha512');
      expect(sample.summary).not.toHaveProperty('account_number');
      expect(sample.summary).not.toHaveProperty('accountNumber');
      expect(sample.summary).not.toHaveProperty('raw_payload');
      expect(sample.summary).not.toHaveProperty('rawPayload');
    }

    // Entity-scoped flow dry run restricts strictly to entity A1 events.
    const scopedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Entity A1 Payment Flow',
        triggerType: 'event',
        triggerEvent: 'finance.payment_collection.received',
        legalEntityId: entityA1,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'collection.legalEntityId', op: 'eq', value: entityA1 }],
        },
        steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const scoped = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: scopedFlow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(scoped.checked).toBe(2);
    expect(scoped.matched).toBe(2);
    expect(new Set(scoped.samples.map((s) => s.recordId))).toEqual(
      new Set([webhookA1MatchedId, webhookA1UnmatchedId]),
    );
  });

  it('enforces admin-only access and cross-org RLS isolation for all three triggers', async () => {
    for (const triggerEvent of [
      'projects.task.created',
      'crm.booking.scheduled',
      'finance.payment_collection.received',
    ] as const) {
      await expect(
        app.query(
          'kernel.flow.dry_run',
          { triggerEvent, conditions: { combinator: 'and', rules: [] } },
          { orgId: orgA, actor: asUser(memberA) },
        ),
      ).rejects.toMatchObject({ status: 403 });

      const otherOrg = await app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        { triggerEvent, conditions: { combinator: 'and', rules: [] } },
        { orgId: orgB, actor: asUser(ownerB) },
      );
      expect(otherOrg).toMatchObject({ triggerEvent, checked: 0, matched: 0, samples: [] });
    }
  });
});
