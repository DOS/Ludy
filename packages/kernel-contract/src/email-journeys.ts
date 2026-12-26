// SPDX-License-Identifier: AGPL-3.0-only
// Multi-branch Customer Journey Builder contract (Wave J3, #13110):
// - Strict DAG graph types, schemas, and validator (acyclic, max 25 nodes, allowed node whitelist)
// - 4 ready-to-use 1-click Vietnamese SME journey templates (VI + EN)
// - Dry-run preview simulation types (read-only, zero side effects)
// - Uy operational recommendation & step-copy draft schemas (tainted drafts, human-approved)
import { z } from 'zod';
import { zEmailBlocks, zEmailTemplateLocale, type EmailBlock, type EmailTemplateLocale } from './email.ts';
import { zId } from './schemas.ts';

export const EMAIL_JOURNEY_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'] as const;
export type EmailJourneyStatus = (typeof EMAIL_JOURNEY_STATUSES)[number];

export const EMAIL_JOURNEY_TRIGGER_KINDS = [
  'topic_subscribed',
  'contact_created',
  'quote_unaccepted',
  'order_completed',
  'tag_added',
  'inactive_30d',
  'manual',
] as const;
export type EmailJourneyTriggerKind = (typeof EMAIL_JOURNEY_TRIGGER_KINDS)[number];

/** Trigger kinds wired for live enrollment (auto-enroll on topic subscribe + explicit manual enrollment). */
export const EMAIL_JOURNEY_LIVE_TRIGGER_KINDS = ['topic_subscribed', 'manual'] as const;
export type EmailJourneyLiveTriggerKind = (typeof EMAIL_JOURNEY_LIVE_TRIGGER_KINDS)[number];

export const EMAIL_JOURNEY_TEMPLATE_KEYS = [
  'welcome_new_customer',
  'abandoned_quote_48h',
  'post_purchase_vip',
  'winback_30d',
] as const;
export type EmailJourneyTemplateKey = (typeof EMAIL_JOURNEY_TEMPLATE_KEYS)[number];

export const EMAIL_JOURNEY_NODE_TYPES = [
  'trigger',
  'wait',
  'condition',
  'action_email',
  'action_zns',
  'action_tag',
  'action_crm_task',
  'exit',
] as const;
export type EmailJourneyNodeType = (typeof EMAIL_JOURNEY_NODE_TYPES)[number];

/** Node types currently enabled for live journey execution (action_zns is gated until ZNS delivery worker is wired). */
export const EMAIL_JOURNEY_LIVE_NODE_TYPES = [
  'trigger',
  'wait',
  'condition',
  'action_email',
  'action_tag',
  'action_crm_task',
  'exit',
] as const;
export type EmailJourneyLiveNodeType = (typeof EMAIL_JOURNEY_LIVE_NODE_TYPES)[number];

export const EMAIL_JOURNEY_EDGE_BRANCHES = ['next', 'yes', 'no'] as const;
export type EmailJourneyEdgeBranch = (typeof EMAIL_JOURNEY_EDGE_BRANCHES)[number];

export const EMAIL_JOURNEY_ENROLLMENT_STATUSES = [
  'active',
  'waiting',
  'completed',
  'exited',
  'paused',
  'failed',
] as const;
export type EmailJourneyEnrollmentStatus = (typeof EMAIL_JOURNEY_ENROLLMENT_STATUSES)[number];

export const EMAIL_JOURNEY_EXIT_REASONS = [
  'completed_exit_node',
  'unsubscribed',
  'suppressed',
  'zns_no_consent',
  'manual_stop',
  'journey_paused',
  'journey_archived',
  'max_steps_exceeded',
  'node_missing',
  'contact_erased',
  'guard_paused',
] as const;
export type EmailJourneyExitReason = (typeof EMAIL_JOURNEY_EXIT_REASONS)[number];

export const EMAIL_JOURNEY_STEP_OUTCOMES = [
  'entered',
  'scheduled_wait',
  'branch_yes',
  'branch_no',
  'executed',
  'skipped_consent',
  'skipped_freq_cap',
  'deferred_quiet_hours',
  'deferred_cap',
  'deferred_domain',
  'exited',
  'failed',
] as const;
export type EmailJourneyStepOutcome = (typeof EMAIL_JOURNEY_STEP_OUTCOMES)[number];

export const EMAIL_JOURNEY_CONDITION_FIELDS = [
  'email_subscribed',
  'zns_opted_in',
  'has_tag',
  'has_open_quote',
  'order_count_gte',
  'days_inactive_gte',
  'has_replied',
] as const;
export type EmailJourneyConditionField = (typeof EMAIL_JOURNEY_CONDITION_FIELDS)[number];

/** Condition fields backed by live data at journey execution time. */
export const EMAIL_JOURNEY_LIVE_CONDITION_FIELDS = [
  'email_subscribed',
  'zns_opted_in',
  'has_replied',
] as const;
export type EmailJourneyLiveConditionField = (typeof EMAIL_JOURNEY_LIVE_CONDITION_FIELDS)[number];

export const EMAIL_JOURNEY_MAX_NODES = 25 as const;
export const EMAIL_JOURNEY_MAX_EDGES = 50 as const;
export const EMAIL_JOURNEY_MAX_STEPS_LIMIT = 50 as const;
export const EMAIL_JOURNEY_DEFAULT_MAX_STEPS = 25 as const;
export const EMAIL_JOURNEY_MAX_WAIT_HOURS = 2160 as const; // 90 days
export const EMAIL_JOURNEY_MAX_SENDS_24H = 3 as const;

const NODE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const NO_CNTRL_RE = /^[^\p{Cc}]*$/u;

export const zJourneyNodeId = z.string().trim().min(1).max(64).regex(NODE_ID_RE);
const zSafeLabel = z.string().trim().min(1).max(120).regex(NO_CNTRL_RE);
const zSafeTag = z.string().trim().min(1).max(50).regex(NO_CNTRL_RE);

export const zJourneyTriggerNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('trigger'),
  label: zSafeLabel,
  triggerKind: z.enum(EMAIL_JOURNEY_TRIGGER_KINDS),
  triggerTag: zSafeTag.nullable().optional(),
});

export const zJourneyWaitNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('wait'),
  label: zSafeLabel,
  delayHours: z.number().int().min(0).max(EMAIL_JOURNEY_MAX_WAIT_HOURS),
});

