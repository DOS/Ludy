// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): brief-to-campaign draft
// and 3-5 multi-variant copy engine with deterministic AI-off fallback.
// Reads org-scoped account/cap/style/kill-switch context via `ads.campaign.autopilot_draft_source`,
// calls the metered Uy drafter when AI is on and unpaused, falls back deterministically otherwise,
// runs `validatePlan` and deterministic safety checks, and returns a reviewable draft preview.
// NEVER writes to the database or spends money: saving runs through `ads.campaign.draft_save` and
// launch requires explicit 1-tap human approval (`ads.campaign.launch` proposal).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicAutopilotDraft,
  computeSafeAutopilotDailyBudget,
  type AdsAutopilotDraftAgentInput,
  type AdsAutopilotDraftCheckResult,
  type AdsAutopilotDraftOutput,
} from '@ludy/agent';
import {
  ADS_PLAN_LIMITS,
  adProviderCampaignRules,
  isSafeAdsHttpsUrl,
  lintAdsCopyPolicy,
  normalizeAdCampaignProvider,
  type AdsAutopilotCheckItem,
  type AdsAutopilotDraftAiState,
  type AdsAutopilotDraftInput,
  type AdsAutopilotDraftResult,
  type AdsAutopilotVariant,
  type AdsCampaignPlanDraft,
  type AdsPlanIssue,
} from '@ludy/kernel-contract';
import type { Actor, Runtime } from '@ludy/kernel-runtime';
import { addDays, validatePlan, type AdsAutopilotDraftSource } from '@ludy/mod-ads';

export interface AdsAutopilotDraftDeps {
  runtime: Runtime;
  draft?: ((input: AdsAutopilotDraftAgentInput) => Promise<AdsAutopilotDraftCheckResult>) | undefined;
  takeDraft?:
    | (() => { allowed: true; release: () => void } | { allowed: false; retryAfterSeconds?: number; reason?: string })
    | undefined;
}

function buildDeterministicChecks(params: {
  rawDestinationUrl: string | null;
  requiresLinkUrlAlways: boolean;
  objective: AdsCampaignPlanDraft['objective'];
  dailyBudget: string | null;
  clampedToCap: boolean;
  issues: readonly AdsPlanIssue[];
  variants: readonly AdsAutopilotVariant[];
}): AdsAutopilotCheckItem[] {
  const { rawDestinationUrl, requiresLinkUrlAlways, objective, dailyBudget, clampedToCap, issues, variants } = params;
  const checks: AdsAutopilotCheckItem[] = [];

  // 1. URL safety check (rejects javascript:, http:, credentials, private IPs, localhost).
  const hasRawUrl = rawDestinationUrl !== null && rawDestinationUrl.trim() !== '';
  if (hasRawUrl && !isSafeAdsHttpsUrl(rawDestinationUrl)) {
    checks.push({ code: 'url_safety', status: 'fail', params: { reason: 'unsafe_url' } });
  } else if (!hasRawUrl && (requiresLinkUrlAlways || objective !== 'messenger')) {
    checks.push({ code: 'url_safety', status: 'warn', params: { reason: 'missing_url' } });
  } else {
    checks.push({ code: 'url_safety', status: 'pass', params: {} });
  }

  // 2. Budget bounds check (decimal.js VND/currency floor + spend caps).
  const budgetErrors = issues.filter(
    (i) =>
      i.severity === 'error' &&
      (i.code === 'daily_cap_exceeded' ||
        i.code === 'monthly_cap_exceeded' ||
        i.code === 'budget_decimals' ||
        i.code === 'budget_too_high' ||
        i.code === 'no_cap' ||
        i.code === 'cap_currency' ||
        i.code === 'account_currency_unknown'),
  );
  const belowFloor = issues.some((i) => i.code === 'vnd_budget_below_floor');
  if (budgetErrors.length > 0 || dailyBudget === null) {
    checks.push({ code: 'budget_bounds', status: 'fail', params: { count: budgetErrors.length } });
  } else if (clampedToCap || belowFloor) {
    checks.push({
      code: 'budget_bounds',
      status: 'warn',
      params: { ...(clampedToCap ? { clamped: 'true' } : {}), ...(belowFloor ? { belowFloor: 'true' } : {}) },
    });
  } else {
    checks.push({ code: 'budget_bounds', status: 'pass', params: {} });
  }

  // 3. Policy and prohibited claims lint check.
  const policyCount = variants.reduce((sum, v) => sum + v.policyWarnings.length, 0);
  checks.push({
    code: 'policy_lint',
    status: policyCount > 0 ? 'warn' : 'pass',
    params: { count: policyCount },
  });

  // 4. Copy length and CTA platform bounds check.
  const copyErrors = issues.filter(
    (i) =>
      i.severity === 'error' &&
      (i.code === 'headline_too_long' ||
        i.code === 'primary_text_too_long' ||
        i.code === 'x_post_too_long' ||
        i.code === 'call_to_action_unsupported' ||
        i.code === 'messenger_call_to_action'),
  );
  const copyWarnings = issues.filter(
    (i) => i.severity === 'warning' && (i.code === 'headline_long' || i.code === 'primary_text_long'),
  );
  checks.push({
    code: 'copy_bounds',
    status: copyErrors.length > 0 ? 'fail' : copyWarnings.length > 0 ? 'warn' : 'pass',
    params: { errors: copyErrors.length, warnings: copyWarnings.length },
  });

  // 5. Owner Decision A2 human approval gate indicator (always enforced).
  checks.push({ code: 'human_approval_required', status: 'pass', params: {} });

  return checks;
}

