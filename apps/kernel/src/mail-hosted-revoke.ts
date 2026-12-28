// SPDX-License-Identifier: AGPL-3.0-only
// Durable worker-side Stalwart / MailboxProvisioningAdapter revocation for Ludy Mail Phase 2
// (#13566, Refs #13355, ADR-0071):
// 1. `domain_claim_release`: deletes every hosted mailbox principal and detaches cross-domain aliases
//    for a failing hosted domain past its 7-day hold BEFORE completing `mail.hosted_domain.complete_claim_release`.
// 2. `member_offboard`: rotates credentials on every hosted mailbox a departed member accessed, and
//    suspends principals left with zero remaining members (never logging or storing rotated secrets).
// 3. `org_offboard_suspend`: rotates credentials and suspends every hosted mailbox principal when an
//    org enters offboarding so departing users cannot keep using issued passwords during the export window.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { MailHostedDomainCompleteClaimReleaseResult } from '@ludy/kernel-contract';
import { DomainError, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { ProvisioningError, type MailboxProvisioningAdapter } from '@ludy/mail';
import { HOSTED_FAILING_HOLD_LIMIT_SECONDS } from '@ludy/mod-mail';

const SYSTEM_HOSTED_REVOKE: SystemActor = { type: 'system', component: 'mail.hosted_revoke' };

export type MailHostedRevokeJob =
  | {
      kind: 'domain_claim_release';
      orgId: string;
      hostedDomainId: string;
    }
  | {
      kind: 'member_offboard';
      orgId: string;
      userId: string;
      mailboxIds: string[];
      suspendMailboxIds: string[];
    }
  | {
      kind: 'org_offboard_suspend';
      orgId: string;
    };

export interface MailHostedRevokeDeps {
  runtime: Runtime;
  workerDb: Db;
  provisioning?: MailboxProvisioningAdapter | null | undefined;
  now?: () => number;
}

export interface MailHostedRevokeOutcome {
  kind: MailHostedRevokeJob['kind'];
  deletedCount: number;
  detachedAliasCount: number;
  rotatedCount: number;
  suspendedCount: number;
  claimReleased: boolean;
}

interface HostedRevokeTargetRow {
  mailbox_id: string;
  hosted_domain_id: string;
  domain: string;
  domain_status: string;
  failing_since: Date | string | null;
  provisioning_provider: string;
  email_address: string;
  status: string;
  hosted_aliases: string[];
}

interface HostedExternalAliasRow {
  mailbox_id: string;
  email_address: string;
  alias_address: string;
  provisioning_provider: string;
  domain_status: string;
  failing_since: Date | string | null;
}

function assertAdapterAvailable(
  provisioning: MailboxProvisioningAdapter | null | undefined,
  providers: readonly string[],
): MailboxProvisioningAdapter | null {
  const needsStalwart = providers.includes('stalwart');
  if (needsStalwart && (!provisioning || provisioning.provider !== 'stalwart')) {
    throw new DomainError(
      'MAIL_PROVISIONING_UNAVAILABLE',
      503,
      'Dịch vụ cấp phát hộp thư công ty (Stalwart) chưa sẵn sàng để thu hồi tài khoản',
    );
  }
  return provisioning ?? null;
}

function generateEphemeralPassword(): string {
  // 32 random bytes -> 43 URL-safe base64 chars; stays strictly in memory and is never logged or persisted.
  return randomBytes(32).toString('base64url');
}

function isNotFoundProvisioningError(error: unknown): boolean {
  return error instanceof ProvisioningError && error.code === 'MAILBOX_NOT_FOUND';
}

export async function runMailHostedRevokeJob(
  deps: MailHostedRevokeDeps,
  job: MailHostedRevokeJob,
): Promise<MailHostedRevokeOutcome> {
  const nowMs = (deps.now ?? Date.now)();

  if (job.kind === 'domain_claim_release') {
    const [{ rows: targets }, { rows: externalAliases }] = await Promise.all([
      sql<HostedRevokeTargetRow>`
        SELECT mailbox_id, hosted_domain_id, domain, domain_status, failing_since,
               provisioning_provider, email_address, status, hosted_aliases
        FROM ludy_mail.hosted_mailboxes_for_revoke(${job.orgId}::uuid, ${job.hostedDomainId}::uuid, NULL)
      `.execute(deps.workerDb),
      sql<HostedExternalAliasRow>`
        SELECT mailbox_id, email_address, alias_address, provisioning_provider, domain_status, failing_since
        FROM ludy_mail.hosted_domain_external_aliases(${job.orgId}::uuid, ${job.hostedDomainId}::uuid)
      `.execute(deps.workerDb),
    ]);

    const domainStatus = targets[0]?.domain_status ?? externalAliases[0]?.domain_status ?? null;
    const failingSinceRaw = targets[0]?.failing_since ?? externalAliases[0]?.failing_since ?? null;
    if (domainStatus !== null) {
      const failingElapsedMs = failingSinceRaw ? Math.max(0, nowMs - new Date(failingSinceRaw).getTime()) : 0;
      if (domainStatus !== 'failing' || failingElapsedMs < HOSTED_FAILING_HOLD_LIMIT_SECONDS * 1000) {
        return {
          kind: job.kind,
          deletedCount: 0,
          detachedAliasCount: 0,
          rotatedCount: 0,
          suspendedCount: 0,
          claimReleased: false,
        };
      }
    }

    const providers = [
      ...targets.map((t) => t.provisioning_provider),
      ...externalAliases.map((a) => a.provisioning_provider),
    ];
    const adapter = assertAdapterAvailable(deps.provisioning, providers);

    let detachedAliasCount = 0;
    let deletedCount = 0;
    if (adapter) {
      for (const alias of externalAliases) {
        try {
          await adapter.removeAlias({
            mailboxAddress: alias.email_address,
            aliasAddress: alias.alias_address,
            idempotent: true,
          });
        } catch (error) {
          if (!isNotFoundProvisioningError(error)) throw error;
        }
        detachedAliasCount += 1;
      }

      for (const target of targets) {
        await adapter.deleteMailbox({
          address: target.email_address,
          idempotent: true,
        });
        deletedCount += 1;
      }
    }

    const revokedMailboxIds = targets.map((t) => t.mailbox_id);
    const completed = await deps.runtime.execute<MailHostedDomainCompleteClaimReleaseResult>(
      'mail.hosted_domain.complete_claim_release',
      {
        id: job.hostedDomainId,
        revokedMailboxIds,
      },
      { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
    );

    return {
      kind: job.kind,
      deletedCount,
      detachedAliasCount,
      rotatedCount: 0,
      suspendedCount: 0,
      claimReleased: completed.status === 'pending',
    };
  }

  if (job.kind === 'member_offboard') {
    if (job.mailboxIds.length === 0) {
      return {
        kind: job.kind,
        deletedCount: 0,
        detachedAliasCount: 0,
        rotatedCount: 0,
        suspendedCount: 0,
        claimReleased: false,
      };
    }

    const { rows: targets } = await sql<HostedRevokeTargetRow>`
      SELECT mailbox_id, hosted_domain_id, domain, domain_status, failing_since,
             provisioning_provider, email_address, status, hosted_aliases
      FROM ludy_mail.hosted_mailboxes_for_revoke(${job.orgId}::uuid, NULL, ${job.mailboxIds}::uuid[])
    `.execute(deps.workerDb);

    if (targets.length === 0) {
      return {
        kind: job.kind,
        deletedCount: 0,
        detachedAliasCount: 0,
        rotatedCount: 0,
        suspendedCount: 0,
        claimReleased: false,
      };
    }

    const adapter = assertAdapterAvailable(
      deps.provisioning,
      targets.map((t) => t.provisioning_provider),
    );
    const suspendSet = new Set(job.suspendMailboxIds);

    let rotatedCount = 0;
    let suspendedCount = 0;
    if (adapter) {
      for (const target of targets) {
        let ephemeral: string | null = generateEphemeralPassword();
        try {
          await adapter.rotatePassword({
            address: target.email_address,
            newPassword: ephemeral,
            reason: 'Member offboarded',
          });
          rotatedCount += 1;
        } catch (error) {
          if (!isNotFoundProvisioningError(error)) throw error;
        } finally {
          ephemeral = null;
        }

        if (suspendSet.has(target.mailbox_id)) {
          try {
            await adapter.suspendMailbox({
              address: target.email_address,
              reason: 'Member offboarded',
            });
            suspendedCount += 1;
          } catch (error) {
            if (!isNotFoundProvisioningError(error)) throw error;
          }
        }
      }
    }

    return {
      kind: job.kind,
      deletedCount: 0,
      detachedAliasCount: 0,
      rotatedCount,
      suspendedCount,
      claimReleased: false,
    };
  }

  // job.kind === 'org_offboard_suspend'
  const { rows: targets } = await sql<HostedRevokeTargetRow>`
    SELECT mailbox_id, hosted_domain_id, domain, domain_status, failing_since,
           provisioning_provider, email_address, status, hosted_aliases
    FROM ludy_mail.hosted_mailboxes_for_revoke(${job.orgId}::uuid, NULL, NULL)
  `.execute(deps.workerDb);

  if (targets.length === 0) {
    return {
      kind: job.kind,
      deletedCount: 0,
      detachedAliasCount: 0,
      rotatedCount: 0,
      suspendedCount: 0,
      claimReleased: false,
    };
  }

  const adapter = assertAdapterAvailable(
    deps.provisioning,
    targets.map((t) => t.provisioning_provider),
  );

  let rotatedCount = 0;
  let suspendedCount = 0;
  if (adapter) {
    for (const target of targets) {
      let ephemeral: string | null = generateEphemeralPassword();
      try {
        await adapter.rotatePassword({
          address: target.email_address,
          newPassword: ephemeral,
          reason: 'Organization offboarding',
        });
        rotatedCount += 1;
      } catch (error) {
        if (!isNotFoundProvisioningError(error)) throw error;
      } finally {
        ephemeral = null;
      }

      try {
        await adapter.suspendMailbox({
          address: target.email_address,
          reason: 'Organization offboarding',
        });
        suspendedCount += 1;
      } catch (error) {
        if (!isNotFoundProvisioningError(error)) throw error;
      }
    }
  }

  return {
    kind: job.kind,
    deletedCount: 0,
    detachedAliasCount: 0,
    rotatedCount,
    suspendedCount,
    claimReleased: false,
  };
}
