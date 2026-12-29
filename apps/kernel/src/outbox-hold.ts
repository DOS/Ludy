// SPDX-License-Identifier: AGPL-3.0-only
// The events of an app that is off wait, and flow when it is back on (ADR-0053 section 4, slice c C3b). The relay claims an event and queues its jobs in one
// transaction; for an org whose app is off those jobs would be refused and ended quietly, and the event lost. So the relay parks such an event
// (ludy_kernel.outbox_hold) instead of queueing anything, and the held sweep puts the parked events back on the outbox, oldest first, once the app is on again
// (the choice and the entitlement, asked here in TypeScript). A parked event lives no longer than the outbox retention window: the day's purge deletes it with its day, and the
// retention job logs how many per app (ludy_kernel.outbox_held_expire); the app recovers that work through its own sweeps on switch-on (ADR-0053 section 4).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';

/** How often the worker looks for parked events whose app is on again. */
export const HELD_SWEEP_MS = 10_000;
const RELEASE_BATCH = 500;
const PAIRS_PER_PAGE = 200;
// A sweep looks at no more pairs than this, so one pass stays short; the next pass goes on after the last pair this one saw, and wraps to the first page at the end.
const MAX_PAIR_PAGES = 25;

// The events that keep a duty while their app is off, or that must reach their consumer whatever the switch says: never parked (the keeping events of ADR-0053, and
// the takedown of a published post, which stops exposure: its consumer declares runsWhenOff in C3c; and the notice that such a planned takedown failed, which the owners
// must hear while the app is off, so the notify job falls back to social.notification.dispatch_removal, #3456).
export const NEVER_HELD_EVENTS: ReadonlySet<string> = new Set([
  'ads.pause.queued',
  'kernel.member.removed',
  'kernel.member.role_changed',
  'mail.hosted_domain.claim_release_requested',
  'mail.hosted_mailbox.member_offboard_revoke_requested',
  'mail.mailbox.disconnect_requested',
  'sign.envelope.completed',
  'sign.quota.soft_reached',
  'social.variant.remove_requested',
  'social.variant.remove_failed',
]);

// The events that act in public at the time they are handled, which a person asked for then: a retry of a comment or a thread, an edit of a published post. Run days later
// they would post or change something nobody expects any more, so they are dropped when the app is off (ADR-0053: time-sensitive work never runs late on its own), not parked.
const TIME_BOUND_EVENTS: ReadonlySet<string> = new Set(['social.comment.retry_requested', 'social.thread.retry_requested', 'social.variant.edit_requested']);

// The events of an app that finds its own pending work again when it is switched on: Sign's inspection and sealing are queued by its own sweep on `kernel.org.apps_changed`
// (the worker's relay step for that event), and Projects recurring task wake-ups live in `ludy_kernel.agent_wakeup` which the agent sweep recovers automatically.
export const SELF_RECOVERING_EVENTS: ReadonlySet<string> = new Set([
  'projects.recurring.advanced',
  'sign.envelope.inspect_queued',
  'sign.envelope.prep_pages_queued',
  'sign.envelope.document_inspect_queued',
  'sign.template.inspect_queued',
  'sign.template.document_inspect_queued',
  'sign.envelope.seal_queued',
  'sign.ca.sign_queued',
  'sign.docx_convert_queued',
]);

// The kernel events whose consumer is an app's job: file extraction is Finance's, campaign reply evaluation is Email's (#9834), and agent task GitHub sync is Projects's (#5159).
const KERNEL_EVENT_APPS: Readonly<Record<string, string>> = {
  'kernel.conversation.campaign_reply_recorded': 'email',
  'kernel.conversation.inbound_recorded': 'crm',
  'kernel.file.ingested': 'finance',
  'kernel.file.reextract_requested': 'finance',
  'kernel.task.github_transitioned': 'projects',
  'kernel.task.status_changed': 'projects',
};

