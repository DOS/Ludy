// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic signer timeline, deadline, 1-tap action gating, and Vy next-step helpers
// for non-draft eSign envelope details (Slice 90, #8934). Works 100% with AI off.
import type { SignEnvelopeStatus, SignRoutingMode, SignSignerRole, SignSignerStatus } from './sign-fields.ts';
import { isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export const SIGN_SENT_DEADLINE_SOON_HOURS = 72;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type SignSentSignerStage = 'signed' | 'viewed' | 'waiting' | 'declined';

export interface SignSentSignerInput {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole: SignSignerRole;
  readonly routingOrder: number;
  readonly status: SignSignerStatus;
  readonly viewedAt?: string | null | undefined;
  readonly signedAt?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly declineReason?: string | null | undefined;
}

export interface SignSentSignerStep {
  readonly id: string;
  readonly name: string;
  readonly roleLabel: string | null;
  readonly signerRole: SignSignerRole;
  readonly routingOrder: number;
  readonly stage: SignSentSignerStage;
  readonly timestamp: string | null;
  readonly isCurrentTurn: boolean;
  readonly declineReason: string | null;
}

export type SignSentDeadlineKind =
  | 'none'
  | 'completed'
  | 'expired'
  | 'soon_hours'
  | 'soon_days'
  | 'normal_days';

export interface SignSentDeadlineInfo {
  readonly kind: SignSentDeadlineKind;
  readonly value: number;
  readonly expiresAt: string | null;
}

export interface SignSentProgressSummary {
  readonly steps: readonly SignSentSignerStep[];
  readonly ccCount: number;
  readonly signedCount: number;
  readonly viewedCount: number;
  readonly waitingCount: number;
  readonly declinedCount: number;
  readonly totalActionableCount: number;
  readonly progressPercent: number;
  readonly nextPendingSigner: SignSentSignerStep | null;
  readonly declinedSigner: SignSentSignerStep | null;
  readonly deadline: SignSentDeadlineInfo;
}

export interface SignSentPrimaryActionFlags {
  readonly showRemindZalo: boolean;
  readonly showCopyLink: boolean;
  readonly showExtendExpiry: boolean;
  readonly showDownloadPdf: boolean;
  readonly showDownloadDossier: boolean;
}

export type SignSentVyNudgeKind =
  | 'none'
  | 'confidential_guard'
  | 'expiring_soon'
  | 'remind_viewed'
  | 'remind_waiting'
  | 'completed_download'
  | 'declined_review'
  | 'expired_extend';

export interface SignSentVyNudge {
  readonly kind: SignSentVyNudgeKind;
  readonly targetSignerName: string | null;
  readonly deadlineHoursOrDays: number;
  readonly deadlineUnit: 'hours' | 'days' | null;
  readonly copyText: string | null;
}

export function isSentDetailHeroStatus(status: SignEnvelopeStatus): boolean {
  return status !== 'draft';
}

export function classifySentSignerStage(signer: Pick<SignSentSignerInput, 'status' | 'viewedAt'>): SignSentSignerStage {
  if (signer.status === 'signed') return 'signed';
  if (signer.status === 'declined') return 'declined';
  if (signer.status === 'viewed') return 'viewed';
  if (signer.status === 'pending' && signer.viewedAt) return 'viewed';
  return 'waiting';
}

export function resolveSentSignerTimestamp(
  signer: Pick<SignSentSignerInput, 'signedAt' | 'declinedAt' | 'viewedAt'>,
  stage: SignSentSignerStage,
): string | null {
  if (stage === 'signed') return signer.signedAt ?? signer.viewedAt ?? null;
  if (stage === 'declined') return signer.declinedAt ?? signer.viewedAt ?? null;
  if (stage === 'viewed') return signer.viewedAt ?? null;
  return null;
}

export function computeSentDeadlineInfo(input: {
  status: SignEnvelopeStatus;
  expiresAt: string | null | undefined;
  nowMs?: number | undefined;
}): SignSentDeadlineInfo {
  const expiresAt = input.expiresAt ?? null;
  if (input.status === 'completed') {
    return { kind: 'completed', value: 0, expiresAt };
  }
  if (input.status === 'expired') {
    return { kind: 'expired', value: 0, expiresAt };
  }
  if (!expiresAt || input.status === 'voided' || input.status === 'declined' || input.status === 'draft') {
    return { kind: 'none', value: 0, expiresAt };
  }
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) {
    return { kind: 'none', value: 0, expiresAt: null };
  }
  const nowMs = input.nowMs ?? Date.now();
  const diffMs = expMs - nowMs;
  if (diffMs <= 0) {
    return { kind: 'expired', value: 0, expiresAt };
  }
  if (diffMs < DAY_MS) {
    return { kind: 'soon_hours', value: Math.max(1, Math.ceil(diffMs / HOUR_MS)), expiresAt };
  }
  const days = Math.max(1, Math.ceil(diffMs / DAY_MS));
  if (diffMs <= SIGN_SENT_DEADLINE_SOON_HOURS * HOUR_MS) {
    return { kind: 'soon_days', value: days, expiresAt };
  }
  return { kind: 'normal_days', value: days, expiresAt };
}

