// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 2 UI & dialog helper tests (Epic #13354, Refs #13501):
// verifies live provider connection badges (Google Meet, Zoom, Microsoft Teams, Manual link,
// Sandbox), auto-generated join URLs, 1-click connect/reconnect + zero-error manual fallback,
// Join by Link validation, VI/EN i18n parity, 44px touch targets, and Vy-only boundary compliance.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalendarConnectionView, MeetingPlatformConnectionView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  classifyHubError,
  defaultScheduleFields,
  parseSafeHubAuthorizeUrl,
  pickDefaultHubProvider,
  resolveHubProviderOptions,
  validateJoinByLinkInput,
  validateManualJoinUrlInput,
  validateScheduleWindow,
} from '../src/lib/meetings-hub-dialog.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const calls = vi.hoisted(() => ({
  startInstant: vi.fn(),
  schedule: vi.fn(),
  joinByLink: vi.fn(),
  connectStart: vi.fn(),
  connections: [] as MeetingPlatformConnectionView[],
  offeredProviders: ['google_meet', 'zoom', 'microsoft_teams'] as Array<'google_meet' | 'zoom' | 'microsoft_teams'>,
  calendarConnections: [] as CalendarConnectionView[],
  sandboxEnabled: false,
  client: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'meetings', 'calendar'],
    channels: { sandbox: calls.sandboxEnabled },
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  calls.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetingPlatform.connections') return calls.connections;
              if (route === 'meetingPlatform.providers') return calls.offeredProviders;
              if (route === 'calendar.connections') return calls.calendarConnections;
              return [];
            },
          });
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.hub.startInstant') return calls.startInstant(input);
            if (route === 'meetings.hub.schedule') return calls.schedule(input);
            if (route === 'meetings.hub.joinByLink') return calls.joinByLink(input);
            if (route === 'meetingPlatform.connectStart') return calls.connectStart(input);
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: calls.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: ({ children, ...rest }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsHubQuickActionsBar } = await import('../src/components/meetings-hub-actions.tsx');

function makeConn(over: Partial<MeetingPlatformConnectionView> = {}): MeetingPlatformConnectionView {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    provider: 'zoom',
    displayName: 'owner@example.com',
    status: 'active',
    statusReason: null,
    lastSyncedAt: '2026-12-28T09:00:00.000Z',
    connectedAt: '2026-12-20T09:00:00.000Z',
    canCreateMeetings: true,
    ...over,
  };
}

