// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// Network-free single-write-path commands and queries for hosted custom domains, sealed DKIM keys,
// DNS verification state, and company-provisioned mailbox lifecycle (create, alias, suspend, resume,
// and R3 fresh-MFA offboarding transfer).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  columns,
  plainLine,
  tableWrite,
  zMailHostedDomainBeginClaimReleaseInput,
  zMailHostedDomainBeginClaimReleaseResult,
  zMailHostedDomainCompleteClaimReleaseInput,
  zMailHostedDomainCompleteClaimReleaseResult,
  zMailHostedDomainListInput,
  zMailHostedDomainRecordCheckInput,
  zMailHostedDomainRegisterInput,
  zMailHostedDomainRemoveInput,
  zMailHostedDomainRemoveResult,
  zMailHostedDomainVerifyInput,
  zMailHostedDomainView,
  zMailHostedMailboxAckRevokeInput,
  zMailHostedMailboxAckRevokeResult,
  zMailHostedMailboxAliasSetInput,
  zMailHostedMailboxBeginPasswordResetInput,
  zMailHostedMailboxBeginPasswordResetResult,
  zMailHostedMailboxCreateInput,
  zMailHostedMailboxGetInput,
  zMailHostedMailboxGetResult,
  zMailHostedMailboxListInput,
  zMailHostedMailboxRecordPasswordResetInput,
  zMailHostedMailboxResetPasswordResult,
  zMailHostedMailboxStatusActionInput,
  zMailHostedMailboxTransferInput,
  zMailHostedMailboxTransferPreflightInput,
  zMailHostedMailboxTransferPreflightResult,
  zMailHostedMailboxTransferResult,
  zMailHostedMailboxView,
  type MailFolderKind,
  type MailHostedDmarcPolicy,
  type MailHostedDomainBeginClaimReleaseResult,
  type MailHostedDomainCompleteClaimReleaseResult,
  type MailHostedDomainListResult,
  type MailHostedDomainRemoveResult,
  type MailHostedDomainStatus,
  type MailHostedDomainView,
  type MailHostedMailboxAckRevokeResult,
  type MailHostedMailboxBeginPasswordResetResult,
  type MailHostedMailboxGetResult,
  type MailHostedMailboxListResult,
  type MailHostedMailboxResetPasswordResult,
  type MailHostedMailboxTransferPreflightResult,
  type MailHostedMailboxTransferResult,
  type MailHostedMailboxView,
  type MailHostedProvisioningProvider,
  type MailMailboxStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  HOSTED_FAILING_HOLD_LIMIT_SECONDS,
  HOSTED_NEXT_CHECK_SECONDS,
  HOSTED_RECHECK_MIN_SECONDS,
  MAX_HOSTED_DOMAINS_PER_ORG,
  archiveFolderNameForAddress,
  buildHostedDomainRecordViews,
  defaultMxTargetForDomain,
  nextHostedDomainStatus,
  normalizeHostedEmailAddress,
  normalizeHostedMailDomain,
  normalizeHostedSpfInclude,
} from './hosted-dkim.ts';
import { MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT } from './mailboxes.ts';
import { mailManifest } from './manifest.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const STALE_HOSTED_REVOKE_SWEEP_MS = 10 * 60 * 1000;
const PASSWORD_RESET_RECORD_COMMAND = 'mail.hosted_mailbox.record_password_reset';

const KERNEL_IDEMPOTENCY_KEY_TABLES = {
  ludy_kernel: {
    idempotency_key: columns(['org_id', 'actor_key', 'key', 'command', 'request_sha256', 'created_at'], {
      response: 'pii',
    }),
  },
};

interface StoredPasswordResetInProgressState {
  state: 'in_progress';
  mailboxId: string;
  claimedAt: string;
}

function buildPasswordResetRequestHash(orgId: string, actorKey: string, mailboxId: string): string {
  return createHash('sha256')
    .update(`${orgId}\0${actorKey}\0${PASSWORD_RESET_RECORD_COMMAND}\0${mailboxId}`)
    .digest('hex');
}

function isStoredPasswordResetInProgress(value: unknown): value is StoredPasswordResetInProgressState {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.state === 'in_progress' && typeof v.mailboxId === 'string' && typeof v.claimedAt === 'string';
}

function parseStoredPasswordResetCompleted(value: unknown): MailHostedMailboxResetPasswordResult | null {
  if (value === null || typeof value !== 'object' || !('value' in value)) return null;
  const parsed = zMailHostedMailboxResetPasswordResult.safeParse((value as { value?: unknown }).value);
  return parsed.success ? parsed.data : null;
}

export const MAIL_HOSTED_DOMAIN_REGISTERED_EVENT = 'mail.hosted_domain.registered';
export const MAIL_HOSTED_DOMAIN_REMOVED_EVENT = 'mail.hosted_domain.removed';
export const MAIL_HOSTED_DOMAIN_CLAIM_RELEASE_REQUESTED_EVENT = 'mail.hosted_domain.claim_release_requested';
export const MAIL_HOSTED_DOMAIN_CLAIM_RELEASED_EVENT = 'mail.hosted_domain.claim_released';
export const MAIL_HOSTED_MAILBOX_CREATED_EVENT = 'mail.hosted_mailbox.created';
export const MAIL_HOSTED_MAILBOX_ALIASES_UPDATED_EVENT = 'mail.hosted_mailbox.aliases_updated';
export const MAIL_HOSTED_MAILBOX_SUSPENDED_EVENT = 'mail.hosted_mailbox.suspended';
export const MAIL_HOSTED_MAILBOX_RESUMED_EVENT = 'mail.hosted_mailbox.resumed';
export const MAIL_HOSTED_MAILBOX_TRANSFERRED_EVENT = 'mail.hosted_mailbox.transferred';
export const MAIL_HOSTED_MAILBOX_PASSWORD_RESET_EVENT = 'mail.hosted_mailbox.password_reset';
export const MAIL_HOSTED_MAILBOX_PASSWORD_ROTATED_NOTICE = 'mail.hosted_mailbox_password_rotated';
export const MAIL_HOSTED_DOMAIN_OWNERSHIP_FAILING_NOTICE = 'mail.hosted_domain_ownership_failing';

const DEFAULT_HOSTED_FOLDERS: ReadonlyArray<{ providerFolderId: string; name: string; kind: MailFolderKind; sortOrder: number }> = [
  { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
  { providerFolderId: 'SENT', name: 'Sent', kind: 'sent', sortOrder: 20 },
  { providerFolderId: 'DRAFTS', name: 'Drafts', kind: 'drafts', sortOrder: 30 },
  { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
  { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
  { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
];

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
const isoOrNull = (value: Date | string | null | undefined): string | null => (value ? isoOf(value) : null);

function requireHumanAdmin(
  ctx: Pick<CommandContext | QueryContext, 'actor' | 'role' | 'agent' | 'memberVy'>,
): { userId: string; orgRole: MemberRole } {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp !== undefined ||
    ctx.actor.extension !== undefined ||
    ctx.agent != null ||
    ctx.memberVy != null ||
    !ctx.role ||
    !ADMINS.includes(ctx.role)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới được quản lý tên miền và hộp thư công ty');
  }
  return { userId: ctx.actor.userId, orgRole: ctx.role };
}

function requireSystem(ctx: Pick<CommandContext | QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới được ghi kết quả kiểm tra DNS');
  }
}

function mapHostedDbError(error: unknown): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.includes('HOSTED_DKIM_KEY_FORBIDDEN') ||
    msg.includes('HOSTED_DOMAIN_CHECK_SYSTEM_ONLY') ||
    msg.includes('HOSTED_DOMAIN_STATE') ||
    msg.includes('HOSTED_DOMAIN_IMMUTABLE') ||
    msg.includes('NO_CONTEXT')
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Không có quyền thao tác khóa DKIM hoặc trạng thái tên miền');
  }
  if (msg.includes('HOSTED_DOMAIN_NOT_FOUND')) {
    throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
  }
  if (msg.includes('HOSTED_DKIM_KEY_EXISTS')) {
    throw new DomainError('HOSTED_DKIM_KEY_EXISTS', 409, 'Tên miền này đã có khóa DKIM được niêm phong');
  }
  throw error;
}