export const zJourneyConditionNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('condition'),
  label: zSafeLabel,
  field: z.enum(EMAIL_JOURNEY_CONDITION_FIELDS),
  tagValue: zSafeTag.nullable().optional(),
  threshold: z.number().int().min(0).max(10_000).nullable().optional(),
});

export const zJourneyActionEmailNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('action_email'),
  label: zSafeLabel,
  locale: zEmailTemplateLocale.default('vi'),
  subject: z.string().trim().min(1).max(200).regex(NO_CNTRL_RE),
  preheader: z.string().trim().max(200).regex(NO_CNTRL_RE).nullable().optional(),
  blocks: zEmailBlocks,
});

export const zJourneyActionZnsNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('action_zns'),
  label: zSafeLabel,
  templateCode: z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_.-]+$/),
  previewText: z.string().trim().min(1).max(400).regex(NO_CNTRL_RE),
});

export const zJourneyActionTagNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('action_tag'),
  label: zSafeLabel,
  tag: zSafeTag,
  operation: z.enum(['add', 'remove']).default('add'),
});

export const zJourneyActionCrmTaskNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('action_crm_task'),
  label: zSafeLabel,
  taskTitle: z.string().trim().min(1).max(200).regex(NO_CNTRL_RE),
  taskDescription: z.string().trim().max(500).regex(NO_CNTRL_RE).nullable().optional(),
  dueInHours: z.number().int().min(1).max(720).default(24),
});

export const zJourneyExitNode = z.strictObject({
  id: zJourneyNodeId,
  type: z.literal('exit'),
  label: zSafeLabel,
});

export const zJourneyNode = z.discriminatedUnion('type', [
  zJourneyTriggerNode,
  zJourneyWaitNode,
  zJourneyConditionNode,
  zJourneyActionEmailNode,
  zJourneyActionZnsNode,
  zJourneyActionTagNode,
  zJourneyActionCrmTaskNode,
  zJourneyExitNode,
]);
export type JourneyNode = z.infer<typeof zJourneyNode>;

export const zJourneyEdge = z.strictObject({
  from: zJourneyNodeId,
  to: zJourneyNodeId,
  branch: z.enum(EMAIL_JOURNEY_EDGE_BRANCHES),
});
export type JourneyEdge = z.infer<typeof zJourneyEdge>;

export const zJourneyGraph = z.strictObject({
  version: z.literal(1),
  entryNodeId: zJourneyNodeId,
  nodes: z.array(zJourneyNode).min(2).max(EMAIL_JOURNEY_MAX_NODES),
  edges: z.array(zJourneyEdge).min(1).max(EMAIL_JOURNEY_MAX_EDGES),
});
export type JourneyGraph = z.infer<typeof zJourneyGraph>;

export type JourneyGraphValidationIssueCode =
  | 'INVALID_SCHEMA'
  | 'TOO_MANY_NODES'
  | 'DUPLICATE_NODE_ID'
  | 'MISSING_ENTRY_NODE'
  | 'ENTRY_MUST_BE_TRIGGER'
  | 'MULTIPLE_TRIGGERS'
  | 'UNKNOWN_EDGE_NODE'
  | 'SELF_LOOP'
  | 'CYCLE_DETECTED'
  | 'INVALID_EDGE_BRANCH'
  | 'DUPLICATE_EDGE_BRANCH'
  | 'EXIT_HAS_OUTGOING_EDGE'
  | 'CONDITION_MISSING_BRANCH'
  | 'UNREACHABLE_NODE'
  | 'MISSING_EXIT_NODE'
  | 'MAX_DEPTH_EXCEEDED';

export interface JourneyGraphValidationIssue {
  code: JourneyGraphValidationIssueCode;
  nodeId?: string | undefined;
  message: string;
}

export interface JourneyGraphValidationResult {
  valid: boolean;
  issues: JourneyGraphValidationIssue[];
  maxDepth: number;
  hasExternalActions: boolean;
}

/**
 * Strictly validates a Customer Journey graph as a bounded DAG:
 * - Strict schema & allowed node types (`trigger|wait|condition|action_email|action_zns|action_tag|action_crm_task|exit`)
 * - Max 25 nodes, unique node IDs, exactly 1 trigger node at `entryNodeId`, at least 1 exit node
 * - No self-loops, no cycles (DFS 3-color detection), all nodes reachable from `entryNodeId`
 * - Strict branch rules (`condition` requires `yes` and `no`; `exit` has 0 outgoing; others use at most 1 `next`)
 * - Longest path depth does not exceed `maxSteps`
 */
