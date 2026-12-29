// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral external OIDC/JWT organization sync (ADR-0068, #8036, Refs #8026).
// User-scoped JIT sync executes atomically via Runtime.executeOrgless('kernel.org.sync_external', ...)
// on ludy_app (satisfying ludy_kernel.tenant_requires_audit in one transaction), and background/webhook
// org suspension or org-level sync executes via Runtime.execute('kernel.org.sync_external_system', ...)
// on ludy_worker. External sync never mutates ludy_kernel.role_assignment (finance/approval roles) and
// never hard-deletes financial, ledger, invoice, or audit records.
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db, MemberRole, OrgExternalLinkStatus } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext, type Runtime, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { slugify } from './identity.ts';

export const EXTERNAL_ORG_MAX_CLAIMS = 50;
export const EXTERNAL_ORG_SYNC_TRIGGERS = ['jwt', 'webhook'] as const;
export type ExternalOrgSyncTrigger = (typeof EXTERNAL_ORG_SYNC_TRIGGERS)[number];

export const EXTERNAL_ORG_SYNC_ACTOR: SystemActor = Object.freeze({
  type: 'system',
  component: 'external-org-sync',
});

const ALL_MEMBER_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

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

const zExternalIssuer = z.string().trim().min(1).max(512);
const zExternalOrgId = z.string().trim().min(1).max(128);
const zTrigger = z.enum(EXTERNAL_ORG_SYNC_TRIGGERS);

const zUserSyncInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('upsert'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
    name: z.string().trim().min(1).max(200),
    slug: z.string().trim().min(1).max(128),
    externalRole: z.string().max(128).optional(),
  }),
  z.object({
    action: z.literal('revoke_member'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
  }),
]);

const zSystemSyncInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('upsert'),
    trigger: zTrigger,
    externalIssuer: zExternalIssuer,
    externalOrgId: zExternalOrgId,
    name: z.string().trim().min(1).max(200),
    slug: z.string().trim().min(1).max(128),
    userId: zId.optional(),
    externalRole: z.string().max(128).optional(),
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

