// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 43D (#12487): Internal Acting-Delegate (KT. / TL.) Role Helper & Authorization Memo.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTING_DELEGATE_PRESETS,
  ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS,
  formatActingDelegateBaseTitle,
  formatActingDelegateDate,
  formatActingDelegateMemoSummary,
  formatActingDelegateRoleLabel,
  formatActingDelegateRoleLabelWithMeta,
  isActingDelegateWindowInvalid,
  normalizeActingDelegateIsoDate,
  parseActingDelegateRoleLabel,
  summarizeActingDelegateSigners,
} from '../src/features/sign/acting-delegate.ts';
import { buildEnvelopeCoverSheet } from '../src/features/sign/envelope-cover-sheet.ts';
import enSignChunk from '../src/i18n/chunks/en/sign.ts';
import viSignChunk from '../src/i18n/chunks/vi/sign.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';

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

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const { SignerPanel } = await import('../src/components/sign/signer-panel.tsx');
const { SignEnvelopeCoverSheetDialog } = await import(
  '../src/components/sign/SignEnvelopeCoverSheetDialog.tsx'
);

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

function makeSigner(overrides: Partial<SignSignerRecord> = {}): SignSignerRecord {
  return {
    id: '01900000-0000-7000-8000-000000012487',
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: null,
    name: 'Tran Quoc Huy',
    email: 'huy@example.com',
    phone: '0900000001',
    deliveryMode: 'email',
    requireEmailOtp: false,
    hasPasscode: false,
    status: 'pending',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    preExpiryRemindedAt: null,
    preExpiryRemindStatus: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    delegatedFromName: null,
    delegatedFromEmail: null,
    userId: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

describe('eSign Wave 43D: Internal Acting-Delegate (KT. / TL.) Role Helper & Authorization Memo (#12487)', () => {
  it('formats standard Vietnam KT. and TL. presets and optional authorization memos cleanly', () => {
    expect(ACTING_DELEGATE_PRESETS.map((preset) => formatActingDelegateRoleLabel(preset))).toEqual([
      'KT. Giám đốc - Phó Giám đốc',
      'KT. Tổng Giám đốc - Phó Tổng Giám đốc',
      'TL. Giám đốc - Trưởng phòng',
      'TL. Giám đốc - Kế toán trưởng',
    ]);

    const withMemo = formatActingDelegateRoleLabel({
      mode: 'kt',
      principalTitle: 'KT. Giám đốc',
      delegateTitle: 'Phó Giám đốc',
      authorizationRef: 'GUQ 05/2026',
      validFrom: '2026-12-24',
      validUntil: '2026-12-31',
    });
    expect(withMemo).toBe('KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)');
    expect(withMemo.length).toBeLessThanOrEqual(ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS);

    const openEnd = formatActingDelegateRoleLabel({
      mode: 'tl',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Trưởng phòng Hành chính',
      validUntil: '2026-12-31',
    });
    expect(openEnd).toBe('TL. Giám đốc - Trưởng phòng Hành chính (..31/12/2026)');

    const openStart = formatActingDelegateRoleLabel({
      mode: 'tl',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Kế toán trưởng',
      validFrom: '2026-12-24',
    });
    expect(openStart).toBe('TL. Giám đốc - Kế toán trưởng (24/12/2026..)');
  });

  it('validates calendar dates, detects reversed windows, and enforces the 100-char API limit', () => {
    expect(normalizeActingDelegateIsoDate('2026-12-24')).toBe('2026-12-24');
    expect(normalizeActingDelegateIsoDate('24/12/2026')).toBe('2026-12-24');
    expect(normalizeActingDelegateIsoDate('2026-02-30')).toBeNull();
    expect(formatActingDelegateDate('2026-12-24')).toBe('24/12/2026');

    expect(isActingDelegateWindowInvalid('2026-12-31', '2026-12-24')).toBe(true);
    expect(isActingDelegateWindowInvalid('0026-12-24', '')).toBe(true);
    expect(isActingDelegateWindowInvalid('', '20266-12-31')).toBe(true);
    expect(isActingDelegateWindowInvalid('2026-12-24', '2026-12-24')).toBe(false);
    expect(isActingDelegateWindowInvalid('2026-12-24', '2026-12-31')).toBe(false);

    const longResult = formatActingDelegateRoleLabelWithMeta({
      mode: 'kt',
      principalTitle: 'Tổng Giám đốc điều hành khu vực miền Nam',
      delegateTitle: 'Phó Tổng Giám đốc thường trực',
      authorizationRef: 'Giấy ủy quyền số 12345/2026/GUQ-HDQT-LUDY',
      validFrom: '2026-12-24',
      validUntil: '2026-12-31',
    });
    expect(longResult.truncated).toBe(true);
    expect(longResult.formatted.length).toBeLessThanOrEqual(ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS);
    expect(longResult.formatted.startsWith('KT. ')).toBe(true);
    expect(longResult.formatted).not.toContain('\u2014');
    expect(longResult.formatted).not.toContain('\u2013');

    // Parenthesized titles must not be misparsed as a fake authorization document memo.
    const parenthesizedNoMemo = formatActingDelegateRoleLabel({
      mode: 'kt',
      principalTitle: 'Giám đốc (Miền Nam)',
      delegateTitle: 'Phó Giám đốc (Kinh doanh)',
    });
    expect(parenthesizedNoMemo).toBe('KT. Giám đốc Miền Nam - Phó Giám đốc Kinh doanh');
    expect(parseActingDelegateRoleLabel(parenthesizedNoMemo)).toEqual({
      mode: 'kt',
      prefix: 'KT.',
      principalTitle: 'Giám đốc Miền Nam',
      delegateTitle: 'Phó Giám đốc Kinh doanh',
      authorizationRef: null,
      validFrom: null,
      validUntil: null,
      formatted: 'KT. Giám đốc Miền Nam - Phó Giám đốc Kinh doanh',
    });

    const parenthesizedWithMemo = formatActingDelegateRoleLabel({
      mode: 'tl',
      principalTitle: 'Giám đốc (Miền Bắc)',
      delegateTitle: 'Trưởng phòng (Hành chính)',
      authorizationRef: 'GUQ 09/2026',
    });
    expect(parseActingDelegateRoleLabel(parenthesizedWithMemo)).toEqual({
      mode: 'tl',
      prefix: 'TL.',
      principalTitle: 'Giám đốc Miền Bắc',
      delegateTitle: 'Trưởng phòng Hành chính',
      authorizationRef: 'GUQ 09/2026',
      validFrom: null,
      validUntil: null,
      formatted: 'TL. Giám đốc Miền Bắc - Trưởng phòng Hành chính (GUQ 09/2026)',
    });
  });

  it('parses KT. and TL. role labels safely and returns null for ordinary role labels', () => {
    const parsedKt = parseActingDelegateRoleLabel(
      'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)',
    );
    expect(parsedKt).toEqual({
      mode: 'kt',
      prefix: 'KT.',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Phó Giám đốc',
      authorizationRef: 'GUQ 05/2026',
      validFrom: '24/12/2026',
      validUntil: '31/12/2026',
      formatted: 'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)',
    });
    expect(formatActingDelegateBaseTitle(parsedKt!)).toBe('KT. Giám đốc - Phó Giám đốc');
    expect(formatActingDelegateMemoSummary(parsedKt!, 'vi')).toBe(
      'Văn bản UQ: GUQ 05/2026 · Hiệu lực 24/12/2026 - 31/12/2026',
    );
    expect(formatActingDelegateMemoSummary(parsedKt!, 'en')).toBe(
      'Ref: GUQ 05/2026 · Valid 24/12/2026 - 31/12/2026',
    );

    const parsedTl = parseActingDelegateRoleLabel('TL. Giám đốc - Trưởng phòng');
    expect(parsedTl).toMatchObject({
      mode: 'tl',
      prefix: 'TL.',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Trưởng phòng',
      authorizationRef: null,
      validFrom: null,
      validUntil: null,
    });
    expect(formatActingDelegateMemoSummary(parsedTl!, 'vi')).toBeNull();

    expect(parseActingDelegateRoleLabel('Bên A')).toBeNull();
    expect(parseActingDelegateRoleLabel('Party A')).toBeNull();
    expect(parseActingDelegateRoleLabel('Giám đốc')).toBeNull();
    expect(parseActingDelegateRoleLabel('')).toBeNull();
    expect(parseActingDelegateRoleLabel(null)).toBeNull();

    const summary = summarizeActingDelegateSigners([
      { roleLabel: 'Bên A' },
      { roleLabel: 'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026)' },
      { roleLabel: 'TL. Giám đốc - Trưởng phòng' },
    ]);
    expect(summary.count).toBe(2);
    expect(summary.hasKt).toBe(true);
    expect(summary.hasTl).toBe(true);
    expect(summary.primary?.prefix).toBe('KT.');
  });

  it('surfaces full acting-delegate role labels and badges in envelope cover sheet model (AI-off)', () => {
    const label = 'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)';
    const model = buildEnvelopeCoverSheet({
      envelope: {
        id: '01900000-0000-7000-8000-000000012487',
        title: 'Hợp đồng cung cấp dịch vụ 2026',
        status: 'in_progress',
        sourceKind: 'standalone',
        routingMode: 'sequential',
      },
      signers: [
        {
          id: 's-1',
          name: 'Tran Quoc Huy',
          roleLabel: label,
          signerRole: 'signer',
          routingOrder: 1,
          status: 'signed',
          signedAt: '2026-12-24T09:00:00.000Z',
        },
        {
          id: 's-2',
          name: 'Le Minh Chau',
          roleLabel: 'Bên B',
          signerRole: 'signer',
          routingOrder: 2,
          status: 'pending',
        },
      ],
      locale: 'vi',
      generatedAtIso: '2026-12-24T10:00:00.000Z',
    });

    expect(model.actingDelegateCount).toBe(1);
    expect(model.signers[0]?.roleLabel).toBe(label);
    expect(model.signers[0]?.actingDelegate).toMatchObject({
      mode: 'kt',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Phó Giám đốc',
      authorizationRef: 'GUQ 05/2026',
      validFrom: '24/12/2026',
      validUntil: '31/12/2026',
    });
    expect(model.signers[1]?.actingDelegate).toBeNull();
  });

  it('renders SignerPanel 1-click KT./TL. toggle and acting-delegate signer badges (VI and EN)', () => {
    const actingSigner = makeSigner({
      id: 's-kt-1',
      name: 'Tran Quoc Huy',
      roleLabel: 'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)',
    });
    const tlSigner = makeSigner({
      id: 's-tl-2',
      routingOrder: 2,
      name: 'Pham Thi Lan',
      roleLabel: 'TL. Giám đốc - Trưởng phòng',
    });

    const viHtml = renderWithIntl(
      createElement(SignerPanel, {
        envelopeStatus: 'draft',
        routingMode: 'sequential',
        signers: [actingSigner, tlSigner],
        activeSignerId: actingSigner.id,
        onSelectSigner: () => {},
        onChangeRoutingMode: () => {},
        onAddSigner: async () => {},
        onRemoveSigner: async () => {},
        onMoveSigner: async () => {},
      }),
      'vi',
    );
    expect(viHtml).toContain('data-testid="signer-acting-delegate-toggle"');
    expect(viHtml).toContain('Ký thay theo ủy quyền (KT. / TL.)');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('data-testid="signer-acting-delegate-badge-s-kt-1"');
    expect(viHtml).toContain('KT. Ký thay');
    expect(viHtml).toContain('data-testid="signer-acting-delegate-label-s-kt-1"');
    expect(viHtml).toContain('data-testid="signer-acting-delegate-memo-s-kt-1"');
    expect(viHtml).toContain('Văn bản UQ: GUQ 05/2026');
    expect(viHtml).toContain('data-testid="signer-acting-delegate-badge-s-tl-2"');
    expect(viHtml).toContain('TL. Thừa lệnh');

    const enHtml = renderWithIntl(
      createElement(SignerPanel, {
        envelopeStatus: 'draft',
        routingMode: 'sequential',
        signers: [actingSigner],
        activeSignerId: actingSigner.id,
        onSelectSigner: () => {},
        onChangeRoutingMode: () => {},
        onAddSigner: async () => {},
        onRemoveSigner: async () => {},
        onMoveSigner: async () => {},
      }),
      'en',
    );
    expect(enHtml).toContain('Acting signature by authorization (KT. / TL.)');
    expect(enHtml).toContain('KT. Acting');
    expect(enHtml).toContain('Ref: GUQ 05/2026');
  });

  it('renders acting-delegate badges and authorization memo inside SignEnvelopeCoverSheetDialog (VI and EN)', () => {
    const props = {
      open: true,
      onOpenChange: () => {},
      envelope: {
        id: '01900000-0000-7000-8000-000000012487',
        title: 'Quyết định bổ nhiệm nội bộ',
        status: 'completed',
        sourceKind: 'standalone',
        routingMode: 'sequential',
      },
      signers: [
        {
          id: 's-kt-1',
          name: 'Tran Quoc Huy',
          roleLabel: 'KT. Giám đốc - Phó Giám đốc (GUQ 05/2026; 24/12/2026-31/12/2026)',
          signerRole: 'signer',
          routingOrder: 1,
          status: 'signed',
          signedAt: '2026-12-24T09:00:00.000Z',
        },
      ],
      generatedAtIso: '2026-12-24T10:00:00.000Z',
    };

    const viHtml = renderWithIntl(createElement(SignEnvelopeCoverSheetDialog, props), 'vi');
    expect(viHtml).toContain('data-testid="sign-cover-sheet-acting-delegate-badge"');
    expect(viHtml).toContain('Có người ký thay (KT. / TL.)');
    expect(viHtml).toContain('data-testid="sign-cover-sheet-acting-badge-s-kt-1"');
    expect(viHtml).toContain('KT. Ký thay');
    expect(viHtml).toContain('data-testid="sign-cover-sheet-acting-memo-s-kt-1"');
    expect(viHtml).toContain('Văn bản UQ: GUQ 05/2026');

    const enHtml = renderWithIntl(createElement(SignEnvelopeCoverSheetDialog, props), 'en');
    expect(enHtml).toContain('Includes acting delegate (KT. / TL.)');
    expect(enHtml).toContain('KT. Acting');
    expect(enHtml).toContain('Ref: GUQ 05/2026');
  });

  it('ships bilingual VI/EN acting-delegate keys in catalogs and extracted sign chunks without em/en dashes', () => {
    const viSign = viCatalog.sign;
    const enSign = en.sign;

    expect(viSign.signer.actingDelegate.toggleLabel).toBe('Ký thay theo ủy quyền (KT. / TL.)');
    expect(enSign.signer.actingDelegate.toggleLabel).toBe('Acting signature by authorization (KT. / TL.)');

    const viExtracted = (viSignChunk as { sign: typeof viSign }).sign;
    const enExtracted = (enSignChunk as { sign: typeof enSign }).sign;
    expect(viExtracted.signer.actingDelegate.toggleLabel).toBe('Ký thay theo ủy quyền (KT. / TL.)');
    expect(enExtracted.signer.actingDelegate.toggleLabel).toBe(
      'Acting signature by authorization (KT. / TL.)',
    );
    expect(viExtracted.coverSheet.actingDelegateBadge).toBe('Có người ký thay (KT. / TL.)');
    expect(enExtracted.coverSheet.actingDelegateBadge).toBe('Includes acting delegate (KT. / TL.)');

    const allStrings = [
      viSign.actingDelegateHeaderBadge,
      viSign.coverSheet.actingDelegateBadge,
      viSign.signer.actingDelegate.toggleLabel,
      viSign.signer.actingDelegate.toggleHint,
      viSign.signer.actingDelegate.presetsLabel,
      viSign.signer.actingDelegate.modeLabel,
      ...Object.values(viSign.signer.actingDelegate.modes),
      viSign.signer.actingDelegate.principalLabel,
      viSign.signer.actingDelegate.principalPlaceholder,
      viSign.signer.actingDelegate.delegateLabel,
      viSign.signer.actingDelegate.delegatePlaceholder,
      viSign.signer.actingDelegate.authRefLabel,
      viSign.signer.actingDelegate.authRefPlaceholder,
      viSign.signer.actingDelegate.validFromLabel,
      viSign.signer.actingDelegate.validUntilLabel,
      viSign.signer.actingDelegate.previewLabel,
      viSign.signer.actingDelegate.invalidWindowError,
      viSign.signer.actingDelegate.tooLongError,
      viSign.signer.actingDelegate.principalRequiredError,
      viSign.signer.actingDelegate.enableEnvelopeDelegationLabel,
      viSign.signer.actingDelegate.badgeKt,
      viSign.signer.actingDelegate.badgeTl,
      enSign.actingDelegateHeaderBadge,
      enSign.coverSheet.actingDelegateBadge,
      enSign.signer.actingDelegate.toggleLabel,
      enSign.signer.actingDelegate.toggleHint,
      enSign.signer.actingDelegate.presetsLabel,
      enSign.signer.actingDelegate.modeLabel,
      ...Object.values(enSign.signer.actingDelegate.modes),
      enSign.signer.actingDelegate.principalLabel,
      enSign.signer.actingDelegate.principalPlaceholder,
      enSign.signer.actingDelegate.delegateLabel,
      enSign.signer.actingDelegate.delegatePlaceholder,
      enSign.signer.actingDelegate.authRefLabel,
      enSign.signer.actingDelegate.authRefPlaceholder,
      enSign.signer.actingDelegate.validFromLabel,
      enSign.signer.actingDelegate.validUntilLabel,
      enSign.signer.actingDelegate.previewLabel,
      enSign.signer.actingDelegate.invalidWindowError,
      enSign.signer.actingDelegate.tooLongError,
      enSign.signer.actingDelegate.principalRequiredError,
      enSign.signer.actingDelegate.enableEnvelopeDelegationLabel,
      enSign.signer.actingDelegate.badgeKt,
      enSign.signer.actingDelegate.badgeTl,
    ];
    for (const text of allStrings) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('\u2013');
    }
  });
});
