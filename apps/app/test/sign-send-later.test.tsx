// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): "Send later" helpers and dialog.
//   - validateSendLaterSlot: Vietnam date and time, minimum lead, 60 day limit, expiry, +07:00 ISO
//   - scheduledSendAtOf: a schedule shows on drafts only
//   - SendLaterDialog SSR: Vy's suggested slot chip (deterministic, works with AI off), labelled
//     date and time inputs prefilled from the suggestion or the current schedule, 44 px targets,
//     a live region, and no native title tooltips
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeDetail } from '../src/lib/sign-api.ts';

const routerState = vi.hoisted(() => ({
  id: '22222222-3333-4444-8555-666666666601',
  slug: 'acme',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: routerState.id, slug: routerState.slug }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    PdfCanvasViewer: () => createElement('div', { 'data-testid': 'mock-pdf-viewer' }),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? (children ?? null) : null),
  DialogClose: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogContent: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogDescription: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogFooter: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogHeader: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogTitle: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  API_BASE: 'http://localhost:3000',
  apiBase: () => 'http://localhost:3000',
  apiUrl: (path: string) => `http://localhost:3000${path}`,
  rpcUrl: () => 'http://localhost:3000/api/rpc',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: vi.fn(),
    orglessClient: { me: { get: vi.fn() } },
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const scheduleEnvelopeSend = vi.fn();
vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return { ...actual, signApi: { ...actual.signApi, scheduleEnvelopeSend } };
});

const { scheduledSendAtOf, toIctIsoWithOffset, validateSendLaterSlot } = await import('../src/lib/sign-send-later.ts');
const { buildBusinessHoursPresets, formatIctDateTime } = await import('../src/lib/sign-business-hours.ts');
const { SendLaterDialog } = await import('../src/components/sign/send-later-dialog.tsx');
const { SignEnvelopeDetailPage } = await import('../src/routes/sign-envelope-detail.tsx');

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// 2027-05-24 09:00 in Vietnam (02:00 UTC).
const NOW_MS = Date.parse('2027-05-24T02:00:00.000Z');

describe('validateSendLaterSlot (#8503)', () => {
  it('reads the picked date and time as Vietnam time and returns a +07:00 ISO instant', () => {
    const result = validateSendLaterSlot('2027-05-24', '15:30', NOW_MS, null);
    expect(result).toEqual({
      ok: true,
      sendAtMs: Date.parse('2027-05-24T08:30:00.000Z'),
      sendAtIso: '2027-05-24T15:30:00+07:00',
    });
    expect(toIctIsoWithOffset(Date.parse('2027-05-24T17:05:00.000Z'))).toBe('2027-05-25T00:05:00+07:00');
  });

  it('refuses malformed or impossible input', () => {
    expect(validateSendLaterSlot('', '15:30', NOW_MS, null)).toEqual({ ok: false, error: 'invalid_format' });
    expect(validateSendLaterSlot('2027-05-24', '25:00', NOW_MS, null)).toEqual({ ok: false, error: 'invalid_format' });
    expect(validateSendLaterSlot('2027-02-30', '10:00', NOW_MS, null)).toEqual({ ok: false, error: 'invalid_format' });
    expect(validateSendLaterSlot('24/05/2027', '10:00', NOW_MS, null)).toEqual({ ok: false, error: 'invalid_format' });
  });

  it('refuses a time in the past or inside the two minute lead', () => {
    expect(validateSendLaterSlot('2027-05-24', '08:00', NOW_MS, null)).toEqual({ ok: false, error: 'too_soon' });
    expect(validateSendLaterSlot('2027-05-24', '09:01', NOW_MS, null)).toEqual({ ok: false, error: 'too_soon' });
    expect(validateSendLaterSlot('2027-05-24', '09:02', NOW_MS, null).ok).toBe(true);
  });

  it('refuses a time more than 60 days ahead or at the expiry', () => {
    expect(validateSendLaterSlot('2027-07-24', '09:00', NOW_MS, null)).toEqual({ ok: false, error: 'too_far' });
    expect(validateSendLaterSlot('2027-07-23', '09:00', NOW_MS, null).ok).toBe(true);
    const expiresAt = new Date(NOW_MS + 2 * DAY_MS).toISOString();
    expect(validateSendLaterSlot('2027-05-26', '09:00', NOW_MS, expiresAt)).toEqual({ ok: false, error: 'after_expiry' });
    expect(validateSendLaterSlot('2027-05-25', '09:00', NOW_MS, expiresAt).ok).toBe(true);
  });
});

