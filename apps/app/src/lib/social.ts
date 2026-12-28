// Shared pieces of the Social screens: status tones, provider names, the effective text of a variant as the composer
// shows it, and grouping by day for the agenda.
import { CAPABILITIES, SENT_TO_APP, WORDPRESS_DRAFT, WORDPRESS_PENDING, countText, isDiscordForum, isProvider, mediaKindOf, needsPublicUrls, sentText, validateVariant, type Issue, type Provider } from '@ludy/mod-social/contract';
import { videoTitleRule } from '@ludy/mod-social/contract';
import { SOCIAL_CALENDAR_VIEWS, SOCIAL_VIEW_TABS, type SocialCalendarView } from '@ludy/kernel-contract';
import { getConfig } from './auth.ts';
import { promoteMigratedItem, readLegacyAwareItem, removeMigratedItem, writeMigratedItem } from './storage-migrate.ts';
import { translator } from '../i18n/runtime.ts';

export type VariantStatus =
  | 'draft'
  | 'in_review'
  | 'changes_requested'
  | 'rejected'
  | 'approved'
  | 'scheduled'
  | 'publishing'
  | 'processing'
  | 'published'
  | 'failed'
  | 'ambiguous'
  | 'needs_attention'
  | 'paused'
  | 'cancelled'
  | 'removed';

type Tone = 'secondary' | 'brand' | 'success' | 'warning' | 'destructive' | 'outline';

export const VARIANT_TONE: Record<VariantStatus, Tone> = {
  draft: 'secondary',
  in_review: 'warning',
  changes_requested: 'warning',
  rejected: 'destructive',
  approved: 'brand',
  scheduled: 'brand',
  publishing: 'brand',
  processing: 'brand',
  published: 'success',
  failed: 'destructive',
  ambiguous: 'warning',
  needs_attention: 'destructive',
  paused: 'warning',
  cancelled: 'outline',
  removed: 'outline',
};

// A published variant that is not public yet, by its note: a draft sent to the platform's app (#903, TikTok's inbox),
// or a post the WordPress site keeps as a draft or pending review (#981).
export type NotPublicKey = 'sent_to_app' | 'wordpress_draft' | 'wordpress_pending';
const NOT_PUBLIC: Readonly<Record<string, NotPublicKey>> = { [SENT_TO_APP]: 'sent_to_app', [WORDPRESS_DRAFT]: 'wordpress_draft', [WORDPRESS_PENDING]: 'wordpress_pending' };

export function notPublicKey(v: { status: VariantStatus; error?: { code: string | null } | null }): NotPublicKey | null {
  const code = v.error?.code;
  return v.status === 'published' && code ? (NOT_PUBLIC[code] ?? null) : null;
}

// The key of a variant's status label (social.status.*): a published variant that is not out yet says so instead of
// "Published".
export function variantStatusKey(v: { status: VariantStatus; error?: { code: string | null } | null }): VariantStatus | NotPublicKey {
  return notPublicKey(v) ?? v.status;
}

// Its tone: a draft waiting in the platform's app or on the site still needs a person, so it is not shown as done.
export function variantTone(v: { status: VariantStatus; error?: { code: string | null } | null }): Tone {
  return notPublicKey(v) ? 'warning' : VARIANT_TONE[v.status];
}

// Short names of the providers, the same in every language: product names. The test channel is the one exception, it
// has no product name and is read from the catalog (SO-27, #3659).
export const PROVIDER_NAMES: Record<Exclude<Provider, 'sandbox'>, string> = {
  facebook_page: 'Facebook',
  instagram: 'Instagram',
  zalo_oa: 'Zalo OA',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  threads: 'Threads',
  linkedin: 'LinkedIn',
  x: 'X',
  bluesky: 'Bluesky',
  google_business: 'Google Business',
  telegram: 'Telegram',
  mastodon: 'Mastodon',
  pinterest: 'Pinterest',
  discord: 'Discord',
  wordpress: 'WordPress',
  linkedin_page: 'LinkedIn Page',
};

