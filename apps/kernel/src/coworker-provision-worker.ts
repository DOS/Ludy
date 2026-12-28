// SPDX-License-Identifier: AGPL-3.0-only
// The worker's part of org provisioning (issue #7278, docs/plan/ludy-cloud-dos-claw.md "Provisioning & Entitlements"): every few minutes it
// lists the orgs that need their default Vy made at the agent gateway (a new org with no `gm` entitlement row, or an active row with no agent
// id yet) and the orgs whose disabled `gm` entitlement still holds an agent id to end, asks the gateway through the provisioning port, and
// records the answer with the system command kernel.coworker.provision.record in the org's own context. A gateway create is idempotent (one live
// agent per org), so a retry after a failure, or after the record was lost, never makes a second agent. The port is the no-op one when
// AGENT_GATEWAY_URL is unset, and then startWorker() does not run this sweep at all. A failing org never stops the others, but an answer that
// says the gateway itself cannot serve (rejected credentials, no payment, the app's cap or owner, rate limit, outage) ends the pass, so one
// bad day does not turn into a request per org per tick. Logs carry org prefixes and codes only, never a name, an agent id, or a grant id.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  ExternalAgentHttpError,
  ExternalAgentNotConfiguredError,
  ExternalAgentValidationError,
  type AgentProvisioningPort,
  type ProvisionableCoworkerKey,
} from '@ludy/agent';
import type { Db } from '@ludy/db';
import { MCP_WAKE_PROVIDER } from '@ludy/kernel';
import { mcpWakeUrlProblem } from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { assertWakeHostPublic, type WakeResolve } from './mcp-wake-setup.ts';

export const COWORKER_PROVISION_SWEEP_CRON = '*/5 * * * *';
// A pass that hangs is expired after ten minutes, so the next tick is not held behind it.
export const COWORKER_PROVISION_SWEEP_EXPIRE_SECONDS = 600;
// An org without a `gm` row is provisioned only while it is this young: an older org gets its agent when its owner sets the entitlement (the gateway bills the app's account).
export const COWORKER_PROVISION_RECENT_DAYS = 7;
// Orgs one pass handles at most (the gateway answers 30 calls a minute per app); the rest wait for the next tick.
export const COWORKER_PROVISION_ORGS_PER_PASS = 20;
// Hand-off queue entries one pass tries at most (#7291): the agents of orgs whose purge deleted the entitlement row; they share the gateway's call budget with the orgs above.
export const COWORKER_AGENT_END_PER_PASS = 10;
// An org (or a queue entry) that has failed this many tries (about two hours of backoff) is logged once as stuck, so an operator sees it (docs/runbooks/org-offboarding.md).
export const COWORKER_STUCK_AFTER = 6;
// Pace per gateway HTTP call (L6, #7295, #7289): the gateway enforces 30 provisioning calls per minute per app.
// Provision makes 1 call (POST); remove and agent-end make up to 2 (GET + DELETE). At 3.0s per call weight,
// the background sweep uses at most 20 calls/min, reserving 10 calls/min of headroom for interactive 1-click toggles.
export const COWORKER_PROVISION_CALL_GAP_MS = 3_000;
// Upper bound on the in-memory stuck-logged set (L3, #7295): per-org retry state moved to Postgres in #7659,
// and bounding this set prevents stale entries (orgs resolved or purged out of band) from growing unboundedly.
export const COWORKER_STUCK_LOGGED_MAX = 1_000;
// The display names the gateway gives each provisioned coworker role.
const COWORKER_DISPLAY_NAMES: Record<ProvisionableCoworkerKey, string> = {
  gm: 'Vy',
  finance: 'Ly',
  sales: 'Dy',
  marketing: 'Uy',
};

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function markStuckLogged(backoff: CoworkerProvisionBackoff, id: string, maxEntries = COWORKER_STUCK_LOGGED_MAX): boolean {
  if (backoff.stuckLogged.has(id)) return false;
  while (backoff.stuckLogged.size >= maxEntries) {
    const oldest = backoff.stuckLogged.values().next().value;
    if (oldest === undefined) break;
    backoff.stuckLogged.delete(oldest);
  }
  backoff.stuckLogged.add(id);
  return true;
}

