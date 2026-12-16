// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Slice C (#5683, Refs #5673, #8434): SSE streaming client,
// interruptRun, Vy-only chat lock (no coworker switcher), Finance contextual prompts, ADR-0018 safety, and a11y.
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';

import { describe, expect, it, vi } from 'vitest';
import { type AiMeter } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';
import { createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/overview',
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-access-token',
  getConfig: () => ({ modules: ['kernel', 'finance', 'notes', 'crm', 'social', 'ads'], supportUrl: 'mailto:support@example.com' }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
  serverOrigin: () => 'https://app.ludy.test',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: apiState.pathname }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({
    closeLabel,
    children,
    ...rest
  }: {
    closeLabel: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) =>
    createElement(
      'div',
      { 'data-slot': 'sheet-content', ...rest },
      children,
      createElement('button', { type: 'button', 'aria-label': closeLabel, 'data-slot': 'sheet-close' }, 'x'),
    ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-header', ...rest }, children),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-body', ...rest }, children),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'sheet-title', ...rest }, children),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('p', { 'data-slot': 'sheet-description', ...rest }, children),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { ClientError, describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  apiState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => {
              const route = path.join('.');
              if (route === 'chart.get') return Promise.resolve({ agents: [] });
              if (route === 'chart.templates') return Promise.resolve([]);
              return Promise.reject(new Error(`Unexpected query ${route}`));
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: apiState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    ClientError,
  };
});

// Install a scoped DOM with `oninput` before loading react-dom/client so React 19 tracks input/change events.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
await bootstrapDom.teardownScopedDom();

const {
  applyStreamEventToChatState,
  createInitialChatState,
  createThread,
  interruptRun,
  listCoworkers,
  listEvents,
  listThreads,
  parseCoworkerSseStream,
  replayEventsToChatState,
  resolveCoworkerChatStatus,
  streamMessage,
} = await import('../src/lib/coworker-chat.ts');

const METER_OK: AiMeter = { aiOn: true, percent: 25, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
const METER_OFF: AiMeter = { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-31T00:00:00Z' };
const METER_STOP: AiMeter = { aiOn: true, percent: 100, state: 'stop', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };

const ORG_ID = '00000000-0000-7000-8000-000000000010';
const THREAD_GM_ID = '00000000-0000-7000-8000-000000000101';

const ACTIVE_ENTITLEMENTS = [
  {
    id: 'ent-gm',
    coworkerKey: 'gm' as const,
    status: 'active' as const,
    externalAgentId: 'ext-gm',
    externalGrantId: 'grant-gm',
    updatedAt: '2026-12-01T00:00:00Z',
    updatedBy: 'user-1',
  },
  {
    id: 'ent-finance',
    coworkerKey: 'finance' as const,
    status: 'active' as const,
    externalAgentId: 'ext-finance',
    externalGrantId: 'grant-finance',
    updatedAt: '2026-12-01T00:00:00Z',
    updatedBy: 'user-1',
  },
  {
    id: 'ent-sales',
    coworkerKey: 'sales' as const,
    status: 'active' as const,
    externalAgentId: 'ext-sales',
    externalGrantId: 'grant-sales',
    updatedAt: '2026-12-01T00:00:00Z',
    updatedBy: 'user-1',
  },
  {
    id: 'ent-marketing',
    coworkerKey: 'marketing' as const,
    status: 'disabled' as const,
    externalAgentId: null,
    externalGrantId: null,
    updatedAt: '2026-12-01T00:00:00Z',
    updatedBy: 'user-1',
  },
];

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    const p = prefix ? `${prefix}.${k}` : k;
    return typeof v === 'string' ? [p] : collectLeafKeys(v as Record<string, unknown>, p);
  });
}



