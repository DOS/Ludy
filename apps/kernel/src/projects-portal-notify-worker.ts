// SPDX-License-Identifier: AGPL-3.0-only
// Worker helpers for Projects Client Portal Omnichannel Notifications & BYO Zalo ZNS (#11180, Wave 36B Slice 1):
// - sweepProjectsPortalNotificationOverdue (zero egress): lists due orgs via ludy_projects.portal_reminder_due_orgs
//   and runs projects.portal.notification.scan_due (stages pending_approval + notifyMembers only; zero external sends).
// - sweepProjectsPortalZnsStale (zero egress): lists orgs with stale claimed or unclaimed queued ZNS rows via
//   ludy_projects.portal_zns_stale_orgs and settles claimed -> 'unknown' ('STALE_QUEUED') and unclaimed -> 'failed' ('STALE_UNCLAIMED').
// - runProjectsPortalZnsDeliverJob: re-verifies consent/settings via projects.portal.notification.zns_read,
//   re-verifies and claims atomically via projects.portal.notification.zns_claim before calling publisher.sendZnsTemplate (retryLimit: 0),
//   and settles sent/failed/unknown.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type {
  PortalNotificationScanDueResult,
  PortalNotificationZnsReadResult,
  PortalNotificationZnsSettleResult,
  PortalNotificationZnsStaleSettleResult,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';

export interface ProjectsPortalZnsDeliverJob {
  orgId: string;
  notificationId: string;
}

export interface SealedPortalZnsCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

export interface PortalZnsSendInput {
  secret: string;
  phone: string;
  templateId: string;
  templateData: Readonly<Record<string, string>>;
  trackingId: string;
}

export type PortalZnsSendResult =
  | { kind: 'sent'; msgId: string }
  | { kind: 'failed'; code: string }
  | { kind: 'unknown'; code: string };

export interface PortalZnsPublisher {
  sendZnsTemplate?: ((req: PortalZnsSendInput) => Promise<PortalZnsSendResult>) | undefined;
}

const SWEEP_ACTOR = { type: 'system' as const, component: 'projects.portal.reminders' };
const ZNS_ACTOR = { type: 'system' as const, component: 'projects.portal.zns' };
const SWEEP_PAGE_SIZE = 200;
const SWEEP_MAX_PAGES = 20;

// Resume cursor across bounded overdue sweeps so fleets with >4,000 eligible orgs
// continue past the page cap on the next scheduled tick instead of starving tail orgs.
let overdueSweepResumeAfter: string | null = null;

export async function sweepProjectsPortalNotificationOverdue(deps: {
  runtime: Runtime;
  workerDb: Db;
  now?: Date | undefined;
  after?: string | null | undefined;
}): Promise<{ orgs: number; scanned: number; created: number; notified: number; failures: number }> {
  const nowIso = (deps.now ?? new Date()).toISOString();
  let orgs = 0;
  let scanned = 0;
  let created = 0;
  let notified = 0;
  let failures = 0;
  const usingResumeCursor = deps.after === undefined;
  let after: string | null = deps.after === undefined ? overdueSweepResumeAfter : deps.after;
  let reachedEnd = false;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id::text AS org_id
      FROM ludy_projects.portal_reminder_due_orgs(${after}::uuid, ${SWEEP_PAGE_SIZE})
    `.execute(deps.workerDb);
    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    orgs += rows.length;
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'projects', { fresh: true }))) continue;
        const res = await deps.runtime.execute<PortalNotificationScanDueResult>(
          'projects.portal.notification.scan_due',
          { nowIso },
          { actor: SWEEP_ACTOR, orgId: row.org_id },
        );
        scanned += res.scanned;
        created += res.created;
        notified += res.notified;
      } catch (error) {
        failures += 1;
        console.error('[projects-portal-reminder-overdue] org sweep failed', { orgId: row.org_id, error });
      }
    }

    after = rows[rows.length - 1]!.org_id;
    if (rows.length < SWEEP_PAGE_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  if (usingResumeCursor) {
    overdueSweepResumeAfter = reachedEnd ? null : after;
  }

  return { orgs, scanned, created, notified, failures };
}

export async function sweepProjectsPortalZnsStale(deps: {
  runtime: Runtime;
  workerDb: Db;
  before?: Date | undefined;
}): Promise<{ orgs: number; settled: number; failures: number }> {
  const beforeIso = (deps.before ?? new Date(Date.now() - 30 * 60_000)).toISOString();
  let orgs = 0;
  let settled = 0;
  let failures = 0;
  let after: string | null = null;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id::text AS org_id
      FROM ludy_projects.portal_zns_stale_orgs(${beforeIso}::timestamptz, ${after}::uuid, ${SWEEP_PAGE_SIZE})
    `.execute(deps.workerDb);
    if (rows.length === 0) break;

    orgs += rows.length;
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'projects', { fresh: true }))) continue;
        const res = await deps.runtime.execute<PortalNotificationZnsStaleSettleResult>(
          'projects.portal.notification.zns_stale_settle',
          { beforeIso },
          { actor: ZNS_ACTOR, orgId: row.org_id },
        );
        settled += res.settled;
      } catch (error) {
        failures += 1;
        console.error('[projects-portal-zns-stale] org sweep failed', { orgId: row.org_id, error });
      }
    }

    if (rows.length < SWEEP_PAGE_SIZE) break;
    after = rows[rows.length - 1]!.org_id;
  }

  return { orgs, settled, failures };
}