// The messaging-only channels of the Inbox: they never publish, so they are not a Social Provider, but a screen that lists connections names them.
const MESSAGING_PROVIDER_NAMES: Readonly<Record<string, string>> = { whatsapp: 'WhatsApp', bio_inquiry: 'Trang Bio', landing_page: 'Trang đích', web_chat: 'Chat trực tuyến', web_inquiry: 'Trung tâm trợ giúp', tiktok_shop: 'TikTok Shop' };
// A connection of one of these has no queue, voice, signature, review policy or banned words to set: the Channels screen shows its name, state and disconnect only.
export const isMessagingOnly = (provider: string): boolean => Object.hasOwn(MESSAGING_PROVIDER_NAMES, provider);

export function providerName(provider: string): string {
  if (provider === 'sandbox') return translator()('social.providerSandbox');
  if (provider === 'bio_inquiry') return translator()('social.providerBioInquiry');
  if (provider === 'landing_page') return translator()('social.providerLandingPage');
  if (provider === 'web_chat') return translator()('social.providerWebChat');
  if (provider === 'web_inquiry') return translator()('social.providerWebInquiry');
  return isProvider(provider) && provider !== 'sandbox' ? PROVIDER_NAMES[provider] : (MESSAGING_PROVIDER_NAMES[provider] ?? provider);
}

// The platforms the channels screen lists to connect, in the order Ludy adds them (Social plan §6). A platform the
// deployment has not set up shows as not configured, except LinkedIn Company Pages, which wait on LinkedIn approving
// the app for the Community Management API (#1077) and are listed only where the deployment offers them.
const CONNECT_PLATFORMS = ['facebook_page', 'instagram', 'zalo_oa', 'threads', 'linkedin', 'linkedin_page', 'youtube', 'tiktok', 'x', 'google_business', 'pinterest'] as const;
const LISTED_WHEN_OFFERED: readonly string[] = ['linkedin_page'];
export function connectPlatforms(offered: readonly string[]): (typeof CONNECT_PLATFORMS)[number][] {
  return CONNECT_PLATFORMS.filter((p) => !LISTED_WHEN_OFFERED.includes(p) || offered.includes(p));
}

// What the connect card offers (#3651): the platforms this server has set up (Facebook and Instagram first, the order of
// the list), and the rest, which the card folds into "other platforms" instead of listing each with a badge.
export function connectSplit(offered: readonly string[]): { ready: (typeof CONNECT_PLATFORMS)[number][]; unavailable: (typeof CONNECT_PLATFORMS)[number][] } {
  const all = connectPlatforms(offered);
  return { ready: all.filter((p) => offered.includes(p)), unavailable: all.filter((p) => !offered.includes(p)) };
}

// A time zone for a person, not the IANA name (#3651): "Việt Nam (UTC+7)", or the city and its offset ("Singapore (UTC+8)",
// "New York (UTC-5)"). The offset is today's, so a zone with daylight saving shows the one in force.
export function zoneLabel(zone: string, locale: string): string {
  const offset = (() => {
    try {
      const part = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value ?? '';
      return part === 'GMT' ? 'UTC' : part.replace('GMT', 'UTC');
    } catch {
      return '';
    }
  })();
  const name = zone === 'Asia/Ho_Chi_Minh' ? (locale === 'vi' ? 'Việt Nam' : 'Vietnam') : zone === 'UTC' ? '' : (zone.split('/').pop() ?? zone).replace(/_/g, ' ');
  if (!name) return 'UTC';
  return offset ? `${name} (${offset})` : name;
}

// A variant's text against its channel's limit, the way the platform counts, with the link the channel's adapter adds.
// settings: the variant's, whose link card (#1498) keeps the link out of the text.
export function textBudget(provider: string, body: string, link: { linkUrl?: string | null; mediaCount?: number; settings?: Readonly<Record<string, unknown>> } = {}): { used: number; max: number | null } {
  if (!isProvider(provider)) return { used: body.length, max: null };
  const rule = CAPABILITIES[provider].body;
  return { used: countText(sentText(provider, body, link.linkUrl, link.mediaCount ?? 0, link.settings), rule.count), max: rule.max };
}

export function hasTitle(provider: string): boolean {
  return isProvider(provider) && CAPABILITIES[provider].title !== null;
}

// Whether a channel's variant sends a title: its channel has one, it is a Discord forum post (#1103), named by it, or
// a Facebook Page video or Reel (#1499), whose text and photo posts take none. media: the variant's files.
export function takesTitle(provider: string, settings: Readonly<Record<string, unknown>> | undefined, media: readonly { mime: string }[] = []): boolean {
  if (hasTitle(provider) || isDiscordForum(provider, settings)) return true;
  return isProvider(provider) && videoTitleRule(provider, settings, media.map((m) => ({ kind: mediaKindOf(m.mime) }))) !== null;
}

