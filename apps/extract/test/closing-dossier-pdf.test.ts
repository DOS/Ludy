// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Vietnamese monthly closing PDF dossier (#13401).
import { describe, expect, it } from 'vitest';
import { renderClosingDossierPdfData } from '../src/closing-dossier-pdf.ts';
import { extractPdfPagesText } from '../src/pdf-pages-text.ts';

const SAMPLE_INPUT = {
  period: '2026-11',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  lockedThrough: '2026-11-30',
  orgSlug: 'cong-ty-mau',
  legalEntityName: 'Công ty TNHH Thương mại & Dịch vụ Ánh Dương',
  legalEntityTaxCode: '0312345678',
  crossAudit: {
    score: 92,
    riskBand: 'low_risk',
    hardBlockers: 0,
    highCount: 0,
    mediumCount: 1,
    lowCount: 2,
  },
  findings: [
    {
      findingKey: 'vat-diff-001',
      findingCode: 'VAT_TIMING',
      disposition: 'accepted',
      explanation: 'Hóa đơn điều chỉnh đã hạch toán đúng kỳ tháng 11/2026.',
      version: 1,
    },
  ],
  receipts: [
    {
      returnKind: '01/GTGT',
      period: '2026-11',
      receiptNumber: 'BN-202611-0091',
      submittedOn: '2026-12-18',
      fileSha256: 'a'.repeat(64),
    },
  ],
  archiveHashes: [
    { label: 'Gói lưu trữ WORM (manifest)', sha256: 'b'.repeat(64) },
    { label: 'Vân tay sổ kế toán (ledger)', sha256: 'c'.repeat(64) },
  ],
  payloadSha256: 'd'.repeat(64),
};

describe('renderClosingDossierPdfData', () => {
  it('produces byte-identical PDF output and SHA-256 checksum across repeated renders', async () => {
    const first = await renderClosingDossierPdfData(SAMPLE_INPUT);
    const second = await renderClosingDossierPdfData(SAMPLE_INPUT);

    expect(first.sha256).toBe(second.sha256);
    expect(first.pdfBase64).toBe(second.pdfBase64);
    expect(first.bytes).toBe(second.bytes);
    expect(first.pageCount).toBeGreaterThanOrEqual(1);
  });

  it('renders crisp Vietnamese diacritics with bundled Be Vietnam Pro font', async () => {
    const rendered = await renderClosingDossierPdfData(SAMPLE_INPUT);
    const bytes = new Uint8Array(Buffer.from(rendered.pdfBase64, 'base64'));
    const extracted = await extractPdfPagesText(bytes);
    const text = extracted.pages.map((p) => p.text).join('\n');

    expect(text).toContain('BÁO CÁO KHÓA KỲ THÁNG');
    expect(text).toContain('Công ty TNHH Thương mại & Dịch vụ Ánh Dương');
    expect(text).toContain('0312345678');
    expect(text).toContain('BN-202611-0091');
    expect(text).toContain('Hóa đơn điều chỉnh');
  });

  it('distinguishes missing explanations from no findings when audit issues or hard blockers exist', async () => {
    const withBlocker = await renderClosingDossierPdfData({
      ...SAMPLE_INPUT,
      crossAudit: { ...SAMPLE_INPUT.crossAudit, hardBlockers: 2, highCount: 1 },
      findings: [],
    });
    const blockerText = (await extractPdfPagesText(new Uint8Array(Buffer.from(withBlocker.pdfBase64, 'base64')))).pages
      .map((p) => p.text)
      .join('\n');
    expect(blockerText).toContain('Chưa có giải trình hợp lệ');
    expect(blockerText).toContain('cảnh báo chặn');
    expect(blockerText).not.toContain('Không có phát hiện nào cần giải trình');

    const withWarning = await renderClosingDossierPdfData({
      ...SAMPLE_INPUT,
      crossAudit: { ...SAMPLE_INPUT.crossAudit, hardBlockers: 0, highCount: 1, mediumCount: 0, lowCount: 0 },
      findings: [],
    });
    const warningText = (await extractPdfPagesText(new Uint8Array(Buffer.from(withWarning.pdfBase64, 'base64')))).pages
      .map((p) => p.text)
      .join('\n');
    expect(warningText).toContain('Chưa có giải trình hợp lệ');

    const clean = await renderClosingDossierPdfData({
      ...SAMPLE_INPUT,
      crossAudit: { ...SAMPLE_INPUT.crossAudit, hardBlockers: 0, highCount: 0, mediumCount: 0, lowCount: 0 },
      findings: [],
    });
    const cleanText = (await extractPdfPagesText(new Uint8Array(Buffer.from(clean.pdfBase64, 'base64')))).pages
      .map((p) => p.text)
      .join('\n');
    expect(cleanText).toContain('Không có phát hiện nào cần giải trình trong kỳ này.');
  });

  it('renders full 2000-character explanations without truncation', async () => {
    const tailMarker = 'KET_LUAN_CUOI_2000_KY_TU';
    const explanation = `${'Giải trình chi tiết chứng từ hợp lệ. '.repeat(53)}${tailMarker}`.slice(0, 2000);
    const fullText = `${explanation.slice(0, 2000 - tailMarker.length)}${tailMarker}`;
    expect(fullText.length).toBe(2000);
    const rendered = await renderClosingDossierPdfData({
      ...SAMPLE_INPUT,
      findings: [
        {
          findingKey: 'vat-diff-full',
          findingCode: 'VAT_TIMING',
          disposition: 'explained',
          explanation: fullText,
          version: 1,
        },
      ],
    });
    const extracted = (await extractPdfPagesText(new Uint8Array(Buffer.from(rendered.pdfBase64, 'base64')))).pages
      .map((p) => p.text)
      .join('\n');
    expect(extracted).toContain(tailMarker);
  });
});
