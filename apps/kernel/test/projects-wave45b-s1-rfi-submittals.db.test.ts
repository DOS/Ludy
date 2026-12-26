// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for Wave 45B Slice 1 (#13145):
// Project RFI & Submittal Register, Ball-in-Court Tracking, Append-Only Activity Log,
// and Client Portal Decision HTTP API.
// Covers:
//  - Full CRUD & lifecycle: create (auto RFI-001/SUB-002 with project-wide seq_no, custom ASCII code,
//    initial question entry, duplicate code 409, linked drawing/milestone/task validation & hydration)
//  - Update with optimistic concurrency (expectedUpdatedAt -> 409), decimal.js cost impact normalization,
//    stale cost_impact_currency clearing, decision-status rejection on update/handoff, and audit-safe
//    status_change entry + decision attribution reset when reopening a decided item
//  - Drawing & milestone delete 409 guards when linked to an RFI/submittal
//  - Ball-in-court handoff transitions, append-only handoff entries, and client sign-off reopening
//  - Append-only entries (question/clarification/response/internal_note), response decision recording
//    (returning ball to internal), internal_note forced portalVisible = false, and draft decision guard
//  - Close & void transitions (pre-transition status_change entry + immutable 409 on subsequent writes)
//  - Bounded list queries (<= 200), server-side filters (kind, status, ballInCourt, discipline,
//    overdueOnly, portalVisible, linkedDrawingId, search), and summary counters
//  - RBAC (member allowed, viewer 403, private-project & cross-org isolation)
//  - Client Portal v2 projection (`rfiSubmittals` hides draft/void/non-visible items and internal notes)
//    and POST /api/projects/portal/rfi-submittal/decide (x-portal-token header only, query token 400,
//    opaque 404 for hidden/draft/void, 403 when portalDecisionAllowed = false, optional OTP 401,
//    200 tainted portal_decision entry returning ball to internal, replay 409, and 429 rate limits)
//  - Offboarding export (omits external_actor_email_hash), PDPL erasure (redacts active RFI text while
//    preserving closed/void RFIs and append-only entries), and ludy_kernel.org_purge
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectDrawingCreateResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalRfiSubmittalDecideResult,
  type ProjectRfiSubmittalDetail,
  type ProjectRfiSubmittalEntryMutateResult,
  type ProjectRfiSubmittalListResult,
  type ProjectRfiSubmittalMutateResult,
} from '@ludy/kernel-contract';
import { contentGeneration, DomainError, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave45b-s1-rfi-submittals-0123456789';
const ISSUER = 'https://issuer.wave45b.test';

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

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function expectErrorCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    if (status !== undefined) {
      expect((err as DomainError).status).toBe(status);
    }
  }
}

