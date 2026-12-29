// SPDX-License-Identifier: AGPL-3.0-only
// The AI budget meter's side of the database (#2382, ADR-0029 section 7). One ledger and one set of limits, both older
// than the meter: ludy_kernel.org_usage (metric 'ai_cost', one row per model call with its feature, module, agent and
// tokens: ids and counts only, never a prompt, a document's text or an answer) and ludy_kernel.budget_policy (the
// monthly limit of the org, a module or an agent; set by kernel.agent.budget.set, R3, owner only, with a fresh second
// factor). What a budget has spent is ludy_kernel.ai_budget_spent, the one function the agent run gates and this meter
// read, so the numbers cannot disagree. The month is the calendar month in Asia/Ho_Chi_Minh.
//
// The worker (as the system) and the API (as the member who asked) reserve against covering hard-stop budgets under an
// org-scoped advisory transaction lock before a model call begins (@ludy/agent's metered(), through the AiMeter the
// caller's scope carries), release that reservation atomically when recording what the call used, and release it early
// if the call fails without usage (unsettled holds expire after 15 minutes). Nothing else is gated: posting, reading,
// approving, exports and the deterministic checks never ask.
//
// The worker's sweep tells the org's owners and admins once per budget, month and level when a budget crossed its
// warning percentage or 100% (notification kind kernel.ai_budget, one key each), and gives an org with no budget of its
// own the deployment's default.
import { sql, type RawBuilder } from "kysely";
import { z } from "zod";
import type { AiPriceCurrency } from "@ludy/kernel-contract";
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from "@ludy/kernel-runtime";
import { AI_STEP_OUTCOMES, MEMBER_ROLES, type AgentScope, type MemberRole } from "@ludy/db";
import { acquireAdvisoryXactLock, advisoryLockKey } from "./advisory-lock.ts";
import { notifyMembers, ownersAndAdmins } from "./notifications.ts";

export const AI_BUDGET_NOTICE = "kernel.ai_budget";
// The user a budget the deployment's default created names as its setter: nobody.
export const DEPLOYMENT_DEFAULT_SETTER = "00000000-0000-0000-0000-000000000000";

const DECIMAL_MONEY_RE = /^\d{1,12}(\.\d{1,6})?$/;
const BILLING_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface CommercialAiBudget {
  readonly currency: "VND" | "USD";
  readonly billingPeriod: string;
  readonly monthlyCap: string;
  readonly topUpBalance: string;
  readonly topUpDeductedThisPeriod: string;
  readonly topUpExpiresAt: string | null;
  // ISO-8601 timestamp when the snapshot was fetched; used to keep subtracting prior-period overage
  // reported after the snapshot was taken until a newer snapshot reflects the settled topUpBalance.
  readonly snapshotFetchedAt?: string | null | undefined;
}

export type BillingSnapshotForAi =
  | { readonly kind: "self_host" }
  | {
      readonly kind: "fresh";
      readonly snapshot: { readonly aiBudget: CommercialAiBudget };
      readonly fetchedAt?: number | undefined;
    }
  | {
      readonly kind: "stale";
      readonly snapshot: { readonly aiBudget: CommercialAiBudget };
      readonly fetchedAt?: number | undefined;
    }
  | { readonly kind: "unavailable"; readonly reason?: string };

export type BillingSnapshotPort = (
  orgId: string,
) => Promise<BillingSnapshotForAi>;

export const SELF_HOST_BILLING_SNAPSHOT: BillingSnapshotPort = async () => ({
  kind: "self_host",
});

export async function resolveBillingSnapshotSafe(
  port: BillingSnapshotPort | undefined,
  orgId: string,
): Promise<BillingSnapshotForAi> {
  if (!port) return { kind: "self_host" };
  try {
    return await port(orgId);
  } catch {
    return { kind: "unavailable", reason: "port_error" };
  }
}

export function extractCommercialAiBudget(
  result: BillingSnapshotForAi,
): CommercialAiBudget | null {
  if (result.kind !== "fresh" && result.kind !== "stale") return null;
  const budget = result.snapshot.aiBudget;
  if (
    (budget.currency !== "VND" && budget.currency !== "USD") ||
    !BILLING_PERIOD_RE.test(budget.billingPeriod) ||
    !DECIMAL_MONEY_RE.test(budget.monthlyCap) ||
    !DECIMAL_MONEY_RE.test(budget.topUpBalance) ||
    !DECIMAL_MONEY_RE.test(budget.topUpDeductedThisPeriod)
  ) {
    return null;
  }
  const fetchedAtIso =
    typeof result.fetchedAt === "number" && Number.isFinite(result.fetchedAt)
      ? new Date(result.fetchedAt).toISOString()
      : (budget.snapshotFetchedAt ?? null);
  return fetchedAtIso !== null
    ? { ...budget, snapshotFetchedAt: fetchedAtIso }
    : budget;
}

// Single shared Postgres NUMERIC formula for effectiveCommercialCeiling:
//   monthlyCap + GREATEST(0, topUpBalance + effectiveTopUpDeducted - unsettledPriorPeriodOverage)
// Subtracting prior-period ai_overage_event rows that are unreported OR were reported at/after
// snapshotFetchedAt (-30s skew margin) prevents double-spending Top-up credit across a calendar
// month rollover even while other processes hold a cached or stale pre-settlement snapshot.
export function commercialCeilingSql(
  orgIdExpr: RawBuilder<unknown>,
  commercial: CommercialAiBudget,
): RawBuilder<unknown> {
  const fetchedAt = commercial.snapshotFetchedAt ?? null;
  return sql`(
    ${commercial.monthlyCap}::numeric
    + GREATEST(
        0::numeric,
        ${commercial.topUpBalance}::numeric
        + CASE
            WHEN ${commercial.billingPeriod}::text < pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM')
              THEN 0::numeric
            ELSE ${commercial.topUpDeductedThisPeriod}::numeric
          END
        - COALESCE((
            SELECT pg_catalog.sum(e.amount)
            FROM ludy_kernel.ai_overage_event e
            WHERE e.org_id = ${orgIdExpr}
              AND e.billing_period < pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM')
              AND (
                e.reported_at IS NULL
                OR (${fetchedAt}::timestamptz IS NOT NULL AND e.reported_at >= ${fetchedAt}::timestamptz - pg_catalog.make_interval(secs => 30))
              )
          ), 0::numeric)
      )
  )`;
}

const zAmount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/);
const zFeature = z
  .string()
  .max(60)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
const zModule = z
  .string()
  .max(40)
  .regex(/^[a-z][a-z0-9_]*$/);
