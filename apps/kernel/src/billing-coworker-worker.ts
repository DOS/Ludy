// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep and immediate notification reconciler for commercial coworker entitlements (#12738 Slice 1D,
// docs/plan/ludy-cloud-billing-entitlements.md Section 4.5).
// Active ONLY when BILLING_ENTITLEMENTS_URL is configured; mutates strictly on result.kind === 'fresh'.
import { sql } from 'kysely';
import { ORG_COWORKER_KEYS, type Db, type OrgCoworkerKey } from '@ludy/db';
import { PAID_COWORKER_KEYS, type CoworkerBillingSnapshotPort } from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';

export const BILLING_COWORKER_RECONCILE_SWEEP_MS = 5 * 60_000;
export const BILLING_COWORKER_RECONCILE_BATCH_SIZE = 100;
export const BILLING_COWORKER_RECONCILE_MAX_ORGS_PER_PASS = 500;

const VALID_COWORKER_KEYS: ReadonlySet<string> = new Set<string>(ORG_COWORKER_KEYS);
const BILLING_COWORKER_ACTOR = { type: 'system' as const, component: 'kernel.billing_coworker_reconcile' };

export interface ReconcileOrgCoworkersResult {
  readonly status: 'reconciled' | 'skipped' | 'noop';
  readonly activated: number;
  readonly entitled: number;
  readonly revoked: number;
  readonly unchanged: number;
}

export async function reconcileOrgCoworkers(deps: {
  orgId: string;
  runtime: Runtime;
  billingSnapshot: CoworkerBillingSnapshotPort;
}): Promise<ReconcileOrgCoworkersResult> {
  const snap = await deps.billingSnapshot(deps.orgId);
  // Strictly mutate ONLY on fresh snapshots (never stale, unavailable, or self_host).
  if (snap.kind !== 'fresh') {
    return { status: 'skipped', activated: 0, entitled: 0, revoked: 0, unchanged: 0 };
  }
  const byKey = new Map<OrgCoworkerKey, boolean>();
  // Reconcile only PAID_COWORKER_KEYS (finance, sales, marketing): gm (Vy) is included across all plans and
  // provisioned by the #7278 sweep with its own 7-day age guard, so commercial reconciliation never creates or revokes gm.
  for (const paidKey of PAID_COWORKER_KEYS) {
    byKey.set(paidKey, false);
  }
  for (const item of snap.snapshot.coworkers) {
    if (!VALID_COWORKER_KEYS.has(item.key)) continue;
    const key = item.key as OrgCoworkerKey;
    if (!PAID_COWORKER_KEYS.has(key)) continue;
    byKey.set(key, item.active);
  }
  const coworkers: Array<{ coworkerKey: OrgCoworkerKey; active: boolean }> = [];
  for (const [coworkerKey, active] of byKey) {
    coworkers.push({ coworkerKey, active });
  }
  if (coworkers.length === 0) {
    return { status: 'noop', activated: 0, entitled: 0, revoked: 0, unchanged: 0 };
  }
  // Read-only diff pre-check so unchanged orgs skip kernel.coworker.entitlement.reconcile (zero no-op audit_event rows).
  const currentState = await deps.runtime.query<{
    rows: Array<{
      coworkerKey: OrgCoworkerKey;
      status: string;
      billingEntitled: boolean;
      billingDisabled: boolean;
      hasExternalAgent: boolean;
      removalPending: boolean;
    }>;
  }>('kernel.coworker.entitlement.reconcile_state', {}, { actor: BILLING_COWORKER_ACTOR, orgId: deps.orgId });
  const existingByKey = new Map(currentState.rows.map((r) => [r.coworkerKey, r]));
  let needsWrite = false;
  for (const { coworkerKey, active } of coworkers) {
    const existing = existingByKey.get(coworkerKey);
    if (active) {
      if (!existing) {
        needsWrite = true;
        break;
      }
      if ((existing.status === 'disabled' && existing.billingDisabled) || !existing.billingEntitled || existing.billingDisabled) {
        needsWrite = true;
        break;
      }
    } else if (existing) {
      const wasActive = existing.status === 'active';
      const nextRemovalPending = existing.hasExternalAgent || wasActive ? true : existing.removalPending;
      const nextBillingDisabled = wasActive ? true : existing.billingDisabled;
      if (
        existing.billingEntitled !== false ||
        existing.status !== 'disabled' ||
        existing.billingDisabled !== nextBillingDisabled ||
        existing.removalPending !== nextRemovalPending
      ) {
        needsWrite = true;
        break;
      }
    }
  }
  if (!needsWrite) {
    return { status: 'noop', activated: 0, entitled: 0, revoked: 0, unchanged: coworkers.length };
  }
  const res = await deps.runtime.execute<{
    activated: number;
    entitled: number;
    revoked: number;
    unchanged: number;
  }>(
    'kernel.coworker.entitlement.reconcile',
    { coworkers },
    { actor: BILLING_COWORKER_ACTOR, orgId: deps.orgId },
  );
  return {
    status: 'reconciled',
    activated: res.activated,
    entitled: res.entitled,
    revoked: res.revoked,
    unchanged: res.unchanged,
  };
}

