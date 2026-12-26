// SPDX-License-Identifier: AGPL-3.0-only
// Unit, StrictMode mounted DOM, keyboard/IME, AI-off fallback, custom-recipe persistence,
// org+user scope isolation, and VI/EN i18n parity tests for Vy Recipes (/) on Ask Vy (#12056).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  askKeywords,
  type AskAnswer,
  type AskInput,
  type AskLines,
  type AskStatus,
  type MeetingSearchHit,
  type MeetingSearchResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BUILTIN_VY_RECIPE_IDS,
  VY_RECIPE_LOCALES,
  VY_RECIPE_MAX_CUSTOM,
  VY_RECIPE_STORAGE_PREFIX,
  buildVyRecipeScopeKey,
  clampRecipePrompt,
  filterVyRecipes,
  getBuiltinVyRecipes,
  parseSlashQuery,
  readCustomVyRecipes,
  resolveSlashCommandInput,
  resolveVyRecipePrompt,
  resolveVyRecipeScopeKey,
  sanitizeRecipeSlug,
  sanitizeRecipeText,
  validateCustomRecipeInput,
  vyRecipeStorageKey,
  writeCustomVyRecipes,
  type StorageLike,
  type VyRecipe,
} from '../src/lib/meeting-vy-recipes.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000012056';
const SEG_A = '10000000-0000-4000-8000-000000012056';
const PARTY_A = '20000000-0000-4000-8000-000000012056';

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const rpcState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  slug: 'org-a',
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  askCalls: [] as AskInput[],
  askHandler: null as null | ((input: AskInput) => Promise<AskAnswer>),
  linesCalls: [] as Array<Record<string, unknown>>,
  linesHandler: null as null | ((input: Record<string, unknown>) => Promise<AskLines>),
  searchCalls: [] as Array<Record<string, unknown>>,
  searchHandler: null as null | ((input: Record<string, unknown>) => Promise<MeetingSearchResult>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.ask.status') return rpcState.askStatus;
                if (route === 'ai.meter') return rpcState.aiMeter;
                if (route === 'meetings.ask.lines') {
                  const input = opts?.input ?? {};
                  rpcState.linesCalls.push(input);
                  if (!rpcState.linesHandler) return { lines: [] };
                  return rpcState.linesHandler(input);
                }
                if (route === 'meetings.search') {
                  const input = opts?.input ?? {};
                  rpcState.searchCalls.push(input);
                  if (!rpcState.searchHandler) return { hits: [], hasMore: false, capped: false };
                  return rpcState.searchHandler(input);
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.ask.ask') {
              const typed = input as AskInput;
              rpcState.askCalls.push(typed);
              if (!rpcState.askHandler) throw new Error('missing askHandler');
              return rpcState.askHandler(typed);
            }
            return null;
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: rpcState.slug }),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: `${(to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${search?.seg ? `?seg=${search.seg}` : ''}`,
          ...rest,
        },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingAskThis } = await import('../src/components/meeting-ask-this.tsx');
const { MeetingAsk } = await import('../src/components/meeting-ask.tsx');
const { MeetingAskCustomer } = await import('../src/components/meeting-ask-customer.tsx');

const ON_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0150' },
};
const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 25,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp chốt báo giá Q4',
  heldAt: '2026-12-20T02:00:00.000Z',
  segmentId: SEG_A,
  startSeconds: 185,
  speakerLabel: 'Chị Lan',
  text: 'Khách chốt chiết khấu 8% và thanh toán trong 15 ngày.',
  stage: 'published',
  ...over,
});