const zAgentId = z.uuid();
const zId = z.uuid();

export type AiBudgetCheck =
  | { allowed: true; hasOrgBudget: boolean }
  | { allowed: false; scope: AgentScope; retryAt: string };

export type AiBudgetReserve =
  | { allowed: true; reservationId: string }
  | { allowed: false; scope: AgentScope; retryAt: string };

// Acquires the per-org advisory transaction lock for AI budget admission and default-budget seeding.
export async function lockAiBudgetOrg(
  trx: CommandContext["trx"],
  orgId: string,
): Promise<string> {
  await sql`SET LOCAL lock_timeout = '3s'`.execute(trx);
  const { rows } = await sql<{ id: string }>`
    SELECT ${orgId}::uuid::text AS id`.execute(trx);
  const canonicalOrgId = rows[0]?.id;
  if (!canonicalOrgId) {
    throw new Error("ai budget org canonicalization returned no row");
  }
  await acquireAdvisoryXactLock(
    trx,
    advisoryLockKey("ai.budget", canonicalOrgId),
  );
  return canonicalOrgId;
}

// Atomically sweeps expired holds, seeds defaultMonthlyBudget if permitted and missing, checks all covering hard-stop
// policies against spent + reserved + projectedCost, and inserts a 15-minute reservation hold when admitted.
// When commercialBudget is present (fresh or stale BillingSnapshotResult), skips AI_DEFAULT_MONTHLY_BUDGET seeding,
// ignores org-scope budget_policy rows set by DEPLOYMENT_DEFAULT_SETTER, and enforces both owner-configured hard-stop
// policies and effectiveCommercialCeiling = monthlyCap + topUpBalance + topUpDeductedThisPeriod in Postgres NUMERIC.
export async function reserveAiBudget(
  trx: CommandContext["trx"],
  params: {
    orgId: string;
    module: string;
    agentId: string | null;
    actorUserId: string | null;
    feature: string;
    projectedCost: string;
    defaultMonthlyBudget?: string | undefined;
    allowDefaultSeed: boolean;
    commercialBudget?: CommercialAiBudget | null | undefined;
    snapshotKind?: BillingSnapshotForAi["kind"] | undefined;
  },
): Promise<AiBudgetReserve> {
  const canonicalOrgId = await lockAiBudgetOrg(trx, params.orgId);

  await trx
    .deleteFrom("ludy_kernel.ai_budget_reservation")
    .where("org_id", "=", canonicalOrgId)
    .where("expires_at", "<=", sql<Date>`pg_catalog.now()`)
    .execute();

  const commercial = params.commercialBudget ?? null;
  const kind = params.snapshotKind ?? (commercial !== null ? "fresh" : "self_host");

  if (kind === "fresh" && commercial !== null) {
    // Disarm any legacy deployment-default org hard_stop row on a verified fresh commercial snapshot
    // so DB functions like ai_budget_exhausted() never block a paid org on a stale deployment default.
    await trx
      .updateTable("ludy_kernel.budget_policy")
      .set({ hard_stop: false, updated_at: sql<Date>`pg_catalog.now()` })
      .where("org_id", "=", canonicalOrgId)
      .where("scope", "=", "org")
      .where("target", "=", "*")
      .where("updated_by", "=", DEPLOYMENT_DEFAULT_SETTER)
      .where("hard_stop", "=", true)
      .execute();
  } else if (kind === "self_host") {
    // Re-arm only on explicit self_host (never on transient 'unavailable', so a restarted API process
    // during an outage never flips hard_stop back on while the worker holds a valid stale snapshot).
    await trx
      .updateTable("ludy_kernel.budget_policy")
      .set({ hard_stop: true, updated_at: sql<Date>`pg_catalog.now()` })
      .where("org_id", "=", canonicalOrgId)
      .where("scope", "=", "org")
      .where("target", "=", "*")
      .where("updated_by", "=", DEPLOYMENT_DEFAULT_SETTER)
      .where("hard_stop", "=", false)
      .execute();
  }

  const readCheck = async () => {
    if (commercial !== null) {
      const { rows } = await sql<{
        scope: AgentScope | null;
        commercial_exhausted: boolean;
        retry_at: Date;
      }>`
        SELECT
          (SELECT b.scope FROM ludy_kernel.budget_policy b
           WHERE b.org_id = ${canonicalOrgId}::uuid AND b.hard_stop
             AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
             AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${params.module}) OR (b.scope = 'agent' AND b.target = ${params.agentId}::uuid::text))
             AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
               + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
               + ${params.projectedCost}::numeric >= b.monthly_limit
           ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
          (
            ludy_kernel.ai_budget_spent(${canonicalOrgId}::uuid, 'org', '*')
            + ludy_kernel.ai_budget_reserved(${canonicalOrgId}::uuid, 'org', '*')
            + ${params.projectedCost}::numeric
            >= ${commercialCeilingSql(sql`${canonicalOrgId}::uuid`, commercial)}
          ) AS commercial_exhausted,
          ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS retry_at`.execute(
        trx,
      );
      const row = rows[0];
      if (!row) throw new Error("budget reserve check returned no row");
      return {
        scope: row.scope ?? (row.commercial_exhausted ? ("org" as AgentScope) : null),
        has_org: true,
        retry_at: row.retry_at,
      };
    }

    const { rows } = await sql<{
      scope: AgentScope | null;
      has_org: boolean;
      retry_at: Date;
    }>`
      SELECT
        (SELECT b.scope FROM ludy_kernel.budget_policy b
         WHERE b.org_id = ${canonicalOrgId}::uuid
           AND (b.hard_stop OR (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid))
           AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${params.module}) OR (b.scope = 'agent' AND b.target = ${params.agentId}::uuid::text))
           AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
             + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target)
             + ${params.projectedCost}::numeric >= b.monthly_limit
         ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
        EXISTS (SELECT 1 FROM ludy_kernel.budget_policy o WHERE o.org_id = ${canonicalOrgId}::uuid AND o.scope = 'org') AS has_org,
        ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS retry_at`.execute(
      trx,
    );
    const row = rows[0];
    if (!row) throw new Error("budget reserve check returned no row");
    return row;
  };

  let check = await readCheck();
  if (
    commercial === null &&
    kind === "self_host" &&
    !check.scope &&
    !check.has_org &&
    params.allowDefaultSeed &&
    params.defaultMonthlyBudget !== undefined
  ) {
    await trx
      .insertInto("ludy_kernel.budget_policy")
      .values({
        org_id: canonicalOrgId,
        scope: "org",
        target: "*",
        monthly_limit: params.defaultMonthlyBudget,
        warn_percent: 80,
        hard_stop: true,
        updated_by: DEPLOYMENT_DEFAULT_SETTER,
      })
      .onConflict((oc) => oc.columns(["org_id", "scope", "target"]).doNothing())
      .execute();
    check = await readCheck();
  }

  if (check.scope) {
    return {
      allowed: false,
      scope: check.scope,
      retryAt: check.retry_at.toISOString(),
    };
  }

  const inserted = await trx
    .insertInto("ludy_kernel.ai_budget_reservation")
    .values({
      org_id: canonicalOrgId,
      module: params.module,
      agent_id: params.agentId,
      actor_user_id: params.actorUserId,
      feature: params.feature,
      amount: params.projectedCost,
      expires_at: sql<Date>`pg_catalog.now() + pg_catalog.make_interval(mins => 15)`,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  return { allowed: true, reservationId: inserted.id };
}

// Acquires lockAiBudgetOrg, inserts the ludy_kernel.org_usage row, computes and persists any incremental
// overage_amount pushing cumulative monthly spent above monthlyCap in ludy_kernel.ai_overage_event in the
// same transaction, and releases the reservation hold when provided.
export async function recordAiUsageWithOverage(
  trx: CommandContext["trx"],
  params: {
    orgId: string;
    feature: string;
    module: string;
    agentId: string | null;
    inputTokens: number;
    outputTokens: number;
    cost: string;
    reservationId?: string | undefined;
    reservationScope?: { actorUserId: string | null; agentId?: string | null } | undefined;
    commercialBudget?: CommercialAiBudget | null | undefined;
  },
): Promise<{ usageId: string; overageEventId: string | null; overageAmount: string | null }> {
  const canonicalOrgId = await lockAiBudgetOrg(trx, params.orgId);
  const commercial = params.commercialBudget ?? null;

  let spentBefore = "0";
  let recordedOverage = "0";
  let currentMonth = "";
  if (commercial !== null) {
    const { rows } = await sql<{
      spent_before: string;
      current_month: string;
      recorded_overage: string;
    }>`
      WITH m AS (
        SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS current_month
      )
      SELECT
        ludy_kernel.ai_budget_spent(${canonicalOrgId}::uuid, 'org', '*')::text AS spent_before,
        m.current_month,
        COALESCE((
          SELECT pg_catalog.sum(e.amount)
          FROM ludy_kernel.ai_overage_event e
          WHERE e.org_id = ${canonicalOrgId}::uuid
            AND e.billing_period = m.current_month
        ), 0::numeric)::text AS recorded_overage
      FROM m`.execute(trx);
    const snap = rows[0];
    if (!snap) throw new Error("ai usage overage baseline query returned no row");
    spentBefore = snap.spent_before;
    currentMonth = snap.current_month;
    recordedOverage = snap.recorded_overage;
  }

  const insertedUsage = await trx
    .insertInto("ludy_kernel.org_usage")
    .values({
      org_id: canonicalOrgId,
      metric: "ai_cost",
      amount: params.cost,
      feature: params.feature,
      module: params.module,
      agent_id: params.agentId,
      input_tokens: params.inputTokens,
      output_tokens: params.outputTokens,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  let overageEventId: string | null = null;
  let overageAmount: string | null = null;

  if (commercial !== null) {
    const { rows } = await sql<{ id: string; amount: string }>`
      WITH calc AS (
        SELECT
          LEAST(
            ${params.cost}::numeric,
            GREATEST(
              0::numeric,
              (${spentBefore}::numeric + ${params.cost}::numeric)
                - ${commercial.monthlyCap}::numeric
                - ${recordedOverage}::numeric
            )
          ) AS overage_amount
      )
      INSERT INTO ludy_kernel.ai_overage_event (
        org_id,
        usage_id,
        billing_period,
        currency,
        amount,
        monthly_cap,
        feature,
        module
      )
      SELECT
        ${canonicalOrgId}::uuid,
        ${insertedUsage.id}::uuid,
        ${currentMonth}::text,
        ${commercial.currency}::text,
        calc.overage_amount,
        ${commercial.monthlyCap}::numeric,
        ${params.feature}::text,
        ${params.module}::text
      FROM calc
      WHERE calc.overage_amount > 0::numeric
      RETURNING id, amount::text AS amount`.execute(trx);
    if (rows[0]) {
      overageEventId = rows[0].id;
      overageAmount = rows[0].amount;
    }
  }

  if (params.reservationId && params.reservationScope) {
    await deleteAiBudgetReservation(
      trx,
      canonicalOrgId,
      params.reservationId,
      params.reservationScope,
    );
  }

  return {
    usageId: insertedUsage.id,
    overageEventId,
    overageAmount,
  };
}

// Deletes one reservation hold scoped to the caller's org, actor ownership, and optional agent scope.
export async function deleteAiBudgetReservation(
  trx: CommandContext["trx"],
  orgId: string,
  reservationId: string,
  scope: { actorUserId: string | null; agentId?: string | null },
): Promise<boolean> {
  let query = trx
    .deleteFrom("ludy_kernel.ai_budget_reservation")
    .where("org_id", "=", orgId)
    .where("id", "=", reservationId);
  query =
    scope.actorUserId === null
      ? query.where("actor_user_id", "is", null)
      : query.where("actor_user_id", "=", scope.actorUserId);
  if (scope.agentId !== undefined) {
    query =
      scope.agentId === null
        ? query.where("agent_id", "is", null)
        : query.where("agent_id", "=", scope.agentId);
  }
  const deleted = await query.returning("id").executeTakeFirst();
  return deleted !== undefined;
}

function reservationScope(
  ctx: Pick<CommandContext, "actor">,
  access: readonly MemberRole[] | "system",
): { actorUserId: string | null; agentId?: null } {
  if (access === "system") return { actorUserId: null };
  if (ctx.actor.type !== "user") {
    throw new DomainError(
      "FORBIDDEN",
      403,
      "Chỉ người dùng mới thực hiện được việc này",
    );
  }
  return { actorUserId: ctx.actor.userId, agentId: null };
}

// Whether the org may start a model call for a module (and an agent): no hard-stop budget that covers it is spent or reserved.
// hasOrgBudget says whether the org has a budget of its own, so the caller can give it the deployment's default.
const checkQuery = (
  name: string,
  access: readonly MemberRole[] | "system",
  billingSnapshot?: BillingSnapshotPort,
) =>
  defineQuery({
    name,
    input: z.strictObject({ module: zModule, agentId: zAgentId.nullable() }),
    access,
    handler: async (ctx, input): Promise<AiBudgetCheck> => {
      const commercial = extractCommercialAiBudget(
        await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId),
      );
      if (commercial !== null) {
        const { rows } = await sql<{
          scope: AgentScope | null;
          commercial_exhausted: boolean;
          retry_at: Date;
        }>`
        SELECT
          (SELECT b.scope FROM ludy_kernel.budget_policy b
           WHERE b.org_id = ${ctx.orgId}::uuid AND b.hard_stop
             AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
             AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${input.module}) OR (b.scope = 'agent' AND b.target = ${input.agentId}::uuid::text))
             AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
               + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
           ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
          (
            ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
            + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
            >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercial)}
          ) AS commercial_exhausted,
          ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS retry_at`.execute(
          ctx.trx,
        );
        const row = rows[0];
        if (!row) throw new Error("budget check returned no row");
        const scope = row.scope ?? (row.commercial_exhausted ? "org" : null);
        return scope
          ? { allowed: false, scope, retryAt: row.retry_at.toISOString() }
          : { allowed: true, hasOrgBudget: true };
      }

      const { rows } = await sql<{
        scope: AgentScope | null;
        has_org: boolean;
        retry_at: Date;
      }>`
      SELECT
        (SELECT b.scope FROM ludy_kernel.budget_policy b
         WHERE b.org_id = ${ctx.orgId}::uuid
           AND (b.hard_stop OR (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid))
           AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${input.module}) OR (b.scope = 'agent' AND b.target = ${input.agentId}::uuid::text))
           AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
             + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
         ORDER BY CASE b.scope WHEN 'agent' THEN 0 WHEN 'module' THEN 1 ELSE 2 END LIMIT 1) AS scope,
        EXISTS (SELECT 1 FROM ludy_kernel.budget_policy o WHERE o.org_id = ${ctx.orgId}::uuid AND o.scope = 'org') AS has_org,
        ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS retry_at`.execute(
        ctx.trx,
      );
      const row = rows[0];
      if (!row) throw new Error("budget check returned no row");
      return row.scope
        ? {
            allowed: false,
            scope: row.scope,
            retryAt: row.retry_at.toISOString(),
          }
        : { allowed: true, hasOrgBudget: row.has_org };
    },
  });
export const AI_MEMBER_ROLES: readonly MemberRole[] = [
  "owner",
  "admin",
  "member",
];
export const aiBudgetCheck = checkQuery("kernel.ai.budget.check", "system");
export const aiBudgetCheckMember = checkQuery(
  "kernel.ai.budget.check_member",
  AI_MEMBER_ROLES,
);

const zReserveSystemInput = z.strictObject({
  module: zModule,
  agentId: zAgentId.nullable(),
  feature: zFeature,
  projectedCost: zAmount,
  defaultMonthlyBudget: zAmount.optional(),
});

const zReserveMemberInput = z.strictObject({
  module: zModule,
  agentId: z.null(),
  feature: zFeature,
  projectedCost: zAmount,
});

const reserveCommand = (
  name: string,
  access: readonly MemberRole[] | "system",
  billingSnapshot?: BillingSnapshotPort,
) =>
  defineCommand({
    name,
    input: access === "system" ? zReserveSystemInput : zReserveMemberInput,
    risk: "R1",
    sideEffect: "internal",
    access,
    handler: async (
      ctx,
      input: z.infer<typeof zReserveSystemInput>,
    ): Promise<AiBudgetReserve> => {
      const scope = reservationScope(ctx, access);
      const agentId = access === "system" ? input.agentId : null;
      // Resolve commercial billing snapshot strictly server-side BEFORE acquiring lockAiBudgetOrg.
      const snapshot = await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId);
      const commercialBudget = extractCommercialAiBudget(snapshot);
      const result = await reserveAiBudget(ctx.trx, {
        orgId: ctx.orgId,
        module: input.module,
        agentId,
        actorUserId: scope.actorUserId,
        feature: input.feature,
        projectedCost: input.projectedCost,
        defaultMonthlyBudget:
          access === "system" ? input.defaultMonthlyBudget : undefined,
        allowDefaultSeed: access === "system",
        commercialBudget,
        snapshotKind: snapshot.kind,
      });
      ctx.audit({
        feature: input.feature,
        module: input.module,
        agent: agentId,
        projectedCost: input.projectedCost,
        allowed: result.allowed,
        ...(result.allowed
          ? { reservationId: result.reservationId }
          : { scope: result.scope }),
      });
      return result;
    },
  });

export const aiBudgetReserve = reserveCommand(
  "kernel.ai.budget.reserve",
  "system",
);
export const aiBudgetReserveMember = reserveCommand(
  "kernel.ai.budget.reserve_member",
  AI_MEMBER_ROLES,
);

const releaseCommand = (
  name: string,
  access: readonly MemberRole[] | "system",
) =>
  defineCommand({
    name,
    input: z.strictObject({ reservationId: zId }),
    risk: "R1",
    sideEffect: "internal",
    access,
    handler: async (ctx, input): Promise<{ released: boolean }> => {
      const scope = reservationScope(ctx, access);
      const released = await deleteAiBudgetReservation(
        ctx.trx,
        ctx.orgId,
        input.reservationId,
        scope,
      );
      ctx.audit({
        reservationId: input.reservationId,
        released,
      });
      return { released };
    },
  });

export const aiBudgetRelease = releaseCommand(
  "kernel.ai.budget.release",
  "system",
);
export const aiBudgetReleaseMember = releaseCommand(
  "kernel.ai.budget.release_member",
  AI_MEMBER_ROLES,
);

// Gives an org that has no budget of its own the deployment's default (AI_DEFAULT_MONTHLY_BUDGET): the first time it uses
// AI. It never changes a budget that exists, so it cannot raise one; an owner replaces it with kernel.agent.budget.set.
// Skipped when a commercial billing snapshot is active (Section 4.2).
const ensureDefaultCommand = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: "kernel.ai.budget.ensure_default",
    input: z.strictObject({ monthlyLimit: zAmount }),
    risk: "R1",
    sideEffect: "internal",
    access: "system",
    handler: async (ctx, input) => {
      const commercial = extractCommercialAiBudget(
        await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId),
      );
      if (commercial !== null) {
        await lockAiBudgetOrg(ctx.trx, ctx.orgId);
        await ctx.trx
          .updateTable("ludy_kernel.budget_policy")
          .set({ hard_stop: false, updated_at: sql<Date>`pg_catalog.now()` })
          .where("org_id", "=", ctx.orgId)
          .where("scope", "=", "org")
          .where("target", "=", "*")
          .where("updated_by", "=", DEPLOYMENT_DEFAULT_SETTER)
          .where("hard_stop", "=", true)
          .execute();
        ctx.audit({
          created: false,
          monthly_limit: input.monthlyLimit,
        });
        return { created: false };
      }
      await lockAiBudgetOrg(ctx.trx, ctx.orgId);
      const created = await ctx.trx
        .insertInto("ludy_kernel.budget_policy")
        .values({
          org_id: ctx.orgId,
          scope: "org",
          target: "*",
          monthly_limit: input.monthlyLimit,
          warn_percent: 80,
          hard_stop: true,
          updated_by: DEPLOYMENT_DEFAULT_SETTER,
        })
        .onConflict((oc) => oc.columns(["org_id", "scope", "target"]).doNothing())
        .returning("id")
        .executeTakeFirst();
      ctx.audit({
        created: created !== undefined,
        monthly_limit: input.monthlyLimit,
      });
      return { created: created !== undefined };
    },
  });
