// SPDX-License-Identifier: AGPL-3.0-only
// Tool trace, connect cards and task/proposal chips on Vy's turns (#13586): state reducer, tainted input, allowlisted destinations.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ mcpEnabled: true }));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ mcpEnabled: config.mcpEnabled }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, hash, children, ...rest }: { to: string; params: { slug: string }; hash?: string; children?: ReactNode }) => (
    <a href={`${to.replace('$slug', params.slug)}${hash ? `#${hash}` : ''}`} {...rest}>
      {children}
    </a>
  ),
}));

const { applyStreamEventToChatState, createInitialChatState, parseCoworkerStreamEvent, replayEventsToChatState } = await import(
  '../src/lib/coworker-chat.ts'
);
const { areCoworkerChatStatesEquivalent } = await import('../src/lib/coworker-chat-cache.ts');
const { VY_CONNECTORS, VY_CONNECT_CARD_TARGETS, entityRefsOf, missingConnectorsOf, entityRefOfPath } = await import(
  '../src/lib/vy-tool-trace.ts'
);
const { VyToolTrace } = await import('../src/components/vy/vy-tool-trace.tsx');
const { VyInlineConnectCard } = await import('../src/components/vy/vy-inline-connect-card.tsx');
const { VyEntityChip } = await import('../src/components/vy/vy-entity-chip.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const TASK = '01950000-0000-7000-8000-0000000000aa';
const PROPOSAL = '01950000-0000-7000-8000-0000000000bb';
const render = (node: ReactNode) => renderToStaticMarkup(<I18nProvider>{node}</I18nProvider>);

function events(...raw: Record<string, unknown>[]) {
  return raw.map((item) => {
    const event = parseCoworkerStreamEvent({ sessionId: 's1', ...item });
    if (event === null) throw new Error('event was dropped');
    return event;
  });
}

const CALL = { type: 'agent.tool_call', toolCallId: 'c1', tool: 'tasks.list' };
const RESULT = { type: 'agent.tool_result', toolCallId: 'c1', status: 'ok', durationMs: 1200, summary: '2 việc' };
const REPLY = { type: 'agent.message', messageId: 'a1', role: 'assistant', text: 'Xong.' };

afterEach(() => {
  config.mcpEnabled = true;
  setActiveLocale('vi');
});

describe('chat state with tool events', () => {
  it('shows a call as running, completes it, then moves it onto the reply', () => {
    const [call, result, reply] = events(CALL, RESULT, REPLY);
    let state = applyStreamEventToChatState(createInitialChatState(), call!);
    expect(state.streamingTools).toEqual([{ id: 'c1', tool: 'tasks.list', status: 'running' }]);
    state = applyStreamEventToChatState(state, result!);
    const done = [{ id: 'c1', tool: 'tasks.list', status: 'ok', durationMs: 1200, summary: '2 việc' }];
    expect(state.streamingTools).toEqual(done);
    state = applyStreamEventToChatState(state, reply!);
    expect(state.streamingTools).toBeUndefined();
    expect(state.messages[0]?.tools).toEqual(done);
  });

  it('keeps the earlier tools of a reply that is sent again, once each', () => {
    const second = { ...RESULT, toolCallId: 'c2' };
    const state = replayEventsToChatState(events(RESULT, REPLY, second, REPLY, second, REPLY));
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.tools?.map((step) => step.id)).toEqual(['c1', 'c2']);
  });

  it('keeps the tools on a reply that ends with the idle event, and does not leak them into the next turn', () => {
    const state = replayEventsToChatState(
      events(
        RESULT,
        { type: 'agent.message_delta', delta: 'Chào' },
        { type: 'session.status_idle' },
        { type: 'agent.message', messageId: 'a2', role: 'assistant', text: 'Tiếp' },
      ),
    );
    expect(state.messages.map((message) => message.tools?.length ?? 0)).toEqual([1, 0]);
  });

  it('keeps the tools of a turn without text on that turn, also when the cache holds no idle event', () => {
    const user = (id: string) => ({ type: 'agent.message', messageId: id, role: 'user', text: 'Hỏi' });
    const second = { type: 'agent.message', messageId: 'a2', role: 'assistant', text: 'Tiếp' };
    const shape = (...raw: Record<string, unknown>[]) =>
      replayEventsToChatState(events(...raw)).messages.map((message) => [message.role, message.text, message.tools?.length ?? 0]);

    expect(shape(user('u1'), RESULT, user('u2'), second)).toEqual([
      ['user', 'Hỏi', 0],
      ['coworker', '', 1],
      ['user', 'Hỏi', 0],
      ['coworker', 'Tiếp', 0],
    ]);
    expect(shape(user('u1'), REPLY, RESULT, user('u2'), second)).toEqual([
      ['user', 'Hỏi', 0],
      ['coworker', 'Xong.', 1],
      ['user', 'Hỏi', 0],
      ['coworker', 'Tiếp', 0],
    ]);
    expect(shape(user('u1'), RESULT, { type: 'session.status_idle' })).toEqual(shape(user('u1'), RESULT));
  });

  it('drops pending tools on an error, and leaves a turn without tool events unchanged', () => {
    expect(replayEventsToChatState(events(CALL, { type: 'session.error', code: 'X', message: '' })).streamingTools).toBeUndefined();
    expect(replayEventsToChatState(events(REPLY)).messages[0]).not.toHaveProperty('tools');
  });

  it('treats a replay with other tools as a different transcript', () => {
    const withTools = replayEventsToChatState(events(RESULT, REPLY));
    expect(areCoworkerChatStatesEquivalent(withTools, replayEventsToChatState(events(RESULT, REPLY)))).toBe(true);
    expect(areCoworkerChatStatesEquivalent(withTools, replayEventsToChatState(events(REPLY)))).toBe(false);
  });

  it('keeps only known connectors, record types and UUIDs', () => {
    const [event] = events({
      ...RESULT,
      tool: 'tasks\u202e.list',
      missingConnector: 'https://evil.test',
      refs: [{ type: 'task', id: TASK }, { type: 'task', id: 'javascript:alert(1)' }, { type: 'invoice', id: TASK }, null],
    });
    expect(event).toMatchObject({ refs: [{ type: 'task', id: TASK }] });
    expect(event).not.toHaveProperty('missingConnector');
    expect(JSON.stringify(event)).not.toContain('\u202e');
    expect(parseCoworkerStreamEvent({ type: 'agent.tool_call', sessionId: 's1' })).toBeNull();
    expect(events({ ...CALL, tool: 'tool' })[0]).toMatchObject({ tool: null });
  });
});

