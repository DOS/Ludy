// SPDX-License-Identifier: AGPL-3.0-only
// One-shot sessionStorage handoff for Ly Draft Action Card prefill (Wave 68a, #8065).
// Keeps URLs clean and preserves TanStack Router FullSearchSchema while pre-filling
// human-reviewed forms (never submits or executes any write automatically).
import { defaultCounterAccount, type LyActionDraftContract, type VoucherType } from '@ludy/kernel-contract';
import type { VoucherCopyStart } from './vouchers.ts';

const STORAGE_PREFIX = 'ludy-ly-action-prefill:';
const PREFILL_TTL_MS = 2 * 60 * 1000;
export const LY_VOUCHER_PREFILL_EVENT = 'ludy:ly-voucher-prefill';

interface StoredVoucherPrefill {
  readonly savedAt: number;
  readonly copy: VoucherCopyStart;
}

export function buildVoucherPrefillFromLyDraft(
  draft: LyActionDraftContract,
  note?: string,
): VoucherCopyStart | null {
  if (draft.intent !== 'prefill_cash_voucher') return null;
  const type: VoucherType = draft.prefill.voucherType ?? 'cash_payment';
  const amount = draft.prefill.amount ?? '';
  return {
    type,
    cashAccount: '',
    partyId: draft.prefill.partyId ?? '',
    personName: !draft.prefill.partyId ? (draft.prefill.partyName ?? draft.prefill.partyQuery ?? '') : '',
    description: draft.prefill.memo ?? '',
    lines: [{ account: defaultCounterAccount(type), amount }],
    ...(note ? { note } : {}),
  };
}

export function saveLyVoucherPrefill(slug: string, draft: LyActionDraftContract, note?: string): void {
  const copy = buildVoucherPrefillFromLyDraft(draft, note);
  if (!copy) return;
  try {
    const payload: StoredVoucherPrefill = { savedAt: Date.now(), copy };
    globalThis.sessionStorage?.setItem(`${STORAGE_PREFIX}${slug}`, JSON.stringify(payload));
    globalThis.window?.dispatchEvent(new Event(LY_VOUCHER_PREFILL_EVENT));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function consumeLyVoucherPrefill(slug: string): VoucherCopyStart | null {
  try {
    const key = `${STORAGE_PREFIX}${slug}`;
    const raw = globalThis.sessionStorage?.getItem(key);
    if (!raw) return null;
    globalThis.sessionStorage?.removeItem(key);
    const parsed = JSON.parse(raw) as Partial<StoredVoucherPrefill> | null;
    if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.copy) return null;
    if (Date.now() - parsed.savedAt > PREFILL_TTL_MS) return null;
    return parsed.copy;
  } catch {
    return null;
  }
}