export const aiBudgetEnsureDefault = ensureDefaultCommand();

interface BudgetRow {
  scope: AgentScope;
  target: string;
  monthly_limit: string;
  warn_percent: number;
  hard_stop: boolean;
  spent: string;
  percent: number;
  month: string;
}

// The budgets that cover a call, with this month's spend, in SQL: money never goes through a JS number.
async function coveringBudgets(
  ctx: Pick<CommandContext, "trx" | "orgId">,
  module: string,
  agentId: string | null,
): Promise<BudgetRow[]> {
  const { rows } = await sql<BudgetRow>`
    SELECT b.scope, b.target, b.monthly_limit::text AS monthly_limit, b.warn_percent, b.hard_stop,
           s.spent::text AS spent,
           CASE WHEN b.monthly_limit = 0 THEN 100 ELSE LEAST(pg_catalog.floor(s.spent * 100 / b.monthly_limit), 100000)::int END AS percent,
           pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month
    FROM ludy_kernel.budget_policy b
    CROSS JOIN LATERAL (SELECT ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target) AS spent) s
    WHERE b.org_id = ${ctx.orgId}::uuid
      AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module}) OR (b.scope = 'agent' AND b.target = ${agentId}::uuid::text))
    ORDER BY b.scope, b.target`.execute(ctx.trx);
  return rows;
}

