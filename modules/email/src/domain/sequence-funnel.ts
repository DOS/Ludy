// SPDX-License-Identifier: AGPL-3.0-only
// Pure sequence step-level funnel calculation and deterministic Uy optimization rules (#10762).
// Works 100% without AI: zero I/O, zero network, strictly bounded deterministic heuristics.
import type {
  EmailSequenceEnrollmentStatus,
  EmailSequenceFunnel,
  EmailSequenceFunnelFinding,
  EmailSequenceFunnelKpis,
  EmailSequenceFunnelStep,
  EmailTemplateLocale,
} from '@ludy/kernel-contract';

export const SEQUENCE_FUNNEL_MIN_SAMPLE = 5;
export const SEQUENCE_FUNNEL_HIGH_BOUNCE_PCT = 5;
export const SEQUENCE_FUNNEL_HIGH_UNSUB_PCT = 3;
export const SEQUENCE_FUNNEL_HIGH_NEG_EXIT_PCT = 15;
export const SEQUENCE_FUNNEL_STEEP_DROPOFF_PCT = 30;
export const SEQUENCE_FUNNEL_STRONG_REPLY_PCT = 5;
const MAX_FINDINGS = 5;

export interface SequenceFunnelStepMeta {
  stepId: string;
  stepOrder: number;
  delayHours: number;
  subject: string;
}

export interface SequenceFunnelEnrollmentSample {
  status: EmailSequenceEnrollmentStatus;
  currentStep: number;
}

export interface SequenceFunnelStepDeliveryMetrics {
  stepOrder: number;
  sent: number;
  delivered: number;
  bounced: number;
  hardBounced: number;
  softBounced: number;
  complained: number;
  queued: number;
  failed: number;
}

export interface ComputeSequenceFunnelInput {
  sequence: EmailSequenceFunnel['sequence'];
  filters: EmailSequenceFunnel['filters'];
  truncated: boolean;
  steps: readonly SequenceFunnelStepMeta[];
  enrollments: readonly SequenceFunnelEnrollmentSample[];
  deliveryByStep: readonly SequenceFunnelStepDeliveryMetrics[];
}

export function roundPct1(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const clamped = Math.max(0, Math.min(100, (numerator / denominator) * 100));
  return Math.round(clamped * 10) / 10;
}

function fmtPct(value: number, language: EmailTemplateLocale): string {
  const fixed = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return language === 'vi' ? `${fixed.replace('.', ',')}%` : `${fixed}%`;
}

function isStoppedStatus(status: EmailSequenceEnrollmentStatus): boolean {
  return (
    status === 'stopped_unsubscribed' ||
    status === 'stopped_replied' ||
    status === 'stopped_suppressed' ||
    status === 'stopped_manual'
  );
}

