// SPDX-License-Identifier: AGPL-3.0-only
// The on-demand AI trigger (issue #6146, DESIGN.md 5.6): a button that says before the click that AI is off or the budget
// is spent, in one way everywhere, and works as a plain Button otherwise.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const toastSpy = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/toast.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), toast: toastSpy }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: apiState.current, errorMessage: String };
});

const { AiActionButton, blockedPress } = await import('../src/components/ai-action-button.tsx');
const { resolveAiAvailability } = await import('../src/lib/ai-availability.ts');

const RESET = '2026-12-31T17:00:00.000Z';

type Meter = { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number | null; resetAt?: string | null };

function render(locale: 'vi' | 'en', meter: Meter | null): string {
  const qc = apiState.current;
  qc.clear();
  if (meter) qc.setQueryData(['ai', 'meter', { module: 'hr' }], { scope: null, ...meter });
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <AiActionButton aiModule="hr" type="button" data-testid="trigger">
            Soạn nháp
          </AiActionButton>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

function renderProps(props: { blockedReason?: string | null; blockedReasonId?: string }, meter: Meter | null = null): string {
  const qc = apiState.current;
  qc.clear();
  if (meter) qc.setQueryData(['ai', 'meter', { module: 'hr' }], { scope: null, ...meter });
  setActiveLocale('en');
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <AiActionButton aiModule="hr" type="button" data-testid="trigger" {...props}>
            Draft
          </AiActionButton>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('resolveAiAvailability', () => {
  it('is unknown without a meter, off without a model, budgetStop at the stop state, else ready', () => {
    expect(resolveAiAvailability(undefined)).toEqual({ status: 'unknown', resetAt: null, percent: null });
    expect(resolveAiAvailability({ aiOn: false, state: 'none', resetAt: RESET })).toEqual({ status: 'off', resetAt: null, percent: null });
    expect(resolveAiAvailability({ aiOn: true, state: 'stop', resetAt: RESET })).toEqual({ status: 'budgetStop', resetAt: RESET, percent: null });
    expect(resolveAiAvailability({ aiOn: true, state: 'warn', resetAt: RESET })).toEqual({ status: 'ready', resetAt: null, percent: null });
    expect(resolveAiAvailability({ aiOn: true, state: 'none', resetAt: RESET })).toEqual({ status: 'ready', resetAt: null, percent: null });
  });

  it('carries the percent of the budget used, for a screen that says "budget low" (a trigger never shows it)', () => {
    expect(resolveAiAvailability({ aiOn: true, state: 'warn', resetAt: RESET, percent: 85 })).toEqual({ status: 'ready', resetAt: null, percent: 85 });
    expect(resolveAiAvailability({ aiOn: true, state: 'stop', resetAt: RESET, percent: 100 }).percent).toBe(100);
  });
});

describe('AiActionButton with the screen\'s own reason', () => {
  it('blocks with that reason, points at no second copy when the screen shows it, and reads no meter of its own', () => {
    const html = renderProps({ blockedReason: 'Vy is paused for this org.', blockedReasonId: 'screen-reason' });
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-ai-blocked="screen"');
    expect(html).toContain('aria-describedby="screen-reason"');
    expect(html).toContain('Vy is paused for this org.');
    expect(html).not.toContain('sr-only');
  });

  it('without a screen id adds a hidden copy of the reason, and a null reason leaves the button live even when the meter says off or stop without resetAt', () => {
    expect(renderProps({ blockedReason: 'Nothing to translate yet.' })).toContain('class="sr-only"');
    const live = renderProps({ blockedReason: null }, { aiOn: false, state: 'none', percent: null, resetAt: RESET });
    expect(live).not.toContain('aria-disabled');
    expect(live).toContain('Draft');
    const liveWithoutReset = renderProps({ blockedReason: null }, { aiOn: true, state: 'stop', percent: null });
    expect(liveWithoutReset).not.toContain('aria-disabled');
    expect(liveWithoutReset).toContain('Draft');
  });
});

// A press on a blocked trigger does nothing but say why: no click handler of the caller, no submit, and Enter and Space are
// handled the same as a pointer press (the button stays focusable, so a keyboard user reaches it).
describe('blockedPress', () => {
  const event = (over: { key?: string; repeat?: boolean } = {}) => ({ preventDefault: vi.fn(), ...over });

  it('a click (pointer, touch, screen reader, voice) is refused and says the reason once', () => {
    toastSpy.mockClear();
    const press = blockedPress('AI is off.');
    const e = event();
    press.onClick(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith('AI is off.', 'error');
  });

  it('Enter says the reason on keydown, and the click the browser makes after it is cancelled without a second toast', () => {
    toastSpy.mockClear();
    const press = blockedPress('AI is off.');
    const down = event({ key: 'Enter' });
    press.onKeyDown(down);
    expect(down.preventDefault).toHaveBeenCalledTimes(1);
    const click = event();
    press.onClick(click);
    expect(click.preventDefault).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('a key held down says the reason once, not on every repeat', () => {
    toastSpy.mockClear();
    const press = blockedPress('AI is off.');
    press.onKeyDown(event({ key: 'Enter' }));
    const repeat = event({ key: 'Enter', repeat: true });
    press.onKeyDown(repeat);
    expect(repeat.preventDefault).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('Space says the reason on keydown and its keyup is cancelled, so the click that would follow does not fire', () => {
    toastSpy.mockClear();
    const press = blockedPress('AI is off.');
    const down = event({ key: ' ' });
    press.onKeyDown(down);
    const up = event({ key: ' ' });
    press.onKeyUp(up);
    expect(down.preventDefault).toHaveBeenCalledTimes(1);
    expect(up.preventDefault).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('leaves other keys alone, so Tab still moves on', () => {
    toastSpy.mockClear();
    const press = blockedPress('AI is off.');
    const tab = event({ key: 'Tab' });
    press.onKeyDown(tab);
    press.onKeyUp(tab);
    expect(tab.preventDefault).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("never runs the caller's onClick: a blocked button takes the handlers of blockedPress, not the caller's", () => {
    const source = readFileSync(fileURLToPath(new URL('../src/components/ai-action-button.tsx', import.meta.url)), 'utf8');
    const blocked = source.slice(source.indexOf('{...blockedPress(reason)}') - 80);
    expect(blocked).toContain('{...props}');
    expect(blocked.indexOf('{...props}')).toBeLessThan(blocked.indexOf('{...blockedPress(reason)}'));
    expect(blocked.slice(0, blocked.indexOf('</Button>'))).not.toContain('onClick={onClick}');
  });
});

describe('AiActionButton', () => {
  it('with AI off is focusable but aria-disabled, with the reason as title and description', () => {
    const html = render('vi', { aiOn: false, state: 'none', percent: null, resetAt: RESET });
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-ai-blocked="off"');
    expect(html).toContain('AI đang tắt');
    expect(html).toMatch(/aria-describedby="[^"]+"/);
    expect(html).toMatch(/title="AI đang tắt/);
    expect(html).not.toMatch(/<button[^>]*\sdisabled(=|\s|>)/);
  });

  it('with the budget spent says when it reopens, shows no figure of the budget, and falls back cleanly if resetAt is absent', () => {
    const inVi = render('vi', { aiOn: true, state: 'stop', percent: 100, resetAt: RESET });
    expect(inVi).toContain('data-ai-blocked="budgetStop"');
    expect(inVi).toContain('Đã hết ngân sách AI');
    expect(inVi).not.toContain('100%');
    const inEn = render('en', { aiOn: true, state: 'stop', percent: 100, resetAt: RESET });
    expect(inEn).toContain("This month&#x27;s AI budget is spent and reopens on");
    const noReset = render('en', { aiOn: true, state: 'stop', percent: 100 });
    expect(noReset).toContain('data-ai-blocked="budgetStop"');
    expect(noReset).toContain('AI is off.');
  });

  it('words the reason in English too', () => {
    expect(render('en', { aiOn: false, state: 'none', percent: null, resetAt: RESET })).toContain('AI is off.');
  });

  it('is a plain button when AI is on, near its budget, or the meter is not known', () => {
    const meters: Array<Meter | null> = [
      { aiOn: true, state: 'ok', percent: 10, resetAt: RESET },
      { aiOn: true, state: 'warn', percent: 85, resetAt: RESET },
      null,
    ];
    for (const meter of meters) {
      const html = render('vi', meter);
      expect(html).not.toContain('aria-disabled');
      expect(html).not.toContain('data-ai-blocked');
      expect(html).toContain('Soạn nháp');
    }
  });
});

// The triggers that had no check before the click now use the shared button (a plain Button on one of them fails here).
const ADOPTED = [
  ['components/hr-okr-panel.tsx', 'hr-okr-draft-ai-btn', 'hr'],
  ['components/hr-probation-panel.tsx', 'hr-probation-draft-ai', 'hr'],
  ['components/project-triage-panel.tsx', 'triage-vy-assist-btn', 'projects'],
  ['components/project-roadmap-panel.tsx', 'roadmap-admin-vy-dedupe-btn', 'projects'],
  ['components/conversation-drafts.tsx', 'conversation-draft-ask', 'conversation'],
] as const;

describe('on-demand AI triggers', () => {
  for (const [file, testId, module] of ADOPTED) {
    it(`${testId} in ${file} is an AiActionButton for the ${module} budget`, () => {
      const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8');
      const at = source.indexOf(`data-testid="${testId}"`);
      expect(at, testId).toBeGreaterThan(-1);
      const open = source.lastIndexOf('<AiActionButton', at);
      expect(open, `${testId} must be an AiActionButton`).toBeGreaterThan(source.lastIndexOf('<Button', at));
      expect(source.slice(open, at)).toContain(`aiModule="${module}"`);
    });
  }
});
