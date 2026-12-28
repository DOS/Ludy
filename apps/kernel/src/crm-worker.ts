// SPDX-License-Identifier: AGPL-3.0-only
// The worker's part of the crm module's contact import (issue #2251, docs/plan/crm.md step K5b): the daily sweep of staged
// import rows past their 7 days. A commit, a cancel and the next import command of an org already clear what they
// find; this pass reaches the orgs that never import again. startWorker() works and schedules it only when the crm module is
// installed (Runtime.installed('crm'), LUDY_MODULES). The definer lists org ids; the deletion runs as the crm.import.expire
// command in each org's system context. Logs carry ids and codes only.
import { sql } from 'kysely';
import { AiBudgetExhaustedError, buildRetainerRenewalCheckin, withAiScope, type AiMeter, type InboxReader, type MeetingBriefFacts, type RetainerRenewalWords } from '@ludy/agent';
import type { ShippingCarrierAdapter, ShippingCarrierId } from '@ludy/channel';
import type { Db } from '@ludy/db';
import type { SealedChannelCredential } from '@ludy/kernel';
import {
  ENRICHMENT_BATCH_MAX_COMPANIES,
  IMPORT_STAGED_DAYS,
  LEAD_SCORE_RECOMPUTE_BATCH_MAX,
  PRE_MEETING_BRIEF_BOOKING_LEAD_HOURS,
  PRE_MEETING_BRIEF_LEAD_HOURS,
  PRE_MEETING_BRIEF_MIN_MINUTES,
} from '@ludy/kernel-contract';
import { DomainError, moduleOffOf, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { buildFallbackPreMeetingBrief, ENRICHMENT_BATCH_RESULTS_RETENTION_DAYS, ENRICHMENT_BATCH_STALE_QUEUED_MINUTES, ENRICHMENT_BATCH_STALE_RUNNING_MINUTES, ENRICHMENT_BATCH_SWEEP_ORGS_BATCH, LEAD_SCORE_DECAY_ORGS_BATCH, SHIPMENT_QUOTE_RETENTION_HOURS, SHIPMENT_STALE_ORGS_BATCH, SHIPMENT_STALE_TIMEOUT_MINUTES, WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES, WHATSAPP_TEMPLATE_STALE_ORGS_BATCH, ZNS_QUEUED_TIMEOUT_MINUTES, ZNS_STALE_ORGS_BATCH, type BookingPrepDue, type BookingPrepSource, type OrderShipmentTrackTarget, type PreMeetingBriefDueTarget, type PreMeetingBriefSource, type RetainerDueSweepItem, type RetainerOpenCycleResult } from '@ludy/mod-crm';

// After the nightly retention purge (02:30) and the notes trash (02:45), on the same clock.
export const CRM_IMPORT_EXPIRE_CRON = '0 3 * * *';
// Orgs one sweep clears at most; the rest wait for the next night.
const SWEEP_ORGS = 500;

const ACTOR = { type: 'system' as const, component: 'crm.import' };

// One pass: every org with a staged batch past the limit, cleared in its own system context. Returns the rows deleted.
export async function sweepCrmImports(deps: { runtime: Runtime; workerDb: Db }, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - IMPORT_STAGED_DAYS * 86_400_000);
  const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.import_expired(${before}::timestamptz, ${SWEEP_ORGS}::int)`.execute(deps.workerDb);
  let removed = 0;
  for (const row of rows) {
    try {
      removed += (await deps.runtime.execute<{ batches: number; rows: number }>('crm.import.expire', {}, { actor: ACTOR, orgId: row.org_id })).rows;
    } catch (error) {
      console.warn(`[crm-import-expire] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
    }
  }
  return removed;
}

// Lists pending 'quoting' shipments for active CRM orgs so worker relay can enqueue GHN fee quotes (#8195).
// Kept in crm-worker.ts so worker.ts never references the ludy_crm schema directly (tools/test/module-schemas.test.ts).
export async function listPendingShipmentQuotes(workerDb: Db, limit = 50): Promise<Array<{ org_id: string; shipment_id: string }>> {
  const { rows } = await sql<{ org_id: string; shipment_id: string }>`SELECT org_id, shipment_id FROM ludy_crm.shipment_quote_pending_list(${limit}::int)`.execute(workerDb);
  return rows;
}

const SHIPMENT_PII_ACTOR = { type: 'system' as const, component: 'crm.shipment_pii' };

// S6 PDPL keeping pass (#8195): redacts recipient_name/phone/address on failed, cancelled, or abandoned quoted shipments
// across orgs (including orgs with CRM switched off). Returns total rows redacted.
export async function sweepCrmShipmentPii(deps: { runtime: Runtime; workerDb: Db }, now = new Date()): Promise<number> {
  const quoteBefore = new Date(now.getTime() - SHIPMENT_QUOTE_RETENTION_HOURS * 3_600_000);
  const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.shipment_pii_redact_orgs(${quoteBefore}::timestamptz, ${SWEEP_ORGS}::int)`.execute(deps.workerDb);
  let redacted = 0;
  for (const row of rows) {
    try {
      redacted += (await deps.runtime.execute<{ redacted: number }>('crm.order.shipment_pii_redact', {}, { actor: SHIPMENT_PII_ACTOR, orgId: row.org_id })).redacted;
    } catch (error) {
      console.warn(`[crm-shipment-pii-redact] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
    }
  }
  return redacted;
}

// Zalo ZNS sends (booking reminders and order notices) that stayed queued after claim (#8201 C3, #8366, #8428): every 30 minutes,
// sends claimed for outbound delivery more than ZNS_QUEUED_TIMEOUT_MINUTES ago and still queued are settled as unknown (they keep
// counting toward the monthly cap). Unclaimed rows (`claimed_at IS NULL`) waiting through a worker outage are never settled as unknown.
// The worker-only definer lists only active orgs with CRM enabled (`org_app_on`); the settling is the crm.booking.zns_stale_settle
// command (which covers both booking reminders and order notices) in each org's system context, which sends nothing. Logs carry counts and org prefixes only.
export const CRM_ZNS_STALE_CRON = '*/30 * * * *';
const ZNS_STALE_MAX_BATCHES = 20;
const ZNS_STALE_ACTOR = { type: 'system' as const, component: 'crm.zns' };
const QUOTE_SELF_ACCEPT_RECOVER_ORGS_BATCH = 500;
const QUOTE_SELF_ACCEPT_RECOVER_MAX_BATCHES = 20;
const QUOTE_SELF_ACCEPT_RECOVER_ACTOR = { type: 'system' as const, component: 'crm.quote.self_accept_recover' };