// An app's own events carry its id as their prefix (the module that emits them). Meetings is not here: its events are bound to a time (a transcription or live notes
// of a meeting that is happening), so they are dropped when the app is off, not parked for later.
const HOLDING_PREFIXES: Readonly<Record<string, string>> = {
  'finance.': 'finance',
  'social.': 'social',
  'crm.': 'crm',
  'email.': 'email',
  'ads.': 'ads',
  'hr.': 'hr',
  // Only the attachment extraction requests of Notes (#3561); its other events keep flowing as before.
  'notes.attachment.': 'notes',
  // Projects GitHub link hydration (#5158) and automation engine (#6621): park while Projects is off.
  'projects.github.': 'projects',
  'projects.automation.': 'projects',
  'projects.budget.': 'projects',
  'projects.task.': 'projects',
  'projects.triage.': 'projects',
  'projects.cycle.': 'projects',
  'projects.milestone.': 'projects',
  'projects.goal.': 'projects',
  'projects.work_order.': 'projects',
  'projects.portal.': 'projects',
  // Signer KYC attachment PDF inspection (#4443), docx variable merge rendering (#5436), vault page text indexing (#6023), and bulk-send fan-out (#6296).
  'sign.bulk.': 'sign',
  'sign.messaging.': 'sign',
  'sign.approval.': 'sign',
  'sign.kyc.': 'sign',
  'sign.docx_merge.': 'sign',
  'sign.drive_import.': 'sign',
  'sign.vault.': 'sign',
  // Ludy Chat (Messenger) human mention notifications (#13387): park while Messenger is off.
  'messenger.message.': 'messenger',
  // Ludy Mail (#13414, ADR-0071): park Mail domain events while Mail is off (disconnect_requested is in NEVER_HELD_EVENTS).
  'mail.': 'mail',
};

/** The app whose events wait while it is off, for this event type, or null when the event is never parked. */
export function heldAppOf(type: string): string | null {
  if (NEVER_HELD_EVENTS.has(type) || TIME_BOUND_EVENTS.has(type) || SELF_RECOVERING_EVENTS.has(type)) return null;
  const kernel = KERNEL_EVENT_APPS[type];
  if (kernel) return kernel;
  for (const [prefix, app] of Object.entries(HOLDING_PREFIXES)) if (type.startsWith(prefix)) return app;
  return null;
}

export interface HeldRow {
  org_id: string;
  event_id: string;
  type: string;
}

/**
 * Which of the claimed rows to park: those of an app that this deployment runs and the org has off now (a fresh read per org and app, once for the whole batch). A read that
 * cannot answer counts as on: the event is queued, as before, never lost to a failed read.
 */
export async function planHolds<R extends HeldRow>(
  rows: readonly R[],
  appOn: (orgId: string, app: string) => Promise<boolean>,
  installed: (app: string) => boolean,
): Promise<{ held: Array<{ row: R; app: string }>; rest: R[] }> {
  // Each distinct org and app is read once, all at the same time: a slow read of the billing port delays the batch by one timeout, not by one for every org.
  const pairs = new Map<string, { org: string; app: string }>();
  for (const row of rows) {
    const app = heldAppOf(row.type);
    if (app !== null && installed(app)) pairs.set(`${row.org_id}:${app}`, { org: row.org_id, app });
  }
  const answers = new Map(await Promise.all([...pairs].map(async ([key, p]) => [key, await Promise.resolve().then(() => appOn(p.org, p.app)).catch(() => true)] as const)));
  const held: Array<{ row: R; app: string }> = [];
  const rest: R[] = [];
  for (const row of rows) {
    const app = heldAppOf(row.type);
    if (app !== null && installed(app) && answers.get(`${row.org_id}:${app}`) === false) held.push({ row, app });
    else rest.push(row);
  }
  return { held, rest };
}