export async function runAdsAutopilotDraft(
  deps: AdsAutopilotDraftDeps,
  scope: { orgId: string; actor: Actor },
  input: AdsAutopilotDraftInput,
): Promise<AdsAutopilotDraftResult> {
  const source = await deps.runtime.query<AdsAutopilotDraftSource>(
    'ads.campaign.autopilot_draft_source',
    { adAccountId: input.adAccountId },
    scope,
  );
  const platform = normalizeAdCampaignProvider(source.provider);
  const rules = adProviderCampaignRules(source.provider);
  const objective = input.objective && rules.objectives.includes(input.objective) ? input.objective : rules.defaultObjective;
  const language: 'vi' | 'en' = input.language ?? 'vi';

  const rawDestinationUrl = input.destinationUrl?.trim() ? input.destinationUrl.trim() : null;
  const safeDestinationUrl = rawDestinationUrl && isSafeAdsHttpsUrl(rawDestinationUrl) ? rawDestinationUrl : null;

  const agentInput: AdsAutopilotDraftAgentInput = {
    brief: input.brief,
    ...(input.targetAudience !== undefined ? { targetAudience: input.targetAudience } : {}),
    provider: source.provider,
    objective,
    ...(input.dailyBudgetCap !== undefined ? { dailyBudgetCap: input.dailyBudgetCap } : {}),
    ...(input.totalBudgetCap !== undefined ? { totalBudgetCap: input.totalBudgetCap } : {}),
    ...(input.durationDays !== undefined ? { durationDays: input.durationDays } : {}),
    destinationUrl: safeDestinationUrl,
    currency: source.currency,
    language,
    orgName: source.orgName,
    style: source.adStyle,
  };

  let aiState: AdsAutopilotDraftAiState = 'deterministic';
  let deterministicFallback = true;
  let generated: AdsAutopilotDraftOutput = buildDeterministicAutopilotDraft(agentInput);

  if (input.mode === 'auto') {
    if (!deps.draft) {
      aiState = 'ai_off';
    } else if (source.aiPaused) {
      aiState = 'paused';
    } else {
      const ticket = deps.takeDraft ? deps.takeDraft() : null;
      if (ticket && !ticket.allowed) {
        aiState = 'busy';
      } else {
        try {
          const checked = await deps.draft(agentInput);
          if (checked.kind === 'ok') {
            generated = checked.draft;
            aiState = 'ok';
            deterministicFallback = false;
          } else {
            aiState = 'refused';
          }
        } catch (error) {
          if (error instanceof AiMeterMissingError) {
            throw error;
          }
          if (error instanceof AiBudgetExhaustedError) {
            aiState = 'budget';
          } else {
            aiState = 'busy';
          }
        } finally {
          if (ticket?.allowed) ticket.release();
        }
      }
    }
  }

  const days = Math.min(30, Math.max(1, input.durationDays ?? generated.durationDays));
  const startOn = addDays(source.today, 1);
  const endOn = addDays(startOn, days - 1);

  // Only owners/admins may see or have budgets automatically clamped to org spend caps (matches campaign-draft.ts cap privacy).
  const matchingCaps =
    source.canSeeCaps && source.currency
      ? source.caps.filter((c) => c.currency === source.currency)
      : [];
  const orgDailyCaps = matchingCaps.filter((c) => c.period === 'daily').map((c) => c.amount);
  const orgMonthlyCaps = matchingCaps.filter((c) => c.period === 'monthly').map((c) => c.amount);

  const budget = computeSafeAutopilotDailyBudget({
    currency: source.currency,
    provider: source.provider,
    durationDays: days,
    dailyBudgetCap: input.dailyBudgetCap,
    totalBudgetCap: input.totalBudgetCap,
    orgDailyCaps,
    orgMonthlyCaps,
  });

  const variants: AdsAutopilotVariant[] = generated.variants.map((v) => ({
    headline: v.headline,
    primaryText: v.primaryText,
    callToAction: v.callToAction,
    hook: v.hook,
    creativeBrief: v.creativeBrief,
    policyWarnings: lintAdsCopyPolicy(`${v.headline}\n${v.primaryText}`),
  }));

  const resolvedLinkUrl =
    !rules.requiresLinkUrlAlways && objective === 'messenger'
      ? null
      : safeDestinationUrl ?? (generated.linkUrl && isSafeAdsHttpsUrl(generated.linkUrl) ? generated.linkUrl : null);

  const plan: AdsCampaignPlanDraft = {
    name: generated.name,
    objective,
    dailyBudget: budget.dailyBudget,
    startOn,
    endOn,
    targeting: {
      locations: generated.targeting.locations.map((l) =>
        l.region ? { country: l.country, region: l.region } : { country: l.country },
      ),
      ageMin: generated.targeting.ageMin,
      ageMax: generated.targeting.ageMax,
      gender: generated.targeting.gender,
      interests: generated.targeting.interests,
    },
    linkUrl: resolvedLinkUrl,
    pageConnectionId: rules.requiresFacebookPage ? source.defaultPageConnectionId : null,
    sourcePostId: null,
    mediaFileId: null,
    variants: variants.slice(0, ADS_PLAN_LIMITS.variantsMax).map((v) => ({
      headline: v.headline,
      primaryText: v.primaryText,
      callToAction: v.callToAction,
    })),
  };

  const validated = validatePlan(plan, {
    today: source.today,
    currency: source.currency,
    provider: source.provider,
    caps: source.caps,
    adAccountId: source.adAccountId,
    writeEnabled: source.writeEnabled,
    accountWriteEnabled: source.accountWriteEnabled,
    launchesBlocked: source.launchesBlocked,
    pageOk: rules.requiresFacebookPage && source.defaultPageConnectionId ? true : null,
  });

  const rawIssues: AdsPlanIssue[] = [...validated.issues];
  if (rawDestinationUrl !== null && !isSafeAdsHttpsUrl(rawDestinationUrl)) {
    if (!rawIssues.some((i) => i.code === 'link_unsafe')) {
      rawIssues.unshift({ code: 'link_unsafe', severity: 'error', field: 'linkUrl', params: {} });
    }
  }
  const issues = source.canSeeCaps
    ? rawIssues
    : rawIssues.map((i) =>
        'cap' in i.params ? { ...i, params: Object.fromEntries(Object.entries(i.params).filter(([k]) => k !== 'cap')) } : i,
      );

  const checks = buildDeterministicChecks({
    rawDestinationUrl,
    requiresLinkUrlAlways: rules.requiresLinkUrlAlways,
    objective,
    dailyBudget: budget.dailyBudget,
    clampedToCap: budget.clampedToCap,
    issues,
    variants,
  });

  return {
    aiState,
    deterministicFallback,
    platform,
    currency: source.currency,
    plan,
    variants,
    dailyBudget: budget.dailyBudget,
    maxSpend: validated.maxSpend ?? budget.maxSpend,
    days,
    issues,
    checks,
    generatedAt: new Date().toISOString(),
  };
}