describe('scheduledSendAtOf (#8503)', () => {
  it('shows a valid schedule on a draft only', () => {
    const at = '2027-05-24T08:30:00.000Z';
    expect(scheduledSendAtOf({ status: 'draft', scheduledSendAt: at })).toBe(at);
    expect(scheduledSendAtOf({ status: 'draft', scheduledSendAt: null })).toBeNull();
    expect(scheduledSendAtOf({ status: 'draft' })).toBeNull();
    expect(scheduledSendAtOf({ status: 'draft', scheduledSendAt: 'garbage' })).toBeNull();
    expect(scheduledSendAtOf({ status: 'sent', scheduledSendAt: at })).toBeNull();
    expect(scheduledSendAtOf({ status: 'voided', scheduledSendAt: at })).toBeNull();
  });
});

function renderDialog(locale: 'vi' | 'en', props: Partial<Parameters<typeof SendLaterDialog>[0]> = {}) {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <SendLaterDialog
        open
        onOpenChange={() => {}}
        envelopeId="22222222-3333-4444-8555-666666666601"
        envelopeTitle="Hop dong dich vu"
        expiresAt={null}
        currentScheduledAt={null}
        recipientCount={2}
        hasLinkSigners={false}
        nowMs={NOW_MS}
        {...props}
      />
    </IntlProvider>,
  );
}

