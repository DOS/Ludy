// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 47C (Slice 156, #12732):
// Envelope Audit Timeline Actor Filter & Printable/CSV Export.
import { act, type ReactNode } from 'react';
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
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function dispatchClick(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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
    payload: { deliveryChannel: 'email' },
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
    payload: { otpId: 'otp-1', attempts: 1, otpChannel: 'zalo_oa' },
  },
  {
    id: 'ev-3',
    seq: 3,
    eventType: 'in_person_signed',
    actorType: 'signer',
    actorLabel: 'Trần Thị Bình',
    occurredAt: '2026-12-20T03:05:00.000Z',
    hostUserId: 'host-01',
    documentSha256: SAMPLE_SOURCE_SHA,
    eventHash: '3000000000000000000000000000000000000000000000000000000000000003',
    payload: {},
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
    expect(classifyAuditEventActor({ actorType: 'member', eventType: 'envelope_created' })).toBe('sender');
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

  it('extracts safe channel/provider metadata and redacts accidental secrets or tokens', () => {
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[0]!, 'vi')).toEqual({
      channel: 'email',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[1]!, 'vi')).toEqual({
      channel: 'zalo_oa',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[2]!, 'vi')).toEqual({
      channel: 'Ký tại quầy',
    });
    expect(extractAuditEventMetadata(SAMPLE_EVENTS[2]!, 'en')).toEqual({
      channel: 'In-person',
    });

    const tainted = extractAuditEventMetadata(
      {
        payload: {
          channel: 'Bearer super-secret-token-12345',
          secret: 'should-never-appear',
        },
      },
      'en',
    );
    expect(tainted.channel).not.toContain('super-secret-token-12345');
  });

  it('builds formula-safe UTF-8 BOM CSV with CRLF, ICT timestamps, and formula neutralization', () => {
    const formulaEvent: SignAuditExportEvent = {
      id: 'ev-formula',
      seq: 9,
      eventType: 'signer_signed',
      actorType: 'signer',
      actorLabel: '=cmd|" /C calc"!A0',
      occurredAt: '2026-12-20T04:00:00.000Z',
      documentSha256: SAMPLE_SEALED_SHA,
      eventHash: '9000000000000000000000000000000000000000000000000000000000000009',
      payload: { channel: '+SUM(A1:A2),@evil' },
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
    expect(csv).toContain('11:00');
    expect(csv).toContain("'=cmd|");
    expect(csv).toContain("\"'+" + 'SUM(A1:A2),@evil"');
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
    expect(html).toContain('zalo_oa');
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

describe('Wave 47C AuditTimelineExport SSR & mounted DOM interactions (#12732)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
    vitest.useRealTimers();
    vitest.restoreAllMocks();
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

  it('filters by actor, resets empty filter, preserves ICT timestamps in exports, and labels filtered summary copy', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onDownloadCsv = vitest.fn((_filename: string, _csv: string) => {});
    const onPrintHtml = vitest.fn((_html: string, _filename: string) => true);
    const onCopyText = vitest.fn(async (_text: string) => true);
    // Custom UI formatter simulating a non-ICT browser timezone; exports must ignore it and use ICT.
    const customUiTimestamp = (_iso: string) => 'CUSTOM-BROWSER-TZ';

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AuditTimelineExport
            envelopeTitle="Hợp đồng dịch vụ 2026"
            envelopeStatus="completed"
            certificateCode="CS-2026-0555"
            sourceSha256={SAMPLE_SOURCE_SHA}
            sealedSha256={SAMPLE_SEALED_SHA}
            events={SAMPLE_EVENTS}
            formatTimestamp={customUiTimestamp}
            onCopyText={onCopyText}
            onDownloadCsv={onDownloadCsv}
            onPrintHtml={onPrintHtml}
          />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'sign-audit-actor-count-all')?.textContent).toBe('5');
    expect(byTestId(container, 'sign-audit-actor-count-sender')?.textContent).toBe('1');
    expect(byTestId(container, 'sign-audit-actor-count-signer')?.textContent).toBe('2');
    expect(byTestId(container, 'sign-audit-actor-count-system_ca')?.textContent).toBe('2');

    // Click Signer pill -> filters to 2 signer events
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-actor-pill-signer'));
    });
    expect(byTestId(container, 'sign-audit-actor-pill-signer')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'sign-audit-event-row-2')).not.toBeNull();
    expect(byTestId(container, 'sign-audit-event-row-1')).toBeNull();

    // Copy summary while actor filter is active -> must disclose actor filter & shown/total count
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-copy-summary-btn'));
    });
    expect(onCopyText).toHaveBeenCalledTimes(1);
    const copiedSummary = onCopyText.mock.calls[0]?.[0] ?? '';
    expect(copiedSummary).toContain('Bộ lọc tác nhân: Người ký (2/5 sự kiện)');

    // 1-click CSV export -> uses ICT (10:00 for 03:00Z), NOT CUSTOM-BROWSER-TZ
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-export-csv-btn'));
    });
    expect(onDownloadCsv).toHaveBeenCalledTimes(1);
    const csvFilename = onDownloadCsv.mock.calls[0]?.[0] ?? '';
    const csvContent = onDownloadCsv.mock.calls[0]?.[1] ?? '';
    expect(csvFilename).toMatch(/^ludy-audit-timeline-.*-signer-.*\.csv$/);
    expect(csvContent.startsWith('\uFEFF')).toBe(true);
    expect(csvContent).toContain('10:00');
    expect(csvContent).not.toContain('CUSTOM-BROWSER-TZ');
    expect(csvContent).toContain('zalo_oa');

    // 1-click Print export -> uses ICT (10:00 for 03:00Z), NOT CUSTOM-BROWSER-TZ
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-export-print-btn'));
    });
    expect(onPrintHtml).toHaveBeenCalledTimes(1);
    const printHtml = onPrintHtml.mock.calls[0]?.[0] ?? '';
    const printFilename = onPrintHtml.mock.calls[0]?.[1] ?? '';
    expect(printFilename).toMatch(/^ludy-audit-timeline-.*-signer-.*\.html$/);
    expect(printHtml).toContain('CS-2026-0555');
    expect(printHtml).toContain(SAMPLE_SEALED_SHA);
    expect(printHtml).toContain('10:00');
    expect(printHtml).not.toContain('CUSTOM-BROWSER-TZ');

    // Select a category with 0 signer events (payment_seal) -> CSV & Print must also respect category filter
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-filter-chip-payment_seal'));
    });
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-export-csv-btn'));
    });
    const emptyCatCsv = onDownloadCsv.mock.calls[1]?.[1] ?? '';
    expect(emptyCatCsv).not.toContain('signer_otp_verified');
    expect(emptyCatCsv).not.toContain('in_person_signed');
  });

  it('shows empty actor state and resets back to all actors on button click', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const senderOnlyEvents = SAMPLE_EVENTS.filter((e) => e.actorType === 'user');

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AuditTimelineExport
            envelopeTitle="Hợp đồng dịch vụ 2026"
            events={senderOnlyEvents}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-actor-pill-signer'));
    });
    expect(byTestId(container, 'sign-audit-actor-empty')).not.toBeNull();

    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-actor-reset-btn'));
    });
    expect(byTestId(container, 'sign-audit-actor-empty')).toBeNull();
    expect(byTestId(container, 'sign-audit-timeline-panel')).not.toBeNull();
  });
});
