// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 47C (Slice 156, #12732):
// Envelope Audit Timeline Actor Filter & Printable/CSV Export.
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import {
  AUDIT_TIMELINE_ACTOR_FILTERS,
  AuditTimelineExport,
  auditTimelineCsvFilename,
  auditTimelinePrintFilename,
  buildAuditTimelineCsv,
  buildAuditTimelinePrintHtml,
  classifyAuditEventActor,
  computeAuditActorCounts,
  extractAuditEventMetadata,
  filterAuditEventsByActor,
  type SignAuditExportEvent,
} from '../src/components/sign/audit-timeline-export.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_SOURCE_SHA = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
const SAMPLE_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';

const SAMPLE_EVENTS: readonly SignAuditExportEvent[] = [
  {
    id: 'ev-1',
    seq: 1,
    eventType: 'envelope_sent',
    actorType: 'user',
    actorLabel: 'Nguyễn Văn An',
    occurredAt: '2026-12-20T02:15:00.000Z',
    documentSha256: SAMPLE_SOURCE_SHA,
    eventHash: '1000000000000000000000000000000000000000000000000000000000000001',
    payload: { channel: 'email', ipAddress: '203.113.152.10' },
  },
  {
    id: 'ev-2',
    seq: 2,
    eventType: 'signer_otp_verified',
    actorType: 'signer',
    actorLabel: 'Trần Thị Bình',
    occurredAt: '2026-12-20T03:00:00.000Z',
    documentSha256: SAMPLE_SOURCE_SHA,
    eventHash: '2000000000000000000000000000000000000000000000000000000000000002',
    payload: { otpChannel: 'zalo_oa', ipHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' },
  },
  {
    id: 'ev-3',
    seq: 3,
    eventType: 'signer_signed',
    actorType: 'signer',
    actorLabel: 'Trần Thị Bình',
    occurredAt: '2026-12-20T03:05:00.000Z',
    hostUserId: 'host-01',
    documentSha256: SAMPLE_SOURCE_SHA,
    eventHash: '3000000000000000000000000000000000000000000000000000000000000003',
    payload: { ip: '14.232.180.44' },
  },
  {
    id: 'ev-4',
    seq: 4,
    eventType: 'ca_completed',
    actorType: 'system',
    actorLabel: 'VNPT SmartCA',
    occurredAt: '2026-12-20T03:06:00.000Z',
    documentSha256: SAMPLE_SEALED_SHA,
    eventHash: '4000000000000000000000000000000000000000000000000000000000000004',
    payload: { caProvider: 'vnpt_smartca' },
  },
  {
    id: 'ev-5',
    seq: 5,
    eventType: 'envelope_sealed',
    actorType: 'system',
    actorLabel: null,
    occurredAt: '2026-12-20T03:07:00.000Z',
    documentSha256: SAMPLE_SEALED_SHA,
    eventHash: '5000000000000000000000000000000000000000000000000000000000000005',
    payload: null,
  },
];

describe('Wave 47C audit-timeline-export pure helpers (#12732)', () => {
  it('classifies actor groups deterministically and sums counts to total', () => {
    expect(classifyAuditEventActor({ actorType: 'user', eventType: 'envelope_sent' })).toBe('sender');
    expect(classifyAuditEventActor({ actorType: 'signer', eventType: 'signer_signed' })).toBe('signer');
    expect(classifyAuditEventActor({ actorType: 'system', eventType: 'envelope_sealed' })).toBe('system_ca');
    expect(classifyAuditEventActor({ actorType: 'ai', eventType: 'signer_auto_reminded' })).toBe('system_ca');
    expect(classifyAuditEventActor({ actorType: 'user', eventType: 'ca_completed' })).toBe('system_ca');

    const counts = computeAuditActorCounts(SAMPLE_EVENTS);
    expect(counts).toEqual({
      all: 5,
      sender: 1,
      signer: 2,
      system_ca: 2,
    });
    expect(counts.sender + counts.signer + counts.system_ca).toBe(counts.all);
  });

  it('filters events by actor without mutating input array', () => {
    const senders = filterAuditEventsByActor(SAMPLE_EVENTS, 'sender');
    const signers = filterAuditEventsByActor(SAMPLE_EVENTS, 'signer');
    const systemCa = filterAuditEventsByActor(SAMPLE_EVENTS, 'system_ca');
    const all = filterAuditEventsByActor(SAMPLE_EVENTS, 'all');

    expect(senders.map((e) => e.id)).toEqual(['ev-1']);
    expect(signers.map((e) => e.id)).toEqual(['ev-2', 'ev-3']);
    expect(systemCa.map((e) => e.id)).toEqual(['ev-4', 'ev-5']);
    expect(all).toHaveLength(5);
    expect(all).not.toBe(SAMPLE_EVENTS);
  });

  it('extracts safe IP/channel metadata and redacts accidental secrets or tokens', () => {
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[0]!, 'vi')).toEqual({
      ip: '203.113.152.10',
      channel: 'email',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[1]!, 'vi')).toEqual({
      ip: 'sha256:abcdef123456',
      channel: 'zalo_oa',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[2]!, 'vi')).toEqual({
      ip: '14.232.180.44',
      channel: 'Ký tại quầy',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[2]!, 'en')).toEqual({
      ip: '14.232.180.44',
      channel: 'In-person',
    });

    const tainted = extractAuditEventMetadata(
      {
        payload: {
          channel: 'Bearer super-secret-token-12345',
          ipAddress: 'otp=123456',
          secret: 'should-never-appear',
        },
      },
      'en',
    );
    expect(tainted.channel).not.toContain('super-secret-token-12345');
    expect(tainted.ip).not.toContain('123456');
  });

  it('builds formula-safe UTF-8 BOM CSV with CRLF and neutralizes formula injection', () => {
    const formulaEvent: SignAuditExportEvent = {
      id: 'ev-formula',
      seq: 9,
      eventType: 'signer_signed',
      actorType: 'signer',
      actorLabel: '=cmd|" /C calc"!A0',
      occurredAt: '2026-12-20T04:00:00.000Z',
      documentSha256: SAMPLE_SEALED_SHA,
      eventHash: '9000000000000000000000000000000000000000000000000000000000000009',
      payload: { channel: '+SUM(A1:A2)', ipAddress: '@evil,host' },
    };

    const csv = buildAuditTimelineCsv({
      events: [...SAMPLE_EVENTS, formulaEvent],
      locale: 'vi',
      actorFilter: 'signer',
      sourceSha256: SAMPLE_SOURCE_SHA,
      sealedSha256: SAMPLE_SEALED_SHA,
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('STT,Thời gian (giờ VN),Sự kiện,Nhóm tác nhân');
    expect(csv).toContain("'=cmd|");
    expect(csv).toContain("'+SUM(A1:A2)");
    expect(csv).toContain("\"'@evil,host\"");
    expect(csv).toContain(SAMPLE_SEALED_SHA);
    expect(csv).not.toContain('envelope_sent');
  });

  it('builds clean XSS-safe 1-page printable audit HTML with SHA-256 hashes and zero em dashes', () => {
    const html = buildAuditTimelinePrintHtml({
      envelopeTitle: '<script>alert(1)</script> Hợp đồng dịch vụ',
      envelopeStatus: 'completed',
      certificateCode: 'CS-2026-0999',
      sourceSha256: SAMPLE_SOURCE_SHA,
      sealedSha256: SAMPLE_SEALED_SHA,
      events: SAMPLE_EVENTS,
      actorFilter: 'all',
      locale: 'vi',
      generatedAtLabel: '20/12/2026 10:30',
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="vi">');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('CS-2026-0999');
    expect(html).toContain(SAMPLE_SOURCE_SHA);
    expect(html).toContain(SAMPLE_SEALED_SHA);
    expect(html).toContain('203.113.152.10');
    expect(html).toContain('vnpt_smartca');
    expect(html).not.toContain('\u2014');
  });

  it('builds deterministic ASCII-safe CSV and HTML filenames', () => {
    expect(auditTimelineCsvFilename('Hợp đồng ĐK 01/2026', 'signer', '2026-12-25')).toBe(
      'ludy-audit-timeline-hop-dong-dk-01-2026-signer-2026-12-25.csv',
    );
    expect(auditTimelinePrintFilename('Service Agreement', 'system_ca', '2026-12-25')).toBe(
      'ludy-audit-timeline-service-agreement-system_ca-2026-12-25.html',
    );
  });

  it('maintains EN/VI i18n parity and copy-ratchet <= 140 chars with zero em dashes', () => {
    const enEvidence = en.sign.evidence;
    const viEvidence = vi.sign.evidence;
    expect(Object.keys(enEvidence.actorFilters).sort()).toEqual(
      Object.keys(viEvidence.actorFilters).sort(),
    );

    const keysToCheck = [
      'actorFilterLabel',
      'actorFilterEmpty',
      'actorResetFilter',
      'exportCsvButton',
      'exportPrintButton',
      'exportCsvDone',
      'exportPrintOpened',
      'exportPrintDownloaded',
    ] as const;

    for (const key of keysToCheck) {
      expect(typeof enEvidence[key]).toBe('string');
      expect(typeof viEvidence[key]).toBe('string');
      expect(enEvidence[key].length).toBeLessThanOrEqual(140);
      expect(viEvidence[key].length).toBeLessThanOrEqual(140);
      expect(enEvidence[key]).not.toContain('\u2014');
      expect(viEvidence[key]).not.toContain('\u2014');
    }

    for (const filterKey of AUDIT_TIMELINE_ACTOR_FILTERS) {
      expect(enEvidence.actorFilters[filterKey].length).toBeLessThanOrEqual(140);
      expect(viEvidence.actorFilters[filterKey].length).toBeLessThanOrEqual(140);
    }
  });
});

describe('Wave 47C AuditTimelineExport SSR & DOM interactions (#12732)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('renders nothing when events array is empty', () => {
    const html = renderWithIntl(
      <AuditTimelineExport envelopeTitle="Hợp đồng trống" events={[]} />,
      'vi',
    );
    expect(html).toBe('');
  });

  it('renders all 4 actor filter pills with min-h-11 targets and export buttons in SSR', () => {
    const html = renderWithIntl(
      <AuditTimelineExport
        envelopeTitle="Hợp đồng thuê mặt bằng"
        envelopeStatus="completed"
        certificateCode="CS-2026-0123"
        sourceSha256={SAMPLE_SOURCE_SHA}
        sealedSha256={SAMPLE_SEALED_SHA}
        events={SAMPLE_EVENTS}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-audit-timeline-export"');
    expect(html).toContain('Tất cả');
    expect(html).toContain('Người gửi');
    expect(html).toContain('Người ký');
    expect(html).toContain('Hệ thống / CA');
    expect(html).toContain('Xuất CSV');
    expect(html).toContain('In bản kiểm toán');
    expect(html).toContain('min-h-11');
  });

  it('filters visible events by actor, resets empty actor filter, and triggers CSV/print callbacks', () => {
    if (typeof document === 'undefined') return;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onDownloadCsv = vitest.fn();
    const onPrintHtml = vitest.fn(() => true);
    const senderOnlyEvents = SAMPLE_EVENTS.filter((e) => e.actorType === 'user');

    act(() => {
      root?.render(
        createElement(
          IntlProvider,
          { locale: 'vi', messages: catalog('vi') },
          createElement(AuditTimelineExport, {
            envelopeTitle: 'Hợp đồng dịch vụ 2026',
            envelopeStatus: 'completed',
            certificateCode: 'CS-2026-0555',
            sourceSha256: SAMPLE_SOURCE_SHA,
            sealedSha256: SAMPLE_SEALED_SHA,
            events: senderOnlyEvents,
            onDownloadCsv,
            onPrintHtml,
          }),
        ),
      );
    });

    // Click Signer pill -> 0 matching events -> empty state with reset button
    const signerPill = container.querySelector('[data-testid="sign-audit-actor-pill-signer"]');
    expect(signerPill).not.toBeNull();
    act(() => {
      signerPill?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.querySelector('[data-testid="sign-audit-actor-empty"]')).not.toBeNull();
    expect(signerPill?.getAttribute('aria-pressed')).toBe('true');

    // Reset filter back to All
    const resetBtn = container.querySelector('[data-testid="sign-audit-actor-reset-btn"]');
    act(() => {
      resetBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="sign-audit-actor-empty"]')).toBeNull();
    expect(container.querySelector('[data-testid="sign-audit-timeline-panel"]')).not.toBeNull();

    // Trigger 1-click CSV export
    const csvBtn = container.querySelector('[data-testid="sign-audit-export-csv-btn"]');
    act(() => {
      csvBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDownloadCsv).toHaveBeenCalledTimes(1);
    const [csvFilename, csvContent] = onDownloadCsv.mock.calls[0] as [string, string];
    expect(csvFilename).toMatch(/^ludy-audit-timeline-.*\.csv$/);
    expect(csvContent.startsWith('\uFEFF')).toBe(true);
    expect(csvContent).toContain('203.113.152.10');

    // Trigger 1-click Printable export
    const printBtn = container.querySelector('[data-testid="sign-audit-export-print-btn"]');
    act(() => {
      printBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onPrintHtml).toHaveBeenCalledTimes(1);
    const [printHtml, printFilename] = onPrintHtml.mock.calls[0] as [string, string];
    expect(printFilename).toMatch(/^ludy-audit-timeline-.*\.html$/);
    expect(printHtml).toContain('CS-2026-0555');
    expect(printHtml).toContain(SAMPLE_SEALED_SHA);
  });
});
