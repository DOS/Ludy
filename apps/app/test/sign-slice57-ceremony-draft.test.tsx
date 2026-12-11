// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 57 (#8118):
// - SHA-256 key derivation (never stores raw token, fails closed without crypto.subtle)
// - Hard disable in inPerson / approver / isolated ceremony modes + mid-load purge
// - 24-hour TTL expiry and pruning of expired keys on write
// - Max 10 stored drafts LRU eviction
// - 128 KiB per-signature skip and 256 KiB total JSON cap while keeping text/choice/pricing answers
// - Never persists token, otpCode, passcodeInput, consentChecked, or attachment metadata/URLs
// - Safe restore merge preserving server-uploaded attachments and ignoring corrupt JSON
// - CeremonyDraftRestoreBanner accessible SSR rendering (VI/EN) and i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField } from '../src/lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import {
  SIGN_CEREMONY_DRAFT_MAX_BYTES,
  SIGN_CEREMONY_DRAFT_MAX_ENTRIES,
  SIGN_CEREMONY_DRAFT_MAX_SIGNATURE_BYTES,
  SIGN_CEREMONY_DRAFT_STORAGE_PREFIX,
  SIGN_CEREMONY_DRAFT_TTL_MS,
  clearCeremonyDraft,
  deriveCeremonyDraftKey,
  filterRestorableDraftAnswers,
  isCeremonyDraftAllowed,
  loadCeremonyDraft,
  saveCeremonyDraft,
  type CeremonyDraftStorage,
} from '../src/lib/sign-ceremony-draft.ts';
import { CeremonyDraftRestoreBanner } from '../src/components/sign/ceremony-draft-restore-banner.tsx';

