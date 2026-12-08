// SPDX-License-Identifier: AGPL-3.0-only
// The worker's part of org provisioning (issue #7278, docs/plan/ludy-cloud-dos-claw.md "Provisioning & Entitlements"): every few minutes it
// lists the orgs that need their default Vy made at the agent gateway (a new org with no `gm` entitlement row, or an active row with no agent
// id yet) and the orgs whose disabled `gm` entitlement still holds an agent id to end, asks the gateway through the provisioning port, and
// records the answer with the system command kernel.coworker.provision.record in the org's own context. A gateway create is idempotent (one live
// agent per org), so a retry after a failure, or after the record was lost, never makes a second agent. The port is the no-op one when
// AGENT_GATEWAY_URL is unset, and then startWorker() does not run this sweep at all. A failing org never stops the others, but an answer that
// says the gateway itself cannot serve (rejected credentials, no payment, the app's cap or owner, rate limit, outage) ends the pass, so one
// bad day does not turn into a request per org per tick. Logs carry org prefixes and codes only, never a name or an agent id.
import { sql } from 'kysely';
import { ExternalAgentHttpError, ExternalAgentNotConfiguredError, type AgentProvisioningPort } from '@ludy/agent';
import type { Db } from '@ludy/db';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';

export const COWORKER_PROVISION_SWEEP_CRON = '*/5 * * * *';
// A pass that hangs is expired after ten minutes, so the next tick is not held behind it.
export const COWORKER_PROVISION_SWEEP_EXPIRE_SECONDS = 600;
// An org without a `gm` row is provisioned only while it is this young: an older org gets its agent when its owner sets the entitlement (the gateway bills the app's account).
export const COWORKER_PROVISION_RECENT_DAYS = 7;
// Orgs one pass handles at most (the gateway answers 30 calls a minute per app); the rest wait for the next tick.
export const COWORKER_PROVISION_ORGS_PER_PASS = 20;
// The name the gateway gives the org's assistant.
const DEFAULT_NAME = 'Vy';

const ACTOR = { type: 'system' as const, component: 'kernel.coworker_provision' };

const codeOf = (error: unknown): string =>
  error instanceof ExternalAgentHttpError ? (error.errorCode ?? `http_${error.status}`) : error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';

// An answer that is about the gateway or the app, not the org: more orgs would only meet the same one.
function stopsThePass(error: unknown): boolean {
  if (error instanceof ExternalAgentNotConfiguredError) return true;
  if (!(error instanceof ExternalAgentHttpError)) return false;
  return error.status === 401 || error.status === 402 || error.status === 403 || error.status === 429 || error.status >= 500 || error.errorCode === 'app_not_provisionable' || error.errorCode === 'provision_limit_reached';
}

export interface CoworkerProvisionPass {
  provisioned: number;
  removed: number;
  failed: number;
  stopped: boolean;
}

export async function sweepCoworkerProvisioning(deps: { runtime: Runtime; workerDb: Db; port: AgentProvisioningPort }): Promise<CoworkerProvisionPass> {
  const { rows } = await sql<{ org_id: string; action: string; external_agent_id: string | null }>`
    SELECT org_id, action, external_agent_id FROM ludy_kernel.coworker_provision_due(${COWORKER_PROVISION_RECENT_DAYS}::int, ${COWORKER_PROVISION_ORGS_PER_PASS}::int)`.execute(deps.workerDb);
  const pass: CoworkerProvisionPass = { provisioned: 0, removed: 0, failed: 0, stopped: false };
  for (const row of rows) {
    try {
      if (row.action === 'provision') {
        const made = await deps.port.provisionOrgDefault({ orgId: row.org_id, coworkerKey: 'gm', displayName: DEFAULT_NAME });
        await deps.runtime.execute('kernel.coworker.provision.record', { outcome: 'provisioned', externalAgentId: made.externalAgentId }, { actor: ACTOR, orgId: row.org_id });
        pass.provisioned += 1;
      } else if (row.action === 'remove') {
        await deps.port.setEntitlement({ orgId: row.org_id, coworkerKey: 'gm', status: 'disabled', ...(row.external_agent_id ? { externalAgentId: row.external_agent_id } : {}) });
        await deps.runtime.execute('kernel.coworker.provision.record', { outcome: 'removed' }, { actor: ACTOR, orgId: row.org_id });
        pass.removed += 1;
      }
    } catch (error) {
      pass.failed += 1;
      console.warn(`[coworker-provision] org ${row.org_id.slice(0, 8)} ${row.action}`, codeOf(error));
      if (stopsThePass(error)) {
        pass.stopped = true;
        break;
      }
    }
  }
  return pass;
}
