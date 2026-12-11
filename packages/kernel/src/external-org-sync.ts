// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral external OIDC/JWT organization sync (ADR-0068, #8036, Refs #8026).
// All organization creation, linking, rename updates, base-role synchronization, membership revocation,
// and retention-safe suspension flow through Runtime.execute('kernel.org.sync_external', ...) with full
// audit_event trails. External sync never mutates ludy_kernel.role_assignment (finance/approval roles)
// and never hard-deletes financial, ledger, invoice, or audit records.
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db, MemberRole, OrgExternalLinkStatus } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { slugify } from './identity.ts';

export const EXTERNAL_ORG_MAX_CLAIMS = 50;
export const EXTERNAL_ORG_SYNC_TRIGGERS = ['jwt', 'webhook'] as const;
export type ExternalOrgSyncTrigger = (typeof EXTERNAL_ORG_SYNC_TRIGGERS)[number];

export const EXTERNAL_ORG_SYNC_ACTOR: SystemActor = Object.freeze({
  type: 'system',
  component: 'external-org-sync',
});

export interface ExternalOrgClaim {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export const zExternalOrgClaim = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(128),
  role: z.string().max(128),
});

export interface ExternalOrgLinkInfo {
  orgId: string;
  linkId: string;
  externalSlug: string;
  status: OrgExternalLinkStatus;
  tenantSlug: string;
  tenantName: string;
  tenantStatus: string;
  lastSyncedAt: Date;
}

export interface UserExternalOrgInfo {
  orgId: string;
  externalOrgId: string;
  externalSlug: string;
  linkStatus: OrgExternalLinkStatus;
  memberRole: MemberRole;
  tenantStatus: string;
}

export interface ProvisionOrLinkExternalOrgResult {
  orgId: string;
  created: boolean;
  membershipCreated: boolean;
  tenantSlug: string;
  effectiveRole: MemberRole;
}

export interface SyncExternalOrgUpsertResult {
  action: 'upsert';
  orgId: string;
  slug: string;
  name: string;
  linkStatus: OrgExternalLinkStatus;
  orgCreated: boolean;
  membershipCreated: boolean;
  renamed: boolean;
  previousRole: MemberRole | null;
  role: MemberRole | null;
  roleChanged: boolean;
  lastOwnerPreserved: boolean;
  lastChiefAccountantPreserved: boolean;
}

export interface SyncExternalOrgRevokeMemberResult {
  action: 'revoke_member';
  orgId: string;
  userId: string;
  previousRole: MemberRole | null;
  revoked: boolean;
  lastOwnerPreserved: boolean;
  lastChiefAccountantPreserved: boolean;
}

export interface SyncExternalOrgSuspendResult {
  action: 'suspend_org';
  orgId: string;
  linkStatus: OrgExternalLinkStatus;
  suspendedMembers: number;
  preservedOwners: number;
  preservedChiefAccountants: number;
}

export type SyncExternalOrgResult =
  | SyncExternalOrgUpsertResult
  | SyncExternalOrgRevokeMemberResult
  | SyncExternalOrgSuspendResult;

// Fail-closed base role mapping (ADR-0068 section 4): only exact lowercase 'owner', 'admin', 'member'
// map to themselves; every other value (empty, uppercase, unknown custom role) maps to 'viewer'.
export function mapExternalOrgRole(raw: string | null | undefined): MemberRole {
  if (raw === 'owner' || raw === 'admin' || raw === 'member') return raw;
  return 'viewer';
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 45) end -= 1;
  return value.slice(start, end);
}

// Normalizes a requested external slug into a valid ASCII slug (3..48 chars, matching ludy_kernel.tenant.slug CHECK).
// Never used as a lookup key: organizations are bound strictly by (external_issuer, external_org_id).
export function normalizeExternalOrgSlug(rawSlug: string, fallbackName: string): string {
  const normalized = trimDashes(
    rawSlug
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-'),
  ).slice(0, 48);
  const trimmed = trimDashes(normalized);
  return trimmed.length >= 3 ? trimmed : slugify(fallbackName);
}

