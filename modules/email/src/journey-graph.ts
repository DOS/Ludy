// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic DAG helpers for Customer Journey Builder (#13110):
// - Canonical SHA-256 content hashing for R2 human approval binding
// - Vietnam UTC+7 quiet-hours calculation (deterministic, timezone-independent)
// - Pure condition evaluator
// - Zero-side-effect dry-run simulator
import { createHash } from 'node:crypto';
import {
  EMAIL_JOURNEY_DEFAULT_MAX_STEPS,
  EMAIL_JOURNEY_MAX_STEPS_LIMIT,
  validateJourneyGraph,
  type EmailJourneyDryRunResult,
  type EmailJourneyDryRunSample,
  type EmailJourneyDryRunStep,
  type EmailJourneyEdgeBranch,
  type EmailJourneyTriggerKind,
  type JourneyEdge,
  type JourneyGraph,
  type JourneyNode,
} from '@ludy/kernel-contract';

const VIETNAM_OFFSET_MS = 7 * 3_600_000;

export function computeJourneyContentHash(input: {
  topicId: string;
  triggerKind: EmailJourneyTriggerKind;
  graph: JourneyGraph;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  maxStepsPerEnrollment: number;
  maxSendsPer24h: number;
  requiresExternalApproval: boolean;
}): string {
  const canonicalNodes = [...input.graph.nodes].sort((a, b) => a.id.localeCompare(b.id));
  const canonicalEdges = [...input.graph.edges].sort((a, b) =>
    `${a.from}:${a.branch}:${a.to}`.localeCompare(`${b.from}:${b.branch}:${b.to}`),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        topicId: input.topicId,
        triggerKind: input.triggerKind,
        quietHoursEnabled: input.quietHoursEnabled,
        quietStartHour: input.quietStartHour,
        quietEndHour: input.quietEndHour,
        maxStepsPerEnrollment: input.maxStepsPerEnrollment,
        maxSendsPer24h: input.maxSendsPer24h,
        requiresExternalApproval: input.requiresExternalApproval,
        graph: {
          version: input.graph.version,
          entryNodeId: input.graph.entryNodeId,
          nodes: canonicalNodes,
          edges: canonicalEdges,
        },
      }),
    )
    .digest('hex');
}

export function getVietnamHour(date: Date): number {
  const vnMs = date.getTime() + VIETNAM_OFFSET_MS;
  return new Date(vnMs).getUTCHours();
}

export function isHourInQuietWindow(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  // Wraps past midnight (e.g. 21:00 -> 08:00)
  return hour >= startHour || hour < endHour;
}

export function isVietnamQuietHour(date: Date, startHour: number, endHour: number): boolean {
  return isHourInQuietWindow(getVietnamHour(date), startHour, endHour);
}

/**
 * Returns the next UTC Date corresponding to `endHour:00:00` in Vietnam time (UTC+7)
 * when `date` falls inside `[startHour, endHour)`. If already outside quiet hours, returns `date`.
 */
export function nextActiveWindowAfterQuietHours(date: Date, startHour: number, endHour: number): Date {
  if (!isVietnamQuietHour(date, startHour, endHour)) return date;
  const vn = new Date(date.getTime() + VIETNAM_OFFSET_MS);
  const currentHour = vn.getUTCHours();
  const target = new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate(), endHour, 0, 0, 0));
  if (startHour > endHour && currentHour >= startHour) {
    // Next day at endHour:00 VN time
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return new Date(target.getTime() - VIETNAM_OFFSET_MS);
}

export function extractTriggerKindFromGraph(graph: JourneyGraph): EmailJourneyTriggerKind {
  const entry = graph.nodes.find((n) => n.id === graph.entryNodeId);
  if (entry && entry.type === 'trigger') return entry.triggerKind;
  const anyTrigger = graph.nodes.find((n) => n.type === 'trigger');
  return anyTrigger && anyTrigger.type === 'trigger' ? anyTrigger.triggerKind : 'manual';
}

export function evaluateJourneyCondition(
  node: Extract<JourneyNode, { type: 'condition' }>,
  profile: EmailJourneyDryRunSample,
): boolean {
  switch (node.field) {
    case 'email_subscribed':
      return profile.emailSubscribed && !profile.emailSuppressed;
    case 'zns_opted_in':
      return profile.znsOptedIn;
    case 'has_tag': {
      const target = (node.tagValue ?? '').trim().toLowerCase();
      if (!target) return false;
      return profile.tags.some((t) => t.trim().toLowerCase() === target);
    }
    case 'has_open_quote':
      return profile.hasOpenQuote;
    case 'order_count_gte':
      return profile.orderCount >= (node.threshold ?? 1);
    case 'days_inactive_gte':
      return profile.daysInactive >= (node.threshold ?? 30);
    case 'has_replied':
      return profile.hasReplied;
  }
}

