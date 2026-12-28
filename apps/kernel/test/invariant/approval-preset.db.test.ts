// The org's approval policy preset (issue #1402, plan §4.7) on a real PostgreSQL 17: the presets are read-only data
// rows; only an owner switches the preset, with fresh MFA, through the audited command, and never to the accountant
// preset while nobody holds the chief accountant role; any other write of the preset or its version is refused by the
// database; under the accountant preset only the chief accountant approves the ledger's proposals (P09), including a
// proposal raised before the switch; and the approval audit row names the rules, the org's preset and version, and the
// build it ran under.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; the run creates and drops its own database.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { approvalPolicies, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader'];
const suite = ADMIN ? describe : describe.skip;

type Actor = { type: 'user'; userId: string; aal: 'aal1' | 'aal2'; sessionId?: string; mfaAt?: number };

suite('approval policy presets on PostgreSQL (#1402)', () => {
  const dbName = `ludy_test_presets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  // The worker login role's runtime, where agents run.
  let worker: Runtime;
  let workerPool: pg.Pool;
  const clients: pg.Client[] = [];

  const asUser = (userId: string): Actor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): Actor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function connect(url: string): Promise<pg.Client> {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    clients.push(client);
    return client;
  }

  async function withAdmin<T>(fn: (admin: pg.Client) => Promise<T>): Promise<T> {
    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      return await fn(admin);
    } finally {
      await admin.end();
    }
  }

  // The sessions of this test's database that wait on a lock the session `pid` holds (#1943): a race test waits on its
  // own sessions this way, never on a session of another test that happens to wait on a lock of its own.
  async function blockedBy(pid: number): Promise<number[]> {
    const { rows } = await withAdmin((c) =>
      c.query<{ pid: number }>(
        `SELECT a.pid FROM pg_catalog.pg_stat_activity a
         WHERE a.datname = pg_catalog.current_database() AND $1::int = ANY (pg_catalog.pg_blocking_pids(a.pid))`,
        [pid],
      ),
    );
    return rows.map((r) => r.pid);
  }

  // Polls `probe` until it answers, at most 400 times, 25 ms apart (each probe opens its own admin connection).
  async function until<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const value = await probe();
      if (value !== undefined) return value;
      if (tries > 400) throw new Error(what);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const backendPid = async (c: pg.Client) => (await c.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid as number;

  // Runs fn as the API login role in the user's sealed context of the org, then commits (so deferred triggers run).
  async function committedInContext(userId: string, orgId: string, fn: (c: pg.Client) => Promise<void>): Promise<void> {
    const app = await connect(appUrl);
    await app.query('BEGIN');
    try {
      await app.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      await fn(app);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@presets.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Presets ${randomUUID().slice(0, 6)}`);
    const [admin, chief] = [await person('admin'), await person('chief')];
    await withAdmin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, admin, chief]));
    const exec = <T>(actor: Actor, command: string, input: unknown) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });
    const setPreset = (actor: Actor, preset: string) => exec<{ preset: string; version: number }>(actor, 'kernel.org.set_approval_preset', { preset });
    const policy = () =>
      withAdmin(
        async (c) =>
          (await c.query<{ preset: string; version: number }>('SELECT approval_preset AS preset, approval_policy_version AS version FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))
            .rows[0],
      );
    // An entry posted through the posting path as the API login role, and a proposal to reverse it raised by `requester`
    // (the owner unless given), who is then its author.
    const proposal = async (requester: string = owner) => {
      let entryId = '';
      await committedInContext(owner, orgId, async (app) => {
        const { rows } = await app.query<{ id: string }>(
          `SELECT ludy_finance.post_journal_entry('2026-10-01'::date, 'test', 'test', $1::uuid, $2::jsonb) AS id`,
          [
            randomUUID(),
            JSON.stringify([
              { line_no: 1, account_code: '6422', debit: '1000', credit: '0' },
              { line_no: 2, account_code: '1111', debit: '0', credit: '1000' },
            ]),
          ],
        );
        entryId = rows[0]?.id as string;
      });
      return (
        await exec<{ proposalId: string }>(asUser(requester), 'kernel.proposal.request', {
          command: 'finance.journal.reverse',
          input: { entryId, entryDate: '2026-10-15', reason: 'Ghi nhầm' },
        })
      ).proposalId;
    };
    const approve = (actor: Actor, id: string) => exec<{ journalEntryId: string }>(actor, 'kernel.proposal.approve', { id, revision: 1 });
    const snapshot = async (id: string) =>
      withAdmin(async (c) => (await c.query<{ e: string[] }>('SELECT eligible_approvers AS e FROM ludy_kernel.proposal WHERE id = $1', [id])).rows[0]?.e ?? []);
    const audit = async (command: string, targetOrDetail: string | null = null) =>
      withAdmin(
        async (c) =>
          (
            await c.query<{ detail: Record<string, unknown> }>(
              `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' AND ($3::uuid IS NULL OR target_id = $3::uuid)
               ORDER BY occurred_at DESC, id DESC LIMIT 1`,
              [orgId, command, targetOrDetail],
            )
          ).rows[0]?.detail,
      );
    return { orgId, owner, admin, chief, exec, setPreset, policy, proposal, approve, snapshot, audit };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('seeds the two presets as read-only data rows, starts every org on founder, and lets nobody call the guards', async () => {
    const o = await org();
    expect(await o.policy()).toEqual({ preset: 'founder', version: 1 });
    const { presets, writes, callers } = await withAdmin(async (c) => ({
      presets: (await c.query('SELECT key, ledger_chief_accountant_only AS chief FROM ludy_kernel.approval_preset ORDER BY key')).rows,
      writes: (
        await c.query<{ role: string; op: string }>(
          `SELECT r AS role, p AS op FROM unnest($1::text[]) r, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
           WHERE has_table_privilege(r, 'ludy_kernel.approval_preset', p) ORDER BY 1, 2`,
          [ROLES],
        )
      ).rows,
      callers: (
        await c.query<{ fn: string; role: string }>(
          `SELECT f AS fn, r AS role FROM unnest(ARRAY['ludy_kernel.tenant_approval_policy_guard()', 'ludy_kernel.tenant_approval_policy_requires_audit()']) f, unnest($1::text[]) r
           WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')`,
          [ROLES],
        )
      ).rows,
    }));
    expect(presets).toEqual([
      { key: 'accountant', chief: true },
      { key: 'founder', chief: false },
    ]);
    expect(writes).toEqual([]);
    expect(callers).toEqual([]);
  });

  it('lets only an owner switch the preset, with fresh MFA, audited, and never to accountant without a chief accountant', async () => {
    const o = await org();
    await expect(o.setPreset(asMfa(o.admin), 'accountant')).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(o.setPreset(asMfa(o.chief), 'accountant')).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(o.setPreset(asUser(o.owner), 'accountant')).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(o.setPreset(asMfa(o.owner), 'auditor')).rejects.toMatchObject({ code: 'UNKNOWN_PRESET', status: 422 });
    // Liveness: nobody could approve the ledger's proposals under accountant.
    await expect(o.setPreset(asMfa(o.owner), 'accountant')).rejects.toMatchObject({ code: 'NO_CHIEF_ACCOUNTANT', status: 422 });
    expect(await o.policy()).toEqual({ preset: 'founder', version: 1 });

    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.chief, roleKey: 'finance.chief_accountant', legalEntityId: null });
    await expect(o.setPreset(asMfa(o.owner), 'accountant')).resolves.toEqual({ preset: 'accountant', version: 2 });
    expect(await o.audit('kernel.org.set_approval_preset')).toMatchObject({ previous: 'founder', preset: 'accountant', version: 2 });
    // The same preset again changes nothing.
    await expect(o.setPreset(asMfa(o.owner), 'accountant')).resolves.toEqual({ preset: 'accountant', version: 2 });
    await expect(o.setPreset(asMfa(o.owner), 'founder')).resolves.toEqual({ preset: 'founder', version: 3 });
    expect(await o.policy()).toEqual({ preset: 'founder', version: 3 });
    // Every member reads it.
    await expect(rt.query('kernel.org.get', {}, { actor: asUser(o.chief), orgId: o.orgId })).resolves.toMatchObject({ approvalPreset: 'founder', approvalPolicyVersion: 3 });
  });

  it('refuses every other write of the preset or its version, in the database', async () => {
    const o = await org();
    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.chief, roleKey: 'finance.chief_accountant', legalEntityId: null });
    const write = (userId: string, sql: string) => committedInContext(userId, o.orgId, async (c) => void (await c.query(sql, [o.orgId])));
    // An admin, a member, an owner that skips the version or keeps it, and an owner without the command's audit row.
    await expect(write(o.admin, "UPDATE ludy_kernel.tenant SET approval_preset = 'accountant', approval_policy_version = 2 WHERE org_id = $1")).rejects.toMatchObject({
      message: 'APPROVAL_POLICY_FORBIDDEN',
    });
    await expect(write(o.chief, "UPDATE ludy_kernel.tenant SET approval_preset = 'accountant', approval_policy_version = 2 WHERE org_id = $1")).rejects.toMatchObject({
      message: 'APPROVAL_POLICY_FORBIDDEN',
    });
    await expect(write(o.owner, "UPDATE ludy_kernel.tenant SET approval_preset = 'accountant' WHERE org_id = $1")).rejects.toMatchObject({
      message: 'APPROVAL_POLICY_FORBIDDEN',
    });
    await expect(write(o.owner, 'UPDATE ludy_kernel.tenant SET approval_policy_version = 5 WHERE org_id = $1')).rejects.toMatchObject({
      message: 'APPROVAL_POLICY_FORBIDDEN',
    });
    await expect(write(o.owner, "UPDATE ludy_kernel.tenant SET approval_preset = 'accountant', approval_policy_version = 2 WHERE org_id = $1")).rejects.toMatchObject({
      message: 'APPROVAL_POLICY_UNAUDITED',
    });
    expect(await o.policy()).toEqual({ preset: 'founder', version: 1 });
  });

  it('under the accountant preset, lets only the chief accountant approve the ledger (P09), and records the policy it ran under', async () => {
    const o = await org();
    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.chief, roleKey: 'finance.chief_accountant', legalEntityId: null });
    // Raised under founder: the owner and the admin are in its snapshot.
    const before = await o.proposal();
    expect(await o.snapshot(before)).toEqual([o.owner, o.admin, o.chief].sort());
    await o.setPreset(asMfa(o.owner), 'accountant');

    // A proposal raised now names only the chief accountant.
    const after = await o.proposal();
    expect(await o.snapshot(after)).toEqual([o.chief]);
    await expect(o.approve(asMfa(o.admin), after)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE', status: 403 });
    await expect(o.approve(asMfa(o.owner), after)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE', status: 403 });
    // The switch applies to the earlier proposal at once: its snapshot is filtered by the preset in force.
    await expect(o.approve(asMfa(o.admin), before)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE', status: 403 });
    await expect(o.approve(asMfa(o.owner), before)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE', status: 403 });
    await expect(o.approve(asMfa(o.chief), after)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
    const approvedAudit = await o.audit('kernel.proposal.approve', after);
    expect(approvedAudit).toMatchObject({
      policy: { P12: 'pass', P10: 'pass' },
      org_policy: { preset: 'accountant', version: 2 },
      build: 'dev',
      eligible_approvers: 1,
    });
    // Pinned as a literal on purpose: every change to who approves what raises it and goes through the two-step route.
    // 10: the payment of a pay run's net pay or a remittance was given its approval policy (#2532). 11: a payroll posting or payment is verified from the run's totals, so a member chief accountant approves (#2751). 12: the posting of a stored marketplace settlement was given its approval policy (#2516). 13: the posting of a platform's payout was given its approval policy (#2516). 14: the clearing of a platform's waiting fees by its invoice was given its approval policy (#2516).  15: the payment of a supplier invoice to the supplier bank account was given its approval policy (#3699).
    // 16: the settlement of an approved supplier payment by its bank line was given its approval policy (#3700 S3c; two-step, finished by #3778).
    // 17: a resume, a raised budget and a longer schedule of a running ad were given their approval policy (#3835, ads W4; two-step, finished by the follow-up that pins 17 only).
    // 18: the proposal-only twins of the Engage commands were given their approval policy (#3863, Engage E4 part 1; two-step, finished by the follow-up that pins 18 only).
    // 19: the proposal-only twin that cancels a queued change of a running ad that would start or raise spend was given its approval policy (#4181; two-step, finished by the follow-up that pins 19 only).
    // 20: the proposal-only twin that creates a team task linked to a thread was given its approval policy (#4148; two-step, finished by the follow-up that pins 20 only).
    // 21: the proposal-only twin that books a meeting for a known contact was given its approval policy (#6576 landed on dev as 21, so #6441/#6535 takes 22).
    // 22: the proposal-only twin that sends an approved Email campaign is given its approval policy (#6441/#6535; two-step: accepts 20, 21 and 22 until #6535 lands, then its follow-up pins 22 only).
    // 23: the ads.autoboost.enable command is given its approval policy (#6511/#6537; two-step: accepts 20 to 23 until #6537 lands, then its follow-up pins 23 only).
    // 24: the proposal-only twin that records a customer's acceptance of a quote was given its approval policy (#6820; two-step, finished by this follow-up, which pins 24 only: every approval since 24 landed runs under 24, so the earlier versions of this two-step are folded in with it).
    // 25: the proposal-only twin that sends a one-off Zalo ZNS booking reminder from the org's approved template within the monthly cap was given its approval policy (#6829, landed in #6998).
    // 26: the proposal-only twin that creates a GHN shipment from a sales order with the quoted fee shown on the card was given its approval policy (#6823).
    // 27: the proposal-only twins that record sales order delivery (delivery only, no stock move or COD posting) or cancel a sales order were given their approval policy (#8176).
    // 28: the proposal-only twin that sends a one-off Zalo ZNS order notice from the org's approved template within the shared monthly VND cap was given its approval policy (#8178).
    // 29: the proposal-only twin that sends an approved Zalo OA follower broadcast within the owner-set monthly VND cap and per-OA cooldown was given its approval policy (#8182).
    // 30: the proposal-only twin that sends a fixed Zalo OA share-info card inside the active 48h free reply window (`kernel.conversation.request_info_approved`) was given its approval policy (#8183).
    // 31 (#8177, graduated): the pack-level proposal twin of the occasion campaign pack (`social.occasion.pack_apply_approved`).
    // 32 (#8185, graduated): the proposal-only twin that sends one rebook invite email for a no-show or cancelled booking once a person approves it (`crm.booking.rebook_invite_approved`).
    // 33 (#8207, graduated): the proposal-only twin that creates a booking event type (default 30-minute type for a one-person shop, hosted by the approving owner or admin) once a person approves it (`crm.event_type.create_approved`).
    // 34 (#8187, graduated): the proposal-only twin that sends a double opt-in invitation email for a chat contact once a person approves it (`email.contact.invite_approved`).
    // 35 (#8311, graduated): the proposal-only twin that fills a contact's missing email or phone from an Inbox thread once a person confirms it (`kernel.party.fill_contact_approved`).
    // 36 (#9795, graduated from step 0 #9801): the proposal-only twin that sends one fixed approved WhatsApp Business outbound template notice within the monthly VND cap and proven PDPL consent (`crm.whatsapp.template_send_approved`).
    // 37 (#9834, graduated from step 0 #9845): the proposal-only twin that suppresses an opted-out campaign reply sender (`email.reply.suppress_approved`).
    // 38 (#10763, graduated from step 0 #10767): the three Email MCP proposal-only twins that propose creating a draft drip sequence (`email.sequence.create_approved`), pausing an active sequence (`email.sequence.pause_approved`), or pausing a scheduled/sending campaign (`email.campaign.pause_approved`).
    // 39 (#11760, graduated from step 0b #11785): Accounting Partner Connect Slice 2 reconciliation proposal apply command (`finance.partner_reconciliation.apply`).
    // 40 (#11438, graduated from step 0 #11834): Finance staff advance refund approval (`finance.advance_request.refund_approve`).
    // 41 (#12121, graduated from step 0 #12139): the proposal-only twin that creates a direct Sales Order from an Inbox conversation (`crm.sales_order.create_direct_approved`).
    // 42 (#12122, graduated from step 0 #12140): the proposal-only twin for Dy to propose filling CRM custom field values on a contact, company, or deal (`crm.custom_field.fill_approved`).
    // 43 (#12304, Wave E2, graduated from Step 0 #12317): the worker-raised proposal command for Dy's recurring retainer renewal quote and check-in (`crm.retainer.renewal_approve`).
    // 44 (#12303, Wave E1, graduated from Step 0 #12323): the proposal-only twin for Dy to propose sending a Sales Order payment/tracking link reminder in Inbox (`crm.sales_order.send_payment_link_approved`).
    // 45 (#12388, Wave F2, graduated from Step 0 #12401): the proposal-only twin for Dy to propose sending a booking deposit payment reminder (`crm.booking.send_deposit_reminder_approved`).
    // 46 (#12504, Wave G1, graduated from Step 0 #12533): the proposal-only twin for Dy to propose confirming a pending self-service landing-page Sales Order (`crm.sales_order.confirm_approved`).
    // 47 (#12506, Wave G2, graduated from Step 0 #12528): the proposal-only twin for Dy to propose sending a prepaid service package renewal reminder/offer (`crm.service_pack.send_renewal_approved`).
    // 48 (#12628, Wave H2, graduated from Step 0 #12646): the proposal-only twin for Dy to propose sending a grounded waitlist seat-offer message (`crm.group_session.send_waitlist_offer_approved`).
    // 49 (#12629, Wave H3, graduated from Step 0 #12638): the proposal-only twin for Dy to propose sending a gift card or store credit expiry reminder (`crm.gift_card.send_expiry_reminder_approved`).
    // 50 (#12946): isolated Tingee supplier batch payout dispatch (`finance.disbursement_batch.approve_dispatch`).
    // 51 (#12847, Wave I3, graduated from Step 0 #12853): the proposal-only twin for Dy to propose sending a monthly CTV / KOC affiliate commission settlement summary email (`crm.affiliate.send_settlement_notice_approved`).
    // 52 (#12846, Wave I2, graduated from Step 0 #12856): the proposal-only twin for Dy to propose sending a grounded 1-to-1 birthday perk or consumable reorder reminder (`crm.lifecycle.send_reminder_approved`).
    // 53 (#12849, Wave I5, graduated from Step 0 #12884): the proposal-only twin for Dy to propose sending a back-in-stock email notice to an opted-in restock waitlist contact (`crm.restock_waitlist.send_notice_approved`).
    // 54 (#13108, Wave J1, graduated from Step 0 #13117): the proposal-only twin for Uy to propose pausing/resuming a degraded outbound Ad Conversions API destination or updating its conversion milestone triggers (`ads.conversion.destination_action_approved`).
    // 55 (#13209, Wave K4, Step 0): standing Uy Autopilot guardrail policy activation and parameter updates (`ads.autopilot.policy_activate`, owner/admin four-eyes + R3 step-up).
    // 56 (#13534, Ludy Flows Slice 2, Step 0): proposal-only twins for flow-staged sales/deposit e-invoice draft creation (`finance.einvoice_draft.create_approved`) and overdue payment reminder sending (`finance.payment_reminder.send_approved`).
    const registeredPolicies = approvalPolicies();
    expect(registeredPolicies.some((p) => p.command === 'kernel.zalo.broadcast_send_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'kernel.conversation.request_info_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'social.occasion.pack_apply_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.booking.rebook_invite_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.event_type.create_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'email.contact.invite_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'kernel.party.fill_contact_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.whatsapp.template_send_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'email.reply.suppress_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'email.sequence.create_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'email.sequence.pause_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'email.campaign.pause_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'finance.partner_reconciliation.apply')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'finance.advance_request.refund_approve')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.create_direct_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.custom_field.fill_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.retainer.renewal_approve')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.send_payment_link_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.booking.send_deposit_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.confirm_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.service_pack.send_renewal_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.group_session.send_waitlist_offer_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.gift_card.send_expiry_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'finance.disbursement_batch.approve_dispatch')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.affiliate.send_settlement_notice_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.lifecycle.send_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.restock_waitlist.send_notice_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'ads.conversion.destination_action_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'ads.autopilot.policy_activate')).toBe(true);
    const hasEinvoiceDraftPolicy = registeredPolicies.some((p) => p.command === 'finance.einvoice_draft.create_approved');
    const hasPaymentReminderPolicy = registeredPolicies.some((p) => p.command === 'finance.payment_reminder.send_approved');
    expect(hasEinvoiceDraftPolicy).toBe(hasPaymentReminderPolicy);
    const expectedPolicyVersion = 55 + Number(hasEinvoiceDraftPolicy);
    expect((approvedAudit as { policy_version?: unknown }).policy_version).toBe(expectedPolicyVersion);

    // Back on founder, the owner approves the earlier proposal again (it is in its snapshot), flagged with the version.
    await o.setPreset(asMfa(o.owner), 'founder');
    await expect(o.approve(asMfa(o.admin), before)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
    expect(await o.audit('kernel.proposal.approve', before)).toMatchObject({ org_policy: { preset: 'founder', version: 3 } });
  });

  it('under the accountant preset, never lets an author approve a ledger proposal, even as its only eligible approver (P10)', async () => {
    const o = await org();
    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.chief, roleKey: 'finance.chief_accountant', legalEntityId: null });
    // Under founder the chief accountant's own proposal needs another approver (owner and admin are eligible).
    const own = await o.proposal(o.chief);
    await expect(o.approve(asMfa(o.chief), own)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    // Under accountant the chief accountant is the only eligible approver, of this pending proposal and of a new one,
    // and still never approves their own: no sole-approver exception.
    await o.setPreset(asMfa(o.owner), 'accountant');
    await expect(o.approve(asMfa(o.chief), own)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    const fresh = await o.proposal(o.chief);
    expect(await o.snapshot(fresh)).toEqual([o.chief]);
    await expect(o.approve(asMfa(o.chief), fresh)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // An owner who makes themself chief accountant does not approve their own proposal either (no owner_override),
    // and another chief accountant does.
    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.owner, roleKey: 'finance.chief_accountant', legalEntityId: null });
    const owners = await o.proposal(o.owner);
    expect(await o.snapshot(owners)).toEqual([o.owner, o.chief].sort());
    await expect(o.approve(asMfa(o.owner), owners)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await expect(o.approve(asMfa(o.chief), owners)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
    expect(await o.audit('kernel.proposal.approve', owners)).toMatchObject({ policy: { P10: 'pass' }, self_approved: false });
    // The owner, now a holder, approves the chief accountant's proposal raised after the grant; the one raised before
    // (snapshot [chief]) waits, since an approver added later never joins a snapshot.
    const later = await o.proposal(o.chief);
    await expect(o.approve(asMfa(o.owner), later)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
    await expect(o.approve(asMfa(o.owner), fresh)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE' });
  });

  it('keeps the last chief accountant while on the accountant preset: no revoke, removal or demotion to viewer', async () => {
    const o = await org();
    const { assignmentId } = await o.exec<{ assignmentId: string }>(asMfa(o.owner), 'kernel.member.role.assign', {
      userId: o.chief,
      roleKey: 'finance.chief_accountant',
      legalEntityId: null,
    });
    await o.setPreset(asMfa(o.owner), 'accountant');
    await expect(o.exec(asMfa(o.owner), 'kernel.member.role.revoke', { assignmentId })).rejects.toMatchObject({ code: 'LAST_CHIEF_ACCOUNTANT', status: 409 });
    await expect(o.exec(asMfa(o.owner), 'kernel.member.change_role', { userId: o.chief, role: 'viewer' })).rejects.toMatchObject({ code: 'LAST_CHIEF_ACCOUNTANT' });
    await expect(o.exec(asMfa(o.owner), 'kernel.member.remove', { userId: o.chief })).rejects.toMatchObject({ code: 'LAST_CHIEF_ACCOUNTANT' });
    expect(await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_kernel.role_assignment WHERE id = $1', [assignmentId])).rowCount)).toBe(1);
    // Other changes of that member, and changes once someone else holds the role, go through.
    await expect(o.exec(asMfa(o.owner), 'kernel.member.change_role', { userId: o.chief, role: 'admin' })).resolves.toMatchObject({ role: 'admin' });
    const second = await o.exec<{ assignmentId: string }>(asMfa(o.owner), 'kernel.member.role.assign', {
      userId: o.owner,
      roleKey: 'finance.chief_accountant',
      legalEntityId: null,
    });
    await expect(o.exec(asMfa(o.owner), 'kernel.member.remove', { userId: o.chief })).resolves.toMatchObject({ userId: o.chief });
    await expect(o.exec(asMfa(o.owner), 'kernel.member.role.revoke', { assignmentId: second.assignmentId })).rejects.toMatchObject({ code: 'LAST_CHIEF_ACCOUNTANT' });
    // Back on founder, the role is an ordinary one again.
    await o.setPreset(asMfa(o.owner), 'founder');
    await expect(o.exec(asMfa(o.owner), 'kernel.member.role.revoke', { assignmentId: second.assignmentId })).resolves.toMatchObject({ assignmentId: second.assignmentId });
  });

  // #1933: a change made without an idempotency key holds nothing on the org's tenant row before its keep guard runs.
  // The guard used to read the preset (founder) before it locked and return at once, so a switch to the accountant
  // preset still counted the holder whose revoke was not committed yet, and both committed. The revoke here runs in a
  // session left open, as the owner, without an idempotency row, while the owner's switch runs through the command.
  it('never ends on the accountant preset without a chief accountant when a revoke without an idempotency key races the switch (#1933)', async () => {
    const o = await org();
    const { assignmentId } = await o.exec<{ assignmentId: string }>(asMfa(o.owner), 'kernel.member.role.assign', {
      userId: o.chief,
      roleKey: 'finance.chief_accountant',
      legalEntityId: null,
    });
    const remover = await connect(appUrl);
    const removerPid = await backendPid(remover);
    await remover.query('BEGIN');
    try {
      await remover.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
      // The last chief accountant's assignment is deleted, and not committed yet.
      await remover.query('SELECT * FROM ludy_kernel.role_assignment_revoke($1::uuid)', [assignmentId]);
      let settled = false;
      const switching = o.setPreset(asMfa(o.owner), 'accountant').then(
        (value) => {
          settled = true;
          return value;
        },
        (error: { code?: string }) => {
          settled = true;
          return error.code;
        },
      );
      // The switch finishes (the old guard held nothing), or waits behind the revoke: the session this test's remover
      // blocks is the switch, by its own pid, and no session of another test that waits on a lock of its own (#1943).
      await until('the switch neither finished nor waited', async () => (settled || (await blockedBy(removerPid)).length > 0 ? true : undefined));
      expect(settled).toBe(false);
      await remover.query('COMMIT');
      // Once the revoke committed, the switch counts no chief accountant.
      expect(await switching).toBe('NO_CHIEF_ACCOUNTANT');
    } finally {
      await remover.query('ROLLBACK').catch(() => {});
    }
    expect(await o.policy()).toEqual({ preset: 'founder', version: 1 });
    expect(await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_kernel.role_assignment WHERE id = $1', [assignmentId])).rowCount)).toBe(0);
  });

  // #1943: the other order. The switch locks the tenant row first and is held there: an admin session holds the activity
  // table, so the switch waits at its activity row with the tenant row locked and the accountant preset written. The
  // revoke, in a session of its own without an idempotency row, then waits in its keep guard for the switch's lock (the
  // member row and the assignment are not the switch's), and once the switch commits it reads the accountant preset and
  // refuses: the org keeps its chief accountant.
  it('refuses the revoke of the last chief accountant that waited for a switch to the accountant preset (#1943)', async () => {
    const o = await org();
    const { assignmentId } = await o.exec<{ assignmentId: string }>(asMfa(o.owner), 'kernel.member.role.assign', {
      userId: o.chief,
      roleKey: 'finance.chief_accountant',
      legalEntityId: null,
    });
    const hold = await connect(adminUrl);
    const holdPid = await backendPid(hold);
    const remover = await connect(appUrl);
    const removerPid = await backendPid(remover);
    await hold.query('BEGIN');
    await remover.query('BEGIN');
    try {
      await hold.query('LOCK TABLE ludy_kernel.activity IN EXCLUSIVE MODE');
      await remover.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
      const switching = o.setPreset(asMfa(o.owner), 'accountant');
      // Awaited below; on a run that fails before, its refusal is not reported a second time as unhandled.
      switching.catch(() => {});
      // The switch, by its own pid: the session the held activity table blocks.
      const switchPid = await until('the switch never reached its activity row', async () => (await blockedBy(holdPid))[0]);
      // It holds the tenant row: a lock that conflicts with its FOR UPDATE is refused at once.
      await expect(
        withAdmin((c) => c.query('SELECT 1 FROM ludy_kernel.tenant WHERE org_id = $1 FOR KEY SHARE NOWAIT', [o.orgId])),
      ).rejects.toMatchObject({ code: '55P03' });
      const revoking = remover.query('SELECT * FROM ludy_kernel.role_assignment_revoke($1::uuid)', [assignmentId]).then(
        () => 'revoked',
        (error: Error) => error.message,
      );
      // The revoke waits behind the switch, on the switch's own pid.
      await until('the revoke did not wait for the switch', async () => ((await blockedBy(switchPid)).includes(removerPid) ? true : undefined));
      await hold.query('COMMIT');
      await expect(switching).resolves.toMatchObject({ preset: 'accountant' });
      expect(await revoking).toBe('LAST_CHIEF_ACCOUNTANT');
    } finally {
      await hold.query('ROLLBACK').catch(() => {});
      await remover.query('ROLLBACK').catch(() => {});
    }
    expect(await o.policy()).toEqual({ preset: 'accountant', version: 2 });
    expect(await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_kernel.role_assignment WHERE id = $1', [assignmentId])).rowCount)).toBe(1);
  });

  it('refuses the switch to an AI agent', async () => {
    const o = await org();
    await o.exec(asMfa(o.owner), 'kernel.member.role.assign', { userId: o.chief, roleKey: 'finance.chief_accountant', legalEntityId: null });
    const { agentId, positionId } = await o.exec<{ agentId: string; positionId: string }>(asMfa(o.owner), 'kernel.agent.template.install', {
      templateKey: 'finance.chief_accountant',
      reportsTo: null,
    });
    await o.exec(asUser(o.owner), 'kernel.task.create', { title: 'Việc thử', assigneePositionId: positionId });
    const started = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId },
      { actor: { type: 'system', component: 'kernel.agent' }, orgId: o.orgId },
    );
    const agent: AgentActor = { type: 'agent', agentId, runId: started.runId as string };
    await expect(
      worker.execute('kernel.org.set_approval_preset', { preset: 'accountant' }, { actor: agent, orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await o.policy()).toEqual({ preset: 'founder', version: 1 });
  });
});
