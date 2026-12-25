// SPDX-License-Identifier: AGPL-3.0-only
// Counterparty contract lineage read query for eSign Contract Vault (Slice 37, #7882).
// Groups visible envelopes by normalized external counterparty (email or display name),
// builds cycle-safe master -> addendum/renewal/amendment/termination trees, and computes
// latest effective terms per chain. Strictly org-scoped and HR/meeting visibility filtered.
import type { MemberRole, SignEnvelopeStatus, SignSourceKind } from '@ludy/db';
import {
  SIGN_COUNTERPARTY_LINEAGE_LIMIT_DEFAULT,
  vietnamToday,
  zSignCounterpartyLineageInput,
  type SignCounterpartyChain,
  type SignCounterpartyGroup,
  type SignCounterpartyLatestTerms,
  type SignCounterpartyLineageNode,
  type SignCounterpartyLineageResult,
  type SignRelationshipKind,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { applyEnvelopeVisibilityFilter, canAccessEnvelopeRow } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import { RENEWAL_NOTICE_ALERT_WINDOW_DAYS, addDaysIso } from './obligations.ts';
import type { SignQueryList } from './shared.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const COUNTERPARTY_LINEAGE_ENVELOPE_LIMIT = 250;
const MAX_TREE_DEPTH = 20;

const CLOSED_STATUSES: ReadonlySet<SignEnvelopeStatus> = new Set(['voided', 'declined', 'expired']);
const ACTIVE_IN_FLIGHT_STATUSES: ReadonlySet<SignEnvelopeStatus> = new Set(['sent', 'in_progress']);

export interface CounterpartyLineageEnvelopeInput {
  readonly id: string;
  readonly title: string;
  readonly status: SignEnvelopeStatus;
  readonly sourceKind: SignSourceKind;
  readonly parentEnvelopeId: string | null;
  readonly relationshipKind: SignRelationshipKind | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly sourceFileId: string | null;
}

export interface CounterpartyLineageSignerInput {
  readonly envelopeId: string;
  readonly name: string;
  readonly email: string | null;
  readonly roleLabel?: string | null | undefined;
  readonly userId: string | null;
  readonly routingOrder: number;
}

export interface CounterpartyLineageObligationInput {
  readonly envelopeId: string;
  readonly counterpartyName: string | null;
  readonly effectiveDate: string | null;
  readonly expiryDate: string | null;
  readonly contractValue: string | null;
  readonly currency: string | null;
  readonly status: string;
}

export interface BuildCounterpartyLineageInput {
  readonly envelopes: readonly CounterpartyLineageEnvelopeInput[];
  readonly signers: readonly CounterpartyLineageSignerInput[];
  readonly obligations: readonly CounterpartyLineageObligationInput[];
  readonly search?: string | undefined;
  readonly limit?: number | undefined;
  readonly envelopesTruncated?: boolean | undefined;
  readonly todayIso?: string | undefined;
}

interface CounterpartyIdentity {
  readonly key: string;
  readonly displayName: string;
  readonly email: string | null;
}

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
  }
}

const isoOrNull = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

const dateOrNull = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
};

export function foldCounterpartySearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCounterpartyNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function resolveEnvelopeCounterparty(
  signers: readonly CounterpartyLineageSignerInput[],
  obligation: CounterpartyLineageObligationInput | undefined,
): CounterpartyIdentity | null {
  const sorted = [...signers].sort((a, b) => a.routingOrder - b.routingOrder);
  const external = sorted.filter((s) => s.userId === null);
  const pool = external.length > 0 ? external : sorted;

  for (const signer of pool) {
    const trimmedEmail = signer.email?.trim() ?? '';
    const trimmedName = signer.name.trim();
    if (trimmedEmail.length > 0) {
      const normalizedEmail = trimmedEmail.toLowerCase();
      return {
        key: `email:${normalizedEmail}`,
        displayName: trimmedName.length > 0 ? trimmedName : normalizedEmail,
        email: normalizedEmail,
      };
    }
    if (trimmedName.length > 0) {
      return {
        key: `name:${normalizeCounterpartyNameKey(trimmedName)}`,
        displayName: trimmedName,
        email: null,
      };
    }
  }

  const obName = obligation?.counterpartyName?.trim() ?? '';
  if (obName.length > 0) {
    return {
      key: `name:${normalizeCounterpartyNameKey(obName)}`,
      displayName: obName,
      email: null,
    };
  }

  return null;
}

