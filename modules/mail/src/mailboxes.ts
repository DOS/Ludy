// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071):
// Network-free, AI-free mailbox lifecycle, shared-mailbox RBAC, and sealed credential handoff commands & queries.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  plainLine,
  zMailMailboxConnectInput,
  zMailMailboxConnectSharedInput,
  zMailMailboxDisconnectInput,
  zMailMailboxDisconnectResult,
  zMailMailboxFinishDisconnectInput,
  zMailMailboxGetInput,
  zMailMailboxListInput,
  zMailMailboxMemberRemoveInput,
  zMailMailboxMemberSetInput,
  zMailMailboxMemberView,
  zMailMailboxMembersInput,
  zMailMailboxReconnectCredentialContextInput,
  zMailMailboxReconnectCredentialContextView,
  zMailMailboxRevokeForMemberInput,
  zMailMailboxUpdateInput,
  zMailMailboxView,
  zMailMailboxWorkerContextInput,
  zMailMailboxWorkerContextView,
  type MailCallerRole,
  type MailFolderKind,
  type MailMailboxDisconnectResult,
  type MailMailboxMemberView,
  type MailMailboxProvider,
  type MailMailboxReconnectCredentialContextView,
  type MailMailboxScope,
  type MailMailboxStatus,
  type MailMailboxView,
  type MailMailboxWorkerContextView,
  type MailMemberRole,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const MAIL_MAILBOX_CONNECTED_EVENT = 'mail.mailbox.connected';
export const MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT = 'mail.mailbox.disconnect_requested';
export const MAIL_MAILBOX_DISCONNECTED_EVENT = 'mail.mailbox.disconnected';
export const MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT =
  'mail.hosted_mailbox.member_offboard_revoke_requested';

const DEFAULT_SANDBOX_FOLDERS: ReadonlyArray<{ providerFolderId: string; name: string; kind: MailFolderKind; sortOrder: number }> = [
  { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
  { providerFolderId: 'SENT', name: 'Sent', kind: 'sent', sortOrder: 20 },
  { providerFolderId: 'DRAFTS', name: 'Drafts', kind: 'drafts', sortOrder: 30 },
  { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
  { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
  { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
];

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** Keeps the signature as typed (indentation, Markdown line breaks, joined emoji), without control characters PostgreSQL or a mail header would refuse. */
function cleanSignature(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '');
}

function requireHumanUser(ctx: Pick<CommandContext | QueryContext, 'actor' | 'role'>): { userId: string; orgRole: MemberRole } {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || !ctx.role) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới được thao tác Ludy Mail');
  }
  return { userId: ctx.actor.userId, orgRole: ctx.role };
}

function requireSystem(ctx: Pick<CommandContext | QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới được thực thi lệnh này');
  }
}

function mapCredentialDbError(error: unknown): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('MAILBOX_CREDENTIAL_FORBIDDEN') || msg.includes('MAILBOX_WORKER_ONLY') || msg.includes('NO_CONTEXT')) {
    throw new DomainError('FORBIDDEN', 403, 'Không có quyền truy cập thông tin xác thực hộp thư');
  }
  if (msg.includes('MAILBOX_NOT_FOUND')) {
    throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
  }
  if (msg.includes('MAILBOX_NOT_SHARED')) {
    throw new DomainError('MAILBOX_NOT_SHARED', 422, 'Chỉ hộp thư chung mới có thể gán thành viên');
  }
  throw error;
}

