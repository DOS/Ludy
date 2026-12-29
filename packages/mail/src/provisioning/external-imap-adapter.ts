// SPDX-License-Identifier: AGPL-3.0-only
// External IMAP/SMTP metadata-tracking MailboxProvisioningAdapter for Ludy Mail Phase 2 (ADR-0071, #13489).
// Used for externally administered Dovecot/Postfix/Mailcow servers without a remote admin API;
// tracks deterministic mailbox metadata and returns explicit `operatorManaged: true` action hints.
import {
  DEFAULT_MAILBOX_QUOTA_BYTES,
  ProvisioningError,
  hasControlChars,
  normalizeHostedDomain,
  parseProvisioningInput,
  transferArchiveFolderName,
  zAliasInput,
  zCreateMailboxInput,
  zDeleteMailboxInput,
  zMailboxRefInput,
  zProvisionDomainInput,
  zRollbackTransferInput,
  zRotateMailboxPasswordInput,
  zTransferMailboxInput,
  type AliasInput,
  type AliasResult,
  type CreateMailboxInput,
  type CreateMailboxResult,
  type DeleteMailboxInput,
  type DeleteMailboxResult,
  type MailboxProvisioningAdapter,
  type MailboxRefInput,
  type MailboxStatusResult,
  type ProvisionDomainInput,
  type ProvisionDomainResult,
  type RemoveAliasResult,
  type RollbackTransferInput,
  type RotateMailboxPasswordInput,
  type RotateMailboxPasswordResult,
  type TransferMailboxInput,
  type TransferMailboxResult,
} from './types.ts';

export interface ExternalImapProvisioningConfig {
  serverLabel?: string | undefined;
  imapHost?: string | undefined;
  smtpHost?: string | undefined;
}

interface ExternalMailboxMeta {
  address: string;
  localPart: string;
  domain: string;
  externalId: string;
  quotaBytes: number;
  status: 'active' | 'suspended';
  aliases: Set<string>;
}

export class ExternalImapMailboxProvisioningAdapter implements MailboxProvisioningAdapter {
  readonly provider = 'external_imap' as const;
  readonly serverLabel: string;
  readonly imapHost: string | null;
  readonly smtpHost: string | null;
  private readonly domains = new Set<string>();
  private readonly mailboxes = new Map<string, ExternalMailboxMeta>();
  private readonly aliasOwner = new Map<string, string>();

  constructor(config: ExternalImapProvisioningConfig = {}) {
    if (config.serverLabel !== undefined) {
      if (config.serverLabel.trim().length === 0 || config.serverLabel.length > 80 || hasControlChars(config.serverLabel)) {
        throw new ProvisioningError('BAD_REQUEST', this.provider, 'Server label must be 1..80 printable characters');
      }
      this.serverLabel = config.serverLabel.trim();
    } else {
      this.serverLabel = 'external-mail-server';
    }
    if (config.imapHost !== undefined) {
      const host = normalizeHostedDomain(config.imapHost);
      if (!host) {
        throw new ProvisioningError('BAD_REQUEST', this.provider, 'IMAP host must be a valid public FQDN');
      }
      this.imapHost = host;
    } else {
      this.imapHost = null;
    }
    if (config.smtpHost !== undefined) {
      const host = normalizeHostedDomain(config.smtpHost);
      if (!host) {
        throw new ProvisioningError('BAD_REQUEST', this.provider, 'SMTP host must be a valid public FQDN');
      }
      this.smtpHost = host;
    } else {
      this.smtpHost = null;
    }
  }