describe('references of a turn', () => {
  const tools = [{ id: 'c1', tool: null, status: 'ok' as const, refs: [{ type: 'task' as const, id: TASK }] }];

  it('takes structured references, and a path in the text only for a record the member already sees', () => {
    const text = `Xem /acme/inbox/${PROPOSAL} và /acme/tasks/${TASK}`;
    expect(entityRefsOf({ text, tools }, () => false)).toEqual([{ type: 'task', id: TASK }]);
    expect(entityRefsOf({ text, tools }, () => true)).toEqual([
      { type: 'task', id: TASK },
      { type: 'proposal', id: PROPOSAL },
    ]);
  });

  it('reads the task or proposal of a Today path and nothing else', () => {
    expect(entityRefOfPath(`/acme/tasks/${TASK}`)).toEqual({ type: 'task', id: TASK });
    expect(entityRefOfPath(`/acme/inbox/${PROPOSAL}?entity=${TASK}`)).toEqual({ type: 'proposal', id: PROPOSAL });
    expect(entityRefOfPath('/acme/inbox')).toBeNull();
    expect(entityRefOfPath('/acme/tasks/t1')).toBeNull();
    expect(entityRefOfPath(`/acme/social/inbox/${PROPOSAL}`)).toBeNull();
  });
});

describe('components', () => {
  it('renders no trace without tool events, and a collapsed one otherwise', () => {
    expect(render(<VyToolTrace steps={undefined} />)).toBe('');
    expect(render(<VyToolTrace steps={[]} live />)).toBe('');
    const steps = [{ id: 'c1', tool: '<b>x</b>', status: 'ok' as const }, { id: 'c2', tool: null, status: 'running' as const }];
    const idle = render(<VyToolTrace steps={steps} />);
    expect(idle).toContain('Đã dùng 2 công cụ');
    expect(idle).toContain('aria-expanded="false"');
    expect(idle).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(idle).toContain('Chưa có kết quả');
    expect(render(<VyToolTrace steps={steps} live />)).toContain('Đang xử lý...');
    setActiveLocale('en');
    expect(render(<VyToolTrace steps={steps.slice(0, 1)} />)).toContain('Used 1 tool<');
  });

  it('links a connect card only to its fixed in-app route', () => {
    expect(VY_CONNECTORS.map((connector) => VY_CONNECT_CARD_TARGETS[connector].to)).toEqual([
      '/$slug/ai-connections',
      '/$slug/settings/sales',
      '/$slug/settings/sales',
    ]);
    expect(render(<VyInlineConnectCard connector="google_calendar" slug="acme" installedModules={['crm']} />)).toContain(
      'href="/acme/settings/sales#booking-settings"',
    );
    expect(render(<VyInlineConnectCard connector="gmail" slug="acme" installedModules={['crm']} />)).toContain('href="/acme/settings/sales#rep-mailbox"');
    expect(render(<VyInlineConnectCard connector="ludy_mcp" slug="acme" installedModules={['crm']} />)).toContain('href="/acme/ai-connections"');
    expect(render(<VyInlineConnectCard connector="gmail" slug="acme" installedModules={[]} />)).toBe('');
    expect(render(<VyInlineConnectCard connector="gmail" slug="acme" installedModules={['crm']} canConnectPersonal={false} />)).toBe('');
    expect(render(<VyInlineConnectCard connector="google_calendar" slug="acme" installedModules={['crm']} canConnectPersonal={false} />)).toBe('');
    expect(render(<VyInlineConnectCard connector="ludy_mcp" slug="acme" installedModules={['crm']} canConnectPersonal={false} />)).toContain(
      'href="/acme/ai-connections"',
    );
    config.mcpEnabled = false;
    expect(render(<VyInlineConnectCard connector="ludy_mcp" slug="acme" installedModules={['crm']} />)).toBe('');
    expect(missingConnectorsOf([{ id: 'c1', tool: null, status: 'error', missingConnector: 'gmail' }])).toEqual(['gmail']);
  });

  it('labels a chip from the member own list, or by its kind when the record is not there', () => {
    const entity = { type: 'task' as const, id: TASK };
    const known = render(<VyEntityChip entity={entity} known={{ title: 'Đối chiếu công nợ', lifecycleStatus: 'working' }} onOpen={() => {}} />);
    expect(known).toContain('Đối chiếu công nợ');
    expect(known).toContain('Đang chạy');
    expect(render(<VyEntityChip entity={entity} known={null} onOpen={() => {}} />)).toContain('Công việc');
  });
});
