// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 51B Slice 175 (#12915):
// External Signer Ceremony Session-Safe Field Autosave & Resume Banner.
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CeremonyDraftResumeBanner } from '../src/components/sign/ceremony-draft-resume-banner.tsx';
import {
  CEREMONY_SESSION_DRAFT_MAX_BYTES,
  CEREMONY_SESSION_DRAFT_MAX_TEXT_LENGTH,
  CEREMONY_SESSION_DRAFT_SCHEMA_VERSION,
  CEREMONY_SESSION_DRAFT_STORAGE_PREFIX,
  CEREMONY_SESSION_DRAFT_TTL_MS,
  applyCeremonySessionDraft,
  clearCeremonySessionDraft,
  deriveCeremonySessionDraftKey,
  isCeremonyFieldAutosavable,
  isCeremonySessionDraftAllowed,
  loadCeremonySessionDraft,
  resolveCeremonyDraftResumePlan,
  sanitizeCeremonySessionDraftAnswers,
  saveCeremonySessionDraft,
  type CeremonySessionDraftStorage,
} from '../src/features/sign/ceremony-draft-autosave.ts';
import { SIGN_CEREMONY_DRAFT_SCHEMA_VERSION, type CeremonyDraftRecord } from '../src/lib/sign-ceremony-draft.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField } from '../src/lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

function createMemorySessionStorage(
  initial: Record<string, string> = {},
): CeremonySessionDraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

function makeField(
  overrides: Partial<PublicSignField> & { id: string; fieldType: PublicSignField['fieldType'] },
): PublicSignField {
  return {
    documentId: null,
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.25,
    hNorm: 0.06,
    label: overrides.id,
    required: true,
    ...overrides,
  };
}

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