  async provisionDomain(input: ProvisionDomainInput): Promise<ProvisionDomainResult> {
    const parsed = parseProvisioningInput(zProvisionDomainInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    if (this.domains.has(parsed.domain)) {
      if (!idempotent) {
        throw new ProvisioningError('DOMAIN_ALREADY_EXISTS', this.provider, `Domain ${parsed.domain} already registered`);
      }
      return {
        provider: this.provider,
        domain: parsed.domain,
        status: 'already_exists',
        operatorManaged: true,
        operatorActionHint: 'external_imap.confirm_domain_active',
      };
    }
    this.domains.add(parsed.domain);
    return {
      provider: this.provider,
      domain: parsed.domain,
      status: 'provisioned',
      operatorManaged: true,
      operatorActionHint: 'external_imap.provision_domain',
    };
  }

  async createMailbox(input: CreateMailboxInput): Promise<CreateMailboxResult> {
    const parsed = parseProvisioningInput(zCreateMailboxInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const address = `${parsed.localPart}@${parsed.domain}`;
    const existing = this.mailboxes.get(address);
    if (existing) {
      if (!idempotent) {
        throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Mailbox ${address} already registered`);
      }
      return {
        provider: this.provider,
        address: existing.address,
        localPart: existing.localPart,
        domain: existing.domain,
        externalId: existing.externalId,
        status: 'already_exists',
        quotaBytes: existing.quotaBytes,
        operatorManaged: true,
        operatorActionHint: 'external_imap.confirm_mailbox_exists',
      };
    }
    if (this.aliasOwner.has(address)) {
      throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Address ${address} is already an alias`);
    }
    this.domains.add(parsed.domain);
    const meta: ExternalMailboxMeta = {
      address,
      localPart: parsed.localPart,
      domain: parsed.domain,
      externalId: `external:${address}`,
      quotaBytes: parsed.quotaBytes ?? DEFAULT_MAILBOX_QUOTA_BYTES,
      status: 'active',
      aliases: new Set<string>(),
    };
    this.mailboxes.set(address, meta);
    return {
      provider: this.provider,
      address: meta.address,
      localPart: meta.localPart,
      domain: meta.domain,
      externalId: meta.externalId,
      status: 'active',
      quotaBytes: meta.quotaBytes,
      operatorManaged: true,
      operatorActionHint: 'external_imap.create_mailbox',
    };
  }

  async addAlias(input: AliasInput): Promise<AliasResult> {
    const parsed = parseProvisioningInput(zAliasInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const mailbox = this.mailboxes.get(parsed.mailboxAddress);
    if (!mailbox) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.mailboxAddress} not found`);
    }
    if (mailbox.aliases.has(parsed.aliasAddress)) {
      if (!idempotent) {
        throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Alias ${parsed.aliasAddress} already exists`);
      }
      return {
        provider: this.provider,
        mailboxAddress: parsed.mailboxAddress,
        aliasAddress: parsed.aliasAddress,
        status: 'already_exists',
        operatorManaged: true,
        operatorActionHint: 'external_imap.confirm_alias_active',
      };
    }
    if (this.aliasOwner.has(parsed.aliasAddress) || this.mailboxes.has(parsed.aliasAddress)) {
      throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Alias ${parsed.aliasAddress} is already in use`);
    }
    mailbox.aliases.add(parsed.aliasAddress);
    this.aliasOwner.set(parsed.aliasAddress, parsed.mailboxAddress);
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'added',
      operatorManaged: true,
      operatorActionHint: 'external_imap.add_alias',
    };
  }

  async removeAlias(input: AliasInput): Promise<RemoveAliasResult> {
    const parsed = parseProvisioningInput(zAliasInput, input, this.provider);
    const mailbox = this.mailboxes.get(parsed.mailboxAddress);
    if (!mailbox) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.mailboxAddress} not found`);
    }
    if (!mailbox.aliases.has(parsed.aliasAddress)) {
      return {
        provider: this.provider,
        mailboxAddress: parsed.mailboxAddress,
        aliasAddress: parsed.aliasAddress,
        status: 'not_present',
        operatorManaged: true,
        operatorActionHint: 'external_imap.confirm_alias_removed',
      };
    }
    mailbox.aliases.delete(parsed.aliasAddress);
    this.aliasOwner.delete(parsed.aliasAddress);
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'removed',
      operatorManaged: true,
      operatorActionHint: 'external_imap.remove_alias',
    };
  }

  async suspendMailbox(input: MailboxRefInput): Promise<MailboxStatusResult> {
    const parsed = parseProvisioningInput(zMailboxRefInput, input, this.provider);
    const mailbox = this.mailboxes.get(parsed.address);
    if (!mailbox) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`);
    }
    mailbox.status = 'suspended';
    return {
      provider: this.provider,
      address: mailbox.address,
      status: 'suspended',
      operatorManaged: true,
      operatorActionHint: 'external_imap.suspend_mailbox',
    };
  }

  async resumeMailbox(input: MailboxRefInput): Promise<MailboxStatusResult> {
    const parsed = parseProvisioningInput(zMailboxRefInput, input, this.provider);
    const mailbox = this.mailboxes.get(parsed.address);
    if (!mailbox) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`);
    }
    mailbox.status = 'active';
    return {
      provider: this.provider,
      address: mailbox.address,
      status: 'active',
      operatorManaged: true,
      operatorActionHint: 'external_imap.resume_mailbox',
    };
  }

  async rotatePassword(input: RotateMailboxPasswordInput): Promise<RotateMailboxPasswordResult> {
    const parsed = parseProvisioningInput(zRotateMailboxPasswordInput, input, this.provider);
    const mailbox = this.mailboxes.get(parsed.address);
    if (!mailbox) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`, {
        secrets: [parsed.newPassword],
      });
    }
    return {
      provider: this.provider,
      address: mailbox.address,
      status: 'rotated',
      operatorManaged: true,
      operatorActionHint: 'external_imap.rotate_password',
    };
  }

  async deleteMailbox(input: DeleteMailboxInput): Promise<DeleteMailboxResult> {
    const parsed = parseProvisioningInput(zDeleteMailboxInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const mailbox = this.mailboxes.get(parsed.address);
    if (!mailbox) {
      if (!idempotent) {
        throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`);
      }
      return {
        provider: this.provider,
        address: parsed.address,
        status: 'not_found',
        operatorManaged: true,
        operatorActionHint: 'external_imap.confirm_mailbox_deleted',
      };
    }
    for (const alias of mailbox.aliases) {
      this.aliasOwner.delete(alias);
    }
    this.mailboxes.delete(parsed.address);
    return {
      provider: this.provider,
      address: parsed.address,
      status: 'deleted',
      operatorManaged: true,
      operatorActionHint: 'external_imap.delete_mailbox',
    };
  }

  async transferMailbox(input: TransferMailboxInput): Promise<TransferMailboxResult> {
    const parsed = parseProvisioningInput(zTransferMailboxInput, input, this.provider);
    const source = this.mailboxes.get(parsed.sourceAddress);
    if (!source) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Source mailbox ${parsed.sourceAddress} not found`);
    }
    const target = this.mailboxes.get(parsed.targetAddress);
    if (!target) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Target mailbox ${parsed.targetAddress} not found`);
    }
    const mode = parsed.mode ?? 'alias_and_suspend';
    const suspendSource = parsed.suspendSource ?? mode !== 'archive_copy';
    const addSourceAsAlias = parsed.addSourceAsAlias ?? mode !== 'archive_copy';
    const archiveFolderName = transferArchiveFolderName(source.address);

    if (suspendSource) {
      source.status = 'suspended';
    }
    let aliasAdded = false;
    if (addSourceAsAlias) {
      const existingOwner = this.aliasOwner.get(source.address);
      if (existingOwner !== undefined && existingOwner !== target.address) {
        throw new ProvisioningError(
          'MAILBOX_ALREADY_EXISTS',
          this.provider,
          `Source address ${source.address} is already aliased to another mailbox`,
        );
      }
      target.aliases.add(source.address);
      this.aliasOwner.set(source.address, target.address);
      aliasAdded = true;
    }

    return {
      provider: this.provider,
      sourceAddress: source.address,
      targetAddress: target.address,
      mode,
      sourceSuspended: source.status === 'suspended',
      aliasAdded,
      archiveFolderName,
      operatorManaged: true,
      operatorActionHint: 'external_imap.transfer_mailbox',
    };
  }

  async rollbackTransfer(input: RollbackTransferInput): Promise<void> {
    const parsed = parseProvisioningInput(zRollbackTransferInput, input, this.provider);
    if (parsed.removeAlias) {
      await this.removeAlias({
        mailboxAddress: parsed.targetAddress,
        aliasAddress: parsed.sourceAddress,
        idempotent: true,
      });
    }
    if (parsed.resumeSource) {
      await this.resumeMailbox({
        address: parsed.sourceAddress,
        reason: 'Compensating failed mailbox transfer commit',
      });
    }
  }
}

export function createExternalImapProvisioningAdapter(
  config: ExternalImapProvisioningConfig = {},
): ExternalImapMailboxProvisioningAdapter {
  return new ExternalImapMailboxProvisioningAdapter(config);
}