// Periodic recovery sweep (#9750): creates the missing sales_order for any self-accepted quote whose initial
// notify job failed or was skipped while CRM was turned off, so an accepted quote never stays stuck without an order.
export async function sweepPendingQuoteSelfAccepts(deps: { runtime: Runtime; workerDb: Db }): Promise<{ orgs: number; recovered: number }> {
  let after: string | null = null;
  let orgs = 0;
  let recovered = 0;
  for (let batch = 0; batch < QUOTE_SELF_ACCEPT_RECOVER_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id FROM ludy_crm.quote_self_accept_pending_orgs(${after}::uuid, ${QUOTE_SELF_ACCEPT_RECOVER_ORGS_BATCH}::int) ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ recovered: number }>('crm.quote.public_accept_recover', {}, { actor: QUOTE_SELF_ACCEPT_RECOVER_ACTOR, orgId: row.org_id });
        recovered += done.recovered;
        orgs += 1;
      } catch (error) {
        if (moduleOffOf(error)) continue;
        console.warn(`[crm-quote-self-accept-recover] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < QUOTE_SELF_ACCEPT_RECOVER_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, recovered };
}

// Walks active CRM-enabled orgs in id order by a cursor, so an org whose settling keeps failing never holds later ones back.
// Keeps runtime.appOn as defense in depth in case CRM is switched off between listing and executing.
export async function sweepStaleZnsQueued(deps: { runtime: Runtime; workerDb: Db }, now = new Date()): Promise<{ orgs: number; settled: number }> {
  const before = new Date(now.getTime() - ZNS_QUEUED_TIMEOUT_MINUTES * 60_000);
  let after: string | null = null;
  let orgs = 0;
  let settled = 0;
  for (let batch = 0; batch < ZNS_STALE_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(${before}::timestamptz, ${after}::uuid, ${ZNS_STALE_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ settled: number }>('crm.booking.zns_stale_settle', {}, { actor: ZNS_STALE_ACTOR, orgId: row.org_id });
        settled += done.settled;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-zns-stale] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < ZNS_STALE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, settled };
}

// WhatsApp Business outbound template sends that stayed queued after claim (#9795): every 30 minutes,
// claimed sends past WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES settle as 'unknown' (still counting toward the monthly VND cap).
export const CRM_WHATSAPP_TEMPLATE_STALE_CRON = '*/30 * * * *';
const WHATSAPP_TEMPLATE_STALE_MAX_BATCHES = 20;
const WHATSAPP_TEMPLATE_STALE_ACTOR = { type: 'system' as const, component: 'crm.whatsapp.template' };

export async function sweepStaleWhatsAppTemplateQueued(deps: { runtime: Runtime; workerDb: Db }, now = new Date()): Promise<{ orgs: number; settled: number }> {
  const before = new Date(now.getTime() - WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES * 60_000);
  let after: string | null = null;
  let orgs = 0;
  let settled = 0;
  for (let batch = 0; batch < WHATSAPP_TEMPLATE_STALE_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.whatsapp_template_stale_queued_orgs(${before}::timestamptz, ${after}::uuid, ${WHATSAPP_TEMPLATE_STALE_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ settled: number }>('crm.whatsapp.template_stale_settle', {}, { actor: WHATSAPP_TEMPLATE_STALE_ACTOR, orgId: row.org_id });
        settled += done.settled;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-whatsapp-template-stale] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < WHATSAPP_TEMPLATE_STALE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, settled };
}

// GHN shipments that stayed quoting or queued after claim (#8428): every 30 minutes, claimed 'queued' rows past
// SHIPMENT_STALE_TIMEOUT_MINUTES settle as 'unknown' (owner verifies in GHN before retrying) and stale 'quoting'
// rows settle as 'failed' with recipient PII redacted. Unclaimed 'queued' rows waiting through a worker outage are
// never settled as unknown. Lists only active CRM-enabled orgs via ludy_crm.shipment_stale_orgs.
export const CRM_SHIPMENT_STALE_CRON = '*/30 * * * *';
const SHIPMENT_STALE_MAX_BATCHES = 20;
const SHIPMENT_STALE_ACTOR = { type: 'system' as const, component: 'crm.order.shipment' };

export async function sweepStaleOrderShipments(deps: { runtime: Runtime; workerDb: Db }, now = new Date()): Promise<{ orgs: number; settled: number }> {
  const before = new Date(now.getTime() - SHIPMENT_STALE_TIMEOUT_MINUTES * 60_000);
  let after: string | null = null;
  let orgs = 0;
  let settled = 0;
  for (let batch = 0; batch < SHIPMENT_STALE_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.shipment_stale_orgs(${before}::timestamptz, ${after}::uuid, ${SHIPMENT_STALE_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ settled: number; settledQueued: number; settledQuoting: number; settledCancel: number }>('crm.order.shipment_stale_settle', {}, { actor: SHIPMENT_STALE_ACTOR, orgId: row.org_id });
        settled += done.settled;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-order-shipment-stale] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < SHIPMENT_STALE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, settled };
}

// The stale-deal rule (#2381, docs/plan/crm.md): once a day, after the import sweep, on the same clock (Vietnam's day is the rule's day).
export const CRM_DEAL_STALE_CRON = '0 4 * * *';
// Orgs one definer call lists, and batches one run walks. The list holds only orgs with a stale deal that has no step yet, so an org handled
// tonight is not in it tomorrow: past this many orgs in one night the rest are reached the next night.
const STALE_ORGS_BATCH = 200;
const STALE_MAX_BATCHES = 50;

const STALE_ACTOR = { type: 'system' as const, component: 'crm.deal_stale' };

// One pass: every org with an open deal that could be stale, in org id order, runs crm.next_step.raise in its own system context. Returns the
// orgs it ran in and the steps raised.
export async function raiseCrmNextSteps(deps: { runtime: Runtime; workerDb: Db }): Promise<{ orgs: number; raised: number }> {
  let after: string | null = null;
  let orgs = 0;
  let raised = 0;
  for (let batch = 0; batch < STALE_MAX_BATCHES; batch++) {
    // The keyset paging below relies on the order, so it is asked for here and not left to what the function happens to return.
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.deal_stale_orgs(${after}::uuid, ${STALE_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        // An app that is off for the org (ADR-0053) has nothing to do here: no call, no refusal row, no line in the log.
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        raised += (await deps.runtime.execute<{ raised: number; closed: number }>('crm.next_step.raise', {}, { actor: STALE_ACTOR, orgId: row.org_id })).raised;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-deal-stale] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < STALE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, raised };
}

const DY_STALE_TRIAGE_ORGS_BATCH = 200;
const DY_STALE_TRIAGE_MAX_BATCHES = 50;
const DY_STALE_TRIAGE_ORG_CHUNKS_MAX = 20;
const DY_STALE_TRIAGE_CHUNK_SIZE = 50;
const DY_STALE_TRIAGE_ACTOR = { type: 'system' as const, component: 'crm.dy_stale_triage' };

// Dy AI CSKH & Sales Slice 2 (#13463): walks active CRM-enabled orgs with open deals past their
// configurable dy_stale_followup_days threshold (default 5, independent of #2381 deal_next_step)
// via ludy_crm.dy_stale_deal_orgs. Preflights with read-only `crm.dy_cskh.stale_deals_pending`
// so already-triaged orgs write zero `audit_event` rows, and loops up to DY_STALE_TRIAGE_ORG_CHUNKS_MAX
// chunks per org so large backlogs (> 50 stale deals) converge promptly via Runtime.execute().
export async function sweepDyStaleDealTriage(
  deps: { runtime: Runtime; workerDb: Db },
): Promise<{ orgs: number; triaged: number }> {
  let after: string | null = null;
  let orgs = 0;
  let triaged = 0;
  for (let batch = 0; batch < DY_STALE_TRIAGE_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.dy_stale_deal_orgs(${after}::uuid, ${DY_STALE_TRIAGE_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const preflight = await deps.runtime.query<{ pending: boolean }>(
          'crm.dy_cskh.stale_deals_pending',
          {},
          { actor: DY_STALE_TRIAGE_ACTOR, orgId: row.org_id },
        );
        if (!preflight.pending) continue;
        let orgTriaged = 0;
        for (let chunk = 0; chunk < DY_STALE_TRIAGE_ORG_CHUNKS_MAX; chunk++) {
          const done = await deps.runtime.execute<{ triagedCount: number }>(
            'crm.dy_cskh.stale_deals_triage',
            {},
            { actor: DY_STALE_TRIAGE_ACTOR, orgId: row.org_id },
          );
          orgTriaged += done.triagedCount;
          if (done.triagedCount < DY_STALE_TRIAGE_CHUNK_SIZE) break;
        }
        if (orgTriaged > 0) {
          triaged += orgTriaged;
          orgs += 1;
        }
      } catch (error) {
        if (moduleOffOf(error)) continue;
        console.warn(
          `[crm-dy-stale-triage] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < DY_STALE_TRIAGE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, triaged };
}