function createMemoryStorage(initial: Record<string, string> = {}): CeremonyDraftStorage & { data: Map<string, string> } {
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

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_TOKEN_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const SAMPLE_TOKEN_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const SMALL_PNG = `data:image/png;base64,${'A'.repeat(256)}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('eSign Slice 57: ceremony draft key derivation & fail-closed guards (#8118)', () => {
  it('derives a SHA-256 prefixed key that never contains the raw token', async () => {
    const keyA = await deriveCeremonyDraftKey(SAMPLE_TOKEN_A);
    const keyB = await deriveCeremonyDraftKey(SAMPLE_TOKEN_B);

    expect(keyA).not.toBeNull();
    expect(keyB).not.toBeNull();
    expect(keyA).not.toBe(keyB);
    expect(keyA!.startsWith(SIGN_CEREMONY_DRAFT_STORAGE_PREFIX)).toBe(true);
    expect(keyA!.slice(SIGN_CEREMONY_DRAFT_STORAGE_PREFIX.length)).toMatch(/^[0-9a-f]{32}$/);
    expect(keyA!).not.toContain(SAMPLE_TOKEN_A);
    expect(keyA!).not.toContain(SAMPLE_TOKEN_A.slice(0, 12));
  });

  it('fails closed and returns null when crypto.subtle is unavailable', async () => {
    vi.stubGlobal('crypto', {});
    const storage = createMemoryStorage();

    expect(await deriveCeremonyDraftKey(SAMPLE_TOKEN_A)).toBeNull();
    expect(
      await saveCeremonyDraft(
        SAMPLE_TOKEN_A,
        { f1: { valueText: '0900000001' } },
        { storage, inPersonIsolated: false },
      ),
    ).toBe(false);
    expect(storage.data.size).toBe(0);
    expect(await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, inPersonIsolated: false })).toBeNull();
  });

  it('hard-disables reads and writes in inPerson, approver, and isolated ceremony modes and purges on clear', async () => {
    const storage = createMemoryStorage();
    const now = 1_770_000_000_000;

    expect(isCeremonyDraftAllowed({ isInPerson: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonyDraftAllowed({ inPersonMode: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonyDraftAllowed({ isApproverCeremony: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonyDraftAllowed({ inPersonIsolated: true })).toBe(false);
    expect(isCeremonyDraftAllowed({ inPersonIsolated: false })).toBe(true);

    // Save normally first, then verify disabled modes refuse reads/writes.
    expect(
      await saveCeremonyDraft(
        SAMPLE_TOKEN_A,
        { f1: { valueText: 'signer@example.com' } },
        { storage, now, inPersonIsolated: false },
      ),
    ).toBe(true);

    expect(await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, now, isInPerson: true, inPersonIsolated: false })).toBeNull();
    expect(await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, now, inPersonMode: true, inPersonIsolated: false })).toBeNull();
    expect(
      await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, now, isApproverCeremony: true, inPersonIsolated: false }),
    ).toBeNull();
    expect(await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, now, inPersonIsolated: true })).toBeNull();

    expect(
      await saveCeremonyDraft(
        SAMPLE_TOKEN_B,
        { f1: { valueText: '0900000004' } },
        { storage, now, isInPerson: true, inPersonIsolated: false },
      ),
    ).toBe(false);
    expect(storage.data.size).toBe(1);

    // Mid-load inPerson=true transition purges any existing draft for that token.
    await clearCeremonyDraft(SAMPLE_TOKEN_A, { storage });
    expect(storage.data.size).toBe(0);
  });
});

describe('eSign Slice 57: TTL expiry, LRU eviction, byte caps & sanitization (#8118)', () => {
  it('expires drafts after 24 hours and prunes expired entries on subsequent writes', async () => {
    const storage = createMemoryStorage();
    const t0 = 1_770_000_000_000;

    await saveCeremonyDraft(
      SAMPLE_TOKEN_A,
      { f1: { valueText: '0900000001' } },
      { storage, now: t0, inPersonIsolated: false },
    );

    // Still valid just before 24h.
    const almostExpired = await loadCeremonyDraft(SAMPLE_TOKEN_A, {
      storage,
      now: t0 + SIGN_CEREMONY_DRAFT_TTL_MS - 1_000,
      inPersonIsolated: false,
    });
    expect(almostExpired?.answers.f1?.valueText).toBe('0900000001');

    // Writing another token after 24h prunes the expired entry for token A.
    await saveCeremonyDraft(
      SAMPLE_TOKEN_B,
      { f1: { valueText: '0900000004' } },
      { storage, now: t0 + SIGN_CEREMONY_DRAFT_TTL_MS + 1_000, inPersonIsolated: false },
    );
    expect(storage.data.size).toBe(1);
    const keyA = await deriveCeremonyDraftKey(SAMPLE_TOKEN_A);
    expect(storage.getItem(keyA!)).toBeNull();
  });

  it('enforces max 10 stored drafts with LRU eviction by savedAt', async () => {
    const storage = createMemoryStorage();
    const baseTime = 1_770_000_000_000;
    const keys: string[] = [];

    for (let i = 0; i < SIGN_CEREMONY_DRAFT_MAX_ENTRIES + 2; i += 1) {
      const token = `${String(i).padStart(2, '0')}${'C'.repeat(41)}`;
      const saved = await saveCeremonyDraft(
        token,
        { f1: { valueText: `draft-${i}` } },
        { storage, now: baseTime + i * 1_000, inPersonIsolated: false },
      );
      expect(saved).toBe(true);
      keys.push((await deriveCeremonyDraftKey(token))!);
    }

    expect(storage.data.size).toBe(SIGN_CEREMONY_DRAFT_MAX_ENTRIES);
    // Two oldest drafts (index 0 and 1) must be evicted.
    expect(storage.getItem(keys[0]!)).toBeNull();
    expect(storage.getItem(keys[1]!)).toBeNull();
    // Newest 10 drafts remain.
    for (let i = 2; i < keys.length; i += 1) {
      expect(storage.getItem(keys[i]!)).not.toBeNull();
    }
  });

  it('skips signatures over 128 KiB and caps total JSON at 256 KiB while preserving non-signature answers', async () => {
    const storage = createMemoryStorage();
    const now = 1_770_000_000_000;
    const oversizedSig = `data:image/png;base64,${'A'.repeat(SIGN_CEREMONY_DRAFT_MAX_SIGNATURE_BYTES + 1024)}`;

    const saved = await saveCeremonyDraft(
      SAMPLE_TOKEN_A,
      {
        sig_huge: { signaturePngDataUrl: oversizedSig, signatureKind: 'drawn' },
        text_name: { valueText: 'Company Alpha' },
        check_agree: { valueChecked: true },
        pricing_1: { valueText: '{"packageId":"pkg-1","qty":2}' },
      },
      { storage, now, inPersonIsolated: false },
    );
    expect(saved).toBe(true);

    const loaded = await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, now, inPersonIsolated: false });
    expect(loaded?.answers.sig_huge).toBeUndefined();
    expect(loaded?.answers.text_name?.valueText).toBe('Company Alpha');
    expect(loaded?.answers.check_agree?.valueChecked).toBe(true);
    expect(loaded?.answers.pricing_1?.valueText).toBe('{"packageId":"pkg-1","qty":2}');

    // Multiple valid ~100 KiB signatures that together exceed 256 KiB drop largest signatures to fit under 256 KiB.
    const sig100k = `data:image/png;base64,${'B'.repeat(100 * 1024)}`;
    const savedCapped = await saveCeremonyDraft(
      SAMPLE_TOKEN_B,
      {
        sig_1: { signaturePngDataUrl: sig100k, signatureKind: 'drawn' },
        sig_2: { signaturePngDataUrl: sig100k, signatureKind: 'drawn' },
        sig_3: { signaturePngDataUrl: sig100k, signatureKind: 'drawn' },
        text_keep: { valueText: '0900000001' },
      },
      { storage, now, inPersonIsolated: false },
    );
    expect(savedCapped).toBe(true);

    const keyB = (await deriveCeremonyDraftKey(SAMPLE_TOKEN_B))!;
    const rawJson = storage.getItem(keyB)!;
    expect(new TextEncoder().encode(rawJson).byteLength).toBeLessThanOrEqual(SIGN_CEREMONY_DRAFT_MAX_BYTES);
    const loadedB = await loadCeremonyDraft(SAMPLE_TOKEN_B, { storage, now, inPersonIsolated: false });
    expect(loadedB?.answers.text_keep?.valueText).toBe('0900000001');
  });

  it('never persists raw tokens, secrets, consent, or attachment metadata', async () => {
    const storage = createMemoryStorage();
    const now = 1_770_000_000_000;
    const answersWithExtra = {
      f_text: {
        valueText: 'contact@example.com',
        token: SAMPLE_TOKEN_A,
        otpCode: '123456',
        passcodeInput: 'secret-pass',
        consentChecked: true,
        attachment: {
          fileId: '01900000-0000-7000-8000-000000000001',
          filename: 'id-card.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          sha256: 'a'.repeat(64),
          uploadedAt: '2026-12-11T00:00:00Z',
        },
      } as unknown as CeremonyFieldAnswer,
      f_attach: {
        attachment: {
          fileId: '01900000-0000-7000-8000-000000000002',
          filename: 'license.png',
          contentType: 'image/png',
          sizeBytes: 4096,
          sha256: 'b'.repeat(64),
          uploadedAt: '2026-12-11T00:00:00Z',
        },
      },
    };

    await saveCeremonyDraft(SAMPLE_TOKEN_A, answersWithExtra, { storage, now, inPersonIsolated: false });
    const key = (await deriveCeremonyDraftKey(SAMPLE_TOKEN_A))!;
    const raw = storage.getItem(key)!;

    expect(raw).not.toContain(SAMPLE_TOKEN_A);
    expect(raw).not.toContain('otpCode');
    expect(raw).not.toContain('passcodeInput');
    expect(raw).not.toContain('consentChecked');
    expect(raw).not.toContain('attachment');
    expect(raw).not.toContain('id-card.pdf');
    expect(raw).not.toContain('license.png');
  });

  it('ignores corrupt JSON defensively and removes the broken entry', async () => {
    const storage = createMemoryStorage();
    const key = (await deriveCeremonyDraftKey(SAMPLE_TOKEN_A))!;
    storage.setItem(key, '{not-valid-json');

    const loaded = await loadCeremonyDraft(SAMPLE_TOKEN_A, { storage, inPersonIsolated: false });
    expect(loaded).toBeNull();
    expect(storage.getItem(key)).toBeNull();
  });
});

describe('eSign Slice 57: filterRestorableDraftAnswers (#8118)', () => {
  it('merges valid field answers while preserving server-uploaded attachments and skipping unknown/invalid fields', () => {
    const viewFields: PublicSignField[] = [
      makeField({ id: 'f_text', fieldType: 'text' }),
      makeField({ id: 'f_sig', fieldType: 'signature' }),
      makeField({ id: 'f_drop', fieldType: 'dropdown', options: ['Basic', 'Pro'] }),
      makeField({ id: 'f_attach', fieldType: 'attachment' }),
      makeField({ id: 'f_formula', fieldType: 'formula' }),
    ];

    const currentAnswers: Record<string, CeremonyFieldAnswer> = {
      f_attach: {
        attachment: {
          fileId: '01900000-0000-7000-8000-000000000099',
          filename: 'uploaded.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          sha256: 'c'.repeat(64),
          uploadedAt: '2026-12-11T00:00:00Z',
        },
      },
    };

    const result = filterRestorableDraftAnswers(
      {
        version: 1,
        savedAt: 1_770_000_000_000,
        answers: {
          f_text: { valueText: '0900000001' },
          f_sig: { signaturePngDataUrl: SMALL_PNG, signatureKind: 'drawn' },
          f_drop: { valueText: 'InvalidOption' },
          f_attach: { valueText: 'should-not-overwrite' },
          f_formula: { valueText: '999999' },
          f_deleted_field: { valueText: 'stale' },
        },
      },
      viewFields,
      currentAnswers,
    );

    expect(result.restoredFieldCount).toBe(2);
    expect(result.answers.f_text?.valueText).toBe('0900000001');
    expect(result.answers.f_sig?.signaturePngDataUrl).toBe(SMALL_PNG);
    expect(result.answers.f_drop).toBeUndefined();
    expect(result.answers.f_formula).toBeUndefined();
    expect(result.answers.f_deleted_field).toBeUndefined();
    expect(result.answers.f_attach?.attachment?.fileId).toBe('01900000-0000-7000-8000-000000000099');
  });
});

describe('eSign Slice 57: CeremonyDraftRestoreBanner & i18n parity (#8118)', () => {
  it('renders accessible 1-tap restore/discard controls in Vietnamese and hides when count is 0', () => {
    const html = renderLocale(
      <CeremonyDraftRestoreBanner
        fieldCount={3}
        savedAt={Date.UTC(2026, 11, 11, 7, 30, 0)}
        onRestore={() => {}}
        onDiscard={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-testid="ceremony-draft-restore-banner"');
    expect(html).toContain('data-testid="ceremony-draft-restore-btn"');
    expect(html).toContain('data-testid="ceremony-draft-discard-btn"');
    expect(html).toContain('Khôi phục bản điền dở');
    expect(html).toContain('Xóa bản nháp');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('3');

    const emptyHtml = renderLocale(
      <CeremonyDraftRestoreBanner
        fieldCount={0}
        savedAt={Date.UTC(2026, 11, 11, 7, 30, 0)}
        onRestore={() => {}}
        onDiscard={() => {}}
      />,
      'vi',
    );
    expect(emptyHtml).toBe('');
  });

  it('keeps VI and EN sign.ceremonyDraft keys in exact parity with zero em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.ceremonyDraft).sort();
    const enKeys = Object.keys(en.sign.ceremonyDraft).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(0);

    for (const key of viKeys) {
      const viVal = viCatalog.sign.ceremonyDraft[key as keyof typeof viCatalog.sign.ceremonyDraft];
      const enVal = en.sign.ceremonyDraft[key as keyof typeof en.sign.ceremonyDraft];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
