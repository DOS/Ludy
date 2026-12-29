// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic in-memory / local dev Sandbox MailboxProvisioningAdapter for Ludy Mail Phase 2
// (ADR-0071, #13489): default in `docker compose up`, zero external dependencies, ideal for CI & Playwright E2E.
import {
  DEFAULT_MAILBOX_QUOTA_BYTES,
  ProvisioningError,
  normalizeHostedDomain,
  normalizeMailboxAddress,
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

export interface SandboxDomainRecord {
  readonly domain: string;
  readonly description: string | null;
  readonly defaultQuotaBytes: number;
}

export interface SandboxMailboxRecord {
  readonly address: string;
  readonly localPart: string;
  readonly domain: string;
  readonly externalId: string;
  readonly displayName: string | null;
  readonly quotaBytes: number;
  readonly status: 'active' | 'suspended';
  readonly passwordRotationCount: number;
  readonly aliases: readonly string[];
  readonly receivedTransfers: readonly {
    readonly sourceAddress: string;
    readonly archiveFolderName: string;
  }[];
}

interface InternalMailboxState {
  address: string;
  localPart: string;
  domain: string;
  externalId: string;
  displayName: string | null;
  quotaBytes: number;
  status: 'active' | 'suspended';
  passwordRotationCount: number;
  aliases: Set<string>;
  receivedTransfers: Array<{ sourceAddress: string; archiveFolderName: string }>;
}

export class SandboxMailboxProvisioningAdapter implements MailboxProvisioningAdapter {
  readonly provider = 'sandbox' as const;
  private readonly domains = new Map<string, SandboxDomainRecord>();
  private readonly mailboxes = new Map<string, InternalMailboxState>();
  private readonly aliasOwner = new Map<string, string>();
  private sequence = 0;

  async provisionDomain(input: ProvisionDomainInput): Promise<ProvisionDomainResult> {
    const parsed = parseProvisioningInput(zProvisionDomainInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const existing = this.domains.get(parsed.domain);
    if (existing) {
      if (!idempotent) {
        throw new ProvisioningError('DOMAIN_ALREADY_EXISTS', this.provider, `Domain ${parsed.domain} already exists`);
      }
      return {
        provider: this.provider,
        domain: parsed.domain,
        status: 'already_exists',
        operatorManaged: false,
      };
    }
    this.domains.set(parsed.domain, {
      domain: parsed.domain,
      description: parsed.description ?? null,
      defaultQuotaBytes: parsed.defaultQuotaBytes ?? DEFAULT_MAILBOX_QUOTA_BYTES,
    });
    return {
      provider: this.provider,
      domain: parsed.domain,
      status: 'provisioned',
      operatorManaged: false,
    };
  }

  async createMailbox(input: CreateMailboxInput): Promise<CreateMailboxResult> {
    const parsed = parseProvisioningInput(zCreateMailboxInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const address = `${parsed.localPart}@${parsed.domain}`;
    const existing = this.mailboxes.get(address);
    if (existing) {
      if (!idempotent) {
        throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Mailbox ${address} already exists`);
      }
      return {
        provider: this.provider,
        address: existing.address,
        localPart: existing.localPart,
        domain: existing.domain,
        externalId: existing.externalId,
        status: 'already_exists',
        quotaBytes: existing.quotaBytes,
        operatorManaged: false,
      };
    }
    if (this.aliasOwner.has(address)) {
      throw new ProvisioningError(
        'MAILBOX_ALREADY_EXISTS',
        this.provider,
        `Address ${address} is already assigned as an alias`,
      );
    }

    let domainRecord = this.domains.get(parsed.domain);
    if (!domainRecord) {
      domainRecord = {
        domain: parsed.domain,
        description: null,
        defaultQuotaBytes: DEFAULT_MAILBOX_QUOTA_BYTES,
      };
      this.domains.set(parsed.domain, domainRecord);
    }

    this.sequence += 1;
    const externalId = `sandbox-mbx-${this.sequence}`;
    const quotaBytes = parsed.quotaBytes ?? domainRecord.defaultQuotaBytes;
    const state: InternalMailboxState = {
      address,
      localPart: parsed.localPart,
      domain: parsed.domain,
      externalId,
      displayName: parsed.displayName ?? null,
      quotaBytes,
      status: 'active',
      passwordRotationCount: 0,
      aliases: new Set<string>(),
      receivedTransfers: [],
    };
    this.mailboxes.set(address, state);

    return {
      provider: this.provider,
      address: state.address,
      localPart: state.localPart,
      domain: state.domain,
      externalId: state.externalId,
      status: 'active',
      quotaBytes: state.quotaBytes,
      operatorManaged: false,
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
        throw new ProvisioningError(
          'MAILBOX_ALREADY_EXISTS',
          this.provider,
          `Alias ${parsed.aliasAddress} already exists`,
        );
      }
      return {
        provider: this.provider,
        mailboxAddress: parsed.mailboxAddress,
        aliasAddress: parsed.aliasAddress,
        status: 'already_exists',
        operatorManaged: false,
      };
    }
    const existingAliasOwner = this.aliasOwner.get(parsed.aliasAddress);
    if (existingAliasOwner !== undefined || this.mailboxes.has(parsed.aliasAddress)) {
      throw new ProvisioningError(
        'MAILBOX_ALREADY_EXISTS',
        this.provider,
        `Alias ${parsed.aliasAddress} is already in use`,
      );
    }
    mailbox.aliases.add(parsed.aliasAddress);
    this.aliasOwner.set(parsed.aliasAddress, parsed.mailboxAddress);
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'added',
      operatorManaged: false,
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
        operatorManaged: false,
      };
    }
    mailbox.aliases.delete(parsed.aliasAddress);
    this.aliasOwner.delete(parsed.aliasAddress);
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'removed',
      operatorManaged: false,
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
      operatorManaged: false,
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
      operatorManaged: false,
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
    mailbox.passwordRotationCount += 1;
    return {
      provider: this.provider,
      address: mailbox.address,
      status: 'rotated',
      operatorManaged: false,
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
        operatorManaged: false,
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
      operatorManaged: false,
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
      const currentOwner = this.aliasOwner.get(source.address);
      if (currentOwner !== undefined && currentOwner !== target.address) {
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

    const alreadyRecorded = target.receivedTransfers.some(
      (entry) => entry.sourceAddress === source.address && entry.archiveFolderName === archiveFolderName,
    );
    if (!alreadyRecorded) {
      target.receivedTransfers.push({ sourceAddress: source.address, archiveFolderName });
    }

    return {
      provider: this.provider,
      sourceAddress: source.address,
      targetAddress: target.address,
      mode,
      sourceSuspended: source.status === 'suspended',
      aliasAdded,
      archiveFolderName,
      operatorManaged: false,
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

  getDomain(domain: string): SandboxDomainRecord | null {
    const normalized = normalizeHostedDomain(domain);
    return normalized ? (this.domains.get(normalized) ?? null) : null;
  }

  getMailbox(address: string): SandboxMailboxRecord | null {
    const normalized = normalizeMailboxAddress(address);
    const state = normalized ? this.mailboxes.get(normalized.address) : undefined;
    if (!state) return null;
    return {
      address: state.address,
      localPart: state.localPart,
      domain: state.domain,
      externalId: state.externalId,
      displayName: state.displayName,
      quotaBytes: state.quotaBytes,
      status: state.status,
      passwordRotationCount: state.passwordRotationCount,
      aliases: [...state.aliases].sort(),
      receivedTransfers: state.receivedTransfers.map((entry) => ({ ...entry })),
    };
  }

  listDomains(): SandboxDomainRecord[] {
    return [...this.domains.values()].sort((a, b) => a.domain.localeCompare(b.domain));
  }

  listMailboxes(): SandboxMailboxRecord[] {
    return [...this.mailboxes.keys()]
      .sort()
      .map((address) => this.getMailbox(address))
      .filter((record): record is SandboxMailboxRecord => record !== null);
  }

  reset(): void {
    this.domains.clear();
    this.mailboxes.clear();
    this.aliasOwner.clear();
    this.sequence = 0;
  }
}

export function createSandboxProvisioningAdapter(): SandboxMailboxProvisioningAdapter {
  return new SandboxMailboxProvisioningAdapter();
}