export async function runProjectsPortalZnsDeliverJob(
  deps: {
    runtime: Runtime;
    broker?: CredentialBroker | undefined;
    publisher?: PortalZnsPublisher | undefined;
  },
  job: ProjectsPortalZnsDeliverJob,
): Promise<{ status: 'skipped_off' | 'skipped_unclaimed' | 'already_claimed' | 'sent' | 'failed' | 'unknown' }> {
  const { orgId, notificationId } = job;
  const ctx = { actor: ZNS_ACTOR, orgId };

  if (!(await deps.runtime.appOn(orgId, 'projects', { fresh: true }))) {
    // Module commands intentionally do not set runsWhenOff; while Projects is off no new ZNS sends can occur,
    // and once Projects is turned back on sweepProjectsPortalZnsStale settles any stale unclaimed row to failed.
    return { status: 'skipped_off' };
  }

  const payload = await deps.runtime.query<PortalNotificationZnsReadResult>(
    'projects.portal.notification.zns_read',
    { notificationId },
    ctx,
  );
  if (!payload) {
    const skipped = await deps.runtime.execute<PortalNotificationZnsSettleResult>(
      'projects.portal.notification.zns_settle',
      { notificationId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true },
      ctx,
    );
    return { status: skipped.settled ? 'skipped_unclaimed' : 'already_claimed' };
  }

  if (!deps.broker || !deps.publisher?.sendZnsTemplate) {
    await deps.runtime.execute(
      'projects.portal.notification.zns_settle',
      { notificationId, status: 'failed', errorCode: 'ZALO_ZNS_NOT_CONFIGURED', onlyUnclaimed: true },
      ctx,
    );
    return { status: 'skipped_unclaimed' };
  }

  let secret: string;
  try {
    const sealed = await deps.runtime.query<SealedPortalZnsCredential>(
      'kernel.channel.credential',
      { connectionId: payload.znsChannelConnectionId },
      ctx,
    );
    secret = deps.broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
    );
  } catch (error) {
    const code = error instanceof DomainError ? error.code : 'ZALO_CREDENTIAL_ERROR';
    await deps.runtime.execute(
      'projects.portal.notification.zns_settle',
      { notificationId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true },
      ctx,
    );
    return { status: 'skipped_unclaimed' };
  }

  const claim = await deps.runtime.execute<{ claimed: boolean }>(
    'projects.portal.notification.zns_claim',
    { notificationId },
    ctx,
  );
  if (!claim.claimed) {
    // If consent/settings changed between zns_read and zns_claim while the row is still 'queued',
    // fail closed and release monthly cap; if another worker already claimed/settled it, onlyUnclaimed is a safe no-op.
    const skipped = await deps.runtime.execute<PortalNotificationZnsSettleResult>(
      'projects.portal.notification.zns_settle',
      { notificationId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true },
      ctx,
    );
    return { status: skipped.settled ? 'skipped_unclaimed' : 'already_claimed' };
  }

  let result: PortalZnsSendResult;
  try {
    result = await deps.publisher.sendZnsTemplate({
      secret,
      phone: payload.phone,
      templateId: payload.znsTemplateId,
      templateData: payload.templateData,
      trackingId: payload.notificationId,
    });
  } catch (error) {
    const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'ZALO_ZNS_ERROR';
    result = { kind: 'unknown', code: code.slice(0, 64) };
  }

  const providerMsgId = result.kind === 'sent' ? result.msgId.slice(0, 256) : null;
  const errorCode = result.kind === 'sent' ? null : result.code.slice(0, 128);
  await deps.runtime.execute(
    'projects.portal.notification.zns_settle',
    {
      notificationId,
      status: result.kind,
      providerMsgId,
      errorCode,
    },
    ctx,
  );

  return { status: result.kind };
}