function compareNodeRecencyDesc(a: SignCounterpartyLineageNode, b: SignCounterpartyLineageNode): number {
  const tier = (status: SignEnvelopeStatus): number => {
    if (status === 'completed') return 3;
    if (ACTIVE_IN_FLIGHT_STATUSES.has(status)) return 2;
    if (status === 'draft') return 1;
    return 0;
  };
  const tierDiff = tier(b.status) - tier(a.status);
  if (tierDiff !== 0) return tierDiff;
  const aTs = a.completedAt ?? a.createdAt;
  const bTs = b.completedAt ?? b.createdAt;
  if (aTs !== bTs) return aTs < bTs ? 1 : -1;
  if (a.depth !== b.depth) return b.depth - a.depth;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function computeChainLatestTerms(
  nodes: readonly SignCounterpartyLineageNode[],
  todayIso: string,
): SignCounterpartyLatestTerms {
  const ranked = [...nodes].sort(compareNodeRecencyDesc);
  const primary = ranked[0]!;
  const nonClosed = ranked.filter((n) => !CLOSED_STATUSES.has(n.status));
  const pool = nonClosed.length > 0 ? nonClosed : ranked;

  const latestExpiryNode = pool.find((n) => n.expiryDate !== null) ?? null;
  const latestValueNode = pool.find((n) => n.contractValue !== null) ?? null;
  const latestEffectiveNode = pool.find((n) => n.effectiveDate !== null) ?? null;

  const expiryDate = latestExpiryNode?.expiryDate ?? null;
  const isTerminated = primary.relationshipKind === 'termination' && primary.status === 'completed';
  const dueSoonCutoff = addDaysIso(todayIso, RENEWAL_NOTICE_ALERT_WINDOW_DAYS);
  const isExpired = !isTerminated && expiryDate !== null && expiryDate < todayIso;
  const isExpiringSoon = !isTerminated && expiryDate !== null && !isExpired && expiryDate <= dueSoonCutoff;

  return {
    sourceEnvelopeId: primary.id,
    sourceTitle: primary.title,
    sourceStatus: primary.status,
    relationshipKind: primary.relationshipKind,
    effectiveDate: latestEffectiveNode?.effectiveDate ?? null,
    expiryDate,
    contractValue: latestValueNode?.contractValue ?? null,
    currency: latestValueNode?.currency ?? null,
    isExpiringSoon,
    isExpired,
  };
}

function isChainActive(chain: SignCounterpartyChain): boolean {
  const { sourceStatus, relationshipKind, isExpired } = chain.latestTerms;
  if (relationshipKind === 'termination' && sourceStatus === 'completed') return false;
  if (isExpired) return false;
  return sourceStatus === 'completed' || ACTIVE_IN_FLIGHT_STATUSES.has(sourceStatus);
}

export function buildCounterpartyLineage(input: BuildCounterpartyLineageInput): SignCounterpartyLineageResult {
  const limit = input.limit ?? SIGN_COUNTERPARTY_LINEAGE_LIMIT_DEFAULT;
  const todayIso = input.todayIso ?? vietnamToday();
  const byId = new Map<string, CounterpartyLineageEnvelopeInput>();
  for (const env of input.envelopes) {
    byId.set(env.id, env);
  }

  const signersByEnvelope = new Map<string, CounterpartyLineageSignerInput[]>();
  for (const s of input.signers) {
    const arr = signersByEnvelope.get(s.envelopeId);
    if (arr) arr.push(s);
    else signersByEnvelope.set(s.envelopeId, [s]);
  }

  const obligationByEnvelope = new Map<string, CounterpartyLineageObligationInput>();
  for (const ob of input.obligations) {
    obligationByEnvelope.set(ob.envelopeId, ob);
  }

  // Step 1: Resolve cycle-safe parent links within the loaded visible set.
  const effectiveParent = new Map<string, string | null>();
  for (const env of input.envelopes) {
    const pid = env.parentEnvelopeId;
    if (pid !== null && pid !== env.id && byId.has(pid)) {
      effectiveParent.set(env.id, pid);
    } else {
      effectiveParent.set(env.id, null);
    }
  }

  // Detect cycles and break them deterministically at the earliest created node in the cycle.
  const nodeState = new Map<string, 'visiting' | 'done'>();
  for (const env of input.envelopes) {
    if (nodeState.get(env.id) === 'done') continue;
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let cur: string | null = env.id;
    while (cur !== null) {
      if (nodeState.get(cur) === 'done') break;
      const cycleStart = pathIndex.get(cur);
      if (cycleStart !== undefined) {
        const cycleIds = path.slice(cycleStart);
        let earliestId = cycleIds[0]!;
        let earliestEnv = byId.get(earliestId)!;
        for (let i = 1; i < cycleIds.length; i += 1) {
          const candId = cycleIds[i]!;
          const candEnv = byId.get(candId)!;
          if (
            candEnv.createdAt < earliestEnv.createdAt ||
            (candEnv.createdAt === earliestEnv.createdAt && candEnv.id < earliestEnv.id)
          ) {
            earliestId = candId;
            earliestEnv = candEnv;
          }
        }
        effectiveParent.set(earliestId, null);
        break;
      }
      pathIndex.set(cur, path.length);
      path.push(cur);
      nodeState.set(cur, 'visiting');
      cur = effectiveParent.get(cur) ?? null;
    }
    for (const id of path) {
      nodeState.set(id, 'done');
    }
  }

  const childrenByParent = new Map<string, CounterpartyLineageEnvelopeInput[]>();
  const roots: CounterpartyLineageEnvelopeInput[] = [];
  for (const env of input.envelopes) {
    const pid = effectiveParent.get(env.id) ?? null;
    if (pid === null) {
      roots.push(env);
    } else {
      const arr = childrenByParent.get(pid);
      if (arr) arr.push(env);
      else childrenByParent.set(pid, [env]);
    }
  }

  const compareChronologicalAsc = (a: CounterpartyLineageEnvelopeInput, b: CounterpartyLineageEnvelopeInput): number =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

  for (const children of childrenByParent.values()) {
    children.sort(compareChronologicalAsc);
  }
  roots.sort(compareChronologicalAsc);

  // Step 2: Traverse each root into a cycle-safe chain and determine its counterparty identity.
  const groupsByKey = new Map<
    string,
    {
      counterpartyKey: string;
      displayName: string;
      email: string | null;
      chains: SignCounterpartyChain[];
      latestActivityAt: string;
    }
  >();

  const toNode = (env: CounterpartyLineageEnvelopeInput, depth: number): SignCounterpartyLineageNode => {
    const ob = obligationByEnvelope.get(env.id);
    const nodeSigners = [...(signersByEnvelope.get(env.id) ?? [])]
      .filter((s) => s.userId === null)
      .sort((a, b) => a.routingOrder - b.routingOrder);
    const emailSet = new Set<string>();
    const signerEmails: string[] = [];
    const roleLabelSet = new Set<string>();
    const signerRoleLabels: string[] = [];
    for (const signer of nodeSigners) {
      const normalizedEmail = signer.email?.trim().toLowerCase() ?? '';
      if (normalizedEmail.length > 0 && !emailSet.has(normalizedEmail)) {
        emailSet.add(normalizedEmail);
        signerEmails.push(normalizedEmail);
      }
      const trimmedRoleLabel = signer.roleLabel?.trim() ?? '';
      if (trimmedRoleLabel.length > 0 && !roleLabelSet.has(trimmedRoleLabel)) {
        roleLabelSet.add(trimmedRoleLabel);
        signerRoleLabels.push(trimmedRoleLabel);
      }
    }
    return {
      id: env.id,
      title: env.title,
      status: env.status,
      sourceKind: env.sourceKind,
      parentEnvelopeId: env.parentEnvelopeId,
      relationshipKind: env.relationshipKind,
      depth,
      createdAt: env.createdAt,
      completedAt: env.completedAt,
      effectiveDate: ob?.effectiveDate ?? null,
      expiryDate: ob?.expiryDate ?? null,
      contractValue: ob?.contractValue ?? null,
      currency: ob?.currency ?? null,
      obligationStatus: ob?.status ?? null,
      sourceFileId: env.sourceFileId,
      signerEmails,
      signerRoleLabels,
    };
  };

  for (const root of roots) {
    const nodes: SignCounterpartyLineageNode[] = [];
    const visited = new Set<string>();
    const stack: Array<{ env: CounterpartyLineageEnvelopeInput; depth: number }> = [{ env: root, depth: 0 }];

    while (stack.length > 0) {
      const current = stack.pop()!;
      if (visited.has(current.env.id)) continue;
      visited.add(current.env.id);
      nodes.push(toNode(current.env, current.depth));

      if (current.depth < MAX_TREE_DEPTH) {
        const children = childrenByParent.get(current.env.id) ?? [];
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i]!;
          if (!visited.has(child.id)) {
            stack.push({ env: child, depth: current.depth + 1 });
          }
        }
      }
    }

    if (nodes.length === 0) continue;

    // Resolve counterparty from root first, then fallback to descendants if root had no external signer.
    let identity: CounterpartyIdentity | null = null;
    for (const node of nodes) {
      identity = resolveEnvelopeCounterparty(
        signersByEnvelope.get(node.id) ?? [],
        obligationByEnvelope.get(node.id),
      );
      if (identity !== null) break;
    }
    if (identity === null) {
      continue;
    }

    const latestTerms = computeChainLatestTerms(nodes, todayIso);
    const chain: SignCounterpartyChain = {
      rootEnvelopeId: root.id,
      nodes,
      latestTerms,
    };

    let chainLatestActivity = root.completedAt ?? root.createdAt;
    for (const node of nodes) {
      const ts = node.completedAt ?? node.createdAt;
      if (ts > chainLatestActivity) chainLatestActivity = ts;
    }

    const existing = groupsByKey.get(identity.key);
    if (existing) {
      existing.chains.push(chain);
      if (chainLatestActivity > existing.latestActivityAt) {
        existing.latestActivityAt = chainLatestActivity;
      }
      // Prefer a real name over an email-as-name fallback if available.
      if (
        existing.email !== null &&
        existing.displayName.toLowerCase() === existing.email &&
        identity.displayName.toLowerCase() !== existing.email
      ) {
        existing.displayName = identity.displayName;
      }
    } else {
      groupsByKey.set(identity.key, {
        counterpartyKey: identity.key,
        displayName: identity.displayName,
        email: identity.email,
        chains: [chain],
        latestActivityAt: chainLatestActivity,
      });
    }
  }

  // Step 3: Build final groups, apply optional search filter, sort, and slice.
  const searchQuery = input.search ? foldCounterpartySearchText(input.search) : '';

  const allGroups: SignCounterpartyGroup[] = [];
  for (const g of groupsByKey.values()) {
    // Sort chains within a partner group: expiring soon first, then most recent activity.
    g.chains.sort((a, b) => {
      if (a.latestTerms.isExpiringSoon !== b.latestTerms.isExpiringSoon) {
        return a.latestTerms.isExpiringSoon ? -1 : 1;
      }
      const aNode = a.nodes[a.nodes.length - 1] ?? a.nodes[0]!;
      const bNode = b.nodes[b.nodes.length - 1] ?? b.nodes[0]!;
      const aTs = aNode.completedAt ?? aNode.createdAt;
      const bTs = bNode.completedAt ?? bNode.createdAt;
      return aTs < bTs ? 1 : aTs > bTs ? -1 : a.rootEnvelopeId < b.rootEnvelopeId ? -1 : 1;
    });

    if (searchQuery.length > 0) {
      const nameMatch = foldCounterpartySearchText(g.displayName).includes(searchQuery);
      const emailMatch = g.email !== null && foldCounterpartySearchText(g.email).includes(searchQuery);
      const nodeMatch = g.chains.some((chain) =>
        chain.nodes.some(
          (node) =>
            foldCounterpartySearchText(node.title).includes(searchQuery) ||
            (node.signerEmails ?? []).some((e) => foldCounterpartySearchText(e).includes(searchQuery)) ||
            (node.signerRoleLabels ?? []).some((lbl) => foldCounterpartySearchText(lbl).includes(searchQuery)),
        ),
      );
      if (!nameMatch && !emailMatch && !nodeMatch) {
        continue;
      }
    }

    let totalContracts = 0;
    let activeCount = 0;
    let expiringCount = 0;
    for (const chain of g.chains) {
      totalContracts += chain.nodes.length;
      if (isChainActive(chain)) activeCount += 1;
      if (chain.latestTerms.isExpiringSoon) expiringCount += 1;
    }

    allGroups.push({
      counterpartyKey: g.counterpartyKey,
      displayName: g.displayName,
      email: g.email,
      totalContracts,
      activeCount,
      expiringCount,
      chains: g.chains,
      latestActivityAt: g.latestActivityAt,
    });
  }

  allGroups.sort((a, b) => {
    if (a.expiringCount !== b.expiringCount) return b.expiringCount - a.expiringCount;
    if (a.latestActivityAt !== b.latestActivityAt) return a.latestActivityAt < b.latestActivityAt ? 1 : -1;
    return a.displayName.localeCompare(b.displayName);
  });

  const totalGroups = allGroups.length;
  const groups = allGroups.slice(0, limit);
  const truncated = totalGroups > limit || Boolean(input.envelopesTruncated);

  return {
    groups,
    totalGroups,
    truncated,
  };
}