// The issues a draft would have at submit, checked as it is typed (the server checks again).
// Whether this deployment keeps files where no public link reaches them (local disk, or a store that cannot sign one for
// a platform); unknown before the config loads.
function uploadsDirect(): boolean {
  try {
    const config = getConfig();
    // What the server says it can sign for a platform, when it says; an older server says nothing, and direct uploads then
    // mean local disk, as they always did.
    return config.platformMediaUrls === undefined ? config.uploads === 'direct' : !config.platformMediaUrls;
  } catch {
    return false;
  }
}

export function draftIssues(provider: string, content: { body: string; title: string | null; linkUrl?: string | null; media?: readonly { mime: string; sizeBytes: number; durationMs?: number | null | undefined; width?: number | null | undefined; height?: number | null | undefined }[]; settings?: Record<string, unknown> }): Issue[] {
  if (!isProvider(provider)) return [];
  const media = (content.media ?? []).map((m) => ({ kind: mediaKindOf(m.mime), mime: m.mime, sizeBytes: m.sizeBytes, // Absent: an upload the server has not read yet (the post is not saved); it reads and checks the length on save.
    durationSeconds: m.durationMs === undefined ? 0 : m.durationMs === null ? null : m.durationMs / 1000, width: m.width ?? null, height: m.height ?? null }));
  const issues = validateVariant({ provider, body: content.body, title: content.title, linkUrl: content.linkUrl ?? null, media, ...(content.settings ? { settings: content.settings } : {}) });
  // Files that channel fetches by URL, on a deployment that hands out none (#772): said before the post is submitted.
  if (uploadsDirect() && needsPublicUrls(provider, media, content.settings)) issues.push({ code: 'MEDIA_NEEDS_PUBLIC_STORAGE', field: 'media', limit: null, actual: null });
  return issues;
}