export function buildUySequenceFunnelFindings(
  kpis: EmailSequenceFunnelKpis,
  steps: readonly EmailSequenceFunnelStep[],
  language: EmailTemplateLocale,
): EmailSequenceFunnelFinding[] {
  const isVi = language === 'vi';

  if (kpis.enrolled < SEQUENCE_FUNNEL_MIN_SAMPLE) {
    return [
      {
        code: 'low_sample',
        severity: 'info',
        stepOrder: null,
        title: isVi ? 'Mẫu dữ liệu còn nhỏ' : 'Early sample size',
        detail: isVi
          ? `Hiện có ${kpis.enrolled} liên hệ trong bộ lọc này (tối thiểu ${SEQUENCE_FUNNEL_MIN_SAMPLE} liên hệ để đánh giá tỷ lệ chuyển đổi theo bước).`
          : `There are ${kpis.enrolled} contacts in this filter (at least ${SEQUENCE_FUNNEL_MIN_SAMPLE} contacts are needed to evaluate step conversion trends).`,
        recommendation: isVi
          ? 'Tiếp tục theo dõi khi có thêm khách hàng tham gia chuỗi trước khi chỉnh sửa nội dung hoặc khoảng cách gửi.'
          : 'Monitor enrollment volume before changing step copy or send delays.',
      },
    ];
  }

  const findings: EmailSequenceFunnelFinding[] = [];

  // 1. High bounce rate per step (>= 5% with sent >= 5), worst first.
  const bounceSteps = steps
    .filter((s) => s.sent >= SEQUENCE_FUNNEL_MIN_SAMPLE && s.bounceRatePct !== null && s.bounceRatePct >= SEQUENCE_FUNNEL_HIGH_BOUNCE_PCT)
    .sort((a, b) => (b.bounceRatePct ?? 0) - (a.bounceRatePct ?? 0) || a.stepOrder - b.stepOrder);
  for (const s of bounceSteps) {
    const rate = fmtPct(s.bounceRatePct!, language);
    findings.push({
      code: 'high_bounce_step',
      severity: 'warning',
      stepOrder: s.stepOrder,
      title: isVi ? `Bước ${s.stepOrder} có tỷ lệ trả lại cao (${rate})` : `Step ${s.stepOrder} has a high bounce rate (${rate})`,
      detail: isVi
        ? `${s.bounced}/${s.sent} email bị trả lại ở bước ${s.stepOrder} (vĩnh viễn: ${s.hardBounced}, tạm thời: ${s.softBounced}).`
        : `${s.bounced}/${s.sent} emails bounced at step ${s.stepOrder} (hard: ${s.hardBounced}, soft: ${s.softBounced}).`,
      recommendation: isVi
        ? 'Làm sạch danh sách địa chỉ nguồn đăng ký, kiểm tra xác nhận 2 bước (double opt-in) và xác thực bản ghi SPF/DKIM của tên miền gửi.'
        : 'Clean the signup source list, keep double opt-in active, and verify sender domain SPF/DKIM records.',
    });
  }

  // 2. High unsubscribe (>= 3%) or negative exits (>= 15%) per step with reached >= 5.
  const unsubSteps = steps
    .filter(
      (s) =>
        s.reached >= SEQUENCE_FUNNEL_MIN_SAMPLE &&
        ((s.unsubscribeRatePct !== null && s.unsubscribeRatePct >= SEQUENCE_FUNNEL_HIGH_UNSUB_PCT) ||
          (s.negativeExitRatePct !== null && s.negativeExitRatePct >= SEQUENCE_FUNNEL_HIGH_NEG_EXIT_PCT)),
    )
    .sort((a, b) => (b.negativeExitRatePct ?? 0) - (a.negativeExitRatePct ?? 0) || a.stepOrder - b.stepOrder);
  for (const s of unsubSteps) {
    const unsubRate = s.unsubscribeRatePct !== null ? fmtPct(s.unsubscribeRatePct, language) : '0%';
    const negRate = s.negativeExitRatePct !== null ? fmtPct(s.negativeExitRatePct, language) : '0%';
    findings.push({
      code: 'high_unsubscribe_step',
      severity: 'warning',
      stepOrder: s.stepOrder,
      title: isVi ? `Bước ${s.stepOrder} có tỷ lệ rời chuỗi tiêu cực cao` : `Step ${s.stepOrder} has elevated negative exits`,
      detail: isVi
        ? `Ở bước ${s.stepOrder}, có ${s.unsubscribed} lượt hủy đăng ký (${unsubRate}) và tổng ${s.negativeExits}/${s.reached} lượt rời tiêu cực (${negRate}).`
        : `At step ${s.stepOrder}, ${s.unsubscribed} contacts unsubscribed (${unsubRate}) with ${s.negativeExits}/${s.reached} total negative exits (${negRate}).`,
      recommendation: isVi
        ? 'Rà soát lại tiêu đề, mật độ bán hàng hoặc giãn khoảng cách gửi trước bước này để giảm cảm giác bị làm phiền.'
        : 'Review the subject line, sales tone, or delay before this step to reduce subscriber fatigue.',
    });
  }

  // 3. Steep drop-off (>= 30%) between consecutive steps when previous step reached >= 5.
  const dropoffSteps: Array<{ step: EmailSequenceFunnelStep; prev: EmailSequenceFunnelStep }> = [];
  for (let i = 1; i < steps.length; i += 1) {
    const prev = steps[i - 1]!;
    const step = steps[i]!;
    if (
      prev.reached >= SEQUENCE_FUNNEL_MIN_SAMPLE &&
      step.dropoffFromPrevPct !== null &&
      step.dropoffFromPrevPct >= SEQUENCE_FUNNEL_STEEP_DROPOFF_PCT
    ) {
      dropoffSteps.push({ step, prev });
    }
  }
  dropoffSteps.sort(
    (a, b) => (b.step.dropoffFromPrevPct ?? 0) - (a.step.dropoffFromPrevPct ?? 0) || a.step.stepOrder - b.step.stepOrder,
  );
  for (const { step, prev } of dropoffSteps) {
    const dropRate = fmtPct(step.dropoffFromPrevPct!, language);
    const waitingHintVi =
      step.waiting > 0
        ? ` (trong đó ${step.waiting} liên hệ đang chờ đến giờ gửi bước ${step.stepOrder})`
        : '';
    const waitingHintEn =
      step.waiting > 0
        ? ` (${step.waiting} contacts are still waiting for step ${step.stepOrder} to become due)`
        : '';
    findings.push({
      code: 'steep_dropoff_step',
      severity: 'warning',
      stepOrder: step.stepOrder,
      title: isVi
        ? `Giảm mạnh từ bước ${prev.stepOrder} sang bước ${step.stepOrder} (${dropRate})`
        : `Steep drop-off from step ${prev.stepOrder} to step ${step.stepOrder} (${dropRate})`,
      detail: isVi
        ? `Chỉ ${step.reached}/${prev.reached} liên hệ đi tiếp từ bước ${prev.stepOrder} sang bước ${step.stepOrder}${waitingHintVi}.`
        : `Only ${step.reached}/${prev.reached} contacts progressed from step ${prev.stepOrder} to step ${step.stepOrder}${waitingHintEn}.`,
      recommendation: isVi
        ? 'Kiểm tra lại độ trễ giữa hai bước, các lượt dừng ở bước trước và đảm bảo nội dung bước trước dẫn dắt tự nhiên sang bước kế tiếp.'
        : 'Check the delay between these steps, review exits at the prior step, and strengthen the transition into this step.',
    });
  }

  // 4. Strong reply step (>= 5% with reached >= 5).
  const replySteps = steps
    .filter((s) => s.reached >= SEQUENCE_FUNNEL_MIN_SAMPLE && s.replyRatePct !== null && s.replyRatePct >= SEQUENCE_FUNNEL_STRONG_REPLY_PCT)
    .sort((a, b) => (b.replyRatePct ?? 0) - (a.replyRatePct ?? 0) || a.stepOrder - b.stepOrder);
  for (const s of replySteps) {
    const rate = fmtPct(s.replyRatePct!, language);
    findings.push({
      code: 'strong_reply_step',
      severity: 'positive',
      stepOrder: s.stepOrder,
      title: isVi ? `Bước ${s.stepOrder} tạo phản hồi tích cực (${rate})` : `Step ${s.stepOrder} drives strong replies (${rate})`,
      detail: isVi
        ? `${s.replied}/${s.reached} liên hệ đã trả lời email ở bước ${s.stepOrder} (đây là tín hiệu dừng tích cực, không tính vào rời chuỗi tiêu cực).`
        : `${s.replied}/${s.reached} contacts replied at step ${s.stepOrder} (counted as a positive stop, separate from negative exits).`,
      recommendation: isVi
        ? 'Giữ cấu trúc câu hỏi mở hoặc lời mời trao đổi ở bước này và áp dụng tương tự cho các chuỗi khác.'
        : 'Keep the question or call-to-reply format from this step and reuse it in other sequences.',
    });
  }

  if (findings.length === 0) {
    const deliveryText = kpis.deliveryRatePct !== null ? fmtPct(kpis.deliveryRatePct, language) : isVi ? 'chưa có dữ liệu' : 'n/a';
    const completionText = kpis.completionRatePct !== null ? fmtPct(kpis.completionRatePct, language) : isVi ? 'chưa có dữ liệu' : 'n/a';
    return [
      {
        code: 'healthy_funnel',
        severity: 'positive',
        stepOrder: null,
        title: isVi ? 'Phễu chuỗi đang vận hành ổn định' : 'Sequence funnel looks healthy',
        detail: isVi
          ? `Trong ${kpis.enrolled} liên hệ tham gia, tỷ lệ hoàn tất đạt ${completionText} và tỷ lệ gửi tới hộp thư đạt ${deliveryText}, chưa có bước nào vượt ngưỡng cảnh báo.`
          : `Across ${kpis.enrolled} enrolled contacts, completion is ${completionText} and delivery is ${deliveryText}, with no step crossing alert thresholds.`,
        recommendation: isVi
          ? 'Duy trì nhịp gửi hiện tại và tiếp tục theo dõi định kỳ khi lượng đăng ký tăng lên.'
          : 'Maintain the current cadence and continue periodic checks as enrollment grows.',
      },
    ];
  }

  return findings.slice(0, MAX_FINDINGS);
}

