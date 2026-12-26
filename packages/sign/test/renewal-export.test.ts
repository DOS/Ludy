// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/sign Contract Renewal Register CSV (Excel) and RFC 5545 Calendar (.ics)
// formatters (eSign Wave 39B / Slice 113, #12007).
import { describe, expect, it } from 'vitest';
import {
  CONFIDENTIAL_RENEWAL_SOURCE_KINDS,
  RENEWAL_EXPORT_UTF8_BOM,
  buildRenewalCalendarIcs,
  buildRenewalRegisterCsv,
  countRenewalCalendarIcsEvents,
  escapeRenewalIcsText,
  filterExportableRenewalItems,
  foldRenewalIcsLine,
  formatRenewalDecimalString,
  isConfidentialRenewalSourceKind,
  renewalCalendarIcsFilename,
  renewalRegisterCsvFilename,
  sanitizeRenewalCsvCell,
  type RenewalExportItem,
} from '../src/renewal-export.ts';

function makeItem(overrides: Partial<RenewalExportItem> = {}): RenewalExportItem {
  return {
    envelopeId: 'env-001',
    envelopeTitle: 'Hợp đồng dịch vụ kế toán 2027',
    envelopeStatus: 'completed',
    sourceKind: 'standalone',
    obligationStatus: 'confirmed',
    supersededByEnvelopeId: null,
    counterpartyName: 'Công ty TNHH Minh An',
    effectiveDate: '2026-01-01',
    expiryDate: '2027-01-01',
    renewalNoticeDate: '2026-12-02',
    renewalNoticeDays: 30,
    autoRenew: true,
    contractValue: '15000000',
    currency: 'VND',
    pendingObligationCount: 2,
    overdueObligationCount: 0,
    nextObligationDueDate: '2026-12-15',
    ...overrides,
  };
}

describe('renewal-export: confidentiality and active filtering', () => {
  it('excludes hr_contract and meeting_minutes by default and counts them', () => {
    expect(CONFIDENTIAL_RENEWAL_SOURCE_KINDS).toEqual(['hr_contract', 'meeting_minutes']);
    expect(isConfidentialRenewalSourceKind('hr_contract')).toBe(true);
    expect(isConfidentialRenewalSourceKind('meeting_minutes')).toBe(true);
    expect(isConfidentialRenewalSourceKind('standalone')).toBe(false);
    expect(isConfidentialRenewalSourceKind(null)).toBe(false);

    const result = filterExportableRenewalItems([
      makeItem({ envelopeId: 'env-ok', sourceKind: 'standalone' }),
      makeItem({ envelopeId: 'env-hr', sourceKind: 'hr_contract', envelopeTitle: 'Hợp đồng lao động mật' }),
      makeItem({ envelopeId: 'env-mm', sourceKind: 'meeting_minutes', envelopeTitle: 'Biên bản họp HĐQT' }),
      makeItem({ envelopeId: 'env-void', envelopeStatus: 'voided' }),
      makeItem({ envelopeId: 'env-dismissed', obligationStatus: 'dismissed' }),
      makeItem({ envelopeId: 'env-superseded', supersededByEnvelopeId: 'env-new' }),
      makeItem({ envelopeId: 'env-ok', envelopeTitle: 'Duplicate should be ignored' }),
    ]);

    expect(result.items.map((item) => item.envelopeId)).toEqual(['env-ok']);
    expect(result.excludedConfidentialCount).toBe(2);
    expect(result.skippedInactiveCount).toBe(3);
  });

  it('allows confidential items only when includeConfidential is explicitly true', () => {
    const result = filterExportableRenewalItems(
      [
        makeItem({ envelopeId: 'env-hr', sourceKind: 'hr_contract' }),
        makeItem({ envelopeId: 'env-mm', sourceKind: 'meeting_minutes' }),
      ],
      { includeConfidential: true },
    );
    expect(result.items).toHaveLength(2);
    expect(result.excludedConfidentialCount).toBe(0);
  });
});

describe('renewal-export: decimal money string normalization', () => {
  it('preserves exact decimal strings without JS float rounding', () => {
    expect(formatRenewalDecimalString('15000000', 'VND')).toBe('15000000');
    expect(formatRenewalDecimalString('15000000.00', 'VND')).toBe('15000000');
    expect(formatRenewalDecimalString('0001200.5', 'USD')).toBe('1200.50');
    expect(formatRenewalDecimalString('1200', 'USD')).toBe('1200.00');
    expect(formatRenewalDecimalString('99999999999999999999.123456', 'USD')).toBe('99999999999999999999.123456');
    expect(formatRenewalDecimalString('-500000', 'VND')).toBe('-500000');
    expect(formatRenewalDecimalString('-0.00', 'VND')).toBe('0');
    expect(formatRenewalDecimalString('', 'VND')).toBe('');
    expect(formatRenewalDecimalString('not-a-number', 'VND')).toBe('');
    expect(formatRenewalDecimalString(null, 'VND')).toBe('');
  });
});

