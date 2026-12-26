// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Multi-Branch Customer Journey DAG validation, 4 SME templates, Vietnam quiet hours (UTC+7),
// and zero-side-effect dry-run simulation (Wave J3, #13110).
import { describe, expect, it } from 'vitest';
import {
  EMAIL_JOURNEY_MAX_NODES,
  EMAIL_JOURNEY_TEMPLATES,
  findUnsupportedLiveJourneyIssues,
  validateJourneyGraph,
  type JourneyGraph,
} from '@ludy/kernel-contract';
import {
  computeJourneyContentHash,
  getVietnamHour,
  isHourInQuietWindow,
  isVietnamQuietHour,
  nextActiveWindowAfterQuietHours,
  simulateJourneyDryRun,
} from '../src/journey-graph.ts';

describe('Customer Journey DAG validator and 4 SME templates (#13110)', () => {
  it('validates all 4 built-in Vietnamese SME templates in both vi and en with zero unsupported live nodes', () => {
    expect(EMAIL_JOURNEY_TEMPLATES).toHaveLength(4);
    for (const tpl of EMAIL_JOURNEY_TEMPLATES) {
      for (const locale of ['vi', 'en'] as const) {
        const graph = tpl.buildGraph(locale);
        const result = validateJourneyGraph(graph, 25);
        expect(result.valid, `${tpl.key} (${locale}) issues: ${JSON.stringify(result.issues)}`).toBe(true);
        expect(result.issues).toHaveLength(0);
        expect(result.hasExternalActions).toBe(true);
        expect(
          findUnsupportedLiveJourneyIssues(graph),
          `${tpl.key} (${locale}) live capability issues`,
        ).toHaveLength(0);

        // Every template path from an action_email to a has_replied condition must cross a wait node
        // so the reply check does not run in the same tick before the email is sent.
        const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
        for (const node of graph.nodes) {
          if (node.type !== 'action_email') continue;
          const stack: Array<{ id: string; crossedWait: boolean }> = [{ id: node.id, crossedWait: false }];
          while (stack.length > 0) {
            const curr = stack.pop()!;
            for (const edge of graph.edges) {
              if (edge.from !== curr.id) continue;
              const nextNode = nodeById.get(edge.to);
              if (!nextNode) continue;
              const nextWait = curr.crossedWait || (nextNode.type === 'wait' && nextNode.delayHours > 0);
              if (nextNode.type === 'condition' && nextNode.field === 'has_replied') {
                expect(
                  curr.crossedWait,
                  `${tpl.key} (${locale}): path ${node.id} -> ${nextNode.id} must cross a wait node`,
                ).toBe(true);
              }
              stack.push({ id: nextNode.id, crossedWait: nextWait });
            }
          }
        }
      }
    }
  });

  it('flags unsupported triggers, action_zns, and unbacked CRM conditions via findUnsupportedLiveJourneyIssues', () => {
    const unsupportedGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'quote_unaccepted' },
        { id: 'c1', type: 'condition', label: 'Open quote?', field: 'has_open_quote' },
        {
          id: 'z1',
          type: 'action_zns',
          label: 'Send ZNS',
          templateCode: 'care_v1',
          previewText: 'Test ZNS preview',
        },
        { id: 'e1', type: 'exit', label: 'Done' },
      ],
      edges: [
        { from: 't1', to: 'c1', branch: 'next' },
        { from: 'c1', to: 'z1', branch: 'yes' },
        { from: 'c1', to: 'e1', branch: 'no' },
        { from: 'z1', to: 'e1', branch: 'next' },
      ],
    };
    const issues = findUnsupportedLiveJourneyIssues(unsupportedGraph);
    expect(issues.map((i) => i.code)).toEqual([
      'JOURNEY_TRIGGER_UNSUPPORTED',
      'JOURNEY_CONDITION_UNSUPPORTED',
      'JOURNEY_ZNS_NOT_ENABLED',
    ]);

    const hasTagGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'c1', type: 'condition', label: 'VIP tag?', field: 'has_tag', tagValue: 'vip' },
        { id: 'e1', type: 'exit', label: 'Done' },
      ],
      edges: [
        { from: 't1', to: 'c1', branch: 'next' },
        { from: 'c1', to: 'e1', branch: 'yes' },
        { from: 'c1', to: 'e1', branch: 'no' },
      ],
    };
    expect(findUnsupportedLiveJourneyIssues(hasTagGraph).map((i) => i.code)).toEqual([
      'JOURNEY_CONDITION_UNSUPPORTED',
    ]);
  });

  it('rejects cyclic graphs (back-edge loop)', () => {
    const cyclic: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'w1', type: 'wait', label: 'Wait 1h', delayHours: 1 },
        { id: 'w2', type: 'wait', label: 'Wait 2h', delayHours: 2 },
        { id: 'e1', type: 'exit', label: 'Done' },
      ],
      edges: [
        { from: 't1', to: 'w1', branch: 'next' },
        { from: 'w1', to: 'w2', branch: 'next' },
        { from: 'w2', to: 'w1', branch: 'next' },
      ],
    };
    const res = validateJourneyGraph(cyclic, 25);
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === 'CYCLE_DETECTED')).toBe(true);
  });

  it('rejects self-loops, >25 nodes, unreachable nodes, and incomplete condition branches', () => {
    const selfLoop: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'w1', type: 'wait', label: 'Wait', delayHours: 1 },
        { id: 'e1', type: 'exit', label: 'End' },
      ],
      edges: [
        { from: 't1', to: 'w1', branch: 'next' },
        { from: 'w1', to: 'w1', branch: 'next' },
      ],
    };
    expect(validateJourneyGraph(selfLoop, 25).issues.some((i) => i.code === 'SELF_LOOP')).toBe(true);

    const tooManyNodes: JourneyGraph = {
      version: 1,
      entryNodeId: 'n0',
      nodes: [
        { id: 'n0', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        ...Array.from({ length: EMAIL_JOURNEY_MAX_NODES }, (_, idx) => ({
          id: `n${idx + 1}`,
          type: 'wait' as const,
          label: `Wait ${idx + 1}`,
          delayHours: 1,
        })),
      ],
      edges: [],
    };
    expect(validateJourneyGraph(tooManyNodes, 25).issues.some((i) => i.code === 'TOO_MANY_NODES')).toBe(true);

    const missingNoBranch: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'c1', type: 'condition', label: 'Has ZNS?', field: 'zns_opted_in' },
        { id: 'e1', type: 'exit', label: 'End' },
        { id: 'orphan', type: 'action_tag', label: 'Orphan', tag: 'vip', operation: 'add' },
      ],
      edges: [
        { from: 't1', to: 'c1', branch: 'next' },
        { from: 'c1', to: 'e1', branch: 'yes' },
      ],
    };
    const res = validateJourneyGraph(missingNoBranch, 25);
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === 'CONDITION_MISSING_BRANCH')).toBe(true);
    expect(res.issues.some((i) => i.code === 'UNREACHABLE_NODE')).toBe(true);
  });

  it('produces deterministic SHA-256 content hashes that change when graph changes', () => {
    const graphA = EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi');
    const graphB = EMAIL_JOURNEY_TEMPLATES[1]!.buildGraph('vi');
    const hash1 = computeJourneyContentHash({
      triggerKind: 'topic_subscribed',
      topicId: '11111111-1111-4111-8111-111111111111',
      graph: graphA,
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
      requiresExternalApproval: true,
    });
    const hash2 = computeJourneyContentHash({
      triggerKind: 'topic_subscribed',
      topicId: '11111111-1111-4111-8111-111111111111',
      graph: graphA,
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
      requiresExternalApproval: true,
    });
    const hash3 = computeJourneyContentHash({
      triggerKind: 'topic_subscribed',
      topicId: '11111111-1111-4111-8111-111111111111',
      graph: graphB,
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
      requiresExternalApproval: true,
    });
    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1).not.toBe(hash3);
  });
});