export interface BillingCoworkerReconcileCursor {
  afterOrg: string | null;
}

export interface BillingCoworkerSweepResult {
  orgsChecked: number;
  reconciled: number;
  skipped: number;
  failed: number;
  activated: number;
  entitled: number;
  revoked: number;
}

export async function sweepBillingCoworkerReconciliation(deps: {
  workerDb: Db;
  runtime: Runtime;
  billingSnapshot: CoworkerBillingSnapshotPort;
  cursor?: BillingCoworkerReconcileCursor;
  maxOrgsPerPass?: number;
  serializeOrg?: <T>(orgId: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<BillingCoworkerSweepResult> {
  const cursor = deps.cursor ?? { afterOrg: null };
  const maxOrgs = deps.maxOrgsPerPass ?? BILLING_COWORKER_RECONCILE_MAX_ORGS_PER_PASS;
  const runSerialized = deps.serializeOrg ?? (<T>(_orgId: string, fn: () => Promise<T>) => fn());
  const result: BillingCoworkerSweepResult = {
    orgsChecked: 0,
    reconciled: 0,
    skipped: 0,
    failed: 0,
    activated: 0,
    entitled: 0,
    revoked: 0,
  };

  while (result.orgsChecked < maxOrgs) {
    const remaining = maxOrgs - result.orgsChecked;
    const limit = Math.min(BILLING_COWORKER_RECONCILE_BATCH_SIZE, remaining);
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id FROM ludy_kernel.billing_coworker_reconcile_orgs(${cursor.afterOrg}::uuid, ${limit}::int)
    `.execute(deps.workerDb);

    if (rows.length === 0) {
      cursor.afterOrg = null;
      break;
    }

    for (const row of rows) {
      cursor.afterOrg = row.org_id;
      result.orgsChecked += 1;
      try {
        const outcome = await runSerialized(row.org_id, () =>
          reconcileOrgCoworkers({
            orgId: row.org_id,
            runtime: deps.runtime,
            billingSnapshot: deps.billingSnapshot,
          }),
        );
        if (outcome.status === 'reconciled') {
          result.reconciled += 1;
          result.activated += outcome.activated;
          result.entitled += outcome.entitled;
          result.revoked += outcome.revoked;
        } else {
          result.skipped += 1;
        }
      } catch (error) {
        result.failed += 1;
        console.warn(
          `[billing-coworker-reconcile] org ${row.org_id.slice(0, 8)} failed`,
          error instanceof Error ? error.name : 'unknown',
        );
      }
    }

    if (rows.length < limit) {
      cursor.afterOrg = null;
      break;
    }
  }

  return result;
}