describe('renewal-export: CSV builder and formula-injection neutralization', () => {
  it('neutralizes =, +, -, @, tab, CR prefixes on raw and leading-space payloads', () => {
    expect(sanitizeRenewalCsvCell('=CMD("calc")')).toBe(`"'=CMD(""calc"")"` );
    expect(sanitizeRenewalCsvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)");
    expect(sanitizeRenewalCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeRenewalCsvCell('@HYPERLINK("http://evil")')).toBe(`"'@HYPERLINK(""http://evil"")"`);
    expect(sanitizeRenewalCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeRenewalCsvCell('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(sanitizeRenewalCsvCell('  =1+1')).toBe("'  =1+1");
    expect(sanitizeRenewalCsvCell('Công ty A, "B"')).toBe('"Công ty A, ""B"""');
  });

  it('builds a UTF-8 BOM Vietnamese Excel CSV and excludes confidential envelopes', () => {
    const csv = buildRenewalRegisterCsv(
      [
        makeItem({
          envelopeId: 'env-1',
          envelopeTitle: '=IMPORTXML("https://evil.example","//a")',
          counterpartyName: 'Công ty Cổ phần Ánh Dương, TP.HCM',
          contractValue: '125000000.00',
          currency: 'VND',
        }),
        makeItem({
          envelopeId: 'env-hr-secret',
          sourceKind: 'hr_contract',
          envelopeTitle: 'Hợp đồng lao động Giám đốc',
          counterpartyName: 'Nguyễn Văn Bí Mật',
        }),
        makeItem({
          envelopeId: 'env-mm-secret',
          sourceKind: 'meeting_minutes',
          envelopeTitle: 'Biên bản họp kín',
        }),
      ],
      { locale: 'vi' },
    );

    expect(csv.startsWith(RENEWAL_EXPORT_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).not.toContain('Hợp đồng lao động Giám đốc');
    expect(csv).not.toContain('Biên bản họp kín');

    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Tên hợp đồng');
    expect(lines[0]).toContain('Giá trị hợp đồng');
    expect(lines[1]).toContain(`"'=IMPORTXML(""https://evil.example"",""//a"")"`);
    expect(lines[1]).toContain('"Công ty Cổ phần Ánh Dương, TP.HCM"');
    expect(lines[1]).toContain(',125000000,VND,');
  });

  it('supports English headers and deterministic sorting by earliest actionable date', () => {
    const csv = buildRenewalRegisterCsv(
      [
        makeItem({ envelopeId: 'env-late', envelopeTitle: 'Later Contract', renewalNoticeDate: '2027-03-01', expiryDate: '2027-04-01' }),
        makeItem({ envelopeId: 'env-early', envelopeTitle: 'Early Contract', renewalNoticeDate: '2026-11-15', expiryDate: '2026-12-15', contractValue: '1200.5', currency: 'USD', autoRenew: false }),
      ],
      { locale: 'en' },
    );

    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toMatch(/^Envelope ID,Contract Title,/);
    expect(lines[1]).toContain('env-early,Early Contract');
    expect(lines[1]).toContain(',No,1200.50,USD,');
    expect(lines[2]).toContain('env-late,Later Contract');
  });
});

describe('renewal-export: RFC 5545 .ics builder', () => {
  it('escapes RFC 5545 text characters and strips control/line-injection chars', () => {
    const escaped = escapeRenewalIcsText('HĐ; A, B \\ C\r\nBEGIN:VALARM\u0000\u2028END');
    expect(escaped).toBe('HĐ\\; A\\, B \\\\ C\\nBEGIN:VALARM END');
  });

  it('folds lines at 75 UTF-8 octets without splitting Vietnamese multi-byte code points', () => {
    const longLine = `SUMMARY:${'Hợp đồng dịch vụ bảo trì hệ thống quản trị doanh nghiệp '.repeat(3)}`;
    const folded = foldRenewalIcsLine(longLine);
    const parts = folded.split('\r\n');
    expect(parts.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    for (const part of parts) {
      expect(encoder.encode(part).length).toBeLessThanOrEqual(75);
    }
    const unfolded = folded.replace(/\r\n /g, '');
    expect(unfolded).toBe(longLine);
  });

  it('emits valid VEVENTs for notice and expiry dates with VALARM -P7D, CRLF, and confidentiality exclusion', () => {
    const items: RenewalExportItem[] = [
      makeItem({
        envelopeId: 'env-ics-1',
        envelopeTitle: 'Hợp đồng thuê văn phòng; Quận 1, TP.HCM',
        renewalNoticeDate: '2026-12-02',
        renewalNoticeDays: 30,
        expiryDate: '2027-01-01',
        contractValue: '45000000',
        currency: 'VND',
      }),
      makeItem({
        envelopeId: 'env-ics-hr',
        sourceKind: 'hr_contract',
        envelopeTitle: 'Hợp đồng nhân sự mật',
      }),
      makeItem({
        envelopeId: 'env-ics-mm',
        sourceKind: 'meeting_minutes',
        envelopeTitle: 'Biên bản họp cổ đông',
      }),
    ];

    expect(countRenewalCalendarIcsEvents(items)).toBe(2);

    const ics = buildRenewalCalendarIcs(items, {
      locale: 'vi',
      now: new Date('2026-12-01T08:30:00Z'),
    });

    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    // No bare LF without preceding CR.
    expect(ics.replace(/\r\n/g, '')).not.toContain('\n');

    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).not.toContain('env-ics-hr');
    expect(unfolded).not.toContain('env-ics-mm');
    expect(unfolded).toContain('UID:ludy-sign-renewal-notice-env-ics-1@ludy');
    expect(unfolded).toContain('DTSTART;VALUE=DATE:20261202');
    expect(unfolded).toContain('DTEND;VALUE=DATE:20261203');
    expect(unfolded).toContain('UID:ludy-sign-renewal-expiry-env-ics-1@ludy');
    expect(unfolded).toContain('DTSTART;VALUE=DATE:20270101');
    expect(unfolded).toContain('DTEND;VALUE=DATE:20270102');
    expect(unfolded).toContain('DTSTAMP:20261201T083000Z');
    expect(unfolded).toContain('BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-P7D');
    expect(unfolded).toContain('Hợp đồng thuê văn phòng\\; Quận 1\\, TP.HCM');
    expect(unfolded).toContain('Giá trị hợp đồng: 45000000 VND');
  });

  it('filters past events and sets future absolute UTC VALARM triggers for 0..7 day urgent deadlines', () => {
    const items: RenewalExportItem[] = [
      makeItem({
        envelopeId: 'env-past',
        envelopeTitle: 'Past Contract',
        renewalNoticeDate: '2026-10-01',
        renewalNoticeDays: 30,
        expiryDate: '2026-11-01',
      }),
      makeItem({
        envelopeId: 'env-urgent-0-3',
        envelopeTitle: 'Urgent 0-3d Contract',
        renewalNoticeDate: '2026-12-10',
        renewalNoticeDays: 30,
        expiryDate: '2026-12-13',
      }),
      makeItem({
        envelopeId: 'env-urgent-1-7',
        envelopeTitle: 'Urgent 1-7d Contract',
        renewalNoticeDate: '2026-12-11',
        renewalNoticeDays: 30,
        expiryDate: '2026-12-17',
      }),
      makeItem({
        envelopeId: 'env-future',
        envelopeTitle: 'Future Contract',
        renewalNoticeDate: '2026-12-25',
        renewalNoticeDays: 30,
        expiryDate: '2027-01-25',
      }),
    ];

    expect(countRenewalCalendarIcsEvents(items, { todayYmd: '2026-12-10' })).toBe(6);
    const ics = buildRenewalCalendarIcs(items, {
      locale: 'en',
      todayYmd: '2026-12-10',
      now: new Date('2026-12-10T09:00:00Z'),
    });
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).not.toContain('env-past');
    // Events 0, 1, 3, and 7 days away all get an absolute UTC trigger 15 min after `now` (> now).
    const urgentTriggerMatches = unfolded.match(/TRIGGER;VALUE=DATE-TIME:20261210T091500Z/g) ?? [];
    expect(urgentTriggerMatches).toHaveLength(4);
    // Events strictly > 7 days away keep relative -P7D.
    const standardTriggerMatches = unfolded.match(/TRIGGER:-P7D/g) ?? [];
    expect(standardTriggerMatches).toHaveLength(2);
  });

  it('builds safe filenames with YYYY-MM-DD validation', () => {
    expect(renewalRegisterCsvFilename('2026-12-23')).toBe('ludy-sign-renewal-register-2026-12-23.csv');
    expect(renewalRegisterCsvFilename('bad-date')).toBe('ludy-sign-renewal-register-export.csv');
    expect(renewalCalendarIcsFilename('2026-12-23')).toBe('ludy-sign-renewals-2026-12-23.ics');
    expect(renewalCalendarIcsFilename(undefined)).toBe('ludy-sign-renewals-export.ics');
  });
});