describe('Vietnam quiet hours (UTC+7) helpers (#13110)', () => {
  it('handles overnight wraparound 21:00 -> 08:00 UTC+7 accurately', () => {
    // 15:00 UTC = 22:00 UTC+7 (quiet)
    const lateNight = new Date('2026-12-20T15:00:00.000Z');
    expect(getVietnamHour(lateNight)).toBe(22);
    expect(isHourInQuietWindow(22, 21, 8)).toBe(true);
    expect(isVietnamQuietHour(lateNight, 21, 8)).toBe(true);

    // Next active window should be 08:00 UTC+7 next morning = 01:00 UTC next day
    const nextActive = nextActiveWindowAfterQuietHours(lateNight, 21, 8);
    expect(getVietnamHour(nextActive)).toBe(8);
    expect(nextActive.toISOString()).toBe('2026-12-21T01:00:00.000Z');

    // 03:00 UTC = 10:00 UTC+7 (active)
    const morning = new Date('2026-12-20T03:00:00.000Z');
    expect(getVietnamHour(morning)).toBe(10);
    expect(isVietnamQuietHour(morning, 21, 8)).toBe(false);
    expect(nextActiveWindowAfterQuietHours(morning, 21, 8).toISOString()).toBe(morning.toISOString());
  });
});

