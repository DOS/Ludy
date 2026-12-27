// SPDX-License-Identifier: AGPL-3.0-only
// Uy operational coworker Inbox workload bottleneck & routing-tweak digest (#12124, Wave D4).
// Strictly PII-free input (member aliases M1..Mn and aggregate counts/medians only; zero customer messages,
// names, phones, emails, or UUIDs). Zero tools, zero DB writes, fail-closed output guards, metered under
// AI_FEATURES['social.inbox_bottleneck_digest'].
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { draftLinksOutside } from './conversation.ts';
import { chatModel, type AiConfig } from './index.ts';
import {
  hasAddress,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
} from './injection-guards.ts';
import { EMPTY_TOOLSET_HASH, hashPrompt, metered, type AiUsageSink } from './meter.ts';

const CONVERSATION_KINDS = ['comment_thread', 'direct', 'email', 'lead'] as const;
const CONVERSATION_ROUTING_PROVIDERS = [
  'sandbox',
  'facebook_page',
  'instagram',
  'threads',
  'zalo_oa',
  'whatsapp',
  'telegram',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'landing_page',
  'web_chat',
  'web_inquiry',
] as const;
const CONVERSATION_ROUTING_ASSIGN_MODES = ['member', 'round_robin'] as const;
const CONVERSATION_ROUTING_FALLBACK_MODES = ['unassigned', 'round_robin'] as const;
const ROUTING_PROPOSAL_ACTIONS = ['create_rule', 'enable_round_robin_fallback'] as const;
const CONVERSATION_ROUTING_NAME_MAX = 120;

type ConversationKind = (typeof CONVERSATION_KINDS)[number];
type ConversationRoutingProvider = (typeof CONVERSATION_ROUTING_PROVIDERS)[number];
type ConversationRoutingAssignMode = (typeof CONVERSATION_ROUTING_ASSIGN_MODES)[number];
type ConversationRoutingFallbackMode = (typeof CONVERSATION_ROUTING_FALLBACK_MODES)[number];
type RoutingProposalAction = (typeof ROUTING_PROPOSAL_ACTIONS)[number];

export const INBOX_BOTTLENECK_SUMMARY_MAX = 400;
export const INBOX_BOTTLENECK_BULLET_MAX = 300;
export const INBOX_BOTTLENECK_BULLETS_MAX = 5;
export const INBOX_BOTTLENECK_PROPOSALS_MAX = 3;
export const INBOX_BOTTLENECK_TITLE_MAX = 140;
export const INBOX_BOTTLENECK_REASON_MAX = 400;

export interface InboxBottleneckMemberFact {
  readonly alias: string;
  readonly available: boolean;
  readonly openCount: number;
  readonly newCount: number;
  readonly overdueCount: number;
  readonly repliedCount: number;
  readonly medianFirstReplyMinutes: number | null;
  readonly sharePercent: number;
}

export interface InboxBottleneckChannelFact {
  readonly provider: string;
  readonly openCount: number;
  readonly unassignedCount: number;
  readonly overdueCount: number;
  readonly medianFirstReplyMinutes: number | null;
}

export interface InboxBottleneckDigestInput {
  readonly language?: 'vi' | 'en';
  readonly windowDays: number;
  readonly routingEnabled: boolean;
  readonly fallbackMode: ConversationRoutingFallbackMode;
  readonly overdueReplyMinutes: number | null;
  readonly activeRuleCount: number;
  readonly totalOpen: number;
  readonly totalNew: number;
  readonly totalUnassigned: number;
  readonly totalOverdue: number;
  readonly medianFirstReplyMinutes: number | null;
  readonly members: readonly InboxBottleneckMemberFact[];
  readonly channels: readonly InboxBottleneckChannelFact[];
}

export const zInboxBottleneckDigestOut = z.object({
  summary: z.string(),
  bottlenecks: z.array(z.string()).max(INBOX_BOTTLENECK_BULLETS_MAX),
  proposals: z
    .array(
      z.object({
        action: z.enum(ROUTING_PROPOSAL_ACTIONS),
        title: z.string(),
        reason: z.string(),
        suggestedRule: z
          .object({
            name: z.string(),
            channelProvider: z.enum(CONVERSATION_ROUTING_PROVIDERS).nullable(),
            conversationKind: z.enum(CONVERSATION_KINDS).nullable(),
            assignMode: z.enum(CONVERSATION_ROUTING_ASSIGN_MODES),
            assigneeAlias: z.string().nullable(),
            poolAliases: z.array(z.string()).max(20),
          })
          .nullable(),
      }),
    )
    .max(INBOX_BOTTLENECK_PROPOSALS_MAX),
});
export type InboxBottleneckDigestOut = z.infer<typeof zInboxBottleneckDigestOut>;

export interface InboxBottleneckProposalValidated {
  readonly action: RoutingProposalAction;
  readonly title: string;
  readonly reason: string;
  readonly suggestedRule: {
    readonly name: string;
    readonly channelProvider: ConversationRoutingProvider | null;
    readonly conversationKind: ConversationKind | null;
    readonly assignMode: ConversationRoutingAssignMode;
    readonly assigneeAlias: string | null;
    readonly poolAliases: readonly string[];
  } | null;
}