export async function lookupExternalOrg(
  db: Db,
  externalIssuer: string,
  externalOrgId: string,
): Promise<ExternalOrgLinkInfo | null> {
  const { rows } = await sql<{
    org_id: string;
    link_id: string;
    external_slug: string;
    status: OrgExternalLinkStatus;
    tenant_slug: string;
    tenant_name: string;
    tenant_status: string;
    last_synced_at: Date;
  }>`
    SELECT org_id, link_id, external_slug, status, tenant_slug, tenant_name, tenant_status, last_synced_at
    FROM ludy_kernel.external_org_lookup(${externalIssuer}, ${externalOrgId})
  `.execute(db);
  const row = rows[0];
  if (!row) return null;
  return {
    orgId: row.org_id,
    linkId: row.link_id,
    externalSlug: row.external_slug,
    status: row.status,
    tenantSlug: row.tenant_slug,
    tenantName: row.tenant_name,
    tenantStatus: row.tenant_status,
    lastSyncedAt: row.last_synced_at,
  };
}

export async function listUserExternalOrgs(
  db: Db,
  userId: string,
  externalIssuer: string,
): Promise<UserExternalOrgInfo[]> {
  const { rows } = await sql<{
    org_id: string;
    external_org_id: string;
    external_slug: string;
    link_status: OrgExternalLinkStatus;
    member_role: MemberRole;
    tenant_status: string;
  }>`
    SELECT org_id, external_org_id, external_slug, link_status, member_role, tenant_status
    FROM ludy_kernel.external_org_list_for_user(${userId}::uuid, ${externalIssuer})
  `.execute(db);
  return rows.map((r) => ({
    orgId: r.org_id,
    externalOrgId: r.external_org_id,
    externalSlug: r.external_slug,
    linkStatus: r.link_status,
    memberRole: r.member_role,
    tenantStatus: r.tenant_status,
  }));
}

export async function provisionOrLinkExternalOrg(
  db: Db,
  params: {
    userId: string | null;
    externalIssuer: string;
    externalOrgId: string;
    name: string;
    slug: string;
    externalRole?: string | null;
  },
): Promise<ProvisionOrLinkExternalOrgResult> {
  const mappedRole = mapExternalOrgRole(params.externalRole);
  const normalizedSlug = normalizeExternalOrgSlug(params.slug, params.name);
  const { rows } = await sql<{
    org_id: string;
    created: boolean;
    membership_created: boolean;
    tenant_slug: string;
    effective_role: MemberRole;
  }>`
    SELECT org_id, created, membership_created, tenant_slug, effective_role
    FROM ludy_kernel.external_org_provision_or_link(
      ${params.userId}::uuid,
      ${params.externalIssuer},
      ${params.externalOrgId},
      ${params.name},
      ${normalizedSlug},
      ${mappedRole}
    )
  `.execute(db);
  const row = rows[0];
  if (!row) throw new DomainError('INTERNAL', 500, 'Không thể đồng bộ tổ chức ngoài');
  return {
    orgId: row.org_id,
    created: row.created,
    membershipCreated: row.membership_created,
    tenantSlug: row.tenant_slug,
    effectiveRole: row.effective_role,
  };
}

const zExternalIssuer = z.string().trim().min(1).max(512);
const zExternalOrgId = z.string().trim().min(1).max(128);
const zTrigger = z.enum(EXTERNAL_ORG_SYNC_TRIGGERS);

const zSyncExternalInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('upsert'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
    name: z.string().trim().min(1).max(200),
    slug: z.string().trim().min(1).max(128),
    userId: zId.optional(),
    externalRole: z.string().max(128).optional(),
    orgCreated: z.boolean().optional(),
    membershipCreated: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('revoke_member'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
    userId: zId,
  }),
  z.object({
    action: z.literal('suspend_org'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
  }),
]);

type PgErrorLike = { code?: string; message?: string };