const LEAD_SCORE_DECAY_MAX_BATCHES = 50;
const LEAD_SCORE_DECAY_ORG_CHUNKS_MAX = 20;
const LEAD_SCORE_DECAY_ACTOR = { type: 'system' as const, component: 'crm.lead_scoring' };

// Nightly lead-score recency decay sweep (#13109, Wave J2): walks active CRM-enabled orgs that hold stale or
// un-decayed lead score snapshots via ludy_crm.lead_score_decay_orgs and recomputes scores inside each org's
// system context. Never writes outside Runtime.execute(); logs carry org prefixes and counts only.
export async function sweepCrmLeadScoreDecay(
  deps: { runtime: Runtime; workerDb: Db },
): Promise<{ orgs: number; recomputed: number }> {
  const sweepStartedAt = new Date().toISOString();
  let after: string | null = null;
  let orgs = 0;
  let recomputed = 0;
  for (let batch = 0; batch < LEAD_SCORE_DECAY_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.lead_score_decay_orgs(${after}::uuid, ${LEAD_SCORE_DECAY_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        for (let chunk = 0; chunk < LEAD_SCORE_DECAY_ORG_CHUNKS_MAX; chunk++) {
          const done = await deps.runtime.execute<{ recomputed: number }>(
            'crm.lead_scoring.recompute',
            { onlyStaleBefore: sweepStartedAt },
            { actor: LEAD_SCORE_DECAY_ACTOR, orgId: row.org_id },
          );
          recomputed += done.recomputed;
          if (done.recomputed < LEAD_SCORE_RECOMPUTE_BATCH_MAX) break;
        }
        orgs += 1;
      } catch (error) {
        if (moduleOffOf(error)) continue;
        console.warn(
          `[crm-lead-score-decay] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < LEAD_SCORE_DECAY_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, recomputed };
}

// Dy's brief before a customer booking (#6512): every 15 minutes the worker prepares the confirmed bookings with a known contact that start within 18 hours, in the orgs that turned it on, once per
// start time. The definer lists the orgs; each org's pass runs as system commands and queries (crm.booking_prep.*), which hold every rule (the switch, the booking still confirmed and unmoved, once).
// A missed tick needs no catch-up: the next one finds what is due. Dy's words are one model call per booking with an open deal, through the AI budget meter (feature crm.meeting_brief); with no model,
// no budget, a failing call or words the checks refuse, the booking is stored with the facts alone and is not asked again. No customer message is read or sent to the model, and logs carry ids and codes only.
export const CRM_BOOKING_PREP_CRON = '*/15 * * * *';
const PREP_ORGS_BATCH = 100;
const PREP_MAX_BATCHES = 20;
const PREP_ACTOR = { type: 'system' as const, component: 'crm.booking_prep' };
// A booking this process asked the model about is not asked again for this long, whatever became of the store (a store that keeps failing never meters a second call). Per process: the
// session advisory lock the cron handler in worker.ts takes keeps two worker processes from sweeping at once, and the stored result (once per start time) keeps a late second ask harmless.
const PREP_ASK_AGAIN_MS = 2 * 3_600_000;
// `inflight`: the model call or the store of it is still running in this process, so another sweep leaves the booking to it.
const askedAt = new Map<string, { at: number; inflight: boolean }>();

export interface BookingPrepDeps {
  runtime: Runtime;
  workerDb: Db;
  // The model that writes the words; null runs without AI (every booking is prepared as facts alone).
  reader: Pick<InboxReader, 'meetingBrief'> | null;
  // The AI budget meter (#2382) the call counts against, as the system.
  meter: AiMeter | null;
}

// Dy's words for one booking, or null: no model, no open deal, the budget spent, a failed call or words the checks refused. Never throws.
async function wordBookingPrep(deps: BookingPrepDeps, orgId: string, source: BookingPrepSource): Promise<{ summary: string; points: string[] } | null> {
  if (!deps.reader || !deps.meter || !source.brief) return null;
  // The brief is written from the deal facts alone: no customer message reaches the model.
  const facts: MeetingBriefFacts = { ...source.brief, messages: [] };
  const reader = deps.reader;
  const meter = deps.meter;
  try {
    const result = await withAiScope({ orgId, meter }, () => reader.meetingBrief(facts));
    if (result.kind === 'none') {
      console.warn(`[crm-booking-prep] words refused: ${result.code}`);
      return null;
    }
    const { summary, points } = result.brief;
    // The table's own net (a summary of at most 600 characters, 2 to 3 points of at most 300): words that do not fit are not stored.
    if (summary.length > 600 || points.length < 2 || points.length > 3 || points.some((p) => p.length > 300)) return null;
    return { summary, points };
  } catch (error: unknown) {
    console.warn('[crm-booking-prep] words failed', error instanceof AiBudgetExhaustedError ? 'budget' : error instanceof Error ? error.name : 'error');
    return null;
  }
}

// One pass: every org with the switch on and a booking to prepare, in org id order. Returns the orgs it ran in and the bookings it stored.
export async function sweepBookingPrep(deps: BookingPrepDeps): Promise<{ orgs: number; prepared: number }> {
  let after: string | null = null;
  let orgs = 0;
  let prepared = 0;
  for (const [key, ask] of askedAt) if (!ask.inflight && Date.now() - ask.at >= PREP_ASK_AGAIN_MS) askedAt.delete(key);
  for (let batch = 0; batch < PREP_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.booking_prep_orgs(${after}::uuid, ${PREP_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      const options = { actor: PREP_ACTOR, orgId: row.org_id };
      try {
        // An app that is off for the org (ADR-0053) has nothing to do here.
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const due = await deps.runtime.query<BookingPrepDue[]>('crm.booking_prep.due', {}, options);
        for (const booking of due) {
          try {
            const source = await deps.runtime.query<BookingPrepSource | null>('crm.booking_prep.source', { bookingId: booking.bookingId, startsAt: booking.startsAt }, options);
            if (!source) continue;
            // A contact nobody knows yet has nothing to prepare: no model call, and the booking is marked so it is not looked at again.
            const askKey = `${booking.bookingId}:${booking.startsAt}`;
            const before = askedAt.get(askKey);
            // Another sweep of this process is asking for this booking right now: it keeps the words it pays for.
            if (before?.inflight) continue;
            const ask = source.known && before === undefined;
            if (source.known && before === undefined) askedAt.set(askKey, { at: Date.now(), inflight: true });
            const words = ask ? await wordBookingPrep(deps, row.org_id, source) : null;
            const store = (w: typeof words) =>
              deps.runtime.execute<{ stored: boolean }>('crm.booking_prep.store', { bookingId: booking.bookingId, startsAt: booking.startsAt, partyId: source.partyId, known: source.known, words: w }, options);
            let stored: { stored: boolean };
            try {
              try {
                stored = await store(words);
              } catch (error) {
                if (words === null) throw error;
                // Words the store would not take are not asked for again: the booking is stored with the facts alone.
                console.warn(`[crm-booking-prep] store with words failed, storing the facts alone: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
                stored = await store(null);
              }
            } finally {
              if (ask) askedAt.set(askKey, { at: Date.now(), inflight: false });
            }
            if (stored.stored) prepared += 1;
          } catch (error) {
            console.warn(`[crm-booking-prep] booking ${booking.bookingId.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
          }
        }
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-booking-prep] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < PREP_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, prepared };
}

// Dy's words are cleared once the booking has ended or been cancelled (#6556): the orgs with an ended booking that still holds words are listed by a worker-only definer, whatever the switch says now, and the system command
// crm.booking_prep.clear_ended clears them per org. Returns the orgs it ran in and the bookings it cleared.
export async function sweepBookingPrepEnded(deps: Pick<BookingPrepDeps, 'runtime' | 'workerDb'>): Promise<{ orgs: number; cleared: number }> {
  let after: string | null = null;
  let orgs = 0;
  let cleared = 0;
  for (let batch = 0; batch < PREP_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.booking_prep_ended_orgs(${after}::uuid, ${PREP_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        cleared += (await deps.runtime.execute<{ cleared: number }>('crm.booking_prep.clear_ended', {}, { actor: PREP_ACTOR, orgId: row.org_id })).cleared;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-booking-prep] clear org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < PREP_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, cleared };
}

// GHN shipment tracking poll (#8176): every 2 hours between 07:00 and 21:00 Vietnam time (Asia/Ho_Chi_Minh).
// Bounded per org and per pass; stops on final statuses (delivered/returned/cancelled/lost); backs off on HTTP 429;
// never holds a DB transaction across the GHN HTTP call; never moves stock or posts COD.
export const CRM_SHIPMENT_TRACK_CRON = '0 7,9,11,13,15,17,19,21 * * *';
const TRACK_ORGS_BATCH = 50;
const TRACK_MAX_BATCHES = 10;
const TRACK_PER_ORG = 25;
const TRACK_PER_PASS_MAX = 200;
const TRACK_ACTOR = { type: 'system' as const, component: 'crm.order.shipment_track' };

export interface ShipmentTrackDeps {
  runtime: Runtime;
  workerDb: Db;
  broker: CredentialBroker | null;
  ghn?: ShippingCarrierAdapter | null;
  carriers?: Readonly<Partial<Record<ShippingCarrierId, ShippingCarrierAdapter | null>>> | null;
}

export async function sweepShipmentTracking(deps: ShipmentTrackDeps): Promise<{ orgs: number; polled: number; changed: number }> {
  const adapters: Partial<Record<ShippingCarrierId, ShippingCarrierAdapter | null>> = {
    ...(deps.ghn ? { ghn: deps.ghn } : {}),
    ...deps.carriers,
  };
  const hasAnyAdapter = Object.values(adapters).some(Boolean);
  if (!deps.broker || !hasAnyAdapter) return { orgs: 0, polled: 0, changed: 0 };
  let after: string | null = null;
  let orgs = 0;
  let polled = 0;
  let changed = 0;
  for (let batch = 0; batch < TRACK_MAX_BATCHES && polled < TRACK_PER_PASS_MAX; batch += 1) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.shipment_track_orgs(${after}::uuid, ${TRACK_ORGS_BATCH}::int) ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      if (polled >= TRACK_PER_PASS_MAX) break;
      const options = { actor: TRACK_ACTOR, orgId: row.org_id };
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const remaining = TRACK_PER_PASS_MAX - polled;
        const due = await deps.runtime.query<OrderShipmentTrackTarget[]>(
          'crm.order.shipments_due_track',
          { limit: Math.min(TRACK_PER_ORG, remaining) },
          options,
        );
        if (due.length === 0) continue;
        orgs += 1;
        const tokens = new Map<string, string | null>();
        const rateLimitedCarriers = new Set<ShippingCarrierId>();
        for (const item of due) {
          if (polled >= TRACK_PER_PASS_MAX) break;
          if (rateLimitedCarriers.has(item.carrier)) continue;
          const adapter = adapters[item.carrier] ?? null;
          if (!adapter) continue;
          polled += 1;
          let token = tokens.get(item.channelConnectionId);
          if (token === undefined) {
            try {
              const sealed = await deps.runtime.query<SealedChannelCredential>(
                'kernel.channel.credential',
                { connectionId: item.channelConnectionId },
                options,
              );
              token = deps.broker.open(
                { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
                { orgId: row.org_id, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
              );
            } catch (error) {
              token = null;
              console.warn(`[crm-shipment-track] cred org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : 'CREDENTIAL_ERROR');
            }
            tokens.set(item.channelConnectionId, token);
          }
          if (!token) {
            const credErr = item.carrier === 'ghn' ? 'GHN_CREDENTIAL_ERROR' : 'CARRIER_CREDENTIAL_ERROR';
            await deps.runtime.execute(
              'crm.order.shipment_track_record',
              { shipmentId: item.shipmentId, outcome: 'failed', errorCode: credErr },
              options,
            );
            continue;
          }
          const detail = await adapter.getOrderDetail({
            token,
            shopId: item.shopId,
            orderCode: item.trackingCode,
          });
          if (detail.kind === 'ok') {
            const res = await deps.runtime.execute<{ updated: boolean; changed: boolean }>(
              'crm.order.shipment_track_record',
              {
                shipmentId: item.shipmentId,
                outcome: 'ok',
                status: detail.status,
                statusAt: detail.updatedAt,
                actualFeeVnd: detail.actualFeeVnd,
                codCollectedVnd: detail.codCollectedVnd,
              },
              options,
            );
            if (res.changed) changed += 1;
          } else if (detail.kind === 'rate_limited') {
            await deps.runtime.execute(
              'crm.order.shipment_track_record',
              {
                shipmentId: item.shipmentId,
                outcome: 'rate_limited',
                retryAfterSeconds: detail.retryAfterSeconds,
                errorCode: detail.code,
              },
              options,
            );
            // Isolate rate-limiting per carrier within the org so another carrier keeps polling cleanly.
            rateLimitedCarriers.add(item.carrier);
          } else if (detail.kind === 'unmapped') {
            await deps.runtime.execute(
              'crm.order.shipment_track_record',
              { shipmentId: item.shipmentId, outcome: 'unmapped', errorCode: detail.code },
              options,
            );
          } else {
            await deps.runtime.execute(
              'crm.order.shipment_track_record',
              { shipmentId: item.shipmentId, outcome: 'failed', errorCode: detail.code },
              options,
            );
          }
        }
      } catch (error) {
        console.warn(`[crm-shipment-track] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < TRACK_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, polled, changed };
}

const DY_BUNDLE_EXPIRE_ACTOR = { type: 'system' as const, component: 'crm.dy_bundle' };

/** Daily TTL expiry pass marking stale pending Dy action bundles as 'expired' across CRM orgs (#9313). */
export async function sweepExpiredDyBundles(deps: { runtime: Runtime; workerDb: Db }): Promise<{ orgs: number; expired: number }> {
  let after: string | null = null;
  let orgs = 0;
  let expired = 0;
  for (;;) {
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.dy_bundle_expired_orgs(${after}::uuid, ${SWEEP_ORGS}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ expired: number }>('crm.dy_bundle.expire', {}, { actor: DY_BUNDLE_EXPIRE_ACTOR, orgId: row.org_id });
        expired += done.expired;
        orgs += 1;
      } catch (error) {
        console.warn(`[crm-dy-bundle-expire] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < SWEEP_ORGS || !last) break;
    after = last.org_id;
  }
  return { orgs, expired };
}