interface MailboxRow {
  id: string;
  scope: MailMailboxScope;
  owner_user_id: string | null;
  provider: MailMailboxProvider;
  email_address: string;
  display_name: string;
  signature_markdown: string;
  status: MailMailboxStatus;
  sync_cursor: string | null;
  last_synced_at: Date | string | null;
  auto_ai_triage_enabled: boolean;
  imap_host: string | null;
  imap_port: number | null;
  smtp_host: string | null;
  smtp_port: number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toMailboxView(row: MailboxRow, callerRole: MailCallerRole): MailMailboxView {
  return zMailMailboxView.parse({
    id: row.id,
    scope: row.scope,
    ownerUserId: row.owner_user_id,
    provider: row.provider,
    emailAddress: row.email_address,
    displayName: row.display_name,
    signatureMarkdown: row.signature_markdown,
    status: row.status,
    lastSyncedAt: row.last_synced_at ? isoOf(row.last_synced_at) : null,
    autoAiTriageEnabled: row.auto_ai_triage_enabled,
    imapHost: row.imap_host,
    imapPort: row.imap_port,
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    callerRole,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

async function seedSandboxFolders(ctx: CommandContext, mailboxId: string): Promise<void> {
  for (const folder of DEFAULT_SANDBOX_FOLDERS) {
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

async function sealMailboxCredential(
  ctx: CommandContext,
  mailboxId: string,
  credential: { keyId: string; envelope: string; tokenExpiresAt?: string | null | undefined },
): Promise<void> {
  const tokenExpiresAt = credential.tokenExpiresAt ? new Date(credential.tokenExpiresAt) : null;
  await sql`
    SELECT ludy_mail.mailbox_credential_put(
      ${mailboxId}::uuid,
      ${credential.keyId}::text,
      pg_catalog.decode(${credential.envelope}, 'base64'),
      ${tokenExpiresAt}::timestamptz
    )`
    .execute(ctx.trx)
    .catch(mapCredentialDbError);
}

async function resolveSharedManagerPrivilege(
  ctx: CommandContext,
  mailboxId: string,
  userId: string,
  orgRole: MemberRole,
): Promise<{ isOrgAdmin: boolean; memberRole: MailMemberRole | null }> {
  // Downgraded org viewers never hold shared-mailbox management privileges, even if a stale
  // ludy_mail.mailbox_member(role='manager') row remains.
  if (orgRole === 'viewer') {
    return { isOrgAdmin: false, memberRole: null };
  }
  const isOrgAdmin = orgRole === 'owner' || orgRole === 'admin';
  const member = await ctx.trx
    .selectFrom('ludy_mail.mailbox_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return { isOrgAdmin, memberRole: (member?.role as MailMemberRole | undefined) ?? null };
}

// ============================================================================
// Commands
// ============================================================================

export const mailMailboxConnect = defineCommand({
  name: 'mail.mailbox.connect',
  input: zMailMailboxConnectInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMailboxView> => {
    const { userId } = requireHumanUser(ctx);
    const emailAddress = input.emailAddress.trim().toLowerCase();
    const displayName = plainLine(input.displayName, 200) || emailAddress;
    const signatureMarkdown = input.signatureMarkdown ?? '';

    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!member || !MEMBERS.includes(member.role as MemberRole)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền kết nối hộp thư cá nhân');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`mail_private:${ctx.orgId}:${userId}:${input.provider}:${emailAddress}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'private')
      .where('owner_user_id', '=', userId)
      .where('provider', '=', input.provider)
      .where(sql<boolean>`pg_catalog.lower(email_address) = ${emailAddress}`)
      .where('status', '<>', 'disconnected')
      .forUpdate()
      .executeTakeFirst();

    if (existing?.status === 'disconnecting') {
      throw new DomainError('MAILBOX_DISCONNECTING', 409, 'Hộp thư đang ngắt kết nối; vui lòng thử lại sau vài giây');
    }

    let row: MailboxRow;
    if (existing) {
      if (input.mailboxId && input.mailboxId !== existing.id) {
        throw new DomainError('MAILBOX_ID_MISMATCH', 409, 'Mã hộp thư không khớp với hộp thư đã kết nối');
      }
      const updated = await ctx.trx
        .updateTable('ludy_mail.mailbox_account')
        .set({
          display_name: displayName,
          // Reconnecting without a signature keeps the saved one (#13645).
          signature_markdown: input.signatureMarkdown ?? existing.signature_markdown,
          status: 'active',
          auto_ai_triage_enabled: input.autoAiTriageEnabled ?? existing.auto_ai_triage_enabled,
          imap_host: input.imapHost ?? null,
          imap_port: input.imapPort ?? null,
          smtp_host: input.smtpHost ?? null,
          smtp_port: input.smtpPort ?? null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      row = updated;
    } else {
      if (input.mailboxId) {
        const collision = await ctx.trx
          .selectFrom('ludy_mail.mailbox_account')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.mailboxId)
          .executeTakeFirst();
        if (collision) {
          throw new DomainError('MAILBOX_ID_CONFLICT', 409, 'Mã hộp thư đã tồn tại');
        }
      }
      row = await ctx.trx
        .insertInto('ludy_mail.mailbox_account')
        .values({
          ...(input.mailboxId ? { id: input.mailboxId } : {}),
          org_id: ctx.orgId,
          scope: 'private',
          owner_user_id: userId,
          provider: input.provider,
          email_address: emailAddress,
          display_name: displayName,
          signature_markdown: signatureMarkdown,
          status: 'active',
          auto_ai_triage_enabled: input.autoAiTriageEnabled ?? true,
          imap_host: input.imapHost ?? null,
          imap_port: input.imapPort ?? null,
          smtp_host: input.smtpHost ?? null,
          smtp_port: input.smtpPort ?? null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }

    if (input.credential) {
      await sealMailboxCredential(ctx, row.id, input.credential);
    }
    if (input.provider === 'sandbox') {
      await seedSandboxFolders(ctx, row.id);
    }

    await ctx.emit(MAIL_MAILBOX_CONNECTED_EVENT, {
      mailboxId: row.id,
      scope: 'private',
      provider: row.provider,
    });
    ctx.audit({
      mailboxId: row.id,
      scope: 'private',
      provider: row.provider,
    });
    return toMailboxView(row, 'owner');
  },
});

export const mailMailboxConnectShared = defineCommand({
  name: 'mail.mailbox.connect_shared',
  input: zMailMailboxConnectSharedInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<MailMailboxView> => {
    const { userId } = requireHumanUser(ctx);
    const emailAddress = input.emailAddress.trim().toLowerCase();
    const displayName = plainLine(input.displayName, 200) || emailAddress;
    const signatureMarkdown = input.signatureMarkdown ?? '';

    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!member || !ADMINS.includes(member.role as MemberRole)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên tổ chức mới được kết nối hộp thư chung');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`mail_shared:${ctx.orgId}:${input.provider}:${emailAddress}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'shared')
      .where('provider', '=', input.provider)
      .where(sql<boolean>`pg_catalog.lower(email_address) = ${emailAddress}`)
      .where('status', '<>', 'disconnected')
      .forUpdate()
      .executeTakeFirst();

    if (existing?.status === 'disconnecting') {
      throw new DomainError('MAILBOX_DISCONNECTING', 409, 'Hộp thư chung đang ngắt kết nối; vui lòng thử lại sau vài giây');
    }

    let row: MailboxRow;
    if (existing) {
      if (input.mailboxId && input.mailboxId !== existing.id) {
        throw new DomainError('MAILBOX_ID_MISMATCH', 409, 'Mã hộp thư chung không khớp với hộp thư đã kết nối');
      }
      row = await ctx.trx
        .updateTable('ludy_mail.mailbox_account')
        .set({
          display_name: displayName,
          // Reconnecting without a signature keeps the saved one (#13645).
          signature_markdown: input.signatureMarkdown ?? existing.signature_markdown,
          status: 'active',
          auto_ai_triage_enabled: input.autoAiTriageEnabled ?? existing.auto_ai_triage_enabled,
          imap_host: input.imapHost ?? null,
          imap_port: input.imapPort ?? null,
          smtp_host: input.smtpHost ?? null,
          smtp_port: input.smtpPort ?? null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } else {
      if (input.mailboxId) {
        const collision = await ctx.trx
          .selectFrom('ludy_mail.mailbox_account')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.mailboxId)
          .executeTakeFirst();
        if (collision) {
          throw new DomainError('MAILBOX_ID_CONFLICT', 409, 'Mã hộp thư đã tồn tại');
        }
      }
      row = await ctx.trx
        .insertInto('ludy_mail.mailbox_account')
        .values({
          ...(input.mailboxId ? { id: input.mailboxId } : {}),
          org_id: ctx.orgId,
          scope: 'shared',
          owner_user_id: null,
          provider: input.provider,
          email_address: emailAddress,
          display_name: displayName,
          signature_markdown: signatureMarkdown,
          status: 'active',
          auto_ai_triage_enabled: input.autoAiTriageEnabled ?? true,
          imap_host: input.imapHost ?? null,
          imap_port: input.imapPort ?? null,
          smtp_host: input.smtpHost ?? null,
          smtp_port: input.smtpPort ?? null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }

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
      .onConflict((oc) =>
        oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({
          role: 'manager',
          updated_at: ctx.now,
        }),
      )
      .execute();

    if (input.credential) {
      await sealMailboxCredential(ctx, row.id, input.credential);
    }
    if (input.provider === 'sandbox') {
      await seedSandboxFolders(ctx, row.id);
    }

    await ctx.emit(MAIL_MAILBOX_CONNECTED_EVENT, {
      mailboxId: row.id,
      scope: 'shared',
      provider: row.provider,
    });
    ctx.audit({
      mailboxId: row.id,
      scope: 'shared',
      provider: row.provider,
    });
    return toMailboxView(row, 'manager');
  },
});

export const mailMailboxUpdate = defineCommand({
  name: 'mail.mailbox.update',
  input: zMailMailboxUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMailboxView> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    // No row lock before the permission check: a reader of a shared mailbox may read this row but not lock it.
    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'owner_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!mailbox) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }

    let callerRole: MailCallerRole = 'owner';
    if (mailbox.scope === 'private') {
      if (mailbox.owner_user_id !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ hộp thư cá nhân mới được sửa cài đặt hộp thư');
      }
    } else {
      const priv = await resolveSharedManagerPrivilege(ctx, mailbox.id, userId, orgRole);
      if (!priv.isOrgAdmin && priv.memberRole !== 'manager') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc quản lý hộp thư chung mới được sửa cài đặt hộp thư');
      }
      callerRole = priv.memberRole ?? 'org_admin';
    }

    const locked = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'status', 'email_address'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .forUpdate()
      .executeTakeFirst();
    if (!locked || locked.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }
    if (locked.status === 'disconnecting') {
      throw new DomainError('MAILBOX_DISCONNECTING', 409, 'Hộp thư đang ngắt kết nối; không thể sửa cài đặt');
    }

    const row = await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        ...(input.displayName !== undefined
          ? { display_name: plainLine(input.displayName, 200) || locked.email_address }
          : {}),
        ...(input.signatureMarkdown !== undefined
          ? { signature_markdown: cleanSignature(input.signatureMarkdown) }
          : {}),
        ...(input.autoAiTriageEnabled !== undefined ? { auto_ai_triage_enabled: input.autoAiTriageEnabled } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('FORBIDDEN', 403, 'Không có quyền sửa cài đặt hộp thư');
    }

    // The name and signature are personal data: the audit row says which settings changed, never their text.
    const changed: string[] = [];
    if (input.displayName !== undefined) changed.push('displayName');
    if (input.signatureMarkdown !== undefined) changed.push('signature');
    if (input.autoAiTriageEnabled !== undefined) changed.push('autoAiTriageEnabled');
    ctx.audit({
      mailboxId: row.id,
      scope: row.scope,
      changed,
      ...(input.autoAiTriageEnabled !== undefined ? { autoAiTriageEnabled: input.autoAiTriageEnabled } : {}),
    });
    return toMailboxView(row, callerRole);
  },
});

export const mailMailboxDisconnect = defineCommand({
  name: 'mail.mailbox.disconnect',
  input: zMailMailboxDisconnectInput,
  risk: 'R2',
  sideEffect: 'external',
  access: READERS,
  runsWhenOff: 'Revoking a connected mailbox and wiping its credentials must succeed while Mail is off.',
  handler: async (ctx, input): Promise<MailMailboxDisconnectResult> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }
    if (row.hosted_domain_id) {
      throw new DomainError(
        'HOSTED_MAILBOX_REQUIRED',
        409,
        'Hộp thư công ty được cấp phát không thể ngắt kết nối chung; hãy tạm khóa hoặc bàn giao qua quản trị tên miền hộp thư công ty',
      );
    }

    if (row.scope === 'private') {
      if (row.owner_user_id !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ hộp thư cá nhân mới được ngắt kết nối');
      }
    } else {
      const priv = await resolveSharedManagerPrivilege(ctx, row.id, userId, orgRole);
      if (!priv.isOrgAdmin && priv.memberRole !== 'manager') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc quản lý hộp thư chung mới được ngắt kết nối');
      }
    }

    if (row.status === 'disconnected') {
      ctx.audit({ mailboxId: row.id, status: 'disconnected', alreadyDisconnected: true });
      return zMailMailboxDisconnectResult.parse({ mailboxId: row.id, status: 'disconnected' });
    }

    const immediateDrop = row.provider === 'sandbox' || row.provider === 'imap_smtp';
    if (immediateDrop) {
      await sql`SELECT ludy_mail.mailbox_credential_drop(${row.id}::uuid)`
        .execute(ctx.trx)
        .catch(mapCredentialDbError);
      await ctx.trx
        .updateTable('ludy_mail.mailbox_account')
        .set({
          status: 'disconnected',
          sync_cursor: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await ctx.emit(MAIL_MAILBOX_DISCONNECTED_EVENT, {
        mailboxId: row.id,
        scope: row.scope,
        provider: row.provider,
      });
      ctx.audit({ mailboxId: row.id, scope: row.scope, status: 'disconnected' });
      return zMailMailboxDisconnectResult.parse({ mailboxId: row.id, status: 'disconnected' });
    }

    await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        status: 'disconnecting',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await ctx.emit(MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT, {
      mailboxId: row.id,
      scope: row.scope,
      provider: row.provider,
    });
    ctx.audit({ mailboxId: row.id, scope: row.scope, status: 'disconnecting' });
    return zMailMailboxDisconnectResult.parse({ mailboxId: row.id, status: 'disconnecting' });
  },
});

export const mailMailboxFinishDisconnect = defineCommand({
  name: 'mail.mailbox.finish_disconnect',
  input: zMailMailboxFinishDisconnectInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  runsWhenOff: 'Completing an in-flight mailbox revocation and wiping its sealed credential must succeed while Mail is off.',
  handler: async (ctx, input): Promise<{ mailboxId: string; disconnected: boolean }> => {
    requireSystem(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forUpdate()
      .executeTakeFirst();

    if (!row || row.status !== 'disconnecting') {
      ctx.audit({ mailboxId: input.mailboxId, disconnected: false, skippedStatus: row?.status ?? 'missing' });
      return { mailboxId: input.mailboxId, disconnected: false };
    }

    await sql`SELECT ludy_mail.mailbox_credential_drop(${row.id}::uuid)`
      .execute(ctx.trx)
      .catch(mapCredentialDbError);

    await ctx.trx
      .updateTable('ludy_mail.folder')
      .set({
        delta_link: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', row.id)
      .where('delta_link', 'is not', null)
      .execute();

    await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        status: 'disconnected',
        sync_cursor: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await ctx.emit(MAIL_MAILBOX_DISCONNECTED_EVENT, {
      mailboxId: row.id,
      scope: row.scope,
      provider: row.provider,
    });
    ctx.audit({ mailboxId: row.id, scope: row.scope, disconnected: true });
    return { mailboxId: row.id, disconnected: true };
  },
});

export const mailMailboxRevokeForMember = defineCommand({
  name: 'mail.mailbox.revoke_for_member',
  input: zMailMailboxRevokeForMemberInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  runsWhenOff: 'Revoking a departed member private mailboxes must succeed while Mail is off.',
  handler: async (
    ctx,
    input,
  ): Promise<{
    userId: string;
    disconnectedCount: number;
    disconnectingCount: number;
    hostedRevokeCount?: number;
    hostedSuspendedCount?: number;
  }> => {
    requireSystem(ctx);

    const rows = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'private')
      .where('owner_user_id', '=', input.userId)
      .where('status', '<>', 'disconnected')
      .forUpdate()
      .execute();

    let disconnectedCount = 0;
    let disconnectingCount = 0;

    for (const row of rows) {
      if (row.provider === 'sandbox' || row.provider === 'imap_smtp') {
        await sql`SELECT ludy_mail.mailbox_credential_drop(${row.id}::uuid)`
          .execute(ctx.trx)
          .catch(mapCredentialDbError);
        await ctx.trx
          .updateTable('ludy_mail.mailbox_account')
          .set({
            status: 'disconnected',
            sync_cursor: null,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();
        await ctx.emit(MAIL_MAILBOX_DISCONNECTED_EVENT, {
          mailboxId: row.id,
          scope: 'private',
          provider: row.provider,
        });
        disconnectedCount += 1;
      } else {
        if (row.status !== 'disconnecting') {
          await ctx.trx
            .updateTable('ludy_mail.mailbox_account')
            .set({
              status: 'disconnecting',
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();
          await ctx.emit(MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT, {
            mailboxId: row.id,
            scope: 'private',
            provider: row.provider,
          });
        }
        disconnectingCount += 1;
      }
    }

    // Only delete remaining mailbox_member rows when the user is NOT currently an active org member
    // (protects a rejoined member from a delayed/retried revoke_for_member job), while still processing
    // hosted mailboxes marked by z_mailbox_member_mark_hosted_revoke from their prior departure (#13566).
    const activeMember = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst();

    const departedMemberships = activeMember
      ? []
      : await ctx.trx
          .selectFrom('ludy_mail.mailbox_member as mm')
          .innerJoin('ludy_mail.mailbox_account as m', (join) =>
            join.onRef('m.org_id', '=', 'mm.org_id').onRef('m.id', '=', 'mm.mailbox_id'),
          )
          .select(['m.id', 'm.hosted_domain_id', 'm.status'])
          .where('mm.org_id', '=', ctx.orgId)
          .where('mm.user_id', '=', input.userId)
          .where('m.scope', '=', 'shared')
          .execute();

    if (departedMemberships.length > 0) {
      await ctx.trx
        .deleteFrom('ludy_mail.mailbox_member')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .execute();
    }

    const directHostedIds = departedMemberships
      .filter((r) => r.hosted_domain_id !== null && r.status !== 'disconnected')
      .map((r) => r.id);

    const markedHosted = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('scope', '=', 'shared')
      .where('hosted_domain_id', 'is not', null)
      .where('status', '<>', 'disconnected')
      .where(sql<boolean>`hosted_revoke_requested_user_ids @> ARRAY[${input.userId}]::uuid[]`)
      .execute();

    const affectedHostedIds = [...new Set([...directHostedIds, ...markedHosted.map((r) => r.id)])].sort();

    const hostedMailboxIds: string[] = [];
    const suspendMailboxIds: string[] = [];
    let hostedSuspendedCount = 0;

    if (affectedHostedIds.length > 0) {
      const lockedHosted = await ctx.trx
        .selectFrom('ludy_mail.mailbox_account')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', affectedHostedIds)
        .where('scope', '=', 'shared')
        .where('hosted_domain_id', 'is not', null)
        .where('status', '<>', 'disconnected')
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();

      for (const hosted of lockedHosted) {
        hostedMailboxIds.push(hosted.id);
        const remaining = await ctx.trx
          .selectFrom('ludy_mail.mailbox_member')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', hosted.id)
          .limit(1)
          .executeTakeFirst();
        if (!remaining) {
          suspendMailboxIds.push(hosted.id);
          await ctx.trx
            .updateTable('ludy_mail.mailbox_account')
            .set({
              status: 'suspended',
              hosted_revoke_requested_at: ctx.now,
              hosted_revoke_requested_user_ids: sql`pg_catalog.array_remove(hosted_revoke_requested_user_ids, ${input.userId}::uuid)`,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', hosted.id)
            .execute();
          if (hosted.status !== 'suspended') {
            hostedSuspendedCount += 1;
          }
        } else {
          // Keep hosted_revoke_requested_at set until the worker acknowledges upstream credential rotation (#13566).
          await ctx.trx
            .updateTable('ludy_mail.mailbox_account')
            .set({
              hosted_revoke_requested_at: ctx.now,
              hosted_revoke_requested_user_ids: sql`pg_catalog.array_remove(hosted_revoke_requested_user_ids, ${input.userId}::uuid)`,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', hosted.id)
            .execute();
        }
      }

      if (hostedMailboxIds.length > 0) {
        await ctx.emit(MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT, {
          userId: input.userId,
          mailboxIds: hostedMailboxIds,
          suspendMailboxIds,
        });
      }
    }

    ctx.audit({
      userId: input.userId,
      disconnectedCount,
      disconnectingCount,
      hostedRevokeCount: hostedMailboxIds.length,
      hostedSuspendedCount,
    });
    return hostedMailboxIds.length > 0
      ? {
          userId: input.userId,
          disconnectedCount,
          disconnectingCount,
          hostedRevokeCount: hostedMailboxIds.length,
          hostedSuspendedCount,
        }
      : {
          userId: input.userId,
          disconnectedCount,
          disconnectingCount,
        };
  },
});

export const mailMailboxMemberSet = defineCommand({
  name: 'mail.mailbox.member_set',
  input: zMailMailboxMemberSetInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMailboxMemberView> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!mailbox || mailbox.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư chung');
    }
    if (mailbox.scope !== 'shared') {
      throw new DomainError('MAILBOX_NOT_SHARED', 422, 'Chỉ hộp thư chung mới có thể phân quyền thành viên');
    }

    const priv = await resolveSharedManagerPrivilege(ctx, mailbox.id, userId, orgRole);
    if (!priv.isOrgAdmin && priv.memberRole !== 'manager') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc quản lý hộp thư chung mới được thay đổi thành viên');
    }

    const lockedMailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedMailbox || lockedMailbox.status === 'disconnected') {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư chung');
    }

    const targetMember = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!targetMember) {
      throw new DomainError('MEMBER_NOT_FOUND', 404, 'Thành viên không thuộc tổ chức này');
    }
    if (targetMember.role === 'viewer' && input.role !== 'viewer') {
      throw new DomainError('MAILBOX_ROLE_EXCEEDS_ORG_ROLE', 422, 'Thành viên chỉ có quyền xem trong tổ chức không thể làm quản lý hoặc người gửi hộp thư chung');
    }

    if (input.role !== 'manager' && !priv.isOrgAdmin) {
      const currentTarget = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('user_id', '=', input.userId)
        .forUpdate()
        .executeTakeFirst();
      if (currentTarget?.role === 'manager') {
        const managers = await ctx.trx
          .selectFrom('ludy_mail.mailbox_member')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('role', '=', 'manager')
          .execute();
        if (managers.length <= 1) {
          throw new DomainError('LAST_MANAGER', 409, 'Hộp thư chung phải còn ít nhất một quản lý');
        }
      }
    }

    const saved = await ctx.trx
      .insertInto('ludy_mail.mailbox_member')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        user_id: input.userId,
        role: input.role,
        added_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'mailbox_id', 'user_id']).doUpdateSet({
          role: input.role,
          updated_at: ctx.now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch(mapCredentialDbError);

    const { rows: profiles } = await sql<{ user_id: string; name: string | null; email: string | null }>`
      SELECT user_id, display_name AS name, email FROM ludy_kernel.member_profiles(${[saved.user_id]}::uuid[])`.execute(ctx.trx);
    const profile = profiles[0];

    ctx.audit({ mailboxId: mailbox.id, targetUserId: saved.user_id, role: saved.role });
    return zMailMailboxMemberView.parse({
      id: saved.id,
      mailboxId: saved.mailbox_id,
      userId: saved.user_id,
      role: saved.role,
      addedBy: saved.added_by,
      name: profile?.name ?? null,
      email: profile?.email ?? null,
      createdAt: isoOf(saved.created_at),
      updatedAt: isoOf(saved.updated_at),
    });
  },
});

export const mailMailboxMemberRemove = defineCommand({
  name: 'mail.mailbox.member_remove',
  input: zMailMailboxMemberRemoveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<{ mailboxId: string; userId: string; removed: boolean }> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!mailbox) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư chung');
    }
    if (mailbox.scope !== 'shared') {
      throw new DomainError('MAILBOX_NOT_SHARED', 422, 'Chỉ hộp thư chung mới có danh sách thành viên');
    }

    const priv = await resolveSharedManagerPrivilege(ctx, mailbox.id, userId, orgRole);
    if (!priv.isOrgAdmin && priv.memberRole !== 'manager') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc quản lý hộp thư chung mới được gỡ thành viên');
    }

    const lockedMailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'hosted_domain_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedMailbox) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư chung');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_mail.mailbox_member')
      .select(['id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('user_id', '=', input.userId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      ctx.audit({ mailboxId: mailbox.id, targetUserId: input.userId, removed: false });
      return { mailboxId: mailbox.id, userId: input.userId, removed: false };
    }

    if (existing.role === 'manager' && !priv.isOrgAdmin) {
      const managers = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('role', '=', 'manager')
        .execute();
      if (managers.length <= 1) {
        throw new DomainError('LAST_MANAGER', 409, 'Hộp thư chung phải còn ít nhất một quản lý');
      }
    }

    // Mark hosted_revoke_requested_at BEFORE deleting the membership row so a member-role mailbox manager
    // removing themselves still satisfies can_manage_shared_mailbox under RLS on mailbox_account (#13566).
    const isLiveHosted = lockedMailbox.hosted_domain_id !== null && lockedMailbox.status !== 'disconnected';
    if (isLiveHosted) {
      const marked = await ctx.trx
        .updateTable('ludy_mail.mailbox_account')
        .set({
          hosted_revoke_requested_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', mailbox.id)
        .returning('id')
        .executeTakeFirst();
      if (!marked) {
        throw new DomainError('FORBIDDEN', 403, 'Không thể ghi nhận yêu cầu xoay vòng mật khẩu hộp thư công ty');
      }
    }

    await ctx.trx
      .deleteFrom('ludy_mail.mailbox_member')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    // Removing a member from a hosted company mailbox must durably rotate its Stalwart password
    // so the removed member cannot retain direct IMAP/JMAP credentials (#13566).
    if (isLiveHosted) {
      await ctx.emit(MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT, {
        userId: input.userId,
        mailboxIds: [mailbox.id],
        suspendMailboxIds: [],
      });
    }

    ctx.audit({ mailboxId: mailbox.id, targetUserId: input.userId, removed: true });
    return { mailboxId: mailbox.id, userId: input.userId, removed: true };
  },
});

// ============================================================================
// Queries
// ============================================================================

export const mailMailboxList = defineQuery({
  name: 'mail.mailbox.list',
  input: zMailMailboxListInput,
  access: READERS,
  handler: async (ctx, input): Promise<{ mailboxes: MailMailboxView[] }> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    let query = ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('scope', 'asc')
      .orderBy('created_at', 'asc');

    if (input.scope) {
      query = query.where('scope', '=', input.scope);
    }
    if (!input.includeDisconnected) {
      query = query.where('status', '<>', 'disconnected');
    }

    const rows = await query.limit(200).execute();
    const sharedIds = rows.filter((r) => r.scope === 'shared').map((r) => r.id);
    const membershipMap = new Map<string, MailMemberRole>();
    if (sharedIds.length > 0) {
      const memberships = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select(['mailbox_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('mailbox_id', 'in', sharedIds)
        .execute();
      for (const m of memberships) {
        membershipMap.set(m.mailbox_id, m.role as MailMemberRole);
      }
    }

    const mailboxes = rows.map((row) => {
      const callerRole: MailCallerRole =
        row.scope === 'private'
          ? 'owner'
          : membershipMap.get(row.id) ?? (orgRole === 'owner' || orgRole === 'admin' ? 'org_admin' : 'viewer');
      return toMailboxView(row, callerRole);
    });
    return { mailboxes };
  },
});

export const mailMailboxGet = defineQuery({
  name: 'mail.mailbox.get',
  input: zMailMailboxGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailMailboxView> => {
    const { userId, orgRole } = requireHumanUser(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }

    let callerRole: MailCallerRole = 'owner';
    if (row.scope === 'shared') {
      const member = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', row.id)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      callerRole = (member?.role as MailMemberRole | undefined) ?? (orgRole === 'owner' || orgRole === 'admin' ? 'org_admin' : 'viewer');
    }

    return toMailboxView(row, callerRole);
  },
});

export const mailMailboxMembers = defineQuery({
  name: 'mail.mailbox.members',
  input: zMailMailboxMembersInput,
  access: READERS,
  handler: async (ctx, input): Promise<{ members: MailMailboxMemberView[] }> => {
    requireHumanUser(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!mailbox) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }
    if (mailbox.scope !== 'shared') {
      return { members: [] };
    }

    const rows = await ctx.trx
      .selectFrom('ludy_mail.mailbox_member')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .orderBy('created_at', 'asc')
      .limit(500)
      .execute();

    if (rows.length === 0) return { members: [] };

    const userIds = rows.map((r) => r.user_id);
    const { rows: profiles } = await sql<{ user_id: string; name: string | null; email: string | null }>`
      SELECT user_id, display_name AS name, email FROM ludy_kernel.member_profiles(${userIds}::uuid[])`.execute(ctx.trx);
    const profileMap = new Map(profiles.map((p) => [p.user_id, p]));

    return {
      members: rows.map((r) => {
        const p = profileMap.get(r.user_id);
        return zMailMailboxMemberView.parse({
          id: r.id,
          mailboxId: r.mailbox_id,
          userId: r.user_id,
          role: r.role,
          addedBy: r.added_by,
          name: p?.name ?? null,
          email: p?.email ?? null,
          createdAt: isoOf(r.created_at),
          updatedAt: isoOf(r.updated_at),
        });
      }),
    };
  },
});

export const mailMailboxWorkerContext = defineQuery({
  name: 'mail.mailbox.worker_context',
  input: zMailMailboxWorkerContextInput,
  access: 'system',
  runsWhenOff: 'Loading mailbox revocation context for the worker must succeed while Mail is off.',
  handler: async (ctx, input): Promise<MailMailboxWorkerContextView | null> => {
    requireSystem(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();
    if (!row) return null;

    const credQuery =
      input.purpose === 'sync'
        ? sql<{ key_id: string; envelope: Buffer; token_expires_at: Date | string | null }>`
            SELECT key_id, envelope, token_expires_at
              FROM ludy_mail.mailbox_credential_open_for_sync(${row.id}::uuid)`
        : sql<{ key_id: string; envelope: Buffer; token_expires_at: Date | string | null }>`
            SELECT key_id, envelope, token_expires_at
              FROM ludy_mail.mailbox_credential_open_for_revoke(${row.id}::uuid)`;

    const { rows: credRows } = await credQuery.execute(ctx.trx).catch(mapCredentialDbError);
    const cred = credRows[0];

    return zMailMailboxWorkerContextView.parse({
      mailboxId: row.id,
      scope: row.scope,
      ownerUserId: row.owner_user_id,
      provider: row.provider,
      emailAddress: row.email_address,
      status: row.status,
      syncCursor: row.sync_cursor,
      lastSyncedAt: row.last_synced_at ? isoOf(row.last_synced_at) : null,
      imapHost: row.imap_host,
      imapPort: row.imap_port,
      smtpHost: row.smtp_host,
      smtpPort: row.smtp_port,
      credential: cred
        ? {
            keyId: cred.key_id,
            envelope: Buffer.from(cred.envelope).toString('base64'),
            tokenExpiresAt: cred.token_expires_at ? isoOf(cred.token_expires_at) : null,
          }
        : null,
    });
  },
});

export const mailMailboxReconnectCredentialContext = defineQuery({
  name: 'mail.mailbox.reconnect_credential_context',
  input: zMailMailboxReconnectCredentialContextInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMailboxReconnectCredentialContextView | null> => {
    requireHumanUser(ctx);
    const { rows } = await sql<{ key_id: string; envelope: Buffer }>`
      SELECT key_id, envelope
      FROM ludy_mail.mailbox_credential_open_for_reconnect(${input.mailboxId}::uuid)`
      .execute(ctx.trx)
      .catch(mapCredentialDbError);
    const row = rows[0];
    if (!row) return null;
    return zMailMailboxReconnectCredentialContextView.parse({
      keyId: row.key_id,
      envelope: Buffer.from(row.envelope).toString('base64'),
    });
  },
});

export const mailboxCommands = [
  mailMailboxConnect,
  mailMailboxConnectShared,
  mailMailboxUpdate,
  mailMailboxDisconnect,
  mailMailboxFinishDisconnect,
  mailMailboxRevokeForMember,
  mailMailboxMemberSet,
  mailMailboxMemberRemove,
];

export const mailboxQueries = [
  mailMailboxList,
  mailMailboxGet,
  mailMailboxMembers,
  mailMailboxWorkerContext,
  mailMailboxReconnectCredentialContext,
];