function isPgGuardError(error: unknown, expectedMessage: string): boolean {
  const pg = error as PgErrorLike | null;
  return pg?.code === 'P0001' && pg?.message === expectedMessage;
}

export const syncExternalOrgCommand = defineCommand({
  name: 'kernel.org.sync_external',
  input: zSyncExternalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<SyncExternalOrgResult> => {
    const link = await ctx.trx
      .selectFrom('ludy_kernel.org_external_link')
      .select(['id', 'external_slug', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('external_issuer', '=', input.externalIssuer)
      .where('external_org_id', '=', input.externalOrgId)
      .forUpdate()
      .executeTakeFirst();

    if (!link) {
      throw new DomainError('EXTERNAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết tổ chức ngoài');
    }

    if (input.action === 'upsert') {
      const normalizedSlug = normalizeExternalOrgSlug(input.slug, input.name);

      // Plain-read tenant metadata first (no FOR UPDATE yet) to check status and preserve canonical lock order
      // (org_external_link -> tenant_member -> tenant) matching kernel.member.change_role / removeMember.
      const tenantSnapshot = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();

      // Fail closed: a stale JWT never reactivates a suspended org link or mutates a non-active tenant.
      if ((link.status === 'suspended' && input.trigger === 'jwt') || tenantSnapshot.status !== 'active') {
        const skipReason = link.status === 'suspended' ? 'link_suspended' : 'tenant_not_active';
        ctx.audit({
          action: 'upsert',
          trigger: input.trigger,
          external_issuer: input.externalIssuer,
          external_org_id: input.externalOrgId,
          external_slug: normalizedSlug,
          skipped: true,
          reason: skipReason,
          target_user: input.userId ?? null,
        });
        return {
          action: 'upsert',
          orgId: ctx.orgId,
          slug: tenantSnapshot.slug,
          name: tenantSnapshot.name,
          linkStatus: link.status,
          orgCreated: false,
          membershipCreated: false,
          renamed: false,
          previousRole: null,
          role: null,
          roleChanged: false,
          lastOwnerPreserved: false,
          lastChiefAccountantPreserved: false,
        };
      }

      let previousRole: MemberRole | null = null;
      let effectiveRole: MemberRole | null = null;
      let roleChanged = false;
      let lastOwnerPreserved = false;
      let lastChiefAccountantPreserved = false;

      // Lock and update tenant_member BEFORE locking/updating tenant (prevents AB-BA deadlock with chief_accountant_keep_guard).
      if (input.userId) {
        const mappedRole = mapExternalOrgRole(input.externalRole);
        const lockedRows = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id', 'role'])
          .where('org_id', '=', ctx.orgId)
          .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', '=', input.userId!)]))
          .orderBy('user_id')
          .forUpdate()
          .execute();

        const target = lockedRows.find((r) => r.user_id === input.userId);
        const owners = lockedRows.filter((r) => r.role === 'owner').length;

        if (target) {
          previousRole = input.membershipCreated ? null : target.role;
          if (target.role !== mappedRole) {
            if (target.role === 'owner' && owners <= 1) {
              effectiveRole = target.role;
              lastOwnerPreserved = true;
            } else {
              await sql`SAVEPOINT ext_org_sync_role`.execute(ctx.trx);
              try {
                await ctx.trx
                  .updateTable('ludy_kernel.tenant_member')
                  .set({ role: mappedRole })
                  .where('org_id', '=', ctx.orgId)
                  .where('user_id', '=', input.userId)
                  .execute();
                await sql`RELEASE SAVEPOINT ext_org_sync_role`.execute(ctx.trx);
                effectiveRole = mappedRole;
                roleChanged = true;
              } catch (error) {
                await sql`ROLLBACK TO SAVEPOINT ext_org_sync_role`.execute(ctx.trx);
                await sql`RELEASE SAVEPOINT ext_org_sync_role`.execute(ctx.trx);
                if (isPgGuardError(error, 'LAST_CHIEF_ACCOUNTANT')) {
                  effectiveRole = target.role;
                  lastChiefAccountantPreserved = true;
                } else if (isPgGuardError(error, 'LAST_OWNER')) {
                  effectiveRole = target.role;
                  lastOwnerPreserved = true;
                } else {
                  throw error;
                }
              }
            }
          } else {
            effectiveRole = target.role;
          }
        }
      }

      await ctx.trx
        .updateTable('ludy_kernel.org_external_link')
        .set({
          external_slug: normalizedSlug,
          status: 'active',
          last_synced_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', link.id)
        .execute();

      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .forUpdate()
        .executeTakeFirstOrThrow();

      let renamed = false;
      const previousName = tenant.name;
      if (tenant.status === 'active' && tenant.name !== input.name) {
        await ctx.trx
          .updateTable('ludy_kernel.tenant')
          .set({ name: input.name })
          .where('org_id', '=', ctx.orgId)
          .execute();
        renamed = true;
      }

      ctx.audit({
        action: 'upsert',
        trigger: input.trigger,
        external_issuer: input.externalIssuer,
        external_org_id: input.externalOrgId,
        external_slug: normalizedSlug,
        org_created: input.orgCreated === true,
        membership_created: input.membershipCreated === true,
        renamed,
        ...(renamed ? { previous_name: previousName, name: input.name } : {}),
        target_user: input.userId ?? null,
        previous_role: previousRole,
        role: effectiveRole,
        role_changed: roleChanged,
        ...(lastOwnerPreserved ? { last_owner_preserved: true } : {}),
        ...(lastChiefAccountantPreserved ? { last_chief_accountant_preserved: true } : {}),
      });

      return {
        action: 'upsert',
        orgId: ctx.orgId,
        slug: tenant.slug,
        name: renamed ? input.name : tenant.name,
        linkStatus: 'active',
        orgCreated: input.orgCreated === true,
        membershipCreated: input.membershipCreated === true,
        renamed,
        previousRole,
        role: effectiveRole,
        roleChanged,
        lastOwnerPreserved,
        lastChiefAccountantPreserved,
      };
    }

    if (input.action === 'revoke_member') {
      const lockedRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', '=', input.userId)]))
        .orderBy('user_id')
        .forUpdate()
        .execute();

      const target = lockedRows.find((r) => r.user_id === input.userId);
      const owners = lockedRows.filter((r) => r.role === 'owner').length;

      let revoked = false;
      let lastOwnerPreserved = false;
      let lastChiefAccountantPreserved = false;

      if (target) {
        if (target.role === 'owner' && owners <= 1) {
          lastOwnerPreserved = true;
        } else {
          await sql`SAVEPOINT ext_org_sync_revoke`.execute(ctx.trx);
          try {
            await ctx.trx
              .deleteFrom('ludy_kernel.tenant_member')
              .where('org_id', '=', ctx.orgId)
              .where('user_id', '=', input.userId)
              .execute();
            await sql`RELEASE SAVEPOINT ext_org_sync_revoke`.execute(ctx.trx);
            revoked = true;
          } catch (error) {
            await sql`ROLLBACK TO SAVEPOINT ext_org_sync_revoke`.execute(ctx.trx);
            await sql`RELEASE SAVEPOINT ext_org_sync_revoke`.execute(ctx.trx);
            if (isPgGuardError(error, 'LAST_CHIEF_ACCOUNTANT')) {
              lastChiefAccountantPreserved = true;
            } else if (isPgGuardError(error, 'LAST_OWNER')) {
              lastOwnerPreserved = true;
            } else {
              throw error;
            }
          }
        }
      }

      await ctx.trx
        .updateTable('ludy_kernel.org_external_link')
        .set({ last_synced_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', link.id)
        .execute();

      ctx.audit({
        action: 'revoke_member',
        trigger: input.trigger,
        external_issuer: input.externalIssuer,
        external_org_id: input.externalOrgId,
        target_user: input.userId,
        previous_role: target?.role ?? null,
        role: revoked ? null : (target?.role ?? null),
        revoked,
        ...(lastOwnerPreserved ? { last_owner_preserved: true } : {}),
        ...(lastChiefAccountantPreserved ? { last_chief_accountant_preserved: true } : {}),
      });

      return {
        action: 'revoke_member',
        orgId: ctx.orgId,
        userId: input.userId,
        previousRole: target?.role ?? null,
        revoked,
        lastOwnerPreserved,
        lastChiefAccountantPreserved,
      };
    }

    // action === 'suspend_org': mark org_external_link suspended and revoke non-pinned memberships.
    // Never hard-deletes tenant, ledger, invoice, or audit_event records (10-year VN statutory retention).
    await ctx.trx
      .updateTable('ludy_kernel.org_external_link')
      .set({
        status: 'suspended',
        last_synced_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', link.id)
      .execute();

    const members = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('user_id')
      .forUpdate()
      .execute();

    let remainingOwners = members.filter((m) => m.role === 'owner').length;
    let suspendedMembers = 0;
    let preservedOwners = 0;
    let preservedChiefAccountants = 0;

    for (const member of members) {
      if (member.role === 'owner' && remainingOwners <= 1) {
        preservedOwners += 1;
        continue;
      }
      await sql`SAVEPOINT ext_org_sync_suspend_member`.execute(ctx.trx);
      try {
        await ctx.trx
          .deleteFrom('ludy_kernel.tenant_member')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', member.user_id)
          .execute();
        await sql`RELEASE SAVEPOINT ext_org_sync_suspend_member`.execute(ctx.trx);
        suspendedMembers += 1;
        if (member.role === 'owner') remainingOwners -= 1;
      } catch (error) {
        await sql`ROLLBACK TO SAVEPOINT ext_org_sync_suspend_member`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT ext_org_sync_suspend_member`.execute(ctx.trx);
        if (isPgGuardError(error, 'LAST_CHIEF_ACCOUNTANT')) {
          preservedChiefAccountants += 1;
        } else if (isPgGuardError(error, 'LAST_OWNER')) {
          preservedOwners += 1;
        } else {
          throw error;
        }
      }
    }

    ctx.audit({
      action: 'suspend_org',
      trigger: input.trigger,
      external_issuer: input.externalIssuer,
      external_org_id: input.externalOrgId,
      link_status: 'suspended',
      suspended_members: suspendedMembers,
      preserved_owners: preservedOwners,
      ...(preservedChiefAccountants > 0 ? { preserved_chief_accountants: preservedChiefAccountants } : {}),
    });

    return {
      action: 'suspend_org',
      orgId: ctx.orgId,
      linkStatus: 'suspended',
      suspendedMembers,
      preservedOwners,
      preservedChiefAccountants,
    };
  },
});

export interface SyncExternalOrgParams {
  trigger: ExternalOrgSyncTrigger;
  externalIssuer: string;
  externalOrgId: string;
  name: string;
  slug: string;
  userId?: string | null;
  externalRole?: string | null;
  idempotencyKey?: string;
}

// Provisions or links the external org (when userId is present) or looks it up (for org-only webhook updates),
// then executes the audited kernel.org.sync_external command inside the org context.
export async function syncExternalOrg(
  runtime: Runtime,
  db: Db,
  params: SyncExternalOrgParams,
): Promise<SyncExternalOrgUpsertResult | null> {
  let orgId: string;
  let orgCreated = false;
  let membershipCreated = false;

  if (params.userId) {
    const provisioned = await provisionOrLinkExternalOrg(db, {
      userId: params.userId,
      externalIssuer: params.externalIssuer,
      externalOrgId: params.externalOrgId,
      name: params.name,
      slug: params.slug,
      externalRole: params.externalRole ?? null,
    });
    orgId = provisioned.orgId;
    orgCreated = provisioned.created;
    membershipCreated = provisioned.membershipCreated;
  } else {
    const found = await lookupExternalOrg(db, params.externalIssuer, params.externalOrgId);
    if (!found) return null;
    orgId = found.orgId;
  }

  return runtime.execute<SyncExternalOrgUpsertResult>(
    'kernel.org.sync_external',
    {
      action: 'upsert',
      trigger: params.trigger,
      externalIssuer: params.externalIssuer,
      externalOrgId: params.externalOrgId,
      name: params.name,
      slug: params.slug,
      ...(params.userId ? { userId: params.userId } : {}),
      ...(params.externalRole !== undefined && params.externalRole !== null ? { externalRole: params.externalRole } : {}),
      orgCreated,
      membershipCreated,
    },
    {
      orgId,
      actor: EXTERNAL_ORG_SYNC_ACTOR,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  );
}

export interface SyncUserExternalOrgsParams {
  userId: string;
  externalIssuer: string;
  claims: readonly ExternalOrgClaim[];
  activeExternalOrgId?: string | null;
}

export interface SyncUserExternalOrgsResult {
  upserted: SyncExternalOrgUpsertResult[];
  revoked: SyncExternalOrgRevokeMemberResult[];
  activeOrgId: string | null;
}

// Reconciles a user's verified JWT external organization claims for one issuer:
// upserts each claimed org (bounded to EXTERNAL_ORG_MAX_CLAIMS), revokes memberships for any
// externally synced orgs of that issuer no longer present in claims, and resolves activeOrgId.
export async function syncUserExternalOrgs(
  runtime: Runtime,
  db: Db,
  params: SyncUserExternalOrgsParams,
): Promise<SyncUserExternalOrgsResult> {
  const seen = new Set<string>();
  const bounded: ExternalOrgClaim[] = [];
  for (const raw of params.claims) {
    if (bounded.length >= EXTERNAL_ORG_MAX_CLAIMS) break;
    const parsed = zExternalOrgClaim.safeParse(raw);
    if (!parsed.success) continue;
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    bounded.push(parsed.data);
  }

  const upserted: SyncExternalOrgUpsertResult[] = [];
  let activeOrgId: string | null = null;

  for (const claim of bounded) {
    const res = await syncExternalOrg(runtime, db, {
      trigger: 'jwt',
      externalIssuer: params.externalIssuer,
      externalOrgId: claim.id,
      name: claim.name,
      slug: claim.slug,
      userId: params.userId,
      externalRole: claim.role,
    });
    if (res) {
      upserted.push(res);
      if (params.activeExternalOrgId && claim.id === params.activeExternalOrgId) {
        activeOrgId = res.orgId;
      }
    }
  }

  const existing = await listUserExternalOrgs(db, params.userId, params.externalIssuer);
  const revoked: SyncExternalOrgRevokeMemberResult[] = [];
  for (const org of existing) {
    if (seen.has(org.externalOrgId)) continue;
    if (org.tenantStatus === 'closed') continue;
    const res = await runtime.execute<SyncExternalOrgRevokeMemberResult>(
      'kernel.org.sync_external',
      {
        action: 'revoke_member',
        trigger: 'jwt',
        externalIssuer: params.externalIssuer,
        externalOrgId: org.externalOrgId,
        userId: params.userId,
      },
      { orgId: org.orgId, actor: EXTERNAL_ORG_SYNC_ACTOR },
    );
    revoked.push(res);
  }

  return { upserted, revoked, activeOrgId };
}

export interface SuspendExternalOrgParams {
  trigger: ExternalOrgSyncTrigger;
  externalIssuer: string;
  externalOrgId: string;
  idempotencyKey?: string;
}

export async function suspendExternalOrg(
  runtime: Runtime,
  db: Db,
  params: SuspendExternalOrgParams,
): Promise<SyncExternalOrgSuspendResult | null> {
  const found = await lookupExternalOrg(db, params.externalIssuer, params.externalOrgId);
  if (!found) return null;
  return runtime.execute<SyncExternalOrgSuspendResult>(
    'kernel.org.sync_external',
    {
      action: 'suspend_org',
      trigger: params.trigger,
      externalIssuer: params.externalIssuer,
      externalOrgId: params.externalOrgId,
    },
    {
      orgId: found.orgId,
      actor: EXTERNAL_ORG_SYNC_ACTOR,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  );
}
