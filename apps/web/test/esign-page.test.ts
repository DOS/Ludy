// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for the Ludy eSign public landing page (/esign and /en/esign, #4605, #5109, #5583, #5677, #5731, #6278, #6745, #6870, #6980):
// verifies v0.3.22 pilot (Slices 1 through 13 + 36-bank automatic deposit VietQR #6757), Slice 14 on dev (Counter QR kiosk, mobile CCCD capture, Vy Vision KYC), 6 SME starters, 19 Vy features, bilingual group/visual parity, and DESIGN.md visual/copy rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { esignEn } from '../src/content/esign-en';
import { esignVi } from '../src/content/esign-vi';

const WEB_SRC = join(import.meta.dirname, '..', 'src');

describe('Ludy eSign landing page (#4605, #5109, #5583, #5677, #5731, #6278, #6745, #6870, #6980)', () => {
  it('covers v0.3.22 pilot (Slices 1-13 + 36-bank VietQR #6757), Slice 14 on dev, 6 SME starters, 19 Vy features and lean nav in both Vietnamese and English', () => {
    const viText = JSON.stringify(esignVi);
    const enText = JSON.stringify(esignEn);

    expect(esignVi.groups.items).toHaveLength(6);
    expect(esignEn.groups.items).toHaveLength(6);
    expect(esignVi.fragments.templatesAndDrafting.starterKinds).toHaveLength(6);
    expect(esignEn.fragments.templatesAndDrafting.starterKinds).toHaveLength(6);

    for (const token of [
      '/-/sign#<token>',
      '/-/sign?in_person=1#<token>',
      '/-/sign/d#<token>',
      '/-/sign/p/<orgSlug>',
      '{{signature, r1}}',
      '.docx',
      'Be Vietnam Pro',
      'Track Changes',
      'LibreOffice',
      '.docx -> PDF A4',
      '1-5 PDF',
      '25 MiB',
      '200 trang',
      '{{var_key}}',
      'sign.template_prefill',
      'Ludy CRM',
      'sign.packet_consistency',
      'Zalo OA',
      'quét mã QR',
      'VietQR',
      'QRIBFTTA',
      '36 ngân hàng',
      '1589/NHNN-TT',
      'VN_BANK_BINS',
      'CRC-16/CCITT-FALSE',
      'freeze_envelope_deposit_snapshot',
      'jsQR',
      '14 ngân hàng',
      'v0.3.22',
      '5f91262544',
      'v13',
      'Slice 14',
      'SignCounterQrDialog',
      'prepareSignCaptureFile',
      'capture=\\"environment\\"',
      'EXIF/GPS',
      'EnvelopeKycCard',
      'extractVietnameseIdDocumentFields',
      'idQrOrText',
      '********XXXX',
      'CK-',
      'zero escrow',
      '19 tính năng',
      'sign.bulk_list_check',
      'sign.approval_brief',
      'sign.invite_draft',
      '<= 200',
      'aal2',
      'csvCell',
      'Approvals',
      'Smart Remind',
      '1..30 ngày',
      'Extend Deadline',
      'Zalo OA 3 chế độ',
      '6 mẫu',
      'Hợp đồng thuê văn phòng - nhà ở',
      'Bộ luật Dân sự 2015',
      '375px',
      'Trường tiếp theo',
      'bottom-sheet',
      'redline',
      'So sánh với bản trước',
      'items.*',
      'sign.addendum_draft',
      'sign.logic_suggest',
      'sign.post_seal_draft',
      'sign.audit_readiness',
      'sign.negotiation_assist',
      'sign.vault_qa',
      '/api/sign/audit-dossier.zip',
      'Hỏi & Đáp',
      'Ký đối ứng ngay',
      '2 chiều',
      'xác thực OTP email',
      'hồ sơ đang chạy',
      'decimal.js',
      'dependencyHash',
      'VAT(subtotal, 8)',
      'Gia hạn, Phụ lục & Thanh lý 1 chạm',
      'tự động gỡ cảnh báo hết hạn',
      'theo tab',
      'SHA-256',
      'PAdES-LTV',
      '337/2025/NĐ-CP',
      'Slice 6e',
      '#2535',
      'Điều 301',
      'whsec_',
      'ludy.read',
      'ludy_sk_*',
      '/api/v1/sign/*',
      'sign:draft',
      'VNPT SmartCA',
      'Viettel MySign',
      'MISA WeSign',
    ]) {
      expect(viText, `vi missing ${token}`).toContain(token);
    }

    for (const token of [
      '/-/sign#<token>',
      '/-/sign?in_person=1#<token>',
      '/-/sign/d#<token>',
      '/-/sign/p/<orgSlug>',
      '{{signature, r1}}',
      '.docx',
      'Be Vietnam Pro',
      'Track Changes',
      'LibreOffice',
      '.docx -> PDF A4',
      '1-5 PDFs',
      '25 MiB',
      '200 pages',
      '{{var_key}}',
      'sign.template_prefill',
      'Ludy CRM',
      'sign.packet_consistency',
      'Zalo OA',
      'QR scan-to-sign',
      'VietQR',
      'QRIBFTTA',
      '36 Vietnamese banks',
      '1589/NHNN-TT',
      'VN_BANK_BINS',
      'CRC-16/CCITT-FALSE',
      'freeze_envelope_deposit_snapshot',
      'jsQR',
      '14 excluded banks',
      'v0.3.22',
      '5f91262544',
      'v13',
      'Slice 14',
      'SignCounterQrDialog',
      'prepareSignCaptureFile',
      'capture=\\"environment\\"',
      'EXIF/GPS',
      'EnvelopeKycCard',
      'extractVietnameseIdDocumentFields',
      'idQrOrText',
      '********XXXX',
      'CK-',
      'zero escrow',
      '19 metered',
      'sign.bulk_list_check',
      'sign.approval_brief',
      'sign.invite_draft',
      '<= 200',
      'aal2',
      'csvCell',
      'Bulk Send',
      'Approvals',
      'Custom Org Branding',
      'Smart Remind',
      '1..30 days',
      'Extend Deadline',
      '3-mode Zalo OA',
      'Office/House Lease',
      'Civil Code 2015',
      '375px',
      'Next field',
      'bottom-sheet',
      'word-level redline diff',
      'Compare with previous version',
      'items.*',
      'sign.addendum_draft',
      'sign.logic_suggest',
      'sign.post_seal_draft',
      'sign.audit_readiness',
      'sign.negotiation_assist',
      'sign.vault_qa',
      '/api/sign/audit-dossier.zip',
      'Clause Q&A',
      'Countersign now',
      '2-way',
      'email OTP is enabled and verified',
      'in-flight envelopes',
      'decimal.js',
      'dependencyHash',
      'VAT(subtotal, 8)',
      'Renewal/Addendum/Termination (completed) & Tracked Revision (in-flight)',
      'automatically clear old renewal alerts',
      'tabbed',
      'SHA-256',
      'PAdES-LTV',
      '337/2025/ND-CP',
      'Slice 6e',
      '#2535',
      'Article 301',
      'whsec_',
      'ludy.read',
      'ludy_sk_*',
      '/api/v1/sign/*',
      'sign:draft',
      'VNPT SmartCA',
      'Viettel MySign',
      'MISA WeSign',
    ]) {
      expect(enText, `en missing ${token}`).toContain(token);
    }
  });

  it('wires every eSign feature group id to a visual in esign-page.tsx without DESIGN.md violations', () => {
    const pageSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-page.tsx'), 'utf8');
    const visualsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-visuals.tsx'), 'utf8');

    for (let i = 0; i < esignVi.groups.items.length; i++) {
      expect(pageSource).toContain(`copy.groups.items[${i}]!.id`);
    }

    expect(visualsSource).not.toContain('shadow-2xl');
    expect(visualsSource).not.toMatch(/size-(?:11|12)\b[^"]*rounded-xl|rounded-xl[^"]*size-(?:11|12)\b/);
    expect(visualsSource).not.toMatch(/<h[1-6]\b/);
    expect(visualsSource).not.toMatch(/[\u2013\u2014]/);
  });

  it('keeps every font-mono token strictly ASCII so unpreloaded JetBrains Mono subsets never download', () => {
    const ASCII_ONLY = /^[\x20-\x7E]*$/;
    for (const [lang, copy] of [
      ['vi', esignVi],
      ['en', esignEn],
    ] as const) {
      const monoTokens = [
        copy.fragments.templatesAndDrafting.docxCode,
        ...copy.fragments.templatesAndDrafting.mergeVarsKeys,
        copy.fragments.templatesAndDrafting.mergeVarsCode,
        copy.fragments.templatesAndDrafting.packetCheckCode,
        copy.fragments.templatesAndDrafting.logicCode,
        ...copy.fragments.templatesAndDrafting.tagsDetected,
        ...copy.fragments.handoffs.cards.flatMap((card) => (card.code ? [card.code] : [])),
        ...copy.fragments.ceremony.urls,
        copy.fragments.sealing.certCode,
        copy.fragments.sealing.sourceHash,
        copy.fragments.sealing.sealedHash,
        copy.fragments.obligationsAndPlaybook.lineageCode,
        copy.fragments.integrations.webhookUrl,
        copy.fragments.integrations.webhookSecretPrefix,
        ...copy.fragments.integrations.mcpTools,
        copy.fragments.integrations.apiKeyPrefix,
        ...copy.fragments.integrations.apiScopes.flatMap((scope) =>
          scope.route ? [scope.code, scope.route] : [scope.code],
        ),
      ];
      for (const token of monoTokens) {
        expect(token, `${lang} mono token "${token}" must be pure ASCII`).toMatch(ASCII_ONLY);
      }
    }

    const visualsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-visuals.tsx'), 'utf8');
    const monoExprs = [...visualsSource.matchAll(/font-mono[^>]*>\s*\{([^}]+)\}/g)].map((m) => m[1]!.trim());
    expect(monoExprs.sort()).toEqual(
      [
        'card.code',
        'f.apiKeyPrefix',
        'f.certCode',
        'f.docxCode',
        'f.lineageCode',
        'f.logicCode',
        'f.mergeVarsCode',
        'f.packetCheckCode',
        'f.sealedHash',
        'f.sourceHash',
        'f.webhookSecretPrefix',
        'f.webhookUrl',
        'scope.code',
        'scope.route',
        'tag',
        'tool',
        'url',
        'varKey',
      ].sort(),
    );
  });

  it('keeps home eSign card and module blurb aligned with shipped Slices 2-6 (#4331, #4394, #5109)', async () => {
    const { en } = await import('../src/content/en');
    const { vi } = await import('../src/content/vi');
    expect(en.modules.sign.soon).not.toContain('reusable templates');
    expect(en.modules.sign.soon).not.toContain('direct signing links');
    expect(vi.modules.sign.soon).not.toContain('mẫu tài liệu dùng lại');
    expect(vi.modules.sign.soon).not.toContain('liên kết ký cố định');

    const enSignCard = en.appCards.items.find((item) => item.key === 'sign');
    const viSignCard = vi.appCards.items.find((item) => item.key === 'sign');
    expect(enSignCard?.body).toContain('.docx');
    expect(enSignCard?.body).toContain('1-5 PDF');
    expect(enSignCard?.body).toContain('direct link');
    expect(enSignCard?.body).toContain('QR scan-to-sign');
    expect(enSignCard?.body).toContain('QR deposits');
    expect(viSignCard?.body).toContain('.docx');
    expect(viSignCard?.body).toContain('1-5');
    expect(viSignCard?.body).toContain('Zalo OA');
    expect(viSignCard?.body).toContain('quét mã QR');
    expect(viSignCard?.body).toContain('VietQR');

    expect(en.modules.sign.body).toContain('.docx');
    expect(en.modules.sign.body).toContain('QR deposits');
    expect(en.modules.sign.body).toContain('QR scan-to-sign');
    expect(vi.modules.sign.body).toContain('Zalo OA');
    expect(vi.modules.sign.body).toContain('quét mã QR');
    expect(vi.modules.sign.body).toContain('1-5');

    const trustSource = readFileSync(join(WEB_SRC, 'components', 'landing', 'trust.tsx'), 'utf8');
    expect(trustSource).toContain('grid-cols-2');
    expect(trustSource).toContain('md:grid-cols-4');
    expect(trustSource).toContain('sm:text-3xl');
  });

  it('includes a bilingual 4-vendor x 11-row comparison section as a pure Server Component (#5209, #5677, #6278)', () => {
    expect(esignVi.comparison.vendors).toHaveLength(4);
    expect(esignEn.comparison.vendors).toHaveLength(4);
    expect(esignVi.comparison.vendors.map((v) => v.key)).toEqual(['ludy', 'documenso', 'docusign', 'misa']);
    expect(esignEn.comparison.vendors.map((v) => v.key)).toEqual(['ludy', 'documenso', 'docusign', 'misa']);

    expect(esignVi.comparison.rows).toHaveLength(11);
    expect(esignEn.comparison.rows).toHaveLength(11);
    expect(esignEn.comparison.rows.map((r) => r.id)).toEqual(esignVi.comparison.rows.map((r) => r.id));
    expect(esignVi.comparison.rows.map((r) => r.id)).toContain('vault-fts-portfolio');
    expect(esignVi.comparison.rows.map((r) => r.id)).toContain('audit-dossier-zip');

    for (const row of esignVi.comparison.rows) {
      expect(row.values).toHaveLength(4);
    }
    for (const row of esignEn.comparison.rows) {
      expect(row.values).toHaveLength(4);
    }

    const pageSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-page.tsx'), 'utf8');
    expect(pageSource).toContain('comparison={<EsignComparison copy={copy.comparison} />}');

    const comparisonSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-comparison.tsx'), 'utf8');
    expect(comparisonSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(comparisonSource).toContain('<caption');
    expect(comparisonSource).toContain('scope="col"');
    expect(comparisonSource).toContain('scope="row"');
    expect(comparisonSource).toContain('lg:hidden');

    expect(comparisonSource).not.toContain("'use client'");
    expect(comparisonSource).not.toContain('"use client"');
    expect(comparisonSource).not.toContain('font-mono');
    expect(comparisonSource).not.toContain('shadow-2xl');
    expect(comparisonSource).not.toContain('size-11');
    expect(comparisonSource).not.toContain('size-12');
    expect(comparisonSource).not.toMatch(/[\u2013\u2014]/);
  });
});
