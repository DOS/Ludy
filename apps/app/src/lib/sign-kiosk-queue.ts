// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic state machine and Zalo summary helper for Counter Kiosk Sequential Multi-Contract Signing Queue (Slice 51, #8053).
// Zero React imports, zero LLM calls, and strict redaction for confidential hr_contract and meeting_minutes envelopes.
import { SIGN_ZALO_DRAFT_MAX, isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export const KIOSK_QUEUE_MAX_ITEMS = 10;

export interface KioskQueueEnvelopeInput {
  id: string;
  title: string;
  status: string;
  sourceKind: string;
}

export interface KioskQueueSignerCandidate {
  id: string;
  name: string;
  status: string;
  routingOrder: number;
  signerRole?: string | undefined;
  role?: string | undefined;
  roleLabel?: string | null | undefined;
}

export type KioskQueueStepStatus = 'pending' | 'signed' | 'skipped';

export interface KioskQueueStep {
  envelopeId: string;
  title: string;
  sourceKind: string;
  status: KioskQueueStepStatus;
  signedByName?: string | null | undefined;
  certificateCode?: string | null | undefined;
  verifyUrl?: string | null | undefined;
}

export interface KioskQueueState {
  steps: KioskQueueStep[];
  currentIndex: number;
  finished: boolean;
}

export interface KioskQueueSummary {
  total: number;
  signed: number;
  skipped: number;
  pending: number;
  completedAll: boolean;
}

export interface KioskQueueZaloSummaryResult {
  text: string;
  length: number;
  max: number;
  fits: boolean;
  redactedCount: number;
}

const ELIGIBLE_ENVELOPE_STATUSES = new Set(['sent', 'in_progress']);
const DUE_SIGNER_STATUSES = new Set(['pending', 'sent', 'viewed']);

export function filterKioskEligibleEnvelopes<T extends { id: string; status: string }>(
  items: readonly T[],
  maxItems: number = KIOSK_QUEUE_MAX_ITEMS,
): T[] {
  const limit = Math.max(0, Math.floor(maxItems));
  if (limit === 0) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    if (!ELIGIBLE_ENVELOPE_STATUSES.has(item.status)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function pickNextDueSigner<T extends KioskQueueSignerCandidate>(signers: readonly T[]): T | null {
  let best: T | null = null;
  let bestOrder = Number.POSITIVE_INFINITY;
  for (const signer of signers) {
    const role = signer.signerRole ?? signer.role ?? 'signer';
    if (role === 'cc') continue;
    if (!DUE_SIGNER_STATUSES.has(signer.status)) continue;
    const order = Number.isFinite(signer.routingOrder) ? signer.routingOrder : Number.MAX_SAFE_INTEGER;
    if (best === null || order < bestOrder) {
      best = signer;
      bestOrder = order;
    }
  }
  return best;
}

export function initQueue(
  envelopes: readonly KioskQueueEnvelopeInput[],
  maxItems: number = KIOSK_QUEUE_MAX_ITEMS,
): KioskQueueState {
  const eligible = filterKioskEligibleEnvelopes(envelopes, maxItems);
  const steps: KioskQueueStep[] = eligible.map((env) => ({
    envelopeId: env.id,
    title: env.title,
    sourceKind: env.sourceKind,
    status: 'pending',
    signedByName: null,
    certificateCode: null,
    verifyUrl: null,
  }));
  return {
    steps,
    currentIndex: steps.length > 0 ? 0 : -1,
    finished: steps.length === 0,
  };
}

export function advanceToNextPending(state: KioskQueueState, fromIndex?: number): KioskQueueState {
  const total = state.steps.length;
  if (total === 0) {
    return { ...state, currentIndex: -1, finished: true };
  }
  const start = fromIndex ?? state.currentIndex;
  for (let offset = 1; offset <= total; offset += 1) {
    const idx = (start + offset + total) % total;
    if (state.steps[idx]?.status === 'pending') {
      return {
        ...state,
        currentIndex: idx,
        finished: false,
      };
    }
  }
  return {
    ...state,
    finished: true,
  };
}

export function markStepSigned(
  state: KioskQueueState,
  envelopeId: string,
  meta?: {
    signedByName?: string | null | undefined;
    certificateCode?: string | null | undefined;
    verifyUrl?: string | null | undefined;
  },
): KioskQueueState {
  let changed = false;
  const nextSteps = state.steps.map((step) => {
    if (step.envelopeId !== envelopeId) return step;
    changed = true;
    const confidential = isConfidentialSignSourceKind(step.sourceKind);
    return {
      ...step,
      status: 'signed' as const,
      signedByName: meta?.signedByName ?? step.signedByName ?? null,
      certificateCode: confidential ? null : (meta?.certificateCode ?? step.certificateCode ?? null),
      verifyUrl: confidential ? null : (meta?.verifyUrl ?? step.verifyUrl ?? null),
    };
  });
  if (!changed) return state;
  return {
    ...state,
    steps: nextSteps,
  };
}

export function markStepSkipped(state: KioskQueueState, envelopeId: string): KioskQueueState {
  const skippedIdx = state.steps.findIndex((step) => step.envelopeId === envelopeId);
  if (skippedIdx === -1) return state;
  const nextSteps = state.steps.map((step, idx) =>
    idx === skippedIdx ? { ...step, status: 'skipped' as const } : step,
  );
  return advanceToNextPending(
    {
      ...state,
      steps: nextSteps,
    },
    skippedIdx,
  );
}

export function summarizeKioskQueue(state: KioskQueueState): KioskQueueSummary {
  let signed = 0;
  let skipped = 0;
  let pending = 0;
  for (const step of state.steps) {
    if (step.status === 'signed') signed += 1;
    else if (step.status === 'skipped') skipped += 1;
    else pending += 1;
  }
  const total = state.steps.length;
  return {
    total,
    signed,
    skipped,
    pending,
    completedAll: total > 0 && signed === total,
  };
}

function sanitizeLine(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function buildKioskQueueZaloSummary(input: {
  steps: readonly KioskQueueStep[];
  locale?: 'vi' | 'en' | undefined;
  max?: number | undefined;
}): KioskQueueZaloSummaryResult {
  const locale = input.locale === 'en' ? 'en' : 'vi';
  const max = input.max ?? SIGN_ZALO_DRAFT_MAX;
  const summary = summarizeKioskQueue({
    steps: [...input.steps],
    currentIndex: 0,
    finished: true,
  });

  const header =
    locale === 'en'
      ? `Counter signing session summary (${summary.signed}/${summary.total} signed):`
      : `Tóm tắt phiên ký tại quầy (${summary.signed}/${summary.total} đã ký):`;

  let redactedCount = 0;
  const lines: string[] = [header];

  input.steps.forEach((step, idx) => {
    const num = idx + 1;
    const statusLabel =
      locale === 'en'
        ? step.status === 'signed'
          ? 'Signed'
          : step.status === 'skipped'
            ? 'Skipped'
            : 'Pending'
        : step.status === 'signed'
          ? 'Đã ký'
          : step.status === 'skipped'
            ? 'Đã bỏ qua'
            : 'Chờ ký';

    if (isConfidentialSignSourceKind(step.sourceKind)) {
      redactedCount += 1;
      const redactedLabel =
        locale === 'en' ? `Confidential document #${num}` : `Tài liệu bảo mật #${num}`;
      lines.push(`${num}. ${redactedLabel}: ${statusLabel}`);
      return;
    }

    const cleanTitle = sanitizeLine(step.title) || (locale === 'en' ? `Document #${num}` : `Tài liệu #${num}`);
    let line = `${num}. ${cleanTitle}: ${statusLabel}`;
    if (step.status === 'signed') {
      const cleanCode = step.certificateCode ? sanitizeLine(step.certificateCode).toUpperCase() : '';
      const cleanUrl = step.verifyUrl ? sanitizeLine(step.verifyUrl) : '';
      if (cleanCode && cleanUrl) {
        line +=
          locale === 'en'
            ? ` (Cert ${cleanCode}: ${cleanUrl})`
            : ` (Mã ${cleanCode}: ${cleanUrl})`;
      } else if (cleanUrl) {
        line += ` (${cleanUrl})`;
      }
    }
    lines.push(line);
  });

  if (summary.skipped > 0 || summary.pending > 0) {
    lines.push(
      locale === 'en'
        ? `Summary: ${summary.signed} signed, ${summary.skipped} skipped, ${summary.pending} pending.`
        : `Tổng kết: ${summary.signed} đã ký, ${summary.skipped} bỏ qua, ${summary.pending} chưa ký.`,
    );
  }

  const text = lines.join('\n').trim();
  return {
    text,
    length: text.length,
    max,
    fits: text.length <= max,
    redactedCount,
  };
}
