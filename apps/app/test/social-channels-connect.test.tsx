// SPDX-License-Identifier: AGPL-3.0-only
// The Channels screen's connect path (#3651): only what can be connected is offered, a time zone reads as a place and an
// offset, and the settings of the whole line sit in one group that is folded on a phone and open on a wide screen.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AdPlatformBadge } from '../src/components/ads-connect-dialog.tsx';
import { PlatformBadge } from '../src/components/social-connect-dialog.tsx';
import { GeneralSettings } from '../src/components/social-general-settings.tsx';
import { needsFocusedStep, orderVietnamFirst } from '../src/lib/social-connect.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { connectSplit, zoneLabel } from '../src/lib/social.ts';

const render = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(<I18nProvider>{node}</I18nProvider>);
};

describe('what the connect card offers', () => {
  it('lists what this server has set up first, Facebook and Instagram before the rest, and folds the others away', () => {
    const none = connectSplit([]);
    expect(none.ready).toEqual([]);
    expect(none.unavailable.slice(0, 2)).toEqual(['facebook_page', 'instagram']);
    const some = connectSplit(['instagram', 'facebook_page', 'tiktok']);
    expect(some.ready).toEqual(['facebook_page', 'instagram', 'tiktok']);
    expect(some.unavailable).not.toContain('facebook_page');
    expect(some.unavailable).toContain('x');
    // LinkedIn Company Pages are listed only where the server offers them.
    expect(connectSplit([]).unavailable).not.toContain('linkedin_page');
    expect(connectSplit(['linkedin_page']).ready).toEqual(['linkedin_page']);
  });

  it('says in plain words who connects and what is not available yet, with no setting names, in both languages', () => {
    expect(vi.social.adminsConnect).toContain('Chỉ chủ sở hữu hoặc quản trị viên kết nối kênh');
    expect(en.social.adminsConnect).toContain('Only an owner or admin can connect a channel');
    expect(vi.social.otherPlatforms).toBe('Nền tảng khác (chưa dùng được)');
    expect(vi.social.noChannelsMember).toContain('Nhờ chủ sở hữu hoặc quản trị viên');
    for (const copy of [vi.social, en.social]) {
      for (const key of ['adminsConnect', 'sandboxTitle', 'nothingToConnect', 'otherPlatforms', 'otherPlatformsHint', 'generalSettingsTitle', 'generalSettingsHint', 'noChannelsMember', 'whatsappAccessToken', 'whatsappPhoneNumberId', 'whatsappWabaId', 'telegramBotToken', 'discordWebhook', 'mastodonToken'] as const) {
        expect(copy[key], key).not.toMatch(/token|WABA|webhook|system user|Phone number ID|[A-Z]{3,}_[A-Z_]+/i);
      }
      for (const key of ['title', 'hint', 'hintNoAi', 'link'] as const) {
        expect(copy.inboxSettingsCard[key], `inboxSettingsCard.${key}`).not.toMatch(/token|WABA|webhook|system user|Phone number ID|[A-Z]{3,}_[A-Z_]+/i);
      }
    }
    expect(vi.social.generalSettingsHint).not.toContain('mẫu trả lời');
    expect(en.social.generalSettingsHint).not.toContain('saved replies');
    expect(vi.social.telegramBotToken).toContain('@BotFather');
  });
});

describe('a time zone for a person', () => {
  it('names Viet Nam with its offset and other zones by city and offset', () => {
    expect(zoneLabel('Asia/Ho_Chi_Minh', 'vi')).toBe('Việt Nam (UTC+7)');
    expect(zoneLabel('Asia/Ho_Chi_Minh', 'en')).toBe('Vietnam (UTC+7)');
    expect(zoneLabel('Asia/Singapore', 'vi')).toBe('Singapore (UTC+8)');
    expect(zoneLabel('Asia/Tokyo', 'en')).toBe('Tokyo (UTC+9)');
    expect(zoneLabel('UTC', 'en')).toBe('UTC');
    expect(zoneLabel('America/New_York', 'en')).toMatch(/^New York \(UTC-[45]\)$/);
    // A name the runtime does not know is shown as its city, with no offset.
    expect(zoneLabel('Mars/Olympus_Mons', 'en')).toBe('Olympus Mons');
  });
});