export interface InboxBottleneckDigestValidated {
  readonly summary: string;
  readonly bottlenecks: readonly string[];
  readonly proposals: readonly InboxBottleneckProposalValidated[];
}

export type InboxBottleneckFailureCode = 'EMPTY' | 'TOO_LONG' | 'AI_OUTPUT_UNSAFE';

export type InboxBottleneckDigestCheckResult =
  | { readonly kind: 'ok'; readonly digest: InboxBottleneckDigestValidated }
  | { readonly kind: 'refused'; readonly code: InboxBottleneckFailureCode };

export interface InboxBottleneckPrompt {
  readonly system: string;
  readonly prompt: string;
}

export type InboxBottleneckDigestGenerator = (
  prompt: InboxBottleneckPrompt,
) => Promise<{
  output: InboxBottleneckDigestOut | null;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined };
}>;

function isUnsafeDigestText(text: string, trustedTokens: readonly string[]): boolean {
  if (hasStealthControls(text) || hasInvisibleFormat(text)) return true;
  if (hasPromptMarkupLeak(text) || hasAutonomousActionDirective(text)) return true;
  if (draftLinksOutside(text, []).length > 0) return true;
  if (hasObfuscatedContactOrLink(text, [])) return true;
  if (hasAddress(text)) return true;
  if (hasUngroundedMoneyOrIdToken(text, trustedTokens)) return true;
  if (hasUngroundedMoneyOrScaleWords(text)) return true;
  return false;
}

function cleanPlain(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function buildInboxBottleneckPrompt(input: InboxBottleneckDigestInput): InboxBottleneckPrompt {
  const languageName = input.language === 'en' ? 'English' : 'Vietnamese';
  const system = [
    'You are Uy, the Social & Marketing operational coworker for a Vietnamese SME.',
    'Analyze strictly aggregate Inbox workload and response-time statistics to spot bottlenecks and load imbalance, and propose up to 3 concrete routing-rule tweaks for human owner/admin approval.',
    `Write summary, bottlenecks, proposal titles, and reasons in plain, concise ${languageName}.`,
    'Never mention helpdesk tickets, ticket IDs, or SLA contracts; refer only to conversations, replies, and overdue replies.',
    'Refer to team members strictly by their exact aliases (such as M1, M2) and never invent names, emails, phone numbers, URLs, or addresses.',
    'Only quote exact counts, minute values, and percentages provided in the input stats; never compute or invent new percentage figures.',
    'Never claim you already created, updated, or applied any routing rule; every proposal waits for human approval.',
    'If assignMode is "member", assigneeAlias must be one of the available member aliases given and poolAliases must be [].',
    'If assignMode is "round_robin", assigneeAlias must be null and poolAliases may list 0 or more member aliases from the input.',
  ].join(' ');

  const memberLines =
    input.members.length === 0
      ? ['  (no eligible members)']
      : input.members.map(
          (m) =>
            `  - ${m.alias}: available=${m.available ? 'yes' : 'no'}, open=${m.openCount}, new=${m.newCount}, overdue=${m.overdueCount}, replied=${m.repliedCount}, medianFirstReplyMin=${m.medianFirstReplyMinutes ?? 'none'}, loadSharePct=${m.sharePercent}`,
        );
  const channelLines =
    input.channels.length === 0
      ? ['  (no active channel threads)']
      : input.channels.map(
          (c) =>
            `  - ${c.provider}: open=${c.openCount}, unassigned=${c.unassignedCount}, overdue=${c.overdueCount}, medianFirstReplyMin=${c.medianFirstReplyMinutes ?? 'none'}`,
        );

  const prompt = [
    `Window: last ${input.windowDays} day(s)`,
    `Routing enabled: ${input.routingEnabled}, fallbackMode: ${input.fallbackMode}, activeRules: ${input.activeRuleCount}, overdueThresholdMin: ${input.overdueReplyMinutes ?? 'off'}`,
    `Totals: open=${input.totalOpen}, new=${input.totalNew}, unassigned=${input.totalUnassigned}, overdue=${input.totalOverdue}, medianFirstReplyMin=${input.medianFirstReplyMinutes ?? 'none'}`,
    'Members:',
    ...memberLines,
    'Channels:',
    ...channelLines,
  ].join('\n');

  return { system, prompt };
}

export function validateInboxBottleneckOutput(
  raw: InboxBottleneckDigestOut | null | undefined,
  allowedAliases: ReadonlySet<string>,
  trustedTokens: readonly string[] = [],
): InboxBottleneckDigestCheckResult {
  if (!raw) return { kind: 'refused', code: 'EMPTY' };
  const parsed = zInboxBottleneckDigestOut.safeParse(raw);
  if (!parsed.success) return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };

  const summary = cleanPlain(parsed.data.summary);
  if (!summary) return { kind: 'refused', code: 'EMPTY' };
  if (isUnsafeDigestText(summary, trustedTokens)) return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
  if ([...summary].length > INBOX_BOTTLENECK_SUMMARY_MAX) return { kind: 'refused', code: 'TOO_LONG' };

  const bottlenecks: string[] = [];
  for (const item of parsed.data.bottlenecks) {
    const cleaned = cleanPlain(item);
    if (!cleaned) continue;
    if (isUnsafeDigestText(cleaned, trustedTokens)) return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
    if ([...cleaned].length > INBOX_BOTTLENECK_BULLET_MAX) return { kind: 'refused', code: 'TOO_LONG' };
    bottlenecks.push(cleaned);
  }

  const proposals: InboxBottleneckProposalValidated[] = [];
  for (const prop of parsed.data.proposals) {
    const title = cleanPlain(prop.title);
    const reason = cleanPlain(prop.reason);
    if (!title || !reason) continue;
    if (isUnsafeDigestText(title, trustedTokens) || isUnsafeDigestText(reason, trustedTokens)) {
      return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
    }
    if ([...title].length > INBOX_BOTTLENECK_TITLE_MAX || [...reason].length > INBOX_BOTTLENECK_REASON_MAX) {
      return { kind: 'refused', code: 'TOO_LONG' };
    }

    let suggestedRule: InboxBottleneckProposalValidated['suggestedRule'] = null;
    if (prop.suggestedRule !== null) {
      const ruleName = cleanPlain(prop.suggestedRule.name);
      if (!ruleName || [...ruleName].length > CONVERSATION_ROUTING_NAME_MAX || isUnsafeDigestText(ruleName, trustedTokens)) {
        return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
      }
      if (prop.suggestedRule.assignMode === 'member') {
        const alias = prop.suggestedRule.assigneeAlias?.trim() ?? null;
        // Fail closed when AI hallucinates or omits a member alias instead of silently dropping or widening.
        if (!alias || !allowedAliases.has(alias)) {
          return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
        }
        suggestedRule = {
          name: ruleName,
          channelProvider: prop.suggestedRule.channelProvider,
          conversationKind: prop.suggestedRule.conversationKind,
          assignMode: 'member',
          assigneeAlias: alias,
          poolAliases: [],
        };
      } else {
        const cleanedPool: string[] = [];
        for (const rawAlias of prop.suggestedRule.poolAliases) {
          const trimmed = rawAlias.trim();
          // Fail closed on any unknown alias rather than collapsing poolAliases to [] (all members).
          if (!trimmed || !allowedAliases.has(trimmed)) {
            return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
          }
          if (!cleanedPool.includes(trimmed)) cleanedPool.push(trimmed);
        }
        suggestedRule = {
          name: ruleName,
          channelProvider: prop.suggestedRule.channelProvider,
          conversationKind: prop.suggestedRule.conversationKind,
          assignMode: 'round_robin',
          assigneeAlias: null,
          poolAliases: cleanedPool,
        };
      }
    }

    // Keep proposal action and structured rule payload consistent for transparent human approval.
    if (prop.action === 'create_rule' && suggestedRule === null) {
      continue;
    }
    if (prop.action === 'enable_round_robin_fallback') {
      suggestedRule = null;
    }

    proposals.push({
      action: prop.action,
      title,
      reason,
      suggestedRule,
    });
  }

  return {
    kind: 'ok',
    digest: {
      summary,
      bottlenecks,
      proposals,
    },
  };
}

