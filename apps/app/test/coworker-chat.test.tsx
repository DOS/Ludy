// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Slice C (#5683, Refs #5673, #8434): SSE streaming client,
// interruptRun, Vy-only chat lock (no coworker switcher), Finance contextual prompts, ADR-0018 safety, and a11y.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, useRef, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COWORKER_ROSTER, type AiMeter } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/overview',
  mcpEnabled: true,
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-access-token',
  getConfig: () => ({
    modules: ['kernel', 'finance', 'notes', 'crm', 'social', 'ads'],
    supportUrl: 'mailto:support@example.com',
    mcpEnabled: apiState.mcpEnabled,
  }),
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
const { createRoot } = await import('react-dom/client');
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
const { CoworkerChatPanel } = await import('../src/components/coworker-chat-drawer.tsx');
const { VyDrawer, VyDrawerBody } = await import('../src/components/vy-drawer.tsx');
function VyDrawerBodyWrapper(props: any) {
  const [activeTab, setActiveTab] = useState<'feed' | 'tasks'>('feed');
  const [taskFilter, setTaskFilter] = useState<'all' | 'proposal' | 'suggested' | 'scheduled'>('all');
  const [draftText, setDraftText] = useState(props.prompt ?? '');
  const [submittedPrompt, setSubmittedPrompt] = useState<string | null>(null);

  return <VyDrawerBody {...props}  activeTab={activeTab} setActiveTab={setActiveTab} taskFilter={taskFilter} setTaskFilter={setTaskFilter} draftText={draftText} setDraftText={setDraftText} submittedPrompt={submittedPrompt} setSubmittedPrompt={setSubmittedPrompt} />;
}

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const METER_OK: AiMeter = { aiOn: true, percent: 25, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
const METER_OFF: AiMeter = { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-31T00:00:00Z' };
const METER_OFF_OK: AiMeter = { aiOn: false, percent: 10, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
const METER_OFF_STOP: AiMeter = { aiOn: false, percent: 100, state: 'stop', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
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

function findAll(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | undefined {
  return findAll(root, (n) => n.attrs.get('data-testid') === testId)[0];
}

function textContentOf(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map(textContentOf).join('');
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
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

    // When DOS Claw relay is enabled, legacy direct-LLM aiOn=false must not block Vy chat (#11002).
    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('ready');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('ready');

    // Budget exhaustion still strictly blocks even when DOS Claw relay is enabled and aiOn is false.
    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF_STOP,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('budgetStop');

    // Safety, permission, and entitlement gates remain enforced when relayEnabled=true and aiOn=false.
    expect(
      resolveCoworkerChatStatus({
        canUseVy: false,
        permissionsLoaded: true,
        aiMeter: METER_OFF_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
      }),
    ).toBe('noPermission');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[0],
        errorCode: 'KILL_SWITCH_ON',
      }),
    ).toBe('killSwitch');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF_OK,
        relayEnabled: true,
        selectedEntitlement: ACTIVE_ENTITLEMENTS[3],
      }),
    ).toBe('coworkerInactive');

    // When DOS Claw relay is disabled or unknown and legacy AI is off, degrade calmly as before.
    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF_OK,
        relayEnabled: false,
        selectedEntitlement: undefined,
      }),
    ).toBe('unconfigured');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF,
        relayEnabled: undefined,
        selectedEntitlement: undefined,
      }),
    ).toBe('aiOff');

    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF,
        relayEnabled: undefined,
        relayLoading: true,
        selectedEntitlement: undefined,
      }),
    ).toBe('loading');

    // Non-promotable GET /coworkers errors must surface load error instead of masking as aiOff.
    expect(
      resolveCoworkerChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: METER_OFF,
        relayEnabled: undefined,
        relayError: true,
        selectedEntitlement: undefined,
      }),
    ).toBe('loading');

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

  it('uses neutral Business OS wording in shared shell AI-off and overview copy (#11001)', () => {
    const shellCopy = JSON.stringify({
      vi: {
        vyDrawerAiOff: viMessages.nav.vyDrawer.aiOff,
        coworkerStates: viMessages.coworkerChat.states,
        overviewSubtitle: viMessages.overview.subtitle,
        overviewLastActivity: viMessages.overview.lastActivity,
      },
      en: {
        vyDrawerAiOff: enMessages.nav.vyDrawer.aiOff,
        coworkerStates: enMessages.coworkerChat.states,
        overviewSubtitle: enMessages.overview.subtitle,
        overviewLastActivity: enMessages.overview.lastActivity,
      },
    });
    expect(shellCopy).not.toMatch(/[\u2013\u2014]/);
    expect(shellCopy).not.toMatch(/Ledgers|Sổ sách|hạn thuế|tax deadlines/i);
  });

  it('uses zero HTML sinks in coworker-chat components', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'coworker-chat-drawer.tsx'), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    expect(PHONE_TARGET).toContain('max-md:min-h-11');
  });
});

