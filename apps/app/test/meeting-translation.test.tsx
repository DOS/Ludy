// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's summary on its page (meetings integrations E1, #3184): the button names the other language and the expected cost, says why it cannot be
// pressed (no model, a spent budget, nothing to translate, the switch), and the translation sits beside the original labelled as a machine translation, with a fixed word for a line
// code refused, a mark for a line code doubts and a note for a translation of an original that changed since. Rendered on the server from the query cache.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { TranslationStatus, Translations } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const { MeetingTranslation, translateBlocked } = await import('../src/components/meeting-translation.tsx');

const ITEM_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const ORIGINAL = { summary: 'Chốt giá 1.250.000 cho khách A.', decisions: ['Giữ giá cũ'], items: [{ id: ITEM_ID, title: 'Gửi báo giá cho khách' }] };
const STATUS: TranslationStatus = { meetingId: 'm1', stage: 'published', enabled: true, reason: null, from: 'vi', to: 'en', targets: ['en'], estimate: { inputTokens: 500, outputTokens: 400, cost: '0.0123' } };
const METER = { aiOn: true, state: 'ok', percent: 10, scope: null, resetAt: '2026-12-01T00:00:00Z' };
const translations = (over: Partial<Translations['translations'][number]> = {}): Translations => ({
  meetingId: 'm1',
  translations: [
    {
      stage: 'published',
      from: 'vi',
      to: 'en',
      stale: false,
      createdAt: '2026-11-14 10:00:00+00',
      segments: [
        { key: 'summary', text: 'Agreed on 1,250,000 for customer A.', state: 'ok', codes: [] },
        { key: 'decision:0', text: 'Keep the old price', state: 'warn', codes: ['NAME_ADDED'] },
        { key: `item:${ITEM_ID}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
      ],
      ...over,
    },
  ],
});

function render(
  opts: {
    status?: Partial<TranslationStatus> | null;
    meter?: Record<string, unknown>;
    mine?: Translations | null;
    versions?: { meetingId: string; from: 'vi' | 'en'; versions: Array<{ language: 'en' | 'vi' | 'zh' | 'ja' | 'ko'; publishedAt: string; segments: Array<{ key: string; text: string }> }> };
    locale?: 'en' | 'vi';
  } = {},
) {
  client.current.clear();
  if (opts.status !== null) client.current.setQueryData(['meetings', 'translation', 'status'], { ...STATUS, ...opts.status });
  client.current.setQueryData(['ai', 'meter'], { ...METER, ...opts.meter });
  if (opts.mine) client.current.setQueryData(['meetings', 'translation', 'get'], opts.mine);
  if (opts.versions) client.current.setQueryData(['meetings', 'minutesVersion', 'get'], opts.versions);
  const locale = opts.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingTranslation meetingId="m1" stage="published" original={ORIGINAL} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('translateBlocked', () => {
  it('says why in order: no status, the switch, nothing to translate, no model, a spent budget; and null when it can be pressed', () => {
    expect(translateBlocked(undefined, undefined)).toBe('off');
    expect(translateBlocked({ enabled: false, reason: 'off' }, undefined)).toBe('off');
    expect(translateBlocked({ enabled: false, reason: 'nothing' }, undefined)).toBe('nothing');
    expect(translateBlocked({ enabled: true, reason: null }, 'off')).toBe('noModel');
    expect(translateBlocked({ enabled: true, reason: null }, 'budgetStop')).toBe('budget');
    expect(translateBlocked({ enabled: true, reason: null }, 'ready')).toBeNull();
    expect(translateBlocked({ enabled: true, reason: null }, undefined)).toBeNull();
  });
});

describe('MeetingTranslation', () => {
  it('shows nothing until the server has answered', () => {
    expect(render({ status: null })).toBe('');
  });

  it('offers the other language, the expected cost and says what it is for', () => {
    const html = render();
    expect(html).toContain(en.meetings.results.translation.toEnglish);
    expect(html).toContain('Estimated cost: 0.0123');
    expect(html).toContain(en.meetings.results.translation.desc);
    expect(html).not.toContain('data-testid="translation-blocked"');
    expect(render({ status: { to: 'vi' }, locale: 'vi' })).toContain(viMessages.meetings.results.translation.toVietnamese);
    // No price set: no figure rather than a guess.
    expect(render({ status: { estimate: { inputTokens: 500, outputTokens: 400, cost: null } } })).not.toContain('Estimated cost');
  });

  it('disables the button and says why when AI is off, the budget is spent, there is nothing to translate or the switch is off', () => {
    for (const [opts, key] of [
      [{ meter: { aiOn: false, state: 'none' } }, 'noModel'],
      [{ meter: { state: 'stop' } }, 'budget'],
      [{ status: { enabled: false, reason: 'nothing' } }, 'nothing'],
      [{ status: { enabled: false, reason: 'off' } }, 'off'],
    ] as const) {
      const html = render(opts);
      expect(html, key).toContain('data-testid="translation-blocked"');
      expect(html, key).toContain(en.meetings.results.translation.blocked[key]);
      expect(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/.exec(html)?.[0], key).toMatch(/\s(?:aria-)?disabled(=|\s|>)/);
      expect(html, key).not.toContain('Estimated cost');
    }
    expect(render({ meter: { state: 'stop' }, locale: 'vi' })).toContain('Chờ ngân sách AI');
  });

  it('shows the translation beside the original, labelled, with a mark for a doubted line and the original with a fixed word for a refused one', () => {
    const html = render({ mine: translations() });
    expect(html).toContain('data-testid="translation-block"');
    expect(html).toContain(en.meetings.results.translation.label);
    expect(html).toContain('Agreed on 1,250,000 for customer A.');
    expect(html).toContain('Keep the old price');
    expect(html).toContain(en.meetings.results.translation.marks.NAME_ADDED);
    // A refused line: the original shows, with the fixed word, and no model text.
    expect(html).toContain('Gửi báo giá cho khách');
    expect(html).toContain(en.meetings.results.translation.refused);
    expect(html).toContain(en.meetings.results.translation.private);
    expect(html).not.toContain(en.meetings.results.translation.stale);
    // The Vietnamese words of the plan.
    const vi = render({ mine: translations(), locale: 'vi' });
    expect(vi).toContain('Bản dịch máy');
    expect(vi).toContain('không dịch được dòng này');
    expect(vi).toContain('Tên riêng có thể khác bản gốc');
  });

  it('marks a translation of an original that changed since as out of date and offers to translate again', () => {
    const html = render({ mine: translations({ stale: true }) });
    expect(html).toContain(en.meetings.results.translation.stale);
    expect(html).toContain(en.meetings.results.translation.again);
    expect(render({ mine: translations({ stale: true }), locale: 'vi' })).toContain('Bản dịch cũ, dịch lại');
  });

  it('keeps a translation the member already has even when translating is now off, and offers no new one', () => {
    const html = render({ status: { enabled: false, reason: 'off' }, mine: translations() });
    expect(html).toContain('data-testid="translation-block"');
    expect(html).toContain(en.meetings.results.translation.blocked.off);
  });
});

describe('the language picker (E3, #3186)', () => {
  it('shows no picker where the server offers only the other language of the pair, so a deployment with none switched on sees no new control', () => {
    const html = render({ status: { targets: ['en'] } });
    expect(html).not.toContain('data-testid="translation-target"');
    expect(html).toContain(en.meetings.results.translation.toEnglish);
  });

  it('offers each language the server lists, each written in its own language, and words the button for the one shown, in both languages', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en : viMessages;
      const html = render({ status: { to: 'zh', targets: ['en', 'zh', 'ko'] }, locale });
      expect(html, locale).toContain('data-testid="translation-target"');
      expect(html, locale).toContain(messages.meetings.translationTargets.label);
      for (const name of ['English', '中文 (简体)', '한국어']) expect(html, `${locale} ${name}`).toContain(name);
      expect(html, locale).not.toContain('日本語');
      // The option of a language carries its own language tag, so a browser picks its font.
      expect(html, locale).toContain('lang="zh-Hans"');
      expect(html, locale).toContain(messages.meetings.translationTargets.to.replace('{language}', '中文 (简体)'));
    }
  });

  it('shows the member\'s translation into the language shown, tagged with its own language, and not the one into another language', () => {
    const into = (to: 'en' | 'zh', text: string): Translations['translations'][number] => ({ stage: 'published', from: 'vi', to, stale: false, createdAt: '2026-11-14 10:00:00+00', segments: [{ key: 'summary', text, state: 'ok', codes: [] }] });
    const mine: Translations = { meetingId: 'm1', translations: [into('en', 'English text of the summary'), into('zh', '摘要的中文翻译')] };
    const zh = render({ status: { to: 'zh', targets: ['en', 'zh'] }, mine });
    expect(zh).toContain('摘要的中文翻译');
    expect(zh).not.toContain('English text of the summary');
    expect(zh).toContain('lang="zh-Hans"');
    const english = render({ status: { to: 'en', targets: ['en', 'zh'] }, mine });
    expect(english).toContain('English text of the summary');
    expect(english).not.toContain('摘要的中文翻译');
  });

  it('tells readers when a shared translation for the selected language is already published so they save AI budget (#8238)', () => {
    const shared = {
      meetingId: 'm1',
      from: 'vi' as const,
      versions: [{ language: 'en' as const, publishedAt: '2026-12-12T00:00:00Z', segments: [{ key: 'summary', text: 'Shared English.' }] }],
    };
    const enHtml = render({ versions: shared, locale: 'en' });
    expect(enHtml).toContain('data-testid="translation-shared-available"');
    expect(enHtml).toContain(en.meetings.results.translation.sharedAvailable.replace('{language}', 'English'));

    const viHtml = render({ versions: shared, locale: 'vi' });
    expect(viHtml).toContain('data-testid="translation-shared-available"');
    expect(viHtml).toContain(viMessages.meetings.results.translation.sharedAvailable.replace('{language}', 'English'));

    // A different selected language with no published version shows no banner.
    const zhHtml = render({ status: { to: 'zh', targets: ['en', 'zh'] }, versions: shared, locale: 'en' });
    expect(zhHtml).not.toContain('data-testid="translation-shared-available"');
  });
});

