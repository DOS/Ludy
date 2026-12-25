// SPDX-License-Identifier: AGPL-3.0-only
// Unit, i18n, SSR, and mounted DOM tests for Wave 48A (Slice 159, #12779):
// Envelope Print & Physical Filing Cover Sheet (Phieu luu ho so giay A4).
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import {
  FILING_COVER_MAX_PARTY_ROWS,
  buildFilingCoverFilename,
  buildFilingCoverQrSvg,
  buildFilingCoverSheetHtml,
  buildFilingCoverSheetModel,
  escapeFilingCoverHtml,
  formatFilingCoverTimestamp,
  type FilingCoverEnvelopeInput,
  type FilingCoverFieldLike,
  type FilingCoverPartyInput,
} from '../src/features/sign/filing-cover-sheet.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', null, children) : null,
    DialogContent: ({ children, closeLabel: _closeLabel, finalFocus: _finalFocus, ...rest }: Props) =>
      h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { FilingCoverSheetModal } = await import('../src/components/sign/filing-cover-sheet-modal.tsx');
await bootstrapDom.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode | null, nextValue: string): void {
  expect(node).not.toBeNull();
  if (node!.tagName === 'INPUT' && node!.type === '') {
    node!.type = 'text';
  }
  valueSetter.call(node!, nextValue);
  node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const SAMPLE_SOURCE_SHA = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';

const SAMPLE_ENVELOPE: FilingCoverEnvelopeInput = {
  id: 'env-12779',
  title: 'Hợp đồng cung cấp dịch vụ kế toán 2026',
  status: 'completed',
  sealStatus: 'sealed',
  certificateCode: 'LUDY-2026-0088',
  sealedSha256: SAMPLE_SEALED_SHA,
  sourceSha256: SAMPLE_SOURCE_SHA,
  completedAt: '2026-12-24T18:30:00.000Z',
  pageCount: 6,
};

const SAMPLE_PARTIES: readonly FilingCoverPartyInput[] = [
  {
    id: 'signer-1',
    name: 'Nguyễn Văn An',
    roleLabel: 'Giám đốc Bên A',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
    signedAt: '2026-12-24T09:15:00.000Z',
    taxId: '0312345678',
  },
  {
    id: 'signer-2',
    name: 'Trần Thị Bình',
    roleLabel: 'Đại diện Bên B',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'signed',
    signedAt: '2026-12-24T18:25:00.000Z',
  },
];

const SAMPLE_FIELDS: readonly FilingCoverFieldLike[] = [
  {
    signerId: 'signer-2',
    fieldKey: 'mst_ben_b',
    label: 'Mã số thuế Bên B',
    valueText: '0109876543-001',
  },
];

describe('Wave 48A filing-cover-sheet pure helpers (#12779)', () => {
  it('escapes HTML-significant characters strictly for XSS safety', () => {
    const raw = `<script>alert("xss")</script>'&<img src=x onerror=alert(1)>`;
    const escaped = escapeFilingCoverHtml(raw);
    expect(escaped).not.toContain('<script>');
    expect(escaped).not.toContain('<img');
    expect(escaped).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&#39;&amp;&lt;img src=x onerror=alert(1)&gt;',
    );
  });

  it('formats ISO timestamps in ICT (Asia/Ho_Chi_Minh, GMT+7) including UTC date rollover', () => {
    // 2026-12-24T18:30:00Z -> 2026-12-25 01:30 ICT
    const viTs = formatFilingCoverTimestamp('2026-12-24T18:30:00.000Z', 'vi');
    const enTs = formatFilingCoverTimestamp('2026-12-24T18:30:00.000Z', 'en');
    expect(viTs).toContain('25/12/2026');
    expect(viTs).toContain('01:30');
    expect(enTs).toContain('25/12/2026');
    expect(enTs).toContain('01:30');
    expect(formatFilingCoverTimestamp('', 'vi')).toBeNull();
    expect(formatFilingCoverTimestamp('not-a-date', 'en')).toBeNull();
  });

  it('sanitizes filenames cleanly from Vietnamese titles and hostile path characters', () => {
    const clean = buildFilingCoverFilename(
      'Hợp đồng dịch vụ ../..\\<script> Đặng Văn A',
      'LUDY-2026-0088',
      '2026-12-24T18:30:00.000Z',
    );
    expect(clean).toMatch(/^phieu-luu-ho-so-[a-z0-9-]+-2026-12-25\.html$/);
    expect(clean).not.toContain('..');
    expect(clean).not.toContain('/');
    expect(clean).not.toContain('\\');
    expect(clean).not.toContain('<');

    const fallback = buildFilingCoverFilename('!!!', null, '2026-12-25T05:00:00.000Z');
    expect(fallback).toBe('phieu-luu-ho-so-ho-so-ky-2026-12-25.html');
  });

  it('builds a deterministic model with MST extraction, QR SVG, and secret redaction', () => {
    const model = buildFilingCoverSheetModel({
      envelope: {
        ...SAMPLE_ENVELOPE,
        title: 'HĐ thuê VP https://app.ludy.vn/-/sign?token=secret123',
      },
      parties: SAMPLE_PARTIES,
      fields: SAMPLE_FIELDS,
      orgName: 'Công ty TNHH Minh Khang',
      orgTaxId: '0312345678',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      archive: {
        binderCode: 'KT-2026-Q4',
        shelfLocation: 'Tủ A2, Ngăn 3',
        keeperNote: 'Kế toán trưởng lưu bản gốc\nKèm hóa đơn GTGT',
      },
      generatedAtIso: '2026-12-25T03:00:00.000Z',
    });

    expect(model.contractTitle).toContain('[REDACTED]');
    expect(model.contractTitle).not.toContain('secret123');
    expect(model.contractCode).toBe('LUDY-2026-0088');
    expect(model.documentSha256).toBe(SAMPLE_SEALED_SHA);
    expect(model.sha256Source).toBe('sealed');
    expect(model.verifyUrl).toBe(`https://app.ludy.vn/-/sign/verify#sha256=${SAMPLE_SEALED_SHA}`);
    expect(model.qr).not.toBeNull();
    expect(model.parties).toHaveLength(2);
    expect(model.parties[0]?.taxId).toBe('0312345678');
    expect(model.parties[1]?.taxId).toBe('0109876543-001');
    expect(model.archive.binderCode).toBe('KT-2026-Q4');
    expect(model.archive.shelfLocation).toBe('Tủ A2, Ngăn 3');

    const svg = buildFilingCoverQrSvg(model.verifyUrl, 'QR "test" <svg>');
    expect(svg).not.toBeNull();
    expect(svg).toContain('<svg ');
    expect(svg).toContain('aria-label="QR &quot;test&quot; &lt;svg&gt;"');
    expect(buildFilingCoverQrSvg('', 'Empty')).toBeNull();
  });

  it('extracts MST from snake_case keys, Vietnamese-only labels, compact 13-digit MST, and roleLabel', () => {
    const model = buildFilingCoverSheetModel({
      envelope: SAMPLE_ENVELOPE,
      parties: [
        {
          id: 'p-1',
          name: 'Lê Văn C',
          roleLabel: 'Giám đốc',
          signerRole: 'signer',
          routingOrder: 1,
        },
        {
          id: 'p-2',
          name: 'Phạm Thị D',
          roleLabel: 'Kế toán trưởng',
          signerRole: 'signer',
          routingOrder: 2,
        },
        {
          id: 'p-3',
          name: 'Hoàng Văn E',
          roleLabel: 'Đại diện (MST 0312345678)',
          signerRole: 'signer',
          routingOrder: 3,
        },
      ],
      fields: [
        {
          signerId: 'p-1',
          fieldKey: 'party_a_mst',
          label: 'Tax ID',
          valueText: '0312345678001',
        },
        {
          signerId: 'p-2',
          fieldKey: 'custom_field',
          label: 'Mã số thuế',
          valueText: '0109876543',
        },
      ],
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      generatedAtIso: '2026-12-25T03:00:00.000Z',
    });

    expect(model.parties[0]?.taxId).toBe('0312345678-001');
    expect(model.parties[1]?.taxId).toBe('0109876543');
    expect(model.parties[2]?.taxId).toBe('0312345678');
    expect(model.parties[2]?.role).toBe('Đại diện');
  });

  it('caps visible parties to 1-page A4 budget and reports omitted count in HTML', () => {
    const manyParties: FilingCoverPartyInput[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      name: `Bên ký ${idx + 1}`,
      signerRole: 'signer',
      routingOrder: idx + 1,
    }));
    const model = buildFilingCoverSheetModel({
      envelope: SAMPLE_ENVELOPE,
      parties: manyParties,
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      generatedAtIso: '2026-12-25T03:00:00.000Z',
    });
    expect(model.parties).toHaveLength(FILING_COVER_MAX_PARTY_ROWS);
    expect(model.totalParties).toBe(12);
    expect(model.omittedPartiesCount).toBe(2);

    const html = buildFilingCoverSheetHtml(model);
    expect(html).toContain('Và 2 bên tham gia khác');
  });

  it('builds self-contained, script-free, XSS-escaped printable A4 HTML in VI and EN', () => {
    const modelVi = buildFilingCoverSheetModel({
      envelope: SAMPLE_ENVELOPE,
      parties: SAMPLE_PARTIES,
      fields: SAMPLE_FIELDS,
      orgName: 'Công ty <b>Minh Khang</b>',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      archive: {
        binderCode: '<script>alert(1)</script>',
        shelfLocation: '"Tủ A2" & <img src=x onerror=alert(2)>',
        keeperNote: "Lưu 'bản gốc'\nDòng 2",
      },
      generatedAtIso: '2026-12-25T03:00:00.000Z',
    });

    const htmlVi = buildFilingCoverSheetHtml(modelVi);
    expect(htmlVi).toContain('<!DOCTYPE html>');
    expect(htmlVi).toContain('<html lang="vi">');
    expect(htmlVi).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(htmlVi).toContain('Phiếu lưu hồ sơ giấy (A4)');
    expect(htmlVi).toContain(SAMPLE_SEALED_SHA);
    expect(htmlVi).toContain('0312345678');
    expect(htmlVi).toContain('0109876543-001');
    expect(htmlVi).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(htmlVi).not.toContain('<script>');
    expect(htmlVi).not.toContain('<img src=x');
    expect(htmlVi).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(htmlVi).toContain('Lưu &#39;bản gốc&#39;<br />Dòng 2');

    const modelEn = buildFilingCoverSheetModel({
      envelope: SAMPLE_ENVELOPE,
      parties: SAMPLE_PARTIES,
      fields: SAMPLE_FIELDS,
      orgName: 'Minh Khang Co., Ltd.',
      origin: 'https://app.ludy.vn',
      locale: 'en',
      generatedAtIso: '2026-12-25T03:00:00.000Z',
    });
    const htmlEn = buildFilingCoverSheetHtml(modelEn);
    expect(htmlEn).toContain('<html lang="en">');
    expect(htmlEn).toContain('Physical Filing Cover Sheet (A4)');
    expect(htmlEn).toContain('Signing parties &amp; Tax ID (MST)');
  });
});

