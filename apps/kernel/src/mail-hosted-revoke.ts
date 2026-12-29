// SPDX-License-Identifier: AGPL-3.0-only
// Durable worker-side Stalwart / MailboxProvisioningAdapter revocation for Ludy Mail Phase 2
// (#13566, Refs #13355, ADR-0071):
// 1. `domain_claim_release`: locks deletion state (`mail.hosted_domain.begin_claim_release`), deletes every
//    hosted mailbox principal and detaches cross-domain aliases for a failing hosted domain past its 7-day
//    hold BEFORE completing `mail.hosted_domain.complete_claim_release`.
// 2. `member_offboard`: re-checks `hosted_revoke_requested_at` immediately before each rotation so a delayed
//    retry never overwrites an admin's password reset, rotates credentials on remotely managed mailboxes,
//    acknowledges each mailbox individually via `mail.hosted_mailbox.ack_revoke`, and emits a distinct
//    manual-rotation notice (keeping the marker) for operator-managed `external_imap` mailboxes.
// 3. `org_offboard_suspend`: rotates credentials and suspends every remotely managed hosted mailbox principal
//    when an org enters offboarding so departing users cannot keep using issued passwords during export.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type {
  MailHostedDomainBeginClaimReleaseResult,
  MailHostedDomainCompleteClaimReleaseResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { ProvisioningError, type MailboxProvisioningAdapter } from '@ludy/mail';
import { HOSTED_FAILING_HOLD_LIMIT_SECONDS } from '@ludy/mod-mail';

const SYSTEM_HOSTED_REVOKE: SystemActor = { type: 'system', component: 'mail.hosted_revoke' };
const REVOKE_PAGE_SIZE = 500;
const REVOKE_MAX_PAGES = 20;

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
  tenant_status: string;
  failing_since: Date | string | null;
  ownership_lost_since: Date | string | null;
  claim_release_started_at: Date | string | null;
  claim_release_deleting_at: Date | string | null;
  provisioning_provider: string;
  email_address: string;
  status: string;
  hosted_aliases: string[];
  hosted_revoke_requested_at: Date | string | null;
}