describe('coworker-chat client & reducer (#5683)', () => {
  it('parses SSE deltas, snapshots, final messages, idle, and error frames', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: session.status_running\ndata: {"type":"session.status_running","sessionId":"s1","runId":"r1"}\n\n'));
        controller.enqueue(encoder.encode('event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"s1","messageId":"m1","delta":"Xin "}\n\n'));
        controller.enqueue(encoder.encode('event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"s1","messageId":"m1","delta":"chao"}\n\n'));
        controller.enqueue(encoder.encode('event: agent.message_snapshot\ndata: {"type":"agent.message_snapshot","sessionId":"s1","messageId":"m1","text":"Xin chao ban"}\n\n'));
        controller.enqueue(encoder.encode('event: agent.message\ndata: {"type":"agent.message","sessionId":"s1","messageId":"m1","role":"assistant","text":"Xin chao ban!"}\n\n'));
        controller.enqueue(encoder.encode('event: session.status_idle\ndata: {"type":"session.status_idle","sessionId":"s1","runId":"r1"}\n\n'));
        controller.enqueue(encoder.encode('event: session.error\ndata: {"type":"session.error","sessionId":"s1","code":"EXTERNAL_AGENT_TIMEOUT","message":"Het gio","retryable":true}\n\n'));
        controller.close();
      },
    });

    const events = [];
    for await (const evt of parseCoworkerSseStream(stream)) {
      events.push(evt);
    }
    expect(events.map((e) => e.type)).toEqual([
      'session.status_running',
      'agent.message_delta',
      'agent.message_delta',
      'agent.message_snapshot',
      'agent.message',
      'session.status_idle',
      'session.error',
    ]);

    let state = createInitialChatState();
    for (const evt of events.slice(0, 3)) {
      state = applyStreamEventToChatState(state, evt);
    }
    expect(state.running).toBe(true);
    expect(state.activeRunId).toBe('r1');
    expect(state.streamingText).toBe('Xin chao');

    state = applyStreamEventToChatState(state, events[3]!);
    expect(state.streamingText).toBe('Xin chao ban');

    state = applyStreamEventToChatState(state, events[4]!);
    expect(state.streamingText).toBe('');
    expect(state.messages).toEqual([
      { id: 'm1', role: 'coworker', text: 'Xin chao ban!', tainted: true },
    ]);

    state = applyStreamEventToChatState(state, events[5]!);
    expect(state.running).toBe(false);

    state = applyStreamEventToChatState(state, events[6]!);
    expect(state.streamError).toEqual({
      code: 'EXTERNAL_AGENT_TIMEOUT',
      message: 'Het gio',
      retryable: true,
    });
  });

  it('sends valid idempotencyKey and handles HTTP errors, threads, events, and interruptRun', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, ...(body !== undefined ? { body } : {}) });

      if (url.endsWith('/coworkers') && method === 'GET') {
        return new Response(JSON.stringify({ enabled: true, coworkers: ACTIVE_ENTITLEMENTS }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        return new Response(
          JSON.stringify({
            thread: {
              id: THREAD_GM_ID,
              coworkerKey: 'gm',
              externalAgentId: 'ext-gm',
              externalSessionId: 'sess-1',
              title: 'Hoi doanh thu',
              archivedAt: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        return sseResponse([
          'event: agent.message\ndata: {"type":"agent.message","sessionId":"sess-1","messageId":"m-ok","role":"assistant","text":"Da nhan"}\n\n',
          'event: session.status_idle\ndata: {"type":"session.status_idle","sessionId":"sess-1"}\n\n',
        ]);
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/events`) && method === 'GET') {
        return new Response(
          JSON.stringify({
            events: [
              { type: 'agent.message', sessionId: 'sess-1', messageId: 'm-1', role: 'user', text: 'Xin chao' },
              { type: 'agent.message', sessionId: 'sess-1', messageId: 'm-2', role: 'assistant', text: 'Chao ban' },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/interrupt`) && method === 'POST') {
        return new Response(JSON.stringify({ sessionId: 'sess-1', interrupted: true, runId: 'r-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 'KILL_SWITCH_ON', message: 'Tam dung' }), { status: 403 });
    };

    const cw = await listCoworkers({ orgId: ORG_ID, fetchImpl: fetchMock });
    expect(cw.enabled).toBe(true);
    expect(cw.coworkers).toHaveLength(4);

    const th = await listThreads({ orgId: ORG_ID, coworkerKey: 'gm', fetchImpl: fetchMock });
    expect(th.threads).toEqual([]);

    const created = await createThread({ orgId: ORG_ID, coworkerKey: 'gm', title: 'Hoi doanh thu', fetchImpl: fetchMock });
    expect(created.thread.id).toBe(THREAD_GM_ID);

    const streamed = [];
    for await (const evt of streamMessage({
      orgId: ORG_ID,
      coworkerKey: 'gm',
      threadId: THREAD_GM_ID,
      text: 'Doanh thu hom nay?',
      fetchImpl: fetchMock,
    })) {
      streamed.push(evt);
    }
    expect(streamed).toHaveLength(2);
    const msgCall = calls.find((c) => c.url.endsWith('/messages'));
    const parsedBody = JSON.parse(msgCall!.body!) as { text: string; idempotencyKey: string };
    expect(parsedBody.text).toBe('Doanh thu hom nay?');
    expect(parsedBody.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);

    const page = await listEvents({ orgId: ORG_ID, coworkerKey: 'gm', threadId: THREAD_GM_ID, fetchImpl: fetchMock });
    const replayed = replayEventsToChatState(page.events);
    expect(replayed.messages.map((m) => ({ role: m.role, text: m.text }))).toEqual([
      { role: 'user', text: 'Xin chao' },
      { role: 'coworker', text: 'Chao ban' },
    ]);

    const intr = await interruptRun({ orgId: ORG_ID, coworkerKey: 'gm', threadId: THREAD_GM_ID, runId: 'r-1', fetchImpl: fetchMock });
    expect(intr.interrupted).toBe(true);

    await expect(
      createThread({ orgId: ORG_ID, coworkerKey: 'finance', fetchImpl: fetchMock }),
    ).rejects.toMatchObject({ code: 'KILL_SWITCH_ON', status: 403 });
  });

  it('resolves calm degraded statuses cleanly', () => {
    expect(
      resolveCoworkerChatStatus({
        canUseVy: false,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('noPermission');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: false,
        selectedEntitlement: undefined,
      }),
    ).toBe('unconfigured');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('aiOff');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_STOP,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('budgetStop');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
        errorCode: 'KILL_SWITCH_ON',
      }),
    ).toBe('killSwitch');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
        errorCode: 'OAUTH_IDENTITY_REQUIRED',
      }),
    ).toBe('oauthRequired');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: undefined,
        selectedEntitlement: undefined,
      }),
    ).toBe('loading');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[3],
      }),
    ).toBe('coworkerInactive');
  });

  it('handles split-chunk UTF-8 SSE frames and : keepalive comment lines in parseCoworkerSseStream', async () => {
    const encoder = new TextEncoder();
    const payload = encoder.encode(
      ': keepalive\r\n' +
        'event: agent.message_delta\r\n' +
        'id: evt-1\r\n' +
        'data: {"type":"agent.message_delta","sessionId":"s1","delta":"Xin chào Việt Nam"}\r\n\r\n' +
        ': another keepalive\n' +
        'event: session.status_idle\n' +
        'data: {"type":"session.status_idle","sessionId":"s1"}',
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split across arbitrary 7-byte chunks so UTF-8 codepoints and SSE lines span chunk boundaries.
        for (let offset = 0; offset < payload.byteLength; offset += 7) {
          controller.enqueue(payload.slice(offset, offset + 7));
        }
        controller.close();
      },
    });
    const events = [];
    for await (const evt of parseCoworkerSseStream(stream)) {
      events.push(evt);
    }
    expect(events).toEqual([
      { type: 'agent.message_delta', sessionId: 's1', delta: 'Xin chào Việt Nam', eventId: 'evt-1' },
      { type: 'session.status_idle', sessionId: 's1' },
    ]);
  });
});

describe('coworker-chat i18n & ADR-0018 source invariants (#5683)', () => {
  it('ships complete VI/EN coworkerChat translations without em/en dashes or forbidden labels', () => {
    expect(collectLeafKeys(viMessages.coworkerChat).sort()).toEqual(collectLeafKeys(enMessages.coworkerChat).sort());
    const serialized = JSON.stringify({
      vi: viMessages.coworkerChat,
      en: enMessages.coworkerChat,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
    expect(serialized).not.toMatch(/assistant|trợ lý/i);
  });

  it('uses zero HTML sinks in coworker-chat components', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'coworker-chat-drawer.tsx'), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    expect(PHONE_TARGET).toContain('max-md:min-h-11');
  });
});