describe('SendLaterDialog (#8503)', () => {
  it('offers Vy suggested business-hours slot and prefills the inputs from it', () => {
    const suggestion = buildBusinessHoursPresets(NOW_MS)[0]!;
    const html = renderDialog('vi');
    expect(html).toContain('data-testid="sign-send-later-vy-chip"');
    expect(html).toContain(formatIctDateTime(suggestion.plannedAtMs, 'vi'));
    expect(html).toContain(`value="${suggestion.ictDateInput}"`);
    expect(html).toContain(`value="${suggestion.ictTimeInput}"`);
    expect(html).toContain(catalog('vi').sign.sendLater.title);
    expect(html).toContain(catalog('vi').sign.sendLater.timezoneHint);
    expect(scheduleEnvelopeSend).not.toHaveBeenCalled();
  });

  it('labels the inputs, uses 44 px targets, has a live region and no native title tooltips', () => {
    const html = renderDialog('en');
    const dateId = /<input[^>]*id="([^"]+)"[^>]*data-testid="sign-send-later-date"/.exec(html)?.[1];
    const timeId = /<input[^>]*id="([^"]+)"[^>]*data-testid="sign-send-later-time"/.exec(html)?.[1];
    expect(dateId).toBeTruthy();
    expect(timeId).toBeTruthy();
    expect(html).toContain(`for="${dateId}"`);
    expect(html).toContain(`for="${timeId}"`);
    expect(html).toContain('type="date"');
    expect(html).toContain('type="time"');
    expect(html).toMatch(/data-testid="sign-send-later-live"/);
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toMatch(/\stitle="/);
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(3);
    for (const button of buttons) expect(button).toContain('min-h-11');
  });

  it('starts from the current schedule when the member changes the time', () => {
    const current = '2027-05-27T07:15:00.000Z'; // 14:15 in Vietnam
    const html = renderDialog('en', { currentScheduledAt: current });
    expect(html).toContain(catalog('en').sign.sendLater.changeTitle);
    expect(html).toContain('value="2027-05-27"');
    expect(html).toContain('value="14:15"');
  });

  it('has the sendLater block in both languages with the same keys', () => {
    const keys = (obj: unknown, prefix = ''): string[] =>
      obj && typeof obj === 'object'
        ? Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => keys(v, `${prefix}${k}.`))
        : [prefix];
    expect(keys(catalog('vi').sign.sendLater).sort()).toEqual(keys(catalog('en').sign.sendLater).sort());
    const signKeys = Object.keys(catalog('en').sign);
    expect(signKeys.indexOf('sendLater')).toBe(signKeys.indexOf('expiringLinks') + 1);
  });

  it('shows Send later on a sendable draft for writers (member/owner) and hides it for viewers (#8588)', () => {
    const userId = '01900000-0000-7000-8000-000000000001';
    const signerId = '01900000-0000-7000-8000-000000000011';
    const readyDraft: SignEnvelopeDetail = {
      envelope: {
        id: routerState.id,
        title: 'Hop dong dich vu S81',
        subject: null,
        message: null,
        status: 'draft',
        routingMode: 'parallel',
        allowDelegation: false,
        sourceKind: 'standalone',
        sourceId: null,
        isDirectLink: false,
        parentEnvelopeId: null,
        relationshipKind: null,
        sourceFileId: '01900000-0000-7000-8000-000000000099',
        sourceSha256: 'a'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        shareSummaryWithSigners: false,
        sharedSummary: null,
        sealedFileId: null,
        sealedSha256: null,
        sealStatus: null,
        certificateFileId: null,
        certificateSha256: null,
        certificateCode: null,
        autoRemindBeforeExpiry: true,
        autoRemindCadenceEnabled: false,
        reminderCustomNote: null,
        expiresAt: null,
        sentAt: null,
        completedAt: null,
        declinedAt: null,
        declineAcknowledgedAt: null,
        voidedAt: null,
        voidedBy: null,
        voidReason: null,
        expiredAt: null,
        version: 1,
        createdBy: userId,
        createdAt: '2027-05-24T00:00:00.000Z',
        updatedAt: '2027-05-24T00:00:00.000Z',
      },
      signers: [
        {
          id: signerId,
          routingOrder: 1,
          // Approver recipient needs no signature field in draftFields, so checkSendReadiness is null on static SSR.
          signerRole: 'approver',
          roleLabel: 'Nguoi duyet',
          name: 'Nguyen Van A',
          email: 'a@example.com',
          phone: null,
          deliveryMode: 'email',
          requireEmailOtp: false,
          status: 'pending',
          tokenLastRemindedAt: null,
          viewedAt: null,
          signedAt: null,
          declinedAt: null,
          declineReason: null,
          otpVerifiedAt: null,
          signatureKind: null,
          consentAcceptedAt: null,
          createdAt: '2027-05-24T00:00:00.000Z',
          updatedAt: '2027-05-24T00:00:00.000Z',
        },
      ],
      fields: [
        {
          id: '01900000-0000-7000-8000-000000000021',
          documentId: null,
          signerId,
          fieldKey: null,
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.2,
          yNorm: 0.7,
          wNorm: 0.25,
          hNorm: 0.08,
          label: null,
          required: true,
          proposedByAi: false,
          fontSizePt: null,
          options: null,
          condition: null,
          formula: null,
          valueText: null,
          valueChecked: null,
          filledAt: null,
          createdAt: '2027-05-24T00:00:00.000Z',
          updatedAt: '2027-05-24T00:00:00.000Z',
        },
      ],
      documents: [],
      deposit: null,
    };

    const renderAsRole = (role: 'member' | 'viewer') => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(['me', 'get'], {
        userId,
        orgs: [{ orgId: 'org-1', slug: routerState.slug, role }],
      });
      qc.setQueryData(['org', 'get'], { orgId: 'org-1', slug: routerState.slug, role, members: [] });
      qc.setQueryData(['sign', 'envelope', routerState.id], readyDraft);
      return renderToStaticMarkup(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <QueryClientProvider client={qc}>
            <SignEnvelopeDetailPage />
          </QueryClientProvider>
        </IntlProvider>,
      );
    };

    expect(renderAsRole('member')).toContain('data-testid="sign-send-later-open-btn"');
    expect(renderAsRole('viewer')).not.toContain('data-testid="sign-send-later-open-btn"');
  });
});