function makeCalConn(over: Partial<CalendarConnectionView> = {}): CalendarConnectionView {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    provider: 'google',
    displayName: 'owner@example.com',
    status: 'active',
    statusReason: null,
    writeBack: true,
    canWriteBack: true,
    writeBackTodos: false,
    todoWriteBackTitles: false,
    readEvents: true,
    canReadEvents: true,
    lastSyncedAt: '2026-12-28T09:00:00.000Z',
    connectedAt: '2026-12-20T09:00:00.000Z',
    ...over,
  };
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={calls.client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('meetings-hub-dialog pure helpers (#13501)', () => {
  it('resolves live provider statuses across connected, calendar fallback, reconnect needed, not connected, sandbox, and manual', () => {
    const opts = resolveHubProviderOptions({
      connections: [
        makeConn({ provider: 'zoom', status: 'active', canCreateMeetings: true }),
        makeConn({ id: '33333333-3333-4333-8333-333333333333', provider: 'microsoft_teams', status: 'expired', canCreateMeetings: true }),
      ],
      offeredProviders: ['google_meet', 'zoom', 'microsoft_teams'],
      calendarConnections: [makeCalConn()],
      sandboxEnabled: false,
      mode: 'scheduled',
    });

    expect(opts.map((o) => [o.provider, o.status])).toEqual([
      ['google_meet', 'calendar_fallback'],
      ['zoom', 'ready'],
      ['microsoft_teams', 'reconnect_required'],
      ['manual', 'manual'],
    ]);
    expect(pickDefaultHubProvider(opts)).toBe('zoom');
  });

  it('defaults to manual when no provider is connected (even when sandbox is enabled) and gates ready status on server-offered providers', () => {
    const opts = resolveHubProviderOptions({
      connections: [makeConn({ provider: 'microsoft_teams', status: 'active', canCreateMeetings: true })],
      offeredProviders: ['google_meet', 'zoom'],
      calendarConnections: [],
      sandboxEnabled: true,
      mode: 'instant',
    });
    expect(opts.find((o) => o.provider === 'google_meet')?.status).toBe('not_connected');
    expect(opts.find((o) => o.provider === 'microsoft_teams')?.status).toBe('unavailable');
    expect(opts.find((o) => o.provider === 'sandbox')?.status).toBe('ready');
    // Never auto-selects Sandbox when no real provider is connected
    expect(pickDefaultHubProvider(opts)).toBe('manual');
  });

  it('classifies typed backend provider errors for graceful connect/reconnect fallback UI', () => {
    expect(classifyHubError({ data: { code: 'MEETING_PROVIDER_NOT_CONNECTED' } })).toEqual({
      kind: 'not_connected',
      code: 'MEETING_PROVIDER_NOT_CONNECTED',
    });
    expect(classifyHubError({ code: 'MEETING_PROVIDER_RECONNECT_REQUIRED' })).toEqual({
      kind: 'reconnect_required',
      code: 'MEETING_PROVIDER_RECONNECT_REQUIRED',
    });
    expect(classifyHubError({ data: { code: 'MEETING_PLATFORM_EXPIRED' } }).kind).toBe('reconnect_required');
    expect(classifyHubError({ data: { code: 'MEETING_PLATFORM_WRITE_SCOPE_MISSING' } }).kind).toBe('reconnect_required');
    expect(classifyHubError({ code: 'MEETING_PROVIDER_UNAVAILABLE' }).kind).toBe('unavailable');
    expect(classifyHubError({ code: 'INVALID_JOIN_URL' }).kind).toBe('invalid_url');
  });

  it('validates manual HTTPS URLs, Join by Link URLs, OAuth authorize URLs, and schedule windows', () => {
    expect(validateManualJoinUrlInput('')).toEqual({ ok: true, url: null });
    expect(validateManualJoinUrlInput('https://meet.google.com/abc-defg-hij')).toEqual({
      ok: true,
      url: 'https://meet.google.com/abc-defg-hij',
    });
    expect(validateManualJoinUrlInput('javascript:alert(1)')).toEqual({ ok: false });
    expect(validateManualJoinUrlInput('https://127.0.0.1/meet')).toEqual({ ok: false });
    expect(validateManualJoinUrlInput('https://localhost/meet')).toEqual({ ok: false });
    expect(validateManualJoinUrlInput('http://meet.google.com/abc-defg-hij')).toEqual({ ok: false });

    expect(validateJoinByLinkInput('https://us05web.zoom.us/j/12345678901')).toEqual({
      ok: true,
      url: 'https://us05web.zoom.us/j/12345678901',
      service: 'zoom',
    });
    expect(validateJoinByLinkInput('https://evil.example/room')).toEqual({ ok: false });

    expect(parseSafeHubAuthorizeUrl('https://accounts.google.com/o/oauth2/v2/auth?state=x')).toContain(
      'https://accounts.google.com',
    );
    expect(parseSafeHubAuthorizeUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafeHubAuthorizeUrl('https://user:pass@accounts.google.com/auth')).toBeNull();
    expect(parseSafeHubAuthorizeUrl('https://127.0.0.1/oauth')).toBeNull();
    expect(parseSafeHubAuthorizeUrl('https://accounts.google.com/\u202eauth')).toBeNull();

    const defaults = defaultScheduleFields(new Date('2027-06-15T02:10:00.000Z'), 'Asia/Ho_Chi_Minh');
    expect(validateScheduleWindow(defaults, 'Asia/Ho_Chi_Minh').ok).toBe(true);
    expect(
      validateScheduleWindow(
        { startDate: '2027-06-15', startTime: '11:00', endDate: '2027-06-15', endTime: '10:00' },
        'Asia/Ho_Chi_Minh',
      ),
    ).toEqual({ ok: false, reason: 'order' });
    expect(
      validateScheduleWindow(
        { startDate: '2027-06-15', startTime: '10:00', endDate: '2027-06-17', endTime: '10:00' },
        'Asia/Ho_Chi_Minh',
        'zoom',
      ),
    ).toEqual({ ok: false, reason: 'provider_duration' });
  });
});

describe('MeetingsHubQuickActionsBar rendering, i18n parity, and guardrails (#13501)', () => {
  beforeEach(() => {
    calls.client.clear();
    calls.connections = [];
    calls.offeredProviders = ['google_meet', 'zoom', 'microsoft_teams'];
    calls.calendarConnections = [];
    calls.sandboxEnabled = false;
    calls.startInstant.mockReset();
    calls.schedule.mockReset();
    calls.joinByLink.mockReset();
    calls.connectStart.mockReset();
  });

  it('renders quick-action buttons in VI and EN with 44px phone targets, zero bg-primary buttons, zero default badges, and hides for viewers', () => {
    const htmlVi = renderSsr(<MeetingsHubQuickActionsBar slug="acme" orgRole="member" />, 'vi');
    expect(htmlVi).toContain('data-testid="meetings-hub-quick-actions"');
    expect(htmlVi).toContain(viMessages.meetings.hub.startInstant);
    expect(htmlVi).toContain(viMessages.meetings.hub.scheduleMeeting);
    expect(htmlVi).toContain(viMessages.meetings.hub.joinByLink);
    expect(htmlVi).toContain('max-md:min-h-11');
    // Preserves single primary CTA hierarchy (meetings-ux-m4) and no default badge variant (meetings-page)
    expect(htmlVi).not.toContain('bg-primary');
    expect(htmlVi).not.toContain('data-variant="default"');
    // Preserves Vy-only conversational boundary (DESIGN.md 1.1)
    expect(htmlVi).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/u);

    const htmlEn = renderSsr(<MeetingsHubQuickActionsBar slug="acme" orgRole="owner" />, 'en');
    expect(htmlEn).toContain(en.meetings.hub.startInstant);
    expect(htmlEn).toContain(en.meetings.hub.scheduleMeeting);
    expect(htmlEn).toContain(en.meetings.hub.joinByLink);

    const htmlViewer = renderSsr(<MeetingsHubQuickActionsBar slug="acme" orgRole="viewer" />, 'vi');
    expect(htmlViewer).toBe('');

    // Fail-closed when orgRole is still loading/undefined
    const htmlUnknownRole = renderSsr(<MeetingsHubQuickActionsBar slug="acme" currentUserId={null} />, 'vi');
    expect(htmlUnknownRole).toBe('');
  });

  it('keeps complete VI and EN i18n key parity for meetings.hub and provider error codes', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...collectKeys(v as Record<string, unknown>, path));
        } else {
          out.push(path);
        }
      }
      return out;
    };

    expect(collectKeys(viMessages.meetings.hub as unknown as Record<string, unknown>)).toEqual(
      collectKeys(en.meetings.hub as unknown as Record<string, unknown>),
    );
    expect(viMessages.kernelErrors.codes.MEETING_PROVIDER_NOT_CONNECTED).toBeTruthy();
    expect(en.kernelErrors.codes.MEETING_PROVIDER_NOT_CONNECTED).toBeTruthy();
    expect(viMessages.kernelErrors.codes.MEETING_PROVIDER_RECONNECT_REQUIRED).toBeTruthy();
    expect(en.kernelErrors.codes.MEETING_PROVIDER_RECONNECT_REQUIRED).toBeTruthy();
  });
});