// Local calendar day (yyyy-mm-dd) of an instant, in the viewer's time zone.
export function dayKey(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A value for <input type="datetime-local"> from an instant, in the viewer's time zone, and back.
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// Minutes of the day as HH:MM, and back.
export function minuteLabel(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

export function parseMinute(value: string): number | null {
  // <input type="time"> may add seconds.
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
  if (!m) return null;
  const minute = Number(m[1]) * 60 + Number(m[2]);
  return minute >= 0 && minute < 1440 ? minute : null;
}

export const REVIEWABLE: readonly VariantStatus[] = ['in_review'];
export const SUBMITTABLE: readonly VariantStatus[] = ['draft', 'changes_requested', 'rejected'];
export const EDITABLE: readonly VariantStatus[] = ['draft', 'in_review', 'changes_requested', 'rejected', 'approved', 'scheduled', 'paused', 'failed'];
export const CANCELLABLE: readonly VariantStatus[] = [...EDITABLE];

// A message for the next post page this tab opens (a submit that failed right after the draft was created).
let flash: string | null = null;

export function setFlash(message: string): void {
  flash = message;
}

export function takeFlash(): string | null {
  const message = flash;
  flash = null;
  return message;
}

// The Social home's tab and filters, kept in the address (#574) so a reload or a shared link shows the same list.
// archived (#1299): the posts taken out of every other list, until they are restored.
export const SOCIAL_TABS = ['upcoming', 'calendar', 'board', 'review', 'attention', 'drafts', 'done', 'archived', 'metrics', 'library'] as const;
export type SocialTab = (typeof SOCIAL_TABS)[number];
// The tabs the Posts screen draws (#3655): the status lists only. The schedule, the calendar and the board are views of
// the same posts, switched beside them; the figures and the photo library are screens of their own, reached from the
// tools menu. Every name stays valid in the address, so an old link or a saved view still opens.
export const SOCIAL_STATUS_TABS = ['upcoming', 'review', 'attention', 'drafts', 'done', 'archived'] as const;
export type SocialStatusTab = (typeof SOCIAL_STATUS_TABS)[number];
// The views of the posts: a list (the status tabs), the calendar and the board.
export const SOCIAL_VIEWS = ['list', 'calendar', 'board'] as const;
export type SocialView = (typeof SOCIAL_VIEWS)[number];
export function viewOfTab(tab: SocialTab): SocialView | null {
  return tab === 'calendar' ? 'calendar' : tab === 'board' ? 'board' : tab === 'metrics' || tab === 'library' ? null : 'list';
}
// The tab a view opens: the list keeps the status tab it was on, else the schedule.
export function tabOfView(view: SocialView, listTab: SocialTab): SocialTab {
  return view === 'calendar' ? 'calendar' : view === 'board' ? 'board' : (SOCIAL_STATUS_TABS as readonly string[]).includes(listTab) ? listTab : 'upcoming';
}
// The two screens that are no list of posts: their own page under the Posts address.
export const isSocialScreen = (tab: SocialTab): boolean => tab === 'metrics' || tab === 'library';
// The tab the Posts screen opens on when the address names none (#3654): what waits for a person comes first. Posts in review,
// then posts that failed or need someone, else the schedule.
export function defaultSocialTab(counts: { review: number; attention: number }): SocialTab {
  return counts.review > 0 ? 'review' : counts.attention > 0 ? 'attention' : 'upcoming';
}
// Maximum combined campaign + content tag filters allowed on social.posts.list (#10271).
export const MAX_SOCIAL_FILTER_LABELS = 5;

export interface SocialSearch {
  tab?: SocialTab;
  channel?: string;
  // Legacy single label id (#639): kept for existing links and saved views.
  label?: string;
  // Dedicated campaign label filter (#10271).
  campaign?: string;
  // Multi-select content tag label filters (#10271).
  tags?: string[];
  q?: string;
  // Local calendar days, YYYY-MM-DD, both included.
  from?: string;
  to?: string;
  // Whose posts (#640, #1300): assigned to or written by the viewer ("me") or a member (their id).
  assignee?: string;
  author?: string;
  // The calendar's view mode and the day it shows (#1300, #9891), so a reload or a link opens the same period.
  view?: SocialCalendarView;
  date?: string;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// "me" or a member's id; anything else is dropped.
const memberParam = (value: unknown): string | undefined => (value === 'me' || (typeof value === 'string' && UUID_RE.test(value)) ? (value as string).toLowerCase() : undefined);
// A real calendar day, so a typed link like 2026-02-31 is dropped rather than rolled over.
function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const at = new Date(y, m - 1, d);
  return y > 0 && at.getFullYear() === y && at.getMonth() === m - 1 && at.getDate() === d;
}

function parseTagList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!UUID_RE.test(trimmed)) continue;
    const id = trimmed.toLowerCase();
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_SOCIAL_FILTER_LABELS) break;
  }
  return out.length > 0 ? out : undefined;
}

export function parseSocialSearch(search: Record<string, unknown>): SocialSearch {
  const out: SocialSearch = {};
  if (typeof search.tab === 'string' && (SOCIAL_TABS as readonly string[]).includes(search.tab)) out.tab = search.tab as SocialTab;
  if (typeof search.channel === 'string' && UUID_RE.test(search.channel)) out.channel = search.channel;
  if (typeof search.label === 'string' && UUID_RE.test(search.label)) out.label = search.label.toLowerCase();
  if (typeof search.campaign === 'string' && UUID_RE.test(search.campaign)) out.campaign = search.campaign.toLowerCase();
  const tags = parseTagList(search.tags);
  if (tags) out.tags = tags;
  if (typeof search.q === 'string' && search.q.trim()) out.q = search.q.trim().slice(0, 200);
  if (isDay(search.from)) out.from = search.from;
  if (isDay(search.to)) out.to = search.to;
  const assignee = memberParam(search.assignee);
  if (assignee) out.assignee = assignee;
  // The links before #1300 said mine=1 for the viewer's own posts.
  else if (search.mine === true || search.mine === '1' || search.mine === 'true') out.assignee = 'me';
  const author = memberParam(search.author);
  if (author) out.author = author;
  if (search.view === 'week_condensed') out.view = 'week-condensed';
  else if (typeof search.view === 'string' && (SOCIAL_CALENDAR_VIEWS as readonly string[]).includes(search.view)) out.view = search.view as SocialCalendarView;
  if (isDay(search.date)) out.date = search.date;
  return out;
}

