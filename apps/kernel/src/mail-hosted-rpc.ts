// SPDX-License-Identifier: AGPL-3.0-only
// RPC orchestration helpers for Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// runs all external MailboxProvisioningAdapter calls, 2048-bit RSA DKIM key generation/sealing,
// and read-only DNS diagnostic previews strictly outside database transactions, never leaks
// initialPassword or operator tokens into DB, audit, outbox, logs, or responses, and persists
// every state change through Runtime.execute().
import { randomUUID } from 'node:crypto';
import {
  mailHostedDkimBinding,
  type MailHostedDnsRecordView,
  type MailHostedDomainListResult,
  type MailHostedDomainRegisterRpcInput,
  type MailHostedDomainRemoveInput,
  type MailHostedDomainRemoveResult,
  type MailHostedDomainVerifyResult,
  type MailHostedDomainView,
  type MailHostedMailboxAliasSetInput,
  type MailHostedMailboxCreateRpcInput,
  type MailHostedMailboxListInput,
  type MailHostedMailboxListResult,
  type MailHostedMailboxStatusActionInput,
  type MailHostedMailboxTransferResult,
  type MailHostedMailboxTransferRpcInput,
  type MailHostedMailboxView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  hasFreshMfa,
  type CredentialBroker,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  ProvisioningError,
  redactProvisioningText,
  verifyHostedMailDnsRecords,
  type DnsRecordReader,
  type MailboxProvisioningAdapter,
} from '@ludy/mail';
import {
  MAX_HOSTED_DOMAINS_PER_ORG,
  defaultMxTargetForDomain,
  generateHostedDkimMaterial,
  normalizeHostedEmailAddress,
  normalizeHostedMailDomain,
  normalizeHostedSpfInclude,
} from '@ludy/mod-mail';

export interface MailHostedRpcDefaults {
  mxTarget?: string | undefined;
  spfInclude?: string | undefined;
}

export interface MailHostedRpcDeps {
  runtime: Runtime;
  broker?: CredentialBroker | undefined;
  provisioning?: MailboxProvisioningAdapter | undefined;
  dns?: DnsRecordReader | undefined;
  defaults?: MailHostedRpcDefaults | undefined;
}

function requireProvisioning(deps: MailHostedRpcDeps): MailboxProvisioningAdapter {
  if (!deps.provisioning) {
    throw new DomainError(
      'MAIL_PROVISIONING_UNAVAILABLE',
      503,
      'Dịch vụ cấp phát hộp thư công ty chưa được cấu hình trên máy chủ',
    );
  }
  return deps.provisioning;
}

function requireBroker(deps: MailHostedRpcDeps): CredentialBroker {
  if (!deps.broker || deps.broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  return deps.broker;
}

function mapProvisioningError(error: unknown, secrets: readonly string[] = []): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof ProvisioningError) {
    switch (error.code) {
      case 'DOMAIN_ALREADY_EXISTS':
        return new DomainError('HOSTED_DOMAIN_EXISTS', 409, 'Tên miền này đã tồn tại trên máy chủ hộp thư');
      case 'MAILBOX_ALREADY_EXISTS':
        return new DomainError('HOSTED_MAILBOX_EXISTS', 409, 'Địa chỉ hộp thư công ty này đã tồn tại trên máy chủ thư');
      case 'MAILBOX_NOT_FOUND':
        return new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư trên máy chủ cấp phát');
      case 'AUTH_FAILED':
        return new DomainError('MAIL_PROVISIONING_AUTH_FAILED', 502, 'Xác thực với máy chủ cấp phát hộp thư thất bại');
      case 'RATE_LIMITED':
        return new DomainError('MAIL_PROVISIONING_RATE_LIMITED', 429, 'Máy chủ cấp phát hộp thư đang giới hạn tần suất, vui lòng thử lại sau');
      case 'UNREACHABLE':
        return new DomainError('MAIL_PROVISIONING_UNREACHABLE', 503, 'Không kết nối được tới máy chủ cấp phát hộp thư lúc này');
      case 'BAD_REQUEST': {
        const safe = redactProvisioningText(error.message, secrets);
        return new DomainError(
          'MAIL_PROVISIONING_BAD_REQUEST',
          422,
          safe ? `Yêu cầu cấp phát hộp thư không hợp lệ (${safe})` : 'Yêu cầu cấp phát hộp thư không hợp lệ',
        );
      }
    }
  }
  return new DomainError('MAIL_PROVISIONING_FAILED', 503, 'Không thể thực hiện thao tác trên máy chủ cấp phát hộp thư');
}