export function buildSentProgressSummary(input: {
  status: SignEnvelopeStatus;
  routingMode: SignRoutingMode;
  expiresAt: string | null | undefined;
  signers: readonly SignSentSignerInput[];
  nowMs?: number | undefined;
}): SignSentProgressSummary {
  let ccCount = 0;
  const actionable: SignSentSignerInput[] = [];
  for (const signer of input.signers) {
    if (signer.signerRole === 'cc') {
      ccCount += 1;
    } else {
      actionable.push(signer);
    }
  }
  actionable.sort((a, b) => a.routingOrder - b.routingOrder);

  const isActive = input.status === 'sent' || input.status === 'in_progress';
  const firstPendingOrder = isActive
    ? (actionable.find((s) => {
        const stage = classifySentSignerStage(s);
        return stage === 'waiting' || stage === 'viewed';
      })?.routingOrder ?? null)
    : null;

  let signedCount = 0;
  let viewedCount = 0;
  let waitingCount = 0;
  let declinedCount = 0;

  const steps: SignSentSignerStep[] = actionable.map((signer) => {
    const stage = classifySentSignerStage(signer);
    if (stage === 'signed') signedCount += 1;
    else if (stage === 'viewed') viewedCount += 1;
    else if (stage === 'declined') declinedCount += 1;
    else waitingCount += 1;

    const isPending = stage === 'waiting' || stage === 'viewed';
    const isCurrentTurn =
      isActive &&
      isPending &&
      (input.routingMode === 'parallel' ||
        (firstPendingOrder !== null && signer.routingOrder === firstPendingOrder));

    return {
      id: signer.id,
      name: signer.name,
      roleLabel: signer.roleLabel?.trim() ? signer.roleLabel.trim() : null,
      signerRole: signer.signerRole,
      routingOrder: signer.routingOrder,
      stage,
      timestamp: resolveSentSignerTimestamp(signer, stage),
      isCurrentTurn,
      declineReason: signer.declineReason?.trim() ? signer.declineReason.trim() : null,
    };
  });

  const totalActionableCount = steps.length;
  const progressPercent =
    input.status === 'completed'
      ? 100
      : totalActionableCount === 0
        ? 0
        : Math.round((signedCount / totalActionableCount) * 100);

  const nextPendingSigner = isActive
    ? (steps.find((step) => step.isCurrentTurn && step.stage === 'viewed') ??
        steps.find((step) => step.isCurrentTurn) ??
        steps.find((step) => step.stage === 'viewed' || step.stage === 'waiting') ??
        null)
    : null;
  const declinedSigner = steps.find((step) => step.stage === 'declined') ?? null;

  return {
    steps,
    ccCount,
    signedCount,
    viewedCount,
    waitingCount,
    declinedCount,
    totalActionableCount,
    progressPercent,
    nextPendingSigner,
    declinedSigner,
    deadline: computeSentDeadlineInfo({
      status: input.status,
      expiresAt: input.expiresAt,
      nowMs: input.nowMs,
    }),
  };
}