// Combined deduplicated label IDs from campaign, content tags, and legacy label filters (capped at 5).
export function activeLabelIds(search: Pick<SocialSearch, 'label' | 'campaign' | 'tags'>): string[] {
  const out: string[] = [];
  for (const id of [search.campaign, ...(search.tags ?? []), search.label]) {
    if (!id) continue;
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_SOCIAL_FILTER_LABELS) break;
  }
  return out;
}

// The Social home's tabs and filters a saved view keeps (#1300): every filter but the calendar's day, so a view opens on
// today; the metrics and library tabs are no view of the posts.
export type ViewFilters = Omit<SocialSearch, 'date' | 'tab'> & { tab?: (typeof SOCIAL_VIEW_TABS)[number] };
export function viewFiltersOf(search: SocialSearch): ViewFilters {
  const out = Object.fromEntries(
    Object.entries(search).filter(([k, v]) => k !== 'date' && k !== 'tab' && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)),
  ) as ViewFilters;
  // The schedule is the default view, so a view of it keeps no tab (the address names it now, #3654).
  if (search.tab && search.tab !== 'upcoming' && (SOCIAL_VIEW_TABS as readonly string[]).includes(search.tab)) out.tab = search.tab as NonNullable<ViewFilters['tab']>;
  return out;
}

// Whether two sets of view filters are the same, whatever their key order or tag order.
export function sameViewFilters(a: ViewFilters, b: ViewFilters): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ViewFilters>;
  return [...keys].every((k) => {
    if (k === 'tags') {
      const av = [...new Set(a.tags ?? [])].sort();
      const bv = [...new Set(b.tags ?? [])].sort();
      return av.length === bv.length && av.every((id, i) => id === bv[i]);
    }
    return (a[k] ?? undefined) === (b[k] ?? undefined);
  });
}

// The address of a saved view: its filters through the same checks as a typed link, the tab defaulting to the agenda.
export function searchOfView(filters: Record<string, unknown>): SocialSearch {
  const search = parseSocialSearch(filters);
  delete search.date;
  return search;
}

// The list query's range for local days: from the start of `from` to the end of `to`.
export function dayRange(from: string | undefined, to: string | undefined): { from?: string; to?: string } {
  const start = (day: string) => new Date(`${day}T00:00:00`);
  const out: { from?: string; to?: string } = {};
  if (from && !Number.isNaN(start(from).getTime())) out.from = start(from).toISOString();
  if (to && !Number.isNaN(start(to).getTime())) {
    const end = start(to);
    end.setDate(end.getDate() + 1);
    out.to = end.toISOString();
  }
  return out;
}
// The platforms whose picture rules differ enough to name (#3657): shown only for the channels the post has, in this order.
export const MEDIA_RULE_PROVIDERS = ['instagram', 'facebook_page', 'zalo_oa'] as const;
export type MediaRuleProvider = (typeof MEDIA_RULE_PROVIDERS)[number];
export function mediaRuleProviders(providers: readonly string[]): MediaRuleProvider[] {
  return MEDIA_RULE_PROVIDERS.filter((p) => providers.includes(p));
}

// The list the person last looked at in an organization (#3656): its tab and filters, kept for this browser tab, so "Quay lại" on a post or a
// settings screen returns to it, not to the default tab. Storage may be unavailable (a private window): then none.
const LIST_KEY = 'ludy:social-list';
const LEGACY_LIST_KEY = 'crove:social-list';
export function rememberSocialList(slug: string, search: SocialSearch): void {
  try {
    writeMigratedItem(sessionStorage, `${LIST_KEY}:${slug}`, `${LEGACY_LIST_KEY}:${slug}`, JSON.stringify(search));
  } catch {
    // Not kept: the way back opens the default list.
  }
}
export function lastSocialList(slug: string): SocialSearch {
  const key = `${LIST_KEY}:${slug}`;
  const legacyKey = `${LEGACY_LIST_KEY}:${slug}`;
  try {
    const entry = readLegacyAwareItem(sessionStorage, key, legacyKey);
    if (!entry) return {};
    const parsed = parseSocialSearch(JSON.parse(entry.value) as Record<string, unknown>);
    if (entry.fromLegacy) promoteMigratedItem(sessionStorage, key, legacyKey, entry.value);
    return parsed;
  } catch {
    try {
      removeMigratedItem(sessionStorage, key, legacyKey);
    } catch {
      // Ignore unavailable storage.
    }
    return {};
  }
}