interface HostedExternalAliasRow {
  mailbox_id: string;
  email_address: string;
  alias_address: string;
  provisioning_provider: string;
  domain_status: string;
  failing_since: Date | string | null;
  ownership_lost_since: Date | string | null;
  claim_release_started_at: Date | string | null;
  claim_release_deleting_at: Date | string | null;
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

// Re-hydrates an in-memory sandbox mailbox when API and worker run as separate processes (e.g. docker-compose.split.yml, #13566).
async function ensureSandboxMailboxForWorker(
  adapter: MailboxProvisioningAdapter,
  target: Pick<HostedRevokeTargetRow, 'domain' | 'email_address'>,
): Promise<void> {
  if (adapter.provider !== 'sandbox') return;
  const at = target.email_address.indexOf('@');
  const localPart = at > 0 ? target.email_address.slice(0, at) : target.email_address;
  await adapter.provisionDomain({ domain: target.domain, idempotent: true });
  await adapter.createMailbox({
    domain: target.domain,
    localPart,
    idempotent: true,
  });
}

async function listAllRevokeTargets(
  workerDb: Db,
  orgId: string,
  hostedDomainId: string | null,
  mailboxIds: readonly string[] | null,
): Promise<HostedRevokeTargetRow[]> {
  const all: HostedRevokeTargetRow[] = [];
  let afterId: string | null = null;
  for (let page = 0; page < REVOKE_MAX_PAGES; page += 1) {
    const result: { rows: HostedRevokeTargetRow[] } = await sql<HostedRevokeTargetRow>`
      SELECT mailbox_id, hosted_domain_id, domain, domain_status, tenant_status, failing_since, ownership_lost_since,
             claim_release_started_at, claim_release_deleting_at,
             provisioning_provider, email_address, status, hosted_aliases, hosted_revoke_requested_at
      FROM ludy_mail.hosted_mailboxes_for_revoke(${orgId}::uuid, ${hostedDomainId}::uuid, ${mailboxIds}::uuid[], ${afterId}::uuid)
    `.execute(workerDb);
    const rows: HostedRevokeTargetRow[] = result.rows;
    all.push(...rows);
    if (rows.length < REVOKE_PAGE_SIZE) break;
    const last: HostedRevokeTargetRow = rows[rows.length - 1]!;
    afterId = last.mailbox_id;
  }
  return all;
}

async function listAllExternalAliases(
  workerDb: Db,
  orgId: string,
  hostedDomainId: string,
): Promise<HostedExternalAliasRow[]> {
  const all: HostedExternalAliasRow[] = [];
  let afterMailboxId: string | null = null;
  let afterAlias: string | null = null;
  for (let page = 0; page < REVOKE_MAX_PAGES; page += 1) {
    const result: { rows: HostedExternalAliasRow[] } = await sql<HostedExternalAliasRow>`
      SELECT mailbox_id, email_address, alias_address, provisioning_provider,
             domain_status, failing_since, ownership_lost_since, claim_release_started_at, claim_release_deleting_at
      FROM ludy_mail.hosted_domain_external_aliases(
        ${orgId}::uuid,
        ${hostedDomainId}::uuid,
        ${afterMailboxId}::uuid,
        ${afterAlias}::text,
        NULL::uuid
      )
    `.execute(workerDb);
    const rows: HostedExternalAliasRow[] = result.rows;
    all.push(...rows);
    if (rows.length < REVOKE_PAGE_SIZE) break;
    const last: HostedExternalAliasRow = rows[rows.length - 1]!;
    afterMailboxId = last.mailbox_id;
    afterAlias = last.alias_address;
  }
  return all;
}

async function listExternalAliasesForMailbox(
  workerDb: Db,
  orgId: string,
  hostedDomainId: string,
  mailboxId: string,
): Promise<HostedExternalAliasRow[]> {
  const result: { rows: HostedExternalAliasRow[] } = await sql<HostedExternalAliasRow>`
    SELECT mailbox_id, email_address, alias_address, provisioning_provider,
           domain_status, failing_since, ownership_lost_since, claim_release_started_at, claim_release_deleting_at
    FROM ludy_mail.hosted_domain_external_aliases(
      ${orgId}::uuid,
      ${hostedDomainId}::uuid,
      NULL::uuid,
      NULL::text,
      ${mailboxId}::uuid
    )
  `.execute(workerDb);
  return result.rows;
}

export async function runMailHostedRevokeJob(
  deps: MailHostedRevokeDeps,
  job: MailHostedRevokeJob,
): Promise<MailHostedRevokeOutcome> {
  const nowFn = deps.now ?? Date.now;
  const nowMs = nowFn();

  if (job.kind === 'domain_claim_release') {
    const [targets, externalAliases] = await Promise.all([
      listAllRevokeTargets(deps.workerDb, job.orgId, job.hostedDomainId, null),
      listAllExternalAliases(deps.workerDb, job.orgId, job.hostedDomainId),
    ]);

    const domainStatus = targets[0]?.domain_status ?? externalAliases[0]?.domain_status ?? null;
    const ownershipLostRaw = targets[0]?.ownership_lost_since ?? externalAliases[0]?.ownership_lost_since ?? null;
    const releaseStartedRaw =
      targets[0]?.claim_release_started_at ?? externalAliases[0]?.claim_release_started_at ?? null;
    if (domainStatus !== null) {
      const ownershipElapsedMs = ownershipLostRaw ? Math.max(0, nowMs - new Date(ownershipLostRaw).getTime()) : 0;
      if (
        domainStatus !== 'failing' ||
        releaseStartedRaw === null ||
        ownershipLostRaw === null ||
        ownershipElapsedMs < HOSTED_FAILING_HOLD_LIMIT_SECONDS * 1000
      ) {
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

    // Persist claim_release_deleting_at under the domain row lock BEFORE the first external delete/removeAlias
    // call so DNS recovery cannot cancel the release mid-deletion (#13566).
    let begin: MailHostedDomainBeginClaimReleaseResult;
    try {
      begin = await deps.runtime.execute<MailHostedDomainBeginClaimReleaseResult>(
        'mail.hosted_domain.begin_claim_release',
        { id: job.hostedDomainId },
        { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
      );
    } catch (error) {
      if (error instanceof DomainError && error.code === 'HOSTED_DOMAIN_NOT_FOUND') {
        return {
          kind: job.kind,
          deletedCount: 0,
          detachedAliasCount: 0,
          rotatedCount: 0,
          suspendedCount: 0,
          claimReleased: false,
        };
      }
      throw error;
    }
    if (!begin.started) {
      return {
        kind: job.kind,
        deletedCount: 0,
        detachedAliasCount: 0,
        rotatedCount: 0,
        suspendedCount: 0,
        claimReleased: false,
      };
    }

    let detachedAliasCount = 0;
    let deletedCount = 0;
    const detachedExternalAliases: Array<{ mailboxId: string; aliasAddress: string }> = [];
    const revokedMailboxIds: string[] = [];

    for (const alias of externalAliases) {
      if (alias.provisioning_provider === 'external_imap') {
        const liveRows = await listExternalAliasesForMailbox(
          deps.workerDb,
          job.orgId,
          job.hostedDomainId,
          alias.mailbox_id,
        );
        const stillLive = liveRows.some(
          (a) =>
            a.alias_address.toLowerCase() === alias.alias_address.toLowerCase() &&
            a.domain_status === 'failing' &&
            a.claim_release_deleting_at !== null,
        );
        if (!stillLive) continue;
        detachedExternalAliases.push({ mailboxId: alias.mailbox_id, aliasAddress: alias.alias_address });
        continue;
      }
      if (!adapter || alias.provisioning_provider !== adapter.provider) continue;
      // Re-verify the releasing domain still holds claim_release_deleting_at in O(1) before touching upstream
      // so a duplicate/overlapping job never mutates a domain after release finished (#13566).
      const liveRows = await listExternalAliasesForMailbox(
        deps.workerDb,
        job.orgId,
        job.hostedDomainId,
        alias.mailbox_id,
      );
      const stillLive = liveRows.some(
        (a) =>
          a.alias_address.toLowerCase() === alias.alias_address.toLowerCase() &&
          a.domain_status === 'failing' &&
          a.claim_release_deleting_at !== null,
      );
      if (!stillLive) continue;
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
      detachedExternalAliases.push({ mailboxId: alias.mailbox_id, aliasAddress: alias.alias_address });
    }

    for (const target of targets) {
      if (target.provisioning_provider === 'external_imap') {
        const freshRows = await listAllRevokeTargets(deps.workerDb, job.orgId, job.hostedDomainId, [target.mailbox_id]);
        const fresh = freshRows[0];
        if (!fresh || fresh.domain_status !== 'failing' || fresh.claim_release_deleting_at === null) continue;
        revokedMailboxIds.push(fresh.mailbox_id);
        continue;
      }
      if (!adapter || target.provisioning_provider !== adapter.provider) continue;
      // Re-verify target is still live and domain is still in claim_release_deleting_at before deleting
      // so a stale/overlapping job can never delete a principal re-created by another org (#13566).
      const freshRows = await listAllRevokeTargets(deps.workerDb, job.orgId, job.hostedDomainId, [target.mailbox_id]);
      const fresh = freshRows[0];
      if (!fresh || fresh.domain_status !== 'failing' || fresh.claim_release_deleting_at === null) continue;
      await adapter.deleteMailbox({
        address: fresh.email_address,
        idempotent: true,
      });
      deletedCount += 1;
      revokedMailboxIds.push(fresh.mailbox_id);
    }
    let completed: MailHostedDomainCompleteClaimReleaseResult;
    try {
      completed = await deps.runtime.execute<MailHostedDomainCompleteClaimReleaseResult>(
        'mail.hosted_domain.complete_claim_release',
        {
          id: job.hostedDomainId,
          revokedMailboxIds,
          detachedExternalAliases,
        },
        { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
      );
    } catch (error) {
      if (error instanceof DomainError && error.code === 'HOSTED_DOMAIN_NOT_FOUND') {
        return {
          kind: job.kind,
          deletedCount,
          detachedAliasCount,
          rotatedCount: 0,
          suspendedCount: 0,
          claimReleased: false,
        };
      }
      throw error;
    }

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

    const targets = await listAllRevokeTargets(deps.workerDb, job.orgId, null, job.mailboxIds);
    const pendingTargets = targets.filter((t) => t.hosted_revoke_requested_at !== null);
    if (pendingTargets.length === 0) {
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
      pendingTargets.map((t) => t.provisioning_provider),
    );

    let rotatedCount = 0;
    let suspendedCount = 0;
    const manualActionMailboxIds: string[] = [];
    const batchErrors: unknown[] = [];

    for (const target of pendingTargets) {
      // Operator-managed external_imap servers have no remote admin API: never clear hosted_revoke_requested_at
      // or claim automatic rotation; notify managers/admins to rotate credentials manually (#13566).
      if (target.provisioning_provider === 'external_imap') {
        manualActionMailboxIds.push(target.mailbox_id);
        continue;
      }
      if (!adapter || target.provisioning_provider !== adapter.provider) continue;

      try {
        // Re-check hosted_revoke_requested_at immediately before rotation so a delayed retry never overwrites
        // a password an admin just reset via resetHostedMailboxPasswordRpc (#13566).
        const freshRows = await listAllRevokeTargets(deps.workerDb, job.orgId, null, [target.mailbox_id]);
        const fresh = freshRows[0];
        if (!fresh || fresh.hosted_revoke_requested_at === null) continue;

        const requestedMs = new Date(fresh.hosted_revoke_requested_at).getTime();
        // Anchor rotatedAt to the DB request timestamp observed in fresh so worker-vs-DB clock skew
        // can never let an older job acknowledge a newer departure that committed mid-rotation (#13632).
        const rotatedAt = new Date(requestedMs).toISOString();

        let acknowledged = false;
        let operatorManaged = false;
        let upstreamSuspended = false;
        let ephemeral: string | null = generateEphemeralPassword();
        try {
          let res;
          try {
            res = await adapter.rotatePassword({
              address: fresh.email_address,
              newPassword: ephemeral,
              reason: 'Member offboarded',
            });
          } catch (firstErr) {
            if (adapter.provider === 'sandbox' && isNotFoundProvisioningError(firstErr)) {
              await ensureSandboxMailboxForWorker(adapter, fresh);
              res = await adapter.rotatePassword({
                address: fresh.email_address,
                newPassword: ephemeral,
                reason: 'Member offboarded',
              });
            } else {
              throw firstErr;
            }
          }
          if (res.operatorManaged) {
            operatorManaged = true;
            manualActionMailboxIds.push(fresh.mailbox_id);
          } else {
            rotatedCount += 1;
            acknowledged = true;
          }
        } catch (error) {
          // Treat MAILBOX_NOT_FOUND as already-gone ONLY for Stalwart (never for operator-managed adapters).
          if (adapter.provider === 'stalwart' && isNotFoundProvisioningError(error)) {
            acknowledged = true;
          } else {
            throw error;
          }
        } finally {
          ephemeral = null;
        }

        // Re-read status immediately before upstream suspension so an admin resume that committed while
        // rotatePassword was in flight is not clobbered, while still suspending whenever DB reflects
        // 'suspended' (even if this job's stale suspendMailboxIds was empty, #13632).
        const preSuspendRows = !operatorManaged
          ? await listAllRevokeTargets(deps.workerDb, job.orgId, null, [fresh.mailbox_id])
          : [];
        const preSuspend = preSuspendRows[0] ?? fresh;
        if (!operatorManaged && preSuspend.status === 'suspended') {
          try {
            let suspendRes;
            try {
              suspendRes = await adapter.suspendMailbox({
                address: fresh.email_address,
                reason: 'Member offboarded',
              });
            } catch (firstErr) {
              if (adapter.provider === 'sandbox' && isNotFoundProvisioningError(firstErr)) {
                await ensureSandboxMailboxForWorker(adapter, fresh);
                suspendRes = await adapter.suspendMailbox({
                  address: fresh.email_address,
                  reason: 'Member offboarded',
                });
              } else {
                throw firstErr;
              }
            }
            if (suspendRes.operatorManaged) {
              operatorManaged = true;
              acknowledged = false;
              manualActionMailboxIds.push(fresh.mailbox_id);
            } else {
              suspendedCount += 1;
              upstreamSuspended = true;
            }
          } catch (error) {
            if (adapter.provider === 'stalwart' && isNotFoundProvisioningError(error)) {
              upstreamSuspended = true;
            } else {
              throw error;
            }
          }
        }

        // Acknowledge each mailbox immediately after completion so a later mailbox failure never re-rotates it.
        // Pass upstreamSuspendedMailboxIds (NOT suspendMailboxIds) so ack_revoke verifies upstream suspension
        // for suspended mailboxes without re-suspending a mailbox an admin concurrently resumed to active (#13632).
        if (acknowledged) {
          await deps.runtime.execute(
            'mail.hosted_mailbox.ack_revoke',
            {
              mailboxIds: [fresh.mailbox_id],
              ...(upstreamSuspended ? { upstreamSuspendedMailboxIds: [fresh.mailbox_id] } : {}),
              rotatedAt,
              notifyManagers: true,
            },
            { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
          );
        }
      } catch (err) {
        // Isolate per-mailbox failures so one bad principal never blocks rotating remaining mailboxes (#13566).
        batchErrors.push(err);
      }
    }

    if (manualActionMailboxIds.length > 0) {
      await deps.runtime.execute(
        'mail.hosted_mailbox.ack_revoke',
        {
          mailboxIds: [],
          manualActionMailboxIds,
          rotatedAt: new Date(nowFn()).toISOString(),
          notifyManagers: true,
        },
        { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
      );
    }

    if (batchErrors.length > 0) {
      throw batchErrors[0];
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
  const targets = await listAllRevokeTargets(deps.workerDb, job.orgId, null, null);
  if (targets.length === 0 || targets[0]?.tenant_status !== 'offboarding') {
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
  const orgOffboardErrors: unknown[] = [];
  for (const target of targets) {
    if (target.provisioning_provider === 'external_imap') continue;
    if (!adapter || target.provisioning_provider !== adapter.provider) continue;

    try {
      // Re-read tenant status immediately before each mailbox so a delayed retry never touches an org reopened to 'active' (#13566).
      const freshRows = await listAllRevokeTargets(deps.workerDb, job.orgId, null, [target.mailbox_id]);
      const fresh = freshRows[0];
      if (!fresh) continue;
      if (fresh.tenant_status !== 'offboarding') break;

      const rotatedAt =
        fresh.hosted_revoke_requested_at !== null
          ? new Date(fresh.hosted_revoke_requested_at).toISOString()
          : new Date(nowFn()).toISOString();
      let acknowledged = false;
      let operatorManaged = false;
      let ephemeral: string | null = generateEphemeralPassword();
      try {
        let res;
        try {
          res = await adapter.rotatePassword({
            address: fresh.email_address,
            newPassword: ephemeral,
            reason: 'Organization offboarding',
          });
        } catch (firstErr) {
          if (adapter.provider === 'sandbox' && isNotFoundProvisioningError(firstErr)) {
            await ensureSandboxMailboxForWorker(adapter, fresh);
            res = await adapter.rotatePassword({
              address: fresh.email_address,
              newPassword: ephemeral,
              reason: 'Organization offboarding',
            });
          } else {
            throw firstErr;
          }
        }
        if (res.operatorManaged) {
          operatorManaged = true;
        } else {
          rotatedCount += 1;
          acknowledged = true;
        }
      } catch (error) {
        if (adapter.provider === 'stalwart' && isNotFoundProvisioningError(error)) {
          acknowledged = true;
        } else {
          throw error;
        }
      } finally {
        ephemeral = null;
      }

      let upstreamSuspended = false;
      if (!operatorManaged) {
        try {
          let suspendRes;
          try {
            suspendRes = await adapter.suspendMailbox({
              address: fresh.email_address,
              reason: 'Organization offboarding',
            });
          } catch (firstErr) {
            if (adapter.provider === 'sandbox' && isNotFoundProvisioningError(firstErr)) {
              await ensureSandboxMailboxForWorker(adapter, fresh);
              suspendRes = await adapter.suspendMailbox({
                address: fresh.email_address,
                reason: 'Organization offboarding',
              });
            } else {
              throw firstErr;
            }
          }
          if (suspendRes.operatorManaged) {
            operatorManaged = true;
            acknowledged = false;
          } else {
            suspendedCount += 1;
            upstreamSuspended = true;
          }
        } catch (error) {
          if (adapter.provider === 'stalwart' && isNotFoundProvisioningError(error)) {
            upstreamSuspended = true;
          } else {
            throw error;
          }
        }
      }

      // Record status='suspended' in DB (runsWhenOff) so if staff later reopen the org, admins can resume & reset cleanly.
      const needsSuspendDb = upstreamSuspended && fresh.status !== 'suspended';
      if (needsSuspendDb || (acknowledged && fresh.hosted_revoke_requested_at !== null)) {
        await deps.runtime.execute(
          'mail.hosted_mailbox.ack_revoke',
          {
            mailboxIds: acknowledged ? [fresh.mailbox_id] : [],
            suspendMailboxIds: needsSuspendDb ? [fresh.mailbox_id] : [],
            ...(upstreamSuspended ? { upstreamSuspendedMailboxIds: [fresh.mailbox_id] } : {}),
            rotatedAt,
            notifyManagers: false,
          },
          { actor: SYSTEM_HOSTED_REVOKE, orgId: job.orgId },
        );
      }
    } catch (err) {
      orgOffboardErrors.push(err);
    }
  }

  if (orgOffboardErrors.length > 0) {
    throw orgOffboardErrors[0];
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
