// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for the Web Meetings create form and retention card (#9998): an invalid transcript no longer blocks a picked recording,
// unchecking "keep video" drops the stale video, controls lock while a transcript is read or the meeting is sent, and double submits make one write.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type FormEvent, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CREATED_MEETING = '00000000-0000-4000-8000-000000009998';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  consentPolicy: 'standard' as 'standard' | 'strict',
  createCalls: [] as Array<Record<string, unknown>>,
  createGate: null as Deferred<void> | null,
  settingsSetCalls: [] as Array<Record<string, unknown>>,
  settingsGate: null as Deferred<void> | null,
  extractGate: null as Deferred<{ text: string }> | null,
  uploadCalls: [] as Array<{ meetingId: string; kind: string; file: File }>,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => () => undefined,
    useRouter: () => undefined,
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/components/form-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    FormPanel: (props: {
      testId?: string;
      onClose: () => void;
      onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
      footer: ReactNode | ((requestClose: () => void) => ReactNode);
      children: ReactNode;
    }) =>
      h(
        'div',
        { 'data-testid': props.testId },
        h(
          'form',
          { onSubmit: props.onSubmit },
          props.children,
          typeof props.footer === 'function' ? props.footer(props.onClose) : props.footer,
        ),
      ),
  };
});

vi.mock('../src/lib/recording-controller.ts', () => {
  const snapshot = { phase: 'idle', error: null, busyId: null, withVideo: false, slug: 'acme', meetingId: null, stream: null };
  return {
    getRecorderSnapshot: () => snapshot,
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 0,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: async () => [],
      chunks: async () => [],
      remove: async () => undefined,
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetings.consentPolicy.get') return { policy: state.consentPolicy };
                if (route === 'org.get') return { id: 'org-acme', name: 'acme', slug: 'acme', role: 'owner', permissions: [], members: [] };
                if (route === 'meetings.settings.get') return { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 365 };
                if (route === 'me.get') return { userId: 'u1' };
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.create') {
              state.createCalls.push(input);
              if (state.createGate) await state.createGate.promise;
              return { meetingId: CREATED_MEETING };
            }
            if (route === 'meetings.settings.set') {
              state.settingsSetCalls.push(input);
              if (state.settingsGate) await state.settingsGate.promise;
              return {};
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    client: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(async (meetingId: string, kind: string, file: File) => {
      state.uploadCalls.push({ meetingId, kind, file });
    }),
    extractMeetingTranscriptDocx: vi.fn(async () => {
      if (state.extractGate) return state.extractGate.promise;
      return { text: '' };
    }),
    sendLiveChunk: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NewMeetingFormPanel, RetentionSettingsCard } = await import('../src/routes/meetings.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function pickFile(node: FakeDomNode, file: File | null): void {
  (node as unknown as { files: File[] }).files = file ? [file] : [];
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function checkboxInput(container: FakeDomNode, id: string): FakeDomNode {
  const root = container.querySelector(`#${id}`);
  if (!root) throw new Error(`Checkbox #${id} not found`);
  const input = root.tagName === 'INPUT' ? root : root.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error(`Checkbox input for #${id} not found`);
  return input;
}

function setCheckbox(container: FakeDomNode, id: string, checked: boolean): void {
  const input = checkboxInput(container, id);
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function isCheckboxDisabled(container: FakeDomNode, id: string): boolean {
  const root = container.querySelector(`#${id}`);
  if (!root) throw new Error(`Checkbox #${id} not found`);
  return (
    root.disabled ||
    root.getAttribute('aria-disabled') === 'true' ||
    root.hasAttribute('data-disabled') ||
    checkboxInput(container, id).disabled
  );
}

function submitForm(container: FakeDomNode): void {
  container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function submitButton(container: FakeDomNode): FakeDomNode {
  return container.querySelector('button[type="submit"]')!;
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

describe('NewMeetingFormPanel and RetentionSettingsCard resilience (#9998)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.consentPolicy = 'standard';
    state.createCalls = [];
    state.createGate = null;
    state.settingsSetCalls = [];
    state.settingsGate = null;
    state.extractGate = null;
    state.uploadCalls = [];
    setOrgModules(['kernel', 'meetings']);
    setActiveLocale('vi');
  });

  afterEach(async () => {
    state.createGate?.resolve();
    state.settingsGate?.resolve();
    state.extractGate?.resolve({ text: '' });
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    setActiveLocale('vi');
  });

  async function mountNode(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  const mountForm = () => mountNode(<NewMeetingFormPanel onClose={() => undefined} onCreated={() => undefined} />);

  it('clears a refused transcript once an audio file is picked, so the meeting can be created', async () => {
    const container = await mountForm();
    await act(async () => {
      typeInput(container.querySelector('#meeting-title')!, 'Họp khách hàng');
    });
    const transcriptInput = container.querySelector('#meeting-transcript-file')!;
    valueSetter.call(transcriptInput, 'C:\\fakepath\\bien-ban.doc');
    await act(async () => {
      pickFile(transcriptInput, new File(['old'], 'bien-ban.doc', { type: 'application/msword' }));
    });
    await waitUntil(() => container.querySelector('#meeting-transcript-file-error') !== null, 'transcript problem shown');
    expect(submitButton(container).disabled).toBe(true);

    const audio = new File(['audio-bytes'], 'hop.m4a', { type: 'audio/mp4' });
    await act(async () => {
      pickFile(container.querySelector('#meeting-audio')!, audio);
    });
    expect(container.querySelector('#meeting-transcript-file-error')).toBeNull();
    expect(container.querySelector('#meeting-transcript-file')!.getAttribute('aria-invalid')).not.toBe('true');
    expect(container.querySelector('#meeting-transcript-file')!.value).toBe('');
    expect(submitButton(container).disabled).toBe(false);

    await act(async () => {
      submitForm(container);
    });
    await waitUntil(() => state.uploadCalls.length === 1, 'audio uploaded');
    expect(state.createCalls).toHaveLength(1);
    expect(state.uploadCalls[0]).toMatchObject({ meetingId: CREATED_MEETING, kind: 'audio' });
  });

  it('drops the picked video when "keep video" is unchecked, re-enabling the transcript input', async () => {
    const container = await mountForm();
    await act(async () => {
      setCheckbox(container, 'keep-video', true);
    });
    await waitUntil(() => container.querySelector('#meeting-video') !== null, 'video input shown');
    await act(async () => {
      pickFile(container.querySelector('#meeting-video')!, new File(['video'], 'hop.mp4', { type: 'video/mp4' }));
    });
    expect(container.querySelector('#meeting-transcript-file')!.disabled).toBe(true);
    expect(container.querySelector('#meeting-transcript-file-off')).not.toBeNull();

    await act(async () => {
      setCheckbox(container, 'keep-video', false);
    });
    expect(container.querySelector('#meeting-video')).toBeNull();
    expect(container.querySelector('#meeting-transcript-file')!.disabled).toBe(false);
    expect(container.querySelector('#meeting-transcript-file-off')).toBeNull();
  });

  it('locks keep-video and the video input while a .docx transcript is extracted', async () => {
    state.extractGate = deferred<{ text: string }>();
    const container = await mountForm();
    await act(async () => {
      setCheckbox(container, 'keep-video', true);
    });
    await waitUntil(() => container.querySelector('#meeting-video') !== null, 'video input shown');
    await act(async () => {
      pickFile(
        container.querySelector('#meeting-transcript-file')!,
        new File(['PK'], 'bien-ban.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="transcript-file-reading"]') !== null, 'extracting shown');
    expect(isCheckboxDisabled(container, 'keep-video')).toBe(true);
    expect(container.querySelector('#meeting-video')!.disabled).toBe(true);
    expect(container.querySelector('#meeting-audio')!.disabled).toBe(true);
  });

  it('locks every option and file control while the meeting is being created', async () => {
    state.consentPolicy = 'strict';
    state.createGate = deferred<void>();
    const container = await mountForm();
    await waitUntil(() => container.querySelector('#consent-agreed') !== null, 'strict consent box rendered');
    await act(async () => {
      typeInput(container.querySelector('#meeting-title')!, 'Họp nội bộ');
      setSelectValue(container.querySelector('#consent-method')!, 'in_writing');
    });
    await act(async () => {
      setCheckbox(container, 'consent-agreed', true);
    });
    await act(async () => {
      setCheckbox(container, 'keep-video', true);
    });
    await waitUntil(() => container.querySelector('#meeting-video') !== null, 'video input shown');
    expect(submitButton(container).disabled).toBe(false);

    await act(async () => {
      submitForm(container);
    });
    await waitUntil(() => state.createCalls.length === 1, 'create in flight');
    for (const id of ['meeting-lang', 'meeting-vis', 'meeting-audio', 'meeting-transcript-file', 'meeting-video', 'consent-method']) {
      expect(container.querySelector(`#${id}`)!.disabled, id).toBe(true);
    }
    expect(isCheckboxDisabled(container, 'keep-video')).toBe(true);
    expect(isCheckboxDisabled(container, 'consent-agreed')).toBe(true);
    expect(submitButton(container).disabled).toBe(true);
  });

  it('sends meetings.create once for two submits in the same frame', async () => {
    state.createGate = deferred<void>();
    const container = await mountForm();
    await act(async () => {
      typeInput(container.querySelector('#meeting-title')!, 'Họp nhanh');
    });
    await act(async () => {
      submitForm(container);
      submitForm(container);
    });
    await waitUntil(() => state.createCalls.length >= 1, 'create called');
    await act(async () => {
      state.createGate!.resolve();
    });
    await waitUntil(() => submitButton(container).disabled === false || state.createCalls.length > 1, 'create settled');
    expect(state.createCalls).toHaveLength(1);
  });

  it('sends meetings.settings.set once for two rapid Save clicks', async () => {
    state.settingsGate = deferred<void>();
    const container = await mountNode(<RetentionSettingsCard />);
    await waitUntil(() => container.querySelector('#retention-audio') !== null, 'retention card rendered');
    await waitUntil(() => container.querySelectorAll('button').length > 0, 'save button rendered for owner');
    await act(async () => {
      setSelectValue(container.querySelector('#retention-audio')!, '90');
    });
    const save = container.querySelectorAll('button').find((b) => !b.disabled)!;
    expect(save).toBeDefined();
    await act(async () => {
      clickNode(save);
      clickNode(save);
    });
    await waitUntil(() => state.settingsSetCalls.length >= 1, 'settings saved');
    expect(save.disabled).toBe(true);
    await act(async () => {
      state.settingsGate!.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
    expect(state.settingsSetCalls).toHaveLength(1);
  });
});