const envelopeCounterpartyLineage = defineQuery({
  name: 'sign.envelope.counterparty_lineage',
  input: zSignCounterpartyLineageInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignCounterpartyLineageResult> => {
    assertUser(ctx);

    let envQuery = ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'parent_envelope_id',
        'relationship_kind',
        'source_file_id',
        'created_by',
        'created_at',
        'completed_at',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId);

    envQuery = applyEnvelopeVisibilityFilter(envQuery, ctx);
    envQuery = applyMeetingMinutesVisibilityFilter(envQuery, ctx);

    const rawRows = await envQuery
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(COUNTERPARTY_LINEAGE_ENVELOPE_LIMIT + 1)
      .execute();

    const envelopesTruncated = rawRows.length > COUNTERPARTY_LINEAGE_ENVELOPE_LIMIT;
    const boundedRows = envelopesTruncated ? rawRows.slice(0, COUNTERPARTY_LINEAGE_ENVELOPE_LIMIT) : rawRows;

    // Defense-in-depth in-memory HR visibility guard (meeting_minutes already filtered in SQL via applyMeetingMinutesVisibilityFilter).
    const visibleRows = boundedRows.filter((row) => canAccessEnvelopeRow(ctx, row));

    if (visibleRows.length === 0) {
      return { groups: [], totalGroups: 0, truncated: false };
    }

    const envelopeIds = visibleRows.map((r) => r.id);

    const [signerRows, obligationRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'name', 'email', 'role_label', 'user_id', 'routing_order'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('signer_role', '!=', 'cc')
        .orderBy('routing_order', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_obligation')
        .select([
          'envelope_id',
          'counterparty_name',
          'effective_date',
          'expiry_date',
          'contract_value',
          'currency',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('status', '=', 'confirmed')
        .execute(),
    ]);

    const envelopes: CounterpartyLineageEnvelopeInput[] = visibleRows.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status as SignEnvelopeStatus,
      sourceKind: row.source_kind as SignSourceKind,
      parentEnvelopeId: row.parent_envelope_id,
      relationshipKind: (row.relationship_kind as SignRelationshipKind | null) ?? null,
      createdAt: new Date(row.created_at).toISOString(),
      completedAt: isoOrNull(row.completed_at),
      sourceFileId: row.source_file_id,
    }));

    const signers: CounterpartyLineageSignerInput[] = signerRows.map((s) => ({
      envelopeId: s.envelope_id,
      name: s.name,
      email: s.email,
      roleLabel: s.role_label,
      userId: s.user_id,
      routingOrder: s.routing_order,
    }));

    const obligations: CounterpartyLineageObligationInput[] = obligationRows.map((o) => ({
      envelopeId: o.envelope_id,
      counterpartyName: o.counterparty_name,
      effectiveDate: dateOrNull(o.effective_date),
      expiryDate: dateOrNull(o.expiry_date),
      contractValue: o.contract_value,
      currency: o.currency,
      status: o.status,
    }));

    return buildCounterpartyLineage({
      envelopes,
      signers,
      obligations,
      search: input.search,
      limit: input.limit,
      envelopesTruncated,
    });
  },
});

export const signCounterpartyLineageQueries: SignQueryList = [envelopeCounterpartyLineage];