const zRecordInput = z.strictObject({
  feature: zFeature,
  module: zModule,
  agentId: zAgentId.nullable(),
  inputTokens: z.number().int().min(0).max(100_000_000),
  outputTokens: z.number().int().min(0).max(100_000_000),
  cost: zAmount,
  reservationId: zId.optional(),
});

// What one model call used. The row holds the feature, the module, the agent, the tokens and the estimated cost, and
// nothing the call read or wrote. Acquires lockAiBudgetOrg, computes and records any incremental overage_amount above
// monthlyCap in ludy_kernel.ai_overage_event in the same transaction, and releases its in-flight reservation when provided.
const recordCommand = (
  name: string,
  access: readonly MemberRole[] | "system",
  billingSnapshot?: BillingSnapshotPort,
) =>
  defineCommand({
    name,
    input: zRecordInput,
    risk: "R1",
    sideEffect: "internal",
    access,
    handler: async (ctx, input) => {
      const commercialBudget = extractCommercialAiBudget(
        await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId),
      );
      const scope = input.reservationId ? reservationScope(ctx, access) : undefined;
      await recordAiUsageWithOverage(ctx.trx, {
        orgId: ctx.orgId,
        feature: input.feature,
        module: input.module,
        agentId: input.agentId,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cost: input.cost,
        reservationId: input.reservationId,
        reservationScope: scope,
        commercialBudget,
      });
      ctx.audit({
        feature: input.feature,
        module: input.module,
        agent: input.agentId,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cost: input.cost,
      });
      return { recorded: true };
    },
  });