const ACTOR = { type: 'system' as const, component: 'kernel.coworker_provision' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAKE_SECRET_MIN_LEN = 16;
const WAKE_SECRET_MAX_LEN = 256;

function isValidProvisionWakeSecret(secret: string): boolean {
  if (secret.length < WAKE_SECRET_MIN_LEN || secret.length > WAKE_SECRET_MAX_LEN) return false;
  for (let i = 0; i < secret.length; i += 1) {
    const code = secret.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

// Optional zero-touch wake auto-registration (#13531, #7289 follow-through).
// Validates wakeUrl (shape + public DNS) and wakeSecret, seals the secret with CredentialBroker before it ever
// reaches kernel commands or SQL, and calls worker-only kernel.coworker.provision.bind_wake (which never overwrites
// an existing owner-configured wake target). Any failure is logged by safe code only and never bricks agent provisioning.
async function bindProvisionedWakeTarget(deps: {
  runtime: Runtime;
  broker?: CredentialBroker | null | undefined;
  wakeResolve?: WakeResolve | undefined;
  orgId: string;
  coworkerKey: ProvisionableCoworkerKey;
  grantId: string | null;
  wakeUrl: string | null | undefined;
  wakeSecret: string | null | undefined;
}): Promise<boolean> {
  if (!deps.broker || deps.broker.id === 'none') return false;
  if (!deps.grantId || !deps.wakeUrl || !deps.wakeSecret) return false;
  if (!UUID_RE.test(deps.grantId)) {
    console.warn(`[coworker-provision] org ${deps.orgId.slice(0, 8)} ${deps.coworkerKey} bind-wake invalid_grant_id`);
    return false;
  }
  const normalizedGrantId = deps.grantId.toLowerCase();
  if (mcpWakeUrlProblem(deps.wakeUrl) !== null || !isValidProvisionWakeSecret(deps.wakeSecret)) {
    console.warn(`[coworker-provision] org ${deps.orgId.slice(0, 8)} ${deps.coworkerKey} bind-wake invalid_wake_target`);
    return false;
  }
  try {
    await assertWakeHostPublic(deps.wakeUrl, deps.wakeResolve);
    const sealed = deps.broker.seal(deps.wakeSecret, {
      orgId: deps.orgId,
      provider: MCP_WAKE_PROVIDER,
      externalAccountId: normalizedGrantId,
    });
    const hint = `whk_${randomBytes(4).toString('hex')}`;
    const result = await deps.runtime.execute<{ grantId: string; bound: boolean }>(
      'kernel.coworker.provision.bind_wake',
      {
        coworkerKey: deps.coworkerKey,
        grantId: normalizedGrantId,
        url: deps.wakeUrl,
        credential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          hint,
        },
      },
      { actor: ACTOR, orgId: deps.orgId },
    );
    return result.bound === true;
  } catch (error) {
    console.warn(`[coworker-provision] org ${deps.orgId.slice(0, 8)} ${deps.coworkerKey} bind-wake`, codeOf(error));
    return false;
  }
}

// The code is gateway-supplied text, so only [A-Za-z0-9_.-] is logged (no CR or LF can forge a log line), cut to 64 characters.
const logSafe = (code: string): string => code.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);

const codeOf = (error: unknown): string =>
  logSafe(error instanceof ExternalAgentHttpError ? (error.errorCode ?? `http_${error.status}`) : error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');

// An answer that is about the gateway or the app, not the org: more orgs would only meet the same one.
function stopsThePass(error: unknown): boolean {
  if (error instanceof ExternalAgentNotConfiguredError) return true;
  // A network failure, a timeout or any other error that is not an answer about one org (a refused name, a rejected record) is about the gateway: the pass ends.
  if (!(error instanceof ExternalAgentHttpError)) return !(error instanceof ExternalAgentValidationError) && !(error instanceof DomainError);
  return error.status === 401 || error.status === 402 || error.status === 403 || error.status === 429 || error.status >= 500 || error.errorCode === 'app_not_provisionable' || error.errorCode === 'provision_limit_reached';
}

// Retry backoff. An org that failed waits 5 minutes, then 10, 20 ... up to an hour before its next try; the count and the next try time are kept in the database
// (ludy_kernel.coworker_provision_retry, written by worker-only definers, #7659), so a restart keeps every wait and the due list never returns an org that waits, whatever
// the number of stuck orgs: they cannot starve ready ones. A success clears the org. A pass the gateway stopped makes the whole sweep wait the same way, kept in memory
// (a restart starts clean, which is fine: the sweep is idempotent).
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const backoffMs = (failures: number): number => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);

export interface CoworkerProvisionBackoff {
  gateway: { failures: number; retryAt: number };
  // Orgs and queue entries already logged as stuck by this worker, so the log fires once when the count first reaches the threshold even if the write of an earlier try was lost.
  stuckLogged: Set<string>;
}

export function createCoworkerProvisionBackoff(): CoworkerProvisionBackoff {
  return { gateway: { failures: 0, retryAt: 0 }, stuckLogged: new Set() };
}

// Writes a role's retry state. A failing write is only logged: it must not end the pass or hide the answer already counted (the next due list simply lists the role again).
async function recordRetry(workerDb: Db, orgId: string, coworkerKey: ProvisionableCoworkerKey, blame: boolean): Promise<number | null> {
  try {
    const { rows } = await sql<{ failures: number }>`SELECT ludy_kernel.coworker_provision_retry_fail_role(${orgId}::uuid, ${coworkerKey}::text, ${blame}) AS failures`.execute(workerDb);
    return rows[0]?.failures ?? null;
  } catch (error) {
    console.warn(`[coworker-provision] org ${orgId.slice(0, 8)} ${coworkerKey} retry state`, codeOf(error));
    return null;
  }
}

// A success clears the role's retry state. A failing clear is only logged (it must not turn a success into a counted failure); a stale row only delays the role's next listing, never its handling.
// Answers whether the role had a retry row, that is whether it had failed before.
async function clearRetry(workerDb: Db, orgId: string, coworkerKey: ProvisionableCoworkerKey): Promise<boolean> {
  try {
    const { rows } = await sql<{ cleared: boolean }>`SELECT ludy_kernel.coworker_provision_retry_clear_role(${orgId}::uuid, ${coworkerKey}::text) AS cleared`.execute(workerDb);
    return rows[0]?.cleared === true;
  } catch (error) {
    console.warn(`[coworker-provision] org ${orgId.slice(0, 8)} ${coworkerKey} retry state`, codeOf(error));
    return false;
  }
}

// Tells the org's owners and admins (#7660, #7289) that the sweep keeps failing for a role, or takes that role's notice back once it succeeded. A failing notice is only logged: the sweep's own work is done.
async function noticeStuck(
  runtime: Runtime,
  orgId: string,
  input:
    | { state: 'stuck'; action: 'provision' | 'remove'; coworkerKey: ProvisionableCoworkerKey }
    | { state: 'recovered'; coworkerKey: ProvisionableCoworkerKey },
): Promise<void> {
  try {
    await runtime.execute('kernel.coworker.provision.notify', input, { actor: ACTOR, orgId });
  } catch (error) {
    console.warn(`[coworker-provision] org ${orgId.slice(0, 8)} ${input.coworkerKey} notice`, codeOf(error));
  }
}

export interface CoworkerProvisionPass {
  provisioned: number;
  removed: number;
  // Agents of purged orgs ended from the hand-off queue.
  ended: number;
  failed: number;
  stopped: boolean;
  // True when the pass did not run because the gateway is still in its backoff wait.
  waiting?: boolean;
}

export async function sweepCoworkerProvisioning(deps: {
  runtime: Runtime;
  workerDb: Db;
  port: AgentProvisioningPort;
  broker?: CredentialBroker | null | undefined;
  wakeResolve?: WakeResolve | undefined;
  backoff?: CoworkerProvisionBackoff;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  callGapMs?: number;
}): Promise<CoworkerProvisionPass> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const callGapMs = deps.callGapMs ?? COWORKER_PROVISION_CALL_GAP_MS;
  const backoff = deps.backoff ?? createCoworkerProvisionBackoff();
  const pass: CoworkerProvisionPass = { provisioned: 0, removed: 0, ended: 0, failed: 0, stopped: false };
  if (backoff.gateway.retryAt > now()) return { ...pass, waiting: true };
  // Shared pacer across both the due list and the hand-off queue (L6, #7295): zero delay before the first call,
  // then at least weight * callGapMs between gateway calls (weight 1 for POST, weight 2 for GET + DELETE).
  let nextGatewayCallAt = 0;
  const waitForGatewayTurn = async (): Promise<void> => {
    if (callGapMs <= 0) return;
    const waitMs = nextGatewayCallAt - now();
    if (waitMs > 0) await sleep(waitMs);
  };
  const reserveGatewaySlot = (weight: 1 | 2): void => {
    if (callGapMs <= 0) return;
    nextGatewayCallAt = now() + weight * callGapMs;
  };
  // The due list holds only orgs that do not wait out a backoff, oldest wait first, so the pass handles the first COWORKER_PROVISION_ORGS_PER_PASS of it.
  const { rows: ready } = await sql<{ org_id: string; coworker_key: ProvisionableCoworkerKey; action: string; external_agent_id: string | null }>`
    SELECT org_id, coworker_key, action, external_agent_id FROM ludy_kernel.coworker_provision_due_roles(${COWORKER_PROVISION_RECENT_DAYS}::int, ${COWORKER_PROVISION_ORGS_PER_PASS}::int)`.execute(deps.workerDb);
  let gatewayFailed = false;
  for (const row of ready) {
    const stuckKey = row.coworker_key === 'gm' ? row.org_id : `${row.org_id}:${row.coworker_key}`;
    // True only while awaiting the gateway port: any error before (pre-check) or after (record step) is local to this role and never stops the pass.
    let callingGateway = false;
    try {
      if (row.action === 'provision' || row.action === 'reconcile_grant') {
        await waitForGatewayTurn();
        if (row.action === 'reconcile_grant' && row.external_agent_id) {
          const stillDue = await deps.runtime.query<{ due: boolean }>(
            'kernel.coworker.provision.reconcile_due',
            { coworkerKey: row.coworker_key, externalAgentId: row.external_agent_id },
            { actor: ACTOR, orgId: row.org_id },
          );
          if (!stillDue.due) {
            if (await clearRetry(deps.workerDb, row.org_id, row.coworker_key)) await noticeStuck(deps.runtime, row.org_id, { state: 'recovered', coworkerKey: row.coworker_key });
            backoff.stuckLogged.delete(stuckKey);
            continue;
          }
        }
        reserveGatewaySlot(1);
        callingGateway = true;
        const made = await deps.port.provisionOrgDefault({
          orgId: row.org_id,
          coworkerKey: row.coworker_key,
          displayName: COWORKER_DISPLAY_NAMES[row.coworker_key],
        });
        callingGateway = false;
        if (row.action === 'reconcile_grant' && made.externalGrantId === null) {
          // If the gateway replaced the booting agent with a new agent id (even before minting a grant), compare-and-set to the new id so it is tracked.
          if (row.external_agent_id && made.externalAgentId !== row.external_agent_id) {
            await deps.runtime.execute(
              'kernel.coworker.provision.record',
              {
                coworkerKey: row.coworker_key,
                outcome: 'provisioned',
                externalAgentId: made.externalAgentId,
                expectedAgentId: row.external_agent_id,
              },
              { actor: ACTOR, orgId: row.org_id },
            );
          }
          // If an admin disabled this role while the reconcile POST was in flight, ensure removal_pending = true so any created agent is cleaned up; otherwise defer without blaming the role.
          await deps.runtime.execute(
            'kernel.coworker.provision.record',
            { coworkerKey: row.coworker_key, outcome: 'ambiguous_provision' },
            { actor: ACTOR, orgId: row.org_id },
          );
          await recordRetry(deps.workerDb, row.org_id, row.coworker_key, false);
          continue;
        }
        const recorded = await deps.runtime.execute<{ recorded: boolean }>(
          'kernel.coworker.provision.record',
          {
            coworkerKey: row.coworker_key,
            outcome: 'provisioned',
            externalAgentId: made.externalAgentId,
            ...(made.externalGrantId !== null ? { externalGrantId: made.externalGrantId } : {}),
            ...(row.action === 'reconcile_grant' && row.external_agent_id ? { expectedAgentId: row.external_agent_id } : {}),
          },
          { actor: ACTOR, orgId: row.org_id },
        );
        if (row.action === 'reconcile_grant' && !recorded.recorded) {
          // Stored agent_id did not match the gateway's answer: defer without clearing retry so we do not spin every tick.
          await recordRetry(deps.workerDb, row.org_id, row.coworker_key, false);
          continue;
        }
        if (recorded.recorded && made.externalGrantId && made.wakeUrl && made.wakeSecret) {
          await bindProvisionedWakeTarget({
            runtime: deps.runtime,
            broker: deps.broker,
            wakeResolve: deps.wakeResolve,
            orgId: row.org_id,
            coworkerKey: row.coworker_key,
            grantId: made.externalGrantId,
            wakeUrl: made.wakeUrl,
            wakeSecret: made.wakeSecret,
          });
        }
        pass.provisioned += 1;
      } else if (row.action === 'remove') {
        // Wait for the pacing slot before re-reading the row (L1 + L6, #7295) so the re-read happens right before DELETE,
        // and only reserve the next slot if the removal is still due.
        await waitForGatewayTurn();
        const stillDue = await deps.runtime.query<{ due: boolean }>(
          'kernel.coworker.provision.removal_due',
          { coworkerKey: row.coworker_key, externalAgentId: row.external_agent_id },
          { actor: ACTOR, orgId: row.org_id },
        );
        if (!stillDue.due) {
          if (await clearRetry(deps.workerDb, row.org_id, row.coworker_key)) await noticeStuck(deps.runtime, row.org_id, { state: 'recovered', coworkerKey: row.coworker_key });
          backoff.stuckLogged.delete(stuckKey);
          continue;
        }
        // The port ends the agent the gateway lists for the org and role, never the stored id; the record clears the row (or resets an active row pointing at the deleted agent).
        reserveGatewaySlot(2);
        callingGateway = true;
        const removed = await deps.port.setEntitlement({
          orgId: row.org_id,
          coworkerKey: row.coworker_key,
          status: 'disabled',
          ...(row.external_agent_id ? { externalAgentId: row.external_agent_id } : {}),
        });
        callingGateway = false;
        await deps.runtime.execute(
          'kernel.coworker.provision.record',
          {
            coworkerKey: row.coworker_key,
            outcome: 'removed',
            externalAgentId: row.external_agent_id,
            removedAgentId: removed.removedAgentId ?? row.external_agent_id,
            resetActiveIfDeleted: true,
          },
          { actor: ACTOR, orgId: row.org_id },
        );
        pass.removed += 1;
      }
      // A role that had failed and now succeeded: its stuck notice, if it was told, goes.
      if (await clearRetry(deps.workerDb, row.org_id, row.coworker_key)) await noticeStuck(deps.runtime, row.org_id, { state: 'recovered', coworkerKey: row.coworker_key });
      backoff.stuckLogged.delete(stuckKey);
    } catch (error) {
      pass.failed += 1;
      console.warn(`[coworker-provision] org ${row.org_id.slice(0, 8)} ${row.coworker_key} ${row.action}`, codeOf(error));
      if (callingGateway && row.action !== 'remove') {
        // If an admin disabled this role while our gateway POST (provision or reconcile_grant) was in flight and failed ambiguously, ensure removal_pending = true so the sweep cleans up any agent the gateway may have created.
        await deps.runtime
          .execute('kernel.coworker.provision.record', { coworkerKey: row.coworker_key, outcome: 'ambiguous_provision' }, { actor: ACTOR, orgId: row.org_id })
          .catch(() => {});
      }
      if (callingGateway && stopsThePass(error)) {
        // The answer is about the gateway, not the role: the role is not blamed (no failure counted) but moves back in line, and the whole sweep waits.
        pass.stopped = true;
        gatewayFailed = true;
        await recordRetry(deps.workerDb, row.org_id, row.coworker_key, false);
        break;
      }
      const failures = await recordRetry(deps.workerDb, row.org_id, row.coworker_key, true);
      if (failures !== null && failures >= COWORKER_STUCK_AFTER && markStuckLogged(backoff, stuckKey)) {
        console.error(`[coworker-provision] STUCK ${row.action} org ${row.org_id.slice(0, 8)} ${row.coworker_key} failures ${failures} code`, codeOf(error));
      }
      // The notice is asked for at the sixth failure and every one after it: its key makes a repeat a no-op while it stands, and a notice that could not be written is made on the next failure.
      if (failures !== null && failures >= COWORKER_STUCK_AFTER) {
        const noticeAction = row.action === 'remove' ? 'remove' : 'provision';
        await noticeStuck(deps.runtime, row.org_id, { state: 'stuck', action: noticeAction, coworkerKey: row.coworker_key });
      }
    }
  }
  // The hand-off queue (#7291): the agent ids org_purge moved here before it deleted an org's entitlement row. The purge never called the gateway; this does, through the same port and with the
  // same rule: an entry leaves the queue only when the port answers (it ends the org's live agent, or the gateway lists the stored one as gone), so a failed or unconfirmed try keeps it for the next one.
  if (!gatewayFailed) {
    const queue = await sql<{ org_id: string; id: string; coworker_key: ProvisionableCoworkerKey; external_agent_id: string | null }>`
      SELECT org_id, id, coworker_key, external_agent_id FROM ludy_kernel.coworker_agent_end_due_roles(${COWORKER_AGENT_END_PER_PASS}::int)`.execute(deps.workerDb);
    for (const entry of queue.rows) {
      try {
        await waitForGatewayTurn();
        reserveGatewaySlot(2);
        await deps.port.setEntitlement({
          orgId: entry.org_id,
          coworkerKey: entry.coworker_key,
          status: 'disabled',
          ...(entry.external_agent_id ? { externalAgentId: entry.external_agent_id } : {}),
        });
      } catch (error) {
        pass.failed += 1;
        console.warn(`[coworker-provision] org ${entry.org_id.slice(0, 8)} agent-end`, codeOf(error));
        if (stopsThePass(error)) {
          // About the gateway, not the entry: no failure is counted, but the entry moves back in line so one entry the gateway answers badly for never stops every pass.
          await sql`SELECT ludy_kernel.coworker_agent_end_defer(${entry.org_id}::uuid, ${entry.id}::uuid)`.execute(deps.workerDb);
          pass.stopped = true;
          gatewayFailed = true;
          break;
        }
        const { rows } = await sql<{ failures: number }>`SELECT ludy_kernel.coworker_agent_end_fail(${entry.org_id}::uuid, ${entry.id}::uuid) AS failures`.execute(deps.workerDb);
        const endFailures = rows[0]?.failures ?? 0;
        if (endFailures >= COWORKER_STUCK_AFTER && markStuckLogged(backoff, entry.id)) {
          console.error(`[coworker-provision] STUCK agent-end org ${entry.org_id.slice(0, 8)} failures ${endFailures} code`, codeOf(error));
        }
        continue;
      }
      await sql`SELECT ludy_kernel.coworker_agent_end_clear(${entry.org_id}::uuid, ${entry.id}::uuid)`.execute(deps.workerDb);
      backoff.stuckLogged.delete(entry.id);
      pass.ended += 1;
    }
  }
  if (gatewayFailed) {
    const failures = backoff.gateway.failures + 1;
    backoff.gateway = { failures, retryAt: now() + backoffMs(failures) };
  } else {
    backoff.gateway = { failures: 0, retryAt: 0 };
  }
  return pass;
}
