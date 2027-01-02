// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Desktop Pre-Meeting Prep Card API client, UUID deep-link guard, view model, and Home DOM rendering (#8914).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHomeViewState } from '../src/capture/ui/home-model.ts';
import { createHomeApplier } from '../src/capture/ui/home-ui.ts';
import { buildPrepMeetingUrl } from '../src/notifications.ts';
import { fetchAgendaPrep, readAgendaPrep } from '../src/server-api.ts';
import { describeTray, type ShellModel } from '../src/tray-model.ts';

const TOKEN = `crx_${'a'.repeat(43)}`;
const LUDY_URL = 'https://app.ludy.vn';
const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const SAMPLE_PREP_ITEM = {
  agendaId: AGENDA_ID,
  previousMeetingId: PREV_MEETING_ID,
  previousMeetingTitle: 'Họp giao ban tuần trước',
  previousMeetingDate: '2026-12-08T02:00:00.000Z',
  decisions: ['Chốt báo giá quý 4', 'Mở thêm kho quận 7'],
  openActions: [
    { title: 'Gửi hợp đồng cho đối tác', dueDate: '2026-12-20' },
    { title: 'Kiểm tra tiến độ giao hàng', dueDate: null },
  ],
};

describe('desktop agendaPrep client and strict response parsing (#8914)', () => {
  it('parses valid agendaPrep responses and rejects malformed shapes', () => {
    expect(readAgendaPrep({ json: { enabled: true, items: [SAMPLE_PREP_ITEM] } })).toEqual({
      enabled: true,
      items: [SAMPLE_PREP_ITEM],
    });
    expect(readAgendaPrep({ enabled: false, items: [] })).toEqual({ enabled: false, items: [] });

    // Omits items with 0 decisions and 0 openActions.
    expect(
      readAgendaPrep({
        json: {
          enabled: true,
          items: [{ ...SAMPLE_PREP_ITEM, decisions: [], openActions: [] }],
        },
      }),
    ).toEqual({ enabled: true, items: [] });

    // Rejects invalid UUIDs, too many decisions/actions/items, or invalid timestamps.
    expect(readAgendaPrep(null)).toBeNull();
    expect(readAgendaPrep({ json: { enabled: 'yes', items: [] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...SAMPLE_PREP_ITEM, agendaId: 'not-a-uuid' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...SAMPLE_PREP_ITEM, previousMeetingId: '../evil' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...SAMPLE_PREP_ITEM, previousMeetingDate: 'not-a-date' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...SAMPLE_PREP_ITEM, decisions: ['1', '2', '3', '4'] }] } })).toBeNull();
    expect(
      readAgendaPrep({
        json: {
          enabled: true,
          items: [{ ...SAMPLE_PREP_ITEM, openActions: [{ title: '1', dueDate: null }, { title: '2', dueDate: null }, { title: '3', dueDate: null }, { title: '4', dueDate: null }] }],
        },
      }),
    ).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: Array.from({ length: 6 }, () => SAMPLE_PREP_ITEM) } })).toBeNull();
  });

  it('calls POST /api/rpc/meetings/agenda/prep with Bearer auth, redirect error, and fails gracefully', async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const ok = await fetchAgendaPrep(
      async (url, init) => {
        seen.push({ url: String(url), init });
        return json(200, { json: { enabled: true, items: [SAMPLE_PREP_ITEM] } });
      },
      LUDY_URL,
      TOKEN,
    );
    expect(ok).toEqual({ enabled: true, items: [SAMPLE_PREP_ITEM] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${LUDY_URL}/api/rpc/meetings/agenda/prep`);
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.redirect).toBe('error');
    expect(new Headers(seen[0]?.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ json: {} }));

    expect(await fetchAgendaPrep(async () => json(404, { code: 'NOT_FOUND' }), LUDY_URL, TOKEN)).toBeNull();
    expect(await fetchAgendaPrep(async () => json(403, { code: 'FORBIDDEN' }), LUDY_URL, TOKEN)).toBeNull();
    expect(
      await fetchAgendaPrep(
        async () => {
          throw new TypeError('network down');
        },
        LUDY_URL,
        TOKEN,
      ),
    ).toBeNull();
  });
});

describe('buildPrepMeetingUrl UUID deep-link guard (#8914)', () => {
  it('allows only strict UUID meeting IDs on the configured Ludy origin', () => {
    expect(buildPrepMeetingUrl(LUDY_URL, 'dos', PREV_MEETING_ID)).toBe(`${LUDY_URL}/dos/meetings/${PREV_MEETING_ID}`);
    expect(buildPrepMeetingUrl(LUDY_URL, 'dos', PREV_MEETING_ID.toUpperCase())).toBe(`${LUDY_URL}/dos/meetings/${PREV_MEETING_ID}`);

    expect(buildPrepMeetingUrl(LUDY_URL, 'dos', 'not-a-uuid')).toBeNull();
    expect(buildPrepMeetingUrl(LUDY_URL, 'dos', '../settings')).toBeNull();
    expect(buildPrepMeetingUrl(LUDY_URL, 'dos', 'javascript:alert(1)')).toBeNull();
    expect(buildPrepMeetingUrl(LUDY_URL, '../evil', PREV_MEETING_ID)).toBeNull();
    expect(buildPrepMeetingUrl('http://evil.example', 'dos', PREV_MEETING_ID)).toBeNull();
    expect(buildPrepMeetingUrl('https://user:pass@app.ludy.vn', 'dos', PREV_MEETING_ID)).toBeNull();
  });
});

describe('Desktop Home prep card view model and DOM rendering (#8914)', () => {
  const signedInModel: ShellModel = {
    auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
    update: { kind: 'idle' },
    configProblems: [],
    configured: true,
    notice: null,
    capture: {
      enabled: true,
      reconnectNeeded: false,
      agendaEnabled: true,
      phase: 'idle',
      meetingTitle: null,
      elapsedMs: 0,
      detectedApp: null,
      warning: null,
    },
  };

  it('pairs agendaPrep onto matching upcoming events and omits when agendaEnabled is false', () => {
    const spec = describeTray(signedInModel);
    const events = [
      { id: AGENDA_ID, title: 'Họp giao ban', startsAt: '2026-12-15T03:00:00.000Z', endsAt: '2026-12-15T03:30:00.000Z', joinHost: 'meet.google.com' },
      { id: '33333333-3333-4333-8333-333333333333', title: 'Họp riêng', startsAt: '2026-12-15T03:10:00.000Z', endsAt: '2026-12-15T03:40:00.000Z', joinHost: null },
    ];
    const enabled = buildHomeViewState(spec, { agendaEnabled: true, upcomingEvents: events, agendaPrep: [SAMPLE_PREP_ITEM] });
    expect(enabled.upcomingEvents[0]?.prep).toEqual(SAMPLE_PREP_ITEM);
    expect(enabled.upcomingEvents[1]?.prep).toBeUndefined();

    const disabled = buildHomeViewState(spec, { agendaEnabled: false, upcomingEvents: events, agendaPrep: [SAMPLE_PREP_ITEM] });
    expect(disabled.upcomingEvents).toEqual([]);
  });

  it('renders collapsible Chuẩn bị họp card with textContent only and fires onOpenPrepMeeting on click', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') el.children = [];
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];
    const opened: string[] = [];
    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');

    const apply = createHomeApplier(
      {
        dot: { dataset: {} },
        statusSection: fakeDoc.createElement('section'),
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
      },
      {
        onAction: () => undefined,
        onOpenPrepMeeting: (id) => opened.push(id),
      },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    const state = buildHomeViewState(describeTray(signedInModel), {
      agendaEnabled: true,
      upcomingEvents: [
        { id: AGENDA_ID, title: 'Họp giao ban', startsAt: '2026-12-15T03:00:00.000Z', endsAt: '2026-12-15T03:30:00.000Z', joinHost: 'meet.google.com' },
      ],
      agendaPrep: [
        {
          ...SAMPLE_PREP_ITEM,
          decisions: ['<img src=x onerror=alert(1)> Chốt báo giá'],
        },
      ],
    });
    apply(state);

    const allNodes = walk(upcomingList);
    const prepCard = allNodes.find((n) => n.className === 'home-prep-card');
    expect(prepCard).toBeDefined();
    const allTexts = walk(prepCard!).map((n) => n.textContent).filter(Boolean);
    expect(allTexts).toContain('Chuẩn bị họp');
    expect(allTexts).toContain('Việc còn dở');
    expect(allTexts).toContain('Gửi hợp đồng cho đối tác');
    expect(allTexts).toContain('Hạn 20/12');
    expect(allTexts).toContain('Quyết định buổi trước');
    // Untrusted HTML stays inert plain textContent.
    expect(allTexts).toContain('<img src=x onerror=alert(1)> Chốt báo giá');
    // Zero em dashes anywhere in prep UI copy.
    expect(allTexts.join(' ')).not.toContain('—');

    // Toggle collapses and re-expands cleanly.
    const toggleBtn = allNodes.find((n) => n.className === 'home-prep-toggle')!;
    const prepBody = allNodes.find((n) => n.className === 'home-prep-body')!;
    expect(toggleBtn.attrs['aria-expanded']).toBe('true');
    expect(prepBody.hidden).toBe(false);
    toggleBtn.listeners.click?.[0]?.();
    expect(toggleBtn.attrs['aria-expanded']).toBe('false');
    expect(prepBody.hidden).toBe(true);
    toggleBtn.listeners.click?.[0]?.();
    expect(toggleBtn.attrs['aria-expanded']).toBe('true');
    expect(prepBody.hidden).toBe(false);

    // 1-click "Mở trên Ludy" button invokes callback with previousMeetingId.
    const openBtn = allNodes.find((n) => n.className.includes('home-prep-open'))!;
    expect(openBtn.textContent).toBe('Mở trên Ludy');
    openBtn.listeners.click?.[0]?.();
    expect(opened).toEqual([PREV_MEETING_ID]);
  });

  it('keeps dead homeAgendaPrep and prep-meeting IPC wiring removed from main.ts, preload.cjs, and home-ui.ts (#13317, #14507)', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    const preloadSrc = readFileSync(fileURLToPath(new URL('../src/capture/preload.cjs', import.meta.url)), 'utf8');
    const workspacePreloadSrc = readFileSync(fileURLToPath(new URL('../src/workspace-preload.cjs', import.meta.url)), 'utf8');
    const homeUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-ui.ts', import.meta.url)), 'utf8');

    expect(mainSrc).not.toContain('homeAgendaPrep');
    expect(mainSrc).not.toContain('fetchAgendaPrep');
    expect(mainSrc).not.toContain('AgendaPrepItem');
    expect(mainSrc).not.toContain('buildPrepMeetingUrl');
    expect(mainSrc).not.toContain('desktop:home-open-prep-meeting');
    expect(preloadSrc).not.toContain('homeOpenPrepMeeting');
    expect(preloadSrc).not.toContain('desktop:home-open-prep-meeting');
    expect(workspacePreloadSrc).not.toContain('homeOpenPrepMeeting');
    expect(workspacePreloadSrc).not.toContain('desktop:home-open-prep-meeting');
    expect(homeUiSrc).not.toContain('homeOpenPrepMeeting');
  });
});