export async function listHostedDomainsRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
): Promise<MailHostedDomainListResult> {
  const result = await deps.runtime.query<MailHostedDomainListResult>(
    'mail.hosted_domain.list',
    {},
    { actor, orgId },
  );
  return {
    provider: deps.provisioning?.provider ?? result.provider,
    domains: result.domains,
  };
}

export async function registerHostedDomainRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedDomainRegisterRpcInput,
): Promise<MailHostedDomainView> {
  const broker = requireBroker(deps);
  const provisioning = requireProvisioning(deps);
  const domain = normalizeHostedMailDomain(input.domain);
  if (!domain) {
    throw new DomainError(
      'HOSTED_DOMAIN_INVALID',
      422,
      'Hãy nhập tên miền công khai hợp lệ của doanh nghiệp (ví dụ congty.vn)',
    );
  }
  const rawMx = input.mxTarget ?? deps.defaults?.mxTarget;
  const mxTarget = rawMx ? normalizeHostedMailDomain(rawMx) : defaultMxTargetForDomain(domain);
  if (!mxTarget) {
    throw new DomainError('HOSTED_DOMAIN_MX_INVALID', 422, 'Máy chủ MX đích phải là tên miền công khai hợp lệ');
  }
  const rawSpf = input.spfInclude ?? deps.defaults?.spfInclude;
  let spfInclude: string | null = null;
  if (rawSpf) {
    spfInclude = normalizeHostedSpfInclude(rawSpf);
    if (!spfInclude) {
      throw new DomainError('HOSTED_DOMAIN_SPF_INVALID', 422, 'Giá trị SPF include không hợp lệ');
    }
  }

  // Check duplicates and org cap before spending CPU on 2048-bit RSA keygen or calling upstream.
  const current = await deps.runtime.query<MailHostedDomainListResult>(
    'mail.hosted_domain.list',
    {},
    { actor, orgId },
  );
  if (current.domains.some((item) => item.domain === domain)) {
    throw new DomainError('HOSTED_DOMAIN_EXISTS', 409, 'Tên miền này đã được đăng ký trong tổ chức của bạn');
  }
  if (current.domains.length >= MAX_HOSTED_DOMAINS_PER_ORG) {
    throw new DomainError(
      'HOSTED_DOMAIN_LIMIT',
      409,
      `Mỗi tổ chức có tối đa ${MAX_HOSTED_DOMAINS_PER_ORG} tên miền hộp thư công ty`,
    );
  }

  const hostedDomainId = randomUUID();
  const material = await generateHostedDkimMaterial();
  let privateKeyPem: string | null = material.privateKeyPem;
  let sealed: { keyId: string; envelope: Buffer };
  try {
    sealed = broker.seal(privateKeyPem, mailHostedDkimBinding(orgId, hostedDomainId));
  } finally {
    privateKeyPem = null;
  }

  try {
    await provisioning.provisionDomain({ domain, idempotent: true });
  } catch (error) {
    throw mapProvisioningError(error);
  }

  return deps.runtime.execute<MailHostedDomainView>(
    'mail.hosted_domain.register',
    {
      hostedDomainId,
      domain,
      provisioningProvider: provisioning.provider,
      dkimSelector: material.dkimSelector,
      dkimPublicKey: material.dkimPublicKey,
      mxTarget,
      spfInclude,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
      },
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function verifyHostedDomainRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: { id: string; idempotencyKey?: string | undefined },
): Promise<MailHostedDomainVerifyResult> {
  const queued = await deps.runtime.execute<{ id: string; domain: string; queued: true }>(
    'mail.hosted_domain.verify',
    { id: input.id },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );

  // Optional read-only live DNS diagnostic preview strictly outside DB transactions;
  // authoritative verification status is still persisted by QUEUES.mailDomainCheck in system context.
  let liveCheck: MailHostedDomainVerifyResult['liveCheck'] = null;
  if (deps.dns) {
    try {
      const listed = await deps.runtime.query<MailHostedDomainListResult>(
        'mail.hosted_domain.list',
        {},
        { actor, orgId },
      );
      const found = listed.domains.find((item) => item.id === queued.id);
      const dkimRecord = found?.records.find((r) => r.purpose === 'dkim');
      const dkimPublicKey = dkimRecord?.value.match(/\bp=([A-Za-z0-9+/=]+)/)?.[1] ?? null;
      if (found && dkimPublicKey) {
        const evalResult = await verifyHostedMailDnsRecords(
          found.domain,
          {
            mx: { exchange: found.mxTarget },
            ...(found.spfInclude ? { spf: { include: found.spfInclude } } : {}),
            dkim: { selector: found.dkimSelector, publicKey: dkimPublicKey },
            dmarc: { minPolicy: 'none' },
          },
          deps.dns,
        );
        const nowIso = new Date().toISOString();
        const liveRecords: MailHostedDnsRecordView[] = found.records.map((rec) => {
          const check = evalResult.records[rec.purpose];
          const verified = check.status === 'verified';
          return {
            ...rec,
            status: check.checked ? check.status : 'unchecked',
            verified,
            verifiedAt: verified ? nowIso : rec.verifiedAt,
            diagnosticCode: check.diagnosticCode,
            guidanceKey: check.guidanceKey,
          };
        });
        liveCheck = {
          allVerified: evalResult.allVerified,
          unavailable: evalResult.unavailable,
          records: liveRecords,
        };
      }
    } catch {
      liveCheck = null;
    }
  }

  return {
    id: queued.id,
    domain: queued.domain,
    queued: true,
    liveCheck,
  };
}

export async function removeHostedDomainRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedDomainRemoveInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedDomainRemoveResult> {
  return deps.runtime.execute<MailHostedDomainRemoveResult>(
    'mail.hosted_domain.remove',
    { id: input.id },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function listHostedMailboxesRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxListInput,
): Promise<MailHostedMailboxListResult> {
  return deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    input,
    { actor, orgId },
  );
}

export async function createHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxCreateRpcInput,
): Promise<MailHostedMailboxView> {
  const provisioning = requireProvisioning(deps);
  const listed = await deps.runtime.query<MailHostedDomainListResult>(
    'mail.hosted_domain.list',
    {},
    { actor, orgId },
  );
  const domainRow = listed.domains.find((d) => d.id === input.hostedDomainId);
  if (!domainRow) {
    throw new DomainError('HOSTED_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền hộp thư công ty');
  }
  if (domainRow.status !== 'verified') {
    throw new DomainError(
      'HOSTED_DOMAIN_NOT_VERIFIED',
      409,
      'Tên miền chưa xác minh đủ bản ghi DNS (MX, SPF, DKIM, DMARC) nên chưa thể tạo hộp thư mới',
    );
  }

  const secretList = input.initialPassword ? [input.initialPassword] : [];
  let created;
  try {
    // initialPassword stays strictly in this external call outside DB tx and is never persisted or returned.
    created = await provisioning.createMailbox({
      domain: domainRow.domain,
      localPart: input.localPart,
      displayName: input.displayName,
      ...(input.quotaBytes !== undefined ? { quotaBytes: input.quotaBytes } : {}),
      ...(input.initialPassword !== undefined ? { initialPassword: input.initialPassword } : {}),
      idempotent: true,
    });
  } catch (error) {
    throw mapProvisioningError(error, secretList);
  }

  return deps.runtime.execute<MailHostedMailboxView>(
    'mail.hosted_mailbox.create',
    {
      hostedDomainId: domainRow.id,
      localPart: input.localPart,
      displayName: input.displayName,
      ...(created.quotaBytes !== null
        ? { quotaBytes: created.quotaBytes }
        : input.quotaBytes !== undefined
          ? { quotaBytes: input.quotaBytes }
          : {}),
      externalId: created.externalId,
      ...(input.assignUserId ? { assignUserId: input.assignUserId } : {}),
      memberRole: input.memberRole,
      operatorManaged: created.operatorManaged,
      operatorActionHint: created.operatorActionHint ?? null,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function setHostedMailboxAliasesRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxAliasSetInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  const provisioning = requireProvisioning(deps);
  const listed = await deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    { includeDisconnected: false },
    { actor, orgId },
  );
  const mailbox = listed.mailboxes.find((m) => m.id === input.mailboxId);
  if (!mailbox) {
    throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
  }

  const primaryAddr = mailbox.emailAddress.toLowerCase();
  const nextSet = new Set<string>();
  for (const raw of input.aliases) {
    const parsed = normalizeHostedEmailAddress(raw);
    if (!parsed || parsed.domain !== mailbox.domain) {
      throw new DomainError(
        'HOSTED_ALIAS_INVALID',
        422,
        `Mỗi bí danh phải là địa chỉ email hợp lệ thuộc tên miền ${mailbox.domain}`,
      );
    }
    if (parsed.address === primaryAddr) {
      throw new DomainError('HOSTED_ALIAS_PRIMARY', 422, 'Bí danh không được trùng với địa chỉ hộp thư chính');
    }
    nextSet.add(parsed.address);
  }
  const nextAliases = [...nextSet].sort();
  const currentSet = new Set(mailbox.aliases.map((a) => a.toLowerCase()));
  const toAdd = nextAliases.filter((a) => !currentSet.has(a));
  const toRemove = [...currentSet].filter((a) => !nextSet.has(a));

  let operatorManaged = provisioning.provider === 'external_imap';
  let operatorActionHint: string | null = null;
  try {
    for (const aliasAddress of toAdd) {
      const res = await provisioning.addAlias({
        mailboxAddress: mailbox.emailAddress,
        aliasAddress,
        idempotent: true,
      });
      operatorManaged = res.operatorManaged;
      operatorActionHint = res.operatorActionHint ?? operatorActionHint;
    }
    for (const aliasAddress of toRemove) {
      const res = await provisioning.removeAlias({
        mailboxAddress: mailbox.emailAddress,
        aliasAddress,
        idempotent: true,
      });
      operatorManaged = res.operatorManaged;
      operatorActionHint = res.operatorActionHint ?? operatorActionHint;
    }
  } catch (error) {
    throw mapProvisioningError(error);
  }

  return deps.runtime.execute<MailHostedMailboxView>(
    'mail.hosted_mailbox.alias_set',
    {
      mailboxId: mailbox.id,
      aliases: nextAliases,
      operatorManaged,
      operatorActionHint,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function suspendHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxStatusActionInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  const provisioning = requireProvisioning(deps);
  const listed = await deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    { includeDisconnected: false },
    { actor, orgId },
  );
  const mailbox = listed.mailboxes.find((m) => m.id === input.mailboxId);
  if (!mailbox) {
    throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
  }

  let result;
  try {
    result = await provisioning.suspendMailbox({
      address: mailbox.emailAddress,
      ...(input.reason ? { reason: input.reason } : {}),
    });
  } catch (error) {
    throw mapProvisioningError(error);
  }

  return deps.runtime.execute<MailHostedMailboxView>(
    'mail.hosted_mailbox.suspend',
    {
      mailboxId: mailbox.id,
      ...(input.reason ? { reason: input.reason } : {}),
      operatorManaged: result.operatorManaged,
      operatorActionHint: result.operatorActionHint ?? null,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function resumeHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxStatusActionInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  const provisioning = requireProvisioning(deps);
  const listed = await deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    { includeDisconnected: false },
    { actor, orgId },
  );
  const mailbox = listed.mailboxes.find((m) => m.id === input.mailboxId);
  if (!mailbox) {
    throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư công ty');
  }

  let result;
  try {
    result = await provisioning.resumeMailbox({
      address: mailbox.emailAddress,
      ...(input.reason ? { reason: input.reason } : {}),
    });
  } catch (error) {
    throw mapProvisioningError(error);
  }

  return deps.runtime.execute<MailHostedMailboxView>(
    'mail.hosted_mailbox.resume',
    {
      mailboxId: mailbox.id,
      ...(input.reason ? { reason: input.reason } : {}),
      operatorManaged: result.operatorManaged,
      operatorActionHint: result.operatorActionHint ?? null,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}

export async function transferHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxTransferRpcInput,
): Promise<MailHostedMailboxTransferResult> {
  // R3 fresh-MFA step-up gate enforced BEFORE any external provisioning call (and enforced again inside Runtime.execute).
  if (!hasFreshMfa(actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để bàn giao hộp thư công ty khi nhân sự nghỉ việc',
    );
  }
  const provisioning = requireProvisioning(deps);
  const listed = await deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    { includeDisconnected: false },
    { actor, orgId },
  );
  const source = listed.mailboxes.find((m) => m.id === input.sourceMailboxId);
  const target = listed.mailboxes.find((m) => m.id === input.targetMailboxId);
  if (!source || !target) {
    throw new DomainError('HOSTED_MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư nguồn hoặc hộp thư nhận bàn giao');
  }
  if (target.status !== 'active') {
    throw new DomainError('HOSTED_MAILBOX_TARGET_INACTIVE', 409, 'Hộp thư nhận bàn giao phải đang ở trạng thái hoạt động');
  }

  let transferResult;
  try {
    transferResult = await provisioning.transferMailbox({
      sourceAddress: source.emailAddress,
      targetAddress: target.emailAddress,
      mode: input.mode,
      suspendSource: input.suspendSource,
      addSourceAsAlias: input.addSourceAsAlias,
    });
  } catch (error) {
    throw mapProvisioningError(error);
  }

  return deps.runtime.execute<MailHostedMailboxTransferResult>(
    'mail.hosted_mailbox.transfer',
    {
      sourceMailboxId: source.id,
      targetMailboxId: target.id,
      mode: transferResult.mode,
      suspendSource: transferResult.sourceSuspended,
      addSourceAsAlias: transferResult.aliasAdded,
      ...(input.targetManagerUserId ? { targetManagerUserId: input.targetManagerUserId } : {}),
      ...(input.departingUserId ? { departingUserId: input.departingUserId } : {}),
      archiveFolderName: transferResult.archiveFolderName,
      operatorManaged: transferResult.operatorManaged,
      operatorActionHint: transferResult.operatorActionHint ?? null,
    },
    { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
  );
}
