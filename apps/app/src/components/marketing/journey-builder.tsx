// SPDX-License-Identifier: AGPL-3.0-only
// Visual Multi-Branch Customer Journey Builder (Wave J3, #13110):
// - 4 ready-to-use 1-click Vietnamese SME templates (Welcome, Abandoned Quote 48h, Post-Purchase VIP, Win-back 30d)
// - Visual multi-branch DAG canvas with Yes/No condition split lanes, live client-side graph validation, and per-node analytics
// - Dry-Run Preview Sheet (read-only simulation, 0 messages sent, zero side effects)
// - R2 human owner/admin approval gate bound to content_hash, plus Vietnam quiet hours (UTC+7) & 24h frequency cap guardrails
// - Uy operational recommendations and step-copy drafts (metered AI, tainted drafts, 100% deterministic fallback with AI off;
//   zero chatbot / "Hỏi Uy" UI per DESIGN.md 1.1)
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_JOURNEY_CONDITION_FIELDS,
  EMAIL_JOURNEY_DEFAULT_MAX_STEPS,
  EMAIL_JOURNEY_MAX_NODES,
  EMAIL_JOURNEY_MAX_SENDS_24H,
  EMAIL_JOURNEY_MAX_STEPS_LIMIT,
  EMAIL_JOURNEY_MAX_WAIT_HOURS,
  EMAIL_JOURNEY_TEMPLATES,
  EMAIL_JOURNEY_TRIGGER_KINDS,
  validateJourneyGraph,
  type EmailBlock,
  type EmailJourneyConditionField,
  type EmailJourneyDetail,
  type EmailJourneyDryRunResult,
  type EmailJourneyDryRunSample,
  type EmailJourneyEdgeBranch,
  type EmailJourneyEnrollmentStatus,
  type EmailJourneyNodeStat,
  type EmailJourneyStatus,
  type EmailJourneySummary,
  type EmailJourneyTemplateKey,
  type EmailJourneyTriggerKind,
  type EmailTopic,
  type JourneyEdge,
  type JourneyGraph,
  type JourneyNode,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { resolveEmailDefaultPack } from '../../lib/email-defaults.ts';
import { toast } from '../../lib/toast.ts';
import { TOUCH_BUTTON } from '../../lib/touch.ts';

function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const STATUS_VARIANT: Record<EmailJourneyStatus, 'outline' | 'secondary' | 'default' | 'destructive'> = {
  draft: 'outline',
  pending_approval: 'secondary',
  active: 'default',
  paused: 'outline',
  archived: 'outline',
};

const ENROLLMENT_VARIANT: Record<EmailJourneyEnrollmentStatus, 'outline' | 'secondary' | 'default' | 'destructive'> = {
  active: 'default',
  waiting: 'secondary',
  completed: 'secondary',
  exited: 'destructive',
  paused: 'outline',
  failed: 'destructive',
};

const NODE_BADGE_VARIANT: Record<JourneyNode['type'], 'outline' | 'secondary' | 'default' | 'destructive'> = {
  trigger: 'default',
  wait: 'outline',
  condition: 'secondary',
  action_email: 'default',
  action_zns: 'secondary',
  action_tag: 'outline',
  action_crm_task: 'outline',
  exit: 'outline',
};

const DEFAULT_DRY_RUN_SAMPLE: EmailJourneyDryRunSample = {
  emailSubscribed: true,
  emailSuppressed: false,
  znsOptedIn: true,
  hasOpenQuote: true,
  orderCount: 1,
  daysInactive: 0,
  hasReplied: false,
  sendsLast24h: 0,
  tags: [],
  simulatedVietnamHour: 10,
};

interface JourneyDraftState {
  id: string | null;
  name: string;
  description: string;
  templateKey: EmailJourneyTemplateKey | null;
  topicId: string;
  graph: JourneyGraph;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  maxStepsPerEnrollment: number;
  maxSendsPer24h: number;
  requiresExternalApproval: boolean;
  aiDrafted: boolean;
}

function readHeading(blocks: readonly EmailBlock[]): string {
  const found = blocks.find((b) => b.type === 'heading');
  return found && found.type === 'heading' ? found.text : '';
}

function readText(blocks: readonly EmailBlock[]): string {
  const found = blocks.find((b) => b.type === 'text');
  return found && found.type === 'text' ? found.text : '';
}

function updateEmailBlocks(blocks: readonly EmailBlock[], heading: string, body: string): EmailBlock[] {
  const next: EmailBlock[] = [];
  if (heading.trim()) next.push({ type: 'heading', level: 2, text: heading });
  next.push({ type: 'text', text: body.trim() ? body : '...' });
  for (const b of blocks) {
    if (b.type !== 'heading' && b.type !== 'text') next.push(b);
  }
  return next;
}

function makeFreshNode(type: Exclude<JourneyNode['type'], 'trigger'>, existingIds: ReadonlySet<string>, isVi: boolean): JourneyNode {
  let suffix = 1;
  let id = `${type}_${suffix}`;
  while (existingIds.has(id)) {
    suffix += 1;
    id = `${type}_${suffix}`;
  }
  switch (type) {
    case 'wait':
      return { id, type: 'wait', label: isVi ? 'Chờ 24 giờ' : 'Wait 24 hours', delayHours: 24 };
    case 'condition':
      return {
        id,
        type: 'condition',
        label: isVi ? 'Kiểm tra điều kiện' : 'Check condition',
        field: 'zns_opted_in',
      };
    case 'action_email':
      return {
        id,
        type: 'action_email',
        label: isVi ? 'Gửi Email chăm sóc' : 'Send Email',
        locale: isVi ? 'vi' : 'en',
        subject: isVi ? 'Cập nhật từ {{brand_name}}' : 'Update from {{brand_name}}',
        preheader: isVi ? 'Thông tin dành cho {{recipient_name}}' : 'Details for {{recipient_name}}',
        blocks: [
          { type: 'heading', level: 2, text: isVi ? 'Xin chào {{recipient_name}}' : 'Hello {{recipient_name}}' },
          {
            type: 'text',
            text: isVi ? 'Cảm ơn bạn đã đồng hành cùng {{org_name}}.' : 'Thank you for working with {{org_name}}.',
          },
        ],
      };
    case 'action_zns':
      return {
        id,
        type: 'action_zns',
        label: isVi ? 'Gửi Zalo ZNS' : 'Send Zalo ZNS',
        templateCode: 'care_update_v1',
        previewText: isVi
          ? 'Xin chào, gửi bạn cập nhật mới từ chúng tôi.'
          : 'Hello, here is a quick update from our team.',
      };
    case 'action_tag':
      return {
        id,
        type: 'action_tag',
        label: isVi ? 'Gắn thẻ khách hàng' : 'Tag contact',
        tag: 'khach-quan-tam',
        operation: 'add',
      };
    case 'action_crm_task':
      return {
        id,
        type: 'action_crm_task',
        label: isVi ? 'Tạo việc gọi chăm sóc' : 'Create CRM task',
        taskTitle: isVi ? 'Liên hệ chăm sóc khách hàng' : 'Follow up with customer',
        taskDescription: null,
        dueInHours: 24,
      };
    case 'exit':
      return { id, type: 'exit', label: isVi ? 'Kết thúc kịch bản' : 'Exit journey' };
  }
}

function pruneUnreachable(graph: JourneyGraph): JourneyGraph {
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const adj = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const reachable = new Set<string>();
  const queue: string[] = [graph.entryNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (reachable.has(cur) || !nodeIds.has(cur)) continue;
    reachable.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!reachable.has(nxt)) queue.push(nxt);
    }
  }
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => reachable.has(n.id)),
    edges: graph.edges.filter((e) => reachable.has(e.from) && reachable.has(e.to)),
  };
}