// Scheduled B2B company enrichment sweep and stale run recovery (#9546): every 30 minutes, settles stale
// queued/running batch scans as failed ('unavailable') and queues due weekly/biweekly scans via R2 command.
export const CRM_ENRICHMENT_SWEEP_CRON = '*/30 * * * *';
const ENRICHMENT_SWEEP_MAX_BATCHES = 20;
const ENRICHMENT_SWEEP_ACTOR = { type: 'system' as const, component: 'crm.enrichment.sweep' };

export async function sweepCrmEnrichmentBatches(
  deps: { runtime: Runtime; workerDb: Db },
  now = new Date(),
): Promise<{ staleSettled: number; prunedRuns: number; scrubbedEntries: number; started: number }> {
  const queuedBefore = new Date(now.getTime() - ENRICHMENT_BATCH_STALE_QUEUED_MINUTES * 60_000);
  const runningBefore = new Date(now.getTime() - ENRICHMENT_BATCH_STALE_RUNNING_MINUTES * 60_000);
  const resultsBefore = new Date(now.getTime() - ENRICHMENT_BATCH_RESULTS_RETENTION_DAYS * 86_400_000);
  let staleSettled = 0;
  let staleAfter: string | null = null;

  for (let batch = 0; batch < ENRICHMENT_SWEEP_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.enrichment_stale_runs(${queuedBefore}::timestamptz, ${runningBefore}::timestamptz, ${staleAfter}::uuid, ${ENRICHMENT_BATCH_SWEEP_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const res = await deps.runtime.execute<{ settled: number }>('crm.enrichment.batch_scan.settle_stale', {}, { actor: ENRICHMENT_SWEEP_ACTOR, orgId: row.org_id });
        staleSettled += res.settled;
      } catch (error) {
        console.warn(`[crm-enrichment-stale] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < ENRICHMENT_BATCH_SWEEP_ORGS_BATCH || !last) break;
    staleAfter = last.org_id;
  }

  let prunedRuns = 0;
  let scrubbedEntries = 0;
  let pruneAfter: string | null = null;
  for (let batch = 0; batch < ENRICHMENT_SWEEP_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.enrichment_prune_orgs(${resultsBefore}::timestamptz, ${pruneAfter}::uuid, ${ENRICHMENT_BATCH_SWEEP_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const res = await deps.runtime.execute<{ prunedRuns: number; scrubbedEntries: number }>(
          'crm.enrichment.batch_scan.prune_results',
          {},
          { actor: ENRICHMENT_SWEEP_ACTOR, orgId: row.org_id },
        );
        prunedRuns += res.prunedRuns;
        scrubbedEntries += res.scrubbedEntries;
      } catch (error) {
        console.warn(`[crm-enrichment-prune] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < ENRICHMENT_BATCH_SWEEP_ORGS_BATCH || !last) break;
    pruneAfter = last.org_id;
  }

  let started = 0;
  let dueAfter: string | null = null;
  for (let batch = 0; batch < ENRICHMENT_SWEEP_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.enrichment_due_schedules(${now}::timestamptz, ${dueAfter}::uuid, ${ENRICHMENT_BATCH_SWEEP_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        await deps.runtime.execute(
          'crm.enrichment.batch_scan.start',
          { limit: ENRICHMENT_BATCH_MAX_COMPANIES, includeMst: true, includeWebsite: true, triggerKind: 'scheduled' },
          { actor: ENRICHMENT_SWEEP_ACTOR, orgId: row.org_id },
        );
        started += 1;
      } catch (error) {
        if (error instanceof DomainError && (error.code === 'ENRICHMENT_RUN_ALREADY_ACTIVE' || error.code === 'ENRICHMENT_SCHEDULE_NOT_DUE')) continue;
        console.warn(`[crm-enrichment-sweep] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
      }
    }
    const last = rows.at(-1);
    if (rows.length < ENRICHMENT_BATCH_SWEEP_ORGS_BATCH || !last) break;
    dueAfter = last.org_id;
  }

  return { staleSettled, prunedRuns, scrubbedEntries, started };
}

// Wake-driven Dy pre-meeting brief drafts (#9751): stages verified pre-meeting briefs ahead of upcoming confirmed
// customer bookings (15m..18h, reusing booking_prep words when present) and org-visible CRM-linked meetings (15m..24h)
// for orgs that opted into booking_prep_on (#6512), strictly outside DB transactions, idempotently, and zero-cost-gated.
const PRE_BRIEF_ACTOR = { type: 'system' as const, component: 'crm.pre_meeting_brief' };
const PRE_BRIEF_ORGS_BATCH = 100;
const PRE_BRIEF_MAX_BATCHES = 20;
const PRE_BRIEF_ASK_MIN_MS = 2 * 3_600_000;
const PRE_BRIEF_ASK_MAX_MS = 26 * 3_600_000;
// Hold each attempted target until its start time (bounded at 26h) so a failing stage never meters a second AI call.
const preBriefAskedUntil = new Map<string, { until: number; inflight: boolean }>();

async function wordPreMeetingBrief(
  deps: BookingPrepDeps,
  orgId: string,
  source: PreMeetingBriefSource,
): Promise<{ summary: string; points: string[] } | null> {
  if (!deps.reader || !deps.meter || !source.meetingBriefInput) return null;
  const facts: MeetingBriefFacts = { ...source.meetingBriefInput, messages: [] };
  const reader = deps.reader;
  const meter = deps.meter;
  try {
    const result = await withAiScope({ orgId, meter }, () => reader.meetingBrief(facts));
    if (result.kind === 'none') {
      console.warn(`[crm-pre-meeting-brief] words refused: ${result.code}`);
      return null;
    }
    const { summary, points } = result.brief;
    if (summary.length < 1 || summary.length > 600 || points.length < 1 || points.length > 3 || points.some((p) => p.length < 1 || p.length > 300)) {
      return null;
    }
    return { summary, points };
  } catch (error: unknown) {
    console.warn(
      '[crm-pre-meeting-brief] words failed',
      error instanceof AiBudgetExhaustedError ? 'budget' : error instanceof Error ? error.name : 'error',
    );
    return null;
  }
}

export async function sweepPreMeetingBriefs(
  deps: BookingPrepDeps,
  now = new Date(),
): Promise<{ orgs: number; staged: number }> {
  const nowMs = now.getTime();
  const from = new Date(nowMs + PRE_MEETING_BRIEF_MIN_MINUTES * 60_000);
  const bookingTo = new Date(nowMs + PRE_MEETING_BRIEF_BOOKING_LEAD_HOURS * 3_600_000);
  const to = new Date(nowMs + PRE_MEETING_BRIEF_LEAD_HOURS * 3_600_000);
  for (const [key, ask] of preBriefAskedUntil) {
    if (!ask.inflight && nowMs >= ask.until) preBriefAskedUntil.delete(key);
  }

  // Collect candidate orgs across confirmed bookings (opted in via booking_prep_on) and upcoming org-visible CRM-linked meetings.
  const orgSet = new Set<string>();
  let bookingAfter: string | null = null;
  for (let batch = 0; batch < PRE_BRIEF_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.pre_meeting_brief_booking_orgs(${from}::timestamptz, ${bookingTo}::timestamptz, ${bookingAfter}::uuid, ${PRE_BRIEF_ORGS_BATCH}::int)
      ORDER BY org_id`.execute(deps.workerDb);
    for (const r of rows) orgSet.add(r.org_id);
    const last = rows.at(-1);
    if (rows.length < PRE_BRIEF_ORGS_BATCH || !last) break;
    bookingAfter = last.org_id;
  }

  if (deps.runtime.installed('meetings')) {
    let meetingAfter: string | null = null;
    for (let batch = 0; batch < PRE_BRIEF_MAX_BATCHES; batch++) {
      const { rows } = await sql<{ org_id: string }>`
        SELECT org_id
        FROM ludy_meetings.pre_meeting_brief_orgs(${from}::timestamptz, ${to}::timestamptz, ${meetingAfter}::uuid, ${PRE_BRIEF_ORGS_BATCH}::int)
        ORDER BY org_id`.execute(deps.workerDb);
      for (const r of rows) orgSet.add(r.org_id);
      const last = rows.at(-1);
      if (rows.length < PRE_BRIEF_ORGS_BATCH || !last) break;
      meetingAfter = last.org_id;
    }
  }

  const orgIds = [...orgSet].sort();
  let orgs = 0;
  let staged = 0;
  for (const orgId of orgIds) {
    const options = { actor: PRE_BRIEF_ACTOR, orgId };
    try {
      if (!(await deps.runtime.appOn(orgId, 'crm'))) continue;
      const due = await deps.runtime.query<PreMeetingBriefDueTarget[]>(
        'crm.pre_meeting_brief.due',
        { now: now.toISOString() },
        options,
      );
      for (const target of due) {
        try {
          // Phase 1 (short read tx): zero-cost gate & fact assembly.
          const source = await deps.runtime.query<PreMeetingBriefSource | null>(
            'crm.pre_meeting_brief.source',
            {
              targetKind: target.targetKind,
              targetId: target.targetId,
              targetStartsAt: target.targetStartsAt,
              partyId: target.partyId,
              dealId: target.dealId,
              now: now.toISOString(),
            },
            options,
          );
          if (!source) continue;

          // Phase 2 (strictly outside any DB tx): build deterministic fallback first, reuse booking_prep AI words if present, else optional metered Dy words.
          const fallback = buildFallbackPreMeetingBrief(source);
          const askKey = `${orgId}:${target.targetKind}:${target.targetId}:${target.targetStartsAt}`;
          const before = preBriefAskedUntil.get(askKey);
          if (before?.inflight) continue;

          const parsedTargetMs = Date.parse(target.targetStartsAt);
          const holdUntil = Math.min(
            nowMs + PRE_BRIEF_ASK_MAX_MS,
            Math.max(nowMs + PRE_BRIEF_ASK_MIN_MS, Number.isFinite(parsedTargetMs) ? parsedTargetMs : nowMs + PRE_BRIEF_ASK_MIN_MS),
          );

          let aiWords: { summary: string; points: string[] } | null = source.existingAiWords;
          const canAskAi = Boolean(
            !source.skipAi && !aiWords && deps.reader && deps.meter && source.meetingBriefInput && before === undefined,
          );
          if (canAskAi) {
            preBriefAskedUntil.set(askKey, { until: holdUntil, inflight: true });
          }
          try {
            if (canAskAi) {
              aiWords = await wordPreMeetingBrief(deps, orgId, source);
            }
            const origin = aiWords ? ('ai' as const) : ('fallback' as const);
            const summary = aiWords ? aiWords.summary : fallback.summary;
            // Ensure quiet-customer risk is always highlighted even when AI wrote the main points.
            const points = aiWords
              ? source.facts.quietCustomerAlert && aiWords.points.length < 4
                ? [...aiWords.points, fallback.points[0]!]
                : aiWords.points
              : fallback.points;

            // Phase 3 (short write tx): idempotent stage commit via Runtime.execute().
            const res = await deps.runtime.execute<{ staged: boolean; id: string | null }>(
              'crm.pre_meeting_brief.stage',
              {
                targetKind: source.targetKind,
                targetId: source.targetId,
                targetStartsAt: source.targetStartsAt,
                partyId: source.partyId,
                dealId: source.dealId,
                origin,
                summary,
                points,
                facts: source.facts,
                quietDays: source.quietDays,
                quietThresholdDays: source.quietThresholdDays,
              },
              options,
            );
            if (res.staged) staged += 1;
          } finally {
            if (canAskAi) preBriefAskedUntil.set(askKey, { until: holdUntil, inflight: false });
          }
        } catch (error) {
          console.warn(
            `[crm-pre-meeting-brief] target ${target.targetId.slice(0, 8)}`,
            error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
          );
        }
      }
      orgs += 1;
    } catch (error) {
      console.warn(
        `[crm-pre-meeting-brief] org ${orgId.slice(0, 8)}`,
        error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
      );
    }
  }
  return { orgs, staged };
}

export async function sweepPreMeetingBriefsExpired(
  deps: Pick<BookingPrepDeps, 'runtime' | 'workerDb'>,
  now = new Date(),
): Promise<{ orgs: number; expired: number }> {
  let after: string | null = null;
  let orgs = 0;
  let expired = 0;
  for (let batch = 0; batch < PRE_BRIEF_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.pre_meeting_brief_expired_orgs(${now}::timestamptz, ${after}::uuid, ${PRE_BRIEF_ORGS_BATCH}::int)
      ORDER BY org_id`.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const out = await deps.runtime.execute<{ expired: number; scrubbed: number }>(
          'crm.pre_meeting_brief.expire',
          {},
          { actor: PRE_BRIEF_ACTOR, orgId: row.org_id },
        );
        expired += out.expired + out.scrubbed;
        orgs += 1;
      } catch (error) {
        console.warn(
          `[crm-pre-meeting-brief-expire] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < PRE_BRIEF_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, expired };
}

// Daily CRM recurring retainer auto-renewal sweep (#12304, Wave E2): 07:30 Vietnam time (after finance recurring sales at 07:00).
// Deterministically opens due renewal deals via `crm.retainer.open_cycle`, optionally asks Dy for lead-in/closing wording
// outside any DB transaction (with 100% deterministic AI-off fallback), and files a human-approved proposal in Inbox.
export const CRM_RETAINER_RENEWAL_CRON = '30 7 * * *';
const RETAINER_ORGS_BATCH = 100;
const RETAINER_MAX_BATCHES = 20;
const RETAINER_ASK_COOLDOWN_MS = 24 * 3_600_000;
const RETAINER_SWEEP_ACTOR = { type: 'system' as const, component: 'crm.retainer' };
// Hold each attempted cycle for 24h so a transient failure never meters a second AI call for the same renewal cycle.
const retainerAskedUntil = new Map<string, number>();

export interface RetainerRenewalDeps {
  runtime: Runtime;
  workerDb: Db;
  retainerRenewalWriter: Pick<InboxReader, 'retainerRenewalWords'> | null;
  meter: AiMeter | null;
}

async function wordRetainerRenewal(
  deps: RetainerRenewalDeps,
  orgId: string,
  cycleId: string,
  item: RetainerDueSweepItem,
): Promise<RetainerRenewalWords | null> {
  if (!item.aiWordsAllowed || !deps.retainerRenewalWriter || !deps.meter) return null;
  const nowMs = Date.now();
  const key = `${orgId}:${cycleId}`;
  const until = retainerAskedUntil.get(key);
  if (until !== undefined && until > nowMs) return null;
  if (retainerAskedUntil.size > 2000) {
    for (const [k, exp] of retainerAskedUntil) {
      if (exp <= nowMs) retainerAskedUntil.delete(k);
    }
  }
  retainerAskedUntil.set(key, nowMs + RETAINER_ASK_COOLDOWN_MS);
  const writer = deps.retainerRenewalWriter;
  const meter = deps.meter;
  try {
    const names = [item.partyName, item.orgName].filter((n) => n.trim() !== '');
    const result = await withAiScope({ orgId, meter }, () =>
      writer.retainerRenewalWords({ cadence: item.cadence }, names),
    );
    if (result.kind === 'none') {
      console.warn(`[crm-retainer-renewal] words refused: ${result.code}`);
      return null;
    }
    return result.words;
  } catch (error: unknown) {
    console.warn(
      '[crm-retainer-renewal] words failed',
      error instanceof AiBudgetExhaustedError ? 'budget' : error instanceof Error ? error.name : 'error',
    );
    return null;
  }
}

export async function sweepCrmRetainerRenewals(
  deps: RetainerRenewalDeps,
): Promise<{ orgs: number; cyclesOpened: number; proposalsFiled: number }> {
  let after: string | null = null;
  let orgs = 0;
  let cyclesOpened = 0;
  let proposalsFiled = 0;
  for (let batch = 0; batch < RETAINER_MAX_BATCHES; batch += 1) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_crm.retainer_due_orgs(${after}::uuid, ${RETAINER_ORGS_BATCH}::int)
      ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      const options = { actor: RETAINER_SWEEP_ACTOR, orgId: row.org_id };
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const items = await deps.runtime.query<RetainerDueSweepItem[]>('crm.retainer.due_for_sweep', {}, options);
        if (items.length === 0) continue;
        orgs += 1;
        for (const item of items) {
          try {
            let cycleId = item.existingCycleId;
            let renewalDealId = item.existingRenewalDealId;
            let renewalDate = item.renewalDate;
            if (!cycleId || !renewalDealId) {
              const opened = await deps.runtime.execute<RetainerOpenCycleResult>(
                'crm.retainer.open_cycle',
                {
                  retainerId: item.retainerId,
                  dueDate: item.renewalDate,
                  expectedVersion: item.retainerVersion,
                  skipProposal: item.lines.length === 0,
                },
                options,
              );
              cycleId = opened.cycleId;
              renewalDealId = opened.renewalDealId;
              renewalDate = opened.renewalDate;
              if (opened.opened) cyclesOpened += 1;
            }
            // Skip filing an unapprovable zero-amount quote proposal; the renewal deal stays open for manual pricing.
            if (item.lines.length === 0) continue;
            const words = await wordRetainerRenewal(deps, row.org_id, cycleId, item);
            const draft = buildRetainerRenewalCheckin(
              {
                contactName: item.partyName,
                retainerTitle: item.title,
                cadence: item.cadence,
                renewalDate,
                total: item.total,
                currency: item.currency,
              },
              words,
            );
            const aiOrigin = draft.aiWords ? 'ai' : 'deterministic';
            await deps.runtime.execute<{ proposalId: string }>(
              'kernel.proposal.request_system',
              {
                command: 'crm.retainer.renewal_approve',
                input: {
                  retainerId: item.retainerId,
                  cycleId,
                  renewalDealId,
                  partyId: item.partyId,
                  cadence: item.cadence,
                  renewalDate,
                  currency: item.currency,
                  validUntil: item.validUntil,
                  lines: item.lines,
                  checkinDraft: draft.text,
                  aiOrigin,
                },
              },
              options,
            );
            proposalsFiled += 1;
          } catch (error) {
            if (error instanceof DomainError && error.code === 'PROPOSAL_ALREADY_EXISTS') continue;
            console.warn(
              `[crm-retainer-renewal] retainer ${item.retainerId.slice(0, 8)}`,
              error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
            );
          }
        }
      } catch (error) {
        if (moduleOffOf(error)) continue;
        console.warn(
          `[crm-retainer-renewal] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < RETAINER_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, cyclesOpened, proposalsFiled };
}

// Booking deposit hold expiry sweep (#12388, Wave F2): every 5 minutes, lists active CRM-enabled orgs with
// expired pending deposit holds via worker-only ludy_crm.booking_deposit_hold_orgs and runs crm.booking.expire_deposits
// in each org's system context to release held slots. Never expires staged 'proposed' matches; zero network/AI egress.
export const CRM_BOOKING_DEPOSIT_EXPIRE_CRON = '*/5 * * * *';
const DEPOSIT_EXPIRE_ORGS_BATCH = 200;
const DEPOSIT_EXPIRE_MAX_BATCHES = 20;
const DEPOSIT_EXPIRE_ACTOR = { type: 'system' as const, component: 'crm.booking_deposit_expire' };

export async function sweepBookingDepositExpiry(
  deps: { runtime: Runtime; workerDb: Db },
  now = new Date(),
): Promise<{ orgs: number; expired: number }> {
  let after: string | null = null;
  let orgs = 0;
  let expired = 0;
  for (let batch = 0; batch < DEPOSIT_EXPIRE_MAX_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id FROM ludy_crm.booking_deposit_hold_orgs(${now}::timestamptz, ${after}::uuid, ${DEPOSIT_EXPIRE_ORGS_BATCH}::int) ORDER BY org_id
    `.execute(deps.workerDb);
    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'crm'))) continue;
        const done = await deps.runtime.execute<{ expired: number }>(
          'crm.booking.expire_deposits',
          {},
          { actor: DEPOSIT_EXPIRE_ACTOR, orgId: row.org_id },
        );
        expired += done.expired;
        orgs += 1;
      } catch (error) {
        if (moduleOffOf(error)) continue;
        console.warn(
          `[crm-booking-deposit-expire] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < DEPOSIT_EXPIRE_ORGS_BATCH || !last) break;
    after = last.org_id;
  }
  return { orgs, expired };
}