export function findNextEdge(
  edges: readonly JourneyEdge[],
  fromId: string,
  branch: EmailJourneyEdgeBranch,
): JourneyEdge | undefined {
  return edges.find((e) => e.from === fromId && e.branch === branch);
}

/**
 * Pure zero-side-effect dry-run simulator walking the journey DAG against a contact/sample profile.
 * Never mutates database state or sends outbound messages.
 */
export function simulateJourneyDryRun(input: {
  graph: JourneyGraph;
  profile: EmailJourneyDryRunSample;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  maxStepsPerEnrollment?: number;
  maxSendsPer24h?: number;
}): EmailJourneyDryRunResult {
  const maxSteps = Math.min(
    Math.max(1, input.maxStepsPerEnrollment ?? EMAIL_JOURNEY_DEFAULT_MAX_STEPS),
    EMAIL_JOURNEY_MAX_STEPS_LIMIT,
  );
  const maxSends = Math.min(Math.max(1, input.maxSendsPer24h ?? 2), 3);

  const check = validateJourneyGraph(input.graph, maxSteps);
  if (!check.valid) {
    return {
      sideEffectsWritten: false,
      messagesSent: 0,
      finalStatus: 'exited',
      totalWaitHours: 0,
      resolvedProfile: input.profile,
      trace: [
        {
          stepIndex: 1,
          nodeId: input.graph.entryNodeId,
          nodeType: 'trigger',
          nodeLabel: 'Graph validation failed',
          branchTaken: null,
          outcome: 'failed',
          summary: check.issues[0]?.message ?? 'Invalid journey graph',
          cumulativeWaitHours: 0,
        },
      ],
    };
  }

  const nodeById = new Map<string, JourneyNode>(input.graph.nodes.map((n) => [n.id, n]));
  const profile: EmailJourneyDryRunSample = {
    ...input.profile,
    tags: [...input.profile.tags],
  };

  const trace: EmailJourneyDryRunStep[] = [];
  let currentId: string | null = input.graph.entryNodeId;
  let stepIndex = 0;
  let cumulativeWaitHours = 0;
  const sendTimestampsHours: number[] = Array.from({ length: profile.sendsLast24h }, () => 0);
  const countActiveSends24h = () => sendTimestampsHours.filter((ts) => cumulativeWaitHours - ts < 24).length;
  let finalStatus: EmailJourneyDryRunResult['finalStatus'] = 'completed';

  while (currentId !== null) {
    stepIndex += 1;
    if (stepIndex > maxSteps) {
      finalStatus = 'max_steps_exceeded';
      break;
    }
    const node = nodeById.get(currentId);
    if (!node) {
      finalStatus = 'exited';
      break;
    }

    const simulatedHour = (profile.simulatedVietnamHour + cumulativeWaitHours) % 24;
    const inQuietHours =
      input.quietHoursEnabled && isHourInQuietWindow(simulatedHour, input.quietStartHour, input.quietEndHour);
    const quietDeferHours = inQuietHours ? (input.quietEndHour - simulatedHour + 24) % 24 || 24 : 0;

    if (node.type === 'trigger') {
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      trace.push({
        stepIndex,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        branchTaken: next ? 'next' : null,
        outcome: 'entered',
        summary: `Triggered (${node.triggerKind})`,
        cumulativeWaitHours,
      });
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'wait') {
      cumulativeWaitHours += node.delayHours;
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      trace.push({
        stepIndex,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        branchTaken: next ? 'next' : null,
        outcome: 'scheduled_wait',
        summary: `Wait ${node.delayHours}h (total ${cumulativeWaitHours}h)`,
        cumulativeWaitHours,
      });
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'condition') {
      const matched = evaluateJourneyCondition(node, profile);
      const branch: EmailJourneyEdgeBranch = matched ? 'yes' : 'no';
      const next = findNextEdge(input.graph.edges, node.id, branch);
      trace.push({
        stepIndex,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        branchTaken: branch,
        outcome: matched ? 'branch_yes' : 'branch_no',
        summary: `Condition "${node.field}" -> ${matched ? 'YES' : 'NO'}`,
        cumulativeWaitHours,
      });
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'action_email') {
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      if (!profile.emailSubscribed || profile.emailSuppressed) {
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: null,
          outcome: 'skipped_consent',
          summary: profile.emailSuppressed
            ? 'Exited journey: address is suppressed'
            : 'Exited journey: contact is not subscribed to topic',
          cumulativeWaitHours,
        });
        finalStatus = 'exited';
        break;
      } else if (countActiveSends24h() >= maxSends) {
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'skipped_freq_cap',
          summary: `Skipped email: 24h send cap reached (${countActiveSends24h()}/${maxSends})`,
          cumulativeWaitHours,
        });
      } else if (inQuietHours) {
        cumulativeWaitHours += quietDeferHours;
        sendTimestampsHours.push(cumulativeWaitHours);
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'deferred_quiet_hours',
          summary: `Deferred to ${String(input.quietEndHour).padStart(2, '0')}:00 VN (quiet hours ${String(input.quietStartHour).padStart(2, '0')}:00-${String(input.quietEndHour).padStart(2, '0')}:00) then would send "${node.subject}"`,
          cumulativeWaitHours,
        });
      } else {
        sendTimestampsHours.push(cumulativeWaitHours);
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'executed',
          summary: `Would queue email "${node.subject}" (dry-run only, 0 sent)`,
          cumulativeWaitHours,
        });
      }
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'action_zns') {
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      if (!profile.znsOptedIn) {
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'skipped_consent',
          summary: 'Skipped Zalo ZNS: no proven ZNS opt-in consent',
          cumulativeWaitHours,
        });
      } else if (countActiveSends24h() >= maxSends) {
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'skipped_freq_cap',
          summary: `Skipped Zalo ZNS: 24h send cap reached (${countActiveSends24h()}/${maxSends})`,
          cumulativeWaitHours,
        });
      } else if (inQuietHours) {
        cumulativeWaitHours += quietDeferHours;
        sendTimestampsHours.push(cumulativeWaitHours);
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'deferred_quiet_hours',
          summary: `Deferred Zalo ZNS (${node.templateCode}) to ${String(input.quietEndHour).padStart(2, '0')}:00 VN (quiet hours)`,
          cumulativeWaitHours,
        });
      } else {
        sendTimestampsHours.push(cumulativeWaitHours);
        trace.push({
          stepIndex,
          nodeId: node.id,
          nodeType: node.type,
          nodeLabel: node.label,
          branchTaken: next ? 'next' : null,
          outcome: 'executed',
          summary: `Would dispatch Zalo ZNS "${node.templateCode}" (dry-run only, 0 sent)`,
          cumulativeWaitHours,
        });
      }
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'action_tag') {
      const normalized = node.tag.trim().toLowerCase();
      if (node.operation === 'add') {
        if (!profile.tags.some((t) => t.trim().toLowerCase() === normalized)) {
          profile.tags.push(node.tag);
        }
      } else {
        profile.tags = profile.tags.filter((t) => t.trim().toLowerCase() !== normalized);
      }
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      trace.push({
        stepIndex,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        branchTaken: next ? 'next' : null,
        outcome: 'executed',
        summary: node.operation === 'add' ? `Would add tag "${node.tag}"` : `Would remove tag "${node.tag}"`,
        cumulativeWaitHours,
      });
      currentId = next?.to ?? null;
      continue;
    }

    if (node.type === 'action_crm_task') {
      const next = findNextEdge(input.graph.edges, node.id, 'next');
      trace.push({
        stepIndex,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        branchTaken: next ? 'next' : null,
        outcome: 'executed',
        summary: `Would create follow-up task "${node.taskTitle}" (due in ${node.dueInHours}h)`,
        cumulativeWaitHours,
      });
      currentId = next?.to ?? null;
      continue;
    }

    // exit node
    trace.push({
      stepIndex,
      nodeId: node.id,
      nodeType: node.type,
      nodeLabel: node.label,
      branchTaken: null,
      outcome: 'exited',
      summary: 'Completed journey exit node',
      cumulativeWaitHours,
    });
    finalStatus = 'completed';
    currentId = null;
  }

  return {
    sideEffectsWritten: false,
    messagesSent: 0,
    finalStatus,
    totalWaitHours: cumulativeWaitHours,
    resolvedProfile: profile,
    trace,
  };
}