async function runUpsertInContext(
  ctx: CommandContext,
  params: {
    trigger: ExternalOrgSyncTrigger;
    externalIssuer: string;
    externalOrgId: string;
    name: string;
    slug: string;
    userId?: string;
    externalRole?: string;
    orgCreated: boolean;
    membershipCreated: boolean;
  },
): Promise<SyncExternalOrgUpsertResult> {
  const link = await ctx.trx
    .selectFrom('ludy_kernel.org_external_link')
    .select(['id', 'external_slug', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('external_issuer', '=', params.externalIssuer)
    .where('external_org_id', '=', params.externalOrgId)
    .forUpdate()
    .executeTakeFirst();

  if (!link) {
    throw new DomainError('EXTERNAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết tổ chức ngoài');
  }

  const normalizedSlug = normalizeExternalOrgSlug(params.slug, params.name);

  // Plain-read tenant metadata first (no FOR UPDATE yet) to check status and preserve canonical lock order
  // (org_external_link -> tenant_member -> tenant) matching kernel.member.change_role / removeMember.
  const tenantSnapshot = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['slug', 'name', 'status'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirstOrThrow();

  // Fail closed: neither a stale JWT nor an out-of-order webhook ever reactivates a suspended org link
  // or mutates a non-active tenant.
  if (link.status === 'suspended' || tenantSnapshot.status !== 'active') {
    const skipCode = link.status === 'suspended' ? 'link_suspended' : 'tenant_not_active';
    ctx.audit({
      action: 'upsert',
      trigger: params.trigger,
      external_issuer: params.externalIssuer,
      external_org_id: params.externalOrgId,
      sync_skipped: true,
      skip_code: skipCode,
      target_user: params.userId ?? null,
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
  if (params.userId) {
    const mappedRole = mapExternalOrgRole(params.externalRole);
    const lockedRows = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', '=', params.userId!)]))
      .orderBy('user_id')
      .forUpdate()
      .execute();

    const target = lockedRows.find((r) => r.user_id === params.userId);
    const owners = lockedRows.filter((r) => r.role === 'owner').length;

    if (target) {
      previousRole = params.membershipCreated ? null : target.role;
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
              .where('user_id', '=', params.userId)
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
  if (tenant.status === 'active' && tenant.name !== params.name) {
    await ctx.trx
      .updateTable('ludy_kernel.tenant')
      .set({ name: params.name })
      .where('org_id', '=', ctx.orgId)
      .execute();
    renamed = true;
  }

  ctx.audit({
    action: 'upsert',
    trigger: params.trigger,
    external_issuer: params.externalIssuer,
    external_org_id: params.externalOrgId,
    org_created: params.orgCreated,
    membership_created: params.membershipCreated,
    renamed,
    target_user: params.userId ?? null,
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
    name: renamed ? params.name : tenant.name,
    linkStatus: 'active',
    orgCreated: params.orgCreated,
    membershipCreated: params.membershipCreated,
    renamed,
    previousRole,
    role: effectiveRole,
    roleChanged,
    lastOwnerPreserved,
    lastChiefAccountantPreserved,
  };
}

async function runRevokeMemberInContext(
  ctx: CommandContext,
  params: {
    trigger: ExternalOrgSyncTrigger;
    externalIssuer: string;
    externalOrgId: string;
    userId: string;
  },
): Promise<SyncExternalOrgRevokeMemberResult> {
  const link = await ctx.trx
    .selectFrom('ludy_kernel.org_external_link')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('external_issuer', '=', params.externalIssuer)
    .where('external_org_id', '=', params.externalOrgId)
    .forUpdate()
    .executeTakeFirst();

  if (!link) {
    throw new DomainError('EXTERNAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết tổ chức ngoài');
  }

  const lockedRows = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', ctx.orgId)
    .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', '=', params.userId)]))
    .orderBy('user_id')
    .forUpdate()
    .execute();

  const target = lockedRows.find((r) => r.user_id === params.userId);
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
          .where('user_id', '=', params.userId)
          .execute();
        await sql`RELEASE SAVEPOINT ext_org_sync_revoke`.execute(ctx.trx);
        revoked = true;
        await ctx.emit('kernel.member.removed', { userId: params.userId, oldRole: target.role });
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
    trigger: params.trigger,
    external_issuer: params.externalIssuer,
    external_org_id: params.externalOrgId,
    target_user: params.userId,
    previous_role: target?.role ?? null,
    role: revoked ? null : (target?.role ?? null),
    revoked,
    ...(lastOwnerPreserved ? { last_owner_preserved: true } : {}),
    ...(lastChiefAccountantPreserved ? { last_chief_accountant_preserved: true } : {}),
  });

  return {
    action: 'revoke_member',
    orgId: ctx.orgId,
    userId: params.userId,
    previousRole: target?.role ?? null,
    revoked,
    lastOwnerPreserved,
    lastChiefAccountantPreserved,
  };
}

// Org-less user JIT sync command (runs via Runtime.executeOrgless on ludy_app in one atomic transaction).
export const syncExternalOrgCommand = defineCommand({
  name: 'kernel.org.sync_external',
  input: zUserSyncInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_MEMBER_ROLES,
  bootstrap: async (trx, actor, input) => {
    if (input.action === 'upsert') {
      const mappedRole = mapExternalOrgRole(input.externalRole);
      const normalizedSlug = normalizeExternalOrgSlug(input.slug, input.name);
      const { rows } = await sql<{
        org_id: string;
        created: boolean;
        membership_created: boolean;
      }>`
        SELECT org_id, created, membership_created
        FROM ludy_kernel.external_org_provision_or_link(
          ${actor.userId}::uuid,
          ${input.externalIssuer},
          ${input.externalOrgId},
          ${input.name},
          ${normalizedSlug},
          ${mappedRole}
        )
      `.execute(trx);
      const row = rows[0];
      if (!row?.org_id) throw new DomainError('INTERNAL', 500, 'Không thể đồng bộ tổ chức ngoài');
      await sql`SELECT pg_catalog.set_config('ludy.ext_org_created', ${row.created ? '1' : '0'}, true),
                       pg_catalog.set_config('ludy.ext_org_membership_created', ${row.membership_created ? '1' : '0'}, true)`.execute(trx);
      return row.org_id;
    }

    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_kernel.external_org_lookup(${input.externalIssuer}, ${input.externalOrgId})
    `.execute(trx);
    const orgId = rows[0]?.org_id;
    if (!orgId) throw new DomainError('EXTERNAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết tổ chức ngoài');
    return orgId;
  },
  handler: async (ctx, input): Promise<SyncExternalOrgUpsertResult | SyncExternalOrgRevokeMemberResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đồng bộ được tổ chức của mình');
    if (input.action === 'upsert') {
      const { rows } = await sql<{ created: string | null; membership_created: string | null }>`
        SELECT pg_catalog.current_setting('ludy.ext_org_created', true) AS created,
               pg_catalog.current_setting('ludy.ext_org_membership_created', true) AS membership_created
      `.execute(ctx.trx);
      return runUpsertInContext(ctx, {
        trigger: input.trigger,
        externalIssuer: input.externalIssuer,
        externalOrgId: input.externalOrgId,
        name: input.name,
        slug: input.slug,
        userId: ctx.actor.userId,
        ...(input.externalRole !== undefined ? { externalRole: input.externalRole } : {}),
        orgCreated: rows[0]?.created === '1',
        membershipCreated: rows[0]?.membership_created === '1',
      });
    }

    return runRevokeMemberInContext(ctx, {
      trigger: input.trigger,
      externalIssuer: input.externalIssuer,
      externalOrgId: input.externalOrgId,
      userId: ctx.actor.userId,
    });
  },
});

// System command for webhook / background external org sync (runs via Runtime.execute on ludy_worker).
export const syncExternalOrgSystemCommand = defineCommand({
  name: 'kernel.org.sync_external_system',
  input: zSystemSyncInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<SyncExternalOrgResult> => {
    if (input.action === 'upsert') {
      return runUpsertInContext(ctx, {
        trigger: input.trigger,
        externalIssuer: input.externalIssuer,
        externalOrgId: input.externalOrgId,
        name: input.name,
        slug: input.slug,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(input.externalRole !== undefined ? { externalRole: input.externalRole } : {}),
        orgCreated: false,
        membershipCreated: false,
      });
    }

    if (input.action === 'revoke_member') {
      return runRevokeMemberInContext(ctx, {
        trigger: input.trigger,
        externalIssuer: input.externalIssuer,
        externalOrgId: input.externalOrgId,
        userId: input.userId,
      });
    }

    // action === 'suspend_org': mark org_external_link suspended and revoke non-pinned memberships.
    // Never hard-deletes tenant, ledger, invoice, or audit_event records (10-year VN statutory retention).
    const link = await ctx.trx
      .selectFrom('ludy_kernel.org_external_link')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('external_issuer', '=', input.externalIssuer)
      .where('external_org_id', '=', input.externalOrgId)
      .forUpdate()
      .executeTakeFirst();

    if (!link) {
      throw new DomainError('EXTERNAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết tổ chức ngoài');
    }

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
        await ctx.emit('kernel.member.removed', { userId: member.user_id, oldRole: member.role });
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
  actor: UserActor;
  trigger: ExternalOrgSyncTrigger;
  externalIssuer: string;
  externalOrgId: string;
  name: string;
  slug: string;
  externalRole?: string | null;
  idempotencyKey?: string;
}

// Atomically provisions/links and syncs one externally managed org for a verified user (via executeOrgless on ludy_app).
// Fail-closed: if the org link is suspended (and trigger is 'jwt') or the tenant is not active, returns a skipped
// result without reactivating the link or re-granting revoked membership.
export async function syncExternalOrg(
  runtime: Runtime,
  db: Db,
  params: SyncExternalOrgParams,
): Promise<SyncExternalOrgUpsertResult> {
  const existing = await lookupExternalOrg(db, params.externalIssuer, params.externalOrgId);
  if (existing && (existing.status === 'suspended' || existing.tenantStatus !== 'active')) {
    return {
      action: 'upsert',
      orgId: existing.orgId,
      slug: existing.tenantSlug,
      name: existing.tenantName,
      linkStatus: existing.status,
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

  return runtime.executeOrgless<SyncExternalOrgUpsertResult>(
    'kernel.org.sync_external',
    {
      action: 'upsert',
      trigger: params.trigger,
      externalIssuer: params.externalIssuer,
      externalOrgId: params.externalOrgId,
      name: params.name,
      slug: params.slug,
      ...(params.externalRole !== undefined && params.externalRole !== null ? { externalRole: params.externalRole } : {}),
    },
    {
      actor: params.actor,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  );
}

export interface SyncUserExternalOrgsParams {
  actor: UserActor;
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
      actor: params.actor,
      trigger: 'jwt',
      externalIssuer: params.externalIssuer,
      externalOrgId: claim.id,
      name: claim.name,
      slug: claim.slug,
      externalRole: claim.role,
    });
    upserted.push(res);
    if (params.activeExternalOrgId && claim.id === params.activeExternalOrgId && res.linkStatus === 'active') {
      activeOrgId = res.orgId;
    }
  }

  const existing = await listUserExternalOrgs(db, params.actor.userId, params.externalIssuer);
  const revoked: SyncExternalOrgRevokeMemberResult[] = [];
  for (const org of existing) {
    if (seen.has(org.externalOrgId)) continue;
    if (org.tenantStatus === 'closed') continue;
    const res = await runtime.executeOrgless<SyncExternalOrgRevokeMemberResult>(
      'kernel.org.sync_external',
      {
        action: 'revoke_member',
        trigger: 'jwt',
        externalIssuer: params.externalIssuer,
        externalOrgId: org.externalOrgId,
      },
      { actor: params.actor },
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

// Suspends an externally linked org via the system worker runtime (never hard-deletes financial/audit data).
export async function suspendExternalOrg(
  workerRuntime: Runtime,
  db: Db,
  params: SuspendExternalOrgParams,
): Promise<SyncExternalOrgSuspendResult | null> {
  const found = await lookupExternalOrg(db, params.externalIssuer, params.externalOrgId);
  if (!found) return null;
  return workerRuntime.execute<SyncExternalOrgSuspendResult>(
    'kernel.org.sync_external_system',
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

export const EXTERNAL_ORG_SLUG_LOCKED_CODE = 'EXTERNAL_ORG_SLUG_LOCKED';

// Returns true when an org is linked to an external OIDC directory via ludy_kernel.org_external_link.
export async function isOrgExternallySynced(db: Db, orgId: string): Promise<boolean> {
  const row = await db
    .selectFrom('ludy_kernel.org_external_link')
    .select('id')
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return row !== undefined;
}

// Server-side slug read-only guard for externally synced orgs (ADR-0068 Step 3, #8039):
// Any command or handler that mutates ludy_kernel.tenant.slug must call assertOrgSlugMutable(ctx.trx, ctx.orgId)
// before updating the slug column. Refuses externally synced orgs with a 403 DomainError while allowing local orgs.
export async function assertOrgSlugMutable(db: Db, orgId: string): Promise<void> {
  if (await isOrgExternallySynced(db, orgId)) {
    throw new DomainError(
      EXTERNAL_ORG_SLUG_LOCKED_CODE,
      403,
      'Đường dẫn tổ chức được đồng bộ từ hệ thống đăng nhập và không thể thay đổi',
    );
  }
}
