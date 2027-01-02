// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 44-4 sign.vy_ops.dispatch obligations_and_milestones_pack (#14167):
// - Accurate aggregate counts, day buckets, and decimal.js currency-grouped totals across proposed
//   AI obligation proposals (status = 'proposed') and confirmed pending milestones (obligations_json).
// - Strictly excludes hr_contract, meeting_minutes, retained_org_visible = false (even when ownerA is in
//   retained_reader_ids), superseded, non-completed, and cross-org rows.
// - Zero leaked envelope UUIDs, titles, counterparty names, tax codes, or clause quote text.
// - Fails closed (403 FORBIDDEN) for member, viewer, branch-scoped member, MCP (company & member),
//   and agent (member_vy) callers.
// - Optional stageTasks: true creates exactly one generic zero-count/zero-ID/zero-title/zero-amount
//   task idempotently, mints zero signing tokens, and works with AI off.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SIGN_VY_OPS_DISPATCH_COMMAND,
  SIGN_VY_OPS_READINESS_QUERY,
  type SignVyOpsDispatchResult,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

suite('sign.vy_ops.dispatch obligations_and_milestones_pack DB integration (#14167)', () => {
  const dbName = `ludy_sign_vy_obl_14167_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let branchMemberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let companyGrantA = '';
  let memberGrantA = '';

  const secretTokens: string[] = [];

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy MCP', scopes: ['ludy.read'], kind: 'company' },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Member MCP', scopes: ['ludy.read'], kind: 'member' },
  });

  async function seedPdfFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_kernel.file (
         org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
       ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
       RETURNING id`,
      [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
    );
    return { id: res.rows[0]!.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, now() - interval '24 hours', $14, $15
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        isMinutes ? randomUUID() : null,
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        isCompleted ? new Date(Date.now() - 2 * 3_600_000) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedVnDateOffset(offsetDays: number): Promise<string> {
    const res = await adminPool!.query<{ d: string }>(
      `SELECT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $1::int)::text AS d`,
      [offsetDays],
    );
    return res.rows[0]!.d;
  }

  beforeAll(async () => {
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'obl-app-pw', ludy_worker: 'obl-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'obl-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'obl-worker-pw';

    adminPool = new pg.Pool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'owner-a@obl-14167.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'admin-a@obl-14167.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'member-a@obl-14167.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'viewer-a@obl-14167.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'branch-a@obl-14167.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-obl-14167',
      subject: randomUUID(),
      email: 'owner-b@obl-14167.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy Obl Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy Obl Org B'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'DN Branch', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
      [orgA, adminA, memberA, viewerA, branchMemberA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, branchMemberA, branchEntityA, ownerA],
    );

    await adminPool.query(
      `UPDATE ludy_kernel.tenant
       SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'meetings']::text[])),
           mcp_member_grants = true
       WHERE org_id = ANY($1::uuid[])`,
      [[orgA, orgB]],
    );

    companyGrantA = randomUUID();
    memberGrantA = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgA, companyGrantA, ownerA, `client-${companyGrantA}`, `oauth-${companyGrantA}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [orgA, memberGrantA, ownerA, `client-${memberGrantA}`, `oauth-${memberGrantA}`],
    );

    const fileA = await seedPdfFile(orgA, ownerA, 'std-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'std-b');

    const dMinus4 = await seedVnDateOffset(-4);
    const dPlus3 = await seedVnDateOffset(3);
    const dPlus10 = await seedVnDateOffset(10);
    const dPlus45 = await seedVnDateOffset(45);
    const dPlus120 = await seedVnDateOffset(120);

    // 1. Non-confidential proposed obligation (VND 12000000, 2 proposed milestones).
    const propEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-PROPOSED-TITLE-14167',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    secretTokens.push(propEnvId, 'SECRET-PROPOSED-TITLE-14167', 'SECRET-PROP-PARTY', 'SECRET-CLAUSE-ALPHA', '0312345678');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        propEnvId,
        JSON.stringify({
          counterpartyName: 'SECRET-PROP-PARTY',
          counterpartyTaxCode: '0312345678',
          contractValue: '12000000.50',
          currency: 'VND',
          citations: [{ field: 'contractValue', pageNumber: 1, quoteExcerpt: 'SECRET-CLAUSE-ALPHA' }],
          obligations: [
            { id: 'ai-1', title: 'SECRET-PROP-M1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'SECRET-CLAUSE-ALPHA' },
            { id: 'ai-2', title: 'SECRET-PROP-M2', dueDate: null, pageNumber: 2, quoteExcerpt: 'SECRET-CLAUSE-ALPHA' },
          ],
        }),
        ownerA,
      ],
    );

    // 2. Non-confidential confirmed obligation with pending milestones across day buckets (USD 500.25).
    const confEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-CONFIRMED-TITLE-14167',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    secretTokens.push(confEnvId, 'SECRET-CONFIRMED-TITLE-14167', 'SECRET-CONF-PARTY', 'SECRET-MILESTONE-TEXT');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'SECRET-CONF-PARTY', 500.25, 'USD', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        confEnvId,
        JSON.stringify([
          { id: 'm1', title: 'SECRET-MILESTONE-TEXT-1', dueDate: dMinus4, status: 'pending' },
          { id: 'm2', title: 'SECRET-MILESTONE-TEXT-2', dueDate: dPlus3, status: 'pending' },
          { id: 'm3', title: 'SECRET-MILESTONE-TEXT-3', dueDate: dPlus10, status: 'pending' },
          { id: 'm4', title: 'SECRET-MILESTONE-TEXT-4', dueDate: dPlus45, status: 'pending' },
          { id: 'm5', title: 'SECRET-MILESTONE-TEXT-5', dueDate: dPlus120, status: 'pending' },
          { id: 'm6', title: 'SECRET-MILESTONE-TEXT-6', dueDate: null, status: 'pending' },
          { id: 'm7', title: 'SECRET-MILESTONE-DONE', dueDate: dMinus4, status: 'completed' },
        ]),
        ownerA,
      ],
    );

    // 3. Confidential hr_contract proposed + confirmed rows (MUST be excluded).
    const hrEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'HR-CONFIDENTIAL-OBL-14167',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    secretTokens.push(hrEnvId, 'HR-CONFIDENTIAL-OBL-14167', 'HR-SALARY-999999', '999999');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, obligations_json, created_by
       ) VALUES ($1, $2, 'proposed', 999999, 'VND', $3::jsonb, '[]'::jsonb, $4)`,
      [
        orgA,
        hrEnvId,
        JSON.stringify({
          counterpartyName: 'HR-SALARY-999999',
          contractValue: '999999',
          currency: 'VND',
          obligations: [{ id: 'h1', title: 'HR-ITEM', pageNumber: 1, quoteExcerpt: 'HR-SALARY-999999' }],
        }),
        ownerA,
      ],
    );

    // 4. Confidential meeting_minutes with retained_org_visible = false (even though ownerA IS reader).
    const minEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'PRIVATE-MINUTES-OBL-14167',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    secretTokens.push(minEnvId, 'PRIVATE-MINUTES-OBL-14167', 'MIN-SECRET-777777', '777777');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 777777, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        minEnvId,
        JSON.stringify([{ id: 'mn1', title: 'MIN-SECRET-777777', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
      ],
    );

    // 5. Cross-org Org B proposed row (MUST never leak into Org A).
    const envOrgBId = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-OBL-14167',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileB,
    });
    secretTokens.push(envOrgBId, 'ORG-B-OBL-14167', 'ORG-B-PARTY-14167');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgB,
        envOrgBId,
        JSON.stringify({
          counterpartyName: 'ORG-B-PARTY-14167',
          contractValue: '888888',
          currency: 'VND',
          obligations: [{ id: 'b1', title: 'ORG-B-M1', pageNumber: 1, quoteExcerpt: 'ORG-B-QUOTE' }],
        }),
        ownerB,
      ],
    );

    // 6. Non-completed envelope (MUST be excluded).
    const sentEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SENT-NOT-COMPLETED-OBL-14167',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        sentEnvId,
        JSON.stringify({
          contractValue: '666666',
          currency: 'VND',
          obligations: [{ id: 's1', title: 'SENT-M1', pageNumber: 1, quoteExcerpt: 'SENT-QUOTE' }],
        }),
        ownerA,
      ],
    );

    // 7. Superseded obligation row on a completed envelope (MUST be excluded).
    const supersededEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SUPERSEDED-OBL-14167',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    secretTokens.push(supersededEnvId, 'SUPERSEDED-OBL-14167', '555555');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, superseded_by_envelope_id, superseded_at, created_by
       ) VALUES ($1, $2, 'confirmed', 555555, 'VND', $3::jsonb, $4, now(), $5, now(), $4)`,
      [
        orgA,
        supersededEnvId,
        JSON.stringify([{ id: 'sup1', title: 'SUPERSEDED-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
        confEnvId,
      ],
    );

    // 8. Dismissed obligation proposal (MUST be excluded).
    const dismissedEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'DISMISSED-OBL-14167',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    secretTokens.push(dismissedEnvId, 'DISMISSED-OBL-14167', '444444');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'dismissed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        dismissedEnvId,
        JSON.stringify({
          contractValue: '444444',
          currency: 'VND',
          obligations: [{ id: 'd1', title: 'DISMISSED-M1', pageNumber: 1, quoteExcerpt: 'DISMISSED-QUOTE' }],
        }),
        ownerA,
      ],
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('returns accurate non-confidential obligations_and_milestones_pack counts, day buckets, and decimal totals with zero leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toContain('obligations_and_milestones_pack');

    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res.ai).toBe('off');
    expect(res.autoSent).toBe(0);
    expect(res.autoSigned).toBe(0);
    expect(res.tokensMinted).toBe(0);
    expect(res.pack.kind).toBe('obligations_and_milestones_pack');
    if (res.pack.kind === 'obligations_and_milestones_pack') {
      expect(res.pack.counts).toEqual({
        pendingProposalsCount: 1,
        proposedMilestonesCount: 2,
        envelopesWithDueMilestonesCount: 1,
        overdueMilestonesCount: 1,
        dueSoon7dMilestonesCount: 1,
        dueInHorizonMilestonesCount: 2,
        undatedPendingMilestonesCount: 1,
      });
      expect(res.pack.dayBuckets).toEqual({
        overdue: 1,
        d0_7: 1,
        d8_14: 1,
        d15_30: 0,
        d31_90: 1,
        d91_plus: 1,
      });
      expect(res.pack.totalsByCurrency).toEqual([
        { currency: 'USD', proposedTotal: '0', dueMilestoneContractTotal: '500.25' },
        { currency: 'VND', proposedTotal: '12000000.5', dueMilestoneContractTotal: '0' },
      ]);
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('666666');
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, and agent callers', async () => {
    for (const actor of [
      browser(memberA),
      browser(viewerA),
      browser(branchMemberA),
      companyMcp(ownerA, companyGrantA),
      memberMcp(ownerA, memberGrantA),
    ]) {
      await expect(
        app.execute(
          SIGN_VY_OPS_DISPATCH_COMMAND,
          { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    const started = await worker.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerA, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId: orgA },
    );
    const vyRt = memberVyRuntime(worker, orgA, { agentId: started.agentId, runId: started.runId });
    await expect(
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'obligations_and_milestones_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-obl-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    expect(first.stagedTaskIds).toHaveLength(1);
    expect(second.stagedTaskIds).toEqual(first.stagedTaskIds);

    const taskRow = (
      await adminPool!.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgA, first.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).toBe('Review eSign operations pack (admin only)');
    for (const secret of secretTokens) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }

    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    expect(tokensAfter).toBe(tokensBefore);
  });

  it('fails closed with MODULE_OFF (404) when sign app is disabled', async () => {
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'obligations_and_milestones_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