export const aiUsageRecord = recordCommand("kernel.ai.usage.record", "system");
export const aiUsageRecordMember = recordCommand(
  "kernel.ai.usage.record_member",
  AI_MEMBER_ROLES,
);

// The per-call ledger (#7279, plan section 8 "ai_run and ai_step"): one ludy_kernel.ai_step row per metered model call, whatever its outcome (succeeded; unusable: the model was paid but the answer was
// not; cut_off: an abort or a deadline settled it; failed: released, counted nothing; refused: the budget refused it). Ids, counts, money and fixed codes only (the column privacy check is on the
// issue): the model name and the provider's request id are stored only when they match a safe charset, else as null, and no prompt, answer, error message or person is ever a field.
const zModelLabel = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,80}$/)
  .nullable();
const zGatewayRequestId = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,128}$/)
  .nullable();
const zSha256Hash = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .nullable();

const zStepInput = z.strictObject({
  feature: zFeature,
  module: zModule,
  agentId: zAgentId.nullable(),
  memberRunId: z.uuid().nullable(),
  outcome: z.enum(AI_STEP_OUTCOMES),
  inputTokens: z.number().int().min(0).max(100_000_000),
  outputTokens: z.number().int().min(0).max(100_000_000),
  // numeric(12, 3) in the table: at most 999999.999, three decimals (a larger value would overflow the column with 22003 and reach the caller as a 500, not a refusal).
  audioSeconds: z.number().min(0).max(999_999.999).nullable(),
  cost: zAmount,
  modelId: zModelLabel,
  gatewayRequestId: zGatewayRequestId,
  promptHash: zSha256Hash.optional().default(null),
  toolsetHash: zSha256Hash.optional().default(null),
});