export function computeSequenceFunnel(input: ComputeSequenceFunnelInput): EmailSequenceFunnel {
  const orderedSteps = [...input.steps].sort((a, b) => a.stepOrder - b.stepOrder);
  const deliveryMap = new Map<number, SequenceFunnelStepDeliveryMetrics>();
  for (const row of input.deliveryByStep) {
    const existing = deliveryMap.get(row.stepOrder);
    if (existing) {
      existing.sent += row.sent;
      existing.delivered += row.delivered;
      existing.bounced += row.bounced;
      existing.hardBounced += row.hardBounced;
      existing.softBounced += row.softBounced;
      existing.complained += row.complained;
      existing.queued += row.queued;
      existing.failed += row.failed;
    } else {
      deliveryMap.set(row.stepOrder, { ...row });
    }
  }

  const enrolled = input.enrollments.length;
  let active = 0;
  let completed = 0;
  let replied = 0;
  let unsubscribed = 0;
  let suppressed = 0;
  let manualStopped = 0;
  let paused = 0;
  let preStep1Stopped = 0;

  for (const enr of input.enrollments) {
    if (enr.status === 'active') active += 1;
    else if (enr.status === 'completed') completed += 1;
    else if (enr.status === 'stopped_replied') replied += 1;
    else if (enr.status === 'stopped_unsubscribed') unsubscribed += 1;
    else if (enr.status === 'stopped_suppressed') suppressed += 1;
    else if (enr.status === 'stopped_manual') manualStopped += 1;
    else if (enr.status === 'paused') paused += 1;

    if (enr.currentStep === 0 && isStoppedStatus(enr.status)) {
      preStep1Stopped += 1;
    }
  }

  let totalSent = 0;
  let totalDelivered = 0;
  let totalBounced = 0;
  let totalHardBounced = 0;
  let totalSoftBounced = 0;
  let totalComplained = 0;
  for (const row of deliveryMap.values()) {
    totalSent += row.sent;
    totalDelivered += row.delivered;
    totalBounced += row.bounced;
    totalHardBounced += row.hardBounced;
    totalSoftBounced += row.softBounced;
    totalComplained += row.complained;
  }

  const steps: EmailSequenceFunnelStep[] = [];
  for (let i = 0; i < orderedSteps.length; i += 1) {
    const meta = orderedSteps[i]!;
    const prevStepOrder = i > 0 ? orderedSteps[i - 1]!.stepOrder : 0;
    const nextStepOrder = i + 1 < orderedSteps.length ? orderedSteps[i + 1]!.stepOrder : null;

    let reached = 0;
    let waiting = 0;
    let progressedToNext = 0;
    let stepReplied = 0;
    let stepUnsubscribed = 0;
    let stepSuppressed = 0;
    let stepManualStopped = 0;

    for (const enr of input.enrollments) {
      if (enr.currentStep >= meta.stepOrder) reached += 1;
      if (enr.status === 'active' && enr.currentStep === prevStepOrder) waiting += 1;
      if (nextStepOrder !== null && enr.currentStep >= nextStepOrder) progressedToNext += 1;
      if (enr.currentStep === meta.stepOrder) {
        if (enr.status === 'stopped_replied') stepReplied += 1;
        else if (enr.status === 'stopped_unsubscribed') stepUnsubscribed += 1;
        else if (enr.status === 'stopped_suppressed') stepSuppressed += 1;
        else if (enr.status === 'stopped_manual') stepManualStopped += 1;
      }
    }

    const stepNegativeExits = stepUnsubscribed + stepSuppressed + stepManualStopped;
    const delivery = deliveryMap.get(meta.stepOrder);
    const sent = delivery?.sent ?? 0;
    const delivered = delivery?.delivered ?? 0;
    const bounced = delivery?.bounced ?? 0;
    const hardBounced = delivery?.hardBounced ?? 0;
    const softBounced = delivery?.softBounced ?? 0;
    const complained = delivery?.complained ?? 0;
    const queued = delivery?.queued ?? 0;
    const failed = delivery?.failed ?? 0;

    const prevReached = i > 0 ? steps[i - 1]!.reached : 0;
    const conversionFromPrevPct = i === 0 ? null : roundPct1(reached, prevReached);
    const dropoffFromPrevPct =
      conversionFromPrevPct === null ? null : Math.max(0, Math.min(100, Math.round((100 - conversionFromPrevPct) * 10) / 10));

    steps.push({
      stepId: meta.stepId,
      stepOrder: meta.stepOrder,
      delayHours: meta.delayHours,
      subject: meta.subject,
      reached,
      waiting,
      progressedToNext,
      sent,
      delivered,
      bounced,
      hardBounced,
      softBounced,
      complained,
      queued,
      failed,
      replied: stepReplied,
      unsubscribed: stepUnsubscribed,
      suppressed: stepSuppressed,
      manualStopped: stepManualStopped,
      negativeExits: stepNegativeExits,
      deliveryRatePct: roundPct1(delivered, sent),
      bounceRatePct: roundPct1(bounced, sent),
      replyRatePct: roundPct1(stepReplied, reached),
      unsubscribeRatePct: roundPct1(stepUnsubscribed, reached),
      negativeExitRatePct: roundPct1(stepNegativeExits, reached),
      conversionFromPrevPct,
      dropoffFromPrevPct,
      reachSharePct: roundPct1(reached, enrolled),
    });
  }

  const negativeExits = unsubscribed + suppressed + manualStopped;
  const kpis: EmailSequenceFunnelKpis = {
    enrolled,
    active,
    completed,
    completionRatePct: roundPct1(completed, enrolled),
    totalSent,
    delivered: totalDelivered,
    deliveryRatePct: roundPct1(totalDelivered, totalSent),
    bounced: totalBounced,
    hardBounced: totalHardBounced,
    softBounced: totalSoftBounced,
    bounceRatePct: roundPct1(totalBounced, totalSent),
    complained: totalComplained,
    replied,
    replyRatePct: roundPct1(replied, enrolled),
    unsubscribed,
    suppressed,
    manualStopped,
    negativeExits,
    negativeExitRatePct: roundPct1(negativeExits, enrolled),
    paused,
    preStep1Stopped,
  };

  const uyFindings = buildUySequenceFunnelFindings(kpis, steps, input.filters.language);

  return {
    sequence: input.sequence,
    filters: input.filters,
    truncated: input.truncated,
    trackingCapabilities: {
      openTrackingSupported: false,
      clickTrackingSupported: false,
    },
    kpis,
    steps,
    uyFindings,
  };
}