export function validateJourneyGraph(
  rawGraph: unknown,
  maxSteps: number = EMAIL_JOURNEY_DEFAULT_MAX_STEPS,
): JourneyGraphValidationResult {
  const issues: JourneyGraphValidationIssue[] = [];
  if (rawGraph && typeof rawGraph === 'object' && 'nodes' in rawGraph) {
    const rawNodes = (rawGraph as { nodes?: unknown }).nodes;
    if (Array.isArray(rawNodes) && rawNodes.length > EMAIL_JOURNEY_MAX_NODES) {
      issues.push({
        code: 'TOO_MANY_NODES',
        message: `Journey cannot exceed ${EMAIL_JOURNEY_MAX_NODES} nodes`,
      });
      return { valid: false, issues, maxDepth: 0, hasExternalActions: false };
    }
  }

  const parsed = zJourneyGraph.safeParse(rawGraph);
  if (!parsed.success) {
    issues.push({
      code: 'INVALID_SCHEMA',
      message: parsed.error.issues[0]?.message ?? 'Invalid journey graph structure',
    });
    return { valid: false, issues, maxDepth: 0, hasExternalActions: false };
  }

  const graph = parsed.data;
  const nodeById = new Map<string, JourneyNode>();
  let triggerCount = 0;
  let exitCount = 0;
  let hasExternalActions = false;

  for (const node of graph.nodes) {
    if (nodeById.has(node.id)) {
      issues.push({
        code: 'DUPLICATE_NODE_ID',
        nodeId: node.id,
        message: `Duplicate node ID "${node.id}"`,
      });
      continue;
    }
    nodeById.set(node.id, node);
    if (node.type === 'trigger') triggerCount += 1;
    if (node.type === 'exit') exitCount += 1;
    if (node.type === 'action_email' || node.type === 'action_zns') hasExternalActions = true;
  }

  const entryNode = nodeById.get(graph.entryNodeId);
  if (!entryNode) {
    issues.push({
      code: 'MISSING_ENTRY_NODE',
      nodeId: graph.entryNodeId,
      message: `Entry node "${graph.entryNodeId}" does not exist`,
    });
  } else if (entryNode.type !== 'trigger') {
    issues.push({
      code: 'ENTRY_MUST_BE_TRIGGER',
      nodeId: entryNode.id,
      message: 'Entry node must be of type "trigger"',
    });
  }

  if (triggerCount > 1) {
    issues.push({
      code: 'MULTIPLE_TRIGGERS',
      message: 'Journey may contain only one trigger node',
    });
  }

  if (exitCount === 0) {
    issues.push({
      code: 'MISSING_EXIT_NODE',
      message: 'Journey must include at least one exit node',
    });
  }

  const outgoing = new Map<string, JourneyEdge[]>();
  for (const node of graph.nodes) outgoing.set(node.id, []);

  for (const edge of graph.edges) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode) {
      issues.push({
        code: 'UNKNOWN_EDGE_NODE',
        nodeId: !fromNode ? edge.from : edge.to,
        message: `Edge references unknown node (${edge.from} -> ${edge.to})`,
      });
      continue;
    }
    if (edge.from === edge.to) {
      issues.push({
        code: 'SELF_LOOP',
        nodeId: edge.from,
        message: `Node "${edge.from}" cannot loop to itself`,
      });
      continue;
    }
    if (fromNode.type === 'exit') {
      issues.push({
        code: 'EXIT_HAS_OUTGOING_EDGE',
        nodeId: fromNode.id,
        message: `Exit node "${fromNode.id}" cannot have outgoing edges`,
      });
      continue;
    }
    if (fromNode.type === 'condition' && edge.branch !== 'yes' && edge.branch !== 'no') {
      issues.push({
        code: 'INVALID_EDGE_BRANCH',
        nodeId: fromNode.id,
        message: `Condition node "${fromNode.id}" only allows "yes" or "no" branches`,
      });
      continue;
    }
    if (fromNode.type !== 'condition' && edge.branch !== 'next') {
      issues.push({
        code: 'INVALID_EDGE_BRANCH',
        nodeId: fromNode.id,
        message: `Node "${fromNode.id}" (${fromNode.type}) only allows "next" branch`,
      });
      continue;
    }

    const list = outgoing.get(edge.from)!;
    if (list.some((existing) => existing.branch === edge.branch)) {
      issues.push({
        code: 'DUPLICATE_EDGE_BRANCH',
        nodeId: edge.from,
        message: `Duplicate "${edge.branch}" branch from node "${edge.from}"`,
      });
      continue;
    }
    list.push(edge);
  }

  for (const node of graph.nodes) {
    const outs = outgoing.get(node.id) ?? [];
    if (node.type === 'condition') {
      const hasYes = outs.some((e) => e.branch === 'yes');
      const hasNo = outs.some((e) => e.branch === 'no');
      if (!hasYes || !hasNo) {
        issues.push({
          code: 'CONDITION_MISSING_BRANCH',
          nodeId: node.id,
          message: `Condition node "${node.id}" must connect both "yes" and "no" branches`,
        });
      }
    }
  }

  // 3-color DFS cycle detection across all nodes (0 = unvisited, 1 = visiting, 2 = done)
  const color = new Map<string, 0 | 1 | 2>();
  let cycleFound = false;
  const dfsCycle = (nodeId: string) => {
    color.set(nodeId, 1);
    for (const edge of outgoing.get(nodeId) ?? []) {
      const c = color.get(edge.to) ?? 0;
      if (c === 1) {
        cycleFound = true;
        issues.push({
          code: 'CYCLE_DETECTED',
          nodeId: edge.to,
          message: `Cycle detected at edge ${edge.from} -> ${edge.to}`,
        });
      } else if (c === 0) {
        dfsCycle(edge.to);
      }
    }
    color.set(nodeId, 2);
  };
  for (const node of graph.nodes) {
    if ((color.get(node.id) ?? 0) === 0) {
      dfsCycle(node.id);
    }
  }

  // Reachability & longest path depth from entryNodeId (when acyclic & entry exists)
  let maxDepth = 0;
  if (entryNode && !cycleFound) {
    const visited = new Set<string>();
    const memoDepth = new Map<string, number>();

    const computeDepth = (nodeId: string): number => {
      visited.add(nodeId);
      const cached = memoDepth.get(nodeId);
      if (cached !== undefined) return cached;
      const outs = outgoing.get(nodeId) ?? [];
      let best = 1;
      for (const edge of outs) {
        best = Math.max(best, 1 + computeDepth(edge.to));
      }
      memoDepth.set(nodeId, best);
      return best;
    };

    maxDepth = computeDepth(entryNode.id);
    for (const node of graph.nodes) {
      if (!visited.has(node.id)) {
        issues.push({
          code: 'UNREACHABLE_NODE',
          nodeId: node.id,
          message: `Node "${node.id}" is not reachable from entry node "${entryNode.id}"`,
        });
      }
    }

    const effectiveCap = Math.min(Math.max(1, maxSteps), EMAIL_JOURNEY_MAX_STEPS_LIMIT);
    if (maxDepth > effectiveCap) {
      issues.push({
        code: 'MAX_DEPTH_EXCEEDED',
        message: `Journey depth (${maxDepth}) exceeds maximum step limit (${effectiveCap})`,
      });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    maxDepth,
    hasExternalActions,
  };
}

export type JourneyLiveCapabilityIssueCode =
  | 'JOURNEY_ZNS_NOT_ENABLED'
  | 'JOURNEY_TRIGGER_UNSUPPORTED'
  | 'JOURNEY_CONDITION_UNSUPPORTED';

export interface JourneyLiveCapabilityIssue {
  code: JourneyLiveCapabilityIssueCode;
  nodeId: string;
  message: string;
}

const LIVE_TRIGGER_SET: ReadonlySet<string> = new Set(EMAIL_JOURNEY_LIVE_TRIGGER_KINDS);
const LIVE_CONDITION_SET: ReadonlySet<string> = new Set(EMAIL_JOURNEY_LIVE_CONDITION_FIELDS);

/**
 * Checks whether every trigger, node action, and condition field in a journey graph
 * is backed by live delivery/data wiring (fail-closed guard for save, activation, and execution).
 */