const stepCommand = (name: string, access: readonly MemberRole[] | "system") =>
  defineCommand({
    name,
    input: zStepInput,
    risk: "R1",
    sideEffect: "internal",
    access,
    handler: async (ctx, input) => {
      // A member context never names an agent or a run of someone else (a viewer could otherwise write rows into another member's run): the run must be the caller's own Vy run and
      // the agent is that run's, read here, never the input's; a member call that names no run names no agent either. The system context (the worker, a background run) is trusted.
      let agentId = input.agentId;
      if (access !== "system") {
        if (ctx.actor.type !== "user") {
          throw new DomainError("FORBIDDEN", 403, "Chỉ người dùng mới thực hiện được việc này");
        }
        if (input.memberRunId === null) {
          if (input.agentId !== null) {
            throw new DomainError("FORBIDDEN", 403, "Lượt gọi này không thuộc một lượt chạy của Vy", { rule: "ai_step_agent" });
          }
        } else {
          const run = await ctx.trx
            .selectFrom("ludy_kernel.ai_run as r")
            .innerJoin("ludy_kernel.agent as a", (j) => j.onRef("a.org_id", "=", "r.org_id").onRef("a.id", "=", "r.agent_id"))
            .select("a.id as agent_id")
            .where("r.org_id", "=", ctx.orgId)
            .where("r.id", "=", input.memberRunId)
            .where("a.kind", "=", "member_vy")
            .where("a.member_user_id", "=", ctx.actor.userId)
            .executeTakeFirst();
          if (!run || (input.agentId !== null && input.agentId !== run.agent_id)) {
            throw new DomainError("FORBIDDEN", 403, "Lượt chạy này không phải của bạn", { rule: "ai_step_run" });
          }
          agentId = run.agent_id;
        }
      }
      const inserted = await ctx.trx
        .insertInto("ludy_kernel.ai_step")
        .values({
          org_id: ctx.orgId,
          feature: input.feature,
          module: input.module,
          agent_id: agentId,
          member_run_id: input.memberRunId,
          outcome: input.outcome,
          input_tokens: input.inputTokens,
          output_tokens: input.outputTokens,
          audio_seconds: input.audioSeconds === null ? null : String(input.audioSeconds),
          cost: input.cost,
          model_id: input.modelId,
          gateway_request_id: input.gatewayRequestId,
          prompt_hash: input.promptHash,
          toolset_hash: input.toolsetHash,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      // No audit detail: the ledger row is the record, and the audit log is kept longer than the ledger.
      return { recorded: true, stepId: inserted.id };
    },
  });
export const aiStepRecord = stepCommand("kernel.ai.step.record", "system");
// Every member role, a viewer included: the member Vy meters its calls for any member, and a viewer's calls must reach the ledger too.
export const aiStepRecordMember = stepCommand("kernel.ai.step.record_member", MEMBER_ROLES);

// Tells the org's owners and admins that a budget crossed its warning percentage ('warn') or 100% ('stop') this month,
// once per budget, month and level (the notification's key). The crossing is read again from the database: the input
// names a budget and a level, never a number the notice shows.
const buildAiBudgetNotify = (billingSnapshot?: BillingSnapshotPort) =>
  defineCommand({
    name: "kernel.ai.budget.notify",
    input: z.strictObject({
      scope: z.enum(["org", "module", "agent"]),
      target: z.string().min(1).max(100),
      level: z.enum(["warn", "stop"]),
    }),
    risk: "R1",
    sideEffect: "internal",
    access: "system",
    handler: async (ctx, input) => {
      const commercial =
        input.scope === "org"
          ? extractCommercialAiBudget(
              await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId),
            )
          : null;
      const { rows } = await sql<BudgetRow & { updated_by: string }>`
        SELECT b.scope, b.target, b.monthly_limit::text AS monthly_limit, b.warn_percent, b.hard_stop,
               b.updated_by::text AS updated_by,
               s.spent::text AS spent,
               CASE WHEN b.monthly_limit = 0 THEN 100 ELSE LEAST(pg_catalog.floor(s.spent * 100 / b.monthly_limit), 100000)::int END AS percent,
               pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month
        FROM ludy_kernel.budget_policy b
        CROSS JOIN LATERAL (SELECT ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target) AS spent) s
        WHERE b.org_id = ${ctx.orgId}::uuid AND b.scope = ${input.scope} AND b.target = ${input.target}`.execute(
        ctx.trx,
      );
      const b = rows[0];
      if (
        commercial !== null &&
        b !== undefined &&
        b.scope === "org" &&
        b.updated_by === DEPLOYMENT_DEFAULT_SETTER
      ) {
        return { told: 0 };
      }
      const reached =
        b !== undefined &&
        (input.level === "stop"
          ? b.hard_stop && b.percent >= 100
          : b.percent >= b.warn_percent);
      if (!b || !reached) return { told: 0 };
      const told = await notifyMembers(ctx, {
        kind: AI_BUDGET_NOTICE,
        users: await ownersAndAdmins(ctx),
        key: `ai_budget:${b.scope}:${b.target}:${b.month}:${input.level}`,
        // Not one a member can turn off: the sweep counts a notice as sent by its row, so a muted one would be asked for again
        // every ten minutes, and the stop notice is the one an owner has to act on.
        required: true,
        detail: {
          level: input.level,
          scope: b.scope,
          target: b.target,
          percent: String(Math.min(b.percent, 999)),
        },
      });
      ctx.audit({
        scope: b.scope,
        target: b.target,
        level: input.level,
        percent: b.percent,
        told,
      });
      return { told };
    },
  });
export const aiBudgetNotify = buildAiBudgetNotify();

const MONTH_START = sql`ludy_kernel.ai_month_start()`;

export interface AiMeterStatus {
  // 'none': no budget covers it (use is still counted); 'stop': a hard-stop budget is spent.
  state: "none" | "ok" | "warn" | "stop";
  // Of the tightest budget that covers the module, in whole percent (capped at 100); null with state 'none'.
  percent: number | null;
  scope: AgentScope | null;
  // When the month turns and the budgets start again.
  resetAt: string;
}

export async function readAiMeterStatus(
  ctx: Pick<QueryContext, "orgId" | "trx">,
  module?: string,
  billingSnapshot?: BillingSnapshotPort,
): Promise<AiMeterStatus> {
  const commercial = extractCommercialAiBudget(
    await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId),
  );
  const { rows } = await sql<{ reset_at: Date }>`
    SELECT ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS reset_at`.execute(
    ctx.trx,
  );
  const resetAt = (rows[0]?.reset_at ?? new Date()).toISOString();
  if (commercial !== null) {
    const { rows: ownerBudgets } = await sql<BudgetRow>`
      SELECT b.scope, b.target, b.monthly_limit::text AS monthly_limit, b.warn_percent, b.hard_stop,
             s.spent::text AS spent,
             CASE WHEN b.monthly_limit = 0 THEN 100 ELSE LEAST(pg_catalog.floor(s.spent * 100 / b.monthly_limit), 100000)::int END AS percent,
             pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month
      FROM ludy_kernel.budget_policy b
      CROSS JOIN LATERAL (SELECT ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target) AS spent) s
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.scope <> 'agent'
        AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
        AND (b.scope = 'org' OR (b.scope = 'module' AND b.target = ${module ?? ""}))
      ORDER BY b.scope, b.target`.execute(ctx.trx);
    const { rows: commRows } = await sql<{ percent: number }>`
      WITH c AS (
        SELECT
          ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*') AS spent,
          ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercial)} AS ceiling
      )
      SELECT CASE WHEN c.ceiling <= 0 THEN 100 ELSE LEAST(pg_catalog.floor(c.spent * 100 / c.ceiling), 100000)::int END AS percent
      FROM c`.execute(ctx.trx);
    const commercialRow: BudgetRow = {
      scope: "org",
      target: "*",
      monthly_limit: commercial.monthlyCap,
      warn_percent: 80,
      hard_stop: true,
      spent: "0",
      percent: commRows[0]?.percent ?? 0,
      month: commercial.billingPeriod,
    };
    const allBudgets = [...ownerBudgets, commercialRow];
    let worst: BudgetRow | null = null;
    for (const b of allBudgets) {
      if (worst === null || b.percent > worst.percent) worst = b;
    }
    if (!worst) return { state: "none", percent: null, scope: null, resetAt };
    const spentOut = worst.percent >= 100 && worst.hard_stop;
    return {
      state: spentOut
        ? "stop"
        : worst.percent >= worst.warn_percent
          ? "warn"
          : "ok",
      percent: Math.min(worst.percent, 100),
      scope: worst.scope,
      resetAt,
    };
  }
  const budgets = (await coveringBudgets(ctx, module ?? "", null)).filter(
    (b) => b.scope !== "agent",
  );
  let worst: BudgetRow | null = null;
  for (const b of budgets)
    if (worst === null || b.percent > worst.percent) worst = b;
  if (!worst) return { state: "none", percent: null, scope: null, resetAt };
  const spentOut = worst.percent >= 100 && worst.hard_stop;
  return {
    state: spentOut
      ? "stop"
      : worst.percent >= worst.warn_percent
        ? "warn"
        : "ok",
    percent: Math.min(worst.percent, 100),
    scope: worst.scope,
    resetAt,
  };
}

