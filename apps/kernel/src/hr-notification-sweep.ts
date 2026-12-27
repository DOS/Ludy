// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-1 (#9727): Worker cron sweep for native HR attendance reminders (In-App, Web Push, and Mobile Push).
// Runs independently of external chat brokers (Telegram/Slack/Zalo) while respecting VN (+07:00) 21:00-07:00 quiet hours.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  HR_CHAT_QUIET_END_HOUR_VN,
  HR_CHAT_QUIET_START_HOUR_VN,
  type HrCertificateRenewalSweepResult,
  type HrNotificationRemindersSweepResult,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';

const REMINDERS_ACTOR = { type: 'system' as const, component: 'hr.notification.reminders_sweep' };
const CERT_RENEWAL_ACTOR = { type: 'system' as const, component: 'hr.certificates.renewal_reminders_sweep' };
const REMINDERS_DUE_BATCH = 200;
const MAX_DUE_ORG_PAGES = 50;
const VN_OFFSET_MS = 7 * 60 * 60_000;

export const HR_NOTIFICATION_REMINDERS_SWEEP_MS = 15 * 60_000;
export const HR_CERTIFICATE_RENEWAL_SWEEP_MS = 60 * 60_000;

export interface HrNotificationRemindersSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  now?: Date;
  cursorOrgId?: string | null;
  onNotifiedOrg?: (orgId: string) => void;
}

export interface HrNotificationRemindersSweepTotals {
  skippedQuietHours: boolean;
  orgs: number;
  notified: number;
  deduplicated: number;
  failed: number;
  nextCursorOrgId: string | null;
}

export async function runHrNotificationRemindersSweep(
  deps: HrNotificationRemindersSweepDeps,
): Promise<HrNotificationRemindersSweepTotals> {
  const now = deps.now ?? new Date();
  const hourVn = new Date(now.getTime() + VN_OFFSET_MS).getUTCHours();
  if (hourVn >= HR_CHAT_QUIET_START_HOUR_VN || hourVn < HR_CHAT_QUIET_END_HOUR_VN) {
    return {
      skippedQuietHours: true,
      orgs: 0,
      notified: 0,
      deduplicated: 0,
      failed: 0,
      nextCursorOrgId: deps.cursorOrgId ?? null,
    };
  }

  const totals: HrNotificationRemindersSweepTotals = {
    skippedQuietHours: false,
    orgs: 0,
    notified: 0,
    deduplicated: 0,
    failed: 0,
    nextCursorOrgId: null,
  };

  let afterOrgId: string | null = deps.cursorOrgId ?? null;
  for (let page = 0; page < MAX_DUE_ORG_PAGES; page += 1) {
    let { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_hr.notification_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, ${afterOrgId}::uuid)
      ORDER BY org_id ASC
    `.execute(deps.workerDb);
    if (rows.length === 0 && page === 0 && afterOrgId !== null) {
      afterOrgId = null;
      ({ rows } = await sql<{ org_id: string }>`
        SELECT org_id
        FROM ludy_hr.notification_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, NULL::uuid)
        ORDER BY org_id ASC
      `.execute(deps.workerDb));
    }
    if (rows.length === 0) {
      totals.nextCursorOrgId = null;
      break;
    }

    for (const row of rows) {
      try {
        const hrOn = await deps.runtime.appOn(row.org_id, 'hr', { fresh: true });
        if (!hrOn) continue;

        const res = await deps.runtime.execute<HrNotificationRemindersSweepResult>(
          'hr.notification.reminders_sweep',
          deps.now ? { atIso: deps.now.toISOString() } : {},
          { actor: REMINDERS_ACTOR, orgId: row.org_id },
        );
        totals.orgs += 1;
        totals.notified += res.notified;
        totals.deduplicated += res.deduplicated;
        if (res.notified > 0 && deps.onNotifiedOrg) {
          deps.onNotifiedOrg(row.org_id);
        }
      } catch (error) {
        console.error(
          `[hr-notification-reminders-sweep] org ${row.org_id.slice(0, 8)}`,
          error instanceof Error ? error.name : typeof error,
        );
        totals.failed += 1;
      }
    }

    afterOrgId = rows[rows.length - 1]!.org_id;
    if (rows.length < REMINDERS_DUE_BATCH) {
      totals.nextCursorOrgId = null;
      break;
    }
    totals.nextCursorOrgId = afterOrgId;
  }

  return totals;
}

// Stage 47 S47-1 (#13210): Worker cron sweep for content-free certificate/training renewal reminders.
// Evaluates each org in its own configured timezone (Global parity) without VN quiet-hours gating.
export async function runHrCertificateRenewalSweep(
  deps: HrNotificationRemindersSweepDeps,
): Promise<Omit<HrNotificationRemindersSweepTotals, 'skippedQuietHours'>> {
  const totals: Omit<HrNotificationRemindersSweepTotals, 'skippedQuietHours'> = {
    orgs: 0,
    notified: 0,
    deduplicated: 0,
    failed: 0,
    nextCursorOrgId: null,
  };

  let afterOrgId: string | null = deps.cursorOrgId ?? null;
  for (let page = 0; page < MAX_DUE_ORG_PAGES; page += 1) {
    let { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_hr.notification_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, ${afterOrgId}::uuid)
      ORDER BY org_id ASC
    `.execute(deps.workerDb);
    if (rows.length === 0 && page === 0 && afterOrgId !== null) {
      afterOrgId = null;
      ({ rows } = await sql<{ org_id: string }>`
        SELECT org_id
        FROM ludy_hr.notification_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, NULL::uuid)
        ORDER BY org_id ASC
      `.execute(deps.workerDb));
    }
    if (rows.length === 0) {
      totals.nextCursorOrgId = null;
      break;
    }

    for (const row of rows) {
      try {
        const hrOn = await deps.runtime.appOn(row.org_id, 'hr', { fresh: true });
        if (!hrOn) continue;

        const res = await deps.runtime.execute<HrCertificateRenewalSweepResult>(
          'hr.certificates.renewal_reminders_sweep',
          deps.now ? { atIso: deps.now.toISOString() } : {},
          { actor: CERT_RENEWAL_ACTOR, orgId: row.org_id },
        );
        totals.orgs += 1;
        totals.notified += res.notified;
        totals.deduplicated += res.deduplicated;
        if (res.notified > 0 && deps.onNotifiedOrg) {
          deps.onNotifiedOrg(row.org_id);
        }
      } catch (error) {
        console.error(
          `[hr-certificate-renewal-sweep] org ${row.org_id.slice(0, 8)}`,
          error instanceof Error ? error.name : typeof error,
        );
        totals.failed += 1;
      }
    }

    afterOrgId = rows[rows.length - 1]!.org_id;
    if (rows.length < REMINDERS_DUE_BATCH) {
      totals.nextCursorOrgId = null;
      break;
    }
    totals.nextCursorOrgId = afterOrgId;
  }

  return totals;
}