describe('the general settings group', () => {
  const group = (open?: boolean) => render(<GeneralSettings {...(open === undefined ? {} : { open })}><p>giọng văn</p></GeneralSettings>);

  it('is folded where it starts folded, with its cards kept in the page but hidden', () => {
    const html = group(false);
    expect(html).toContain('Cài đặt chung');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/<div id="[^"]+" hidden=""[^>]*><p>giọng văn<\/p>/);
  });

  it('is open where it starts open', () => {
    const html = group(true);
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('hidden=""');
  });

  it('starts folded with no window to ask about the screen width (server render)', () => {
    expect(group()).toContain('aria-expanded="false"');
  });
});

describe('Vietnam-first platform ordering and focused connect steps (#6957)', () => {
  it('places Facebook, Zalo OA, Instagram and Threads ahead of other ready platforms', () => {
    expect(orderVietnamFirst(['tiktok', 'threads', 'instagram', 'zalo_oa', 'facebook_page', 'youtube'])).toEqual([
      'facebook_page',
      'zalo_oa',
      'instagram',
      'threads',
      'tiktok',
      'youtube',
    ]);
  });

  it('opens a focused dialog step for Inbox opt-in and manual platforms, and starts OAuth directly for others', () => {
    const oauth = ['facebook_page', 'zalo_oa', 'instagram', 'threads', 'tiktok'] as const;
    expect(needsFocusedStep('facebook_page', oauth)).toBe(true);
    expect(needsFocusedStep('instagram', oauth)).toBe(true);
    expect(needsFocusedStep('threads', oauth)).toBe(true);
    expect(needsFocusedStep('whatsapp', oauth)).toBe(true);
    expect(needsFocusedStep('bluesky', oauth)).toBe(true);
    expect(needsFocusedStep('zalo_oa', oauth)).toBe(false);
    expect(needsFocusedStep('tiktok', oauth)).toBe(false);
  });
});

describe('platform brand SVG badges', () => {
  const socialProviders = [
    ['facebook_page', 'FB'],
    ['zalo_oa', 'ZO'],
    ['instagram', 'IG'],
    ['threads', 'TH'],
    ['whatsapp', 'WA'],
    ['telegram', 'TG'],
    ['linkedin', 'in'],
    ['linkedin_page', 'in'],
    ['youtube', 'YT'],
    ['tiktok', 'TT'],
    ['x', 'X'],
    ['google_business', 'GB'],
    ['pinterest', 'P'],
    ['bluesky', 'BS'],
    ['mastodon', 'M'],
    ['wordpress', 'WP'],
    ['discord', 'DC'],
    ['sandbox', '★'],
  ] as const;

  it('renders official SVG brand icons instead of 2-letter text monograms for all social platforms', () => {
    for (const [provider, oldMonogram] of socialProviders) {
      const html = renderToStaticMarkup(<PlatformBadge provider={provider} />);
      expect(html, provider).toContain('<svg');
      expect(html, provider).toContain('aria-hidden="true"');
      expect(html, provider).toContain('size-10');
      expect(html, provider).not.toContain(`>${oldMonogram}<`);
    }
    expect(renderToStaticMarkup(<PlatformBadge provider="facebook_page" size="sm" />)).toContain('size-8');
  });

  it('renders official SVG brand icons for ad platforms and uses unique gradient IDs for Instagram', () => {
    for (const [platform, oldMonogram] of [
      ['meta', 'M'],
      ['google', 'G'],
      ['sandbox', '★'],
    ] as const) {
      const html = renderToStaticMarkup(<AdPlatformBadge platform={platform} />);
      expect(html, platform).toContain('<svg');
      expect(html, platform).toContain('aria-hidden="true"');
      expect(html, platform).not.toContain(`>${oldMonogram}<`);
    }
    const twoInstagrams = renderToStaticMarkup(
      <>
        <PlatformBadge provider="instagram" />
        <PlatformBadge provider="instagram" />
      </>,
    );
    const ids = [...twoInstagrams.matchAll(/<linearGradient id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('falls back gracefully for an unknown provider', () => {
    const html = renderToStaticMarkup(<PlatformBadge provider="custom_channel" size="sm" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('size-8');
    expect(html).toContain('>CU<');
  });
});