interface HostedDomainRow {
  id: string;
  domain: string;
  provisioning_provider: MailHostedProvisioningProvider;
  status: MailHostedDomainStatus;
  dkim_selector: string;
  dkim_public_key: string;
  mx_target: string | null;
  spf_include: string | null;
  mx_verified: boolean;
  spf_verified: boolean;
  dkim_verified: boolean;
  dmarc_verified: boolean;
  dmarc_policy: MailHostedDmarcPolicy | null;
  mx_diagnostic: string | null;
  spf_diagnostic: string | null;
  dkim_diagnostic: string | null;
  dmarc_diagnostic: string | null;
  check_error: string | null;
  held_elsewhere: boolean;
  mx_verified_at: Date | string | null;
  spf_verified_at: Date | string | null;
  dkim_verified_at: Date | string | null;
  dmarc_verified_at: Date | string | null;
  checked_at: Date | string | null;
  check_requested_at: Date | string | null;
  verified_at: Date | string | null;
  failing_since: Date | string | null;
  unavailable_since: Date | string | null;
  ownership_lost_since: Date | string | null;
  claim_release_started_at: Date | string | null;
  claim_release_deleting_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface HostedMailboxRow {
  id: string;
  hosted_domain_id: string | null;
  email_address: string;
  display_name: string;
  status: MailMailboxStatus;
  hosted_external_id: string | null;
  hosted_quota_bytes: string | number | null;
  hosted_aliases: string[];
  hosted_transferred_to_mailbox_id: string | null;
  hosted_transferred_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toHostedDomainView(row: HostedDomainRow, mailboxCount: number): MailHostedDomainView {
  const mxTarget = defaultMxTargetForDomain(row.domain, row.mx_target);
  const checkedAt = isoOrNull(row.checked_at);
  const records = buildHostedDomainRecordViews({
    domain: row.domain,
    dkimSelector: row.dkim_selector,
    dkimPublicKey: row.dkim_public_key,
    mxTarget,
    spfInclude: row.spf_include,
    checkedAt,
    mxVerified: row.mx_verified,
    spfVerified: row.spf_verified,
    dkimVerified: row.dkim_verified,
    dmarcVerified: row.dmarc_verified,
    mxVerifiedAt: isoOrNull(row.mx_verified_at),
    spfVerifiedAt: isoOrNull(row.spf_verified_at),
    dkimVerifiedAt: isoOrNull(row.dkim_verified_at),
    dmarcVerifiedAt: isoOrNull(row.dmarc_verified_at),
    mxDiagnostic: row.mx_diagnostic,
    spfDiagnostic: row.spf_diagnostic,
    dkimDiagnostic: row.dkim_diagnostic,
    dmarcDiagnostic: row.dmarc_diagnostic,
  });
  return zMailHostedDomainView.parse({
    id: row.id,
    domain: row.domain,
    provisioningProvider: row.provisioning_provider,
    status: row.status,
    dkimSelector: row.dkim_selector,
    mxTarget,
    spfInclude: row.spf_include,
    mxVerified: row.mx_verified,
    spfVerified: row.spf_verified,
    dkimVerified: row.dkim_verified,
    dmarcVerified: row.dmarc_verified,
    dmarcPolicy: row.dmarc_policy,
    checkError: row.check_error,
    heldElsewhere: row.held_elsewhere,
    records,
    checkedAt,
    checkRequestedAt: isoOrNull(row.check_requested_at),
    verifiedAt: isoOrNull(row.verified_at),
    failingSince: isoOrNull(row.failing_since),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
    mailboxCount,
  });
}

function toHostedMailboxView(
  row: HostedMailboxRow,
  domain: { domain: string; provisioning_provider: MailHostedProvisioningProvider },
  options: { operatorManaged?: boolean; operatorActionHint?: string | null } = {},
): MailHostedMailboxView {
  const quotaRaw = row.hosted_quota_bytes;
  const quotaBytes = quotaRaw === null || quotaRaw === undefined ? null : Number(quotaRaw);
  return zMailHostedMailboxView.parse({
    id: row.id,
    hostedDomainId: row.hosted_domain_id,
    domain: domain.domain,
    emailAddress: row.email_address,
    displayName: row.display_name,
    status: row.status,
    provisioningProvider: domain.provisioning_provider,
    externalId: row.hosted_external_id,
    quotaBytes: quotaBytes !== null && Number.isFinite(quotaBytes) ? Math.trunc(quotaBytes) : null,
    aliases: Array.isArray(row.hosted_aliases) ? row.hosted_aliases : [],
    transferredToMailboxId: row.hosted_transferred_to_mailbox_id,
    transferredAt: isoOrNull(row.hosted_transferred_at),
    operatorManaged: options.operatorManaged ?? domain.provisioning_provider === 'external_imap',
    operatorActionHint: options.operatorActionHint ?? null,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

async function seedHostedFolders(ctx: CommandContext, mailboxId: string): Promise<void> {
  for (const folder of DEFAULT_HOSTED_FOLDERS) {
    await ctx.trx
      .insertInto('ludy_mail.folder')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailboxId,
        kind: folder.kind,
        name: folder.name,
        provider_folder_id: folder.providerFolderId,
        sort_order: folder.sortOrder,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'provider_folder_id']).doNothing())
      .execute();
  }
}

// ============================================================================
// Hosted Custom Domain Commands & Queries
// ============================================================================

export const mailHostedDomainRegister = defineCommand({
  name: 'mail.hosted_domain.register',
  input: zMailHostedDomainRegisterInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_domain', [
      'id',
      'domain',
      'provisioning_provider',
      'dkim_selector',
      'dkim_public_key',
      'mx_target',
      'spf_include',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_dkim_key', ['hosted_domain_id', 'selector', 'key_id', 'envelope']),
  ],
  handler: async (ctx, input): Promise<MailHostedDomainView> => {
    const { userId } = requireHumanAdmin(ctx);
    const domain = normalizeHostedMailDomain(input.domain);
    if (!domain) {
      throw new DomainError(
        'HOSTED_DOMAIN_INVALID',
        422,
        'Hãy nhập tên miền công khai hợp lệ của doanh nghiệp (ví dụ congty.vn)',
      );
    }
    const mxTarget = input.mxTarget ? normalizeHostedMailDomain(input.mxTarget) : defaultMxTargetForDomain(domain);
    if (!mxTarget) {
      throw new DomainError('HOSTED_DOMAIN_MX_INVALID', 422, 'Máy chủ MX đích phải là tên miền công khai hợp lệ');
    }
    let spfInclude: string | null = null;
    if (input.spfInclude) {
      spfInclude = normalizeHostedSpfInclude(input.spfInclude);
      if (!spfInclude) {
        throw new DomainError('HOSTED_DOMAIN_SPF_INVALID', 422, 'Giá trị SPF include không hợp lệ');
      }
    }

    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!member || !ADMINS.includes(member.role as MemberRole)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được đăng ký tên miền hộp thư công ty');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_mail.hosted_domain:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain'])
      .where('org_id', '=', ctx.orgId)
      .execute();

    if (existing.some((d) => d.domain === domain)) {
      throw new DomainError('HOSTED_DOMAIN_EXISTS', 409, 'Tên miền này đã được đăng ký trong tổ chức của bạn');
    }
    if (existing.some((d) => d.id === input.hostedDomainId)) {
      throw new DomainError('HOSTED_DOMAIN_ID_CONFLICT', 409, 'Mã tên miền đã tồn tại');
    }
    if (existing.length >= MAX_HOSTED_DOMAINS_PER_ORG) {
      throw new DomainError(
        'HOSTED_DOMAIN_LIMIT',
        409,
        `Mỗi tổ chức có tối đa ${MAX_HOSTED_DOMAINS_PER_ORG} tên miền hộp thư công ty`,
      );
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_mail.hosted_domain')
      .values({
        org_id: ctx.orgId,
        id: input.hostedDomainId,
        domain,
        provisioning_provider: input.provisioningProvider,
        dkim_selector: input.dkimSelector,
        dkim_public_key: input.dkimPublicKey,
        mx_target: mxTarget,
        spf_include: spfInclude,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch(mapHostedDbError)) as unknown as HostedDomainRow;

    await sql`
      SELECT ludy_mail.hosted_dkim_key_put(
        ${inserted.id}::uuid,
        ${inserted.dkim_selector}::text,
        ${input.credential.keyId}::text,
        pg_catalog.decode(${input.credential.envelope}, 'base64')
      )`
      .execute(ctx.trx)
      .catch(mapHostedDbError);

    await ctx.emit(MAIL_HOSTED_DOMAIN_REGISTERED_EVENT, {
      hostedDomainId: inserted.id,
      domain: inserted.domain,
      provisioningProvider: inserted.provisioning_provider,
    });
    ctx.audit({
      hostedDomainId: inserted.id,
      domain: inserted.domain,
      provisioningProvider: inserted.provisioning_provider,
    });

    return toHostedDomainView(inserted, 0);
  },
});

export const mailHostedDomainVerify = defineCommand({
  name: 'mail.hosted_domain.verify',
  input: zMailHostedDomainVerifyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_domain', ['check_requested_at', 'next_check_at', 'updated_at'])],
  handler: async (ctx, input): Promise<{ id: string; domain: string; queued: true }> => {
    requireHumanAdmin(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'checked_at', 'check_requested_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }

    const recentMs = Math.max(
      row.checked_at ? new Date(row.checked_at).getTime() : 0,
      row.check_requested_at ? new Date(row.check_requested_at).getTime() : 0,
    );
    if (recentMs > 0 && ctx.now.getTime() - recentMs < HOSTED_RECHECK_MIN_SECONDS * 1000) {
      throw new DomainError(
        'CHECK_TOO_SOON',
        409,
        'Vừa kiểm tra DNS xong. Vui lòng đợi một phút rồi kiểm tra lại',
        { retryAfterSeconds: HOSTED_RECHECK_MIN_SECONDS },
      );
    }

    await ctx.trx
      .updateTable('ludy_mail.hosted_domain')
      .set({
        check_requested_at: ctx.now,
        next_check_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute()
      .catch(mapHostedDbError);

    ctx.audit({ hostedDomainId: row.id, domain: row.domain });
    return { id: row.id, domain: row.domain, queued: true };
  },
});

export const mailHostedDomainRecordCheck = defineCommand({
  name: 'mail.hosted_domain.record_check',
  input: zMailHostedDomainRecordCheckInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  // System-only worker command that updates ludy_mail.hosted_domain and inserts pre-release
  // owner/admin warnings into ludy_kernel.notification (#13566).
  handler: async (ctx, input): Promise<{ status: MailHostedDomainStatus; releaseQueued?: boolean }> => {
    requireSystem(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as HostedDomainRow | undefined;

    if (!row) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }

    const previous = row.status;
    // Serialize concurrent DNS checks for the same domain across orgs before checking held_elsewhere.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_mail.hosted_domain.claim:${row.domain}`}, 0))`.execute(
      ctx.trx,
    );
    const heldElsewhere =
      !input.unavailable &&
      (
        await sql<{ held: boolean }>`SELECT ludy_mail.hosted_domain_held_elsewhere(${row.domain}) AS held`.execute(ctx.trx)
      ).rows[0]?.held === true;

    const ownershipLostConclusively =
      !input.unavailable &&
      input.mxChecked !== false &&
      input.dkimChecked !== false &&
      !input.mxVerified &&
      !input.dkimVerified;
    const ownershipProven = !input.unavailable && (input.mxVerified || input.dkimVerified);
    // Exclude time spent in a DNS resolver outage from the 7-day ownership-loss countdown by shifting
    // ownership_lost_since forward by the outage duration when lookups recover (#13566).
    const rawOwnershipLostMs = row.ownership_lost_since ? new Date(row.ownership_lost_since).getTime() : null;
    const outageShiftMs =
      !input.unavailable && rawOwnershipLostMs !== null && row.unavailable_since !== null
        ? Math.max(0, ctx.now.getTime() - new Date(row.unavailable_since).getTime())
        : 0;
    const existingOwnershipLostMs =
      rawOwnershipLostMs !== null ? Math.min(ctx.now.getTime(), rawOwnershipLostMs + outageShiftMs) : null;

    const step = nextHostedDomainStatus(
      previous,
      {
        mxVerified: input.mxVerified,
        spfVerified: input.spfVerified,
        dkimVerified: input.dkimVerified,
        dmarcVerified: input.dmarcVerified,
        dmarcPolicy: input.dmarcPolicy ?? null,
        unavailable: input.unavailable,
      },
      heldElsewhere,
      {
        nowMs: ctx.now.getTime(),
        unavailableSinceMs: row.unavailable_since ? new Date(row.unavailable_since).getTime() : null,
        failingSinceMs: row.failing_since ? new Date(row.failing_since).getTime() : null,
        ownershipLostSinceMs: existingOwnershipLostMs,
        ownershipLostConclusively,
      },
    );

    // Resolver outages (input.unavailable) and DNS hygiene issues (SPF/DMARC-only while MX or DKIM verifies)
    // must never start a destructive claim release; if DNS conclusively verifies again BEFORE deletion begins
    // (claim_release_deleting_at IS NULL), cancel the pending release. Once deletion has started, always finish it (#13566).
    const releaseAlreadyStarted = row.claim_release_started_at !== null;
    const deletionCommitted = row.claim_release_deleting_at !== null;
    const recoveredBeforeDelete =
      releaseAlreadyStarted && !deletionCommitted && !input.unavailable && (step.status === 'verified' || ownershipProven);
    const wantsReleaseHold =
      deletionCommitted ||
      (!input.unavailable &&
        !recoveredBeforeDelete &&
        (releaseAlreadyStarted || (previous === 'failing' && ownershipLostConclusively && step.status === 'pending')));
    let releaseQueued = deletionCommitted || (releaseAlreadyStarted && !recoveredBeforeDelete && !input.unavailable);
    if (wantsReleaseHold && !releaseQueued) {
      // Hold the global domain claim until durable worker-side Stalwart revocation removes all principals
      // and cross-domain aliases under this domain (#13566).
      const liveDomainMailbox = await ctx.trx
        .selectFrom('ludy_mail.mailbox_account')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('scope', '=', 'shared')
        .where('hosted_domain_id', '=', row.id)
        .where('status', '<>', 'disconnected')
        .limit(1)
        .executeTakeFirst();
      const domainSuffix = `@${row.domain.toLowerCase()}`;
      const externalAliasHolder = liveDomainMailbox
        ? undefined
        : await ctx.trx
            .selectFrom('ludy_mail.mailbox_account')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('scope', '=', 'shared')
            .where('hosted_domain_id', 'is not', null)
            .where('status', '<>', 'disconnected')
            .where(
              sql<boolean>`EXISTS (
                SELECT 1
                FROM pg_catalog.unnest(hosted_aliases) AS a(addr)
                WHERE pg_catalog.right(pg_catalog.lower(a.addr), pg_catalog.length(${domainSuffix})) = ${domainSuffix}
              )`,
            )
            .limit(1)
            .executeTakeFirst();
      if (liveDomainMailbox || externalAliasHolder) {
        releaseQueued = true;
      }
    }

    const effectiveStatus: MailHostedDomainStatus = releaseQueued
      ? 'failing'
      : input.unavailable && previous === 'failing'
        ? 'failing'
        : step.status;
    const releasedHold = previous === 'failing' && effectiveStatus === 'pending';
    const nextOwnershipLostSince = deletionCommitted
      ? row.ownership_lost_since
        ? new Date(row.ownership_lost_since)
        : ctx.now
      : effectiveStatus === 'pending' || effectiveStatus === 'verified' || ownershipProven
        ? null
        : ownershipLostConclusively
          ? existingOwnershipLostMs !== null
            ? new Date(existingOwnershipLostMs)
            : ctx.now
          : existingOwnershipLostMs !== null
            ? new Date(existingOwnershipLostMs)
            : null;
    const nextClaimReleaseStartedAt = recoveredBeforeDelete
      ? null
      : releaseQueued
        ? row.claim_release_started_at
          ? new Date(row.claim_release_started_at)
          : ctx.now
        : input.unavailable && row.claim_release_started_at
          ? new Date(row.claim_release_started_at)
          : null;
    const nextCheckAt = new Date(ctx.now.getTime() + step.nextCheckSeconds * 1000);

    const nextMx = input.mxChecked === false ? row.mx_verified : input.mxVerified;
    const nextSpf = input.spfChecked === false ? row.spf_verified : input.spfVerified;
    const nextDkim = input.dkimChecked === false ? row.dkim_verified : input.dkimVerified;
    const nextDmarc = input.dmarcChecked === false ? row.dmarc_verified : input.dmarcVerified;

    const nextMxDiag = input.mxChecked === false ? (input.mxDiagnostic ?? 'DNS_LOOKUP_FAILED') : (input.mxDiagnostic ?? (nextMx ? 'OK' : null));
    const nextSpfDiag = input.spfChecked === false ? (input.spfDiagnostic ?? 'DNS_LOOKUP_FAILED') : (input.spfDiagnostic ?? (nextSpf ? 'OK' : null));
    const nextDkimDiag = input.dkimChecked === false ? (input.dkimDiagnostic ?? 'DNS_LOOKUP_FAILED') : (input.dkimDiagnostic ?? (nextDkim ? 'OK' : null));
    const nextDmarcDiag = input.dmarcChecked === false ? (input.dmarcDiagnostic ?? 'DNS_LOOKUP_FAILED') : (input.dmarcDiagnostic ?? (nextDmarc ? 'OK' : null));

    const nextDmarcPolicy: MailHostedDmarcPolicy | null =
      input.dmarcChecked === false ? row.dmarc_policy : (input.dmarcPolicy ?? null);

    await ctx.trx
      .updateTable('ludy_mail.hosted_domain')
      .set({
        status: effectiveStatus,
        mx_verified: nextMx,
        spf_verified: nextSpf,
        dkim_verified: nextDkim,
        dmarc_verified: nextDmarc,
        dmarc_policy: nextDmarcPolicy,
        mx_diagnostic: nextMxDiag,
        spf_diagnostic: nextSpfDiag,
        dkim_diagnostic: nextDkimDiag,
        dmarc_diagnostic: nextDmarcDiag,
        check_error: input.unavailable ? 'dns_unavailable' : null,
        held_elsewhere: step.heldElsewhere,
        mx_verified_at: nextMx ? (row.mx_verified_at ? new Date(row.mx_verified_at) : ctx.now) : null,
        spf_verified_at: nextSpf ? (row.spf_verified_at ? new Date(row.spf_verified_at) : ctx.now) : null,
        dkim_verified_at: nextDkim ? (row.dkim_verified_at ? new Date(row.dkim_verified_at) : ctx.now) : null,
        dmarc_verified_at: nextDmarc ? (row.dmarc_verified_at ? new Date(row.dmarc_verified_at) : ctx.now) : null,
        verified_at:
          effectiveStatus === 'pending'
            ? null
            : effectiveStatus === 'verified' && previous !== 'verified'
              ? ctx.now
              : row.verified_at
                ? new Date(row.verified_at)
                : ctx.now,
        failing_since: effectiveStatus === 'failing' ? (row.failing_since ? new Date(row.failing_since) : ctx.now) : null,
        unavailable_since: input.unavailable
          ? releasedHold
            ? null
            : row.unavailable_since
              ? new Date(row.unavailable_since)
              : ctx.now
          : null,
        ownership_lost_since: nextOwnershipLostSince,
        claim_release_started_at: nextClaimReleaseStartedAt,
        checked_at: ctx.now,
        next_check_at: nextCheckAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute()
      .catch(mapHostedDbError);

    // Warn org owners and admins before destructive 7-day domain claim release whenever ownership is conclusively lost (#13566).
    if (ownershipLostConclusively && effectiveStatus === 'failing' && nextOwnershipLostSince !== null) {
      const orgAdmins = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('role', 'in', ['owner', 'admin'])
        .execute();
      if (orgAdmins.length > 0) {
        const dedupeDay = nextOwnershipLostSince.toISOString().slice(0, 10);
        const dedupeKey = `${MAIL_HOSTED_DOMAIN_OWNERSHIP_FAILING_NOTICE}:${row.id}:${dedupeDay}`;
        await ctx.trx
          .insertInto('ludy_kernel.notification')
          .values(
            orgAdmins.map((admin) => ({
              org_id: ctx.orgId,
              user_id: admin.user_id,
              kind: MAIL_HOSTED_DOMAIN_OWNERSHIP_FAILING_NOTICE,
              dedupe_key: dedupeKey,
              event_id: null,
              subject_type: 'mail.hosted_domain',
              subject_id: row.id,
              detail: JSON.stringify({
                hostedDomainId: row.id,
                domain: row.domain,
              }),
              created_at: ctx.now,
            })),
          )
          .onConflict((oc) => oc.columns(['org_id', 'user_id', 'dedupe_key']).doNothing())
          .execute();
      }
    }

    if (releaseQueued) {
      await ctx.emit(MAIL_HOSTED_DOMAIN_CLAIM_RELEASE_REQUESTED_EVENT, {
        hostedDomainId: row.id,
      });
    } else if (effectiveStatus !== 'pending' && row.provisioning_provider !== 'external_imap') {
      // Self-healing sweep: re-queue any remotely managed hosted mailboxes whose member-offboard rotation has
      // stayed unacknowledged past STALE_HOSTED_REVOKE_SWEEP_MS (operator-managed external_imap stays marked until admin reset, #13566).
      const staleCutoff = new Date(ctx.now.getTime() - STALE_HOSTED_REVOKE_SWEEP_MS);
      const staleRevokes = await ctx.trx
        .selectFrom('ludy_mail.mailbox_account')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('scope', '=', 'shared')
        .where('hosted_domain_id', '=', row.id)
        .where('status', '<>', 'disconnected')
        .where('hosted_revoke_requested_at', 'is not', null)
        .where('hosted_revoke_requested_at', '<=', staleCutoff)
        .orderBy('id', 'asc')
        .limit(200)
        .execute();
      if (staleRevokes.length > 0) {
        await ctx.emit(MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT, {
          userId: '00000000-0000-0000-0000-000000000000',
          mailboxIds: staleRevokes.map((m) => m.id),
          suspendMailboxIds: staleRevokes.filter((m) => m.status === 'suspended').map((m) => m.id),
        });
      }
    }

    ctx.audit({
      hostedDomainId: row.id,
      domain: row.domain,
      previous,
      status: effectiveStatus,
      heldElsewhere: step.heldElsewhere,
      unavailable: input.unavailable,
      releaseQueued,
    });

    return releaseQueued ? { status: effectiveStatus, releaseQueued: true } : { status: effectiveStatus };
  },
});

export const mailHostedDomainBeginClaimRelease = defineCommand({
  name: 'mail.hosted_domain.begin_claim_release',
  input: zMailHostedDomainBeginClaimReleaseInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  runsWhenOff: 'Locking a hosted domain claim release before deleting upstream principals must succeed while Mail is off.',
  writes: [tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_domain', ['claim_release_deleting_at', 'updated_at'])],
  handler: async (ctx, input): Promise<MailHostedDomainBeginClaimReleaseResult> => {
    requireSystem(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as HostedDomainRow | undefined;

    if (!row) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_mail.hosted_domain.claim:${row.domain}`}, 0))`.execute(
      ctx.trx,
    );

    const ownershipElapsedMs = row.ownership_lost_since
      ? Math.max(0, ctx.now.getTime() - new Date(row.ownership_lost_since).getTime())
      : 0;
    if (
      row.status !== 'failing' ||
      row.claim_release_started_at === null ||
      row.ownership_lost_since === null ||
      ownershipElapsedMs < HOSTED_FAILING_HOLD_LIMIT_SECONDS * 1000
    ) {
      ctx.audit({ hostedDomainId: row.id, domain: row.domain, started: false, status: row.status });
      return zMailHostedDomainBeginClaimReleaseResult.parse({
        id: row.id,
        started: false,
        status: row.status,
      });
    }

    if (row.claim_release_deleting_at === null) {
      await ctx.trx
        .updateTable('ludy_mail.hosted_domain')
        .set({
          claim_release_deleting_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute()
        .catch(mapHostedDbError);
    }

    ctx.audit({ hostedDomainId: row.id, domain: row.domain, started: true, status: row.status });
    return zMailHostedDomainBeginClaimReleaseResult.parse({
      id: row.id,
      started: true,
      status: row.status,
    });
  },
});

export const mailHostedDomainCompleteClaimRelease = defineCommand({
  name: 'mail.hosted_domain.complete_claim_release',
  input: zMailHostedDomainCompleteClaimReleaseInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  runsWhenOff: 'Recording completed upstream hosted mailbox revocation and releasing the domain claim must succeed while Mail is off.',
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_domain', [
      'status',
      'held_elsewhere',
      'verified_at',
      'failing_since',
      'unavailable_since',
      'ownership_lost_since',
      'claim_release_started_at',
      'claim_release_deleting_at',
      'next_check_at',
      'updated_at',
    ]),
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', [
      'status',
      'hosted_aliases',
      'hosted_revoke_requested_at',
      'hosted_revoke_requested_user_ids',
      'sync_cursor',
      'updated_at',
    ]),
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_credential', ['mailbox_id']),
  ],
  handler: async (ctx, input): Promise<MailHostedDomainCompleteClaimReleaseResult> => {
    requireSystem(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as HostedDomainRow | undefined;

    if (!row) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_mail.hosted_domain.claim:${row.domain}`}, 0))`.execute(
      ctx.trx,
    );

    const ownershipElapsedMs = row.ownership_lost_since
      ? Math.max(0, ctx.now.getTime() - new Date(row.ownership_lost_since).getTime())
      : 0;
    if (
      row.status !== 'failing' ||
      row.claim_release_started_at === null ||
      row.claim_release_deleting_at === null ||
      row.ownership_lost_since === null ||
      ownershipElapsedMs < HOSTED_FAILING_HOLD_LIMIT_SECONDS * 1000
    ) {
      ctx.audit({
        hostedDomainId: row.id,
        domain: row.domain,
        skippedStatus: row.status,
        disconnectedCount: 0,
        detachedAliasCount: 0,
      });
      return zMailHostedDomainCompleteClaimReleaseResult.parse({
        id: row.id,
        status: row.status,
        disconnectedCount: 0,
        detachedAliasCount: 0,
      });
    }

    const liveMailboxes = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'shared')
      .where('hosted_domain_id', '=', row.id)
      .where('status', '<>', 'disconnected')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const revokedSet = new Set(input.revokedMailboxIds);
    const unrevoked = liveMailboxes.filter((m) => !revokedSet.has(m.id));
    if (unrevoked.length > 0) {
      throw new DomainError(
        'HOSTED_MAILBOX_REVOKE_INCOMPLETE',
        409,
        'Vẫn còn hộp thư công ty chưa được thu hồi trên máy chủ thư trước khi giải phóng tên miền',
      );
    }

    const domainSuffix = `@${row.domain.toLowerCase()}`;
    const externalHolders = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'hosted_aliases'])
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'shared')
      .where('hosted_domain_id', 'is not', null)
      .where('hosted_domain_id', '<>', row.id)
      .where('status', '<>', 'disconnected')
      .where(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(hosted_aliases) AS a(addr)
          WHERE pg_catalog.right(pg_catalog.lower(a.addr), pg_catalog.length(${domainSuffix})) = ${domainSuffix}
        )`,
      )
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const detachedSet = new Set(
      input.detachedExternalAliases.map((a) => `${a.mailboxId}:${a.aliasAddress.toLowerCase()}`),
    );
    for (const holder of externalHolders) {
      const currentAliases = Array.isArray(holder.hosted_aliases) ? holder.hosted_aliases : [];
      for (const alias of currentAliases) {
        if (alias.toLowerCase().endsWith(domainSuffix) && !detachedSet.has(`${holder.id}:${alias.toLowerCase()}`)) {
          throw new DomainError(
            'HOSTED_MAILBOX_REVOKE_INCOMPLETE',
            409,
            'Vẫn còn bí danh tên miền chưa được gỡ trên máy chủ thư trước khi giải phóng tên miền',
          );
        }
      }
    }

    for (const box of liveMailboxes) {
      await sql`SELECT ludy_mail.mailbox_credential_drop(${box.id}::uuid)`.execute(ctx.trx).catch(mapHostedDbError);
      await ctx.trx
        .updateTable('ludy_mail.mailbox_account')
        .set({
          status: 'disconnected',
          hosted_aliases: [],
          hosted_revoke_requested_at: null,
          hosted_revoke_requested_user_ids: [],
          sync_cursor: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', box.id)
        .execute();
    }

    let detachedAliasCount = 0;
    for (const holder of externalHolders) {
      const currentAliases = Array.isArray(holder.hosted_aliases) ? holder.hosted_aliases : [];
      const keptAliases = currentAliases.filter((a) => !a.toLowerCase().endsWith(domainSuffix));
      const removedHere = currentAliases.length - keptAliases.length;
      if (removedHere > 0) {
        detachedAliasCount += removedHere;
        await ctx.trx
          .updateTable('ludy_mail.mailbox_account')
          .set({
            hosted_aliases: keptAliases,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', holder.id)
          .execute();
      }
    }

    const nextCheckAt = new Date(ctx.now.getTime() + HOSTED_NEXT_CHECK_SECONDS.pending * 1000);
    await ctx.trx
      .updateTable('ludy_mail.hosted_domain')
      .set({
        status: 'pending',
        held_elsewhere: false,
        verified_at: null,
        failing_since: null,
        unavailable_since: null,
        ownership_lost_since: null,
        claim_release_started_at: null,
        claim_release_deleting_at: null,
        next_check_at: nextCheckAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute()
      .catch(mapHostedDbError);

    await ctx.emit(MAIL_HOSTED_DOMAIN_CLAIM_RELEASED_EVENT, {
      hostedDomainId: row.id,
      disconnectedCount: liveMailboxes.length,
      detachedAliasCount,
    });
    ctx.audit({
      hostedDomainId: row.id,
      domain: row.domain,
      disconnectedCount: liveMailboxes.length,
      detachedAliasCount,
    });

    return zMailHostedDomainCompleteClaimReleaseResult.parse({
      id: row.id,
      status: 'pending',
      disconnectedCount: liveMailboxes.length,
      detachedAliasCount,
    });
  },
});

export const mailHostedDomainRemove = defineCommand({
  name: 'mail.hosted_domain.remove',
  input: zMailHostedDomainRemoveInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_domain', ['domain']),
    tableWrite(mailManifest.tables, 'ludy_mail', 'hosted_dkim_key', ['hosted_domain_id']),
  ],
  handler: async (ctx, input): Promise<MailHostedDomainRemoveResult> => {
    requireHumanAdmin(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }

    const activeMailboxes = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('hosted_domain_id', '=', row.id)
      .where('status', '<>', 'disconnected')
      .limit(1)
      .execute();

    if (activeMailboxes.length > 0) {
      throw new DomainError(
        'HOSTED_DOMAIN_HAS_MAILBOXES',
        409,
        'Tên miền vẫn còn hộp thư công ty đang hoạt động hoặc tạm khóa; hãy xử lý hộp thư trước khi gỡ tên miền',
      );
    }

    await sql`SELECT ludy_mail.hosted_dkim_key_drop(${row.id}::uuid)`.execute(ctx.trx).catch(mapHostedDbError);

    await ctx.trx
      .deleteFrom('ludy_mail.hosted_domain')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await ctx.emit(MAIL_HOSTED_DOMAIN_REMOVED_EVENT, {
      hostedDomainId: row.id,
      domain: row.domain,
    });
    ctx.audit({ hostedDomainId: row.id, domain: row.domain, status: row.status });

    return zMailHostedDomainRemoveResult.parse({ id: row.id, removed: true });
  },
});

export const mailHostedDomainList = defineQuery({
  name: 'mail.hosted_domain.list',
  input: zMailHostedDomainListInput,
  access: ADMINS,
  handler: async (ctx): Promise<MailHostedDomainListResult> => {
    requireHumanAdmin(ctx);

    const rows = (await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('domain', 'asc')
      .execute()) as unknown as HostedDomainRow[];

    const counts = new Map<string, number>();
    if (rows.length > 0) {
      const mailboxRows = await ctx.trx
        .selectFrom('ludy_mail.mailbox_account')
        .select(['hosted_domain_id'])
        .where('org_id', '=', ctx.orgId)
        .where('hosted_domain_id', 'is not', null)
        .where('status', '<>', 'disconnected')
        .execute();
      for (const m of mailboxRows) {
        if (m.hosted_domain_id) {
          counts.set(m.hosted_domain_id, (counts.get(m.hosted_domain_id) ?? 0) + 1);
        }
      }
    }

    const domains = rows.map((r) => toHostedDomainView(r, counts.get(r.id) ?? 0));
    const provider: MailHostedProvisioningProvider = domains[0]?.provisioningProvider ?? 'sandbox';
    return { provider, domains };
  },
});

// ============================================================================
// Hosted Company Mailbox Lifecycle Commands & Queries
// ============================================================================

export const mailHostedMailboxList = defineQuery({
  name: 'mail.hosted_mailbox.list',
  input: zMailHostedMailboxListInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<MailHostedMailboxListResult> => {
    requireHumanAdmin(ctx);

    const domainRows = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    const domainById = new Map(
      domainRows.map((d) => [d.id, { domain: d.domain, provisioning_provider: d.provisioning_provider as MailHostedProvisioningProvider }]),
    );

    let q = ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select([
        'id',
        'hosted_domain_id',
        'email_address',
        'display_name',
        'status',
        'hosted_external_id',
        'hosted_quota_bytes',
        'hosted_aliases',
        'hosted_transferred_to_mailbox_id',
        'hosted_transferred_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('hosted_domain_id', 'is not', null);

    if (input.hostedDomainId) {
      q = q.where('hosted_domain_id', '=', input.hostedDomainId);
    }
    if (!input.includeDisconnected) {
      q = q.where('status', '<>', 'disconnected');
    }

    const rows = (await q.orderBy('email_address', 'asc').limit(input.limit).execute()) as unknown as HostedMailboxRow[];
    const mailboxes: MailHostedMailboxView[] = [];
    for (const row of rows) {
      if (!row.hosted_domain_id) continue;
      const dom = domainById.get(row.hosted_domain_id);
      if (!dom) continue;
      mailboxes.push(toHostedMailboxView(row, dom));
    }

    return { mailboxes };
  },
});

export const mailHostedMailboxGet = defineQuery({
  name: 'mail.hosted_mailbox.get',
  input: zMailHostedMailboxGetInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<MailHostedMailboxGetResult> => {
    requireHumanAdmin(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select([
        'id',
        'scope',
        'hosted_domain_id',
        'email_address',
        'display_name',
        'status',
        'hosted_external_id',
        'hosted_quota_bytes',
        'hosted_aliases',
        'hosted_transferred_to_mailbox_id',
        'hosted_transferred_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst()) as unknown as (HostedMailboxRow & { scope: string }) | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Thao tác này chỉ áp dụng cho hộp thư công ty được cấp phát');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }

    return zMailHostedMailboxGetResult.parse({
      mailbox: toHostedMailboxView(row, {
        domain: domainRow.domain,
        provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider,
      }),
      domainStatus: domainRow.status as MailHostedDomainStatus,
    });
  },
});

export const mailHostedMailboxCreate = defineCommand({
  name: 'mail.hosted_mailbox.create',
  input: zMailHostedMailboxCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', [
      'scope',
      'owner_user_id',
      'provider',
      'email_address',
      'display_name',
      'status',
      'hosted_domain_id',
      'hosted_external_id',
      'hosted_quota_bytes',
      'hosted_aliases',
      'created_at',
      'updated_at',
    ]),
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_member', ['mailbox_id', 'user_id', 'role', 'added_by', 'created_at', 'updated_at']),
    tableWrite(mailManifest.tables, 'ludy_mail', 'folder', ['mailbox_id', 'kind', 'name', 'provider_folder_id', 'sort_order', 'created_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<MailHostedMailboxView> => {
    const { userId } = requireHumanAdmin(ctx);

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.hostedDomainId)
      .forKeyShare()
      .executeTakeFirst();

    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
    }
    if (domainRow.claim_release_started_at !== null) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (domainRow.status === 'failing') {
      throw new DomainError('HOSTED_DOMAIN_FAILING', 409, 'Bản ghi DNS của tên miền đang lỗi; hãy khắc phục và kiểm tra lại trước khi tạo hộp thư');
    }
    if (domainRow.status !== 'verified') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tên miền cần xác minh DNS xong trước khi cấp phát hộp thư công ty');
    }

    const emailAddress = normalizeHostedEmailAddress(`${input.localPart}@${domainRow.domain}`);
    if (!emailAddress) {
      throw new DomainError('HOSTED_MAILBOX_INVALID', 422, 'Địa chỉ hộp thư công ty không hợp lệ');
    }
    const displayName = plainLine(input.displayName, 200) || emailAddress;

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`mail_hosted_box:${ctx.orgId}:${emailAddress}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'shared')
      .where(sql<boolean>`pg_catalog.lower(email_address) = ${emailAddress}`)
      .where('status', '<>', 'disconnected')
      .executeTakeFirst();

    if (existing) {
      throw new DomainError('HOSTED_MAILBOX_EXISTS', 409, 'Địa chỉ hộp thư công ty này đã tồn tại');
    }

    if (input.assignUserId) {
      const targetMember = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.assignUserId)
        .forKeyShare()
        .executeTakeFirst();
      if (!targetMember) {
        throw new DomainError('MEMBER_NOT_FOUND', 404, 'Thành viên được gán không thuộc tổ chức này');
      }
      if (targetMember.role === 'viewer' && input.memberRole !== 'viewer') {
        throw new DomainError('MAILBOX_ROLE_EXCEEDS_ORG_ROLE', 422, 'Thành viên chỉ xem không thể giữ vai trò gửi hoặc quản lý hộp thư');
      }
    }

    const row = (await ctx.trx
      .insertInto('ludy_mail.mailbox_account')
      .values({
        org_id: ctx.orgId,
        scope: 'shared',
        owner_user_id: null,
        provider: domainRow.provisioning_provider === 'sandbox' ? 'sandbox' : 'hosted_jmap',
        email_address: emailAddress,
        display_name: displayName,
        status: 'active',
        hosted_domain_id: domainRow.id,
        hosted_external_id: input.externalId ?? null,
        hosted_quota_bytes: input.quotaBytes !== undefined ? String(input.quotaBytes) : null,
        hosted_aliases: [],
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as HostedMailboxRow;

    await ctx.trx
      .insertInto('ludy_mail.mailbox_member')
      .values({
        org_id: ctx.orgId,
        mailbox_id: row.id,
        user_id: userId,
        role: 'manager',
        added_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({ role: 'manager', updated_at: ctx.now }))
      .execute();

    if (input.assignUserId && input.assignUserId !== userId) {
      await ctx.trx
        .insertInto('ludy_mail.mailbox_member')
        .values({
          org_id: ctx.orgId,
          mailbox_id: row.id,
          user_id: input.assignUserId,
          role: input.memberRole,
          added_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({ role: input.memberRole, updated_at: ctx.now }),
        )
        .execute();
    }

    await seedHostedFolders(ctx, row.id);

    await ctx.emit(MAIL_HOSTED_MAILBOX_CREATED_EVENT, {
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
      provisioningProvider: domainRow.provisioning_provider,
    });
    ctx.audit({
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
      provisioningProvider: domainRow.provisioning_provider,
      quotaBytes: input.quotaBytes ?? null,
      assignedUserId: input.assignUserId ?? null,
    });

    return toHostedMailboxView(
      row,
      { domain: domainRow.domain, provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider },
      { operatorManaged: input.operatorManaged, operatorActionHint: input.operatorActionHint ?? null },
    );
  },
});

export const mailHostedMailboxAliasSet = defineCommand({
  name: 'mail.hosted_mailbox.alias_set',
  input: zMailHostedMailboxAliasSetInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', ['hosted_aliases', 'updated_at'])],
  handler: async (ctx, input): Promise<MailHostedMailboxView> => {
    requireHumanAdmin(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forUpdate()
      .executeTakeFirst()) as unknown as (HostedMailboxRow & { scope: string }) | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Chỉ hộp thư công ty được cấp phát mới có thể cấu hình bí danh');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (domainRow.claim_release_started_at !== null) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (domainRow.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền này');
    }

    const primaryLower = row.email_address.toLowerCase();
    const existingAliasSet = new Set(
      (Array.isArray(row.hosted_aliases) ? row.hosted_aliases : []).map((a) => a.toLowerCase()),
    );
    const normalizedSet = new Set<string>();
    for (const rawAlias of input.aliases) {
      const normalized = normalizeHostedEmailAddress(rawAlias);
      const aliasDomain = normalized ? normalized.slice(normalized.indexOf('@') + 1) : '';
      const allowedExistingTransferAlias = normalized !== null && existingAliasSet.has(normalized);
      if (!normalized || (aliasDomain !== domainRow.domain && !allowedExistingTransferAlias)) {
        throw new DomainError('HOSTED_ALIAS_INVALID', 422, `Mỗi bí danh phải là địa chỉ email hợp lệ thuộc tên miền ${domainRow.domain}`);
      }
      if (normalized === primaryLower) {
        throw new DomainError('HOSTED_ALIAS_PRIMARY', 422, 'Bí danh phải khác địa chỉ hộp thư chính');
      }
      normalizedSet.add(normalized);
    }
    const aliases = [...normalizedSet].sort();

    const updated = (await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        hosted_aliases: aliases,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as HostedMailboxRow;

    await ctx.emit(MAIL_HOSTED_MAILBOX_ALIASES_UPDATED_EVENT, {
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
      aliasCount: aliases.length,
    });
    ctx.audit({ mailboxId: row.id, hostedDomainId: domainRow.id, aliasCount: aliases.length });

    return toHostedMailboxView(
      updated,
      { domain: domainRow.domain, provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider },
      { operatorManaged: input.operatorManaged, operatorActionHint: input.operatorActionHint ?? null },
    );
  },
});

export const mailHostedMailboxSuspend = defineCommand({
  name: 'mail.hosted_mailbox.suspend',
  input: zMailHostedMailboxStatusActionInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<MailHostedMailboxView> => {
    requireHumanAdmin(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forUpdate()
      .executeTakeFirst()) as unknown as (HostedMailboxRow & { scope: string }) | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Chỉ hộp thư công ty được cấp phát mới có thể tạm khóa');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (domainRow.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền này');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        status: 'suspended',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as HostedMailboxRow;

    await ctx.emit(MAIL_HOSTED_MAILBOX_SUSPENDED_EVENT, {
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
    });
    ctx.audit({ mailboxId: row.id, hostedDomainId: domainRow.id });

    return toHostedMailboxView(
      updated,
      { domain: domainRow.domain, provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider },
      { operatorManaged: input.operatorManaged, operatorActionHint: input.operatorActionHint ?? null },
    );
  },
});

export const mailHostedMailboxResume = defineCommand({
  name: 'mail.hosted_mailbox.resume',
  input: zMailHostedMailboxStatusActionInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<MailHostedMailboxView> => {
    requireHumanAdmin(ctx);

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forUpdate()
      .executeTakeFirst()) as unknown as (HostedMailboxRow & { scope: string }) | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Chỉ hộp thư công ty được cấp phát mới có thể mở khóa');
    }
    if (row.status !== 'suspended') {
      throw new DomainError('MAILBOX_NOT_SUSPENDED', 409, 'Hộp thư hiện không ở trạng thái tạm khóa');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (domainRow.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền này');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        status: 'active',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as HostedMailboxRow;

    await ctx.emit(MAIL_HOSTED_MAILBOX_RESUMED_EVENT, {
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
    });
    ctx.audit({ mailboxId: row.id, hostedDomainId: domainRow.id });

    return toHostedMailboxView(
      updated,
      { domain: domainRow.domain, provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider },
      { operatorManaged: input.operatorManaged, operatorActionHint: input.operatorActionHint ?? null },
    );
  },
});

export const mailHostedMailboxTransfer = defineCommand({
  name: 'mail.hosted_mailbox.transfer',
  input: zMailHostedMailboxTransferInput,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: ADMINS,
  target: (input) => ({ type: 'mail.mailbox', id: input.sourceMailboxId }),
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', [
      'status',
      'hosted_aliases',
      'hosted_transferred_to_mailbox_id',
      'hosted_transferred_at',
      'hosted_revoke_requested_at',
      'updated_at',
    ]),
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_member', ['mailbox_id', 'user_id', 'role', 'added_by', 'created_at', 'updated_at']),
    tableWrite(mailManifest.tables, 'ludy_mail', 'folder', [
      'mailbox_id',
      'kind',
      'name',
      'provider_folder_id',
      'sort_order',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MailHostedMailboxTransferResult> => {
    const { userId } = requireHumanAdmin(ctx);

    // Lock source and target in deterministic UUID order to avoid deadlocks.
    const lockIds = [input.sourceMailboxId, input.targetMailboxId].sort();
    const locked = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', lockIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as unknown as Array<HostedMailboxRow & { scope: string }>;

    const source = locked.find((r) => r.id === input.sourceMailboxId);
    const target = locked.find((r) => r.id === input.targetMailboxId);

    if (!source || source.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư nguồn cần bàn giao');
    }
    if (!target || target.status === 'disconnected') {
      throw new DomainError('TARGET_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư đích nhận bàn giao');
    }
    if (!source.hosted_domain_id || source.scope !== 'shared' || !target.hosted_domain_id || target.scope !== 'shared') {
      throw new DomainError(
        'HOSTED_MAILBOX_REQUIRED',
        422,
        'Bàn giao nghỉ việc chỉ áp dụng cho hộp thư công ty được cấp phát, không áp dụng cho hộp thư cá nhân bên ngoài',
      );
    }
    if (target.status !== 'active') {
      throw new DomainError('HOSTED_MAILBOX_TARGET_INACTIVE', 409, 'Hộp thư nhận bàn giao phải đang ở trạng thái hoạt động');
    }

    const domainIds = [...new Set([source.hosted_domain_id, target.hosted_domain_id])];
    const domains = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', domainIds)
      .execute();
    if (domains.some((d) => d.claim_release_started_at !== null)) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (domains.length !== domainIds.length || domains.some((d) => d.status === 'pending')) {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này');
    }

    if (input.targetManagerUserId && input.departingUserId && input.targetManagerUserId === input.departingUserId) {
      throw new DomainError('INVALID_TRANSFER_MANAGER', 422, 'Người quản lý nhận bàn giao phải khác nhân sự nghỉ việc');
    }
    if (input.targetManagerUserId) {
      const targetMember = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.targetManagerUserId)
        .forKeyShare()
        .executeTakeFirst();
      if (!targetMember || targetMember.role === 'viewer') {
        throw new DomainError('INVALID_TRANSFER_MANAGER', 422, 'Người quản lý nhận bàn giao phải là thành viên hoạt động của tổ chức');
      }
    }

    const shouldSuspend = input.suspendSource;
    const shouldAddAlias = input.addSourceAsAlias;

    await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        status: shouldSuspend ? 'suspended' : source.status,
        hosted_transferred_to_mailbox_id: target.id,
        hosted_transferred_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', source.id)
      .execute();

    let aliasAdded = false;
    if (shouldAddAlias) {
      const existingAliases = Array.isArray(target.hosted_aliases) ? target.hosted_aliases : [];
      const sourceAddr = source.email_address.toLowerCase();
      if (!existingAliases.includes(sourceAddr) && target.email_address.toLowerCase() !== sourceAddr) {
        if (existingAliases.length >= 50) {
          throw new DomainError('HOSTED_ALIAS_LIMIT', 409, 'Hộp thư đích đã đạt tối đa 50 bí danh');
        }
        const nextAliases = [...existingAliases, sourceAddr].sort();
        await ctx.trx
          .updateTable('ludy_mail.mailbox_account')
          .set({
            hosted_aliases: nextAliases,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', target.id)
          .execute();
        aliasAdded = true;
      }
    }

    let departingRemovedFromSource = false;
    if (input.departingUserId) {
      const removed = await ctx.trx
        .deleteFrom('ludy_mail.mailbox_member')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', source.id)
        .where('user_id', '=', input.departingUserId)
        .returning('id')
        .execute();
      if (removed.length > 0) {
        departingRemovedFromSource = true;
        await ctx.trx
          .updateTable('ludy_mail.mailbox_account')
          .set({
            hosted_revoke_requested_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', source.id)
          .execute();
      }
    }

    if (input.targetManagerUserId) {
      await ctx.trx
        .insertInto('ludy_mail.mailbox_member')
        .values({
          org_id: ctx.orgId,
          mailbox_id: source.id,
          user_id: input.targetManagerUserId,
          role: 'manager',
          added_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({ role: 'manager', updated_at: ctx.now }),
        )
        .execute();
    }

    const archiveFolderName = input.archiveFolderName ?? archiveFolderNameForAddress(source.email_address);

    if (input.mode === 'archive_copy') {
      // Bare ON CONFLICT DO NOTHING (no conflict target) avoids PG17's SELECT RLS check on ludy_mail.folder
      // when an org owner/admin who is not in ludy_mail.mailbox_member triggers archive_copy (#13566).
      await ctx.trx
        .insertInto('ludy_mail.folder')
        .values({
          org_id: ctx.orgId,
          mailbox_id: target.id,
          kind: 'archive',
          name: archiveFolderName,
          provider_folder_id: archiveFolderName,
          sort_order: 45,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    } else if (input.mode === 'reassign_owner' && !input.targetManagerUserId) {
      // Promote active managers of the target mailbox onto the source mailbox when no explicit targetManagerUserId was passed.
      const targetManagers = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', target.id)
        .where('role', '=', 'manager')
        .execute();
      for (const mgr of targetManagers) {
        if (input.departingUserId && mgr.user_id === input.departingUserId) continue;
        await ctx.trx
          .insertInto('ludy_mail.mailbox_member')
          .values({
            org_id: ctx.orgId,
            mailbox_id: source.id,
            user_id: mgr.user_id,
            role: 'manager',
            added_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .onConflict((oc) =>
            oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({ role: 'manager', updated_at: ctx.now }),
          )
          .execute();
      }
    }

    const transferredAt = ctx.now.toISOString();

    await ctx.emit(MAIL_HOSTED_MAILBOX_TRANSFERRED_EVENT, {
      sourceMailboxId: source.id,
      targetMailboxId: target.id,
      mode: input.mode,
      sourceSuspended: shouldSuspend,
      aliasAdded,
    });
    if (departingRemovedFromSource && input.departingUserId) {
      await ctx.emit(MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT, {
        userId: input.departingUserId,
        mailboxIds: [source.id],
        suspendMailboxIds: shouldSuspend ? [source.id] : [],
      });
    }
    ctx.audit({
      sourceMailboxId: source.id,
      targetMailboxId: target.id,
      mode: input.mode,
      sourceSuspended: shouldSuspend,
      aliasAdded,
      departingUserId: input.departingUserId ?? null,
      targetManagerUserId: input.targetManagerUserId ?? null,
      archiveFolderName,
    });

    return zMailHostedMailboxTransferResult.parse({
      sourceMailboxId: source.id,
      targetMailboxId: target.id,
      sourceAddress: source.email_address,
      targetAddress: target.email_address,
      mode: input.mode,
      sourceSuspended: shouldSuspend,
      aliasAdded,
      archiveFolderName,
      operatorManaged: input.operatorManaged,
      operatorActionHint: input.operatorActionHint ?? null,
      transferredAt,
    });
  },
});

export const mailHostedMailboxTransferPreflight = defineCommand({
  name: 'mail.hosted_mailbox.transfer_preflight',
  input: zMailHostedMailboxTransferPreflightInput,
  risk: 'R3',
  sideEffect: 'none',
  access: ADMINS,
  target: (input) => ({ type: 'mail.mailbox', id: input.sourceMailboxId }),
  writes: [],
  handler: async (ctx, input): Promise<MailHostedMailboxTransferPreflightResult> => {
    requireHumanAdmin(ctx);

    const rows = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select([
        'id',
        'scope',
        'hosted_domain_id',
        'email_address',
        'display_name',
        'status',
        'hosted_external_id',
        'hosted_quota_bytes',
        'hosted_aliases',
        'hosted_transferred_to_mailbox_id',
        'hosted_transferred_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [input.sourceMailboxId, input.targetMailboxId])
      .execute()) as unknown as Array<HostedMailboxRow & { scope: string }>;

    const source = rows.find((r) => r.id === input.sourceMailboxId);
    const target = rows.find((r) => r.id === input.targetMailboxId);
    if (!source || source.status === 'disconnected') {
      throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư nguồn cần bàn giao');
    }
    if (!target || target.status === 'disconnected') {
      throw new DomainError('TARGET_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư đích nhận bàn giao');
    }
    if (!source.hosted_domain_id || source.scope !== 'shared' || !target.hosted_domain_id || target.scope !== 'shared') {
      throw new DomainError(
        'HOSTED_MAILBOX_REQUIRED',
        422,
        'Bàn giao nghỉ việc chỉ áp dụng cho hộp thư công ty được cấp phát, không áp dụng cho hộp thư cá nhân bên ngoài',
      );
    }
    if (target.status !== 'active') {
      throw new DomainError('HOSTED_MAILBOX_TARGET_INACTIVE', 409, 'Hộp thư nhận bàn giao phải đang ở trạng thái hoạt động');
    }
    if (input.addSourceAsAlias) {
      const existingTargetAliases = Array.isArray(target.hosted_aliases) ? target.hosted_aliases : [];
      const sourceAddr = source.email_address.toLowerCase();
      if (
        !existingTargetAliases.includes(sourceAddr) &&
        target.email_address.toLowerCase() !== sourceAddr &&
        existingTargetAliases.length >= 50
      ) {
        throw new DomainError('HOSTED_ALIAS_LIMIT', 409, 'Hộp thư đích đã đạt tối đa 50 bí danh');
      }
    }

    const domainIds = [...new Set([source.hosted_domain_id, target.hosted_domain_id])];
    const domainRows = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', domainIds)
      .execute();
    const domById = new Map(domainRows.map((d) => [d.id, d]));
    const sourceDom = domById.get(source.hosted_domain_id);
    const targetDom = domById.get(target.hosted_domain_id);
    if (!sourceDom || !targetDom) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (sourceDom.claim_release_started_at !== null || targetDom.claim_release_started_at !== null) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (sourceDom.status === 'pending' || targetDom.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này');
    }

    if (input.targetManagerUserId && input.departingUserId && input.targetManagerUserId === input.departingUserId) {
      throw new DomainError('INVALID_TRANSFER_MANAGER', 422, 'Người quản lý nhận bàn giao phải khác nhân sự nghỉ việc');
    }
    if (input.targetManagerUserId) {
      const targetMember = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.targetManagerUserId)
        .executeTakeFirst();
      if (!targetMember || targetMember.role === 'viewer') {
        throw new DomainError('INVALID_TRANSFER_MANAGER', 422, 'Người quản lý nhận bàn giao phải là thành viên hoạt động của tổ chức');
      }
    }

    return zMailHostedMailboxTransferPreflightResult.parse({
      source: toHostedMailboxView(source, {
        domain: sourceDom.domain,
        provisioning_provider: sourceDom.provisioning_provider as MailHostedProvisioningProvider,
      }),
      target: toHostedMailboxView(target, {
        domain: targetDom.domain,
        provisioning_provider: targetDom.provisioning_provider as MailHostedProvisioningProvider,
      }),
      sourceDomainStatus: sourceDom.status as MailHostedDomainStatus,
      targetDomainStatus: targetDom.status as MailHostedDomainStatus,
    });
  },
});

export const mailHostedMailboxBeginPasswordReset = defineCommand({
  name: 'mail.hosted_mailbox.begin_password_reset',
  input: zMailHostedMailboxBeginPasswordResetInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  noIdempotency: true,
  writes: [
    tableWrite(KERNEL_IDEMPOTENCY_KEY_TABLES, 'ludy_kernel', 'idempotency_key', [
      'org_id',
      'actor_key',
      'key',
      'command',
      'request_sha256',
      'response',
    ]),
  ],
  handler: async (ctx, input): Promise<MailHostedMailboxBeginPasswordResetResult> => {
    const { userId } = requireHumanAdmin(ctx);
    const mailboxId = input.mailboxId.toLowerCase();
    const actorKey = `user:${userId}`;
    const requestHash = buildPasswordResetRequestHash(ctx.orgId, actorKey, mailboxId);
    const inProgressState: StoredPasswordResetInProgressState = {
      state: 'in_progress',
      mailboxId,
      claimedAt: ctx.now.toISOString(),
    };

    // Atomically claim or replay idempotencyKey before any external Stalwart password rotation so a
    // replayed or overlapping older request can never roll back a newer password (#13632).
    // Lock order across begin/record is always (idempotency_key -> mailbox_account) to prevent deadlocks.
    const claimed = await ctx.trx
      .insertInto('ludy_kernel.idempotency_key')
      .values({
        org_id: ctx.orgId,
        actor_key: actorKey,
        key: input.idempotencyKey,
        command: PASSWORD_RESET_RECORD_COMMAND,
        request_sha256: requestHash,
        response: JSON.stringify(inProgressState),
      })
      .onConflict((oc) => oc.doNothing())
      .returning('key')
      .executeTakeFirst();

    if (!claimed) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.idempotency_key')
        .select(['command', 'response'])
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', input.idempotencyKey)
        .forUpdate()
        .executeTakeFirst();

      if (!existing || existing.command !== PASSWORD_RESET_RECORD_COMMAND) {
        throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
      }

      const completed = parseStoredPasswordResetCompleted(existing.response);
      if (completed) {
        if (completed.mailboxId.toLowerCase() !== mailboxId) {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
        ctx.audit({ mailboxId, replayed: true });
        return zMailHostedMailboxBeginPasswordResetResult.parse({
          replayed: true,
          result: completed,
        });
      }

      if (existing.response === null) {
        throw new DomainError('RETRY', 409, 'Yêu cầu đặt lại mật khẩu đang được xử lý');
      }
      if (isStoredPasswordResetInProgress(existing.response)) {
        if (existing.response.mailboxId.toLowerCase() !== mailboxId) {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
        throw new DomainError(
          'RETRY',
          409,
          'Yêu cầu đặt lại mật khẩu với khóa idempotency này đang được xử lý hoặc chưa hoàn tất; hãy dùng khóa mới nếu cần đặt lại mật khẩu khác',
        );
      }

      throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
    }

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select([
        'id',
        'scope',
        'hosted_domain_id',
        'email_address',
        'display_name',
        'status',
        'hosted_external_id',
        'hosted_quota_bytes',
        'hosted_aliases',
        'hosted_transferred_to_mailbox_id',
        'hosted_transferred_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailboxId)
      .executeTakeFirst()) as unknown as (HostedMailboxRow & { scope: string }) | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Chỉ hộp thư công ty được cấp phát mới có thể đặt lại mật khẩu');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'domain', 'provisioning_provider', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (domainRow.claim_release_started_at !== null) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (domainRow.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền này');
    }

    ctx.audit({ mailboxId: row.id, hostedDomainId: domainRow.id, replayed: false });
    return zMailHostedMailboxBeginPasswordResetResult.parse({
      replayed: false,
      mailbox: toHostedMailboxView(row, {
        domain: domainRow.domain,
        provisioning_provider: domainRow.provisioning_provider as MailHostedProvisioningProvider,
      }),
      domainStatus: domainRow.status as MailHostedDomainStatus,
    });
  },
});

export const mailHostedMailboxRecordPasswordReset = defineCommand({
  name: 'mail.hosted_mailbox.record_password_reset',
  input: zMailHostedMailboxRecordPasswordResetInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [
    tableWrite(mailManifest.tables, 'ludy_mail', 'mailbox_account', [
      'hosted_revoke_requested_at',
      'hosted_revoke_requested_user_ids',
      'updated_at',
    ]),
    tableWrite(KERNEL_IDEMPOTENCY_KEY_TABLES, 'ludy_kernel', 'idempotency_key', ['response']),
  ],
  handler: async (ctx, input): Promise<MailHostedMailboxResetPasswordResult> => {
    const { userId } = requireHumanAdmin(ctx);
    const mailboxId = input.mailboxId.toLowerCase();
    const actorKey = `user:${userId}`;

    if (input.claimedIdempotencyKey !== undefined) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.idempotency_key')
        .select(['command', 'response'])
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', input.claimedIdempotencyKey)
        .forUpdate()
        .executeTakeFirst();

      if (!existing || existing.command !== PASSWORD_RESET_RECORD_COMMAND) {
        throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
      }
      const completed = parseStoredPasswordResetCompleted(existing.response);
      if (completed) {
        if (completed.mailboxId.toLowerCase() !== mailboxId) {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
        return completed;
      }
      if (
        !isStoredPasswordResetInProgress(existing.response) ||
        existing.response.mailboxId.toLowerCase() !== mailboxId
      ) {
        throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
      }
    }

    const row = (await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'hosted_domain_id', 'email_address', 'status', 'hosted_revoke_requested_user_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailboxId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          scope: string;
          hosted_domain_id: string | null;
          email_address: string;
          status: string;
          hosted_revoke_requested_user_ids: string[];
        }
      | undefined;

    if (!row || row.status === 'disconnected') {
      throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
    }
    if (!row.hosted_domain_id || row.scope !== 'shared') {
      throw new DomainError('HOSTED_MAILBOX_REQUIRED', 422, 'Chỉ hộp thư công ty được cấp phát mới có thể đặt lại mật khẩu');
    }

    const domainRow = await ctx.trx
      .selectFrom('ludy_mail.hosted_domain')
      .select(['id', 'status', 'claim_release_started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.hosted_domain_id)
      .executeTakeFirst();
    if (!domainRow) {
      throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền của hộp thư');
    }
    if (domainRow.claim_release_started_at !== null) {
      throw new DomainError('HOSTED_DOMAIN_RELEASING', 409, 'Tên miền đang trong quá trình giải phóng sau khi mất quyền xác minh DNS');
    }
    if (domainRow.status === 'pending') {
      throw new DomainError('HOSTED_DOMAIN_NOT_VERIFIED', 409, 'Tổ chức hiện không giữ quyền xác minh cho tên miền này');
    }

    // Preserve hosted_revoke_requested_user_ids and hosted_revoke_requested_at whenever 0 members remain so
    // mail.mailbox.revoke_for_member still auto-suspends the mailbox. Also never clear hosted_revoke_requested_at
    // on a remotely managed suspended mailbox, because record_password_reset only rotates credentials and never
    // suspends Stalwart (keeping the marker guarantees the worker still executes adapter.suspendMailbox).
    // When remaining members exist on an active mailbox (or on operator-managed external_imap), clearing both
    // markers prevents a delayed revoke_for_member job from overwriting the admin's new password (#13632).
    const pendingUsers = Array.isArray(row.hosted_revoke_requested_user_ids)
      ? row.hosted_revoke_requested_user_ids
      : [];
    const remainingMember =
      pendingUsers.length > 0
        ? await ctx.trx
            .selectFrom('ludy_mail.mailbox_member')
            .select(['user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', row.id)
            .limit(1)
            .executeTakeFirst()
        : undefined;
    const canClearPendingUsers = pendingUsers.length === 0 || Boolean(remainingMember);
    const canClearRevokeMarker =
      canClearPendingUsers && (row.status !== 'suspended' || input.operatorManaged);
    await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        ...(canClearRevokeMarker ? { hosted_revoke_requested_at: null } : {}),
        ...(canClearRevokeMarker && pendingUsers.length > 0 ? { hosted_revoke_requested_user_ids: [] } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    const rotatedAt = ctx.now.toISOString();
    const result = zMailHostedMailboxResetPasswordResult.parse({
      mailboxId: row.id,
      emailAddress: row.email_address,
      rotatedAt,
      operatorManaged: input.operatorManaged,
      operatorActionHint: input.operatorActionHint ?? null,
    });

    if (input.claimedIdempotencyKey !== undefined) {
      await ctx.trx
        .updateTable('ludy_kernel.idempotency_key')
        .set({ response: JSON.stringify({ value: result }) })
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', input.claimedIdempotencyKey)
        .where('command', '=', PASSWORD_RESET_RECORD_COMMAND)
        .execute();
    }

    await ctx.emit(MAIL_HOSTED_MAILBOX_PASSWORD_RESET_EVENT, {
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
      operatorManaged: input.operatorManaged,
    });
    ctx.audit({
      mailboxId: row.id,
      hostedDomainId: domainRow.id,
      operatorManaged: input.operatorManaged,
    });

    return result;
  },
});

export const mailHostedMailboxAckRevoke = defineCommand({
  name: 'mail.hosted_mailbox.ack_revoke',
  input: zMailHostedMailboxAckRevokeInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: 'system',
  runsWhenOff: 'Recording completed upstream hosted mailbox credential rotation and notifying managers must succeed while Mail is off.',
  handler: async (ctx, input): Promise<MailHostedMailboxAckRevokeResult> => {
    requireSystem(ctx);

    const rotatedAt = new Date(input.rotatedAt);
    const ackIds = [...new Set(input.mailboxIds)].sort();
    const manualIds = [...new Set(input.manualActionMailboxIds)].sort();
    const suspendIds = [...new Set(input.suspendMailboxIds)].sort();
    const upstreamSuspendedIds = [...new Set(input.upstreamSuspendedMailboxIds)].sort();
    const allIds = [...new Set([...ackIds, ...manualIds, ...suspendIds, ...upstreamSuspendedIds])].sort();
    const ackSet = new Set(ackIds);
    const manualSet = new Set(manualIds);
    const suspendSet = new Set(suspendIds);
    const upstreamSuspendedSet = new Set(upstreamSuspendedIds);

    const locked = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'email_address', 'status', 'hosted_revoke_requested_at', 'hosted_revoke_requested_user_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', allIds)
      .where('scope', '=', 'shared')
      .where('hosted_domain_id', 'is not', null)
      .where('status', '<>', 'disconnected')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    let acknowledgedCount = 0;
    let suspendedCount = 0;
    for (const box of locked) {
      // Never wipe hosted_revoke_requested_user_ids here: mail.mailbox.revoke_for_member removes each
      // departed user individually via array_remove, so keeping non-empty pending user ids intact ensures
      // a concurrently departing second user is never dropped before zero-member auto-suspend runs (#13566).
      const pendingUsers = Array.isArray(box.hosted_revoke_requested_user_ids)
        ? box.hosted_revoke_requested_user_ids
        : [];
      // Require upstream suspension confirmation (suspendSet for org offboarding or upstreamSuspendedSet for
      // member offboarding) before acknowledging a suspended mailbox, without letting member_offboard flip a
      // concurrently admin-resumed active mailbox back to suspended (#13632).
      const suspensionSatisfied =
        box.status !== 'suspended' || suspendSet.has(box.id) || upstreamSuspendedSet.has(box.id);
      const shouldAck =
        ackSet.has(box.id) &&
        box.hosted_revoke_requested_at !== null &&
        new Date(box.hosted_revoke_requested_at).getTime() <= rotatedAt.getTime() &&
        pendingUsers.length === 0 &&
        suspensionSatisfied;
      const shouldSuspend = suspendSet.has(box.id) && box.status !== 'suspended';
      if (shouldAck || shouldSuspend) {
        await ctx.trx
          .updateTable('ludy_mail.mailbox_account')
          .set({
            ...(shouldSuspend ? { status: 'suspended' } : {}),
            ...(shouldAck ? { hosted_revoke_requested_at: null } : {}),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', box.id)
          .execute();
        if (shouldAck) acknowledgedCount += 1;
        if (shouldSuspend) suspendedCount += 1;
      }
    }

    let notifiedCount = 0;
    if (input.notifyManagers) {
      const notifyBoxes = locked.filter(
        (b) =>
          (ackSet.has(b.id) && b.status === 'active' && !suspendSet.has(b.id)) ||
          (manualSet.has(b.id) && b.status !== 'disconnected'),
      );
      if (notifyBoxes.length > 0) {
        const orgAdmins = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('role', 'in', ['owner', 'admin'])
          .execute();
        const fallbackAdminIds = orgAdmins.map((a) => a.user_id);

        for (const box of notifyBoxes) {
          const isManual = manualSet.has(box.id) && !ackSet.has(box.id);
          const managerRows = await ctx.trx
            .selectFrom('ludy_mail.mailbox_member as mm')
            .innerJoin('ludy_kernel.tenant_member as tm', (join) =>
              join.onRef('tm.org_id', '=', 'mm.org_id').onRef('tm.user_id', '=', 'mm.user_id'),
            )
            .select(['mm.user_id'])
            .where('mm.org_id', '=', ctx.orgId)
            .where('mm.mailbox_id', '=', box.id)
            .where('mm.role', '=', 'manager')
            .execute();
          const recipients = [...new Set(managerRows.length > 0 ? managerRows.map((m) => m.user_id) : fallbackAdminIds)];
          if (recipients.length === 0) continue;

          const mode = isManual ? 'manual_required' : 'rotated';
          const dedupeKey = `${MAIL_HOSTED_MAILBOX_PASSWORD_ROTATED_NOTICE}:${mode}:${box.id}:${input.rotatedAt}`;
          const inserted = await ctx.trx
            .insertInto('ludy_kernel.notification')
            .values(
              recipients.map((userId) => ({
                org_id: ctx.orgId,
                user_id: userId,
                kind: MAIL_HOSTED_MAILBOX_PASSWORD_ROTATED_NOTICE,
                dedupe_key: dedupeKey,
                event_id: null,
                subject_type: 'mail.mailbox',
                subject_id: box.id,
                detail: JSON.stringify({
                  mailboxId: box.id,
                  emailAddress: box.email_address,
                  mode,
                }),
                created_at: ctx.now,
              })),
            )
            .onConflict((oc) => oc.columns(['org_id', 'user_id', 'dedupe_key']).doNothing())
            .returning('id')
            .execute();
          notifiedCount += inserted.length;
        }
      }
    }

    ctx.audit({
      mailboxCount: ackIds.length,
      manualActionCount: manualIds.length,
      suspendedCount,
      acknowledgedCount,
      notifiedCount,
    });
    return zMailHostedMailboxAckRevokeResult.parse({
      acknowledgedCount,
      notifiedCount,
    });
  },
});

export const hostedDomainCommands = [
  mailHostedDomainRegister,
  mailHostedDomainVerify,
  mailHostedDomainRecordCheck,
  mailHostedDomainBeginClaimRelease,
  mailHostedDomainCompleteClaimRelease,
  mailHostedDomainRemove,
  mailHostedMailboxCreate,
  mailHostedMailboxAliasSet,
  mailHostedMailboxSuspend,
  mailHostedMailboxResume,
  mailHostedMailboxBeginPasswordReset,
  mailHostedMailboxRecordPasswordReset,
  mailHostedMailboxAckRevoke,
  mailHostedMailboxTransferPreflight,
  mailHostedMailboxTransfer,
] as const;

export const hostedDomainQueries = [
  mailHostedDomainList,
  mailHostedMailboxList,
  mailHostedMailboxGet,
] as const;