describe('Wave 48A filingCover i18n parity & hygiene (#12779)', () => {
  it('maintains exact VI/EN key parity, zero em/en dashes, and <= 140 chars per value', () => {
    const enKeys = Object.keys(en.sign.filingCover).sort();
    const viKeys = Object.keys(vi.sign.filingCover).sort();
    expect(enKeys).toEqual(viKeys);
    expect(enKeys.length).toBeGreaterThan(20);

    for (const key of enKeys) {
      const enVal = en.sign.filingCover[key as keyof typeof en.sign.filingCover];
      const viVal = vi.sign.filingCover[key as keyof typeof vi.sign.filingCover];
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[—–]/);
      expect(viVal).not.toMatch(/[—–]/);
    }
  });
});

describe('Wave 48A FilingCoverSheetModal SSR & mounted DOM (#12779)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  it('renders nothing when closed and renders accessible A4 preview when open in VI and EN', () => {
    const closedHtml = renderWithIntl(
      <FilingCoverSheetModal
        open={false}
        onOpenChange={() => undefined}
        envelope={SAMPLE_ENVELOPE}
        parties={SAMPLE_PARTIES}
      />,
      'vi',
    );
    expect(closedHtml).toBe('');

    const openVi = renderWithIntl(
      <FilingCoverSheetModal
        open={true}
        onOpenChange={() => undefined}
        envelope={SAMPLE_ENVELOPE}
        parties={SAMPLE_PARTIES}
        fields={SAMPLE_FIELDS}
        orgName="Công ty TNHH Minh Khang"
        origin="https://app.ludy.vn"
        generatedAtIso="2026-12-25T03:00:00.000Z"
      />,
      'vi',
    );
    expect(openVi).toContain('data-testid="sign-filing-cover-modal"');
    expect(openVi).toContain('Phiếu lưu hồ sơ giấy (A4)');
    expect(openVi).toContain('LUDY-2026-0088');
    expect(openVi).toContain(SAMPLE_SEALED_SHA);
    expect(openVi).toContain('0312345678');
    expect(openVi).toContain('0109876543-001');
    expect(openVi).toContain('data-testid="sign-filing-cover-qr-svg"');
    expect(openVi).toContain('min-h-11');
    expect(openVi).toContain('[overflow-wrap:anywhere]');

    const openEn = renderWithIntl(
      <FilingCoverSheetModal
        open={true}
        onOpenChange={() => undefined}
        envelope={SAMPLE_ENVELOPE}
        parties={SAMPLE_PARTIES}
        fields={SAMPLE_FIELDS}
        orgName="Minh Khang Co., Ltd."
        origin="https://app.ludy.vn"
        generatedAtIso="2026-12-25T03:00:00.000Z"
      />,
      'en',
    );
    expect(openEn).toContain('Physical filing cover sheet (A4)');
    expect(openEn).toContain('Download HTML');
    expect(openEn).toContain('Print A4 sheet');
  });

  it('updates live preview on archive input edits and passes escaped HTML to Print and Download callbacks', async () => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    (globalThis.document.body as unknown as FakeDomNode).appendChild(container);

    const onPrintHtml = vitest.fn(() => true);
    const onDownloadHtml = vitest.fn();
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <FilingCoverSheetModal
            open={true}
            onOpenChange={() => undefined}
            envelope={SAMPLE_ENVELOPE}
            parties={SAMPLE_PARTIES}
            fields={SAMPLE_FIELDS}
            orgName="Công ty TNHH Minh Khang"
            origin="https://app.ludy.vn"
            generatedAtIso="2026-12-25T03:00:00.000Z"
            onPrintHtml={onPrintHtml}
            onDownloadHtml={onDownloadHtml}
          />
        </IntlProvider>,
      );
    });

    const binderInput = container.querySelector('[data-testid="sign-filing-cover-binder-input"]');
    const shelfInput = container.querySelector('[data-testid="sign-filing-cover-shelf-input"]');
    const keeperInput = container.querySelector('[data-testid="sign-filing-cover-keeper-input"]');

    await act(async () => {
      setInputValue(binderInput, 'KT-2026-Q4 <script>x</script>');
      setInputValue(shelfInput, 'Tủ A2 - Ngăn 3');
      setInputValue(keeperInput, 'Kế toán trưởng lưu bản gốc');
    });

    expect(container.querySelector('[data-testid="sign-filing-cover-binder-value"]')?.textContent).toBe(
      'KT-2026-Q4 <script>x</script>',
    );
    expect(container.querySelector('[data-testid="sign-filing-cover-shelf-value"]')?.textContent).toBe(
      'Tủ A2 - Ngăn 3',
    );
    expect(container.querySelector('[data-testid="sign-filing-cover-keeper-value"]')?.textContent).toBe(
      'Kế toán trưởng lưu bản gốc',
    );

    const printBtn = container.querySelector('[data-testid="sign-filing-cover-print-btn"]');
    const downloadBtn = container.querySelector('[data-testid="sign-filing-cover-download-btn"]');

    await act(async () => {
      clickNode(printBtn);
      clickNode(downloadBtn);
    });

    expect(onPrintHtml).toHaveBeenCalledTimes(1);
    const [printedHtml, printFilename] = onPrintHtml.mock.calls[0] as unknown as [string, string];
    expect(printedHtml).toContain('KT-2026-Q4 &lt;script&gt;x&lt;/script&gt;');
    expect(printedHtml).not.toContain('<script>x</script>');
    expect(printedHtml).toContain('Tủ A2 - Ngăn 3');
    expect(printedHtml).toContain('Kế toán trưởng lưu bản gốc');
    expect(printFilename).toMatch(/^phieu-luu-ho-so-.*\.html$/);

    expect(onDownloadHtml).toHaveBeenCalledTimes(1);
    const [dlFilename, dlHtml] = onDownloadHtml.mock.calls[0] as unknown as [string, string];
    expect(dlFilename).toBe(printFilename);
    expect(dlHtml).toBe(printedHtml);

    await act(async () => {
      root.unmount();
    });
  });
});
