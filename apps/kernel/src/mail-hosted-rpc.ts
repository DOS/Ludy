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
  type MailHostedMailboxBeginPasswordResetResult,
  type MailHostedMailboxCreateRpcInput,
  type MailHostedMailboxGetResult,
  type MailHostedMailboxListInput,
  type MailHostedMailboxListResult,
  type MailHostedMailboxResetPasswordResult,
  type MailHostedMailboxResetPasswordRpcInput,
  type MailHostedMailboxStatusActionInput,
  type MailHostedMailboxTransferPreflightResult,
  type MailHostedMailboxTransferResult,
  type MailHostedMailboxTransferRpcInput,
  type MailHostedMailboxView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  type CredentialBroker,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  ProvisioningError,
  normalizeMailboxAddress,
  redactProvisioningText,
  verifyHostedMailDnsRecords,
  type DnsRecordReader,
  type MailboxProvisioningAdapter,
} from '@ludy/mail';
import {
  MAX_HOSTED_DOMAINS_PER_ORG,
  defaultMxTargetForDomain,
  generateHostedDkimMaterial,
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
        return new DomainError('MAIL_PROVISIONING_AUTH_FAILED', 503, 'Xác thực với máy chủ cấp phát hộp thư thất bại');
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

// Per-key in-process serialization so concurrent alias or provisioning mutations on the same mailbox
// cannot interleave external adapter calls against stale DB snapshots.
const mailboxMutationQueues = new Map<string, Promise<unknown>>();

async function withMailboxLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = mailboxMutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => undefined).then(() => gate);
  mailboxMutationQueues.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (mailboxMutationQueues.get(key) === tail) {
      mailboxMutationQueues.delete(key);
    }
  }
}

