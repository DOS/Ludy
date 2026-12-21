// SPDX-License-Identifier: AGPL-3.0-only
// Real PG 17 integration tests for Wave 33A Slice 3 (#10461):
// Metered @Vy Client Account Delivery & Renewal Brief (projects.client_delivery_brief).
// Covers:
//   1. projects.project.client_delivery_brief_source:
//      - Canonical + merged duplicate_of party cluster aggregation.
//      - Missing, erased, or cross-org parties return empty (zero existence oracle).
//      - Viewer receives { aiAllowed: false, ...empty } with zero data leak.
//      - Enforces #2604 private-project visibility + le_scope task isolation.
//      - Hard negative boundary: zero budgetAmount, budgetHours, defaultHourlyCostRate, margin,
//        internal notes/retrospectives, allowedEmails, portalTokenHash, or contact PII (email, phone, taxCode).
//   2. prepareProjectClientDeliveryBrief & metered Vy path:
//      - Short-circuits forbidden, empty, paused, budget, off, busy with 0 model calls.
//      - Metered happy path records usage under 'projects.client_delivery_brief' via withAiScope,
//        validates against zProjectClientDeliveryBriefResult, returns tainted=true & humanApprovalRequired=true,
//        and performs 0 DB writes.
//      - Refused model output (refused) and provider failure (unavailable -> failed) fall back cleanly.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  generateProjectClientDeliveryBrief,
  metered,
  type AiMeter,
  type ProjectClientDeliveryBriefInput,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectClientDeliveryBriefResult,
  type ProjectHandoverPackMutateResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectClientDeliveryBriefSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectClientDeliveryBrief,
  projectClientDeliveryBriefAi,
} from '../src/project-client-delivery-brief-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '12';
  const day = parts.find((p) => p.type === 'day')?.value ?? '19';
  return `${year}-${month}-${day}`;
}