describe('CoworkerChatPanel & VyDrawer mounted DOM behavior (#5683)', () => {
  const domHarness = createScopedDomHarness();
  const originalFetch = globalThis.fetch;
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  function mountIntoBody(container: FakeDomNode): ReturnType<typeof createRoot> {
    const root = createRoot(container as unknown as Element);
    activeRoot = root;
    domHarness.setMountedRoot(root);
    return root;
  }

  beforeEach(() => {
    setActiveLocale('vi');
    apiState.queryClient.clear();
    apiState.pathname = '/acme/overview';
    apiState.mcpEnabled = true;
    activeRoot = null;
  });

  afterEach(async () => {
    if (activeRoot) {
      const rootToUnmount = activeRoot;
      activeRoot = null;
      domHarness.setMountedRoot(null);
      await act(async () => {
        rootToUnmount.unmount();
      });
    }
    await apiState.queryClient.cancelQueries();
    apiState.queryClient.clear();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    });
    globalThis.fetch = originalFetch;
    await domHarness.teardownScopedDom();
  });

  it('renders XSS payload safely as plain text, links to Inbox, and locks chat strictly to Vy (gm) without a coworker switcher (#8434)', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: ACTIVE_ENTITLEMENTS }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?')) {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-gm',
                title: 'Kiem tra XSS',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        return new Response(
          JSON.stringify({
            events: [
              {
                type: 'agent.message',
                sessionId: 'sess-gm',
                messageId: 'xss-msg',
                role: 'assistant',
                text: '<img src=x onerror="alert(1)"> javascript:alert(2) <script>window.x=1</script>',
              },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-message-reply')), 'replayed message rendered');

    const replyNode = findByTestId(container, 'coworker-message-reply')!;
    const replyText = textContentOf(replyNode);
    expect(replyText).toContain('<img src=x onerror="alert(1)">');
    expect(replyText).toContain('javascript:alert(2)');
    expect(findAll(replyNode, (n) => n.tagName === 'img' || n.tagName === 'script' || n.tagName === 'a')).toEqual([]);

    const disclaimer = findByTestId(container, 'coworker-chat-disclaimer')!;
    expect(textContentOf(disclaimer)).toContain('AI chỉ tham khảo; chi tiền, gửi tin và ký số đều cần duyệt.');
    expect(textContentOf(disclaimer)).toContain('Chờ duyệt →');
    const inboxLink = findByTestId(container, 'coworker-chat-inbox-link')!;
    expect(inboxLink.attrs.get('href')).toBe('/acme/inbox');
    expect(inboxLink.className).toContain('max-md:min-h-11');

    // Even when multiple add-on coworkers are active, chat stays locked strictly to Vy (gm) with zero switcher (#8434).
    const panel = findByTestId(container, 'coworker-chat-panel')!;
    expect(panel.attrs.get('data-coworker')).toBe('gm');
    expect(findByTestId(container, 'coworker-chat-switcher')).toBeUndefined();
    expect(findByTestId(container, 'coworker-switch-gm')).toBeUndefined();
    expect(findByTestId(container, 'coworker-switch-finance')).toBeUndefined();
    expect(requestedUrls.some((u) => u.includes('/coworkers/finance/'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/coworkers/sales/'))).toBe(false);
  });

  it('streams SSE deltas and interrupts active turn via interruptRun', async () => {
    const interruptCalls: string[] = [];
    let releaseStream!: () => void;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        return new Response(
          JSON.stringify({
            thread: {
              id: THREAD_GM_ID,
              coworkerKey: 'gm',
              externalAgentId: 'ext-gm',
              externalSessionId: 'sess-live',
              title: 'Hoi nhanh',
              archivedAt: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: session.status_running\ndata: {"type":"session.status_running","sessionId":"sess-live","runId":"run-99"}\n\n'));
            controller.enqueue(encoder.encode('event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-live","messageId":"m-live","delta":"Dang tong hop..."}\n\n'));
            releaseStream = () => {
              try {
                controller.close();
              } catch {
                // Already aborted.
              }
            };
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/interrupt`) && method === 'POST') {
        interruptCalls.push(typeof init?.body === 'string' ? init.body : '');
        releaseStream?.();
        return new Response(JSON.stringify({ sessionId: 'sess-live', interrupted: true, runId: 'run-99' }), { status: 200 });
      }
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'composer ready');
    const textarea = findByTestId(container, 'coworker-chat-input')!;
    const form = findByTestId(container, 'coworker-chat-form')!;

    await act(async () => {
      typeInput(textarea, 'Hom nay co gi can duyet?');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-interrupt')), 'interrupt button visible');
    const streamingBubble = findByTestId(container, 'coworker-chat-streaming')!;
    expect(textContentOf(streamingBubble)).toContain('Dang tong hop...');

    const interruptBtn = findByTestId(container, 'coworker-chat-interrupt')!;
    expect(interruptBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(interruptBtn);
    });

    await waitUntil(() => interruptCalls.length === 1, 'interruptRun called');
    expect(JSON.parse(interruptCalls[0]!)).toEqual({ runId: 'run-99' });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-interrupted')), 'interrupted notice shown');
    expect(textContentOf(findByTestId(container, 'coworker-message-reply')!)).toContain('Dang tong hop...');
  });

  it('closes VyDrawer on Escape with dialog ARIA attributes and restores trigger focus', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ enabled: false, coworkers: [] }), { status: 200 })) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    const focusSpy = vi.fn();

    function Host() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <button
              ref={(el) => {
                triggerRef.current = el;
                if (el) {
                  (el as unknown as { focus: () => void }).focus = focusSpy;
                }
              }}
              type="button"
              data-testid="test-trigger"
              onClick={() => setOpen(true)}
            >
              Open
            </button>
            <VyDrawer
              orgId={ORG_ID}
              slug="acme"
              open={open}
              onOpenChange={setOpen}
              gmName={COWORKER_ROSTER.gm}
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              todayItems={[]}
              role="owner"
              modules={[]}
            />
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    await waitUntil(() => Boolean(findByTestId(container, 'vy-drawer')), 'drawer mounted');
    const drawer = findByTestId(container, 'vy-drawer')!;

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-status')), 'unconfigured status shown');
    const statusBox = findByTestId(container, 'coworker-chat-status')!;
    expect(statusBox.attrs.get('data-status')).toBe('unconfigured');

    await act(async () => {
      drawer.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });

    await waitUntil(() => !findByTestId(container, 'coworker-chat-drawer'), 'drawer closed on Escape');
  });

  it('keeps VyDrawerBody deterministic Today summary & shortcuts functional when unconfigured or AI is off', () => {
    apiState.queryClient.clear();
    setActiveLocale('vi');
    // Cold cache while GET /coworkers is pending: stays in loading state (never flashes composer or false aiOff).
    const loadingHtml = renderToStaticMarkup(
      <QueryClientProvider client={apiState.queryClient}>
        <I18nProvider>
          <VyDrawerBodyWrapper
            orgId={ORG_ID}
            slug="acme"
            open
            onClose={() => undefined}
            gmName={COWORKER_ROSTER.gm}
            canUseVy
            permissionsLoaded
            canViewAiBudgets
            aiMeter={METER_OFF}
            todayItems={[]}
            role="owner"
            modules={['kernel', 'notes', 'finance']}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(loadingHtml).toContain('data-testid="coworker-chat-panel"');
    expect(loadingHtml).toContain('data-chat-status="loading"');
    expect(loadingHtml).toContain('data-testid="coworker-chat-loading"');
    // Embedded in VyDrawer: single-coworker attribution and disclaimer are suppressed on unavailable states (#8388).
    expect(loadingHtml).not.toContain('data-testid="coworker-attribution"');
    expect(loadingHtml).not.toContain('data-testid="coworker-chat-disclaimer"');

    // Settled relayEnabled=false with aiOn=false: renders calm unconfigured status without attribution or disclaimer.
    apiState.queryClient.setQueryData(['coworker-chat', 'coworkers', ORG_ID], { enabled: false, coworkers: [] });
    const unconfiguredHtml = renderToStaticMarkup(
      <QueryClientProvider client={apiState.queryClient}>
        <I18nProvider>
          <VyDrawerBodyWrapper
            orgId={ORG_ID}
            slug="acme"
            open
            onClose={() => undefined}
            gmName={COWORKER_ROSTER.gm}
            canUseVy
            permissionsLoaded
            canViewAiBudgets
            aiMeter={METER_OFF}
            todayItems={[]}
            role="owner"
            modules={['kernel', 'notes', 'finance']}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(unconfiguredHtml).toContain('data-testid="coworker-chat-panel"');
    expect(unconfiguredHtml).toContain('data-chat-status="unconfigured"');
    expect(unconfiguredHtml).toContain('data-testid="coworker-chat-status"');
    expect(unconfiguredHtml).not.toContain('data-testid="coworker-attribution"');
    expect(unconfiguredHtml).not.toContain('data-testid="coworker-chat-disclaimer"');
  });

  it('shows calm loading skeleton before GET /coworkers resolves and never flashes composer when unconfigured', async () => {
    let resolveCoworkers!: (res: Response) => void;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/coworkers')) {
        return new Promise<Response>((resolve) => {
          resolveCoworkers = resolve;
        });
      }
      return new Promise<Response>(() => {});
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-loading')), 'loading skeleton visible');
    expect(findByTestId(container, 'coworker-chat-input')).toBeUndefined();

    await act(async () => {
      resolveCoworkers(new Response(JSON.stringify({ enabled: false, coworkers: [] }), { status: 200 }));
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-status')), 'unconfigured status shown');
    expect(findByTestId(container, 'coworker-chat-status')!.attrs.get('data-status')).toBe('unconfigured');
    expect(findByTestId(container, 'coworker-chat-input')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-disclaimer')).toBeUndefined();
  });

  it('maps session.error codes safely without rendering raw untrusted external text and clears streaming label', async () => {
    let errorMode: 'known' | 'unknown' = 'known';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-err',
                title: 'Kiem tra loi',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        if (errorMode === 'known') {
          return sseResponse([
            'event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-err","delta":"Phan hoi do dang"}\n\n',
            'event: session.error\ndata: {"type":"session.error","sessionId":"sess-err","code":"EXTERNAL_AGENT_TIMEOUT","message":"RAW_EXTERNAL_SECRET_STACK_TRACE"}\n\n',
          ]);
        }
        return sseResponse([
          'event: session.error\ndata: {"type":"session.error","sessionId":"sess-err","code":"VENDOR_INTERNAL_999","message":"RAW_VENDOR_LEAK"}\n\n',
        ]);
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'composer ready');
    const threadBtn = findByTestId(container, `coworker-thread-${THREAD_GM_ID}`)!;
    const sendBtn = findByTestId(container, 'coworker-chat-send')!;
    expect(threadBtn.className).toContain('max-md:min-w-11');
    expect(sendBtn.className).toContain('max-md:min-w-11');

    const textarea = findByTestId(container, 'coworker-chat-input')!;
    const form = findByTestId(container, 'coworker-chat-form')!;
    await act(async () => {
      typeInput(textarea, 'Gui cau 1');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-stream-error')), 'known stream error shown');
    const knownErrText = textContentOf(findByTestId(container, 'coworker-chat-stream-error')!);
    expect(knownErrText).toBe(viMessages.kernelErrors.codes.EXTERNAL_AGENT_TIMEOUT);
    expect(knownErrText).not.toContain('RAW_EXTERNAL_SECRET_STACK_TRACE');
    expect(textContentOf(findByTestId(container, 'coworker-chat-streaming')!)).not.toContain('đang trả lời');

    errorMode = 'unknown';
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Gui cau 2');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => textContentOf(findByTestId(container, 'coworker-chat-stream-error')!) === viMessages.coworkerChat.errorFallback,
      'unknown stream error falls back safely',
    );
    expect(textContentOf(findByTestId(container, 'coworker-chat-stream-error')!)).not.toContain('RAW_VENDOR_LEAK');
  });

  it('isolates org switches: aborts in-flight createThread/stream, clears draft & messages, and ignores stale completion', async () => {
    const ORG_B_ID = '00000000-0000-7000-8000-000000000020';
    let resolveOrgACreate!: (res: Response) => void;
    let orgACreateSignal: AbortSignal | undefined;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.includes(`/orgs/${ORG_ID}/coworkers/gm/threads`) && method === 'POST') {
        orgACreateSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveOrgACreate = resolve;
        });
      }
      return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    let setHostOrg!: (next: string) => void;
    function Host() {
      const [currentOrgId, setCurrentOrgId] = useState(ORG_ID);
      setHostOrg = setCurrentOrgId;
      return (
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={currentOrgId}
              slug={currentOrgId === ORG_ID ? 'org-a' : 'org-b'}
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'org A composer ready');
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Tin nhan mat cua Org A');
    });
    expect(findByTestId(container, 'coworker-chat-input')!.value).toBe('Tin nhan mat cua Org A');

    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(() => Boolean(orgACreateSignal), 'org A createThread started');
    expect(orgACreateSignal!.aborted).toBe(false);

    // Put fresh text in draft before switching to verify draftText clears too.
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Ban nhap bi mat');
    });

    await act(async () => {
      setHostOrg(ORG_B_ID);
    });

    await waitUntil(() => orgACreateSignal!.aborted, 'org A createThread signal aborted on org switch');
    await waitUntil(
      () => findByTestId(container, 'coworker-chat-input')?.value === '',
      'draftText cleared on org switch',
    );

    // Late completion of Org A's createThread must be ignored completely in Org B.
    await act(async () => {
      resolveOrgACreate(
        new Response(
          JSON.stringify({
            thread: {
              id: THREAD_GM_ID,
              coworkerKey: 'gm',
              externalAgentId: 'ext-gm',
              externalSessionId: 'sess-stale',
              title: 'Stale Org A thread',
              archivedAt: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
          }),
          { status: 201 },
        ),
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-empty')), 'org B stays clean');
    expect(findByTestId(container, `coworker-thread-${THREAD_GM_ID}`)).toBeUndefined();
    expect(findByTestId(container, 'coworker-message-user')).toBeUndefined();
    await waitUntil(() => apiState.queryClient.isFetching() === 0, 'org B queries settled');
  });

  it('resets transient errors on close and populates Vy (gm) composer when an initialPrompt arrives while mounted (#8388, #8434)', async () => {
    let failNextCreate = true;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: ACTIVE_ENTITLEMENTS }), { status: 200 });
      }
      if (url.includes('/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST' && failNextCreate) {
        failNextCreate = false;
        return new Response(JSON.stringify({ code: 'KILL_SWITCH_ON', message: 'Paused' }), { status: 403 });
      }
      return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    let setHostState!: (next: { open: boolean; prompt: string | null }) => void;
    function Host() {
      const [state, setState] = useState<{ open: boolean; prompt: string | null }>({ open: true, prompt: null });
      setHostState = setState;
      return (
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open={state.open}
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              initialPrompt={state.prompt}
              embedded
            />
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'composer ready');
    expect(findByTestId(container, 'coworker-chat-switcher')).toBeUndefined();

    // Trigger transient KILL_SWITCH_ON error.
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Thu gui');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => findByTestId(container, 'coworker-chat-status')?.attrs.get('data-status') === 'killSwitch',
      'killSwitch error promoted',
    );

    // Close and reopen: transient error must be cleared so composer is usable again.
    await act(async () => {
      setHostState({ open: false, prompt: null });
    });
    await act(async () => {
      setHostState({ open: true, prompt: null });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'composer restored after reopen');

    // Reopen with an initialPrompt: composer fills with the prompt while staying locked to Vy (gm).
    await act(async () => {
      setHostState({ open: false, prompt: null });
    });
    await act(async () => {
      setHostState({ open: true, prompt: 'Hom nay co gi?' });
    });
    await waitUntil(
      () =>
        findByTestId(container, 'coworker-chat-panel')?.attrs.get('data-coworker') === 'gm' &&
        findByTestId(container, 'coworker-chat-input')?.value === 'Hom nay co gi?',
      'Vy (gm) populated with initialPrompt',
    );
  });

  it('routes Finance contextual quick-prompt chips in VyDrawerBody into Vy composer and deterministic prompt card (#8434)', async () => {
    apiState.pathname = '/acme/finance';
    let resolveCoworkers!: (res: Response) => void;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Promise<Response>((resolve) => {
          resolveCoworkers = resolve;
        });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <VyDrawerBodyWrapper
              orgId={ORG_ID}
              slug="acme"
              open
              onClose={() => undefined}
              gmName={COWORKER_ROSTER.gm}
              canUseVy
              permissionsLoaded
              canViewAiBudgets
              aiMeter={METER_OK}
              todayItems={[]}
              role="owner"
              modules={['kernel', 'notes', 'finance']}
            
              canApproveFinance
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-loading')), 'loading skeleton visible before coworkers resolves');
    // No Finance chip flash above the skeleton while coworkersQuery is in flight, and feed scrolls when !chatIsReady.
    expect(findByTestId(container, 'vy-drawer-finance-prompts')).toBeUndefined();
    const loadingTabPanel = findAll(container, (n) => n.attrs.get('id') === 'vy-drawer-tabpanel-feed')[0]!;
    expect(loadingTabPanel.className).toContain('overflow-y-auto');
    expect(loadingTabPanel.className).not.toContain('overflow-hidden');

    await act(async () => {
      resolveCoworkers(new Response(JSON.stringify({ enabled: true, coworkers: ACTIVE_ENTITLEMENTS }), { status: 200 }));
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'Vy composer ready on Finance screen');
    const readyTabPanel = findAll(container, (n) => n.attrs.get('id') === 'vy-drawer-tabpanel-feed')[0]!;
    expect(readyTabPanel.className).toContain('overflow-hidden');
    expect(readyTabPanel.className).not.toContain('overflow-y-auto');
    expect(findByTestId(container, 'vy-drawer-finance-prompts')).toBeDefined();
    expect(findByTestId(container, 'coworker-chat-switcher')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-new-thread')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-disclaimer')).toBeUndefined();
    const embeddedMessages = findByTestId(container, 'coworker-chat-messages')!;
    expect(embeddedMessages.className.split(/\s+/)).toContain('relative');
    expect(embeddedMessages.className).not.toContain('rounded-xl');
    expect(embeddedMessages.className).not.toContain('border-border');
    expect(embeddedMessages.className).not.toContain('max-h-80');

    const apArChip = findByTestId(container, 'vy-finance-prompt-apAr')!;
    const cashflowChip = findByTestId(container, 'vy-finance-prompt-cashflow30d')!;
    expect(apArChip.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(apArChip);
    });
    await waitUntil(
      () => findByTestId(container, 'coworker-chat-input')?.value === viMessages.coworkerChat.financePrompts.apAr.prompt,
      'AP/AR chip populated Vy composer',
    );

    // Clicking a second Finance chip replaces the previous chip prompt cleanly.
    await act(async () => {
      clickNode(cashflowChip);
    });
    await waitUntil(
      () =>
        findByTestId(container, 'coworker-chat-input')?.value ===
        viMessages.coworkerChat.financePrompts.cashflow30d.prompt,
      'Cashflow chip replaced previous chip prompt in Vy composer',
    );
    // Live ready chat never jumps layout with offline navigation chips when typing.
    expect(findAll(container, (n) => (n.attrs.get('data-testid') ?? '').startsWith('vy-drawer-chip-'))).toHaveLength(0);
  });

  it('unlocks live DOS Claw Vy chat in CoworkerChatPanel and VyDrawer when relayEnabled is true even if aiMeter.aiOn is false (#11002)', async () => {
    let resolveCoworkers!: (res: Response) => void;
    const requestedUrls: string[] = [];
    let createdThread: {
      id: string;
      coworkerKey: 'gm';
      externalAgentId: string;
      externalSessionId: string;
      title: string;
      archivedAt: null;
      createdAt: string;
      updatedAt: string;
    } | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      requestedUrls.push(`${method} ${url}`);
      if (url.endsWith('/coworkers')) {
        return new Promise<Response>((resolve) => {
          resolveCoworkers = resolve;
        });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: createdThread ? [createdThread] : [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        createdThread = {
          id: THREAD_GM_ID,
          coworkerKey: 'gm',
          externalAgentId: 'ext-gm',
          externalSessionId: 'sess-claw',
          title: 'Kiem tra DOS Claw',
          archivedAt: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        };
        return new Response(JSON.stringify({ thread: createdThread }), { status: 201 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        return sseResponse([
          'event: agent.message\ndata: {"type":"agent.message","sessionId":"sess-claw","messageId":"m-claw","role":"assistant","text":"DOS Claw san sang"}\n\n',
          'event: session.status_idle\ndata: {"type":"session.status_idle","sessionId":"sess-claw"}\n\n',
        ]);
      }
      return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OFF_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Must query GET /coworkers even when aiMeter.aiOn is false and show loading skeleton (no false aiOff flash).
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-loading')), 'loading skeleton shown while GET /coworkers is in flight');
    expect(requestedUrls.some((u) => u.endsWith('/coworkers'))).toBe(true);
    expect(findByTestId(container, 'coworker-chat-status')).toBeUndefined();

    await act(async () => {
      resolveCoworkers(new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 }));
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-input')), 'composer unlocked with relayEnabled=true and aiOn=false');
    expect(findByTestId(container, 'coworker-chat-panel')?.attrs.get('data-chat-status')).toBe('ready');
    expect(findByTestId(container, 'coworker-chat-status')).toBeUndefined();

    // Budget stop must still strictly block even when relayEnabled=true and aiOn=false.
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OFF_STOP}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => findByTestId(container, 'coworker-chat-status')?.attrs.get('data-status') === 'budgetStop',
      'budgetStop enforced when state=stop and aiOn=false',
    );
    expect(findByTestId(container, 'coworker-chat-input')).toBeUndefined();

    // VyDrawerBody must also allow Enter submission and suppress offlineHint when DOS Claw is ready and aiOn=false.
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <VyDrawerBodyWrapper
              orgId={ORG_ID}
              slug="acme"
              open
              onClose={() => undefined}
              gmName={COWORKER_ROSTER.gm}
              canUseVy
              permissionsLoaded
              aiMeter={METER_OFF_OK}
              todayItems={[]}
              role="owner"
              modules={['kernel', 'notes', 'finance']}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => findByTestId(container, 'coworker-chat-panel')?.attrs.get('data-chat-status') === 'ready',
      'VyDrawerBody reaches ready status via DOS Claw',
    );
    const drawerInput = findByTestId(container, 'coworker-chat-input')!;
    await act(async () => {
      typeInput(drawerInput, 'Kiem tra DOS Claw');
    });
    await waitUntil(
      () => findByTestId(container, 'vy-drawer-send')?.disabled === false,
      'VyDrawerBody send button enabled via DOS Claw',
    );
    expect(textContentOf(container)).not.toContain(viMessages.nav.vyDrawer.offlineHint);

    await act(async () => {
      drawerInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 13, bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => Boolean(findByTestId(container, 'coworker-message-reply')),
      'VyDrawerBody Enter key submitted message over DOS Claw relay',
    );
    expect(requestedUrls.some((u) => u.startsWith('POST ') && u.endsWith(`/threads/${THREAD_GM_ID}/messages`))).toBe(true);
    expect(textContentOf(findByTestId(container, 'coworker-message-reply')!)).toContain('DOS Claw san sang');
    expect(findByTestId(container, 'vy-drawer-finance-prompts')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-new-thread')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-disclaimer')).toBeUndefined();
  });

  it('refetches recent turns on remount after sending a message despite 24h persisted gcTime (#13280)', async () => {
    const serverEvents: Array<Record<string, unknown>> = [
      {
        type: 'agent.message',
        sessionId: 'sess-remount',
        messageId: 'm-u1',
        role: 'user',
        text: 'Tin nhan luot 1',
      },
      {
        type: 'agent.message',
        sessionId: 'sess-remount',
        messageId: 'm-a1',
        role: 'assistant',
        text: 'Phan hoi luot 1',
      },
    ];
    let eventsFetchCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-remount',
                title: 'Remount test',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        eventsFetchCount += 1;
        return new Response(JSON.stringify({ events: [...serverEvents], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        serverEvents.push(
          { type: 'agent.message', sessionId: 'sess-remount', messageId: 'm-u2', role: 'user', text: 'Tin nhan luot 2' },
          { type: 'agent.message', sessionId: 'sess-remount', messageId: 'm-a2', role: 'assistant', text: 'Phan hoi luot 2' },
        );
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: agent.message\ndata: {"type":"agent.message","sessionId":"sess-remount","messageId":"m-a2","role":"assistant","text":"Phan hoi luot 2"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    const renderPanel = () => (
      <QueryClientProvider client={apiState.queryClient}>
        <I18nProvider>
          <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
        </I18nProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPanel());
    });
    await waitUntil(() => textContentOf(container).includes('Phan hoi luot 1'), 'initial turn 1 rendered');
    expect(eventsFetchCount).toBe(1);

    // Send turn 2 and wait for live reply.
    const textarea = findByTestId(container, 'coworker-chat-input')!;
    const form = findByTestId(container, 'coworker-chat-form')!;
    await act(async () => {
      typeInput(textarea, 'Tin nhan luot 2');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => textContentOf(container).includes('Phan hoi luot 2'), 'live turn 2 rendered');

    // Unmount and remount with the same QueryClient (simulating leaving /vy and returning).
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <div />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      root.render(renderPanel());
    });

    await waitUntil(() => eventsFetchCount >= 2 && textContentOf(container).includes('Phan hoi luot 2'), 'remount fetched turn 2');
    expect(textContentOf(container)).toContain('Phan hoi luot 1');
    expect(textContentOf(container)).toContain('Phan hoi luot 2');
  });

  it('reconciles missed earlier turns when sending while background event revalidation is still in flight (#13280)', async () => {
    const eventsKey = ['coworker-chat', 'events', ORG_ID, 'gm', THREAD_GM_ID] as const;
    // Pre-seed stale IndexedDB-like snapshot (turn 1 only) and mark invalidated like hydrateQueryCacheForBoot.
    apiState.queryClient.setQueryData(eventsKey, {
      events: [
        { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-u1', role: 'user', text: 'Luot 1 tu cache' },
        { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-a1', role: 'assistant', text: 'Tra loi 1 tu cache' },
      ],
      nextCursor: null,
    });
    await apiState.queryClient.invalidateQueries({ queryKey: eventsKey, exact: true, refetchType: 'none' });

    const serverHistory: Array<Record<string, unknown>> = [
      { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-u1', role: 'user', text: 'Luot 1 tu cache' },
      { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-a1', role: 'assistant', text: 'Tra loi 1 tu cache' },
      { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-u2', role: 'user', text: 'Luot 2 bi thieu trong cache' },
      { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-a2', role: 'assistant', text: 'Tra loi 2 tu may chu' },
    ];

    let eventsCallIndex = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-reval',
                title: 'Reval send test',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        eventsCallIndex += 1;
        if (eventsCallIndex === 1) {
          // Hold initial pre-send revalidation (which only knows turns 1 & 2) until aborted on send.
          const preSendSnapshot = [...serverHistory];
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
          return new Response(JSON.stringify({ events: preSendSnapshot, nextCursor: null }), { status: 200 });
        }
        return new Response(JSON.stringify({ events: [...serverHistory], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        serverHistory.push(
          { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-u3', role: 'user', text: 'Luot 3 gui som' },
          { type: 'agent.message', sessionId: 'sess-reval', messageId: 'm-a3', role: 'assistant', text: 'Tra loi 3 live' },
        );
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: agent.message\ndata: {"type":"agent.message","sessionId":"sess-reval","messageId":"m-a3","role":"assistant","text":"Tra loi 3 live"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Cached turn 1 renders immediately on Frame 1 while initial revalidation is still in flight.
    await waitUntil(() => textContentOf(container).includes('Tra loi 1 tu cache'), 'cached turn 1 rendered immediately');
    await waitUntil(() => eventsCallIndex === 1, 'initial background revalidation started');

    // User sends turn 3 BEFORE the initial revalidation finishes.
    const textarea = findByTestId(container, 'coworker-chat-input')!;
    const form = findByTestId(container, 'coworker-chat-form')!;
    await act(async () => {
      typeInput(textarea, 'Luot 3 gui som');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // Post-send resync cancels the pre-send request, runs a fresh post-stream fetch, and restores turn 2 alongside turn 3.
    await waitUntil(
      () =>
        eventsCallIndex >= 2 &&
        textContentOf(container).includes('Tra loi 2 tu may chu') &&
        textContentOf(container).includes('Tra loi 3 live'),
      'post-send resync restored missed turn 2 alongside turn 3',
    );
    expect(textContentOf(container)).toContain('Tra loi 1 tu cache');
    expect(textContentOf(container)).toContain('Tra loi 2 tu may chu');
    expect(textContentOf(container)).toContain('Tra loi 3 live');
  });

  it('restores missed earlier history when user presses Stop or stream fails after first event during initial revalidation (#13280)', async () => {
    const eventsKey = ['coworker-chat', 'events', ORG_ID, 'gm', THREAD_GM_ID] as const;
    const seedStaleSnapshot = async () => {
      apiState.queryClient.clear();
      apiState.queryClient.setQueryData(eventsKey, {
        events: [
          { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-u1', role: 'user', text: 'Luot 1 cu' },
          { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-a1', role: 'assistant', text: 'Tra loi 1 cu' },
        ],
        nextCursor: null,
      });
      await apiState.queryClient.invalidateQueries({ queryKey: eventsKey, exact: true, refetchType: 'none' });
    };

    // Case A: Pressing Stop during a turn sent while initial revalidation is in flight.
    await seedStaleSnapshot();
    const stopServerHistory: Array<Record<string, unknown>> = [
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-u1', role: 'user', text: 'Luot 1 cu' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-a1', role: 'assistant', text: 'Tra loi 1 cu' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-u2', role: 'user', text: 'Luot 2 bi thieu' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-a2', role: 'assistant', text: 'Tra loi 2 sau Stop' },
    ];
    let stopEventsCalls = 0;
    let releaseStopStream!: () => void;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-rec',
                title: 'Stop recovery test',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        stopEventsCalls += 1;
        if (stopEventsCalls === 1) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        }
        return new Response(JSON.stringify({ events: [...stopServerHistory], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('event: session.status_running\ndata: {"type":"session.status_running","sessionId":"sess-rec","runId":"run-stop"}\n\n'),
            );
            controller.enqueue(
              encoder.encode('event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-rec","messageId":"m-part","delta":"Dang tra loi..."}\n\n'),
            );
            releaseStopStream = () => {
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/interrupt`) && method === 'POST') {
        releaseStopStream?.();
        return new Response(JSON.stringify({ sessionId: 'sess-rec', interrupted: true, runId: 'run-stop' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => textContentOf(container).includes('Tra loi 1 cu') && stopEventsCalls === 1, 'cached turn 1 shown while reval pending');
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Hoi roi bam Stop');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-interrupt')), 'interrupt button visible');
    await act(async () => {
      clickNode(findByTestId(container, 'coworker-chat-interrupt')!);
    });
    await waitUntil(
      () => stopEventsCalls >= 2 && textContentOf(container).includes('Tra loi 2 sau Stop'),
      'Stop triggered post-interrupt resync and restored missed turn 2',
    );

    // Case B: Mid-stream connection failure after the first SSE event while initial revalidation was in flight.
    await act(async () => {
      root.render(<div />);
    });
    await seedStaleSnapshot();
    const errorServerHistory: Array<Record<string, unknown>> = [
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-u1', role: 'user', text: 'Luot 1 cu' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-a1', role: 'assistant', text: 'Tra loi 1 cu' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-u2', role: 'user', text: 'Luot 2 sau loi' },
      { type: 'agent.message', sessionId: 'sess-rec', messageId: 'm-a2', role: 'assistant', text: 'Tra loi 2 sau loi mang' },
    ];
    let errEventsCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: THREAD_GM_ID,
                coworkerKey: 'gm',
                externalAgentId: 'ext-gm',
                externalSessionId: 'sess-rec',
                title: 'Mid-stream error recovery test',
                archivedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        errEventsCalls += 1;
        if (errEventsCalls === 1) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        }
        return new Response(JSON.stringify({ events: [...errorServerHistory], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-rec","messageId":"m-drop","delta":"Nua chung..."}\n\n'),
            );
            controller.error(new TypeError('network stream dropped'));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => textContentOf(container).includes('Tra loi 1 cu') && errEventsCalls === 1, 'cached turn 1 shown for error case');
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Hoi roi rot mang');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => errEventsCalls >= 2 && textContentOf(container).includes('Tra loi 2 sau loi mang'),
      'mid-stream error after first event triggered recovery and restored missed turn 2',
    );
  });

  it('never shows a third-party MCP disconnected banner for first-party Vy, uses a concise single-line composer placeholder, and strips internal org context framing (#13553)', async () => {
    const coworkersPayload: Record<string, unknown> = {
      enabled: true,
      coworkers: ACTIVE_ENTITLEMENTS,
      mcpConnected: false,
      mcpStatusScope: 'org',
    };
    const mockThreads = [
      {
        id: THREAD_GM_ID,
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-first-party',
        title: 'Cash forecast',
        archivedAt: null,
        createdAt: '2026-12-28T00:00:00Z',
        updatedAt: '2026-12-28T00:00:00Z',
      },
    ];
    const framedUserText = [
      'Dự báo dòng tiền 30 ngày tới',
      '',
      '<<<LUDY_FIRST_PARTY_ORG_CONTEXT_V1>>>',
      '[LUDY SYSTEM CONTEXT - FIRST-PARTY VY LIVE ORG DATA]',
      '<ludy_org_live_data>',
      '{"finance":{"openingCash":"50000000"}}',
      '</ludy_org_live_data>',
      '<<<END_LUDY_FIRST_PARTY_ORG_CONTEXT_V1>>>',
    ].join('\n');

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify(coworkersPayload), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?')) {
        return new Response(JSON.stringify({ threads: mockThreads }), { status: 200 });
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_GM_ID}/events`)) {
        return new Response(
          JSON.stringify({
            events: [
              {
                type: 'agent.message',
                sessionId: 'sess-first-party',
                messageId: 'u-1',
                role: 'user',
                text: framedUserText,
              },
              {
                type: 'agent.message',
                sessionId: 'sess-first-party',
                messageId: 'a-1',
                role: 'assistant',
                text: 'Số dư tiền mặt hiện tại là 50.000.000 đ.',
              },
            ],
            nextCursor: null,
            cached: true,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/attachments')) {
        return new Response(JSON.stringify({ attachments: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              layout="workspace"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => textContentOf(container).includes('Số dư tiền mặt hiện tại là 50.000.000 đ.'),
      'cached transcript rendered',
    );

    // First-party Vy must NEVER show third-party MCP disconnected warning banner or link.
    expect(findByTestId(container, 'coworker-chat-mcp-banner')).toBeUndefined();
    expect(findByTestId(container, 'coworker-chat-mcp-link')).toBeUndefined();
    expect(textContentOf(container)).not.toContain('chưa kết nối dữ liệu tổ chức qua MCP');
    expect(textContentOf(container)).not.toContain('Connections & MCP');

    // Internal <ludy_org_live_data> framing must NEVER appear in displayed user messages.
    const userMsg = findByTestId(container, 'coworker-message-user');
    expect(userMsg).toBeDefined();
    expect(userMsg!.className.split(/\s+/)).toContain('relative');
    expect(textContentOf(userMsg!)).toContain('Dự báo dòng tiền 30 ngày tới');
    expect(textContentOf(userMsg!)).not.toContain('ludy_org_live_data');
    expect(textContentOf(userMsg!)).not.toContain('LUDY_FIRST_PARTY_ORG_CONTEXT_V1');

    // Composer placeholder is concise for 375px viewports and uses single-line truncation.
    const composer = findByTestId(container, 'coworker-chat-input');
    expect(composer).toBeDefined();
    const placeholder = composer?.attrs.get('placeholder') ?? '';
    expect(placeholder.length).toBeGreaterThan(0);
    expect(placeholder.length).toBeLessThanOrEqual(40);
    expect(composer?.className).toContain('placeholder:truncate');
  });

  it('renders 1-click new-conversation recovery CTA on EXTERNAL_AGENT_REJECTED/NOT_FOUND and localized billing error on 402 (#13485)', async () => {
    const onNewThread = vi.fn();
    let mode: 'http_rejected' | 'stream_not_found' | 'http_billing' = 'http_rejected';
    const freshThreadId = '00000000-0000-7000-8000-000000000109';
    const mockThreads = [
      {
        id: THREAD_GM_ID,
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-err',
        title: 'Stale thread',
        archivedAt: null,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(
          JSON.stringify({
            enabled: true,
            coworkers: ACTIVE_ENTITLEMENTS,
            mcpConnected: true,
            mcpStatusScope: 'org',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: mockThreads }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        const freshThread = {
          id: freshThreadId,
          coworkerKey: 'gm',
          externalAgentId: 'ext-gm',
          externalSessionId: 'sess-fresh',
          title: 'Fresh thread',
          archivedAt: null,
          createdAt: '2026-12-02T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
        };
        if (!mockThreads.some((item) => item.id === freshThread.id)) {
          mockThreads.unshift(freshThread);
        }
        return new Response(JSON.stringify({ thread: freshThread }), { status: 201 });
      }
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
      }
      if (url.endsWith('/messages') && method === 'POST') {
        if (mode === 'http_rejected') {
          return new Response(
            JSON.stringify({
              code: 'EXTERNAL_AGENT_REJECTED',
              message: 'Yêu cầu trò chuyện bị cổng đồng nghiệp AI từ chối',
            }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        }
        if (mode === 'stream_not_found') {
          return sseResponse([
            'event: session.error\ndata: {"type":"session.error","sessionId":"sess-fresh","code":"EXTERNAL_AGENT_NOT_FOUND","message":"not found","retryable":false}\n\n',
          ]);
        }
        return new Response(
          JSON.stringify({
            code: 'EXTERNAL_AGENT_BILLING_REQUIRED',
            message: 'Tài khoản cổng đồng nghiệp AI đã hết hạn mức hoặc chưa sẵn sàng thanh toán',
          }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              onNewThread={onNewThread}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        Boolean(findByTestId(container, 'coworker-chat-input')) &&
        Boolean(findByTestId(container, 'coworker-chat-empty')),
      'composer ready and initial history hydrated',
    );

    // Case 1: HTTP 422 EXTERNAL_AGENT_REJECTED renders recovery CTA; clicking it clears error & notifies onNewThread.
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Thu gui tin');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-error-new-thread')), 'action error recovery CTA visible');

    const actionCta = findByTestId(container, 'coworker-chat-error-new-thread')!;
    expect(actionCta.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(actionCta);
    });
    expect(onNewThread).toHaveBeenCalledTimes(1);
    expect(findByTestId(container, 'coworker-chat-action-error')).toBeUndefined();

    // Case 2: Mid-stream session.error EXTERNAL_AGENT_NOT_FOUND also shows recovery CTA.
    mode = 'stream_not_found';
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Thu stream not found');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-stream-error')), 'stream error visible');
    expect(findByTestId(container, 'coworker-chat-error-new-thread')).toBeDefined();

    // Case 3: HTTP 402 EXTERNAL_AGENT_BILLING_REQUIRED shows localized Vietnamese billing error without stale-thread CTA.
    mode = 'http_billing';
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Thu billing');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-action-error')), 'billing action error visible');
    expect(textContentOf(findByTestId(container, 'coworker-chat-action-error')!)).toContain('hết hạn mức');
    expect(findByTestId(container, 'coworker-chat-error-new-thread')).toBeUndefined();
  });

  it('renders streamingLabel once across empty, tool-trace, partial-text, and finished states (#13949)', async () => {
    const encoder = new TextEncoder();
    const streamingLabel = viMessages.coworkerChat.streamingLabel.replace('{name}', COWORKER_ROSTER.gm);
    const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [ACTIVE_ENTITLEMENTS[0]] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        return new Response(
          JSON.stringify({
            thread: {
              id: THREAD_GM_ID,
              coworkerKey: 'gm',
              externalAgentId: 'ext-gm',
              externalSessionId: 'sess-label',
              title: 'Kiem tra nhan',
              archivedAt: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith(`/threads/${THREAD_GM_ID}/messages`) && method === 'POST') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode('event: session.status_running\ndata: {"type":"session.status_running","sessionId":"sess-label","runId":"run-label-1"}\n\n'),
            );
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        Boolean(findByTestId(container, 'coworker-chat-input')) &&
        Boolean(findByTestId(container, 'coworker-chat-empty')),
      'composer ready and initial history hydrated',
    );
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Kiem tra trang thai streaming');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // 1. Streaming with empty text: rendered once in body with role="status" and pulse indicator.
    await waitUntil(
      () => Boolean(findByTestId(container, 'coworker-chat-interrupt')) && streamController !== undefined,
      'stream running',
    );
    const controller = streamController!;
    const emptyBubble = findByTestId(container, 'coworker-chat-streaming')!;
    expect(countOccurrences(textContentOf(emptyBubble), streamingLabel)).toBe(1);
    const statusEl = findAll(emptyBubble, (n) => n.attrs.get('role') === 'status')[0];
    expect(statusEl).toBeDefined();
    expect(textContentOf(statusEl!)).toContain(streamingLabel);
    const pulseDot = findAll(statusEl!, (n) => n.className.includes('animate-pulse'))[0];
    expect(pulseDot).toBeDefined();
    expect(pulseDot!.className).toContain('motion-reduce:animate-none');
    expect(pulseDot!.attrs.get('aria-hidden')).toBe('true');

    // 2. Streaming with tool trace + empty text: still rendered once in body with role="status".
    await act(async () => {
      controller.enqueue(
        encoder.encode(
          'event: agent.tool_call\ndata: {"type":"agent.tool_call","sessionId":"sess-label","runId":"run-label-1","toolCallId":"tc-1","tool":"tasks.list"}\n\n',
        ),
      );
    });
    await waitUntil(() => {
      const bubble = findByTestId(container, 'coworker-chat-streaming');
      return Boolean(bubble && findByTestId(bubble, 'vy-tool-trace'));
    }, 'tool trace visible');
    const toolBubble = findByTestId(container, 'coworker-chat-streaming')!;
    expect(countOccurrences(textContentOf(toolBubble), streamingLabel)).toBe(1);
    expect(findAll(toolBubble, (n) => n.attrs.get('role') === 'status').length).toBe(1);

    // 3. Streaming with partial text: moves to header span, still rendered once without body role="status".
    await act(async () => {
      controller.enqueue(
        encoder.encode(
          'event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-label","runId":"run-label-1","messageId":"m-label","delta":"Dang phan tich..."}\n\n',
        ),
      );
    });
    await waitUntil(() => {
      const bubble = findByTestId(container, 'coworker-chat-streaming');
      return Boolean(bubble && textContentOf(bubble).includes('Dang phan tich...'));
    }, 'partial text visible');
    const partialBubble = findByTestId(container, 'coworker-chat-streaming')!;
    expect(countOccurrences(textContentOf(partialBubble), streamingLabel)).toBe(1);
    expect(findAll(partialBubble, (n) => n.attrs.get('role') === 'status').length).toBe(0);

    // 4. Streaming ends: streamingLabel count is 0.
    await act(async () => {
      controller.enqueue(
        encoder.encode('event: session.status_idle\ndata: {"type":"session.status_idle","sessionId":"sess-label","runId":"run-label-1"}\n\n'),
      );
      controller.close();
    });
    await waitUntil(
      () => !findByTestId(container, 'coworker-chat-streaming') && !findByTestId(container, 'coworker-chat-interrupt'),
      'streaming ended',
    );
    const endedBubble = findByTestId(container, 'coworker-chat-streaming');
    expect(endedBubble ? countOccurrences(textContentOf(endedBubble), streamingLabel) : 0).toBe(0);
    expect(countOccurrences(textContentOf(container), streamingLabel)).toBe(0);
  });
});