// Re-hydrates in-memory non-Stalwart adapters (sandbox / external_imap) from Postgres state
// so alias/suspend/resume/transfer survive API restarts and multi-replica routing cleanly.
async function ensureAdapterMailbox(
  provisioning: MailboxProvisioningAdapter,
  mailbox: MailHostedMailboxView,
): Promise<void> {
  if (provisioning.provider === 'stalwart') return;
  await provisioning.provisionDomain({ domain: mailbox.domain, idempotent: true });
  const at = mailbox.emailAddress.indexOf('@');
  const localPart = at > 0 ? mailbox.emailAddress.slice(0, at) : mailbox.emailAddress;
  await provisioning.createMailbox({
    domain: mailbox.domain,
    localPart,
    displayName: mailbox.displayName,
    ...(mailbox.quotaBytes !== null ? { quotaBytes: mailbox.quotaBytes } : {}),
    idempotent: true,
  });
  for (const aliasAddress of mailbox.aliases) {
    try {
      await provisioning.addAlias({
        mailboxAddress: mailbox.emailAddress,
        aliasAddress,
        idempotent: true,
      });
    } catch (error) {
      // If an alias is a previously transferred primary mailbox (already re-hydrated in the in-memory adapter),
      // restore the transfer relationship instead of failing with MAILBOX_ALREADY_EXISTS.
      if (error instanceof ProvisioningError && error.code === 'MAILBOX_ALREADY_EXISTS') {
        await provisioning.transferMailbox({
          sourceAddress: aliasAddress,
          targetAddress: mailbox.emailAddress,
          mode: 'alias_and_suspend',
          suspendSource: true,
          addSourceAsAlias: true,
        });
      } else {
        throw error;
      }
    }
  }
  if (mailbox.status === 'suspended') {
    await provisioning.suspendMailbox({ address: mailbox.emailAddress });
  }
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

  // Check duplicates and org cap before spending CPU on 2048-bit RSA keygen.
  // Note: upstream provisioning.provisionDomain() is intentionally deferred until after DNS ownership
  // is verified (when creating the first mailbox), so unverified domains never pollute a shared mail server.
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
  // authoritative verification status is persisted by QUEUES.mailDomainCheck in system context.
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
            spf: found.spfInclude ? { include: found.spfInclude } : { mechanisms: ['mx'] },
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

  const candidateAddress = `${input.localPart.toLowerCase()}@${domainRow.domain}`;
  const existingBoxes = await deps.runtime.query<MailHostedMailboxListResult>(
    'mail.hosted_mailbox.list',
    { hostedDomainId: domainRow.id, includeDisconnected: false, limit: 500 },
    { actor, orgId },
  );
  if (existingBoxes.mailboxes.some((m) => m.emailAddress.toLowerCase() === candidateAddress)) {
    throw new DomainError('HOSTED_MAILBOX_EXISTS', 409, 'Địa chỉ hộp thư công ty này đã tồn tại');
  }

  const secretList = input.initialPassword ? [input.initialPassword] : [];
  let created;
  try {
    // Provision the verified domain idempotently before creating the mailbox, strictly outside DB tx.
    await provisioning.provisionDomain({ domain: domainRow.domain, idempotent: true });
    // initialPassword stays strictly in this external call outside DB tx and is never persisted or returned.
    // Use idempotent: false so a new tenant creating an address on a re-claimed domain never silently adopts
    // an unrevoked upstream Stalwart principal whose old password a former tenant still holds.
    created = await provisioning.createMailbox({
      domain: domainRow.domain,
      localPart: input.localPart,
      displayName: input.displayName,
      ...(input.quotaBytes !== undefined ? { quotaBytes: input.quotaBytes } : {}),
      ...(input.initialPassword !== undefined ? { initialPassword: input.initialPassword } : {}),
      idempotent: false,
    });
  } catch (error) {
    throw mapProvisioningError(error, secretList);
  }

  try {
    return await deps.runtime.execute<MailHostedMailboxView>(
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
  } catch (error) {
    // Best-effort rollback of a newly provisioned upstream mailbox if the DB write fails (e.g. invalid assignUserId).
    // Never delete if another concurrent request won the DB unique constraint (HOSTED_MAILBOX_EXISTS), and double-check
    // that no live mailbox row exists for this address before deleting upstream.
    const wonByConcurrentRequest = error instanceof DomainError && error.code === 'HOSTED_MAILBOX_EXISTS';
    if (created.status === 'active' && !wonByConcurrentRequest) {
      const current = await deps.runtime
        .query<MailHostedMailboxListResult>(
          'mail.hosted_mailbox.list',
          { hostedDomainId: domainRow.id, includeDisconnected: false, limit: 500 },
          { actor, orgId },
        )
        .catch(() => null);
      const ownedInDb = current?.mailboxes.some(
        (m) => m.emailAddress.toLowerCase() === created.address.toLowerCase(),
      );
      if (current !== null && !ownedInDb) {
        await provisioning.deleteMailbox({ address: created.address, idempotent: true }).catch(() => undefined);
      }
    }
    throw error;
  }
}

export async function setHostedMailboxAliasesRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxAliasSetInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  return withMailboxLock(`${orgId}:${input.mailboxId.toLowerCase()}`, async () => {
    const provisioning = requireProvisioning(deps);
    const { mailbox, domainStatus } = await deps.runtime.query<MailHostedMailboxGetResult>(
      'mail.hosted_mailbox.get',
      { mailboxId: input.mailboxId },
      { actor, orgId },
    );
    if (domainStatus === 'pending') {
      throw new DomainError(
        'HOSTED_DOMAIN_NOT_VERIFIED',
        409,
        'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này',
      );
    }

    const primaryAddr = mailbox.emailAddress.toLowerCase();
    const currentSet = new Set(mailbox.aliases.map((a) => a.toLowerCase()));
    const nextSet = new Set<string>();
    for (const raw of input.aliases) {
      const parsed = normalizeMailboxAddress(raw);
      const allowedExistingTransferAlias = parsed !== null && currentSet.has(parsed.address);
      if (!parsed || (parsed.domain !== mailbox.domain && !allowedExistingTransferAlias)) {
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
    const toAdd = nextAliases.filter((a) => !currentSet.has(a));
    const toRemove = [...currentSet].filter((a) => !nextSet.has(a));

    let operatorManaged = provisioning.provider === 'external_imap';
    let operatorActionHint: string | null = null;
    const added: string[] = [];
    const removed: string[] = [];
    try {
      await ensureAdapterMailbox(provisioning, mailbox);
      for (const aliasAddress of toAdd) {
        const res = await provisioning.addAlias({
          mailboxAddress: mailbox.emailAddress,
          aliasAddress,
          idempotent: true,
        });
        if (res.status === 'added') added.push(aliasAddress);
        operatorManaged = res.operatorManaged;
        operatorActionHint = res.operatorActionHint ?? operatorActionHint;
      }
      for (const aliasAddress of toRemove) {
        const res = await provisioning.removeAlias({
          mailboxAddress: mailbox.emailAddress,
          aliasAddress,
          idempotent: true,
        });
        if (res.status === 'removed') removed.push(aliasAddress);
        operatorManaged = res.operatorManaged;
        operatorActionHint = res.operatorActionHint ?? operatorActionHint;
      }
    } catch (error) {
      // Best-effort compensation so partial alias loops do not drift upstream from DB.
      for (const aliasAddress of added) {
        await provisioning
          .removeAlias({ mailboxAddress: mailbox.emailAddress, aliasAddress, idempotent: true })
          .catch(() => undefined);
      }
      for (const aliasAddress of removed) {
        await provisioning
          .addAlias({ mailboxAddress: mailbox.emailAddress, aliasAddress, idempotent: true })
          .catch(() => undefined);
      }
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
  });
}

export async function suspendHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxStatusActionInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  return withMailboxLock(`${orgId}:${input.mailboxId.toLowerCase()}`, async () => {
    const provisioning = requireProvisioning(deps);
    const { mailbox, domainStatus } = await deps.runtime.query<MailHostedMailboxGetResult>(
      'mail.hosted_mailbox.get',
      { mailboxId: input.mailboxId },
      { actor, orgId },
    );
    if (domainStatus === 'pending') {
      throw new DomainError(
        'HOSTED_DOMAIN_NOT_VERIFIED',
        409,
        'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này',
      );
    }

    let result;
    try {
      await ensureAdapterMailbox(provisioning, mailbox);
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
  });
}

export async function resumeHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxStatusActionInput & { idempotencyKey?: string | undefined },
): Promise<MailHostedMailboxView> {
  return withMailboxLock(`${orgId}:${input.mailboxId.toLowerCase()}`, async () => {
    const provisioning = requireProvisioning(deps);
    const { mailbox, domainStatus } = await deps.runtime.query<MailHostedMailboxGetResult>(
      'mail.hosted_mailbox.get',
      { mailboxId: input.mailboxId },
      { actor, orgId },
    );
    if (domainStatus === 'pending') {
      throw new DomainError(
        'HOSTED_DOMAIN_NOT_VERIFIED',
        409,
        'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này',
      );
    }
    if (mailbox.status !== 'suspended') {
      throw new DomainError('MAILBOX_NOT_SUSPENDED', 409, 'Hộp thư hiện không ở trạng thái tạm khóa');
    }

    let result;
    try {
      await ensureAdapterMailbox(provisioning, mailbox);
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
  });
}

export async function transferHostedMailboxRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxTransferRpcInput,
): Promise<MailHostedMailboxTransferResult> {
  // Serialize concurrent mutations on source & target in deterministic order so a mid-flight suspend
  // cannot interleave between preflight and external provisioning (#13566).
  const [firstId, secondId] = [input.sourceMailboxId.toLowerCase(), input.targetMailboxId.toLowerCase()].sort();
  const runTransfer = async (): Promise<MailHostedMailboxTransferResult> => {
    // Run R3 preflight through Runtime BEFORE any external provisioning call:
    // enforces live session verification (Supabase Auth in jwt mode), fresh 5-min MFA, human admin,
    // active domain ownership, target mailbox status, and targetManagerUserId membership.
    const preflight = await deps.runtime.execute<MailHostedMailboxTransferPreflightResult>(
      'mail.hosted_mailbox.transfer_preflight',
      {
        sourceMailboxId: input.sourceMailboxId,
        targetMailboxId: input.targetMailboxId,
        addSourceAsAlias: input.addSourceAsAlias,
        ...(input.targetManagerUserId ? { targetManagerUserId: input.targetManagerUserId } : {}),
        ...(input.departingUserId ? { departingUserId: input.departingUserId } : {}),
      },
      { actor, orgId },
    );

    const provisioning = requireProvisioning(deps);
    const targetAlreadyHadSourceAlias = preflight.target.aliases.some(
      (a) => a.toLowerCase() === preflight.source.emailAddress.toLowerCase(),
    );
    let transferResult;
    try {
      await ensureAdapterMailbox(provisioning, preflight.source);
      await ensureAdapterMailbox(provisioning, preflight.target);
      transferResult = await provisioning.transferMailbox({
        sourceAddress: preflight.source.emailAddress,
        targetAddress: preflight.target.emailAddress,
        mode: input.mode,
        suspendSource: input.suspendSource,
        addSourceAsAlias: input.addSourceAsAlias,
      });
    } catch (error) {
      throw mapProvisioningError(error);
    }

    try {
      return await deps.runtime.execute<MailHostedMailboxTransferResult>(
        'mail.hosted_mailbox.transfer',
        {
          sourceMailboxId: preflight.source.id,
          targetMailboxId: preflight.target.id,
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
    } catch (commitError) {
      // Best-effort upstream compensation ONLY for changes made by this call:
      // never strip a pre-existing target alias, and restore sourceAddress onto the source principal's emails on Stalwart (#13566).
      const shouldUndoAlias = input.addSourceAsAlias && !targetAlreadyHadSourceAlias && transferResult.aliasAdded;
      const shouldResumeSource = transferResult.sourceSuspended && preflight.source.status === 'active';
      if (shouldUndoAlias || shouldResumeSource) {
        if (provisioning.rollbackTransfer) {
          await provisioning
            .rollbackTransfer({
              sourceAddress: preflight.source.emailAddress,
              targetAddress: preflight.target.emailAddress,
              removeAlias: shouldUndoAlias,
              restoreSourceEmail: shouldUndoAlias,
              resumeSource: shouldResumeSource,
            })
            .catch((rollbackErr: unknown) => {
              console.error('[mail-hosted-rpc] transfer rollback failed', {
                orgId,
                sourceMailboxId: preflight.source.id,
                targetMailboxId: preflight.target.id,
                code: rollbackErr instanceof ProvisioningError ? rollbackErr.code : 'UNKNOWN',
              });
            });
        } else {
          if (shouldUndoAlias) {
            await provisioning
              .removeAlias({
                mailboxAddress: preflight.target.emailAddress,
                aliasAddress: preflight.source.emailAddress,
                idempotent: true,
              })
              .catch((rollbackErr: unknown) => {
                console.error('[mail-hosted-rpc] transfer alias rollback failed', {
                  orgId,
                  targetMailboxId: preflight.target.id,
                  code: rollbackErr instanceof ProvisioningError ? rollbackErr.code : 'UNKNOWN',
                });
              });
          }
          if (shouldResumeSource) {
            await provisioning
              .resumeMailbox({
                address: preflight.source.emailAddress,
                reason: 'Compensating failed mailbox transfer commit',
              })
              .catch((rollbackErr: unknown) => {
                console.error('[mail-hosted-rpc] transfer source resume rollback failed', {
                  orgId,
                  sourceMailboxId: preflight.source.id,
                  code: rollbackErr instanceof ProvisioningError ? rollbackErr.code : 'UNKNOWN',
                });
              });
          }
        }
      }
      throw commitError;
    }
  };

  return withMailboxLock(`${orgId}:${firstId}`, () =>
    firstId === secondId ? runTransfer() : withMailboxLock(`${orgId}:${secondId}`, runTransfer),
  );
}

export async function resetHostedMailboxPasswordRpc(
  deps: MailHostedRpcDeps,
  orgId: string,
  actor: UserActor,
  input: MailHostedMailboxResetPasswordRpcInput,
): Promise<MailHostedMailboxResetPasswordResult> {
  return withMailboxLock(`${orgId}:${input.mailboxId.toLowerCase()}`, async () => {
    const provisioning = requireProvisioning(deps);
    let mailbox: MailHostedMailboxView;
    if (input.idempotencyKey) {
      // Atomically claim or replay idempotencyKey BEFORE calling external provisioning.rotatePassword
      // so a replayed older request can never silently roll back a newer Stalwart password (#13632).
      const begin = await deps.runtime.execute<MailHostedMailboxBeginPasswordResetResult>(
        'mail.hosted_mailbox.begin_password_reset',
        { mailboxId: input.mailboxId, idempotencyKey: input.idempotencyKey },
        { actor, orgId },
      );
      if (begin.replayed) {
        return begin.result;
      }
      mailbox = begin.mailbox;
    } else {
      const loaded = await deps.runtime.query<MailHostedMailboxGetResult>(
        'mail.hosted_mailbox.get',
        { mailboxId: input.mailboxId },
        { actor, orgId },
      );
      if (loaded.domainStatus === 'pending') {
        throw new DomainError(
          'HOSTED_DOMAIN_NOT_VERIFIED',
          409,
          'Tổ chức hiện không giữ quyền xác minh cho tên miền của hộp thư này',
        );
      }
      mailbox = loaded.mailbox;
    }

    let result;
    try {
      await ensureAdapterMailbox(provisioning, mailbox);
      result = await provisioning.rotatePassword({
        address: mailbox.emailAddress,
        newPassword: input.newPassword,
        reason: input.reason ?? 'Admin password reset',
      });
    } catch (error) {
      throw mapProvisioningError(error, [input.newPassword]);
    }

    // Never pass newPassword into Runtime, DB, audit, outbox, or response payloads.
    return deps.runtime.execute<MailHostedMailboxResetPasswordResult>(
      'mail.hosted_mailbox.record_password_reset',
      {
        mailboxId: mailbox.id,
        operatorManaged: result.operatorManaged,
        operatorActionHint: result.operatorActionHint ?? null,
        ...(input.idempotencyKey ? { claimedIdempotencyKey: input.idempotencyKey } : {}),
      },
      { actor, orgId },
    );
  });
}