const sampleAnswer = (text: string): AskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleHit()],
  hits: [],
  dropped: 0,
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeField(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing input or textarea');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function keyDown(
  node: FakeDomNode | null,
  opts: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
): void {
  if (!node) throw new Error('missing keydown target');
  node.dispatchEvent({
    type: 'keydown',
    bubbles: true,
    cancelable: true,
    key: opts.key,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    isComposing: opts.isComposing ?? false,
    keyCode: opts.keyCode ?? 0,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function flattenMessages(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenMessages(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('meeting-vy-recipes pure engine (#12056)', () => {
  it('exposes frozen built-in VI and EN catalogs with valid prompt bounds, strong keywords, and zero forbidden copy', () => {
    expect(Object.isFrozen(VY_RECIPE_LOCALES)).toBe(true);
    expect(Object.isFrozen(BUILTIN_VY_RECIPE_IDS)).toBe(true);

    const viRecipes = getBuiltinVyRecipes('vi');
    const enRecipes = getBuiltinVyRecipes('en');
    expect(Object.isFrozen(viRecipes)).toBe(true);
    expect(Object.isFrozen(enRecipes)).toBe(true);
    expect(viRecipes.map((r) => r.slug)).toEqual([
      'tomtat',
      'quyetdinh',
      'viec',
      'chotgia',
      'ruiro',
      'followup',
      'hoidap',
    ]);
    expect(enRecipes.map((r) => r.slug)).toEqual([
      'summary',
      'decisions',
      'actions',
      'pricing',
      'risks',
      'followup',
      'questions',
    ]);

    for (const [locale, list] of [
      ['vi', viRecipes],
      ['en', enRecipes],
    ] as const) {
      expect(list).toHaveLength(BUILTIN_VY_RECIPE_IDS.length);
      for (const recipe of list) {
        expect(Object.isFrozen(recipe)).toBe(true);
        expect(recipe.prompt.length, `${locale}/${recipe.slug} min`).toBeGreaterThanOrEqual(ASK_QUESTION_MIN);
        expect(recipe.prompt.length, `${locale}/${recipe.slug} max`).toBeLessThanOrEqual(ASK_QUESTION_MAX);
        expect(askKeywords(recipe.prompt, 3).length, `${locale}/${recipe.slug} keywords`).toBeGreaterThanOrEqual(2);
        expect(`${recipe.label} ${recipe.description} ${recipe.prompt}`).not.toContain('\u2014');
        expect(`${recipe.label} ${recipe.description} ${recipe.prompt}`).not.toMatch(
          /\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/iu,
        );
      }
    }
  });

  it('parses slash queries, filters diacritic-insensitively with bilingual aliases, and resolves prompts within bounds', () => {
    expect(parseSlashQuery('/')).toEqual({ query: '' });
    expect(parseSlashQuery('/chot')).toEqual({ query: 'chot' });
    expect(parseSlashQuery('/gia thanh toan')).toEqual({ query: 'gia thanh toan' });
    expect(parseSlashQuery('hoi /chotgia')).toBeNull();
    expect(parseSlashQuery('/tomtat\nline2')).toBeNull();
    expect(parseSlashQuery(`/${'a'.repeat(100)}`)).toBeNull();
    expect(parseSlashQuery(null)).toBeNull();

    const viRecipes = getBuiltinVyRecipes('vi');
    expect(filterVyRecipes(viRecipes, '')).toHaveLength(7);
    expect(filterVyRecipes(viRecipes, 'chot')[0]?.slug).toBe('chotgia');
    expect(filterVyRecipes(viRecipes, 'pricing')[0]?.slug).toBe('chotgia');
    expect(filterVyRecipes(viRecipes, 'rui ro')[0]?.slug).toBe('ruiro');
    expect(filterVyRecipes(viRecipes, 'khong-ton-tai')).toEqual([]);

    const pricing = viRecipes.find((r) => r.slug === 'chotgia')!;
    const resolvedWithExtra = resolveVyRecipePrompt(pricing, 'cho khách A trong quý 4');
    expect(resolvedWithExtra).toContain('cho khách A trong quý 4');
    expect(resolvedWithExtra.length).toBeLessThanOrEqual(ASK_QUESTION_MAX);

    const resolvedOverMax = resolveVyRecipePrompt(pricing, `${'😀'.repeat(200)}`);
    expect(resolvedOverMax.length).toBeLessThanOrEqual(ASK_QUESTION_MAX);
    // Surrogate pair integrity: never ends on a lone high surrogate.
    const lastCode = resolvedOverMax.charCodeAt(resolvedOverMax.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

    // Near-300-char custom prompt still keeps trailing user focus text within ASK_QUESTION_MAX.
    const fullLengthRecipe = { prompt: 'Tóm tắt báo giá '.padEnd(ASK_QUESTION_MAX, 'a') };
    const resolvedFullWithFocus = resolveVyRecipePrompt(fullLengthRecipe, 'khách A');
    expect(resolvedFullWithFocus.length).toBeGreaterThanOrEqual(ASK_QUESTION_MIN);
    expect(resolvedFullWithFocus.length).toBeLessThanOrEqual(ASK_QUESTION_MAX);
    expect(resolvedFullWithFocus.endsWith('khách A')).toBe(true);

    expect(resolveSlashCommandInput('/tomtat', viRecipes)).toBe(viRecipes[0]!.prompt);
    expect(resolveSlashCommandInput('/summary khách B', viRecipes)).toBe(`${viRecipes[0]!.prompt} khách B`);
    expect(resolveSlashCommandInput('/unknown', viRecipes)).toBe('/unknown');
    expect(resolveSlashCommandInput('Câu hỏi thường?', viRecipes)).toBe('Câu hỏi thường?');
  });

  it('sanitizes slugs/text and enforces custom recipe validation rules and cap of 10', () => {
    expect(sanitizeRecipeSlug('/Báo Giá 2026!')).toBe('bao-gia-2026');
    expect(sanitizeRecipeSlug('///Đặt_Cọc---Nhanh')).toBe('dat-coc-nhanh');
    expect(sanitizeRecipeSlug('   ')).toBe('');
    expect(sanitizeRecipeText('  \u202eTóm\u200b tắt\nnhanh\ud800  ', 40)).toBe('Tóm tắt nhanh');
    expect(clampRecipePrompt('a'.repeat(500)).length).toBe(ASK_QUESTION_MAX);

    const builtins = getBuiltinVyRecipes('vi');
    expect(
      validateCustomRecipeInput({ slug: 'a', label: 'Ngắn', prompt: 'Câu hỏi đủ dài rồi.' }, [], builtins),
    ).toEqual({ ok: false, error: 'invalidSlug' });
    // Built-in slug in VI and EN are both reserved so locale switching never collides.
    expect(
      validateCustomRecipeInput({ slug: 'tomtat', label: 'Trùng VI', prompt: 'Câu hỏi đủ dài rồi.' }, [], builtins),
    ).toEqual({ ok: false, error: 'reservedSlug' });
    expect(
      validateCustomRecipeInput({ slug: 'pricing', label: 'Trùng EN', prompt: 'Câu hỏi đủ dài rồi.' }, [], builtins),
    ).toEqual({ ok: false, error: 'reservedSlug' });
    expect(
      validateCustomRecipeInput({ slug: 'baogia', label: '   ', prompt: 'Câu hỏi đủ dài rồi.' }, [], builtins),
    ).toEqual({ ok: false, error: 'invalidLabel' });
    expect(
      validateCustomRecipeInput({ slug: 'baogia', label: 'Báo giá', prompt: 'ngắn' }, [], builtins),
    ).toEqual({ ok: false, error: 'promptTooShort' });

    const created = validateCustomRecipeInput(
      { slug: '/Báo Giá', label: 'Tóm tắt báo giá', prompt: 'Tổng hợp báo giá và điều kiện thanh toán.' },
      [],
      builtins,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');
    expect(created.recipe.slug).toBe('bao-gia');
    expect(created.recipe.builtin).toBe(false);

    expect(
      validateCustomRecipeInput(
        { slug: 'bao-gia', label: 'Trùng', prompt: 'Câu hỏi đủ dài để kiểm tra trùng.' },
        [created.recipe],
        builtins,
      ),
    ).toEqual({ ok: false, error: 'duplicateSlug' });

    const ten: VyRecipe[] = Array.from({ length: VY_RECIPE_MAX_CUSTOM }, (_, i) => ({
      id: `custom:r${i + 1}`,
      slug: `r${i + 1}`,
      aliases: [],
      label: `Lệnh ${i + 1}`,
      description: '',
      prompt: `Câu hỏi kiểm tra giới hạn số ${i + 1}.`,
      builtin: false,
    }));
    expect(
      validateCustomRecipeInput(
        { slug: 'extra', label: 'Thêm', prompt: 'Câu hỏi vượt quá giới hạn mười lệnh.' },
        ten,
        builtins,
      ),
    ).toEqual({ ok: false, error: 'limitReached' });
  });

  it('persists custom recipes per org+user scope and degrades safely when storage throws or holds corrupt JSON', () => {
    const scopeA = buildVyRecipeScopeKey('org-a', 'user-1');
    const scopeB = buildVyRecipeScopeKey('org-b', 'user-1');
    expect(vyRecipeStorageKey(scopeA)).toBe(`${VY_RECIPE_STORAGE_PREFIX}org-a:user-1`);
    expect(vyRecipeStorageKey(scopeB)).toBe(`${VY_RECIPE_STORAGE_PREFIX}org-b:user-1`);

    const fakeQc = {
      getQueryData: (key: readonly unknown[]) => {
        if (key[0] === 'org') return { orgId: 'org-uuid-1', slug: 'acme' };
        if (key[0] === 'me') return { userId: 'user-uuid-9' };
        return undefined;
      },
    };
    expect(
      resolveVyRecipeScopeKey({
        queryClient: fakeQc,
        orgQueryKey: ['org', 'get'],
        meQueryKey: ['me', 'get'],
      }),
    ).toBe('org-uuid-1:user-uuid-9');
    // Stale org cache whose slug differs from the active route/org slug is ignored.
    expect(
      resolveVyRecipeScopeKey({
        queryClient: fakeQc,
        orgQueryKey: ['org', 'get'],
        meQueryKey: ['me', 'get'],
        fallbackOrgSlug: 'other-org',
      }),
    ).toBe('other-org:user-uuid-9');
    expect(vyRecipeStorageKey('my-scope')).toBe('ludy:meetings:vy-recipes:my-scope:anon');
    expect(
      resolveVyRecipeScopeKey({
        queryClient: {
          getQueryData: () => {
            throw new Error('boom');
          },
        },
        orgQueryKey: ['org', 'get'],
        meQueryKey: ['me', 'get'],
        fallbackOrgSlug: 'acme',
      }),
    ).toBe('acme:anon');

    const mem = createMemoryStorage();
    const custom: VyRecipe = {
      id: 'custom:baogia',
      slug: 'baogia',
      aliases: [],
      label: 'Tóm tắt báo giá',
      description: '',
      prompt: 'Tóm tắt báo giá và điều khoản thanh toán đã chốt.',
      builtin: false,
    };
    expect(writeCustomVyRecipes(scopeA, [custom], mem)).toBe(true);
    expect(readCustomVyRecipes(scopeA, mem)).toHaveLength(1);
    expect(readCustomVyRecipes(scopeB, mem)).toEqual([]);

    // Corrupt / malicious storage entries are dropped safely.
    mem.setItem(
      vyRecipeStorageKey(scopeB),
      JSON.stringify([
        null,
        { slug: 'tomtat', label: 'Reserved', prompt: 'Không được ghi đè lệnh mặc định.' },
        { slug: 'ok-cmd', label: 'Hợp lệ', prompt: 'Tổng hợp tiến độ bàn giao dự án.' },
        { slug: 'ok-cmd', label: 'Trùng', prompt: 'Bị bỏ qua vì trùng slug.' },
        { slug: 'short', label: 'Ngắn', prompt: '123' },
      ]),
    );
    const cleaned = readCustomVyRecipes(scopeB, mem);
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]?.slug).toBe('ok-cmd');

    mem.setItem(vyRecipeStorageKey(scopeB), '{not-valid-json');
    expect(readCustomVyRecipes(scopeB, mem)).toEqual([]);

    // Storage unavailable or throwing degrades gracefully.
    const throwingStore: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readCustomVyRecipes(scopeA, throwingStore)).toEqual([]);
    expect(writeCustomVyRecipes(scopeA, [custom], throwingStore)).toBe(false);
    expect(readCustomVyRecipes(scopeA, null)).toEqual([]);
    expect(writeCustomVyRecipes(scopeA, [custom], null)).toBe(false);
  });
});

describe('Vy Recipes StrictMode DOM integration on Ask Vy surfaces (#12056)', () => {
  const domHarness = createScopedDomHarness();
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  beforeEach(() => {
    rpcState.client.clear();
    rpcState.slug = 'org-a';
    rpcState.askStatus = ON_STATUS;
    rpcState.aiMeter = OK_METER;
    rpcState.askCalls = [];
    rpcState.askHandler = null;
    rpcState.linesCalls = [];
    rpcState.linesHandler = null;
    rpcState.searchCalls = [];
    rpcState.searchHandler = null;
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: mem });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  function mountStrict(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        await flushMicrotasks();
      });
    };
    return { container, root, render };
  }

  it('opens slash palette on /, filters, navigates with ArrowUp/ArrowDown/Enter/Tab, guards IME, closes on Escape first, and closes on click-outside', async () => {
    rpcState.askHandler = async () => sampleAnswer('Đã chốt chiết khấu 8%.');
    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />,
      'vi',
    );
    await render();

    const textarea = container.querySelector('[data-testid="ask-this-input"]');
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();

    // Typing `/` opens accessible listbox with combobox ARIA linkage.
    await act(async () => {
      typeField(textarea, '/');
    });
    const listbox = container.querySelector('[data-testid="ask-this-recipe-listbox"]');
    expect(listbox?.getAttribute('role')).toBe('listbox');
    expect(textarea?.getAttribute('role')).toBe('combobox');
    expect(textarea?.getAttribute('aria-expanded')).toBe('true');
    expect(textarea?.getAttribute('aria-controls')).toBe(listbox?.id);
    const firstOptId = textarea?.getAttribute('aria-activedescendant');
    expect(firstOptId).toBe(`${listbox?.id}-opt-0`);

    // IME composing keys must NOT move selection, select, or dismiss.
    await act(async () => {
      keyDown(textarea, { key: 'ArrowDown', isComposing: true });
      keyDown(textarea, { key: 'Enter', isComposing: true });
      keyDown(textarea, { key: 'Escape', keyCode: 229 });
    });
    expect(textarea?.getAttribute('aria-activedescendant')).toBe(firstOptId);
    expect(rpcState.askCalls).toHaveLength(0);
    expect(Boolean(container.querySelector('[data-testid="ask-this-recipe-palette"]'))).toBe(true);

    // ArrowDown moves highlight to index 1 (/quyetdinh); ArrowUp moves back and wraps cleanly.
    await act(async () => {
      keyDown(textarea, { key: 'ArrowDown' });
    });
    expect(textarea?.getAttribute('aria-activedescendant')).toBe(`${listbox?.id}-opt-1`);
    await act(async () => {
      keyDown(textarea, { key: 'ArrowUp' });
    });
    expect(textarea?.getAttribute('aria-activedescendant')).toBe(`${listbox?.id}-opt-0`);
    await act(async () => {
      keyDown(textarea, { key: 'ArrowUp' });
    });
    expect(textarea?.getAttribute('aria-activedescendant')).toBe(`${listbox?.id}-opt-6`);

    // Escape closes palette FIRST without clearing the textarea.
    await act(async () => {
      keyDown(textarea, { key: 'Escape' });
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();
    expect((textarea as FakeDomNode).value).toBe('/');

    // Second Escape (palette closed) keeps existing clear behavior.
    await act(async () => {
      keyDown(textarea, { key: 'Escape' });
    });
    expect((textarea as FakeDomNode).value).toBe('');

    // Re-typing `/chot` ranks `/chotgia` first ahead of label/description matches; `/chotg` narrows to 1 option, and Enter runs it.
    await act(async () => {
      typeField(textarea, '/chot');
    });
    const chotOptionIds = container.querySelectorAll('[role="option"]').map((el) => el.getAttribute('data-testid'));
    expect(chotOptionIds[0]).toBe('ask-this-recipe-option-chotgia');
    expect(chotOptionIds.length).toBeGreaterThan(1);

    await act(async () => {
      typeField(textarea, '/chotg');
    });
    expect(container.querySelectorAll('[role="option"]').map((el) => el.getAttribute('data-testid'))).toEqual([
      'ask-this-recipe-option-chotgia',
    ]);

    await act(async () => {
      keyDown(textarea, { key: 'Enter' });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(rpcState.askCalls[0]?.question).toBe(getBuiltinVyRecipes('vi').find((r) => r.slug === 'chotgia')!.prompt);
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();
    expect(container.querySelector('[data-testid="ask-this-answer"]')?.textContent).toContain('Đã chốt chiết khấu 8%.');

    // Ctrl+Tab / Cmd+Tab must NOT be hijacked while the palette is open, whereas plain Tab selects the highlighted recipe.
    await act(async () => {
      typeField(textarea, '/chotg');
    });
    expect(Boolean(container.querySelector('[data-testid="ask-this-recipe-palette"]'))).toBe(true);
    await act(async () => {
      keyDown(textarea, { key: 'Tab', ctrlKey: true });
      keyDown(textarea, { key: 'Tab', metaKey: true });
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(Boolean(container.querySelector('[data-testid="ask-this-recipe-palette"]'))).toBe(true);
    await act(async () => {
      keyDown(textarea, { key: 'Tab' });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    expect(rpcState.askCalls[1]?.question).toBe(getBuiltinVyRecipes('vi').find((r) => r.slug === 'chotgia')!.prompt);
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();

    // Exact slash slug + trailing context whose tokens also match the recipe keeps trailing context on Enter.
    await act(async () => {
      typeField(textarea, '/chotgia báo giá');
    });
    expect(container.querySelectorAll('[role="option"]').map((el) => el.getAttribute('data-testid'))).toEqual([
      'ask-this-recipe-option-chotgia',
    ]);
    await act(async () => {
      keyDown(textarea, { key: 'Enter' });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(3);
    expect(rpcState.askCalls[2]?.question).toBe(
      `${getBuiltinVyRecipes('vi').find((r) => r.slug === 'chotgia')!.prompt} báo giá`,
    );

    // Exact slash slug + non-matching focus text (e.g. `/tomtat khách A`) matches `/tomtat` and runs on Enter.
    await act(async () => {
      typeField(textarea, '/tomtat khách A');
    });
    expect(container.querySelectorAll('[role="option"]').map((el) => el.getAttribute('data-testid'))).toEqual([
      'ask-this-recipe-option-tomtat',
    ]);
    await act(async () => {
      keyDown(textarea, { key: 'Enter' });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(4);
    expect(rpcState.askCalls[3]?.question).toBe(
      `${getBuiltinVyRecipes('vi').find((r) => r.slug === 'tomtat')!.prompt} khách A`,
    );

    // Arrow navigation calls scrollIntoView({ block: 'nearest' }) on the highlighted option.
    const scrolledCalls: Array<{ id: string; opts: unknown }> = [];
    const proto = FakeDomNode.prototype as unknown as { scrollIntoView?: (opts?: ScrollIntoViewOptions) => void };
    const savedScrollIntoView = proto.scrollIntoView;
    proto.scrollIntoView = function (this: FakeDomNode, opts?: ScrollIntoViewOptions) {
      scrolledCalls.push({ id: this.id, opts });
    };
    try {
      await act(async () => {
        typeField(textarea, '/');
      });
      await act(async () => {
        keyDown(textarea, { key: 'ArrowDown' });
      });
      expect(scrolledCalls.length).toBeGreaterThan(0);
      expect(scrolledCalls[scrolledCalls.length - 1]).toEqual({
        id: `${container.querySelector('[data-testid="ask-this-recipe-listbox"]')?.id}-opt-1`,
        opts: { block: 'nearest' },
      });
    } finally {
      if (savedScrollIntoView) proto.scrollIntoView = savedScrollIntoView;
      else delete proto.scrollIntoView;
    }

    // Focus leaving the container (focusin outside) closes the palette without clearing textarea.
    const outsideFocusNode = new FakeDomNode(1, 'button');
    document.body.appendChild(outsideFocusNode as unknown as Node);
    try {
      await act(async () => {
        outsideFocusNode.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: true });
      });
    } finally {
      document.body.removeChild(outsideFocusNode as unknown as Node);
    }
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();
    expect((textarea as FakeDomNode).value).toBe('/');

    // Click outside closes palette without clearing textarea.
    await act(async () => {
      typeField(textarea, '/viec');
    });
    expect(Boolean(container.querySelector('[data-testid="ask-this-recipe-palette"]'))).toBe(true);
    const outsideNode = new FakeDomNode(1, 'div');
    document.body.appendChild(outsideNode as unknown as Node);
    try {
      await act(async () => {
        outsideNode.dispatchEvent({ type: 'mousedown', bubbles: true, cancelable: true });
      });
    } finally {
      document.body.removeChild(outsideNode as unknown as Node);
    }
    expect(container.querySelector('[data-testid="ask-this-recipe-palette"]')?.getAttribute('data-testid') ?? null).toBeNull();
    expect((textarea as FakeDomNode).value).toBe('/viec');
  });

  it('executes 1-click recipe chips with AI on and AI off across MeetingAskThis, MeetingAsk, and MeetingAskCustomer, keeping 44px mobile targets', async () => {
    rpcState.askStatus = { enabled: false, reason: 'off', estimate: null };
    rpcState.linesHandler = async () => ({ lines: [sampleHit()] });
    rpcState.searchHandler = async () => ({ hits: [sampleHit()], hasMore: false, capped: false });

    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />,
      'vi',
    );
    await render();

    // Every button carries >=44px mobile touch target.
    for (const btn of container.querySelectorAll('button')) {
      expect(btn.className).toContain('max-md:min-h-11');
    }

    // AI-off 1-click chip on MeetingAskThis runs meetings.ask.lines without calling meetings.ask.ask.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-chip-chotgia"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(rpcState.linesCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="ask-this-plain"]')?.textContent).toContain('chiết khấu 8%');

    // AI-off 1-click chip on MeetingAsk runs plain meetings.search.
    await render(<MeetingAsk slug="org-a" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-recipe-chip-ruiro"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(rpcState.searchCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')?.textContent).toContain('chiết khấu 8%');

    // AI-off 1-click chip on MeetingAskCustomer runs target-scoped meetings.ask.lines.
    await render(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-recipe-chip-followup"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(rpcState.linesCalls).toHaveLength(2);
    expect(container.querySelector('[data-testid="ask-customer-plain"]')?.textContent).toContain('chiết khấu 8%');
  });

  it('creates, persists, isolates per org+user scope, deletes custom recipes, and degrades cleanly on storage failure', async () => {
    rpcState.askHandler = async () => sampleAnswer('Tổng hợp báo giá khách A.');

    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />,
      'vi',
    );
    await render();

    // Open custom recipe manager and test validation error first.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-manage-toggle"]'));
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-manager"]')).not.toBeNull();

    await act(async () => {
      typeField(container.querySelector('[data-testid="ask-this-recipe-slug-input"]'), 'tomtat');
      typeField(container.querySelector('[data-testid="ask-this-recipe-label-input"]'), 'Trùng lệnh');
      typeField(container.querySelector('[data-testid="ask-this-recipe-prompt-input"]'), 'Câu hỏi hợp lệ đủ dài.');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-save"]'));
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-error"]')?.textContent).toContain(
      viMessages.meetings.ask.recipes.errors.reservedSlug,
    );

    // Save a valid personal recipe `/baogia`.
    await act(async () => {
      typeField(container.querySelector('[data-testid="ask-this-recipe-slug-input"]'), '/Báo Giá');
      typeField(container.querySelector('[data-testid="ask-this-recipe-label-input"]'), 'Báo giá riêng');
      typeField(
        container.querySelector('[data-testid="ask-this-recipe-prompt-input"]'),
        'Tóm tắt đơn giá, chiết khấu và hạn thanh toán của báo giá.',
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-save"]'));
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="ask-this-recipe-chip-bao-gia"]')).not.toBeNull();

    // Execute the newly created personal recipe via 1-click chip.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-chip-bao-gia"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(rpcState.askCalls[0]?.question).toBe('Tóm tắt đơn giá, chiết khấu và hạn thanh toán của báo giá.');

    // Switching scope to Org B hides Org A's personal recipe immediately.
    await render(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-b:user-1" />,
    );
    expect(container.querySelector('[data-testid="ask-this-recipe-chip-bao-gia"]')).toBeNull();

    // Switching back to Org A restores the persisted recipe from localStorage, then deleting removes it.
    await render(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />,
    );
    expect(container.querySelector('[data-testid="ask-this-recipe-chip-bao-gia"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-manage-toggle"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-delete-bao-gia"]'));
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-chip-bao-gia"]')).toBeNull();

    // Throwing localStorage still adds the custom recipe in-memory and shows storage fallback status.
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
      },
    });
    await act(async () => {
      typeField(container.querySelector('[data-testid="ask-this-recipe-slug-input"]'), 'nhanh');
      typeField(container.querySelector('[data-testid="ask-this-recipe-label-input"]'), 'Hỏi nhanh');
      typeField(container.querySelector('[data-testid="ask-this-recipe-prompt-input"]'), 'Liệt kê các điểm chính cần nhớ.');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-recipe-save"]'));
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-chip-nhanh"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ask-this-recipe-storage-note"]')).not.toBeNull();

    // Pressing Escape inside the custom recipe prompt textarea closes the manager cleanly.
    await act(async () => {
      keyDown(container.querySelector('[data-testid="ask-this-recipe-prompt-input"]'), { key: 'Escape' });
    });
    expect(container.querySelector('[data-testid="ask-this-recipe-manager"]')).toBeNull();
  });

  it('reloads scoped custom recipes automatically once cold-load org.get/me.get cache settles', async () => {
    const preSaved: VyRecipe = {
      id: 'custom:hopdong',
      slug: 'hopdong',
      aliases: [],
      label: 'Điều khoản HĐ',
      description: '',
      prompt: 'Tóm tắt điều khoản hợp đồng và mốc bàn giao.',
      builtin: false,
    };
    writeCustomVyRecipes('org-uuid-42:user-uuid-7', [preSaved]);

    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />, 'vi');
    await render();
    // Before org.get and me.get settle, scope is `org-a:anon`, so org-uuid-42:user-uuid-7 recipe is hidden.
    expect(container.querySelector('[data-testid="meeting-ask-recipe-chip-hopdong"]')).toBeNull();

    // Once prefetched org.get + me.get populate TanStack Query cache, scoped recipe appears automatically.
    await act(async () => {
      rpcState.client.setQueryData(['org', 'get'], { orgId: 'org-uuid-42', slug: 'org-a' });
      rpcState.client.setQueryData(['me', 'get'], { userId: 'user-uuid-7' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-recipe-chip-hopdong"]')).not.toBeNull();
  });

  it('migrates custom recipes saved during cold-load provisional scope into the settled org+user scope', async () => {
    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />, 'vi');
    await render();

    // Save a custom recipe before org.get and me.get settle (scope is provisional `org-a:anon`).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-recipe-manage-toggle"]'));
    });
    await act(async () => {
      typeField(container.querySelector('[data-testid="meeting-ask-recipe-slug-input"]'), 'nhapnhanh');
      typeField(container.querySelector('[data-testid="meeting-ask-recipe-label-input"]'), 'Nhập nhanh');
      typeField(
        container.querySelector('[data-testid="meeting-ask-recipe-prompt-input"]'),
        'Tóm tắt các hạng mục nhập hàng và thời hạn giao.',
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-recipe-save"]'));
    });
    expect(container.querySelector('[data-testid="meeting-ask-recipe-chip-nhapnhanh"]')).not.toBeNull();

    // Once org.get and me.get settle on the same screen, the newly created recipe migrates to `org-uuid-42:user-uuid-7`.
    await act(async () => {
      rpcState.client.setQueryData(['org', 'get'], { orgId: 'org-uuid-42', slug: 'org-a' });
      rpcState.client.setQueryData(['me', 'get'], { userId: 'user-uuid-7' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-recipe-chip-nhapnhanh"]')).not.toBeNull();
    expect(readCustomVyRecipes('org-uuid-42:user-uuid-7').map((r) => r.slug)).toEqual(['nhapnhanh']);
    expect(readCustomVyRecipes('org-a:anon')).toEqual([]);
  });

  it('preserves recipes saved in another mounted instance/tab and syncs via storage events', async () => {
    const storageHandlers = new Set<(e: StorageEvent) => void>();
    const { container, render } = mountStrict(
      <div>
        <div data-testid="tab-one">
          <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />
        </div>
        <div data-testid="tab-two">
          <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} recipeScopeKey="org-a:user-1" />
        </div>
      </div>,
      'vi',
    );
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const wrappedAdd = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'storage' && typeof fn === 'function') {
        storageHandlers.add(fn as (e: StorageEvent) => void);
      }
      origAdd(type, fn, opts);
    };
    const wrappedRemove = (
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) => {
      if (type === 'storage' && typeof fn === 'function') {
        storageHandlers.delete(fn as (e: StorageEvent) => void);
      }
      origRemove(type, fn, opts);
    };
    window.addEventListener = wrappedAdd as typeof window.addEventListener;
    window.removeEventListener = wrappedRemove as typeof window.removeEventListener;
    try {
      await render();

      const tabOne = container.querySelector('[data-testid="tab-one"]')!;
      const tabTwo = container.querySelector('[data-testid="tab-two"]')!;

      // Save `/cmd-a` in instance 1.
      await act(async () => {
        clickNode(tabOne.querySelector('[data-testid="ask-this-recipe-manage-toggle"]'));
      });
      await act(async () => {
        typeField(tabOne.querySelector('[data-testid="ask-this-recipe-slug-input"]'), 'cmd-a');
        typeField(tabOne.querySelector('[data-testid="ask-this-recipe-label-input"]'), 'Lệnh A');
        typeField(tabOne.querySelector('[data-testid="ask-this-recipe-prompt-input"]'), 'Tóm tắt phần A của cuộc họp.');
      });
      await act(async () => {
        clickNode(tabOne.querySelector('[data-testid="ask-this-recipe-save"]'));
      });
      expect(tabOne.querySelector('[data-testid="ask-this-recipe-chip-cmd-a"]')).not.toBeNull();

      // Without reloading instance 2, save `/cmd-b` in instance 2: `/cmd-a` must NOT be overwritten.
      await act(async () => {
        clickNode(tabTwo.querySelector('[data-testid="ask-this-recipe-manage-toggle"]'));
      });
      await act(async () => {
        typeField(tabTwo.querySelector('[data-testid="ask-this-recipe-slug-input"]'), 'cmd-b');
        typeField(tabTwo.querySelector('[data-testid="ask-this-recipe-label-input"]'), 'Lệnh B');
        typeField(tabTwo.querySelector('[data-testid="ask-this-recipe-prompt-input"]'), 'Tóm tắt phần B của cuộc họp.');
      });
      await act(async () => {
        clickNode(tabTwo.querySelector('[data-testid="ask-this-recipe-save"]'));
      });

      const persistedSlugs = readCustomVyRecipes('org-a:user-1').map((r) => r.slug);
      expect(persistedSlugs).toEqual(['cmd-a', 'cmd-b']);
      expect(tabTwo.querySelector('[data-testid="ask-this-recipe-chip-cmd-a"]')).not.toBeNull();
      expect(tabTwo.querySelector('[data-testid="ask-this-recipe-chip-cmd-b"]')).not.toBeNull();

      // Dispatching a window storage event syncs instance 1 to include `/cmd-b`.
      expect(storageHandlers.size).toBeGreaterThanOrEqual(2);
      await act(async () => {
        for (const handler of storageHandlers) {
          handler({ key: vyRecipeStorageKey('org-a:user-1') } as StorageEvent);
        }
      });
      expect(tabOne.querySelector('[data-testid="ask-this-recipe-chip-cmd-b"]')).not.toBeNull();
    } finally {
      window.addEventListener = origAdd as typeof window.addEventListener;
      window.removeEventListener = origRemove as typeof window.removeEventListener;
    }
  });
});

describe('Vy Recipes i18n parity & copy guardrails (#12056)', () => {
  it('maintains 100% EN/VI key parity under meetings.ask.recipes with WCAG and coworker copy guardrails', () => {
    const enEntries = flattenMessages(en.meetings.ask.recipes).sort(([a], [b]) => a.localeCompare(b));
    const viEntries = flattenMessages(viMessages.meetings.ask.recipes).sort(([a], [b]) => a.localeCompare(b));
    expect(enEntries.map(([k]) => k)).toEqual(viEntries.map(([k]) => k));

    const forbidden = /(?<![\p{L}\p{N}_])(?:Vy|Ly|Dy|Uy|Hy)(?![\p{L}\p{N}_])|\u2014|#\d{3,5}\b/u;
    for (const [key, value] of enEntries) {
      expect(value.trim(), `en.recipes.${key}`).not.toBe('');
      expect(value, `en.recipes.${key}`).not.toMatch(forbidden);
    }
    for (const [key, value] of viEntries) {
      expect(value.trim(), `vi.recipes.${key}`).not.toBe('');
      expect(value.length, `vi.recipes.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(value, `vi.recipes.${key}`).not.toMatch(forbidden);
    }

    // WCAG 2.5.3 label-content-name-mismatch: deleteAria begins with visible delete label.
    expect(viMessages.meetings.ask.recipes.deleteAria.startsWith(viMessages.meetings.ask.recipes.delete)).toBe(true);
    expect(en.meetings.ask.recipes.deleteAria.startsWith(en.meetings.ask.recipes.delete)).toBe(true);
  });
});