/** Parks the events, on the relay's own transaction: they leave the outbox with the claim and wait here, or none of it happens. */
export async function holdEvents(trx: Db, held: ReadonlyArray<{ row: HeldRow; app: string }>): Promise<number> {
  let parked = 0;
  for (let i = 0; i < held.length; i += 1000) {
    const batch = held.slice(i, i + 1000);
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_kernel.outbox_hold(${batch.map((h) => h.row.org_id)}::uuid[], ${batch.map((h) => h.row.event_id)}::uuid[], ${batch.map((h) => h.app)}::text[]) AS n`.execute(trx);
    parked += rows[0]?.n ?? 0;
  }
  return parked;
}

/** Where the next held sweep goes on: after this org and app, or from the start. Kept by the caller between sweeps. */
export interface SweepCursor {
  after: { org: string; module: string } | null;
}

type AppOn = (orgId: string, app: string) => Promise<boolean>;

// Puts one org and app's parked events back on the outbox when the app is on. Answers how many went back and whether the pair is still waiting.
async function releasePair(db: Db, appOn: AppOn, pair: { org_id: string; module: string; waiting: string }, maxBatches = Infinity): Promise<{ released: number; waiting: number }> {
  let on = false;
  try {
    on = await appOn(pair.org_id, pair.module);
  } catch {
    // A failed read leaves the pair as it is: the next sweep asks again.
  }
  if (!on) return { released: 0, waiting: Number(pair.waiting) };
  let released = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.outbox_release(${pair.org_id}::uuid, ${pair.module}::text, ${RELEASE_BATCH}::int) AS n`.execute(db);
    const n = rows[0]?.n ?? 0;
    released += n;
    if (n < RELEASE_BATCH) return { released, waiting: 0 };
  }
  // Batches left for the held sweep.
  return { released, waiting: Number(pair.waiting) - released };
}

/**
 * The held sweep: for each org and app with parked events (active orgs, in key order, a bounded number of pages from where the last sweep stopped), puts them back on the
 * outbox once the app is on, oldest first in batches. Returns what it did and how many events wait in all (of the pairs it looked at). A pair whose app is still off is left as
 * it is; a failed read of the app leaves it too (the next sweep asks again). The cursor moves on with the pages seen, so pairs past the page cap are reached by a later sweep.
 */
export async function releaseHeld(
  db: Db,
  appOn: AppOn,
  cursor: SweepCursor = { after: null },
  limits: { pageSize?: number; maxPages?: number } = {},
): Promise<{ released: number; waiting: number; pairs: number }> {
  const pageSize = limits.pageSize ?? PAIRS_PER_PAGE;
  const maxPages = limits.maxPages ?? MAX_PAIR_PAGES;
  let released = 0;
  let waiting = 0;
  let seen = 0;
  for (let page = 0; page < maxPages; page++) {
    const after = cursor.after;
    const { rows: pairs } = await sql<{ org_id: string; module: string; waiting: string }>`
      SELECT org_id, module, waiting FROM ludy_kernel.outbox_hold_pairs(${pageSize}::int, ${after?.org ?? null}::uuid, ${after?.module ?? null}::text)`.execute(db);
    for (const pair of pairs) {
      seen += 1;
      // A pair that fails (a database error) is left for the next sweep and does not hold back the pairs after it.
      const done = await releasePair(db, appOn, pair).catch((error: unknown) => {
        console.error(`[relay] held release of org ${pair.org_id} ${pair.module}`, error);
        return { released: 0, waiting: Number(pair.waiting) };
      });
      released += done.released;
      waiting += done.waiting;
    }
    const last = pairs.at(-1);
    if (!last || pairs.length < pageSize) {
      cursor.after = null;
      break;
    }
    cursor.after = { org: last.org_id, module: last.module };
  }
  return { released, waiting, pairs: seen };
}

/** One org's parked events, for every app that is on now: what the relay does for `kernel.org.apps_changed`, so a switch-on does not wait for the sweep to come round. */
export async function releaseHeldOfOrg(db: Db, appOn: AppOn, orgId: string): Promise<number> {
  let released = 0;
  // The first page of pairs after this org with an empty module name (no app has one): this org's pairs come first, an org has fewer apps than a page.
  const { rows: pairs } = await sql<{ org_id: string; module: string; waiting: string }>`
    SELECT org_id, module, waiting FROM ludy_kernel.outbox_hold_pairs(${PAIRS_PER_PAGE}::int, ${orgId}::uuid, ${''}::text)`.execute(db);
  for (const pair of pairs) {
    if (pair.org_id !== orgId) break;
    // One batch per app: the relay step is a transaction that sits idle meanwhile, so the rest of a long backlog is the held sweep's.
    released += (await releasePair(db, appOn, pair, 1)).released;
  }
  return released;
}