function insertNodeAfter(
  graph: JourneyGraph,
  parentId: string,
  branch: EmailJourneyEdgeBranch,
  newType: Exclude<JourneyNode['type'], 'trigger'>,
  isVi: boolean,
): { graph: JourneyGraph; insertedId: string } {
  const existingIds = new Set(graph.nodes.map((n) => n.id));
  const node = makeFreshNode(newType, existingIds, isVi);
  const existingEdge = graph.edges.find((e) => e.from === parentId && e.branch === branch);
  const exitNode = graph.nodes.find((n) => n.type === 'exit');

  const nextEdges: JourneyEdge[] = graph.edges.filter((e) => !(e.from === parentId && e.branch === branch));
  nextEdges.push({ from: parentId, to: node.id, branch });

  const fallbackTarget = existingEdge?.to ?? exitNode?.id ?? null;
  if (node.type === 'condition' && fallbackTarget) {
    nextEdges.push({ from: node.id, to: fallbackTarget, branch: 'yes' });
    nextEdges.push({ from: node.id, to: fallbackTarget, branch: 'no' });
  } else if (node.type !== 'exit' && fallbackTarget) {
    nextEdges.push({ from: node.id, to: fallbackTarget, branch: 'next' });
  }

  return {
    graph: pruneUnreachable({
      ...graph,
      nodes: [...graph.nodes, node],
      edges: nextEdges,
    }),
    insertedId: node.id,
  };
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function removeNodeFromGraph(graph: JourneyGraph, nodeId: string): JourneyGraph {
  const target = graph.nodes.find((n) => n.id === nodeId);
  if (!target || target.type === 'trigger' || nodeId === graph.entryNodeId) return graph;
  const outgoing = graph.edges.filter((e) => e.from === nodeId);
  const primaryOut = outgoing.find((e) => e.branch === 'next') ?? outgoing.find((e) => e.branch === 'yes') ?? outgoing[0];
  const nextEdges: JourneyEdge[] = [];
  for (const edge of graph.edges) {
    if (edge.from === nodeId) continue;
    if (edge.to === nodeId) {
      if (primaryOut && primaryOut.to !== edge.from) {
        nextEdges.push({ from: edge.from, to: primaryOut.to, branch: edge.branch });
      }
      continue;
    }
    nextEdges.push(edge);
  }
  return pruneUnreachable({
    ...graph,
    nodes: graph.nodes.filter((n) => n.id !== nodeId),
    edges: nextEdges,
  });
}

function buildDraftFromTemplate(
  key: EmailJourneyTemplateKey,
  topicId: string,
  locale: 'vi' | 'en',
): JourneyDraftState {
  const preset = EMAIL_JOURNEY_TEMPLATES.find((tpl) => tpl.key === key) ?? EMAIL_JOURNEY_TEMPLATES[0]!;
  return {
    id: null,
    name: locale === 'vi' ? preset.nameVi : preset.nameEn,
    description: locale === 'vi' ? preset.descriptionVi : preset.descriptionEn,
    templateKey: preset.key,
    topicId,
    graph: preset.buildGraph(locale),
    quietHoursEnabled: true,
    quietStartHour: 21,
    quietEndHour: 8,
    maxStepsPerEnrollment: EMAIL_JOURNEY_DEFAULT_MAX_STEPS,
    maxSendsPer24h: 2,
    requiresExternalApproval: true,
    aiDrafted: false,
  };
}

function buildDraftFromDetail(detail: EmailJourneyDetail): JourneyDraftState {
  return {
    id: detail.id,
    name: detail.name,
    description: detail.description ?? '',
    templateKey: detail.templateKey,
    topicId: detail.topicId,
    graph: detail.graph,
    quietHoursEnabled: detail.quietHoursEnabled,
    quietStartHour: detail.quietStartHour,
    quietEndHour: detail.quietEndHour,
    maxStepsPerEnrollment: detail.maxStepsPerEnrollment,
    maxSendsPer24h: detail.maxSendsPer24h,
    requiresExternalApproval: detail.requiresExternalApproval,
    aiDrafted: detail.aiDrafted,
  };
}

function refreshJourneys() {
  void queryClient.invalidateQueries({ queryKey: orpc.email.journeys.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.journey.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.recommendJourneysWithAi.key() });
}

interface CanvasBranchProps {
  nodeId: string;
  graph: JourneyGraph;
  selectedNodeId: string;
  onSelectNode: (id: string) => void;
  statsByNode: ReadonlyMap<string, EmailJourneyNodeStat>;
  ancestors: ReadonlySet<string>;
  renderedOnce: Set<string>;
  t: ReturnType<typeof useTranslations<'email'>>;
}

function summarizeNodeSubtitle(node: JourneyNode, t: ReturnType<typeof useTranslations<'email'>>): string {
  switch (node.type) {
    case 'trigger':
      return t(`journeys.triggers.${node.triggerKind}`);
    case 'wait':
      return t('journeys.waitHoursBadge', { hours: String(node.delayHours) });
    case 'condition':
      return t(`journeys.conditions.${node.field}`);
    case 'action_email':
      return node.subject;
    case 'action_zns':
      return `${node.templateCode}: ${node.previewText.slice(0, 60)}`;
    case 'action_tag':
      return `${node.operation === 'add' ? '+' : '-'} #${node.tag}`;
    case 'action_crm_task':
      return `${node.taskTitle} (${node.dueInHours}h)`;
    case 'exit':
      return t('journeys.nodeTypes.exit');
  }
}

function JourneyCanvasBranch({
  nodeId,
  graph,
  selectedNodeId,
  onSelectNode,
  statsByNode,
  ancestors,
  renderedOnce,
  t,
}: CanvasBranchProps): ReactNode {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return null;

  if (ancestors.has(nodeId)) {
    return (
      <div className="rounded-md border border-dashed border-destructive px-3 py-2 text-xs text-destructive">
        {t('journeys.cycleDetected', { node: node.label })}
      </div>
    );
  }

  // Shared merge node (e.g., two branches converging to a common tag or exit node)
  if (renderedOnce.has(nodeId)) {
    return (
      <button
        type="button"
        onClick={() => onSelectNode(nodeId)}
        className="min-h-11 rounded-md border border-dashed border-border bg-muted/40 px-3 py-2 text-left text-xs text-muted-foreground hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9"
      >
        ↳ {t('journeys.convergesTo', { label: node.label })}
      </button>
    );
  }
  renderedOnce.add(nodeId);

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(nodeId);

  const isSelected = selectedNodeId === node.id;
  const stat = statsByNode.get(node.id);
  const outgoing = graph.edges.filter((e) => e.from === node.id);
  const yesEdge = outgoing.find((e) => e.branch === 'yes');
  const noEdge = outgoing.find((e) => e.branch === 'no');
  const nextEdge = outgoing.find((e) => e.branch === 'next');

  return (
    <div className="flex flex-col items-stretch gap-2">
      <button
        type="button"
        onClick={() => onSelectNode(node.id)}
        aria-pressed={isSelected}
        data-testid={`journey-node-${node.id}`}
        className={[
          'min-h-11 w-full rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          isSelected
            ? 'border-primary bg-primary/5 ring-1 ring-primary'
            : 'border-border bg-card hover:border-primary/60',
        ].join(' ')}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={NODE_BADGE_VARIANT[node.type]}>{t(`journeys.nodeTypes.${node.type}`)}</Badge>
            <span className="text-sm font-medium text-foreground">{node.label}</span>
          </div>
          {stat && (stat.reached > 0 || stat.activeHere > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{t('journeys.statReached', { count: String(stat.reached) })}</span>
              {stat.activeHere > 0 && (
                <Badge variant="secondary">{t('journeys.statActiveHere', { count: String(stat.activeHere) })}</Badge>
              )}
              {node.type === 'condition' && (stat.branchYes > 0 || stat.branchNo > 0) && (
                <span>
                  {t('journeys.statSplit', { yes: String(stat.branchYes), no: String(stat.branchNo) })}
                </span>
              )}
            </div>
          )}
        </div>
        <p className="mt-1 truncate text-xs text-muted-foreground">{summarizeNodeSubtitle(node, t)}</p>
      </button>

      {node.type === 'condition' ? (
        <div className="grid grid-cols-1 gap-3 border-l-2 border-border pl-3 sm:grid-cols-2">
          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex items-center justify-between">
              <Badge variant="default">{t('journeys.branchYes')}</Badge>
              {stat && stat.branchYes > 0 && (
                <span className="text-xs text-muted-foreground">{stat.branchYes}</span>
              )}
            </div>
            {yesEdge ? (
              <JourneyCanvasBranch
                nodeId={yesEdge.to}
                graph={graph}
                selectedNodeId={selectedNodeId}
                onSelectNode={onSelectNode}
                statsByNode={statsByNode}
                ancestors={nextAncestors}
                renderedOnce={renderedOnce}
                t={t}
              />
            ) : (
              <p className="text-xs text-destructive">{t('journeys.missingBranchTarget')}</p>
            )}
          </div>
          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex items-center justify-between">
              <Badge variant="outline">{t('journeys.branchNo')}</Badge>
              {stat && stat.branchNo > 0 && (
                <span className="text-xs text-muted-foreground">{stat.branchNo}</span>
              )}
            </div>
            {noEdge ? (
              <JourneyCanvasBranch
                nodeId={noEdge.to}
                graph={graph}
                selectedNodeId={selectedNodeId}
                onSelectNode={onSelectNode}
                statsByNode={statsByNode}
                ancestors={nextAncestors}
                renderedOnce={renderedOnce}
                t={t}
              />
            ) : (
              <p className="text-xs text-destructive">{t('journeys.missingBranchTarget')}</p>
            )}
          </div>
        </div>
      ) : nextEdge ? (
        <div className="flex flex-col gap-2 pl-4 border-l-2 border-border">
          <JourneyCanvasBranch
            nodeId={nextEdge.to}
            graph={graph}
            selectedNodeId={selectedNodeId}
            onSelectNode={onSelectNode}
            statsByNode={statsByNode}
            ancestors={nextAncestors}
            renderedOnce={renderedOnce}
            t={t}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface JourneyBuilderPanelProps {
  topics: readonly EmailTopic[];
  role: 'owner' | 'admin' | 'member';
  active: boolean;
  localizationPack?: LocalizationPack | undefined;
}

export function JourneyBuilderPanel({ topics, role, active, localizationPack }: JourneyBuilderPanelProps) {
  const t = useTranslations('email');
  const tCommon = useTranslations('common');
  const { dateTime } = useFormat();
  const canApprove = role === 'owner' || role === 'admin';
  const defaultPack = resolveEmailDefaultPack(localizationPack);
  const locale: 'vi' | 'en' = defaultPack === 'global' ? 'en' : 'vi';
  const defaultTopicId = topics[0]?.id ?? '';

  const journeysQuery = useQuery({
    ...orpc.email.journeys.queryOptions({ input: {} }),
    enabled: active,
  });
  const recommendQuery = useQuery({
    ...orpc.email.recommendJourneysWithAi.queryOptions({ input: { language: locale } }),
    enabled: active,
  });
  const contactsQuery = useQuery({
    ...orpc.email.contacts.queryOptions({ input: { limit: 50 } }),
    enabled: active,
  });

  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const detailQuery = useQuery({
    ...orpc.email.journey.queryOptions({ input: { id: selectedJourneyId ?? '' } }),
    enabled: active && selectedJourneyId !== null,
  });

  const [draft, setDraft] = useState<JourneyDraftState | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string>('');
  const [addBranch, setAddBranch] = useState<EmailJourneyEdgeBranch>('next');
  const [addNodeType, setAddNodeType] = useState<Exclude<JourneyNode['type'], 'trigger'>>('action_email');
  const [aiCopyGoal, setAiCopyGoal] = useState('');
  const aiCopyTargetRef = useRef<{ journeyId: string | null; nodeId: string } | null>(null);
  const [enrollContactId, setEnrollContactId] = useState('');
  const [rejectReason, setRejectReason] = useState('');

  // Dry-Run Preview Sheet state
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [dryRunContactId, setDryRunContactId] = useState('');
  const [dryRunSample, setDryRunSample] = useState<EmailJourneyDryRunSample>(DEFAULT_DRY_RUN_SAMPLE);
  const [dryRunResult, setDryRunResult] = useState<EmailJourneyDryRunResult | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);

  const activeDraft: JourneyDraftState | null = useMemo(() => {
    if (draft) return draft;
    if (selectedJourneyId && detailQuery.data && detailQuery.data.id === selectedJourneyId) {
      return buildDraftFromDetail(detailQuery.data);
    }
    return null;
  }, [draft, selectedJourneyId, detailQuery.data]);

  const effectiveSelectedNodeId = useMemo(() => {
    if (!activeDraft) return '';
    if (activeDraft.graph.nodes.some((n) => n.id === selectedNodeId)) return selectedNodeId;
    return activeDraft.graph.entryNodeId;
  }, [activeDraft, selectedNodeId]);

  const validation = useMemo(() => {
    if (!activeDraft) return null;
    return validateJourneyGraph(activeDraft.graph, activeDraft.maxStepsPerEnrollment);
  }, [activeDraft]);

  const statsByNode = useMemo(() => {
    const map = new Map<string, EmailJourneyNodeStat>();
    if (detailQuery.data && activeDraft?.id === detailQuery.data.id) {
      for (const s of detailQuery.data.nodeStats) {
        map.set(s.nodeId, s);
      }
    }
    return map;
  }, [detailQuery.data, activeDraft?.id]);

  const createMutation = useMutation(
    orpc.email.createJourney.mutationOptions({
      onSuccess: (created) => {
        toast(t('journeys.savedToast'));
        setSelectedJourneyId(created.id);
        setDraft(buildDraftFromDetail(created));
        refreshJourneys();
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.email.updateJourney.mutationOptions({
      onSuccess: (updated) => {
        toast(t('journeys.updatedToast'));
        setSelectedJourneyId(updated.id);
        setDraft(buildDraftFromDetail(updated));
        refreshJourneys();
      },
    }),
  );

  const submitMutation = useMutation(
    orpc.email.submitJourney.mutationOptions({
      onSuccess: (updated) => {
        toast(t('journeys.submittedToast'));
        setDraft(buildDraftFromDetail(updated));
        refreshJourneys();
      },
    }),
  );

  const decideMutation = useMutation(
    orpc.email.decideJourney.mutationOptions({
      onSuccess: (updated) => {
        toast(updated.status === 'active' ? t('journeys.approvedToast') : t('journeys.rejectedToast'));
        setRejectReason('');
        setDraft(buildDraftFromDetail(updated));
        refreshJourneys();
      },
    }),
  );

  const pauseMutation = useMutation(
    orpc.email.pauseJourney.mutationOptions({
      onSuccess: (updated) => {
        toast(t('journeys.pausedToast'));
        setDraft(buildDraftFromDetail(updated));
        refreshJourneys();
      },
    }),
  );

  const resumeMutation = useMutation(
    orpc.email.resumeJourney.mutationOptions({
      onSuccess: (updated) => {
        toast(t('journeys.resumedToast'));
        setDraft(buildDraftFromDetail(updated));
        refreshJourneys();
      },
    }),
  );

  const archiveMutation = useMutation(
    orpc.email.archiveJourney.mutationOptions({
      onSuccess: () => {
        toast(t('journeys.archivedToast'));
        setDraft(null);
        setSelectedJourneyId(null);
        refreshJourneys();
      },
    }),
  );

  const enrollMutation = useMutation(
    orpc.email.enrollJourney.mutationOptions({
      onSuccess: (res) => {
        toast(res.alreadyEnrolled ? t('journeys.alreadyEnrolledToast') : t('journeys.enrolledToast'));
        setEnrollContactId('');
        refreshJourneys();
      },
    }),
  );

  const stopEnrollmentMutation = useMutation(
    orpc.email.stopJourneyEnrollment.mutationOptions({
      onSuccess: () => {
        toast(t('journeys.stoppedEnrollmentToast'));
        refreshJourneys();
      },
    }),
  );

  const aiCopyMutation = useMutation(
    orpc.email.draftJourneyStepCopyWithAi.mutationOptions({
      onSuccess: (res) => {
        const target = aiCopyTargetRef.current;
        aiCopyTargetRef.current = null;
        if (!target) return;
        const stillMatches =
          activeDraft !== null &&
          activeDraft.id === target.journeyId &&
          activeDraft.graph.nodes.some((n) => n.id === target.nodeId);
        if (!stillMatches) return;
        setDraft((prev) => {
          const base =
            prev ??
            (selectedJourneyId && detailQuery.data && detailQuery.data.id === selectedJourneyId
              ? buildDraftFromDetail(detailQuery.data)
              : null);
          if (!base || base.id !== target.journeyId) return prev;
          if (!base.graph.nodes.some((n) => n.id === target.nodeId)) return prev;
          return {
            ...base,
            aiDrafted: true,
            graph: {
              ...base.graph,
              nodes: base.graph.nodes.map((node) => {
                if (node.id !== target.nodeId) return node;
                if (node.type === 'action_email' && res.channel === 'email') {
                  return {
                    ...node,
                    subject: res.subject ?? node.subject,
                    preheader: res.preheader ?? node.preheader,
                    blocks: res.blocks && res.blocks.length > 0 ? res.blocks : node.blocks,
                  };
                }
                if (node.type === 'action_zns' && res.channel === 'zns' && res.znsPreviewText) {
                  return {
                    ...node,
                    previewText: res.znsPreviewText,
                  };
                }
                return node;
              }),
            },
          };
        });
        toast(t('journeys.aiCopyAppliedToast'));
      },
    }),
  );

  const runDryRun = async () => {
    if (!activeDraft) return;
    setDryRunError(null);
    try {
      const result = await queryClient.fetchQuery(
        orpc.email.dryRunJourney.queryOptions({
          input: {
            ...(activeDraft.id ? { journeyId: activeDraft.id } : {}),
            ...(activeDraft.topicId ? { topicId: activeDraft.topicId } : {}),
            graph: activeDraft.graph,
            ...(dryRunContactId ? { contactPointId: dryRunContactId } : {}),
            sample: dryRunSample,
            quietHoursEnabled: activeDraft.quietHoursEnabled,
            quietStartHour: activeDraft.quietStartHour,
            quietEndHour: activeDraft.quietEndHour,
            maxStepsPerEnrollment: activeDraft.maxStepsPerEnrollment,
            maxSendsPer24h: activeDraft.maxSendsPer24h,
          },
        }),
      );
      setDryRunResult(result);
    } catch (err) {
      setDryRunError(errorMessage(err));
    }
  };

  const openTemplate = (key: EmailJourneyTemplateKey) => {
    const next = buildDraftFromTemplate(key, defaultTopicId, locale);
    setSelectedJourneyId(null);
    setDraft(next);
    setSelectedNodeId(next.graph.entryNodeId);
    setDryRunResult(null);
  };

  const openExistingJourney = (summary: EmailJourneySummary) => {
    setSelectedJourneyId(summary.id);
    setDraft(null);
    setDryRunResult(null);
  };

  const mutateDraft = (updater: (prev: JourneyDraftState) => JourneyDraftState) => {
    if (!activeDraft) return;
    setDraft(updater(activeDraft));
  };

  const updateSelectedNode = (updater: (node: JourneyNode) => JourneyNode) => {
    mutateDraft((prev) => ({
      ...prev,
      graph: {
        ...prev.graph,
        nodes: prev.graph.nodes.map((n) => (n.id === effectiveSelectedNodeId ? updater(n) : n)),
      },
    }));
  };

  const handleSave = () => {
    if (!activeDraft) return;
    if (!activeDraft.topicId) {
      toast(t('journeys.selectTopicFirst'), 'error');
      return;
    }
    if (validation && !validation.valid) {
      toast(t('journeys.fixGraphBeforeSave'), 'error');
      return;
    }
    const basePayload = {
      idempotencyKey: makeUuid(),
      name: activeDraft.name.trim(),
      description: activeDraft.description.trim() || null,
      templateKey: activeDraft.templateKey,
      topicId: activeDraft.topicId,
      graph: activeDraft.graph,
      quietHoursEnabled: activeDraft.quietHoursEnabled,
      quietStartHour: activeDraft.quietStartHour,
      quietEndHour: activeDraft.quietEndHour,
      maxStepsPerEnrollment: activeDraft.maxStepsPerEnrollment,
      maxSendsPer24h: activeDraft.maxSendsPer24h,
      requiresExternalApproval: activeDraft.requiresExternalApproval,
      aiDrafted: activeDraft.aiDrafted,
    };
    if (activeDraft.id) {
      updateMutation.mutate({ id: activeDraft.id, ...basePayload });
    } else {
      createMutation.mutate(basePayload);
    }
  };

  if (journeysQuery.isLoading) return <CardSkeleton />;

  const journeys = journeysQuery.data?.journeys ?? [];
  const activeCount = journeys.filter((j) => j.status === 'active').length;
  const liveEnrollments = journeys.reduce((sum, j) => sum + j.counts.active + j.counts.waiting, 0);
  const completedEnrollments = journeys.reduce((sum, j) => sum + j.counts.completed, 0);
  const exitedEnrollments = journeys.reduce((sum, j) => sum + j.counts.exited, 0);

  const selectedNode = activeDraft?.graph.nodes.find((n) => n.id === effectiveSelectedNodeId) ?? null;
  const savedDetail = activeDraft?.id && detailQuery.data?.id === activeDraft.id ? detailQuery.data : null;
  const hasUnsavedChanges =
    activeDraft !== null &&
    (!savedDetail || JSON.stringify(activeDraft) !== JSON.stringify(buildDraftFromDetail(savedDetail)));
  const isBusy =
    createMutation.isPending ||
    updateMutation.isPending ||
    submitMutation.isPending ||
    decideMutation.isPending ||
    pauseMutation.isPending ||
    resumeMutation.isPending ||
    archiveMutation.isPending;

  const renderedOnce = new Set<string>();

  return (
    <div className="space-y-6" data-testid="journey-builder-panel">
      {/* Top KPI strip */}
      <StatStrip columns={4}>
        <StatCard label={t('journeys.kpiActiveJourneys')} value={String(activeCount)} />
        <StatCard label={t('journeys.kpiLiveEnrollments')} value={String(liveEnrollments)} />
        <StatCard label={t('journeys.kpiCompleted')} value={String(completedEnrollments)} />
        <StatCard label={t('journeys.kpiExited')} value={String(exitedEnrollments)} />
      </StatStrip>

      {/* Uy Operational Recommendations (no chat, no "Hỏi Uy" button - deterministic fallback with AI off) */}
      {recommendQuery.data && recommendQuery.data.recommendations.length > 0 && (
        <Card padding="md" className="space-y-3" data-testid="journey-uy-recommendations">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">{t('journeys.uyRecommendationsTitle')}</h2>
              <Badge variant={recommendQuery.data.source === 'ai' ? 'secondary' : 'outline'}>
                {recommendQuery.data.source === 'ai' ? t('journeys.uyAiBadge') : t('journeys.uyRuleBadge')}
              </Badge>
              <InfoPopover label={t('journeys.uyInfoLabel')} title={t('journeys.uyRecommendationsTitle')}>
                <p>{t('journeys.uyInfoBody')}</p>
              </InfoPopover>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {recommendQuery.data.recommendations.slice(0, 2).map((rec) => {
              const preset = EMAIL_JOURNEY_TEMPLATES.find((tpl) => tpl.key === rec.templateKey);
              return (
                <div
                  key={rec.templateKey}
                  className="flex flex-col justify-between gap-2 rounded-md border border-border bg-muted/20 p-3"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {preset ? (locale === 'vi' ? preset.nameVi : preset.nameEn) : rec.templateKey}
                      </span>
                      <Badge variant={rec.priority === 'high' ? 'default' : 'outline'}>{rec.metricHint}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">{rec.reason}</p>
                  </div>
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      onClick={() => openTemplate(rec.templateKey)}
                    >
                      {t('journeys.useTemplate')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* 4 1-Click SME Templates */}
      <section className="space-y-3" aria-label={t('journeys.templatesTitle')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-foreground">{t('journeys.templatesTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('journeys.templatesSubtitle')}</p>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="journey-template-grid">
          {EMAIL_JOURNEY_TEMPLATES.map((tpl) => (
            <Card key={tpl.key} padding="md" className="flex flex-col justify-between gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Badge variant="outline">{t(`journeys.categories.${tpl.category}`)}</Badge>
                  <span className="text-xs text-muted-foreground">
                    {t('journeys.nodeCountLabel', { count: String(tpl.buildGraph(locale).nodes.length) })}
                  </span>
                </div>
                <h3 className="text-sm font-semibold text-foreground">
                  {locale === 'vi' ? tpl.nameVi : tpl.nameEn}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {locale === 'vi' ? tpl.descriptionVi : tpl.descriptionEn}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className={`${TOUCH_BUTTON} w-full`}
                data-testid={`journey-template-${tpl.key}`}
                onClick={() => openTemplate(tpl.key)}
              >
                {t('journeys.startFromTemplate')}
              </Button>
            </Card>
          ))}
        </div>
      </section>

      {/* Saved Journeys List */}
      <Card padding="md" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">{t('journeys.listTitle')}</h2>
          <Button
            type="button"
            size="sm"
            className={TOUCH_BUTTON}
            onClick={() => openTemplate('welcome_new_customer')}
          >
            {t('journeys.newButton')}
          </Button>
        </div>

        {journeysQuery.error && <ErrorText>{errorMessage(journeysQuery.error)}</ErrorText>}

        {journeys.length === 0 ? (
          <Empty title={t('journeys.emptyTitle')} hint={t('journeys.emptyBody')} />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableCaption className="sr-only">{t('journeys.listTitle')}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('journeys.colName')}</TableHead>
                  <TableHead>{t('journeys.colTrigger')}</TableHead>
                  <TableHead>{t('journeys.colStatus')}</TableHead>
                  <TableHead>{t('journeys.colEnrollments')}</TableHead>
                  <TableHead>{t('journeys.colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {journeys.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <div className="font-medium text-foreground">{item.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {item.topicName} · {t('journeys.nodeCountLabel', { count: String(item.nodeCount) })}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {t(`journeys.triggers.${item.triggerKind}`)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={STATUS_VARIANT[item.status]}>{t(`journeys.status.${item.status}`)}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {t('journeys.enrollmentCounts', {
                        live: String(item.counts.active + item.counts.waiting),
                        done: String(item.counts.completed),
                        exited: String(item.counts.exited),
                      })}
                    </TableCell>
                    <TableCell>
                      <Button
                        type="button"
                        variant={selectedJourneyId === item.id ? 'default' : 'outline'}
                        size="sm"
                        className={TOUCH_BUTTON}
                        onClick={() => openExistingJourney(item)}
                      >
                        {t('journeys.openBuilder')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Active Visual Multi-Branch Builder Workspace */}
      {activeDraft && (
        <Card padding="md" className="space-y-5" data-testid="journey-canvas-workspace">
          {/* Builder Header & Action Bar */}
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  {activeDraft.id ? activeDraft.name : t('journeys.newDraftHeading')}
                </h2>
                {savedDetail && (
                  <Badge variant={STATUS_VARIANT[savedDetail.status]}>
                    {t(`journeys.status.${savedDetail.status}`)}
                  </Badge>
                )}
                {activeDraft.aiDrafted && <Badge variant="secondary">{t('journeys.aiDraftedBadge')}</Badge>}
              </div>
              <p className="text-xs text-muted-foreground">{t('journeys.builderHint')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_BUTTON}
                data-testid="journey-open-dry-run"
                onClick={() => {
                  setDryRunOpen(true);
                  void runDryRun();
                }}
              >
                {t('journeys.dryRunButton')}
              </Button>
              <Button
                type="button"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={isBusy || (validation !== null && !validation.valid)}
                data-testid="journey-save-button"
                onClick={handleSave}
              >
                {activeDraft.id ? t('journeys.saveChanges') : t('journeys.createDraft')}
              </Button>
              {savedDetail && savedDetail.status === 'draft' && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={isBusy || hasUnsavedChanges}
                  onClick={() => submitMutation.mutate({ idempotencyKey: makeUuid(), id: savedDetail.id })}
                >
                  {t('journeys.submitForApproval')}
                </Button>
              )}
              {savedDetail &&
                canApprove &&
                (savedDetail.status === 'pending_approval' || savedDetail.status === 'draft') && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className={TOUCH_BUTTON}
                    disabled={isBusy || hasUnsavedChanges}
                    data-testid="journey-approve-button"
                    onClick={() =>
                      decideMutation.mutate({
                        idempotencyKey: makeUuid(),
                        id: savedDetail.id,
                        decision: 'approve',
                        expectedContentHash: savedDetail.contentHash,
                      })
                    }
                  >
                    {t('journeys.approveAndActivate')}
                  </Button>
                )}
              {savedDetail && savedDetail.status === 'active' && canApprove && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={isBusy}
                  onClick={() => pauseMutation.mutate({ idempotencyKey: makeUuid(), id: savedDetail.id })}
                >
                  {t('journeys.pauseButton')}
                </Button>
              )}
              {savedDetail && savedDetail.status === 'paused' && canApprove && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={isBusy}
                  onClick={() => resumeMutation.mutate({ idempotencyKey: makeUuid(), id: savedDetail.id })}
                >
                  {t('journeys.resumeButton')}
                </Button>
              )}
              {savedDetail && savedDetail.status !== 'archived' && canApprove && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={isBusy}
                  onClick={() => archiveMutation.mutate({ idempotencyKey: makeUuid(), id: savedDetail.id })}
                >
                  {t('journeys.archiveButton')}
                </Button>
              )}
            </div>
          </div>

          {/* Mutation Errors */}
          {(createMutation.error ||
            updateMutation.error ||
            submitMutation.error ||
            decideMutation.error ||
            pauseMutation.error ||
            resumeMutation.error ||
            archiveMutation.error) && (
            <ErrorText>
              {errorMessage(
                createMutation.error ??
                  updateMutation.error ??
                  submitMutation.error ??
                  decideMutation.error ??
                  pauseMutation.error ??
                  resumeMutation.error ??
                  archiveMutation.error,
              )}
            </ErrorText>
          )}

          {/* Client-side DAG Validator Alert */}
          {validation && !validation.valid && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/5 p-3 text-xs text-destructive"
              data-testid="journey-validation-errors"
            >
              <div className="font-semibold">{t('journeys.validationErrorsTitle')}</div>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {validation.issues.map((issue, idx) => (
                  <li key={`${issue.code}-${idx}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Reject Form when pending approval */}
          {savedDetail && canApprove && savedDetail.status === 'pending_approval' && (
            <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/30 p-3">
              <div className="min-w-52 flex-1">
                <Field label={t('journeys.rejectReasonLabel')}>
                  {(control) => (
                    <Input
                      {...control}
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder={t('journeys.rejectReasonPlaceholder')}
                    />
                  )}
                </Field>
              </div>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={isBusy || hasUnsavedChanges}
                onClick={() =>
                  decideMutation.mutate({
                    idempotencyKey: makeUuid(),
                    id: savedDetail.id,
                    decision: 'reject',
                    expectedContentHash: savedDetail.contentHash,
                    reason: rejectReason.trim() || null,
                  })
                }
              >
                {t('journeys.rejectButton')}
              </Button>
            </div>
          )}

          {/* Main 2-column Builder Grid: Left = Visual Multi-Branch Canvas, Right = Settings & Node Inspector */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Visual Multi-Branch DAG Canvas */}
            <div className="space-y-4 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('journeys.canvasTitle')}</h3>
                <span className="text-xs text-muted-foreground">
                  {t('journeys.nodesQuota', {
                    count: String(activeDraft.graph.nodes.length),
                    max: String(EMAIL_JOURNEY_MAX_NODES),
                  })}
                </span>
              </div>

              <div className="rounded-lg border border-border bg-muted/10 p-4" data-testid="journey-visual-canvas">
                <JourneyCanvasBranch
                  nodeId={activeDraft.graph.entryNodeId}
                  graph={activeDraft.graph}
                  selectedNodeId={effectiveSelectedNodeId}
                  onSelectNode={setSelectedNodeId}
                  statsByNode={statsByNode}
                  ancestors={new Set()}
                  renderedOnce={renderedOnce}
                  t={t}
                />
              </div>

              {/* Add step after selected node */}
              {selectedNode && selectedNode.type !== 'exit' && activeDraft.graph.nodes.length < EMAIL_JOURNEY_MAX_NODES && (
                <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-card p-3">
                  <div className="min-w-40 flex-1">
                    <Field label={t('journeys.addStepTypeLabel')}>
                      {(control) => (
                        <NativeSelect
                          {...control}
                          value={addNodeType}
                          onChange={(e) => setAddNodeType(e.target.value as Exclude<JourneyNode['type'], 'trigger'>)}
                        >
                          <NativeSelectOption value="wait">{t('journeys.nodeTypes.wait')}</NativeSelectOption>
                          <NativeSelectOption value="condition">{t('journeys.nodeTypes.condition')}</NativeSelectOption>
                          <NativeSelectOption value="action_email">{t('journeys.nodeTypes.action_email')}</NativeSelectOption>
                          <NativeSelectOption value="action_zns">{t('journeys.nodeTypes.action_zns')}</NativeSelectOption>
                          <NativeSelectOption value="action_tag">{t('journeys.nodeTypes.action_tag')}</NativeSelectOption>
                          <NativeSelectOption value="action_crm_task">{t('journeys.nodeTypes.action_crm_task')}</NativeSelectOption>
                          <NativeSelectOption value="exit">{t('journeys.nodeTypes.exit')}</NativeSelectOption>
                        </NativeSelect>
                      )}
                    </Field>
                  </div>
                  {selectedNode.type === 'condition' && (
                    <div className="w-32">
                      <Field label={t('journeys.branchLabel')}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            value={addBranch === 'next' ? 'yes' : addBranch}
                            onChange={(e) => setAddBranch(e.target.value as EmailJourneyEdgeBranch)}
                          >
                            <NativeSelectOption value="yes">{t('journeys.branchYes')}</NativeSelectOption>
                            <NativeSelectOption value="no">{t('journeys.branchNo')}</NativeSelectOption>
                          </NativeSelect>
                        )}
                      </Field>
                    </div>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={TOUCH_BUTTON}
                    onClick={() => {
                      const branch: EmailJourneyEdgeBranch =
                        selectedNode.type === 'condition' ? (addBranch === 'no' ? 'no' : 'yes') : 'next';
                      const { graph, insertedId } = insertNodeAfter(
                        activeDraft.graph,
                        selectedNode.id,
                        branch,
                        addNodeType,
                        locale === 'vi',
                      );
                      mutateDraft((prev) => ({ ...prev, graph }));
                      setSelectedNodeId(insertedId);
                    }}
                  >
                    {t('journeys.insertStepButton')}
                  </Button>
                </div>
              )}
            </div>

            {/* Right Column: Journey Metadata + Guardrails + Selected Node Inspector */}
            <div className="space-y-4 lg:col-span-5">
              {/* Journey Settings & Guardrails */}
              <div className="space-y-3 rounded-lg border border-border bg-card p-4">
                <h3 className="text-sm font-semibold text-foreground">{t('journeys.settingsTitle')}</h3>
                <Field label={t('journeys.nameLabel')}>
                  {(control) => (
                    <Input
                      {...control}
                      value={activeDraft.name}
                      onChange={(e) => mutateDraft((prev) => ({ ...prev, name: e.target.value }))}
                    />
                  )}
                </Field>
                <Field label={t('journeys.descriptionLabel')}>
                  {(control) => (
                    <Textarea
                      {...control}
                      rows={2}
                      value={activeDraft.description}
                      onChange={(e) => mutateDraft((prev) => ({ ...prev, description: e.target.value }))}
                    />
                  )}
                </Field>
                <Field label={t('journeys.topicLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={activeDraft.topicId}
                      onChange={(e) => mutateDraft((prev) => ({ ...prev, topicId: e.target.value }))}
                    >
                      <NativeSelectOption value="">{t('journeys.selectTopicPlaceholder')}</NativeSelectOption>
                      {topics.map((tp) => (
                        <NativeSelectOption key={tp.id} value={tp.id}>
                          {tp.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>

                {/* Vietnam Quiet Hours (UTC+7) & Frequency Cap */}
                <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">{t('journeys.quietHoursLabel')}</span>
                    <Switch
                      checked={activeDraft.quietHoursEnabled}
                      onCheckedChange={(checked) =>
                        mutateDraft((prev) => ({ ...prev, quietHoursEnabled: Boolean(checked) }))
                      }
                      aria-label={t('journeys.quietHoursLabel')}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label={t('journeys.quietStartLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={0}
                          max={23}
                          value={activeDraft.quietStartHour}
                          disabled={!activeDraft.quietHoursEnabled}
                          onChange={(e) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              quietStartHour: clampInt(e.target.value, 0, 23, 0),
                            }))
                          }
                        />
                      )}
                    </Field>
                    <Field label={t('journeys.quietEndLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={0}
                          max={23}
                          value={activeDraft.quietEndHour}
                          disabled={!activeDraft.quietHoursEnabled}
                          onChange={(e) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              quietEndHour: clampInt(e.target.value, 0, 23, 0),
                            }))
                          }
                        />
                      )}
                    </Field>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label={t('journeys.maxStepsLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={1}
                          max={EMAIL_JOURNEY_MAX_STEPS_LIMIT}
                          value={activeDraft.maxStepsPerEnrollment}
                          onChange={(e) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              maxStepsPerEnrollment: clampInt(e.target.value, 1, EMAIL_JOURNEY_MAX_STEPS_LIMIT, 1),
                            }))
                          }
                        />
                      )}
                    </Field>
                    <Field label={t('journeys.freqCapLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={1}
                          max={EMAIL_JOURNEY_MAX_SENDS_24H}
                          value={activeDraft.maxSendsPer24h}
                          onChange={(e) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              maxSendsPer24h: clampInt(e.target.value, 1, EMAIL_JOURNEY_MAX_SENDS_24H, 1),
                            }))
                          }
                        />
                      )}
                    </Field>
                  </div>
                </div>
              </div>

              {/* Selected Node Inspector */}
              {selectedNode && (
                <div className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="journey-node-inspector">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{t('journeys.inspectorTitle')}</h3>
                      <Badge variant={NODE_BADGE_VARIANT[selectedNode.type]}>
                        {t(`journeys.nodeTypes.${selectedNode.type}`)}
                      </Badge>
                    </div>
                    {selectedNode.type !== 'trigger' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        onClick={() => {
                          const nextGraph = removeNodeFromGraph(activeDraft.graph, selectedNode.id);
                          mutateDraft((prev) => ({ ...prev, graph: nextGraph }));
                          setSelectedNodeId(nextGraph.entryNodeId);
                        }}
                      >
                        {t('journeys.removeNodeButton')}
                      </Button>
                    )}
                  </div>

                  <Field label={t('journeys.nodeLabelField')}>
                    {(control) => (
                      <Input
                        {...control}
                        value={selectedNode.label}
                        onChange={(e) => updateSelectedNode((n) => ({ ...n, label: e.target.value }))}
                      />
                    )}
                  </Field>

                  {selectedNode.type === 'trigger' && (
                    <Field label={t('journeys.triggerKindLabel')}>
                      {(control) => (
                        <NativeSelect
                          {...control}
                          value={selectedNode.triggerKind}
                          onChange={(e) =>
                            updateSelectedNode((n) =>
                              n.type === 'trigger'
                                ? { ...n, triggerKind: e.target.value as EmailJourneyTriggerKind }
                                : n,
                            )
                          }
                        >
                          {EMAIL_JOURNEY_TRIGGER_KINDS.map((kind) => (
                            <NativeSelectOption key={kind} value={kind}>
                              {t(`journeys.triggers.${kind}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                    </Field>
                  )}

                  {selectedNode.type === 'wait' && (
                    <Field label={t('journeys.waitHoursLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={0}
                          max={EMAIL_JOURNEY_MAX_WAIT_HOURS}
                          value={selectedNode.delayHours}
                          onChange={(e) =>
                            updateSelectedNode((n) =>
                              n.type === 'wait'
                                ? {
                                    ...n,
                                    delayHours: clampInt(e.target.value, 0, EMAIL_JOURNEY_MAX_WAIT_HOURS, 0),
                                  }
                                : n,
                            )
                          }
                        />
                      )}
                    </Field>
                  )}

                  {selectedNode.type === 'condition' && (
                    <>
                      <Field label={t('journeys.conditionFieldLabel')}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            value={selectedNode.field}
                            onChange={(e) => {
                              const nextField = e.target.value as EmailJourneyConditionField;
                              updateSelectedNode((n) => {
                                if (n.type !== 'condition') return n;
                                const defaultThreshold =
                                  nextField === 'days_inactive_gte'
                                    ? 30
                                    : nextField === 'order_count_gte'
                                      ? 1
                                      : undefined;
                                return {
                                  ...n,
                                  field: nextField,
                                  ...(defaultThreshold !== undefined && n.threshold === undefined
                                    ? { threshold: defaultThreshold }
                                    : {}),
                                };
                              });
                            }}
                          >
                            {EMAIL_JOURNEY_CONDITION_FIELDS.map((field) => (
                              <NativeSelectOption key={field} value={field}>
                                {t(`journeys.conditions.${field}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                      {selectedNode.field === 'has_tag' && (
                        <Field label={t('journeys.tagValueLabel')}>
                          {(control) => (
                            <Input
                              {...control}
                              value={selectedNode.tagValue ?? ''}
                              onChange={(e) =>
                                updateSelectedNode((n) =>
                                  n.type === 'condition' ? { ...n, tagValue: e.target.value } : n,
                                )
                              }
                            />
                          )}
                        </Field>
                      )}
                      {(selectedNode.field === 'order_count_gte' || selectedNode.field === 'days_inactive_gte') && (
                        <Field label={t('journeys.thresholdLabel')}>
                          {(control) => (
                            <Input
                              {...control}
                              type="number"
                              min={0}
                              max={10000}
                              value={selectedNode.threshold ?? (selectedNode.field === 'days_inactive_gte' ? 30 : 1)}
                              onChange={(e) =>
                                updateSelectedNode((n) =>
                                  n.type === 'condition'
                                    ? { ...n, threshold: clampInt(e.target.value, 0, 10000, 0) }
                                    : n,
                                )
                              }
                            />
                          )}
                        </Field>
                      )}
                    </>
                  )}

                  {selectedNode.type === 'action_email' && (
                    <>
                      <Field label={t('journeys.emailSubjectLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={selectedNode.subject}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_email' ? { ...n, subject: e.target.value } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.emailPreheaderLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={selectedNode.preheader ?? ''}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_email' ? { ...n, preheader: e.target.value || null } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.emailHeadingLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={readHeading(selectedNode.blocks)}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_email'
                                  ? { ...n, blocks: updateEmailBlocks(n.blocks, e.target.value, readText(n.blocks)) }
                                  : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.emailBodyLabel')}>
                        {(control) => (
                          <Textarea
                            {...control}
                            rows={3}
                            value={readText(selectedNode.blocks)}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_email'
                                  ? { ...n, blocks: updateEmailBlocks(n.blocks, readHeading(n.blocks), e.target.value) }
                                  : n,
                              )
                            }
                          />
                        )}
                      </Field>
                    </>
                  )}

                  {selectedNode.type === 'action_zns' && (
                    <>
                      <Field label={t('journeys.znsTemplateCodeLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={selectedNode.templateCode}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_zns' ? { ...n, templateCode: e.target.value } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.znsPreviewTextLabel')}>
                        {(control) => (
                          <Textarea
                            {...control}
                            rows={3}
                            value={selectedNode.previewText}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_zns' ? { ...n, previewText: e.target.value } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                    </>
                  )}

                  {(selectedNode.type === 'action_email' || selectedNode.type === 'action_zns') && (
                    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                      <Field label={t('journeys.uyDraftStepTitle')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={aiCopyGoal}
                            onChange={(e) => setAiCopyGoal(e.target.value)}
                            placeholder={t('journeys.uyDraftGoalPlaceholder')}
                          />
                        )}
                      </Field>
                      <AiActionButton
                        type="button"
                        variant="secondary"
                        size="sm"
                        aiModule="email"
                        className={TOUCH_BUTTON}
                        disabled={aiCopyMutation.isPending}
                        onClick={() => {
                          aiCopyTargetRef.current = { journeyId: activeDraft.id, nodeId: selectedNode.id };
                          aiCopyMutation.mutate({
                            channel: selectedNode.type === 'action_zns' ? 'zns' : 'email',
                            journeyName: activeDraft.name || 'Customer Journey',
                            stepLabel: selectedNode.label,
                            goal: aiCopyGoal.trim() || selectedNode.label,
                            language: locale,
                          });
                        }}
                      >
                        {aiCopyMutation.isPending ? t('journeys.uyDrafting') : t('journeys.uyDraftButton')}
                      </AiActionButton>
                    </div>
                  )}

                  {selectedNode.type === 'action_tag' && (
                    <>
                      <Field label={t('journeys.tagValueLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={selectedNode.tag}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_tag' ? { ...n, tag: e.target.value } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.tagOperationLabel')}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            value={selectedNode.operation}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_tag'
                                  ? { ...n, operation: e.target.value as 'add' | 'remove' }
                                  : n,
                              )
                            }
                          >
                            <NativeSelectOption value="add">{t('journeys.tagAdd')}</NativeSelectOption>
                            <NativeSelectOption value="remove">{t('journeys.tagRemove')}</NativeSelectOption>
                          </NativeSelect>
                        )}
                      </Field>
                    </>
                  )}

                  {selectedNode.type === 'action_crm_task' && (
                    <>
                      <Field label={t('journeys.crmTaskTitleLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            value={selectedNode.taskTitle}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_crm_task' ? { ...n, taskTitle: e.target.value } : n,
                              )
                            }
                          />
                        )}
                      </Field>
                      <Field label={t('journeys.crmTaskDueLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            min={1}
                            max={720}
                            value={selectedNode.dueInHours}
                            onChange={(e) =>
                              updateSelectedNode((n) =>
                                n.type === 'action_crm_task'
                                  ? { ...n, dueInHours: clampInt(e.target.value, 1, 720, 24) }
                                  : n,
                              )
                            }
                          />
                        )}
                      </Field>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Enrollments & Manual Enroll (for active saved journey) */}
          {savedDetail && (
            <div className="space-y-3 border-t border-border pt-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <h3 className="text-sm font-semibold text-foreground">{t('journeys.enrollmentsTitle')}</h3>
                {savedDetail.status === 'active' && (
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-52">
                      <Field label={t('journeys.manualEnrollLabel')}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            value={enrollContactId}
                            onChange={(e) => setEnrollContactId(e.target.value)}
                          >
                            <NativeSelectOption value="">{t('journeys.selectContactPlaceholder')}</NativeSelectOption>
                            {(contactsQuery.data?.contacts ?? []).map((c) => {
                              const emailLabel = c.valueNorm ?? c.id;
                              return (
                                <NativeSelectOption key={c.id} value={c.id}>
                                  {c.partyName ? `${c.partyName} (${emailLabel})` : emailLabel}
                                </NativeSelectOption>
                              );
                            })}
                          </NativeSelect>
                        )}
                      </Field>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className={TOUCH_BUTTON}
                      disabled={!enrollContactId || enrollMutation.isPending}
                      onClick={() =>
                        enrollMutation.mutate({
                          idempotencyKey: makeUuid(),
                          journeyId: savedDetail.id,
                          contactPointId: enrollContactId,
                        })
                      }
                    >
                      {t('journeys.enrollButton')}
                    </Button>
                  </div>
                )}
              </div>

              {enrollMutation.error && <ErrorText>{errorMessage(enrollMutation.error)}</ErrorText>}

              {savedDetail.recentEnrollments.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('journeys.noEnrollmentsYet')}</p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableCaption className="sr-only">{t('journeys.enrollmentsTitle')}</TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('journeys.colContact')}</TableHead>
                        <TableHead>{t('journeys.colCurrentNode')}</TableHead>
                        <TableHead>{t('journeys.colStatus')}</TableHead>
                        <TableHead>{t('journeys.colNextRun')}</TableHead>
                        <TableHead>{t('journeys.colActions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {savedDetail.recentEnrollments.map((enr) => (
                        <TableRow key={enr.id}>
                          <TableCell className="text-xs">
                            <div className="font-medium text-foreground">{enr.contactName ?? enr.contactEmail ?? enr.contactPointId}</div>
                            {enr.contactEmail && <div className="text-muted-foreground">{enr.contactEmail}</div>}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{enr.currentNodeId}</TableCell>
                          <TableCell>
                            <Badge variant={ENROLLMENT_VARIANT[enr.status]}>
                              {t(`journeys.enrollmentStatus.${enr.status}`)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {enr.nextRunAt ? dateTime(enr.nextRunAt) : '-'}
                          </TableCell>
                          <TableCell>
                            {(enr.status === 'active' || enr.status === 'waiting') && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className={TOUCH_BUTTON}
                                disabled={stopEnrollmentMutation.isPending}
                                onClick={() =>
                                  stopEnrollmentMutation.mutate({
                                    idempotencyKey: makeUuid(),
                                    enrollmentId: enr.id,
                                  })
                                }
                              >
                                {t('journeys.stopEnrollmentButton')}
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {/* Dry-Run Preview Sheet (Zero Side Effects) */}
      <Sheet open={dryRunOpen} onOpenChange={setDryRunOpen}>
        <SheetContent closeLabel={tCommon('close')}>
          <SheetHeader>
            <SheetTitle>{t('journeys.dryRunSheetTitle')}</SheetTitle>
          </SheetHeader>
          <SheetBody className="space-y-4">
            <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-foreground">
              {t('journeys.dryRunSafeNotice')}
            </div>

            <Field label={t('journeys.dryRunContactLabel')}>
              {(control) => (
                <NativeSelect {...control} value={dryRunContactId} onChange={(e) => setDryRunContactId(e.target.value)}>
                  <NativeSelectOption value="">{t('journeys.dryRunSampleProfileOption')}</NativeSelectOption>
                  {(contactsQuery.data?.contacts ?? []).map((c) => {
                    const emailLabel = c.valueNorm ?? c.id;
                    return (
                      <NativeSelectOption key={c.id} value={c.id}>
                        {c.partyName ? `${c.partyName} (${emailLabel})` : emailLabel}
                      </NativeSelectOption>
                    );
                  })}
                </NativeSelect>
              )}
            </Field>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={dryRunSample.emailSubscribed}
                  onCheckedChange={(checked) =>
                    setDryRunSample((prev) => ({ ...prev, emailSubscribed: Boolean(checked) }))
                  }
                />
                <span>{t('journeys.sampleEmailSubscribed')}</span>
              </label>
              <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={dryRunSample.znsOptedIn}
                  onCheckedChange={(checked) =>
                    setDryRunSample((prev) => ({ ...prev, znsOptedIn: Boolean(checked) }))
                  }
                />
                <span>{t('journeys.sampleZnsOptedIn')}</span>
              </label>
              <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={dryRunSample.hasOpenQuote}
                  onCheckedChange={(checked) =>
                    setDryRunSample((prev) => ({ ...prev, hasOpenQuote: Boolean(checked) }))
                  }
                />
                <span>{t('journeys.sampleHasOpenQuote')}</span>
              </label>
              <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={dryRunSample.hasReplied}
                  onCheckedChange={(checked) =>
                    setDryRunSample((prev) => ({ ...prev, hasReplied: Boolean(checked) }))
                  }
                />
                <span>{t('journeys.sampleHasReplied')}</span>
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <Field label={t('journeys.sampleOrdersLabel')}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={0}
                    max={1000}
                    value={dryRunSample.orderCount}
                    onChange={(e) =>
                      setDryRunSample((prev) => ({ ...prev, orderCount: clampInt(e.target.value, 0, 1000, 0) }))
                    }
                  />
                )}
              </Field>
              <Field label={t('journeys.sampleInactiveDaysLabel')}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={0}
                    max={3650}
                    value={dryRunSample.daysInactive}
                    onChange={(e) =>
                      setDryRunSample((prev) => ({ ...prev, daysInactive: clampInt(e.target.value, 0, 3650, 0) }))
                    }
                  />
                )}
              </Field>
              <Field label={t('journeys.sampleVnHourLabel')}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={0}
                    max={23}
                    value={dryRunSample.simulatedVietnamHour}
                    onChange={(e) =>
                      setDryRunSample((prev) => ({
                        ...prev,
                        simulatedVietnamHour: clampInt(e.target.value, 0, 23, 0),
                      }))
                    }
                  />
                )}
              </Field>
            </div>

            {dryRunError && <ErrorText>{dryRunError}</ErrorText>}

            {dryRunResult && (
              <div className="space-y-3" data-testid="journey-dry-run-result">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">{t('journeys.dryRunZeroSentBadge')}</Badge>
                  <Badge variant="outline">
                    {t('journeys.dryRunTotalWait', { hours: String(dryRunResult.totalWaitHours) })}
                  </Badge>
                  <Badge variant="default">{t(`journeys.dryRunFinal.${dryRunResult.finalStatus}`)}</Badge>
                </div>
                <ol className="space-y-2">
                  {dryRunResult.trace.map((step) => (
                    <li key={`${step.stepIndex}-${step.nodeId}`} className="rounded-md border border-border bg-card p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-muted-foreground">#{step.stepIndex}</span>
                          <Badge variant={NODE_BADGE_VARIANT[step.nodeType]}>
                            {t(`journeys.nodeTypes.${step.nodeType}`)}
                          </Badge>
                          <span className="text-xs font-medium text-foreground">{step.nodeLabel}</span>
                        </div>
                        <Badge variant="outline">{t(`journeys.stepOutcomes.${step.outcome}`)}</Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{step.summary}</p>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </SheetBody>
          <SheetFooter>
            <Button type="button" className={TOUCH_BUTTON} onClick={() => void runDryRun()}>
              {t('journeys.runDryRunNow')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