// What the small meter beside the AI panels shows: where the tightest org or module budget stands. No amounts: every
// member sees it, the report with the money is the owners' and admins'.
const buildAiMeterStatus = (billingSnapshot?: BillingSnapshotPort) =>
  defineQuery({
    name: "kernel.ai.meter.status",
    input: z.strictObject({ module: zModule.optional() }),
    access: ["owner", "admin", "member", "viewer"],
    handler: async (ctx, input): Promise<AiMeterStatus> =>
      readAiMeterStatus(ctx, input.module, billingSnapshot),
  });
export const aiMeterStatus = buildAiMeterStatus();

export interface AiUsageReport {
  month: string;
  resetAt: string;
  // This month's estimated cost of every model call, a decimal string in the deployment's price unit.
  spent: string;
  calls: number;
  // Currency unit of the deployment's AI_PRICE_* table (#7351); null when unset (self-hosted default).
  currency: AiPriceCurrency | null;
  byFeature: {
    feature: string;
    module: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cost: string;
  }[];
  byAgent: {
    agentId: string;
    name: string | null;
    calls: number;
    cost: string;
  }[];
}

// This month's use for Settings, by feature and by agent. Owners and admins: costs are management data.
export function buildAiUsageReport(aiPriceCurrency: AiPriceCurrency | null = null) {
  return defineQuery({
    name: "kernel.ai.usage.report",
    input: z.strictObject({}),
    access: ["owner", "admin"],
    handler: async (ctx): Promise<AiUsageReport> => {
      const head = await sql<{
        month: string;
        reset_at: Date;
        spent: string;
        calls: number;
      }>`
        SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month,
               ((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') + pg_catalog.make_interval(months => 1)) AT TIME ZONE 'Asia/Ho_Chi_Minh') AS reset_at,
               ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')::text AS spent,
               (SELECT pg_catalog.count(*)::int FROM ludy_kernel.org_usage u WHERE u.org_id = ${ctx.orgId}::uuid AND u.metric = 'ai_cost' AND u.created_at >= ${MONTH_START}) AS calls`.execute(
        ctx.trx,
      );
      const byFeature = await sql<{
        feature: string;
        module: string;
        calls: number;
        input_tokens: string;
        output_tokens: string;
        cost: string;
      }>`
        SELECT coalesce(u.feature, 'kernel.unattributed') AS feature, coalesce(u.module, '') AS module, pg_catalog.count(*)::int AS calls,
               coalesce(pg_catalog.sum(u.input_tokens), 0)::text AS input_tokens, coalesce(pg_catalog.sum(u.output_tokens), 0)::text AS output_tokens,
               pg_catalog.sum(u.amount)::text AS cost
        FROM ludy_kernel.org_usage u
        WHERE u.org_id = ${ctx.orgId}::uuid AND u.metric = 'ai_cost' AND u.created_at >= ${MONTH_START}
        GROUP BY coalesce(u.feature, 'kernel.unattributed'), coalesce(u.module, '') ORDER BY pg_catalog.sum(u.amount) DESC, 1`.execute(
        ctx.trx,
      );
      const byAgent = await sql<{
        agent_id: string;
        name: string | null;
        calls: number;
        cost: string;
      }>`
        SELECT u.agent_id, a.display_name AS name, pg_catalog.count(*)::int AS calls, pg_catalog.sum(u.amount)::text AS cost
        FROM ludy_kernel.org_usage u LEFT JOIN ludy_kernel.agent a ON a.org_id = u.org_id AND a.id = u.agent_id
        WHERE u.org_id = ${ctx.orgId}::uuid AND u.metric = 'ai_cost' AND u.agent_id IS NOT NULL AND u.created_at >= ${MONTH_START}
        GROUP BY u.agent_id, a.display_name ORDER BY pg_catalog.sum(u.amount) DESC, u.agent_id`.execute(
        ctx.trx,
      );
      const h = head.rows[0];
      if (!h) throw new Error("usage report returned no row");
      return {
        month: h.month,
        resetAt: h.reset_at.toISOString(),
        spent: h.spent,
        calls: h.calls,
        currency: aiPriceCurrency,
        byFeature: byFeature.rows.map((r) => ({
          feature: r.feature,
          module: r.module,
          calls: r.calls,
          inputTokens: Number(r.input_tokens),
          outputTokens: Number(r.output_tokens),
          cost: r.cost,
        })),
        byAgent: byAgent.rows.map((r) => ({
          agentId: r.agent_id,
          name: r.name,
          calls: r.calls,
          cost: r.cost,
        })),
      };
    },
  });
}

export const aiUsageReport = buildAiUsageReport();

// The most documents a raised budget sends to be read again at once; the rest are asked again by their own recheck.
export const AI_BUDGET_RELEASE_LIMIT = 200;