export async function analyzeInboxBottlenecksWithUy(
  config: AiConfig,
  input: InboxBottleneckDigestInput,
  options?: {
    onUsage?: AiUsageSink;
    generator?: InboxBottleneckDigestGenerator;
  },
): Promise<InboxBottleneckDigestCheckResult> {
  const built = buildInboxBottleneckPrompt(input);
  const allowedAliases = new Set(input.members.map((m) => m.alias));
  const trustedTokens = [...new Set([
    ...input.members.map((m) => `${m.sharePercent}%`),
    ...(input.totalOpen > 0
      ? [
          `${Math.round((input.totalUnassigned / input.totalOpen) * 100)}%`,
          `${Math.round((input.totalOverdue / input.totalOpen) * 100)}%`,
        ]
      : []),
  ])];
  const promptHash = hashPrompt({ system: built.system, prompt: built.prompt });
  const meta = {
    promptHash,
    toolsetHash: EMPTY_TOOLSET_HASH,
  };
  const result = options?.generator
    ? await metered('social.inbox_bottleneck_digest', () => options.generator!(built), options.onUsage, undefined, undefined, meta)
    : await metered(
        'social.inbox_bottleneck_digest',
        () =>
          generateText({
            model: chatModel(config),
            output: Output.object({ schema: zInboxBottleneckDigestOut }),
            system: built.system,
            prompt: built.prompt,
            maxOutputTokens: 1200,
            abortSignal: AbortSignal.timeout(config.timeoutMs ?? 30_000),
            ...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
          }),
        options?.onUsage,
        undefined,
        undefined,
        meta,
      );
  return validateInboxBottleneckOutput(result.output, allowedAliases, trustedTokens);
}
