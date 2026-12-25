// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Wave G4 (#12508) CSAT & Verified Testimonials AI coworkers:
// - Dy grounded R2 apology/recovery reply draft for 1-3 star CSAT feedback (crm.csat_recovery).
// - Uy Social quote post draft from an owner-approved 4-5 star testimonial (social.testimonial_quote).
// - Uy top verified testimonials picker for the Landing Page editor (social.landing_testimonials).
// Every model call runs outside any DB transaction through DraftBudget + AI budget meter, respects
// global/org/module kill switches, and guarantees 100% deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  buildFallbackCsatRecoveryReply,
  buildFallbackLandingTestimonials,
  buildFallbackTestimonialQuotePost,
  type CsatRecoveryCheckResult,
  type CsatRecoveryDraftInput,
  type LandingTestimonialCandidate,
  type LandingTestimonialsCheckResult,
  type LandingTestimonialsSuggestInput,
  type TestimonialQuoteCheckResult,
  type TestimonialQuoteDraftInput,
} from '@ludy/agent';
import type {
  ApprovedTestimonialsListResult,
  FeedbackAiState,
  FeedbackRecoveryDraftInput,
  FeedbackRecoveryDraftOutput,
  LandingPageDetail,
  LandingPageTestimonialSuggestInput,
  LandingPageTestimonialSuggestOutput,
  TestimonialSocialDraftInput,
  TestimonialSocialDraftOutput,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { FeedbackRecoveryAiSource, FeedbackSocialQuoteAiSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CrmFeedbackAi {
  draftCsatRecovery?: ((input: CsatRecoveryDraftInput) => Promise<CsatRecoveryCheckResult>) | null;
  draftTestimonialQuote?: ((input: TestimonialQuoteDraftInput) => Promise<TestimonialQuoteCheckResult>) | null;
  suggestLandingTestimonials?: ((input: LandingTestimonialsSuggestInput) => Promise<LandingTestimonialsCheckResult>) | null;
  budget: DraftBudget;
}

export function crmFeedbackAi(
  ports: {
    draftCsatRecovery?: ((input: CsatRecoveryDraftInput) => Promise<CsatRecoveryCheckResult>) | null;
    draftTestimonialQuote?: ((input: TestimonialQuoteDraftInput) => Promise<TestimonialQuoteCheckResult>) | null;
    suggestLandingTestimonials?: ((input: LandingTestimonialsSuggestInput) => Promise<LandingTestimonialsCheckResult>) | null;
  },
  budget: DraftBudget,
): CrmFeedbackAi {
  return { ...ports, budget };
}

function buildRecoveryChecklist(source: FeedbackRecoveryAiSource, locale: 'vi' | 'en'): string[] {
  const ref = source.sourceLabel;
  if (locale === 'en') {
    return [
      source.sourceKind === 'booking'
        ? `Review booking ${ref} notes and staff handoff details before replying.`
        : `Verify order ${ref} fulfillment, items, and delivery history before replying.`,
      'Confirm any remedy or compensation internally before promising it to the customer.',
      'Send the approved reply to the customer and log the outcome in the recovery queue.',
    ];
  }
  return [
    source.sourceKind === 'booking'
      ? `Kiểm tra lại chi tiết lịch hẹn ${ref} và ghi chú phục vụ trước khi phản hồi.`
      : `Kiểm tra lại thông tin đơn hàng ${ref} và lịch sử giao nhận trước khi phản hồi.`,
    'Xác nhận nội bộ trước khi đề xuất bất kỳ phương án hoàn tiền hay ưu đãi nào.',
    'Gửi phản hồi sau khi chỉnh sửa phù hợp và cập nhật ghi chú đã xử lý tại hàng đợi CSAT.',
  ];
}

export async function draftRecoveryForFeedback(
  runtime: Runtime,
  ai: CrmFeedbackAi,
  orgId: string,
  actor: UserActor,
  input: FeedbackRecoveryDraftInput,
): Promise<FeedbackRecoveryDraftOutput> {
  const source = await runtime.query<FeedbackRecoveryAiSource>(
    'crm.feedback.recovery_ai_source',
    { feedbackId: input.feedbackId },
    { actor, orgId },
  );
  const locale: 'vi' | 'en' = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const draftInput: CsatRecoveryDraftInput = {
    locale,
    rating: source.rating,
    sourceKind: source.sourceKind,
    sourceLabel: source.sourceLabel,
    comment: source.comment,
    sellerName: source.sellerName,
  };
  const checklist = buildRecoveryChecklist(source, locale);
  const fallback = (state: FeedbackAiState): FeedbackRecoveryDraftOutput => ({
    ai: state,
    tainted: false,
    replyDraft: buildFallbackCsatRecoveryReply(draftInput),
    checklist,
    conversationId: source.conversationId,
  });

  if (source.aiStopped || !ai.draftCsatRecovery) return fallback('off');
  if (source.aiBudgetSpent) return fallback('budget');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ai.draftCsatRecovery(draftInput);
    if (res.kind !== 'ok') {
      console.error(`[crm-feedback-ai] recovery draft refused: ${res.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      replyDraft: res.reply,
      checklist,
      conversationId: source.conversationId,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[crm-feedback-ai] recovery draft failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function draftSocialQuoteForTestimonial(
  runtime: Runtime,
  ai: CrmFeedbackAi,
  orgId: string,
  actor: UserActor,
  input: TestimonialSocialDraftInput,
): Promise<TestimonialSocialDraftOutput> {
  const source = await runtime.query<FeedbackSocialQuoteAiSource>(
    'crm.feedback.social_quote_ai_source',
    { feedbackId: input.feedbackId },
    { actor, orgId },
  );
  const locale: 'vi' | 'en' = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const stars = '★'.repeat(Math.max(4, Math.min(5, source.rating)));
  const headline =
    locale === 'en'
      ? `${stars} Verified customer review`
      : `${stars} Đánh giá từ khách hàng đã xác thực`;
  const quoteInput: TestimonialQuoteDraftInput = {
    locale,
    rating: source.rating,
    comment: source.comment,
    displayName: source.displayName,
    sourceKind: source.sourceKind,
    sellerName: source.sellerName,
  };
  const fallback = (state: FeedbackAiState): TestimonialSocialDraftOutput => {
    const built = buildFallbackTestimonialQuotePost(quoteInput);
    return {
      ai: state,
      tainted: false,
      headline,
      caption: built.body,
      hashtags: built.hashtags,
    };
  };

  const socialOn = await runtime.appOn(orgId, 'social', { fresh: true });
  if (!socialOn || source.aiStopped || !ai.draftTestimonialQuote) return fallback('off');
  if (source.aiBudgetSpent) return fallback('budget');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ai.draftTestimonialQuote(quoteInput);
    if (res.kind !== 'ok') {
      console.error(`[crm-feedback-ai] social quote draft refused: ${res.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      headline,
      caption: res.body,
      hashtags: res.hashtags,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[crm-feedback-ai] social quote draft failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function suggestTestimonialsForLandingPage(
  runtime: Runtime,
  ai: CrmFeedbackAi,
  orgId: string,
  actor: UserActor,
  input: LandingPageTestimonialSuggestInput,
): Promise<LandingPageTestimonialSuggestOutput> {
  if (!runtime.installed('crm')) {
    return { ai: 'off', tainted: false, recommendedIds: [], reason: null };
  }
  let listRes: ApprovedTestimonialsListResult;
  try {
    listRes = await runtime.query<ApprovedTestimonialsListResult>(
      'crm.feedback.testimonials_list',
      { limit: 30 },
      { actor, orgId },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'QUERY_NOT_FOUND')) {
      return { ai: 'off', tainted: false, recommendedIds: [], reason: null };
    }
    throw error;
  }

  const candidates: LandingTestimonialCandidate[] = listRes.items.map((item) => ({
    id: item.id,
    rating: item.rating,
    comment: item.comment,
    displayName: item.displayName,
    sourceKind: item.sourceKind,
    submittedAt: item.submittedAt,
  }));
  if (candidates.length === 0) {
    return { ai: 'off', tainted: false, recommendedIds: [], reason: null };
  }

  let pageTitle: string | null = null;
  let pageHeadline: string | null = input.headline ?? null;
  let offerTitle: string | null = input.offerTitle ?? null;
  if (input.pageId) {
    try {
      const pageRes = await runtime.query<{ page: LandingPageDetail }>(
        'social.landing_page.get',
        { id: input.pageId },
        { actor, orgId },
      );
      pageTitle = pageRes.page.title;
      if (!pageHeadline) pageHeadline = pageRes.page.headline;
      if (!offerTitle) offerTitle = pageRes.page.offerTitle;
    } catch {
      // Optional enrichment only; fall back to input fields if page not found.
    }
  }

  const status = await runtime.query<{ aiStopped: boolean; aiBudgetSpent: boolean }>(
    'social.landing_page.ai_status',
    {},
    { actor, orgId },
  );
  const locale: 'vi' | 'en' = input.locale ?? 'vi';
  const maxPick = input.maxCount ?? 3;
  const fallback = (state: FeedbackAiState): LandingPageTestimonialSuggestOutput => {
    const picks = buildFallbackLandingTestimonials(candidates, locale, maxPick);
    return {
      ai: state,
      tainted: false,
      recommendedIds: picks.map((p) => p.id),
      reason:
        locale === 'en'
          ? 'Selected top recent 4-5 star verified reviews with customer comments.'
          : 'Đã chọn các đánh giá 4-5 sao đã xác thực nổi bật và mới nhất có nhận xét chi tiết.',
    };
  };

  if (status.aiStopped || !ai.suggestLandingTestimonials) return fallback('off');
  if (status.aiBudgetSpent) return fallback('budget');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ai.suggestLandingTestimonials({
      locale,
      pageTitle,
      pageHeadline,
      offerTitle,
      candidates,
      maxPick,
    });
    if (res.kind !== 'ok') {
      console.error(`[crm-feedback-ai] landing testimonials suggest refused: ${res.code}`);
      return fallback('refused');
    }
    const allowlist = new Set(candidates.map((c) => c.id));
    const recommendedIds = res.picks.map((p) => p.id).filter((id) => allowlist.has(id));
    if (recommendedIds.length === 0) return fallback('refused');
    const firstReason = res.picks[0]?.reason ?? null;
    return {
      ai: 'used',
      tainted: true,
      recommendedIds,
      reason: firstReason,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[crm-feedback-ai] landing testimonials suggest failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