suite('Wave 45B Slice 1: Project RFI & Submittal Register, Ball-in-Court Tracking & Client Portal Decision API (#13145)', () => {
  const dbName = `ludy_test_w45b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let siblingProjectId = '';
  let privateProjectId = '';
  let drawingId = '';
  let milestoneId = '';
  let taskId = '';

  const asUser = (who: Person): UserActor => ({ type: 'user', userId: who.id, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@w45b.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  async function createPortalLink(input: {
    targetOrgId?: string;
    actor?: Person;
    projectId: string;
    label: string;
    allowedEmails?: string[];
  }) {
    const token = randomBytes(32).toString('base64url');
    const created = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: input.projectId,
        label: input.label,
        tokenHash: tokenSha256(token),
        ...(input.allowedEmails ? { allowedEmails: input.allowedEmails } : {}),
      },
      { actor: asUser(input.actor ?? owner), orgId: input.targetOrgId ?? orgId, idempotencyKey: randomUUID() },
    );
    return { link: created.link, token };
  }

  function buildHttpApp(over?: {
    rfiSubmittalDecidesPerMin?: number;
    rfiSubmittalTokenDecidesPerMin?: number;
  }) {
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        otpRequest: new RateLimiter({ perMinute: 1000 }),
        emailOtpRequest: new RateLimiter({ perMinute: 1000 }),
        otpVerify: new RateLimiter({ perMinute: 1000 }),
        emailOtpVerify: new RateLimiter({ perMinute: 1000 }),
        feedback: new RateLimiter({ perMinute: 1000 }),
        rfiSubmittalDecides: new RateLimiter({ perMinute: over?.rfiSubmittalDecidesPerMin ?? 1000 }),
        rfiSubmittalTokenDecides: new RateLimiter({ perMinute: over?.rfiSubmittalTokenDecidesPerMin ?? 1000 }),
      },
    });
  }

  async function postRfiDecide(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      token?: string;
      query?: string;
      body: Record<string, unknown>;
      sessionHeader?: string;
      cookieHeader?: string;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (params.token !== undefined) headers[PORTAL_TOKEN_HEADER] = params.token;
    if (params.sessionHeader !== undefined) headers[PORTAL_SESSION_HEADER] = params.sessionHeader;
    if (params.cookieHeader !== undefined) headers.cookie = params.cookieHeader;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(`/api/projects/portal/rfi-submittal/decide${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params.body),
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w45b-app-pw', ludy_worker: 'w45b-worker-pw' });

    const login = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'w45b-app-pw');
    workerUrl = login('ludy_worker', 'w45b-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['full'],
    }).register(registry);

    workerRt = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['full'],
    })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store })] });

    app = buildHttpApp();

    owner = await createPerson('owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-org');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Wave 45B');
    orgId = createdOrg.orgId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
           ($1, $2, 'member'),
           ($1, $3, 'viewer'),
           ($1, $4, 'member')`,
        [orgId, member.id, viewer.id, outsider.id],
      ),
    );

    const otherOrg = await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 45B');
    otherOrgId = otherOrg.orgId;

    projectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Noi that Wave 45B', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    siblingProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Phu Wave 45B', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Rieng tu Wave 45B', visibility: 'private', memberUserIds: [owner.id, member.id] },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    drawingId = (
      await rt.execute<ProjectDrawingCreateResult>(
        'projects.drawing.create',
        {
          projectId,
          drawingNumber: 'A-101',
          title: 'Mat bang tang 1',
          discipline: 'architectural',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).drawing.id;

    milestoneId = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        { projectId, name: 'Moc chot vat lieu' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    taskId = (
      await rt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId, title: 'Chot mau gach lat san' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).taskId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('creates RFIs & submittals with auto/custom codes, linked references, optimistic updates, handoffs, entries, delete guards, and close/void immutability', async () => {
    // 1. Auto-numbered RFI with linked drawing, milestone, task, decimal cost impact, and initial question entry
    const rfi1 = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId,
          kind: 'rfi',
          title: 'Xac nhan cao do tran phong khach',
          description: 'Ban ve A-101 ghi 3.2m nhung ong gio MEP can 3.05m.',
          discipline: 'mep',
          specSection: '15810 - Ductwork',
          location: 'Tang 1 - Phong khach',
          priority: 'high',
          ballInCourt: 'client',
          assigneeUserId: member.id,
          dueOn: '2026-01-15',
          costImpactAmount: '1500000.5',
          costImpactCurrency: 'VND',
          scheduleImpactDays: 3,
          portalVisible: true,
          portalDecisionAllowed: true,
          drawingId,
          milestoneId,
          taskId,
          initialQuestionBody: 'Xin chu dau tu xac nhan cao do tran 3.05m hay giu 3.2m va doi tuyen ong gio.',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    expect(rfi1.seqNo).toBe(1);
    expect(rfi1.code).toBe('RFI-001');
    expect(rfi1.status).toBe('open');
    expect(rfi1.ballInCourt).toBe('client');
    expect(rfi1.costImpact).toBe(true);
    expect(rfi1.costImpactAmount).toBe('1500000.5000');
    expect(rfi1.costImpactCurrency).toBe('VND');
    expect(rfi1.scheduleImpactDays).toBe(3);
    expect(rfi1.drawingNumber).toBe('A-101');
    expect(rfi1.milestoneName).toBe('Moc chot vat lieu');
    expect(rfi1.taskTitle).toBe('Chot mau gach lat san');
    expect(rfi1.entryCount).toBe(1);

    // Linked drawing & milestone cannot be deleted while referenced by an RFI -> clean 409 domain errors
    await expectErrorCode(
      rt.execute(
        'projects.drawing.delete',
        { projectId, drawingId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_DRAWING_LINKED_TO_RFI',
      409,
    );
    await expectErrorCode(
      rt.execute(
        'projects.milestone.delete',
        { projectId, milestoneId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_MILESTONE_LINKED_TO_RFI',
      409,
    );

    // 2. Auto-numbered submittal allocates project-wide seq_no = 2 (SUB-002)
    const sub1 = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId,
          kind: 'submittal',
          title: 'Trinh mau da marble sanh chinh',
          discipline: 'interior',
          status: 'draft',
          ballInCourt: 'internal',
          portalVisible: false,
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(sub1.seqNo).toBe(2);
    expect(sub1.code).toBe('SUB-002');
    expect(sub1.status).toBe('draft');

    // 3. Duplicate code in same project -> 409 PROJECT_RFI_SUBMITTAL_CODE_TAKEN
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.create',
        {
          projectId,
          kind: 'rfi',
          code: 'rfi-001',
          title: 'Trung ma',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_CODE_TAKEN',
      409,
    );

    // 4. portalDecisionAllowed = true without portalVisible = true -> 422 VALIDATION
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.create',
        {
          projectId,
          kind: 'rfi',
          title: 'Khong bat portal visible',
          portalVisible: false,
          portalDecisionAllowed: true,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
      422,
    );

    // 5. Cross-project drawing link -> 404 PROJECT_DRAWING_NOT_FOUND
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.create',
        {
          projectId: siblingProjectId,
          kind: 'rfi',
          title: 'Lien ket ban ve cheo du an',
          drawingId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_DRAWING_NOT_FOUND',
      404,
    );

    // 6. Viewer cannot create -> 403 FORBIDDEN
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.create',
        { projectId, kind: 'rfi', title: 'Viewer create' },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // 7. Pull rfi1 back to internal before editing cost fields (portal-visible item with client is locked),
    // then test optimistic concurrency on update + decision status forbidden on update, and hand back to client
    const pulledBackRfi1 = (
      await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
        'projects.rfi_submittal.handoff',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          toBallInCourt: 'internal',
          note: 'Thu hoi ve noi bo de cap nhat chi phi du kien.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    const updatedRfi1 = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.update',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          expectedUpdatedAt: pulledBackRfi1.updatedAt,
          priority: 'urgent',
          costImpactAmount: '2000000',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(updatedRfi1.priority).toBe('urgent');
    expect(updatedRfi1.costImpactAmount).toBe('2000000.0000');

    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          expectedUpdatedAt: pulledBackRfi1.updatedAt,
          priority: 'low',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_STALE',
      409,
    );

    // Clearing costImpact clears stale costImpactCurrency cleanly
    const clearedCostRfi1 = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.update',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          costImpact: false,
          costImpactAmount: null,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(clearedCostRfi1.costImpact).toBe(false);
    expect(clearedCostRfi1.costImpactAmount).toBeNull();
    expect(clearedCostRfi1.costImpactCurrency).toBeNull();

    // Hand rfi1 back to client so downstream summary/filter checks see awaitingClient = 1
    await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
      'projects.rfi_submittal.handoff',
      {
        projectId,
        rfiSubmittalId: rfi1.id,
        toBallInCourt: 'client',
        note: 'Gui lai chu dau tu sau khi cap nhat chi phi.',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Update cannot directly forge decision status ('approved')
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          status: 'approved',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
      422,
    );

    // 8. Cannot record decision on draft submittal -> 409 PROJECT_RFI_SUBMITTAL_DRAFT_DECISION_FORBIDDEN
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.entry_add',
        {
          projectId,
          rfiSubmittalId: sub1.id,
          entryKind: 'response',
          decision: 'approved',
          body: 'Duyet nhap',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_DRAFT_DECISION_FORBIDDEN',
      409,
    );

    // 9. Handoff sub1 from draft/internal -> in_review/consultant appends handoff entry
    const handedOffSub1 = (
      await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
        'projects.rfi_submittal.handoff',
        {
          projectId,
          rfiSubmittalId: sub1.id,
          toBallInCourt: 'consultant',
          status: 'in_review',
          note: 'Gui tu van giam sat kiem tra chung chi CO/CQ.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(handedOffSub1.ballInCourt).toBe('consultant');
    expect(handedOffSub1.status).toBe('in_review');

    // 10. Internal note rejects portalVisible = true via strict Zod validation
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.entry_add',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          entryKind: 'internal_note',
          body: 'Khong duoc bat portalVisible tren internal note',
          portalVisible: true,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
      422,
    );

    const internalEntry = (
      await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
        'projects.rfi_submittal.entry_add',
        {
          projectId,
          rfiSubmittalId: rfi1.id,
          entryKind: 'internal_note',
          body: 'Chi phi noi bo thuc te thap hon 300k.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).entry;
    expect(internalEntry.portalVisible).toBe(false);
    expect(internalEntry.tainted).toBe(false);

    // 11. Off-portal decision via response entry sets status = approved_with_comments + returns ball to internal
    const decisionRes = await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
      'projects.rfi_submittal.entry_add',
      {
        projectId,
        rfiSubmittalId: sub1.id,
        entryKind: 'response',
        decision: 'approved_with_comments',
        body: 'Duyet mau da nhung yeu cau chong tham 2 lop.',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(decisionRes.item.status).toBe('approved_with_comments');
    expect(decisionRes.item.ballInCourt).toBe('internal');
    expect(decisionRes.item.decidedByUserId).toBe(owner.id);
    expect(decisionRes.item.decidedAt).not.toBeNull();
    expect(decisionRes.entry.decision).toBe('approved_with_comments');

    // 12. Close sub1 -> appends status_change entry, locks header & entry log permanently
    const closedSub1 = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.close',
        {
          projectId,
          rfiSubmittalId: sub1.id,
          note: 'Da chot ho so trinh duyet vat lieu.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(closedSub1.status).toBe('closed');
    expect(closedSub1.ballInCourt).toBe('closed');
    expect(closedSub1.closedAt).not.toBeNull();
    expect(closedSub1.closedBy).toBe(owner.id);

    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        { projectId, rfiSubmittalId: sub1.id, title: 'Sua sau khi dong' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
      409,
    );
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.entry_add',
        { projectId, rfiSubmittalId: sub1.id, entryKind: 'clarification', body: 'Them ghi chu sau khi dong' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
      409,
    );

    // 13. Void a separate RFI -> immutable 409 on subsequent handoff
    const voidTarget = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        { projectId, kind: 'rfi', title: 'RFI tao nham can huy' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    const voided = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.void',
        { projectId, rfiSubmittalId: voidTarget.id, reason: 'Trung voi RFI-001' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(voided.status).toBe('void');
    expect(voided.voidedAt).not.toBeNull();

    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.handoff',
        { projectId, rfiSubmittalId: voidTarget.id, toBallInCourt: 'design', note: 'Chuyen sau khi huy' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
      409,
    );

    // 14. List filters + summary counters + get detail
    const allList = await rt.query<ProjectRfiSubmittalListResult>(
      'projects.rfi_submittal.list',
      { projectId },
      { actor: asUser(viewer), orgId },
    );
    expect(allList.items.length).toBe(3);
    expect(allList.canWrite).toBe(false);
    expect(allList.summary.totalItems).toBe(3);
    expect(allList.summary.openRfis).toBe(1);
    expect(allList.summary.openSubmittals).toBe(0);
    expect(allList.summary.closedCount).toBe(1);
    expect(allList.summary.voidCount).toBe(1);
    expect(allList.summary.awaitingClient).toBe(1);
    expect(allList.summary.overdueCount).toBeGreaterThanOrEqual(1);

    const filteredByDrawing = await rt.query<ProjectRfiSubmittalListResult>(
      'projects.rfi_submittal.list',
      { projectId, linkedDrawingId: drawingId, ballInCourt: 'client', overdueOnly: true, search: 'cao do' },
      { actor: asUser(member), orgId },
    );
    expect(filteredByDrawing.canWrite).toBe(true);
    expect(filteredByDrawing.items.map((i) => i.id)).toEqual([rfi1.id]);

    const detail = await rt.query<ProjectRfiSubmittalDetail>(
      'projects.rfi_submittal.get',
      { projectId, rfiSubmittalId: sub1.id },
      { actor: asUser(member), orgId },
    );
    expect(detail.item.id).toBe(sub1.id);
    expect(detail.entries.map((e) => e.entryKind)).toEqual(['handoff', 'response', 'status_change']);

    // 15. Private project isolation: outsider (not a project member) sees 404
    const privRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        { projectId: privateProjectId, kind: 'rfi', title: 'RFI du an rieng tu' },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    await expectErrorCode(
      rt.query(
        'projects.rfi_submittal.get',
        { projectId: privateProjectId, rfiSubmittalId: privRfi.id },
        { actor: asUser(outsider), orgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );

    // 16. Cross-org isolation: other org owner cannot access projectId or rfi1
    await expectErrorCode(
      rt.query(
        'projects.rfi_submittal.get',
        { projectId, rfiSubmittalId: rfi1.id },
        { actor: asUser(otherOrgOwner), orgId: otherOrgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );
  });

  it('serves Client Portal v2 rfiSubmittals projection and enforces POST /api/projects/portal/rfi-submittal/decide security, OTP, and rate limits', async () => {
    const portalProjId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Portal RFI Wave 45B', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const { token } = await createPortalLink({ projectId: portalProjId, label: 'Cong khach hang RFI' });

    // Backward-compatible portal payload: omit rfiSubmittals key when there are zero visible items
    const emptyPortalView = await portalView(rt, { token });
    expect(emptyPortalView).not.toBeNull();
    if (!emptyPortalView || emptyPortalView.requiresEmailOtp !== false) {
      throw new Error('expected open portal view');
    }
    expect('rfiSubmittals' in emptyPortalView).toBe(false);

    // Eligible portal RFI (visible + sign-off allowed + open)
    const signableRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: portalProjId,
          kind: 'rfi',
          title: 'Duyet mau son mat tien',
          discipline: 'architectural',
          ballInCourt: 'client',
          portalVisible: true,
          portalDecisionAllowed: true,
          initialQuestionBody: 'Xin chon ma son A1 hoac A2.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    // Add an internal note on signableRfi -> MUST NOT appear on portal
    await rt.execute(
      'projects.rfi_submittal.entry_add',
      {
        projectId: portalProjId,
        rfiSubmittalId: signableRfi.id,
        entryKind: 'internal_note',
        body: 'BI MAT NOI BO KHONG HIEN THI PORTAL',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Read-only portal submittal (visible, sign-off NOT allowed)
    const readOnlySub = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: portalProjId,
          kind: 'submittal',
          title: 'Ho so chi xem',
          portalVisible: true,
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    // Hidden RFI (portalVisible = false) -> MUST NOT appear on portal
    const hiddenRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: portalProjId,
          kind: 'rfi',
          title: 'RFI noi bo bi an',
          portalVisible: false,
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    // Draft RFI (portalVisible = true, portalDecisionAllowed = false, status = draft) -> MUST NOT appear on portal
    const draftRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: portalProjId,
          kind: 'rfi',
          title: 'RFI nhap',
          status: 'draft',
          portalVisible: true,
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    // Portal v2 exposes only signableRfi & readOnlySub, hiding draft/hidden items and internal_note entries
    const viewV2 = await portalView(rt, { token });
    expect(viewV2).not.toBeNull();
    if (!viewV2 || viewV2.requiresEmailOtp !== false) throw new Error('expected open portal view');
    const portalRfis = viewV2.rfiSubmittals ?? [];
    expect(portalRfis.map((r) => r.id).sort()).toEqual([readOnlySub.id, signableRfi.id].sort());
    const projectedSignable = portalRfis.find((r) => r.id === signableRfi.id)!;
    expect(projectedSignable.entries.length).toBe(1);
    expect(projectedSignable.entries[0]?.body).toBe('Xin chon ma son A1 hoac A2.');
    expect(JSON.stringify(portalRfis)).not.toContain('BI MAT NOI BO');

    // Legacy v1 projection remains untouched
    const viewV1 = await portalViewLegacyV1(rt, { token });
    expect(viewV1).not.toBeNull();
    expect(viewV1 && 'rfiSubmittals' in viewV1).toBe(false);

    // Query-string token -> 400 PORTAL_QUERY_TOKEN_FORBIDDEN; missing header -> opaque 404
    const queryTokenRes = await postRfiDecide(app, {
      query: `?token=${token}`,
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: signableRfi.updatedAt,
      },
    });
    expect(queryTokenRes.status).toBe(400);
    expect(((await queryTokenRes.json()) as { code: string }).code).toBe('PORTAL_QUERY_TOKEN_FORBIDDEN');

    // Editing substantive content while item is with client on portal is blocked regardless of portalDecisionAllowed
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          description: 'Doi noi dung khi khach dang cho duyet',
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
      409,
    );
    // Turning off portalDecisionAllowed alone does not unlock substantive edits while ball is still with client
    const toggledOff = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          portalDecisionAllowed: false,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          description: 'Co tinh sua sau khi tat portalDecisionAllowed',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
      409,
    );
    // Re-enable sign-off for client decision tests below
    const signableReady = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          portalDecisionAllowed: true,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(signableReady.updatedAt).not.toBe(toggledOff.updatedAt);

    // Stale expectedUpdatedAt (older than current signableReady.updatedAt) -> 409 PROJECT_RFI_SUBMITTAL_STALE
    const staleRes = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: signableRfi.updatedAt,
      },
    });
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { code: string }).code).toBe('PROJECT_RFI_SUBMITTAL_STALE');

    const missingHeaderRes = await postRfiDecide(app, {
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: signableReady.updatedAt,
      },
    });
    expect(missingHeaderRes.status).toBe(404);

    // Hidden & draft items -> opaque 404
    const hiddenRes = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: hiddenRfi.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: hiddenRfi.updatedAt,
      },
    });
    expect(hiddenRes.status).toBe(404);

    const draftRes = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: draftRfi.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: draftRfi.updatedAt,
      },
    });
    expect(draftRes.status).toBe(404);

    // Read-only item (portalDecisionAllowed = false) -> 403 PROJECT_RFI_SUBMITTAL_PORTAL_DECISION_FORBIDDEN
    const readOnlyRes = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: readOnlySub.id,
        decision: 'approved',
        externalActorName: 'Khach Hang A',
        expectedUpdatedAt: readOnlySub.updatedAt,
      },
    });
    expect(readOnlyRes.status).toBe(403);
    expect(((await readOnlyRes.json()) as { code: string }).code).toBe('PROJECT_RFI_SUBMITTAL_PORTAL_DECISION_FORBIDDEN');

    // Valid client decision: revise_resubmit -> 200 OK, tainted = true, ball returns to internal
    const decideRes1 = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'revise_resubmit',
        externalActorName: 'Nguyen Chu Dau Tu',
        note: 'Can mau son toi hon 1 tong.',
        expectedUpdatedAt: signableReady.updatedAt,
      },
    });
    expect(decideRes1.status).toBe(200);
    expect(decideRes1.headers.get('cache-control')).toContain('no-store');
    expect(decideRes1.headers.get('referrer-policy')).toBe('no-referrer');
    const decideJson1 = (await decideRes1.json()) as ProjectPortalRfiSubmittalDecideResult;
    expect(decideJson1.rfiSubmittal.status).toBe('revise_resubmit');
    expect(decideJson1.rfiSubmittal.ballInCourt).toBe('internal');
    expect(decideJson1.rfiSubmittal.decidedByName).toBe('Nguyen Chu Dau Tu');
    expect(decideJson1.entry.entryKind).toBe('portal_decision');
    expect(decideJson1.entry.decision).toBe('revise_resubmit');
    expect(decideJson1.entry.tainted).toBe(true);
    expect(decideJson1.entry.externalActorName).toBe('Nguyen Chu Dau Tu');

    // Replay client decision while already decided -> 409 PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED
    const replayRes = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'approved',
        externalActorName: 'Nguyen Chu Dau Tu',
        expectedUpdatedAt: decideJson1.rfiSubmittal.updatedAt,
      },
    });
    expect(replayRes.status).toBe(409);
    expect(((await replayRes.json()) as { code: string }).code).toBe('PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED');

    // Staff cannot overwrite client's revise_resubmit directly to approved via handoff or entry_add
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.handoff',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          toBallInCourt: 'internal',
          status: 'approved',
          note: 'Co tinh ghi de duyet',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
      422,
    );
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.entry_add',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          entryKind: 'response',
          decision: 'approved',
          body: 'Co tinh ghi de quyet dinh bang entry_add',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED',
      409,
    );

    // Staff re-hands off back to client after revising -> clears decision attribution and unlocks next client round
    const reopened = (
      await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
        'projects.rfi_submittal.handoff',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          toBallInCourt: 'client',
          status: 'in_review',
          note: 'Da cap nhat bang mau son toi hon 1 tong, moi chu dau tu duyet lai.',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(reopened.status).toBe('in_review');
    expect(reopened.decidedAt).toBeNull();
    expect(reopened.decidedByName).toBeNull();
    expect(reopened.ballInCourt).toBe('client');

    const decideRes2 = await postRfiDecide(app, {
      token,
      body: {
        rfiSubmittalId: signableRfi.id,
        decision: 'approved',
        externalActorName: 'Nguyen Chu Dau Tu',
        note: 'Dong y mau son moi.',
        expectedUpdatedAt: reopened.updatedAt,
      },
    });
    expect(decideRes2.status).toBe(200);
    const decideJson2 = (await decideRes2.json()) as ProjectPortalRfiSubmittalDecideResult;
    expect(decideJson2.rfiSubmittal.status).toBe('approved');
    expect(decideJson2.rfiSubmittal.ballInCourt).toBe('internal');

    // Editing substantive fields on an approved item without reopening is blocked with 409 ALREADY_DECIDED
    await expectErrorCode(
      rt.execute(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          description: 'Sua noi dung sau khi khach da duyet ma khong mo lai',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED',
      409,
    );

    // Moving a decided item back to open via update clears decided_* fields and appends a status_change entry
    const reopenedViaUpdate = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.update',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          status: 'open',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(reopenedViaUpdate.status).toBe('open');
    expect(reopenedViaUpdate.decidedAt).toBeNull();
    expect(reopenedViaUpdate.decidedByName).toBeNull();
    const afterUpdateDetail = await rt.query<ProjectRfiSubmittalDetail>(
      'projects.rfi_submittal.get',
      { projectId: portalProjId, rfiSubmittalId: signableRfi.id },
      { actor: asUser(owner), orgId },
    );
    expect(afterUpdateDetail.entries.at(-1)?.entryKind).toBe('status_change');

    // Staff member with no displayName deciding a portal-visible RFI NEVER leaks email to Client Portal
    const namelessEmail = `nameless-staff-${randomUUID().slice(0, 8)}@w45b.test`;
    const namelessId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: namelessEmail,
      name: null,
    });
    const namelessMember: Person = { id: namelessId, subject: '', email: namelessEmail };
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`,
        [orgId, namelessMember.id],
      );
      await c.query(`UPDATE ludy_kernel.user_account SET display_name = NULL WHERE id = $1`, [namelessMember.id]);
    });
    const staffDecided = (
      await rt.execute<ProjectRfiSubmittalEntryMutateResult>(
        'projects.rfi_submittal.entry_add',
        {
          projectId: portalProjId,
          rfiSubmittalId: signableRfi.id,
          entryKind: 'response',
          decision: 'approved',
          body: 'Duyet noi bo boi thanh vien khong co display name',
        },
        { actor: asUser(namelessMember), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    expect(staffDecided.decidedByName).toBe('Thành viên dự án');
    expect(staffDecided.decidedByName).not.toContain('@');
    const portalAfterStaffDecision = await portalView(rt, { token });
    expect(portalAfterStaffDecision).not.toBeNull();
    expect(JSON.stringify(portalAfterStaffDecision)).not.toContain(namelessEmail);

    // OTP-protected portal link: unverified client gets 401 PORTAL_OTP_REQUIRED
    const { token: otpToken } = await createPortalLink({
      projectId: portalProjId,
      label: 'Cong OTP RFI',
      allowedEmails: ['client@example.test'],
    });
    const otpRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: portalProjId,
          kind: 'rfi',
          title: 'RFI yeu cau OTP',
          portalVisible: true,
          portalDecisionAllowed: true,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    const otpMissingRes = await postRfiDecide(app, {
      token: otpToken,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Khach OTP',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(otpMissingRes.status).toBe(401);
    expect(((await otpMissingRes.json()) as { code: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // Per-token-hash 429 rate limit fires BEFORE body parsing
    const strictApp = buildHttpApp({ rfiSubmittalDecidesPerMin: 2, rfiSubmittalTokenDecidesPerMin: 1 });
    const rl1 = await postRfiDecide(strictApp, {
      token,
      ip: '198.51.100.77',
      body: {
        rfiSubmittalId: readOnlySub.id,
        decision: 'approved',
        externalActorName: 'Rate Test',
        expectedUpdatedAt: readOnlySub.updatedAt,
      },
    });
    expect(rl1.status).toBe(403);
    const rl2 = await postRfiDecide(strictApp, {
      token,
      ip: '198.51.100.78',
      body: {
        rfiSubmittalId: readOnlySub.id,
        decision: 'approved',
        externalActorName: 'Rate Test',
        expectedUpdatedAt: readOnlySub.updatedAt,
      },
    });
    expect(rl2.status).toBe(429);
    expect(((await rl2.json()) as { code: string }).code).toBe('RATE_LIMITED');
  });

  it('supports offboarding export (omitting external_actor_email_hash), PDPL erasure (skipping closed/void), and org_purge', async () => {
    const pdplEmail = 'pdpl-rfi-client@example.test';
    const activeRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: privateProjectId,
          kind: 'rfi',
          title: `RFI cho ${pdplEmail}`,
          description: `Chi tiet lien he ${pdplEmail}`,
          specSection: `Sec ${pdplEmail}`,
          location: `Tang 2 ${pdplEmail}`,
          initialQuestionBody: `Cau hoi gui ${pdplEmail}`,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;

    const closedRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: privateProjectId,
          kind: 'submittal',
          title: `Ho so da dong ${pdplEmail}`,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    await rt.execute(
      'projects.rfi_submittal.close',
      { projectId: privateProjectId, rfiSubmittalId: closedRfi.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Offboarding export includes project_rfi_submittal & project_rfi_submittal_entry and omits external_actor_email_hash
    const exportedRfis: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_rfi_submittal' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedRfis.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedRfis.some((r) => r.id === activeRfi.id)).toBe(true);

    const exportedEntries: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_rfi_submittal_entry' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedEntries.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const matchingEntry = exportedEntries.find((e) => e.rfi_submittal_id === activeRfi.id);
    expect(matchingEntry).toBeDefined();
    expect('external_actor_email_hash' in matchingEntry!).toBe(false);

    // PDPL erasure redacts active RFI text cleanly without tripping closed immutability trigger
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await admin(async (c) => {
      const a = await c.query<{
        title: string;
        description: string;
        spec_section: string;
        location: string;
      }>(
        `SELECT title, description, spec_section, location
           FROM ludy_projects.project_rfi_submittal
          WHERE org_id = $1 AND id = $2`,
        [orgId, activeRfi.id],
      );
      const cl = await c.query<{ title: string }>(
        `SELECT title FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`,
        [orgId, closedRfi.id],
      );
      return { active: a.rows[0]!, closed: cl.rows[0]! };
    });
    expect(afterErase.active.title).not.toContain(pdplEmail);
    expect(afterErase.active.description).not.toContain(pdplEmail);
    expect(afterErase.active.spec_section).not.toContain(pdplEmail);
    expect(afterErase.active.location).not.toContain(pdplEmail);
    expect(afterErase.closed.title).toContain(pdplEmail);

    // Org purge cleans both tables (including closed items and append-only entries) cleanly
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 45B');
    const purgeProjId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 45B', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeRfi = (
      await rt.execute<ProjectRfiSubmittalMutateResult>(
        'projects.rfi_submittal.create',
        {
          projectId: purgeProjId,
          kind: 'rfi',
          title: 'RFI cho purge',
          initialQuestionBody: 'Ghi chu purge',
        },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).item;
    await rt.execute(
      'projects.rfi_submittal.close',
      { projectId: purgeProjId, rfiSubmittalId: purgeRfi.id },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgRes.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event
            (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8::jsonb)`,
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

    const outcome = await purgeOrg(workerRt, 30, { ref: purgeOrgRes.orgId, reason: 'wave45b test purge' });
    expect(outcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const r1 = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_rfi_submittal WHERE org_id = $1',
        [purgeOrgRes.orgId],
      );
      const r2 = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1',
        [purgeOrgRes.orgId],
      );
      return { rfis: Number(r1.rows[0]!.n), entries: Number(r2.rows[0]!.n) };
    });
    expect(remaining).toEqual({ rfis: 0, entries: 0 });
  });
});