describe('Zero-side-effect dry-run simulator (#13110)', () => {
  it('traces Yes vs No branches, consent guards, quiet hours, and 24h cap with 0 messages sent', () => {
    const welcomeGraph = EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi');

    const withZns = simulateJourneyDryRun({
      graph: welcomeGraph,
      profile: {
        emailSubscribed: true,
        emailSuppressed: false,
        znsOptedIn: true,
        hasOpenQuote: false,
        orderCount: 1,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
    });
    expect(withZns.sideEffectsWritten).toBe(false);
    expect(withZns.messagesSent).toBe(0);
    expect(withZns.finalStatus).toBe('completed');
    expect(withZns.totalWaitHours).toBe(48);
    expect(withZns.trace.some((s) => s.nodeId === 'cond_zns_optin' && s.outcome === 'branch_yes')).toBe(true);
    expect(withZns.trace.some((s) => s.nodeId === 'task_zalo_welcome' && s.outcome === 'executed')).toBe(true);

    // Legacy action_zns graph must fail closed in dry-run (never report executed).
    const znsGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'z1',
          type: 'action_zns',
          label: 'Send ZNS',
          templateCode: 'care_v1',
          previewText: 'ZNS message',
        },
        { id: 'e1', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 't1', to: 'z1', branch: 'next' },
        { from: 'z1', to: 'e1', branch: 'next' },
      ],
    };
    const znsDryRun = simulateJourneyDryRun({
      graph: znsGraph,
      profile: {
        emailSubscribed: true,
        emailSuppressed: false,
        znsOptedIn: true,
        hasOpenQuote: false,
        orderCount: 0,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
    });
    expect(znsDryRun.finalStatus).toBe('exited');
    expect(znsDryRun.messagesSent).toBe(0);
    expect(znsDryRun.trace.some((s) => s.nodeId === 'z1' && s.outcome === 'failed')).toBe(true);
    expect(znsDryRun.trace.some((s) => s.nodeId === 'z1' && s.outcome === 'executed')).toBe(false);

    // Unsupported trigger and unbacked conditions must also fail closed in dry-run (parity with live worker).
    const badTriggerDryRun = simulateJourneyDryRun({
      graph: {
        version: 1,
        entryNodeId: 't1',
        nodes: [
          { id: 't1', type: 'trigger', label: 'Unwired', triggerKind: 'quote_unaccepted' },
          { id: 'e1', type: 'exit', label: 'Exit' },
        ],
        edges: [{ from: 't1', to: 'e1', branch: 'next' }],
      },
      profile: {
        emailSubscribed: true,
        emailSuppressed: false,
        znsOptedIn: false,
        hasOpenQuote: true,
        orderCount: 0,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
    });
    expect(badTriggerDryRun.finalStatus).toBe('exited');
    expect(badTriggerDryRun.trace).toHaveLength(1);
    expect(badTriggerDryRun.trace[0]).toMatchObject({ nodeId: 't1', outcome: 'failed' });

    for (const unbackedField of ['has_tag', 'has_open_quote', 'order_count_gte', 'days_inactive_gte'] as const) {
      const badCondDryRun = simulateJourneyDryRun({
        graph: {
          version: 1,
          entryNodeId: 't1',
          nodes: [
            { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
            { id: 'c1', type: 'condition', label: 'Unbacked', field: unbackedField, tagValue: 'vip', threshold: 1 },
            { id: 'e1', type: 'exit', label: 'Exit' },
          ],
          edges: [
            { from: 't1', to: 'c1', branch: 'next' },
            { from: 'c1', to: 'e1', branch: 'yes' },
            { from: 'c1', to: 'e1', branch: 'no' },
          ],
        },
        profile: {
          emailSubscribed: true,
          emailSuppressed: false,
          znsOptedIn: false,
          hasOpenQuote: true,
          orderCount: 5,
          daysInactive: 60,
          hasReplied: false,
          sendsLast24h: 0,
          tags: ['vip'],
          simulatedVietnamHour: 10,
        },
        quietHoursEnabled: false,
        quietStartHour: 21,
        quietEndHour: 8,
      });
      expect(badCondDryRun.finalStatus).toBe('exited');
      expect(badCondDryRun.trace.some((s) => s.nodeId === 'c1' && s.outcome === 'failed')).toBe(true);
      expect(badCondDryRun.trace.some((s) => s.nodeId === 'c1' && (s.outcome === 'branch_yes' || s.outcome === 'branch_no'))).toBe(
        false,
      );
    }

    const withoutZnsDuringQuietHours = simulateJourneyDryRun({
      graph: welcomeGraph,
      profile: {
        emailSubscribed: true,
        emailSuppressed: false,
        znsOptedIn: false,
        hasOpenQuote: false,
        orderCount: 1,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 23,
      },
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
    });
    expect(withoutZnsDuringQuietHours.messagesSent).toBe(0);
    expect(withoutZnsDuringQuietHours.totalWaitHours).toBe(57);
    expect(withoutZnsDuringQuietHours.trace.some((s) => s.nodeId === 'email_welcome_1' && s.outcome === 'deferred_quiet_hours')).toBe(true);
    expect(withoutZnsDuringQuietHours.trace.some((s) => s.nodeId === 'cond_zns_optin' && s.outcome === 'branch_no')).toBe(true);
    expect(withoutZnsDuringQuietHours.trace.some((s) => s.nodeId === 'email_followup_2')).toBe(true);

    const unsubscribed = simulateJourneyDryRun({
      graph: welcomeGraph,
      profile: {
        emailSubscribed: false,
        emailSuppressed: false,
        znsOptedIn: false,
        hasOpenQuote: false,
        orderCount: 0,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
    });
    expect(unsubscribed.finalStatus).toBe('exited');
    expect(unsubscribed.trace.some((s) => s.outcome === 'skipped_consent')).toBe(true);
  });
});
