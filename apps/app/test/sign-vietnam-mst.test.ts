// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 45C (#12611): Signer Contact Book Frequent Picks,
// 1-click Vietnamese/English role presets, and Vietnam 10/13-digit MST validation/formatting.
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_FREQUENT_SIGNERS,
  SIGNER_ROLE_LABEL_MAX_CHARS,
  SIGNER_ROLE_PRESETS,
  appendMstToRoleLabel,
  formatVietnamMst,
  getSignerRolePresetLabel,
  rankFrequentSigners,
  stripMstFromRoleLabel,
  validateVietnamMst,
} from '../src/features/sign/vietnam-mst.ts';
import { resolveContactPresetPrefillValue } from '../src/lib/sign-prepare-studio.ts';
import enSignChunk from '../src/i18n/chunks/en/sign.ts';
import viSignChunk from '../src/i18n/chunks/vi/sign.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  FrequentSignersBar,
  SignerRolePresetsBar,
  VietnamMstField,
} = await import('../src/components/sign/frequent-signers-bar.tsx');
const { SignerPanel, mergeSignerDirectoryOptions } = await import('../src/components/sign/signer-panel.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        children: node,
      }),
    ),
  );
}

const SYNTHETIC_PREFIX = '990000001';
const VALID_ENTERPRISE_MST = `${SYNTHETIC_PREFIX}${enterpriseCheckDigit(SYNTHETIC_PREFIX)}`;
const VALID_BRANCH_MST = `${VALID_ENTERPRISE_MST}-001`;
const VALID_BRANCH_RAW = `${VALID_ENTERPRISE_MST}001`;