const TOKEN_A = 'tok_live_external_signer_alpha_991122334455';
const TOKEN_B = 'tok_live_external_signer_beta_667788990011';
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${'A'.repeat(128)}`;

const CEREMONY_FIELDS: PublicSignField[] = [
  makeField({ id: 'f-text', fieldType: 'text', label: 'Họ và tên' }),
  makeField({ id: 'f-date', fieldType: 'date', label: 'Ngày ký' }),
  makeField({ id: 'f-check', fieldType: 'checkbox', label: 'Xác nhận điều khoản' }),
  makeField({ id: 'f-drop', fieldType: 'dropdown', label: 'Kỳ hạn', options: ['12 tháng', '24 tháng'] }),
  makeField({ id: 'f-radio', fieldType: 'radio', label: 'Thanh toán', options: ['Chuyển khoản', 'Tiền mặt'] }),
  makeField({ id: 'f-num', fieldType: 'number', label: 'Số lượng' }),
  makeField({ id: 'f-sig', fieldType: 'signature', label: 'Chữ ký' }),
  makeField({ id: 'f-init', fieldType: 'initials', label: 'Ký nháy' }),
  makeField({ id: 'f-stamp', fieldType: 'stamp', label: 'Con dấu' }),
  makeField({ id: 'f-attach', fieldType: 'attachment', label: 'Giấy phép ĐKKD' }),
  makeField({ id: 'f-image', fieldType: 'image', label: 'Ảnh CCCD mặt trước' }),
  makeField({ id: 'f-kyc-key', fieldType: 'text', fieldKey: 'kyc_selfie', label: 'Ảnh chân dung KYC' }),
  makeField({ id: 'f-formula', fieldType: 'formula', label: 'Tổng cộng' }),
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('eSign Wave 51B Slice 175: session-safe draft autosave helper (#12915)', () => {
  it('derives a deterministic non-raw token fingerprint key that never leaks raw token text', () => {
    const keyA1 = deriveCeremonySessionDraftKey(TOKEN_A);
    const keyA2 = deriveCeremonySessionDraftKey(`  ${TOKEN_A}  `);
    const keyB = deriveCeremonySessionDraftKey(TOKEN_B);

    expect(keyA1).not.toBeNull();
    expect(keyA1).toBe(keyA2);
    expect(keyB).not.toBeNull();
    expect(keyA1).not.toBe(keyB);
    expect(keyA1!.startsWith(CEREMONY_SESSION_DRAFT_STORAGE_PREFIX)).toBe(true);
    expect(keyA1!.slice(CEREMONY_SESSION_DRAFT_STORAGE_PREFIX.length)).toMatch(/^[0-9a-f]{32}$/);
    expect(keyA1!).not.toContain(TOKEN_A);
    expect(keyA1!).not.toContain('external_signer');
    expect(deriveCeremonySessionDraftKey('   ')).toBeNull();
  });

  it('strictly persists non-sensitive fields and excludes signatures, initials, stamps, attachments, and KYC images', () => {
    const storage = createMemorySessionStorage();
    const now = 1_760_000_000_000;
    const answers: Record<string, CeremonyFieldAnswer> = {
      'f-text': { valueText: 'Nguyễn Minh Quân' },
      'f-date': { valueText: '2026-12-25' },
      'f-check': { valueChecked: true },
      'f-drop': { valueText: '12 tháng' },
      'f-radio': { valueText: 'Chuyển khoản' },
      'f-num': { valueText: '5' },
      'f-sig': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL, signatureKind: 'drawn', valueText: 'should-ignore' },
      'f-init': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL, signatureKind: 'typed', signatureTypedText: 'MQ' },
      'f-stamp': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL },
      'f-attach': {
        attachment: {
          fileId: 'file-1',
          filename: 'cccd.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          sha256: '0'.repeat(64),
          uploadedAt: '2026-12-25T00:00:00.000Z',
        },
        valueText: 'cccd.pdf',
      },
      'f-image': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL, valueText: SAMPLE_PNG_DATA_URL },
      'f-kyc-key': { valueText: 'sensitive-kyc-ref' },
      'f-formula': { valueText: '999999' },
    };

    const saved = saveCeremonySessionDraft(TOKEN_A, answers, {
      fields: CEREMONY_FIELDS,
      storage,
      now,
      inPersonIsolated: false,
    });
    expect(saved).toBe(true);
    expect(storage.data.size).toBe(1);

    const [storedKey, rawPayload] = Array.from(storage.data.entries())[0]!;
    expect(storedKey).not.toContain(TOKEN_A);
    expect(rawPayload).not.toContain('data:image/png');
    expect(rawPayload).not.toContain('signaturePngDataUrl');
    expect(rawPayload).not.toContain('cccd.pdf');
    expect(rawPayload).not.toContain('sensitive-kyc-ref');

    const loaded = loadCeremonySessionDraft(TOKEN_A, { storage, now: now + 5_000, inPersonIsolated: false });
    expect(loaded).not.toBeNull();
    expect(loaded!.version).toBe(CEREMONY_SESSION_DRAFT_SCHEMA_VERSION);
    expect(Object.keys(loaded!.answers).sort()).toEqual([
      'f-check',
      'f-date',
      'f-drop',
      'f-num',
      'f-radio',
      'f-text',
    ]);
    expect(loaded!.answers['f-text']?.valueText).toBe('Nguyễn Minh Quân');
    expect(loaded!.answers['f-check']?.valueChecked).toBe(true);
  });

  it('rejects data-URI payloads even when field metadata is omitted', () => {
    const cleaned = sanitizeCeremonySessionDraftAnswers({
      'f-a': { valueText: SAMPLE_PNG_DATA_URL },
      'f-b': { valueText: '  data:image/jpeg;base64,/9j/4AAQ  ' },
      'f-c': { valueText: 'Công ty TNHH Hòa Phát' },
    });
    expect(cleaned).toEqual({
      'f-c': { valueText: 'Công ty TNHH Hòa Phát' },
    });
  });

  it('enforces the 2-hour TTL and purges expired or corrupt entries on load', () => {
    const storage = createMemorySessionStorage();
    const baseNow = 1_760_000_000_000;

    saveCeremonySessionDraft(
      TOKEN_A,
      { 'f-text': { valueText: 'Trần Thu Hà' } },
      { fields: CEREMONY_FIELDS, storage, now: baseNow, inPersonIsolated: false },
    );

    // Still valid just before 2 hours.
    const valid = loadCeremonySessionDraft(TOKEN_A, {
      storage,
      now: baseNow + CEREMONY_SESSION_DRAFT_TTL_MS - 1_000,
      inPersonIsolated: false,
    });
    expect(valid?.answers['f-text']?.valueText).toBe('Trần Thu Hà');

    // Expired after 2 hours -> returns null and deletes key.
    const expired = loadCeremonySessionDraft(TOKEN_A, {
      storage,
      now: baseNow + CEREMONY_SESSION_DRAFT_TTL_MS + 1,
      inPersonIsolated: false,
    });
    expect(expired).toBeNull();
    expect(storage.data.size).toBe(0);

    // Corrupt JSON -> returns null and deletes key.
    const key = deriveCeremonySessionDraftKey(TOKEN_A)!;
    storage.setItem(key, '{bad-json');
    expect(loadCeremonySessionDraft(TOKEN_A, { storage, now: baseNow, inPersonIsolated: false })).toBeNull();
    expect(storage.data.has(key)).toBe(false);
  });

  it('clears the stored session draft immediately via clearCeremonySessionDraft', () => {
    const storage = createMemorySessionStorage();
    const now = 1_760_000_000_000;

    saveCeremonySessionDraft(
      TOKEN_A,
      { 'f-text': { valueText: 'Lê Hoàng Nam' } },
      { fields: CEREMONY_FIELDS, storage, now, inPersonIsolated: false },
    );
    expect(storage.data.size).toBe(1);

    clearCeremonySessionDraft(TOKEN_A, { storage });
    expect(storage.data.size).toBe(0);
    expect(loadCeremonySessionDraft(TOKEN_A, { storage, now, inPersonIsolated: false })).toBeNull();
  });

  it('gracefully handles private-browsing SecurityError and QuotaExceededError without throwing', () => {
    const throwingStorage: CeremonySessionDraftStorage = {
      getItem() {
        throw new Error('SecurityError: sessionStorage blocked');
      },
      setItem() {
        throw new Error('QuotaExceededError: storage full');
      },
      removeItem() {
        throw new Error('SecurityError: removeItem blocked');
      },
    };

    expect(() =>
      saveCeremonySessionDraft(
        TOKEN_A,
        { 'f-text': { valueText: 'Phạm Gia Bảo' } },
        { fields: CEREMONY_FIELDS, storage: throwingStorage, inPersonIsolated: false },
      ),
    ).not.toThrow();
    expect(
      saveCeremonySessionDraft(
        TOKEN_A,
        { 'f-text': { valueText: 'Phạm Gia Bảo' } },
        { fields: CEREMONY_FIELDS, storage: throwingStorage, inPersonIsolated: false },
      ),
    ).toBe(false);
    expect(loadCeremonySessionDraft(TOKEN_A, { storage: throwingStorage, inPersonIsolated: false })).toBeNull();
    expect(() => clearCeremonySessionDraft(TOKEN_A, { storage: throwingStorage })).not.toThrow();
  });

  it('skips oversized payloads beyond the 64 KiB cap (clearing stale entries), skips >4000-char text, preserves unchecked checkboxes, and disables in-person / approver modes', () => {
    const storage = createMemorySessionStorage();
    const now = 1_760_000_000_000;

    // Seed an earlier valid draft, then exceed 64 KiB -> stale entry must be purged rather than left behind.
    expect(
      saveCeremonySessionDraft(
        TOKEN_A,
        { 'f-text': { valueText: 'Initial value' } },
        { fields: CEREMONY_FIELDS, storage, now, inPersonIsolated: false },
      ),
    ).toBe(true);
    expect(storage.data.size).toBe(1);

    const hugeAnswers: Record<string, CeremonyFieldAnswer> = {};
    const hugeFields: PublicSignField[] = [];
    for (let i = 0; i < 25; i += 1) {
      const id = `f-big-${i}`;
      hugeFields.push(makeField({ id, fieldType: 'text' }));
      hugeAnswers[id] = { valueText: 'X'.repeat(3_500) };
    }
    expect(CEREMONY_SESSION_DRAFT_MAX_BYTES).toBe(64 * 1024);
    expect(
      saveCeremonySessionDraft(TOKEN_A, hugeAnswers, {
        fields: hugeFields,
        storage,
        now,
        inPersonIsolated: false,
      }),
    ).toBe(false);
    expect(storage.data.size).toBe(0);

    // Over-limit text (> 4,000 chars) is skipped rather than silently truncated; explicit false checkbox is preserved.
    const sanitized = sanitizeCeremonySessionDraftAnswers(
      {
        'f-text': { valueText: 'A'.repeat(CEREMONY_SESSION_DRAFT_MAX_TEXT_LENGTH + 1) },
        'f-check': { valueChecked: false },
      },
      CEREMONY_FIELDS,
    );
    expect(sanitized['f-text']).toBeUndefined();
    expect(sanitized['f-check']).toEqual({ valueChecked: false });

    expect(isCeremonySessionDraftAllowed({ isInPerson: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonMode: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ isApproverCeremony: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonIsolated: true })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonIsolated: false })).toBe(true);
    expect(isCeremonyFieldAutosavable(makeField({ id: 'x', fieldType: 'signature' }))).toBe(false);
    expect(isCeremonyFieldAutosavable(makeField({ id: 'y', fieldType: 'text' }))).toBe(true);
  });

  it('preserves device-draft signatures and pricing tables when both device and session drafts exist, while layering newer session text entries', () => {
    const pricingField = makeField({ id: 'f-pricing', fieldType: 'pricing_table', label: 'Bảng giá' });
    const fieldsWithPricing = [...CEREMONY_FIELDS, pricingField];

    const deviceDraft: CeremonyDraftRecord = {
      version: SIGN_CEREMONY_DRAFT_SCHEMA_VERSION,
      savedAt: 1_760_000_000_000,
      answers: {
        'f-text': { valueText: 'Older Name' },
        'f-sig': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL, signatureKind: 'drawn' },
        'f-pricing': { valueText: '{"rows":[{"qty":2}]}' },
      },
    };
    const newerSessionDraft = {
      version: CEREMONY_SESSION_DRAFT_SCHEMA_VERSION,
      savedAt: 1_760_000_010_000,
      answers: {
        'f-text': { valueText: 'Updated Name' },
        'f-check': { valueChecked: true },
      },
    };

    const planBoth = resolveCeremonyDraftResumePlan({
      sessionDraft: newerSessionDraft,
      deviceDraft,
      viewFields: fieldsWithPricing,
    });
    expect(planBoth).not.toBeNull();
    expect(planBoth!.source).toBe('device');
    expect(planBoth!.savedAt).toBe(newerSessionDraft.savedAt);
    expect(planBoth!.restorableCount).toBe(4);

    const restored = planBoth!.apply();
    expect(restored.answers['f-sig']?.signaturePngDataUrl).toBe(SAMPLE_PNG_DATA_URL);
    expect(restored.answers['f-pricing']?.valueText).toBe('{"rows":[{"qty":2}]}');
    expect(restored.answers['f-text']?.valueText).toBe('Updated Name');
    expect(restored.answers['f-check']?.valueChecked).toBe(true);

    // When no device draft exists, the session draft drives CeremonyDraftResumeBanner directly.
    const planSessionOnly = resolveCeremonyDraftResumePlan({
      sessionDraft: newerSessionDraft,
      deviceDraft: null,
      viewFields: fieldsWithPricing,
    });
    expect(planSessionOnly).not.toBeNull();
    expect(planSessionOnly!.source).toBe('session');
    expect(planSessionOnly!.restorableCount).toBe(2);
    expect(planSessionOnly!.apply().answers['f-text']?.valueText).toBe('Updated Name');
  });

  it('applies restorable session draft answers while validating choice options and preserving existing signatures/attachments', () => {
    const draft = {
      version: CEREMONY_SESSION_DRAFT_SCHEMA_VERSION,
      savedAt: 1_760_000_000_000,
      answers: {
        'f-text': { valueText: 'Võ Thành Đạt' },
        'f-check': { valueChecked: true },
        'f-drop': { valueText: '24 tháng' },
        'f-radio': { valueText: 'Invalid Option' },
        'f-sig': { valueText: 'sneaky' },
      },
    };
    const existing: Record<string, CeremonyFieldAnswer> = {
      'f-sig': { signaturePngDataUrl: SAMPLE_PNG_DATA_URL, signatureKind: 'drawn' },
      'f-attach': {
        attachment: {
          fileId: 'file-9',
          filename: 'hop-dong.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          sha256: '1'.repeat(64),
          uploadedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    };

    const result = applyCeremonySessionDraft(draft, CEREMONY_FIELDS, existing);
    expect(result.restoredFieldCount).toBe(3);
    expect(result.answers['f-text']?.valueText).toBe('Võ Thành Đạt');
    expect(result.answers['f-check']?.valueChecked).toBe(true);
    expect(result.answers['f-drop']?.valueText).toBe('24 tháng');
    expect(result.answers['f-radio']).toBeUndefined();
    expect(result.answers['f-sig']?.signaturePngDataUrl).toBe(SAMPLE_PNG_DATA_URL);
    expect(result.answers['f-attach']?.attachment?.fileId).toBe('file-9');
  });
});

describe('eSign Wave 51B Slice 175: CeremonyDraftResumeBanner SSR, DOM & i18n (#12915)', () => {
  it('renders accessible VI and EN banners with min-h-11 buttons and [overflow-wrap:anywhere]', () => {
    const savedAt = Date.UTC(2026, 11, 25, 3, 15, 0);
    const viHtml = renderLocale(
      <CeremonyDraftResumeBanner fieldCount={4} savedAt={savedAt} onRestore={() => {}} onDiscard={() => {}} />,
      'vi',
    );
    expect(viHtml).toContain('data-testid="ceremony-draft-resume-banner"');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).toContain(viCatalog.sign.ceremony.draftResume.title);
    expect(viHtml).toContain(viCatalog.sign.ceremony.draftResume.restoreButton);
    expect(viHtml).toContain(viCatalog.sign.ceremony.draftResume.discardButton);

    const enHtml = renderLocale(
      <CeremonyDraftResumeBanner fieldCount={4} savedAt={savedAt} onRestore={() => {}} onDiscard={() => {}} />,
      'en',
    );
    expect(enHtml).toContain(en.sign.ceremony.draftResume.title);
    expect(enHtml).toContain(en.sign.ceremony.draftResume.restoreButton);
    expect(enHtml).toContain(en.sign.ceremony.draftResume.discardButton);

    const emptyHtml = renderLocale(
      <CeremonyDraftResumeBanner fieldCount={0} savedAt={savedAt} onRestore={() => {}} onDiscard={() => {}} />,
      'vi',
    );
    expect(emptyHtml).toBe('');
  });

  it('invokes onRestore and onDiscard callbacks cleanly when clicked in a mounted DOM', async () => {
    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onRestore = vi.fn();
    const onDiscard = vi.fn();

    try {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CeremonyDraftResumeBanner
              fieldCount={3}
              savedAt={Date.UTC(2026, 11, 25, 4, 0, 0)}
              onRestore={onRestore}
              onDiscard={onDiscard}
            />
          </IntlProvider>,
        );
      });

      const restoreBtn = byTestId(container, 'ceremony-draft-resume-restore-btn');
      const discardBtn = byTestId(container, 'ceremony-draft-resume-discard-btn');
      expect(restoreBtn).not.toBeNull();
      expect(discardBtn).not.toBeNull();
      expect(restoreBtn?.getAttribute('class') ?? '').toContain('min-h-11');
      expect(discardBtn?.getAttribute('class') ?? '').toContain('min-h-11');

      await act(async () => {
        restoreBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(onRestore).toHaveBeenCalledTimes(1);

      await act(async () => {
        discardBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(onDiscard).toHaveBeenCalledTimes(1);
    } finally {
      await harness.teardownScopedDom();
    }
  });

  it('maintains exact VI/EN key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.ceremony.draftResume).sort();
    const enKeys = Object.keys(en.sign.ceremony.draftResume).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(0);

    for (const key of viKeys) {
      const viVal = viCatalog.sign.ceremony.draftResume[key as keyof typeof viCatalog.sign.ceremony.draftResume];
      const enVal = en.sign.ceremony.draftResume[key as keyof typeof en.sign.ceremony.draftResume];
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