export function resolveSentPrimaryActions(input: {
  status: SignEnvelopeStatus;
  canWriteSign: boolean;
  canRemindViaZalo: boolean;
  canCopyZaloReminder: boolean;
  canCopyLink: boolean;
  canExtendExpiry: boolean;
  hasDownloadablePdf: boolean;
}): SignSentPrimaryActionFlags {
  const isActive = input.status === 'sent' || input.status === 'in_progress';
  const allowWrite = input.canWriteSign;

  return {
    showRemindZalo: allowWrite && isActive && (input.canRemindViaZalo || input.canCopyZaloReminder),
    showCopyLink: allowWrite && isActive && input.canCopyLink,
    showExtendExpiry: allowWrite && input.canExtendExpiry,
    showDownloadPdf: input.status !== 'draft' && input.hasDownloadablePdf,
    showDownloadDossier: input.status !== 'draft',
  };
}

export function buildSentVyNudge(input: {
  status: SignEnvelopeStatus;
  envelopeTitle: string;
  sourceKind?: string | null | undefined;
  summary: SignSentProgressSummary;
  canWriteSign: boolean;
  canExtendExpiry: boolean;
  locale: 'vi' | 'en';
}): SignSentVyNudge {
  const isConfidential = isConfidentialSignSourceKind(input.sourceKind ?? '');
  const title = input.envelopeTitle.trim();

  if (input.status === 'completed') {
    return {
      kind: 'completed_download',
      targetSignerName: null,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: null,
    };
  }
  if (input.status === 'declined') {
    return {
      kind: 'declined_review',
      targetSignerName: input.summary.declinedSigner?.name ?? null,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: null,
    };
  }
  if (input.status === 'expired') {
    return {
      kind: input.canWriteSign && input.canExtendExpiry ? 'expired_extend' : 'none',
      targetSignerName: null,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: null,
    };
  }
  if (input.status !== 'sent' && input.status !== 'in_progress') {
    return {
      kind: 'none',
      targetSignerName: null,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: null,
    };
  }

  if (isConfidential) {
    return {
      kind: 'confidential_guard',
      targetSignerName: input.summary.nextPendingSigner?.name ?? null,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: null,
    };
  }

  const next = input.summary.nextPendingSigner;
  const signerName = next?.name ?? null;
  const buildCopyText = (): string | null => {
    if (!input.canWriteSign || !signerName) return null;
    if (input.locale === 'en') {
      return `Hi ${signerName}, quick reminder to review and sign "${title}". Please let us know if you need any clarification.`;
    }
    return `Chào ${signerName}, nhờ anh/chị xem và hoàn tất ký tài liệu "${title}". Nếu cần trao đổi thêm anh/chị cứ nhắn lại nhé.`;
  };

  if (input.summary.deadline.kind === 'soon_hours' || input.summary.deadline.kind === 'soon_days') {
    return {
      kind: 'expiring_soon',
      targetSignerName: signerName,
      deadlineHoursOrDays: input.summary.deadline.value,
      deadlineUnit: input.summary.deadline.kind === 'soon_hours' ? 'hours' : 'days',
      copyText: buildCopyText(),
    };
  }

  if (next?.stage === 'viewed') {
    return {
      kind: 'remind_viewed',
      targetSignerName: signerName,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: buildCopyText(),
    };
  }

  if (next) {
    return {
      kind: 'remind_waiting',
      targetSignerName: signerName,
      deadlineHoursOrDays: 0,
      deadlineUnit: null,
      copyText: buildCopyText(),
    };
  }

  return {
    kind: 'none',
    targetSignerName: null,
    deadlineHoursOrDays: 0,
    deadlineUnit: null,
    copyText: null,
  };
}