describe('eSign Wave 45C: Vietnam MST formatting and validation (#12611)', () => {
  it('auto-formats 10-digit enterprise, 12-digit individual, and 13-digit branch MST inputs cleanly', () => {
    expect(formatVietnamMst('')).toBe('');
    expect(formatVietnamMst(null)).toBe('');
    expect(formatVietnamMst(VALID_ENTERPRISE_MST)).toBe(VALID_ENTERPRISE_MST);
    expect(formatVietnamMst(`${VALID_ENTERPRISE_MST.slice(0, 4)} ${VALID_ENTERPRISE_MST.slice(4, 7)} ${VALID_ENTERPRISE_MST.slice(7)}`)).toBe(
      VALID_ENTERPRISE_MST,
    );
    expect(formatVietnamMst('012345678901')).toBe('012345678901');
    expect(formatVietnamMst(VALID_BRANCH_RAW)).toBe(VALID_BRANCH_MST);
    expect(formatVietnamMst(VALID_BRANCH_MST)).toBe(VALID_BRANCH_MST);
    expect(formatVietnamMst(`${VALID_ENTERPRISE_MST}\u2014002`)).toBe(`${VALID_ENTERPRISE_MST}-002`);
    // Overlong input is not silently truncated so validation rejects it as invalid_length.
    expect(formatVietnamMst(`${VALID_BRANCH_RAW}999`)).toBe(`${VALID_BRANCH_MST}999`);
  });

  it('validates 10-digit, 12-digit individual, and 13-digit Vietnam MSTs with mod-11 check digit', () => {
    expect(validateVietnamMst(VALID_ENTERPRISE_MST)).toEqual({
      valid: true,
      normalized: VALID_ENTERPRISE_MST,
      digits: VALID_ENTERPRISE_MST,
      kind: 'enterprise',
      checksumValid: true,
      errorCode: null,
    });

    expect(validateVietnamMst(VALID_BRANCH_RAW)).toEqual({
      valid: true,
      normalized: VALID_BRANCH_MST,
      digits: VALID_BRANCH_RAW,
      kind: 'branch',
      checksumValid: true,
      errorCode: null,
    });

    expect(validateVietnamMst(VALID_BRANCH_MST)).toMatchObject({
      valid: true,
      normalized: VALID_BRANCH_MST,
      kind: 'branch',
      checksumValid: true,
    });

    // 12-digit individual tax code (CCCD, Circular 86/2024) is rejected to avoid writing personal IDs to role_label
    expect(validateVietnamMst('012345678901')).toEqual({
      valid: false,
      normalized: '012345678901',
      digits: '012345678901',
      kind: null,
      checksumValid: null,
      errorCode: 'individual_not_allowed',
    });

    // Bad mod-11 check digit (0123456789 fails checksum): non-blocking warning (checksumValid: false)
    expect(validateVietnamMst('0123456789')).toMatchObject({
      valid: true,
      normalized: '0123456789',
      kind: 'enterprise',
      checksumValid: false,
      errorCode: null,
    });

    expect(validateVietnamMst('0123456789-001')).toMatchObject({
      valid: true,
      normalized: '0123456789-001',
      kind: 'branch',
      checksumValid: false,
      errorCode: null,
    });

    expect(validateVietnamMst('   ')).toMatchObject({
      valid: false,
      errorCode: 'empty',
    });

    expect(validateVietnamMst('012345678A')).toMatchObject({
      valid: false,
      errorCode: 'invalid_characters',
    });

    expect(validateVietnamMst('012345678')).toMatchObject({
      valid: false,
      errorCode: 'invalid_length',
    });

    expect(validateVietnamMst('01234567890')).toMatchObject({
      valid: false,
      errorCode: 'invalid_length',
    });

    expect(validateVietnamMst(`${VALID_BRANCH_RAW}9`)).toMatchObject({
      valid: false,
      errorCode: 'invalid_length',
    });

    expect(validateVietnamMst(`${VALID_ENTERPRISE_MST}-000`)).toMatchObject({
      valid: false,
      errorCode: 'invalid_branch_suffix',
      normalized: `${VALID_ENTERPRISE_MST}-000`,
    });
  });

  it('appends validated MST to role labels without duplication and within the 100-char API limit', () => {
    expect(appendMstToRoleLabel('Giám đốc', VALID_ENTERPRISE_MST)).toBe(
      `Giám đốc (MST ${VALID_ENTERPRISE_MST})`,
    );
    expect(appendMstToRoleLabel('', VALID_BRANCH_RAW)).toBe(`MST ${VALID_BRANCH_MST}`);
    expect(appendMstToRoleLabel(`Giám đốc (MST ${VALID_ENTERPRISE_MST})`, VALID_ENTERPRISE_MST)).toBe(
      `Giám đốc (MST ${VALID_ENTERPRISE_MST})`,
    );
    // Whole-token match: 10-digit enterprise MST is not treated as duplicate of 13-digit branch MST.
    expect(appendMstToRoleLabel(`Giám đốc (MST ${VALID_BRANCH_MST})`, VALID_ENTERPRISE_MST)).toBe(
      `Giám đốc (MST ${VALID_BRANCH_MST}) (MST ${VALID_ENTERPRISE_MST})`,
    );
    expect(appendMstToRoleLabel('Kế toán trưởng', '12345')).toBe('Kế toán trưởng');
    // Refuses 12-digit individual CCCD MST so personal IDs are never written to role_label
    expect(appendMstToRoleLabel('Giám đốc', '012345678901')).toBe('Giám đốc');

    expect(stripMstFromRoleLabel(`Giám đốc (MST ${VALID_ENTERPRISE_MST})`)).toBe('Giám đốc');
    expect(stripMstFromRoleLabel(`Giám đốc (MST ${VALID_BRANCH_MST})`)).toBe('Giám đốc');
    expect(stripMstFromRoleLabel(`MST ${VALID_ENTERPRISE_MST}`)).toBe('');
    expect(
      resolveContactPresetPrefillValue('title', {
        name: 'Nguyen Van An',
        roleLabel: `Giám đốc (MST ${VALID_ENTERPRISE_MST})`,
      }),
    ).toBe('Giám đốc');
    expect(
      resolveContactPresetPrefillValue('title', {
        name: 'Nguyen Van An',
        roleLabel: `MST ${VALID_ENTERPRISE_MST}`,
      }),
    ).toBeNull();

    const longTitle = 'A'.repeat(95);
    const appended = appendMstToRoleLabel(longTitle, VALID_BRANCH_MST);
    expect(appended.length).toBeLessThanOrEqual(SIGNER_ROLE_LABEL_MAX_CHARS);
    expect(appended.endsWith(`(MST ${VALID_BRANCH_MST})`)).toBe(true);
  });

  it('provides all 4 Vietnamese and English role presets', () => {
    expect(SIGNER_ROLE_PRESETS.map((p) => getSignerRolePresetLabel(p, 'vi'))).toEqual([
      'Giám đốc',
      'Kế toán trưởng',
      'Nhân sự',
      'Đại diện khách hàng',
    ]);
    expect(SIGNER_ROLE_PRESETS.map((p) => getSignerRolePresetLabel(p, 'en'))).toEqual([
      'Director',
      'Chief Accountant',
      'HR',
      'Customer Representative',
    ]);
  });
});