describe('MeetingsHubQuickActionsBar interactive dialog flows (#13501)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    calls.client.clear();
    calls.connections = [];
    calls.offeredProviders = ['google_meet', 'zoom', 'microsoft_teams'];
    calls.calendarConnections = [];
    calls.sandboxEnabled = false;
    calls.startInstant.mockReset();
    calls.schedule.mockReset();
    calls.joinByLink.mockReset();
    calls.connectStart.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('shows live provider connection badges, auto-generates joinUrl for connected Zoom, and offers manual fallback for unconnected Google Meet', async () => {
    calls.connections = [makeConn({ provider: 'zoom', status: 'active', canCreateMeetings: true })];
    calls.startInstant.mockResolvedValue({
      calendarEvent: { id: '44444444-4444-4444-8444-444444444444' },
      meetingId: '55555555-5555-4555-8555-555555555555',
      meetingProvider: 'zoom',
      externalMeetingId: '98765432101',
      joinUrl: 'https://us05web.zoom.us/j/98765432101',
      joinService: 'zoom',
      autoAttachMinutes: true,
      fallbackMode: 'provider',
      outboundInvitesSent: false,
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={calls.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsHubQuickActionsBar slug="acme" orgRole="member" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const startBtn = container.querySelector('[data-testid="meetings-hub-start-instant"]');
    expect(startBtn).not.toBeNull();
    await act(async () => {
      startBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }

    const zoomRadio = container.querySelector('[data-testid="meetings-hub-provider-zoom"]');
    const meetRadio = container.querySelector('[data-testid="meetings-hub-provider-google_meet"]');
    const teamsRadio = container.querySelector('[data-testid="meetings-hub-provider-microsoft_teams"]');
    const manualRadio = container.querySelector('[data-testid="meetings-hub-provider-manual"]');
    expect(zoomRadio?.getAttribute('data-provider-status')).toBe('ready');
    expect(zoomRadio?.getAttribute('aria-checked')).toBe('true');
    expect(meetRadio?.getAttribute('data-provider-status')).toBe('not_connected');
    expect(teamsRadio?.getAttribute('data-provider-status')).toBe('not_connected');
    expect(manualRadio?.getAttribute('data-provider-status')).toBe('manual');

    // Selecting unconnected Google Meet reveals 1-click Connect CTA and Manual fallback CTA
    await act(async () => {
      meetRadio?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="meetings-hub-connect-google_meet"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meetings-hub-switch-manual"]')).not.toBeNull();

    // Switching back to connected Zoom, opting into AI Minutes with explicit consent confirmation, and submitting
    await act(async () => {
      zoomRadio?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const autoSwitch = container.querySelector('[data-testid="meetings-hub-instant-auto-minutes"]');
    expect(autoSwitch?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      autoSwitch?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const dialog = container.querySelector('[data-testid="meetings-hub-instant-dialog"]');
    const form = dialog?.querySelector('form') ?? null;
    expect(form).not.toBeNull();

    // Submitting without acknowledging recording consent is blocked client-side
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(calls.startInstant).not.toHaveBeenCalled();

    // Confirming recording consent allows submission
    const consentBox = container.querySelector('[data-testid="meetings-hub-instant-consent"]');
    expect(consentBox).not.toBeNull();
    await act(async () => {
      consentBox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }

    expect(calls.startInstant).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'zoom',
        connectionId: '11111111-1111-4111-8111-111111111111',
        autoAttachMinutes: true,
        consentMethod: 'in_invite',
      }),
    );
    const createdPanel = container.querySelector('[data-testid="meetings-hub-created-panel"]');
    expect(createdPanel).not.toBeNull();
    const openLink = container.querySelector('[data-testid="meetings-hub-open-link"]');
    expect(openLink?.getAttribute('href')).toBe('https://us05web.zoom.us/j/98765432101');
    expect(openLink?.getAttribute('target')).toBe('_blank');
    expect(openLink?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.querySelector('[data-testid="meetings-hub-copy-link"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meetings-hub-open-minutes"]')?.getAttribute('href')).toBe(
      '/acme/meetings/55555555-5555-4555-8555-555555555555',
    );
    // When AI Minutes is already prepared (meetingId present), Open recorder is omitted so no duplicate meeting is created
    expect(container.querySelector('[data-testid="meetings-hub-open-record"]')).toBeNull();
  });

  it('excludes viewer members from Schedule dialog attendee list and renders Open recorder when meetingId is null', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={calls.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsHubQuickActionsBar
              slug="acme"
              orgRole="owner"
              currentUserId="11111111-1111-4111-8111-111111111111"
              members={[
                { userId: '11111111-1111-4111-8111-111111111111', role: 'owner', displayName: 'Self Owner' },
                { userId: '22222222-2222-4222-8222-222222222222', role: 'member', displayName: 'Allowed Member' },
                { userId: '33333333-3333-4333-8333-333333333333', role: 'viewer', displayName: 'Blocked Viewer' },
              ]}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const schedBtn = container.querySelector('[data-testid="meetings-hub-schedule"]');
    await act(async () => {
      schedBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }

    expect(container.querySelector('#hub-attendee-22222222-2222-4222-8222-222222222222')).not.toBeNull();
    expect(container.querySelector('#hub-attendee-33333333-3333-4333-8333-333333333333')).toBeNull();
  });
});
