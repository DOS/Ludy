// SPDX-License-Identifier: AGPL-3.0-only
// Per-org Uy Autopilot sweep runner (#13209, Wave K4):
// - Enqueued once per eligible org by the hourly ads sweep (stately job with org-scoped singletonKey).
// - Runs `ads.autopilot.due` (fast exit if no active policy and no open action), then executes
//   `ads.autopilot.run` (100% deterministic stop-loss, lower-first rebalance, and escalation).
// - For each newly created action (bounded to 10 per sweep), attaches a concise Vietnamese note:
//   uses metered Uy commentary (`AdsAutopilotNoteWriter`) inside `withAiScope` when AI is configured
//   and within budget, or falls back immediately to `buildDeterministicAutopilotNote` when AI is off,
//   over budget, or refused. Never calls ad platforms directly (manage changes run via the ads manage queue).
import {
  AiBudgetExhaustedError,
  buildDeterministicAutopilotNote,
  withAiScope,
  type AdsAutopilotNoteInput,
  type AdsAutopilotNoteWriter,
  type AiMeter,
} from '@ludy/agent';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { jobKey } from './job-keys.ts';
import { QUEUES } from './jobs-schema.ts';

const SYSTEM = { type: 'system' as const, component: 'ads.autopilot' };

export const ADS_AUTOPILOT_RETRY_LIMIT = 3;
export const ADS_AUTOPILOT_NOTES_PER_SWEEP = 10;

export interface AdsAutopilotJob {
  orgId: string;
}

export interface AdsAutopilotQueueSender {
  send(
    name: string,
    data: AdsAutopilotJob,
    options: { singletonKey: string; retryLimit: number; retryDelay: number; retryBackoff: boolean },
  ): Promise<string | null>;
}

export async function enqueueAdsAutopilotOrgs(boss: AdsAutopilotQueueSender, orgIds: Iterable<string>): Promise<number> {
  let queued = 0;
  for (const orgId of new Set(orgIds)) {
    const id = await boss.send(
      QUEUES.adsAutopilot,
      { orgId },
      {
        singletonKey: jobKey(orgId, QUEUES.adsAutopilot, 'sweep'),
        retryLimit: ADS_AUTOPILOT_RETRY_LIMIT,
        retryDelay: 30,
        retryBackoff: true,
      },
    );
    if (id !== null) queued++;
  }
  return queued;
}

export interface AdsAutopilotRunDeps {
  runtime: Runtime;
  noteWriter?: Pick<AdsAutopilotNoteWriter, 'comment'> | null;
  meter?: AiMeter | null;
}

interface AdsAutopilotDueResult {
  activeCount: number;
  openActionCount: number;
}

interface AdsAutopilotRunNoteCandidate {
  actionId: string;
  adAccountId: string;
  actionKind: AdsAutopilotNoteInput['actionKind'];
  reasonCode: AdsAutopilotNoteInput['reasonCode'];
  spendDelta: string;
  currency: string;
  metricsSnapshot: Record<string, unknown>;
}

interface AdsAutopilotRunResult {
  policiesExpired: number;
  policiesEvaluated: number;
  actionsCreated: number;
  actionsReconciled: number;
  queuedChangeIds: string[];
  noteCandidates: AdsAutopilotRunNoteCandidate[];
}

export interface AdsAutopilotSweepTally {
  skipped: boolean;
  policiesExpired: number;
  policiesEvaluated: number;
  actionsCreated: number;
  actionsReconciled: number;
  queuedChanges: number;
  notesAttached: number;
}

const passing = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'RETRY' || error.code === 'OVERLOADED' || error.code === 'INTERNAL');

async function resolveAutopilotNote(
  deps: Pick<AdsAutopilotRunDeps, 'noteWriter' | 'meter'>,
  orgId: string,
  candidate: AdsAutopilotRunNoteCandidate,
): Promise<string> {
  const input: AdsAutopilotNoteInput = {
    actionKind: candidate.actionKind,
    reasonCode: candidate.reasonCode,
    spendDelta: candidate.spendDelta,
    currency: candidate.currency,
    metricsSnapshot: candidate.metricsSnapshot,
  };
  const fallback = buildDeterministicAutopilotNote(input);
  if (!deps.noteWriter || !deps.meter) return fallback;
  try {
    const checked = await withAiScope({ orgId, meter: deps.meter }, () => deps.noteWriter!.comment(input));
    return checked.kind === 'ok' ? checked.note : fallback;
  } catch (error) {
    if (error instanceof AiBudgetExhaustedError) return fallback;
    console.warn(`[ads-autopilot] ${orgId}: note fallback for action ${candidate.actionId} (${error instanceof Error ? error.name : 'error'})`);
    return fallback;
  }
}

export async function runAdsAutopilotForOrg(deps: AdsAutopilotRunDeps, orgId: string): Promise<AdsAutopilotSweepTally> {
  const options = { actor: SYSTEM, orgId };
  const empty: AdsAutopilotSweepTally = {
    skipped: true,
    policiesExpired: 0,
    policiesEvaluated: 0,
    actionsCreated: 0,
    actionsReconciled: 0,
    queuedChanges: 0,
    notesAttached: 0,
  };

  let due: AdsAutopilotDueResult;
  try {
    due = await deps.runtime.query<AdsAutopilotDueResult>('ads.autopilot.due', {}, options);
  } catch (error) {
    if (error instanceof DomainError && !passing(error)) {
      console.warn(`[ads-autopilot] ${orgId}: ads.autopilot.due refused (${error.code})`);
      return empty;
    }
    throw error;
  }
  if (due.activeCount === 0 && due.openActionCount === 0) return empty;

  let ran: AdsAutopilotRunResult;
  try {
    ran = await deps.runtime.execute<AdsAutopilotRunResult>('ads.autopilot.run', {}, options);
  } catch (error) {
    if (error instanceof DomainError && !passing(error)) {
      console.warn(`[ads-autopilot] ${orgId}: ads.autopilot.run refused (${error.code})`);
      return empty;
    }
    throw error;
  }

  let notesAttached = 0;
  for (const candidate of ran.noteCandidates.slice(0, ADS_AUTOPILOT_NOTES_PER_SWEEP)) {
    const aiNote = await resolveAutopilotNote(deps, orgId, candidate);
    try {
      const attached = await deps.runtime.execute<{ attached: boolean }>(
        'ads.autopilot.note_attach',
        { actionId: candidate.actionId, aiNote },
        options,
      );
      if (attached.attached) notesAttached++;
    } catch (error) {
      if (error instanceof DomainError && !passing(error)) continue;
      console.warn(`[ads-autopilot] ${orgId}: failed attaching note to action ${candidate.actionId} (${error instanceof Error ? error.name : 'error'})`);
    }
  }

  return {
    skipped: false,
    policiesExpired: ran.policiesExpired,
    policiesEvaluated: ran.policiesEvaluated,
    actionsCreated: ran.actionsCreated,
    actionsReconciled: ran.actionsReconciled,
    queuedChanges: ran.queuedChangeIds.length,
    notesAttached,
  };
}