describe('eSign Wave 45C: Frequent signers ranking and UI (#12611)', () => {
  it('ranks top 5 frequent recent signers deterministically and deduplicates by email', () => {
    const candidates = [
      { key: '1', name: 'CRM Contact', email: 'crm@example.com', source: 'crm' as const },
      {
        key: '2',
        name: 'Tran Thi Bich',
        email: 'bich@example.com',
        source: 'past' as const,
        useCount: 3,
        lastUsedAt: '2026-12-20T10:00:00.000Z',
      },
      {
        key: '3',
        name: 'Nguyen Van An',
        email: 'an@example.com',
        source: 'past' as const,
        useCount: 5,
        lastUsedAt: '2026-12-19T10:00:00.000Z',
      },
      {
        key: '4',
        name: 'Le Minh Tuan',
        email: 'tuan@example.com',
        source: 'past' as const,
        useCount: 3,
        lastUsedAt: '2026-12-24T10:00:00.000Z',
      },
      {
        key: '5',
        name: 'Vo Thi Lan',
        email: 'lan@example.com',
        source: 'team' as const,
      },
      {
        key: '6',
        name: 'Pham Quoc Bao',
        email: 'bao@example.com',
        source: 'past' as const,
        useCount: 1,
        lastUsedAt: '2026-12-22T10:00:00.000Z',
      },
      {
        key: '7',
        name: 'Hoang Gia Huy',
        email: 'huy@example.com',
        source: 'past' as const,
        useCount: 1,
        lastUsedAt: '2026-12-23T10:00:00.000Z',
      },
      // Duplicate email of Tran Thi Bich does NOT inflate count across variant rows (keeps max=3 & newer timestamp).
      {
        key: '8',
        name: 'Tran Thi Bich',
        email: 'BICH@EXAMPLE.COM',
        source: 'past' as const,
        useCount: 2,
        lastUsedAt: '2026-12-25T00:00:00.000Z',
      },
      { key: '9', name: '   ', email: 'blank@example.com', source: 'past' as const },
    ];

    const top = rankFrequentSigners(candidates);
    expect(top).toHaveLength(MAX_FREQUENT_SIGNERS);
    expect(top.map((item) => item.name)).toEqual([
      'Nguyen Van An',
      'Tran Thi Bich',
      'Le Minh Tuan',
      'Hoang Gia Huy',
      'Pham Quoc Bao',
    ]);

    // Never-signed CRM/team contacts (useCount 0, no lastUsedAt) are excluded.
    expect(
      rankFrequentSigners([
        { key: 'crm-1', name: 'CRM Only', email: 'crm@example.com', source: 'crm' as const },
        { key: 'team-1', name: 'Team Only', email: 'team@example.com', source: 'team' as const },
      ]),
    ).toEqual([]);

    expect(rankFrequentSigners([], 5)).toEqual([]);
    expect(rankFrequentSigners(candidates, 0)).toEqual([]);
  });

  it('preserves newest lastUsedAt without inflating useCount across duplicate past rows', () => {
    const merged = mergeSignerDirectoryOptions([
      {
        name: 'Nguyen Van An',
        email: 'an@example.com',
        phone: '0900000001',
        lastUsedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        name: 'Nguyen Van An',
        email: 'AN@EXAMPLE.COM',
        phone: null,
        lastUsedAt: '2026-12-24T12:00:00.000Z',
      },
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      name: 'Nguyen Van An',
      email: 'an@example.com',
      phone: '0900000001',
      useCount: 1,
      lastUsedAt: '2026-12-24T12:00:00.000Z',
    });
  });

  it('renders FrequentSignersBar with 44px mobile touch targets and caps at 5 chips', () => {
    const options = Array.from({ length: 7 }, (_, i) => ({
      key: `past:${i}`,
      name: `Signer ${i + 1}`,
      email: `signer${i + 1}@example.com`,
      phone: null,
      source: 'past' as const,
      useCount: 10 - i,
      lastUsedAt: '2026-12-24T00:00:00.000Z',
    }));

    const viHtml = renderWithIntl(
      createElement(FrequentSignersBar, { options, onPick: () => {} }),
      'vi',
    );
    expect(viHtml).toContain('data-testid="frequent-signers-bar"');
    expect(viHtml).toContain('Người ký gần đây');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('data-testid="frequent-signer-chip-0"');
    expect(viHtml).toContain('data-testid="frequent-signer-chip-4"');
    expect(viHtml).not.toContain('data-testid="frequent-signer-chip-5"');

    const emptyHtml = renderWithIntl(
      createElement(FrequentSignersBar, { options: [], onPick: () => {} }),
      'en',
    );
    expect(emptyHtml).toBe('');
  });

  it('renders SignerRolePresetsBar in VI and EN with 44px touch targets', () => {
    const viHtml = renderWithIntl(
      createElement(SignerRolePresetsBar, { value: 'Giám đốc', onSelect: () => {} }),
      'vi',
    );
    expect(viHtml).toContain('Giám đốc');
    expect(viHtml).toContain('Kế toán trưởng');
    expect(viHtml).toContain('Nhân sự');
    expect(viHtml).toContain('Đại diện khách hàng');
    expect(viHtml).toContain('aria-pressed="true"');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderWithIntl(
      createElement(SignerRolePresetsBar, { value: 'Chief Accountant', onSelect: () => {} }),
      'en',
    );
    expect(enHtml).toContain('Director');
    expect(enHtml).toContain('Chief Accountant');
    expect(enHtml).toContain('HR');
    expect(enHtml).toContain('Customer Representative');
    expect(enHtml).toContain('aria-pressed="true"');
  });

  it('renders VietnamMstField inline guidance for empty, valid, checksum-warning, and invalid MST values', () => {
    const emptyHtml = renderWithIntl(
      createElement(VietnamMstField, { value: '', onChange: () => {} }),
      'vi',
    );
    expect(emptyHtml).toContain('data-testid="signer-vietnam-mst-hint"');
    expect(emptyHtml).not.toContain('aria-invalid="true"');

    const valid10Html = renderWithIntl(
      createElement(VietnamMstField, { value: VALID_ENTERPRISE_MST, onChange: () => {} }),
      'vi',
    );
    expect(valid10Html).toContain('data-testid="signer-vietnam-mst-valid"');
    expect(valid10Html).toContain(`MST doanh nghiệp hợp lệ: ${VALID_ENTERPRISE_MST}`);

    const valid13Html = renderWithIntl(
      createElement(VietnamMstField, { value: VALID_BRANCH_MST, onChange: () => {} }),
      'en',
    );
    expect(valid13Html).toContain('data-testid="signer-vietnam-mst-valid"');
    expect(valid13Html).toContain(`Valid 13-digit branch MST: ${VALID_BRANCH_MST}`);

    const individualCccdHtml = renderWithIntl(
      createElement(VietnamMstField, { value: '012345678901', onChange: () => {} }),
      'vi',
    );
    expect(individualCccdHtml).toContain('data-testid="signer-vietnam-mst-error"');
    expect(individualCccdHtml).toContain('aria-invalid="true"');
    expect(individualCccdHtml).toContain('CCCD');

    const badChecksumHtml = renderWithIntl(
      createElement(VietnamMstField, { value: '0123456789', onChange: () => {} }),
      'vi',
    );
    expect(badChecksumHtml).toContain('data-testid="signer-vietnam-mst-warning"');
    expect(badChecksumHtml).not.toContain('data-testid="signer-vietnam-mst-valid"');
    expect(badChecksumHtml).not.toContain('aria-invalid="true"');

    const invalidCharsHtml = renderWithIntl(
      createElement(VietnamMstField, { value: '01234ABC', onChange: () => {} }),
      'vi',
    );
    expect(invalidCharsHtml).toContain('data-testid="signer-vietnam-mst-error"');
    expect(invalidCharsHtml).toContain('aria-invalid="true"');
    expect(invalidCharsHtml).toContain('role="alert"');

    const invalidBranchHtml = renderWithIntl(
      createElement(VietnamMstField, { value: `${VALID_ENTERPRISE_MST}-000`, onChange: () => {} }),
      'en',
    );
    expect(invalidBranchHtml).toContain('data-testid="signer-vietnam-mst-error"');
    expect(invalidBranchHtml).toContain('001 and 999');

    const overlongHtml = renderWithIntl(
      createElement(VietnamMstField, { value: `${VALID_BRANCH_RAW}9`, onChange: () => {} }),
      'en',
    );
    expect(overlongHtml).toContain('data-testid="signer-vietnam-mst-error"');
    expect(overlongHtml).toContain('aria-invalid="true"');
  });

  it('integrates FrequentSignersBar, role presets, and MST field into SignerPanel draft form', () => {
    const options = mergeSignerDirectoryOptions([
      {
        name: 'Nguyen Van An',
        email: 'an@example.com',
        phone: '0900000001',
        lastUsedAt: '2026-12-24T00:00:00.000Z',
      },
    ]);

    const html = renderWithIntl(
      createElement(SignerPanel, {
        envelopeStatus: 'draft',
        routingMode: 'sequential',
        signers: [],
        activeSignerId: null,
        directoryOptions: options,
        orgSlug: 'acme',
        onSelectSigner: () => {},
        onChangeRoutingMode: () => {},
        onAddSigner: async () => {},
        onRemoveSigner: async () => {},
        onMoveSigner: async () => {},
      }),
      'vi',
    );

    expect(html).toContain('data-testid="frequent-signers-bar"');
    expect(html).toContain('data-testid="signer-role-presets-bar"');
    expect(html).toContain('data-testid="signer-vietnam-mst-field"');
  });

  it('ships bilingual VI/EN keys within 140 chars and without em or en dashes', () => {
    const keys = [
      'frequentSignersLabel',
      'frequentSignersAriaLabel',
      'rolePresetsLabel',
      'rolePresetsAriaLabel',
      'mstLabel',
      'mstPlaceholder',
      'mstHint',
      'mstValidEnterprise',
      'mstValidBranch',
      'mstChecksumWarningBadge',
      'mstChecksumWarning',
      'mstIndividualNotAllowed',
      'mstOmittedInActingMode',
      'mstInvalidCharacters',
      'mstInvalidLength',
      'mstInvalidBranchSuffix',
    ] as const;

    const viSigner = viCatalog.sign.signer;
    const enSigner = en.sign.signer;
    const viChunkSigner = (viSignChunk as { sign: typeof viCatalog.sign }).sign.signer;
    const enChunkSigner = (enSignChunk as { sign: typeof en.sign }).sign.signer;

    for (const key of keys) {
      const viVal = viSigner[key];
      const enVal = enSigner[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toContain('\u2014');
      expect(viVal).not.toContain('\u2013');
      expect(enVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2013');
      expect(viChunkSigner[key]).toBe(viVal);
      expect(enChunkSigner[key]).toBe(enVal);
    }
  });
});