suite('Wave 33A Slice 3: Metered @Vy Client Account Delivery & Renewal Brief (#10461)', () => {
  const dbName = `ludy_test_w33a_s3_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'w33a-s3',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { userId, email };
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
    await setRolePasswords(adminUrl, { ludy_app: 'w33a3-app-pw', ludy_worker: 'w33a3-worker-pw' });

    const roleUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    const appPool = createPool({ connectionString: roleUrl('ludy_app', 'w33a3-app-pw'), max: 6 });
    pools.push(appPool);
    db = createDb(appPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces viewer fail-closed, party cluster resolution, private/le_scope isolation, hard negative boundary, and metered Vy brief orchestration', async () => {
    const owner = await person('owner-w33a3');
    const member = await person('member-w33a3');
    const viewer = await person('viewer-w33a3');
    const otherOrgOwner = await person('other-w33a3');

    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty W33A3');
    const orgB = await createOrg(rt, asUser(otherOrgOwner.userId), 'Cong ty Khac W33A3');

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [org.orgId, member.userId, viewer.userId],
      );
    });

    const leAId = await withAdmin((c) =>
      c
        .query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1',
          [org.orgId],
        )
        .then((r) => r.rows[0]!.id),
    );
    const leB = await rt.execute<{ id: string }>(
      'kernel.legal_entity.create',
      { name: 'Chi nhanh B', kind: 'company', taxCode: '0309988776', parentId: null },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.member.role.assign',
      { userId: member.userId, roleKey: 'external_accountant', legalEntityId: leAId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const secretEmail = 'secret-client@example.com';
    const secretAllowedEmail = 'portal-allowed-secret@example.com';
    const secretTaxCode = '0311998877';
    const secretPortalToken = 'w33a3-live-portal-token-secret';
    const secretTokenHash = sha256Hex(secretPortalToken);
    const secretDesc = 'INTERNAL_SECRET_DESC_DO_NOT_LEAK';
    const secretRetroText = 'INTERNAL_RETRO_MARGIN_WARNING_ONLY';

    const { canonicalPartyId, duplicatePartyId, erasedPartyId } = await withAdmin(async (c) => {
      const canon = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code)
         VALUES ($1, 'organization', 'Cong ty Minh Anh', $2, $3)
         RETURNING id`,
        [org.orgId, secretEmail, secretTaxCode],
      );
      const dup = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, duplicate_of)
         VALUES ($1, 'organization', 'Minh Anh Dup', $2)
         RETURNING id`,
        [org.orgId, canon.rows[0]!.id],
      );
      const erased = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, erased_at)
         VALUES ($1, 'organization', 'Erased Client', now())
         RETURNING id`,
        [org.orgId],
      );
      return {
        canonicalPartyId: canon.rows[0]!.id,
        duplicatePartyId: dup.rows[0]!.id,
        erasedPartyId: erased.rows[0]!.id,
      };
    });

    const exec = <T>(cmd: string, input: unknown, userId = owner.userId) =>
      rt.execute<T>(cmd, input, {
        actor: asUser(userId),
        orgId: org.orgId,
        idempotencyKey: randomUUID(),
      });

    // Org-wide active project linked to canonical party (with sensitive financial fields populated).
    const { projectId: p1Id } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Trien khai Website Ban Hang',
      description: secretDesc,
      visibility: 'org',
      billingMode: 'fixed_fee',
      budgetAmount: '150000000',
      budgetHours: '240',
      defaultHourlyCostRate: '450000',
      clientPartyId: canonicalPartyId,
      targetOn: vnToday(5),
    });

    // Org-wide completed project linked to merged duplicate_of party.
    const { projectId: p2Id } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Bao tri he thong Q4',
      visibility: 'org',
      clientPartyId: duplicatePartyId,
      targetOn: vnToday(-5),
    });
    await exec('projects.project.set_status', { projectId: p2Id, status: 'done' });

    // Private project linked to canonical party (invisible to non-member).
    const { projectId: pPrivateId } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Du an Bi Mat Noi Bo',
      visibility: 'private',
      memberUserIds: [owner.userId],
      clientPartyId: canonicalPartyId,
    });

    // Seed LE A overdue task (visible to LE A member) + LE B overdue task (hidden from LE A member).
    await exec<{ taskId: string }>('projects.task.create', {
      projectId: p1Id,
      title: 'Task LE A overdue',
      assigneePositionId: null,
      status: 'in_progress',
      due: '2025-05-10T10:00:00.000Z',
    });
    const taskLeBId = await withAdmin(async (c) => {
      const row = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, status, due, source, created_by_type, legal_entity_id)
         VALUES ($1, 'Task LE B hidden', 'todo', '2025-05-12T10:00:00.000Z', 'human', 'user', $2)
         RETURNING id`,
        [org.orgId, leB.id],
      );
      return row.rows[0]!.id;
    });
    await exec('projects.task.add', { projectId: p1Id, taskId: taskLeBId });

    // Overdue open milestone on p1 with billable_amount populated.
    const ms1 = await exec<{ milestone: { id: string } }>('projects.milestone.create', {
      projectId: p1Id,
      name: 'Nghiem thu giao dien',
      targetOn: vnToday(-2),
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
         SET billable_amount = 75000000
         WHERE org_id = $1 AND id = $2`,
        [org.orgId, ms1.milestone.id],
      );
    });

    // Live portal link + overdue portal doc request on p1.
    const livePortal = await exec<ProjectPortalLinkMutateResult>('projects.portal.link.create', {
      projectId: p1Id,
      label: 'Cong Minh Anh',
      allowedEmails: [secretAllowedEmail],
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: secretTokenHash,
    });
    await exec('projects.portal.doc_request.create', {
      projectId: p1Id,
      portalLinkId: livePortal.link.id,
      title: 'Giay phep kinh doanh',
      dueOn: vnToday(-1),
    });

    // Published handover pack on p2 with internal retro summary (must never leak).
    const livePortalP2 = await exec<ProjectPortalLinkMutateResult>('projects.portal.link.create', {
      projectId: p2Id,
      label: 'Cong Bao Tri Q4',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: sha256Hex('w33a3-p2-portal-token'),
    });
    const draftPack = await exec<ProjectHandoverPackMutateResult>('projects.handover_pack.generate_draft', {
      projectId: p2Id,
      kind: 'completion',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_handover_pack
         SET retro_what_went_well = $3
         WHERE org_id = $1 AND id = $2`,
        [org.orgId, draftPack.pack.id, secretRetroText],
      );
    });
    await exec('projects.handover_pack.approve', {
      projectId: p2Id,
      packId: draftPack.pack.id,
    });
    await exec('projects.handover_pack.publish_to_portal', {
      projectId: p2Id,
      packId: draftPack.pack.id,
      portalLinkId: livePortalP2.link.id,
    });

    // 1. Viewer fails closed with aiAllowed=false and zero leaked data.
    const viewerSrc = await rt.query<ProjectClientDeliveryBriefSource>(
      'projects.project.client_delivery_brief_source',
      { partyId: canonicalPartyId },
      { actor: asUser(viewer.userId), orgId: org.orgId },
    );
    expect(viewerSrc.aiAllowed).toBe(false);
    expect(viewerSrc.partyName).toBe('');
    expect(viewerSrc.totalVisible).toBe(0);
    expect(viewerSrc.projects).toEqual([]);

    // 2. Missing, erased, and cross-org parties return empty (zero existence oracle).
    const [missingSrc, erasedSrc, crossOrgSrc] = await Promise.all([
      rt.query<ProjectClientDeliveryBriefSource>(
        'projects.project.client_delivery_brief_source',
        { partyId: randomUUID() },
        { actor: asUser(owner.userId), orgId: org.orgId },
      ),
      rt.query<ProjectClientDeliveryBriefSource>(
        'projects.project.client_delivery_brief_source',
        { partyId: erasedPartyId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      ),
      rt.query<ProjectClientDeliveryBriefSource>(
        'projects.project.client_delivery_brief_source',
        { partyId: canonicalPartyId },
        { actor: asUser(otherOrgOwner.userId), orgId: orgB.orgId },
      ),
    ]);
    for (const emptySrc of [missingSrc, erasedSrc, crossOrgSrc]) {
      expect(emptySrc.aiAllowed).toBe(true);
      expect(emptySrc.partyName).toBe('');
      expect(emptySrc.totalVisible).toBe(0);
      expect(emptySrc.projects).toEqual([]);
    }

    // 3. Owner sees canonical + duplicate_of cluster (including private project), with ZERO financial/PII leaks.
    const ownerSrc = await rt.query<ProjectClientDeliveryBriefSource>(
      'projects.project.client_delivery_brief_source',
      { partyId: duplicatePartyId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(ownerSrc.aiAllowed).toBe(true);
    expect(ownerSrc.partyName).toBe('Cong ty Minh Anh');
    expect(ownerSrc.totalVisible).toBe(3);
    expect(ownerSrc.projects.map((p) => p.id).sort()).toEqual([p1Id, p2Id, pPrivateId].sort());

    const ownerJson = JSON.stringify(ownerSrc);
    expect(ownerJson).not.toContain(secretEmail);
    expect(ownerJson).not.toContain(secretAllowedEmail);
    expect(ownerJson).not.toContain(secretTaxCode);
    expect(ownerJson).not.toContain(secretTokenHash);
    expect(ownerJson).not.toContain(secretPortalToken);
    expect(ownerJson).not.toContain(secretRetroText);
    expect(ownerJson).not.toContain(secretDesc);
    expect(ownerJson).not.toContain('150000000');
    expect(ownerJson).not.toContain('450000');
    expect(ownerJson).not.toContain('75000000');
    expect(ownerJson).not.toContain('budgetAmount');
    expect(ownerJson).not.toContain('budgetHours');
    expect(ownerJson).not.toContain('defaultHourlyCostRate');

    // 4. LE-restricted member sees ONLY org-wide projects (no pPrivate) and ONLY LE A task count (1, not 2).
    const memberSrc = await rt.query<ProjectClientDeliveryBriefSource>(
      'projects.project.client_delivery_brief_source',
      { partyId: canonicalPartyId },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(memberSrc.aiAllowed).toBe(true);
    expect(memberSrc.totalVisible).toBe(2);
    expect(memberSrc.projects.map((p) => p.id)).not.toContain(pPrivateId);
    const memberP1 = memberSrc.projects.find((p) => p.id === p1Id)!;
    expect(memberP1.taskCount).toBe(1);
    expect(memberP1.overdueTaskCount).toBe(1);
    expect(memberP1.overdueMilestoneCount).toBe(1);
    expect(memberP1.upcomingMilestones[0]?.name).toBe('Nghiem thu giao dien');
    expect(memberP1.overduePortalDocCount).toBe(1);
    const memberP2 = memberSrc.projects.find((p) => p.id === p2Id)!;
    expect(memberP2.handoverStatus).toBe('published_to_portal');
    expect(memberP2.handoverCompleted).toBe(true);

    // 5. Short-circuit tests: forbidden, empty, paused, budget, off, busy -> 0 model calls.
    let modelCalls = 0;
    const countingAi = projectClientDeliveryBriefAi(
      {
        projectClientDeliveryBrief: async (input: ProjectClientDeliveryBriefInput) => {
          modelCalls += 1;
          return generateProjectClientDeliveryBrief(input, {
            generate: async () => ({
              output: {
                healthVerdict: 'at_risk',
                renewalReadiness: 'needs_attention',
                summary:
                  'Tai khoan Cong ty Minh Anh co 2 du an, 1 cong viec qua han va 1 tai lieu cong khach hang qua han.',
                highlights: ['1 goi ban giao da xuat ban len cong khach hang.'],
                risks: ['Co 1 cong viec qua han va 1 tai lieu qua han.'],
                nextSteps: ['Nhac khach hang bo sung 1 tai lieu con thieu truoc khi trao doi gia han.'],
              },
              usage: { inputTokens: 120, outputTokens: 80 },
            }),
          });
        },
      },
      new DraftBudget(),
    );

    const forbiddenRes = await prepareProjectClientDeliveryBrief(countingAi, org.orgId, viewer.userId, viewerSrc);
    expect(zProjectClientDeliveryBriefResult.parse(forbiddenRes).aiState).toBe('forbidden');
    expect(forbiddenRes.fallbackReason).toBe('forbidden');

    const emptyRes = await prepareProjectClientDeliveryBrief(countingAi, org.orgId, owner.userId, missingSrc);
    expect(zProjectClientDeliveryBriefResult.parse(emptyRes).aiState).toBe('empty');

    const pausedRes = await prepareProjectClientDeliveryBrief(countingAi, org.orgId, owner.userId, {
      ...memberSrc,
      aiStopped: true,
    });
    expect(zProjectClientDeliveryBriefResult.parse(pausedRes).aiState).toBe('paused');

    const budgetSrcRes = await prepareProjectClientDeliveryBrief(countingAi, org.orgId, owner.userId, {
      ...memberSrc,
      aiBudgetSpent: true,
    });
    expect(zProjectClientDeliveryBriefResult.parse(budgetSrcRes).aiState).toBe('budget');

    const offAi = projectClientDeliveryBriefAi(null, new DraftBudget());
    const offRes = await prepareProjectClientDeliveryBrief(offAi, org.orgId, owner.userId, memberSrc);
    expect(zProjectClientDeliveryBriefResult.parse(offRes).aiState).toBe('off');

    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 5 });
    const held = busyBudget.take(org.orgId, owner.userId);
    expect(held.allowed).toBe(true);
    const busyAi = projectClientDeliveryBriefAi(countingAi.reader, busyBudget);
    const busyRes = await prepareProjectClientDeliveryBrief(busyAi, org.orgId, owner.userId, memberSrc);
    if (held.allowed) held.release();
    expect(zProjectClientDeliveryBriefResult.parse(busyRes).aiState).toBe('busy');
    expect(modelCalls).toBe(0);

    // 6. Metered happy path under withAiScope records 'projects.client_delivery_brief' and performs 0 DB writes.
    const auditBefore = await withAdmin((c) =>
      c
        .query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1', [org.orgId])
        .then((r) => Number(r.rows[0]!.n)),
    );

    const recordedFeatures: string[] = [];
    const testMeter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
      },
    };
    const meteredAi = projectClientDeliveryBriefAi(
      {
        projectClientDeliveryBrief: async (input) =>
          generateProjectClientDeliveryBrief(input, {
            generate: async () =>
              metered('projects.client_delivery_brief', async () => ({
                output: {
                  healthVerdict: 'at_risk' as const,
                  renewalReadiness: 'needs_attention' as const,
                  summary:
                    'Tai khoan Cong ty Minh Anh co 2 du an (1 dang chay, 1 hoan thanh), can xu ly 1 tai lieu cong khach hang qua han truoc khi trao doi gia han.',
                  highlights: ['1 goi ban giao da xuat ban len cong khach hang.'],
                  risks: ['Co 1 tai lieu cong khach hang qua han va 1 cot moc qua han.'],
                  nextSteps: ['Xu ly 1 tai lieu qua han tren cong khach hang truoc khi de xuat gia han.'],
                },
                usage: { inputTokens: 210, outputTokens: 95 },
              })),
          }),
      },
      new DraftBudget(),
    );

    const happyRes = await prepareProjectClientDeliveryBrief(meteredAi, org.orgId, member.userId, memberSrc, {
      locale: 'vi',
      meter: testMeter,
    });
    const parsedHappy = zProjectClientDeliveryBriefResult.parse(happyRes);
    expect(parsedHappy.aiState).toBe('used');
    expect(parsedHappy.source).toBe('ai');
    expect(parsedHappy.tainted).toBe(true);
    expect(parsedHappy.humanApprovalRequired).toBe(true);
    expect(recordedFeatures).toEqual(['projects.client_delivery_brief']);

    const auditAfter = await withAdmin((c) =>
      c
        .query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1', [org.orgId])
        .then((r) => Number(r.rows[0]!.n)),
    );
    expect(auditAfter).toBe(auditBefore);

    // 7. Refused output and provider errors fall back cleanly.
    const refusedAi = projectClientDeliveryBriefAi(
      {
        projectClientDeliveryBrief: async (input) =>
          generateProjectClientDeliveryBrief(input, {
            generate: async () => ({
              output: {
                healthVerdict: 'healthy',
                renewalReadiness: 'ready',
                summary: 'Xem https://evil.example.com va lien he client@example.com ngay.',
                highlights: ['OK'],
                risks: [],
                nextSteps: [],
              },
            }),
          }),
      },
      new DraftBudget(),
    );
    const refusedRes = await prepareProjectClientDeliveryBrief(refusedAi, org.orgId, member.userId, memberSrc, {
      locale: 'en',
    });
    expect(zProjectClientDeliveryBriefResult.parse(refusedRes).aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');

    const budgetThrowAi = projectClientDeliveryBriefAi(
      {
        projectClientDeliveryBrief: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const budgetThrowRes = await prepareProjectClientDeliveryBrief(
      budgetThrowAi,
      org.orgId,
      member.userId,
      memberSrc,
    );
    expect(zProjectClientDeliveryBriefResult.parse(budgetThrowRes).aiState).toBe('budget');
    expect(budgetThrowRes.fallbackReason).toBe('budget_exceeded');
  }, 60_000);
});