export function findUnsupportedLiveJourneyIssues(graph: JourneyGraph): JourneyLiveCapabilityIssue[] {
  const issues: JourneyLiveCapabilityIssue[] = [];
  for (const node of graph.nodes) {
    if (node.type === 'trigger' && !LIVE_TRIGGER_SET.has(node.triggerKind)) {
      issues.push({
        code: 'JOURNEY_TRIGGER_UNSUPPORTED',
        nodeId: node.id,
        message: `Trigger "${node.triggerKind}" is not yet enabled for live journeys; use "topic_subscribed" or "manual"`,
      });
    } else if (node.type === 'action_zns') {
      issues.push({
        code: 'JOURNEY_ZNS_NOT_ENABLED',
        nodeId: node.id,
        message: `Node "${node.label}": Zalo ZNS journey delivery is not yet enabled; use Email or CRM Task steps instead`,
      });
    } else if (node.type === 'condition' && !LIVE_CONDITION_SET.has(node.field)) {
      issues.push({
        code: 'JOURNEY_CONDITION_UNSUPPORTED',
        nodeId: node.id,
        message: `Condition "${node.field}" is not yet backed by live CRM data; use email_subscribed, zns_opted_in, or has_replied`,
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// 4 ready-to-use 1-click Vietnamese SME Journey Templates (VI + EN)
// ---------------------------------------------------------------------------
export interface JourneyTemplatePreset {
  key: EmailJourneyTemplateKey;
  triggerKind: EmailJourneyLiveTriggerKind;
  nameVi: string;
  nameEn: string;
  descriptionVi: string;
  descriptionEn: string;
  category: 'onboarding' | 'conversion' | 'retention' | 'winback';
  buildGraph: (locale: EmailTemplateLocale) => JourneyGraph;
}

function makeTextBlocks(heading: string, body: string, ctaLabel?: string, ctaUrl?: string): EmailBlock[] {
  const blocks: EmailBlock[] = [
    { type: 'heading', level: 2, text: heading },
    { type: 'text', text: body },
  ];
  if (ctaLabel && ctaUrl) {
    blocks.push({ type: 'button', label: ctaLabel, url: ctaUrl });
  }
  return blocks;
}

export const EMAIL_JOURNEY_TEMPLATES: readonly JourneyTemplatePreset[] = [
  {
    key: 'welcome_new_customer',
    triggerKind: 'topic_subscribed',
    nameVi: 'Chào mừng khách mới',
    nameEn: 'Welcome New Customer',
    descriptionVi:
      'Gửi email chào mừng ngay khi đăng ký, chờ 48h kiểm tra đồng ý Zalo ZNS để tạo việc chăm sóc hoặc gửi email gợi ý, sau đó gắn thẻ khách mới.',
    descriptionEn:
      'Send welcome email on signup, wait 48h, branch by Zalo ZNS opt-in to create a follow-up task or send a guide email, and tag new leads.',
    category: 'onboarding',
    buildGraph: (locale) => ({
      version: 1,
      entryNodeId: 'trigger_welcome',
      nodes: [
        {
          id: 'trigger_welcome',
          type: 'trigger',
          label: locale === 'vi' ? 'Khách đăng ký chủ đề' : 'Contact subscribes',
          triggerKind: 'topic_subscribed',
        },
        {
          id: 'email_welcome_1',
          type: 'action_email',
          label: locale === 'vi' ? 'Email chào mừng & quà tặng' : 'Welcome email & intro',
          locale,
          subject:
            locale === 'vi'
              ? 'Chào mừng {{recipient_name}} đến với {{brand_name}}'
              : 'Welcome {{recipient_name}} to {{brand_name}}',
          preheader: locale === 'vi' ? 'Cảm ơn bạn đã kết nối cùng chúng tôi' : 'Thanks for joining us',
          blocks: makeTextBlocks(
            locale === 'vi' ? 'Xin chào {{recipient_name}}' : 'Hello {{recipient_name}}',
            locale === 'vi'
              ? 'Cảm ơn bạn đã đăng ký nhận thông tin từ {{org_name}}. Chúng tôi sẽ gửi các hướng dẫn hữu ích và ưu đãi dành riêng cho bạn.'
              : 'Thank you for connecting with {{org_name}}. We will share practical tips and exclusive offers tailored for you.',
          ),
        },
        {
          id: 'wait_48h',
          type: 'wait',
          label: locale === 'vi' ? 'Chờ 48 giờ' : 'Wait 48 hours',
          delayHours: 48,
        },
        {
          id: 'cond_zns_optin',
          type: 'condition',
          label: locale === 'vi' ? 'Đã đồng ý nhận Zalo ZNS?' : 'Zalo ZNS opted in?',
          field: 'zns_opted_in',
        },
        {
          id: 'task_zalo_welcome',
          type: 'action_crm_task',
          label: locale === 'vi' ? 'Tạo việc CRM: Chăm sóc khách qua Zalo' : 'Create CRM task: Zalo follow-up',
          taskTitle:
            locale === 'vi'
              ? 'Nhắn Zalo chăm sóc khách mới đã đồng ý ZNS'
              : 'Follow up with opted-in new lead on Zalo',
          taskDescription:
            locale === 'vi'
              ? 'Khách đã đồng ý nhận Zalo ZNS; gửi lời chào và hỗ trợ tư vấn trực tiếp.'
              : 'Contact has verified Zalo ZNS consent; reach out personally.',
          dueInHours: 24,
        },
        {
          id: 'email_followup_2',
          type: 'action_email',
          label: locale === 'vi' ? 'Email gợi ý sản phẩm nổi bật' : 'Featured guide email',
          locale,
          subject:
            locale === 'vi'
              ? '3 gợi ý được yêu thích nhất tại {{brand_name}}'
              : 'Top 3 picks at {{brand_name}}',
          preheader: locale === 'vi' ? 'Khám phá nhanh trong 1 phút' : 'Quick 1-minute overview',
          blocks: makeTextBlocks(
            locale === 'vi' ? 'Bắt đầu dễ dàng cùng {{brand_name}}' : 'Get started with {{brand_name}}',
            locale === 'vi'
              ? 'Nhiều khách hàng mới bắt đầu từ các gói bán chạy nhất của chúng tôi. Trả lời email này nếu bạn cần tư vấn nhanh.'
              : 'Most new customers start with our best-selling options. Reply directly if you want a quick recommendation.',
          ),
        },
        {
          id: 'tag_welcomed',
          type: 'action_tag',
          label: locale === 'vi' ? 'Gắn thẻ Đã chào mừng' : 'Add Welcomed tag',
          tag: 'da-chao-mung',
          operation: 'add',
        },
        {
          id: 'exit_done',
          type: 'exit',
          label: locale === 'vi' ? 'Kết thúc kịch bản' : 'Exit journey',
        },
      ],
      edges: [
        { from: 'trigger_welcome', to: 'email_welcome_1', branch: 'next' },
        { from: 'email_welcome_1', to: 'wait_48h', branch: 'next' },
        { from: 'wait_48h', to: 'cond_zns_optin', branch: 'next' },
        { from: 'cond_zns_optin', to: 'task_zalo_welcome', branch: 'yes' },
        { from: 'cond_zns_optin', to: 'email_followup_2', branch: 'no' },
        { from: 'task_zalo_welcome', to: 'tag_welcomed', branch: 'next' },
        { from: 'email_followup_2', to: 'tag_welcomed', branch: 'next' },
        { from: 'tag_welcomed', to: 'exit_done', branch: 'next' },
      ],
    }),
  },
  {
    key: 'abandoned_quote_48h',
    triggerKind: 'manual',
    nameVi: 'Nhắc đơn/báo giá chưa chốt sau 48h',
    nameEn: '48h Abandoned Quote / Order Follow-up',
    descriptionVi:
      'Thêm khách thủ công sau khi gửi báo giá, chờ 48h kiểm tra khách đã phản hồi chưa; nếu chưa sẽ gửi email nhắc nhẹ và tạo việc gọi tư vấn.',
    descriptionEn:
      'Enroll contacts manually after sending a quote, wait 48h, check whether they replied, and send a polite reminder email plus a CRM call task.',
    category: 'conversion',
    buildGraph: (locale) => ({
      version: 1,
      entryNodeId: 'trigger_quote',
      nodes: [
        {
          id: 'trigger_quote',
          type: 'trigger',
          label: locale === 'vi' ? 'Thêm thủ công khi gửi báo giá' : 'Manual enrollment on quote',
          triggerKind: 'manual',
        },
        {
          id: 'wait_quote_48h',
          type: 'wait',
          label: locale === 'vi' ? 'Chờ 48 giờ' : 'Wait 48 hours',
          delayHours: 48,
        },
        {
          id: 'cond_quote_replied',
          type: 'condition',
          label: locale === 'vi' ? 'Khách đã phản hồi?' : 'Contact replied?',
          field: 'has_replied',
        },
        {
          id: 'email_quote_remind',
          type: 'action_email',
          label: locale === 'vi' ? 'Email nhắc báo giá lịch sự' : 'Polite quote reminder email',
          locale,
          subject:
            locale === 'vi'
              ? 'Nhắc nhẹ báo giá của {{recipient_name}} tại {{brand_name}}'
              : 'Quick check-in on your quote from {{brand_name}}',
          preheader:
            locale === 'vi'
              ? 'Cần điều chỉnh hạng mục nào cứ báo chúng tôi'
              : 'Let us know if you need any changes',
          blocks: makeTextBlocks(
            locale === 'vi' ? 'Báo giá của bạn vẫn sẵn sàng' : 'Your quote is ready',
            locale === 'vi'
              ? 'Xin chào {{recipient_name}}, bạn đã xem qua báo giá từ {{org_name}} chưa? Nếu cần điều chỉnh số lượng hoặc lịch giao, chỉ cần trả lời email này.'
              : 'Hi {{recipient_name}}, just checking in on your quote from {{org_name}}. Reply anytime if you want to adjust quantities or timeline.',
          ),
        },
        {
          id: 'task_sales_call',
          type: 'action_crm_task',
          label: locale === 'vi' ? 'Tạo việc CRM: Gọi hỗ trợ chốt đơn' : 'Create CRM task: Follow-up call',
          taskTitle:
            locale === 'vi'
              ? 'Gọi tư vấn khách hàng có báo giá quá 48h chưa chốt'
              : 'Follow up on quote open for 48h',
          taskDescription:
            locale === 'vi'
              ? 'Kiểm tra nhu cầu và giải đáp thắc mắc để hỗ trợ chốt đơn.'
              : 'Check buyer questions and help finalize the order.',
          dueInHours: 24,
        },
        {
          id: 'exit_quote_done',
          type: 'exit',
          label: locale === 'vi' ? 'Kết thúc kịch bản' : 'Exit journey',
        },
      ],
      edges: [
        { from: 'trigger_quote', to: 'wait_quote_48h', branch: 'next' },
        { from: 'wait_quote_48h', to: 'cond_quote_replied', branch: 'next' },
        { from: 'cond_quote_replied', to: 'exit_quote_done', branch: 'yes' },
        { from: 'cond_quote_replied', to: 'email_quote_remind', branch: 'no' },
        { from: 'email_quote_remind', to: 'task_sales_call', branch: 'next' },
        { from: 'task_sales_call', to: 'exit_quote_done', branch: 'next' },
      ],
    }),
  },
  {
    key: 'post_purchase_vip',
    triggerKind: 'manual',
    nameVi: 'Chăm sóc sau mua & gắn thẻ VIP',
    nameEn: 'Post-Purchase Review & VIP Tagging',
    descriptionVi:
      'Thêm khách thủ công sau khi hoàn tất đơn để gửi email cảm ơn & xin góp ý, chờ 3 ngày kiểm tra phản hồi để tạo việc chăm sóc ưu tiên rồi gắn thẻ khách đã mua.',
    descriptionEn:
      'Enroll contacts manually after order completion to send a thank-you and feedback email, wait 3 days for a reply to create a VIP care task, then tag the buyer.',
    category: 'retention',
    buildGraph: (locale) => ({
      version: 1,
      entryNodeId: 'trigger_order',
      nodes: [
        {
          id: 'trigger_order',
          type: 'trigger',
          label: locale === 'vi' ? 'Thêm thủ công sau khi hoàn tất đơn' : 'Manual enrollment after order',
          triggerKind: 'manual',
        },
        {
          id: 'email_review',
          type: 'action_email',
          label: locale === 'vi' ? 'Email cảm ơn & xin góp ý' : 'Thank-you & feedback email',
          locale,
          subject:
            locale === 'vi'
              ? 'Cảm ơn {{recipient_name}} đã tin tưởng {{brand_name}}'
              : 'Thank you {{recipient_name}} for ordering from {{brand_name}}',
          preheader:
            locale === 'vi' ? 'Trải nghiệm đơn hàng vừa rồi của bạn thế nào?' : 'How was your recent order?',
          blocks: makeTextBlocks(
            locale === 'vi' ? 'Cảm ơn bạn đã ủng hộ {{org_name}}' : 'Thank you for choosing {{org_name}}',
            locale === 'vi'
              ? 'Hy vọng bạn hài lòng với sản phẩm vừa nhận. Nếu có bất kỳ góp ý nào, bạn chỉ cần trả lời trực tiếp email này.'
              : 'We hope you love your recent purchase. Reply directly to this email if you have any feedback or need support.',
          ),
        },
        {
          id: 'wait_3d',
          type: 'wait',
          label: locale === 'vi' ? 'Chờ 3 ngày (72 giờ)' : 'Wait 3 days (72h)',
          delayHours: 72,
        },
        {
          id: 'cond_review_replied',
          type: 'condition',
          label: locale === 'vi' ? 'Khách đã phản hồi email góp ý?' : 'Contact replied to feedback?',
          field: 'has_replied',
        },
        {
          id: 'task_vip_care',
          type: 'action_crm_task',
          label: locale === 'vi' ? 'Tạo việc chăm sóc khách VIP' : 'Create VIP care task',
          taskTitle:
            locale === 'vi'
              ? 'Gửi lời cảm ơn cá nhân tới khách hàng đã phản hồi sau đơn hàng'
              : 'Send personal appreciation note to customer who replied',
          taskDescription:
            locale === 'vi'
              ? 'Chăm sóc ưu tiên cho khách hàng đã gửi phản hồi sau mua.'
              : 'Priority follow-up for customer who sent post-purchase feedback.',
          dueInHours: 48,
        },
        {
          id: 'tag_repeat',
          type: 'action_tag',
          label: locale === 'vi' ? 'Gắn thẻ Khách đã mua' : 'Add Purchased tag',
          tag: 'khach-da-mua',
          operation: 'add',
        },
        {
          id: 'exit_post_purchase',
          type: 'exit',
          label: locale === 'vi' ? 'Kết thúc kịch bản' : 'Exit journey',
        },
      ],
      edges: [
        { from: 'trigger_order', to: 'email_review', branch: 'next' },
        { from: 'email_review', to: 'wait_3d', branch: 'next' },
        { from: 'wait_3d', to: 'cond_review_replied', branch: 'next' },
        { from: 'cond_review_replied', to: 'task_vip_care', branch: 'yes' },
        { from: 'cond_review_replied', to: 'tag_repeat', branch: 'no' },
        { from: 'task_vip_care', to: 'tag_repeat', branch: 'next' },
        { from: 'tag_repeat', to: 'exit_post_purchase', branch: 'next' },
      ],
    }),
  },
  {
    key: 'winback_30d',
    triggerKind: 'manual',
    nameVi: 'Kéo lại khách im lặng 30 ngày',
    nameEn: '30-Day Quiet Customer Win-Back',
    descriptionVi:
      'Thêm thủ công nhóm khách lâu chưa tương tác để gửi email hỏi thăm, chờ 5 ngày kiểm tra phản hồi rồi gắn thẻ hoặc tạo việc gọi chăm sóc.',
    descriptionEn:
      'Enroll quiet contacts manually to send a check-in email, wait 5 days, check if they replied, and tag re-engaged contacts or create a follow-up call task.',
    category: 'winback',
    buildGraph: (locale) => ({
      version: 1,
      entryNodeId: 'trigger_inactive',
      nodes: [
        {
          id: 'trigger_inactive',
          type: 'trigger',
          label: locale === 'vi' ? 'Thêm thủ công nhóm khách im lặng' : 'Manual enrollment for quiet contacts',
          triggerKind: 'manual',
        },
        {
          id: 'email_winback',
          type: 'action_email',
          label: locale === 'vi' ? 'Email hỏi thăm & gợi ý mới' : 'Win-back check-in email',
          locale,
          subject:
            locale === 'vi'
              ? 'Lâu rồi không thấy {{recipient_name}} ghé {{brand_name}}'
              : 'We missed you at {{brand_name}}, {{recipient_name}}',
          preheader: locale === 'vi' ? 'Có nhiều cập nhật mới dành riêng cho bạn' : 'See what is new for you',
          blocks: makeTextBlocks(
            locale === 'vi' ? 'Hỏi thăm bạn từ {{org_name}}' : 'Checking in from {{org_name}}',
            locale === 'vi'
              ? 'Đã một thời gian kể từ lần gần nhất chúng tôi được phục vụ bạn. Nếu bạn đang cần hỗ trợ hoặc tìm giải pháp mới, hãy trả lời email này nhé.'
              : 'It has been a while since we last connected. Reply to this email anytime if we can help with your next order.',
          ),
        },
        {
          id: 'wait_5d',
          type: 'wait',
          label: locale === 'vi' ? 'Chờ 5 ngày (120 giờ)' : 'Wait 5 days (120h)',
          delayHours: 120,
        },
        {
          id: 'cond_replied',
          type: 'condition',
          label: locale === 'vi' ? 'Khách đã phản hồi?' : 'Contact replied?',
          field: 'has_replied',
        },
        {
          id: 'tag_reengaged',
          type: 'action_tag',
          label: locale === 'vi' ? 'Gắn thẻ Đã quay lại' : 'Add Re-engaged tag',
          tag: 'da-quay-lai',
          operation: 'add',
        },
        {
          id: 'task_winback_call',
          type: 'action_crm_task',
          label: locale === 'vi' ? 'Tạo việc CRM: Gọi hỏi thăm khách' : 'Create CRM task: Re-engagement call',
          taskTitle:
            locale === 'vi'
              ? 'Gọi hỏi thăm khách im lặng chưa phản hồi email'
              : 'Call quiet customer who did not reply',
          taskDescription:
            locale === 'vi'
              ? 'Liên hệ trực tiếp để cập nhật nhu cầu và gửi ưu đãi phù hợp.'
              : 'Reach out directly to check current needs and share a tailored offer.',
          dueInHours: 48,
        },
        {
          id: 'exit_winback',
          type: 'exit',
          label: locale === 'vi' ? 'Kết thúc kịch bản' : 'Exit journey',
        },
      ],
      edges: [
        { from: 'trigger_inactive', to: 'email_winback', branch: 'next' },
        { from: 'email_winback', to: 'wait_5d', branch: 'next' },
        { from: 'wait_5d', to: 'cond_replied', branch: 'next' },
        { from: 'cond_replied', to: 'tag_reengaged', branch: 'yes' },
        { from: 'cond_replied', to: 'task_winback_call', branch: 'no' },
        { from: 'tag_reengaged', to: 'exit_winback', branch: 'next' },
        { from: 'task_winback_call', to: 'exit_winback', branch: 'next' },
      ],
    }),
  },
];

// ---------------------------------------------------------------------------
// API / RPC Contracts
// ---------------------------------------------------------------------------
export const zEmailJourneyTemplateSummary = z.strictObject({
  key: z.enum(EMAIL_JOURNEY_TEMPLATE_KEYS),
  triggerKind: z.enum(EMAIL_JOURNEY_TRIGGER_KINDS),
  nameVi: z.string(),
  nameEn: z.string(),
  descriptionVi: z.string(),
  descriptionEn: z.string(),
  category: z.enum(['onboarding', 'conversion', 'retention', 'winback']),
  graph: zJourneyGraph,
});
export type EmailJourneyTemplateSummary = z.infer<typeof zEmailJourneyTemplateSummary>;

export const zEmailJourneyNodeStat = z.strictObject({
  nodeId: zJourneyNodeId,
  reached: z.number().int().min(0),
  executed: z.number().int().min(0),
  branchYes: z.number().int().min(0),
  branchNo: z.number().int().min(0),
  skippedConsent: z.number().int().min(0),
  deferred: z.number().int().min(0),
  activeHere: z.number().int().min(0),
});
export type EmailJourneyNodeStat = z.infer<typeof zEmailJourneyNodeStat>;

export const zEmailJourneyCounts = z.strictObject({
  active: z.number().int().min(0),
  waiting: z.number().int().min(0),
  completed: z.number().int().min(0),
  exited: z.number().int().min(0),
  paused: z.number().int().min(0),
  failed: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type EmailJourneyCounts = z.infer<typeof zEmailJourneyCounts>;

export const zEmailJourneySummary = z.strictObject({
  id: zId,
  name: z.string(),
  description: z.string().nullable(),
  templateKey: z.enum(EMAIL_JOURNEY_TEMPLATE_KEYS).nullable(),
  topicId: zId,
  topicName: z.string(),
  triggerKind: z.enum(EMAIL_JOURNEY_TRIGGER_KINDS),
  status: z.enum(EMAIL_JOURNEY_STATUSES),
  nodeCount: z.number().int().min(0),
  hasExternalActions: z.boolean(),
  quietHoursEnabled: z.boolean(),
  quietStartHour: z.number().int().min(0).max(23),
  quietEndHour: z.number().int().min(0).max(23),
  maxStepsPerEnrollment: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_STEPS_LIMIT),
  maxSendsPer24h: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_SENDS_24H),
  requiresExternalApproval: z.boolean(),
  aiDrafted: z.boolean(),
  contentHash: z.string(),
  approvedContentHash: z.string().nullable(),
  approvedAt: z.string().nullable(),
  counts: zEmailJourneyCounts,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EmailJourneySummary = z.infer<typeof zEmailJourneySummary>;

export const zEmailJourneyEnrollmentView = z.strictObject({
  id: zId,
  journeyId: zId,
  contactPointId: zId,
  partyId: zId.nullable(),
  contactEmail: z.string().nullable(),
  contactName: z.string().nullable(),
  currentNodeId: zJourneyNodeId,
  status: z.enum(EMAIL_JOURNEY_ENROLLMENT_STATUSES),
  exitReason: z.enum(EMAIL_JOURNEY_EXIT_REASONS).nullable(),
  nextRunAt: z.string().nullable(),
  stepCount: z.number().int().min(0),
  enrolledAt: z.string(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type EmailJourneyEnrollmentView = z.infer<typeof zEmailJourneyEnrollmentView>;

export const zEmailJourneyDetail = zEmailJourneySummary.extend({
  graph: zJourneyGraph,
  nodeStats: z.array(zEmailJourneyNodeStat),
  recentEnrollments: z.array(zEmailJourneyEnrollmentView),
});
export type EmailJourneyDetail = z.infer<typeof zEmailJourneyDetail>;

export const zEmailJourneyListInput = z.strictObject({
  status: z.enum(EMAIL_JOURNEY_STATUSES).optional(),
});
export type EmailJourneyListInput = z.infer<typeof zEmailJourneyListInput>;

export const zEmailJourneyList = z.strictObject({
  journeys: z.array(zEmailJourneySummary),
});
export type EmailJourneyList = z.infer<typeof zEmailJourneyList>;

export const zEmailJourneyGetInput = z.strictObject({
  id: zId,
});
export type EmailJourneyGetInput = z.infer<typeof zEmailJourneyGetInput>;

export const zEmailJourneyTemplatesInput = z.strictObject({
  locale: zEmailTemplateLocale.default('vi'),
});
export type EmailJourneyTemplatesInput = z.infer<typeof zEmailJourneyTemplatesInput>;

export const zEmailJourneyTemplatesResult = z.strictObject({
  templates: z.array(zEmailJourneyTemplateSummary),
});
export type EmailJourneyTemplatesResult = z.infer<typeof zEmailJourneyTemplatesResult>;

const zJourneyCoreFields = {
  name: z.string().trim().min(1).max(160).regex(NO_CNTRL_RE),
  description: z.string().trim().max(500).regex(NO_CNTRL_RE).nullable().optional(),
  templateKey: z.enum(EMAIL_JOURNEY_TEMPLATE_KEYS).nullable().optional(),
  topicId: zId,
  graph: zJourneyGraph,
  quietHoursEnabled: z.boolean().default(true),
  quietStartHour: z.number().int().min(0).max(23).default(21),
  quietEndHour: z.number().int().min(0).max(23).default(8),
  maxStepsPerEnrollment: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_STEPS_LIMIT).default(EMAIL_JOURNEY_DEFAULT_MAX_STEPS),
  maxSendsPer24h: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_SENDS_24H).default(2),
  requiresExternalApproval: z.boolean().default(true),
  aiDrafted: z.boolean().optional(),
};

export const zEmailJourneyCreateInput = z.strictObject(zJourneyCoreFields);
export const zEmailJourneyCreateCall = zEmailJourneyCreateInput.extend({ idempotencyKey: zId });
export type EmailJourneyCreateInput = z.infer<typeof zEmailJourneyCreateInput>;

export const zEmailJourneyUpdateInput = z.strictObject({
  id: zId,
  ...zJourneyCoreFields,
});
export const zEmailJourneyUpdateCall = zEmailJourneyUpdateInput.extend({ idempotencyKey: zId });
export type EmailJourneyUpdateInput = z.infer<typeof zEmailJourneyUpdateInput>;

export const zEmailJourneyRefInput = z.strictObject({ id: zId });
export const zEmailJourneyRefCall = zEmailJourneyRefInput.extend({ idempotencyKey: zId });

export const zEmailJourneyDecideInput = z.strictObject({
  id: zId,
  decision: z.enum(['approve', 'reject']),
  expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.string().trim().max(500).regex(NO_CNTRL_RE).nullable().optional(),
});
export const zEmailJourneyDecideCall = zEmailJourneyDecideInput.extend({ idempotencyKey: zId });

export const zEmailJourneyEnrollInput = z.strictObject({
  journeyId: zId,
  contactPointId: zId,
  contextSnapshot: z
    .strictObject({
      hasOpenQuote: z.boolean().optional(),
      orderCount: z.number().int().min(0).max(10_000).optional(),
      daysInactive: z.number().int().min(0).max(10_000).optional(),
      hasReplied: z.boolean().optional(),
      tags: z.array(zSafeTag).max(30).optional(),
    })
    .optional(),
});
export const zEmailJourneyEnrollCall = zEmailJourneyEnrollInput.extend({ idempotencyKey: zId });
export const zEmailJourneyEnrollResult = z.strictObject({
  enrollment: zEmailJourneyEnrollmentView,
  alreadyEnrolled: z.boolean(),
});
export type EmailJourneyEnrollResult = z.infer<typeof zEmailJourneyEnrollResult>;

export const zEmailJourneyStopEnrollmentInput = z.strictObject({
  enrollmentId: zId,
});
export const zEmailJourneyStopEnrollmentCall = zEmailJourneyStopEnrollmentInput.extend({ idempotencyKey: zId });

// Dry-run simulator (read-only, zero side effects)
export const zEmailJourneyDryRunSample = z.strictObject({
  emailSubscribed: z.boolean().default(true),
  emailSuppressed: z.boolean().default(false),
  znsOptedIn: z.boolean().default(true),
  hasOpenQuote: z.boolean().default(true),
  orderCount: z.number().int().min(0).max(10_000).default(1),
  daysInactive: z.number().int().min(0).max(10_000).default(0),
  hasReplied: z.boolean().default(false),
  sendsLast24h: z.number().int().min(0).max(20).default(0),
  tags: z.array(zSafeTag).max(30).default([]),
  simulatedVietnamHour: z.number().int().min(0).max(23).default(10),
});
export type EmailJourneyDryRunSample = z.infer<typeof zEmailJourneyDryRunSample>;

export const zEmailJourneyDryRunInput = z.strictObject({
  journeyId: zId.optional(),
  topicId: zId.optional(),
  graph: zJourneyGraph.optional(),
  contactPointId: zId.optional(),
  sample: zEmailJourneyDryRunSample.optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietStartHour: z.number().int().min(0).max(23).optional(),
  quietEndHour: z.number().int().min(0).max(23).optional(),
  maxStepsPerEnrollment: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_STEPS_LIMIT).optional(),
  maxSendsPer24h: z.number().int().min(1).max(EMAIL_JOURNEY_MAX_SENDS_24H).optional(),
});
export type EmailJourneyDryRunInput = z.infer<typeof zEmailJourneyDryRunInput>;

export const zEmailJourneyDryRunStep = z.strictObject({
  stepIndex: z.number().int().min(1),
  nodeId: zJourneyNodeId,
  nodeType: z.enum(EMAIL_JOURNEY_NODE_TYPES),
  nodeLabel: z.string(),
  branchTaken: z.enum(EMAIL_JOURNEY_EDGE_BRANCHES).nullable(),
  outcome: z.enum(EMAIL_JOURNEY_STEP_OUTCOMES),
  summary: z.string(),
  cumulativeWaitHours: z.number().int().min(0),
});
export type EmailJourneyDryRunStep = z.infer<typeof zEmailJourneyDryRunStep>;

export const zEmailJourneyDryRunResult = z.strictObject({
  sideEffectsWritten: z.literal(false),
  messagesSent: z.literal(0),
  finalStatus: z.enum(['completed', 'exited', 'max_steps_exceeded']),
  totalWaitHours: z.number().int().min(0),
  resolvedProfile: zEmailJourneyDryRunSample,
  trace: z.array(zEmailJourneyDryRunStep),
});
export type EmailJourneyDryRunResult = z.infer<typeof zEmailJourneyDryRunResult>;

// Uy operational recommendations & step-copy draft
export const zEmailJourneyAiRecommendCall = z.strictObject({
  language: zEmailTemplateLocale.default('vi'),
});
export const zEmailJourneyRecommendationItem = z.strictObject({
  templateKey: z.enum(EMAIL_JOURNEY_TEMPLATE_KEYS),
  priority: z.enum(['high', 'medium']),
  reason: z.string(),
  metricHint: z.string(),
});
export const zEmailJourneyAiRecommendResult = z.strictObject({
  source: z.enum(['ai', 'deterministic_fallback']),
  tainted: z.boolean(),
  recommendations: z.array(zEmailJourneyRecommendationItem).min(1).max(4),
});
export type EmailJourneyAiRecommendResult = z.infer<typeof zEmailJourneyAiRecommendResult>;

export const zEmailJourneyAiDraftCopyCall = z.strictObject({
  channel: z.enum(['email', 'zns']),
  journeyName: z.string().trim().min(1).max(160).regex(NO_CNTRL_RE),
  stepLabel: z.string().trim().min(1).max(120).regex(NO_CNTRL_RE),
  goal: z.string().trim().min(1).max(600).regex(NO_CNTRL_RE),
  language: zEmailTemplateLocale.default('vi'),
});
export const zEmailJourneyAiDraftCopyResult = z.strictObject({
  channel: z.enum(['email', 'zns']),
  source: z.enum(['ai', 'deterministic_fallback']),
  tainted: z.literal(true),
  subject: z.string().nullable(),
  preheader: z.string().nullable(),
  blocks: zEmailBlocks.nullable(),
  znsPreviewText: z.string().nullable(),
});
export type EmailJourneyAiDraftCopyResult = z.infer<typeof zEmailJourneyAiDraftCopyResult>;