// Sends the documents that wait for the AI budget to be read again, once the budget lets the finance module's model calls
// in: a raised budget is not left to wait for the next recheck. The same event a re-uploaded file raises, so the relay
// queues the read like any other and its consumers already handle a second one; a read that finds the budget still spent
// waits again and adds nothing. Returns how many were sent.
export async function releaseWaitingFiles(ctx: CommandContext): Promise<number> {
  const { rows } = await sql<{ id: string }>`
    SELECT f.id FROM ludy_kernel.usage_deferral d
    JOIN ludy_kernel.file f ON f.org_id = d.org_id AND f.id::text = d.subject_id
    WHERE d.org_id = ${ctx.orgId}::uuid AND d.metric = 'ai_budget' AND d.subject_type = 'file' AND d.retry_at > pg_catalog.now()
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.extraction x WHERE x.org_id = d.org_id AND x.file_id = f.id)
      AND NOT ludy_kernel.ai_budget_exhausted(d.org_id, 'finance', NULL)
    GROUP BY f.id ORDER BY pg_catalog.min(d.created_at), f.id LIMIT ${AI_BUDGET_RELEASE_LIMIT}::int`.execute(ctx.trx);
  for (const row of rows) await ctx.emit('kernel.file.ingested', { fileId: row.id });
  return rows.length;
}

export interface PendingAiOverageEvent {
  readonly eventId: string;
  readonly usageId: string;
  readonly billingPeriod: string;
  readonly currency: "VND" | "USD";
  readonly amount: string;
  readonly monthlyCap: string;
  readonly feature: string;
  readonly module: string;
  readonly attempts: number;
  readonly createdAt: string;
}

const zOverageErrorCode = z.string().regex(/^[a-z0-9_:-]{1,64}$/);

// System query listing pending unreported AI overage events for one org, bounded per batch.
export const aiOveragePending = defineQuery({
  name: "kernel.ai.overage.pending",
  input: z.strictObject({
    limit: z.number().int().min(1).max(100).default(50),
  }),
  access: "system",
  handler: async (ctx, input): Promise<{ events: PendingAiOverageEvent[] }> => {
    const rows = await ctx.trx
      .selectFrom("ludy_kernel.ai_overage_event")
      .select([
        "id",
        "usage_id",
        "billing_period",
        "currency",
        "amount",
        "monthly_cap",
        "feature",
        "module",
        "attempts",
        "created_at",
      ])
      .where("org_id", "=", ctx.orgId)
      .where("reported_at", "is", null)
      .where("next_attempt_at", "<=", sql<Date>`pg_catalog.now()`)
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .limit(input.limit)
      .execute();
    return {
      events: rows.map((r) => ({
        eventId: r.id,
        usageId: r.usage_id,
        billingPeriod: r.billing_period,
        currency: r.currency,
        amount: r.amount,
        monthlyCap: r.monthly_cap,
        feature: r.feature,
        module: r.module,
        attempts: r.attempts,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

// System command marking a batch of AI overage events as reported after a 2xx response from BILLING_USAGE_REPORT_URL.
export const aiOverageMarkReported = defineCommand({
  name: "kernel.ai.overage.mark_reported",
  input: z.strictObject({
    eventIds: z.array(zId).min(1).max(100),
  }),
  risk: "R1",
  sideEffect: "internal",
  access: "system",
  handler: async (ctx, input): Promise<{ updated: number }> => {
    const result = await ctx.trx
      .updateTable("ludy_kernel.ai_overage_event")
      .set({
        reported_at: sql<Date>`pg_catalog.now()`,
        last_error: null,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where("org_id", "=", ctx.orgId)
      .where("id", "in", input.eventIds)
      .where("reported_at", "is", null)
      .executeTakeFirst();
    const updated = Number(result.numUpdatedRows ?? 0);
    ctx.audit({ count: input.eventIds.length, updated });
    return { updated };
  },
});

// System command recording a failed delivery attempt with bounded exponential backoff and a fixed secret-free error code.
export const aiOverageMarkFailed = defineCommand({
  name: "kernel.ai.overage.mark_failed",
  input: z.strictObject({
    eventIds: z.array(zId).min(1).max(100),
    errorCode: zOverageErrorCode,
    backoffSeconds: z.number().int().min(10).max(3600).default(60),
  }),
  risk: "R1",
  sideEffect: "internal",
  access: "system",
  handler: async (ctx, input): Promise<{ updated: number }> => {
    const result = await ctx.trx
      .updateTable("ludy_kernel.ai_overage_event")
      .set({
        attempts: sql<number>`attempts + 1`,
        next_attempt_at: sql<Date>`pg_catalog.now() + pg_catalog.make_interval(secs => ${input.backoffSeconds}::int)`,
        last_error: input.errorCode,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where("org_id", "=", ctx.orgId)
      .where("id", "in", input.eventIds)
      .where("reported_at", "is", null)
      .executeTakeFirst();
    const updated = Number(result.numUpdatedRows ?? 0);
    ctx.audit({
      count: input.eventIds.length,
      updated,
      errorCode: input.errorCode,
      backoffSeconds: input.backoffSeconds,
    });
    return { updated };
  },
});

export function buildAiBudgetCommands(options?: {
  billingSnapshot?: BillingSnapshotPort | undefined;
}) {
  const snap = options?.billingSnapshot;
  return [
    ensureDefaultCommand(snap),
    reserveCommand("kernel.ai.budget.reserve", "system", snap),
    reserveCommand("kernel.ai.budget.reserve_member", AI_MEMBER_ROLES, snap),
    aiBudgetRelease,
    aiBudgetReleaseMember,
    buildAiBudgetNotify(snap),
    recordCommand("kernel.ai.usage.record", "system", snap),
    recordCommand("kernel.ai.usage.record_member", AI_MEMBER_ROLES, snap),
    aiStepRecord,
    aiStepRecordMember,
    aiOverageMarkReported,
    aiOverageMarkFailed,
  ];
}

export function buildAiBudgetQueries(options?: {
  billingSnapshot?: BillingSnapshotPort | undefined;
  aiPriceCurrency?: AiPriceCurrency | null | undefined;
}) {
  const snap = options?.billingSnapshot;
  return [
    checkQuery("kernel.ai.budget.check", "system", snap),
    checkQuery("kernel.ai.budget.check_member", AI_MEMBER_ROLES, snap),
    buildAiMeterStatus(snap),
    buildAiUsageReport(options?.aiPriceCurrency ?? null),
    aiOveragePending,
  ];
}

export const aiBudgetCommands = buildAiBudgetCommands();
export const aiBudgetQueries = buildAiBudgetQueries();
