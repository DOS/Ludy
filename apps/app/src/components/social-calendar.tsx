// The Social calendar (#580): month and week views of when each channel goes out, in the viewer's time zone. Owners
// and admins drag a scheduled channel to another day (same time of day) to move it; a click on a day starts a post
// planned for it. At phone width the week is a list of days. Vietnamese occasions (#702) show on their days, each
// starting a post planned a few days before, with a list of the next 60 days; a viewer can hide them. Members switch to
// picking (#1057): a click on a post then ticks it for the bulk bar's labels and assignee instead of opening it.
// Members plan drafts (#1145): the "Chưa có ngày" list holds the drafts with no time yet, and a draft dropped on a day
// (or a planned draft moved to another) gets its planned time through social.post.update with the revision shown. In
// week view the hours of each day are drop targets while something is dragged. Without dragging, the list's "Đặt ngày"
// and the chip's menu set a date and time by keyboard; at phone width, where chips are too narrow for a menu, the list
// is a plain list with its "Đặt ngày".
// Under a channel filter only that channel's chips show (#1044), and the gaps of its queue (#1158): its open slots, as
// dashed "Trống" chips (greyed while the queue is paused). An owner or admin drops an approved or scheduled channel on
// one to put it in exactly that slot (social.variant.schedule with slotAt); a draft dropped there, by a member too, gets
// the slot's time as its planned time. The chip's menu and the list's "Đặt ngày" offer the same slots by keyboard.
// One chip per post and minute (#1220): a post's channels at the same time are one chip naming the channels (or how
// many) and their statuses in words. A chip dragged moves its channels that may move (scheduled ones through
// social.variant.reschedule with the time shown, so a channel moved meanwhile is refused as stale, #956; drafts at the
// post's planned time through social.post.update), and the result names the channels that stayed and why. A day with
// more chips than it shows has a "+N" button opening a dialog with every post and channel of the day, their times and
// statuses, each with its link, its "Đặt ngày" or slot, and a tick for the bulk bar. A drop while a move is still
// running is refused and said so (#1044). The Social home keeps the month or week and its day in the address (#1300).
import { useMutation, useQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { isCampaign, occasionsBetween, type Occasion } from '@ludy/mod-social/contract';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogTitle } from '@ludy/ui/components/dialog';
import { DocumentIcon } from '@ludy/ui/components/document-icon';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';
import { DateInput } from './date-input.tsx';
import { PlatformBrandIcon } from './platform-brand-icon.tsx';
import { TimeInput } from './time-input.tsx';
import { UnansweredComments, UnansweredProvider } from './social-unanswered.tsx';
import { PostPerformanceProvider, SocialPostPerformancePreview } from './social-post-performance-preview.tsx';
import { ErrorText, Spinner } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isSameOrgForCache, isStageOrArchivedPostsKey } from '../lib/optimistic-session.ts';
import { providerName, VARIANT_TONE, variantStatusKey, variantTone } from '../lib/social.ts';
import { BEST_TIME_DAYS, bestSlotSearch, channelBestTimes, knownZone, listedPosts, takenTimes, weekBestSlots, type BestTimeSuggestion } from '../lib/social-best-time.ts';
import {
  addDays,
  CALENDAR_VIEWS,
  calendarGroups,
  calendarItems,
  calendarThumbnailsShown,
  condensedDayEntries,
  DAY_MS,
  dayId,
  daysOutsideCampaign,
  DROP_HOURS,
  effectiveThumbnailDensity,
  followsPlan,
  groupDrop,
  groupLeadMedia,
  groupMovable,
  groupsByDay,
  groupStatuses,
  isWeekView,
  localMoment,
  notesByDay,
  planDrop,
  plannedAt,
  runGroupMove,
  setCalendarThumbnailsShown,
  slotDrop,
  slotRange,
  slotsByDay,
  slotVariant,
  startOfDay,
  viewDays,
  viewerTimezoneBadge,
  type CalendarGroup,
  type CalendarItem,
  type CalendarMedia,
  type GroupMove,
  type GroupMoveResult,
  type OpenSlot,
  type PlanRequest,
  type PlanTarget,
  type SlotRequest,
  type ThumbnailDensity,
  type View,
} from '../lib/social-calendar.ts';
import { isDocument, useImageUrl } from './social-media-source.tsx';
import { FlightChip, FlightDaySection } from './social-calendar-flights.tsx';
import { NoteChip, NoteEditor, type NoteDraft } from './social-calendar-notes.tsx';
import { getConfig } from '../lib/auth.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { dayIsPast, flightsByDay, flightsRange, flightsWanted } from '../lib/social-flights.ts';
import { CalendarLabelPills, QuickTagPopover, useLabels, type SocialLabel } from './social-labels.tsx';
import { PlanExportPanel } from './social-plan-export.tsx';
import { filterOffPackOccasions, occasionStart, occasionsShown, setOccasionsShown } from '../lib/social-occasions.ts';
import { OccasionPackButton, packOpenFor } from './social-occasion-pack.tsx';

const NO_OFF_OCCASIONS: readonly string[] = [];

const VIEW_LABEL_KEY: Record<View, 'month' | 'week' | 'weekCondensed'> = {
  month: 'month',
  week: 'week',
  'week-condensed': 'weekCondensed',
};

const excerpt = (text: string) => text.replace(/\s+/g, ' ').trim();

type Post = CalendarItem['post'];
// What is being dragged: a chip on the calendar (a post's channels at one time, #1220), or an undated draft from the
// list (#1145).
type Dragged = { kind: 'group'; key: string } | { kind: 'post'; id: string };
// A draft or channel opened in the date editor, with the text it is named by: item is the chip it was opened from (null:
// the undated list), and dates whether it may be given any date and time (a planned draft) or only an open slot (#1158).
type Planning = Omit<PlanTarget, 'post'> & { post: Post; text: string; item: CalendarItem | null; dates: boolean };
type Scheduling = Extract<SlotRequest, { kind: 'schedule' }>;
// The date and time typed in the date editor (#1350), kept by SocialCalendar for the target it was opened for.
type PlanDraft = { date: string; time: string };
const planKey = (target: Planning) => `${target.post.id}:${target.item?.v.id ?? ''}`;

// The undated drafts the list shows, the post list's default page.
const UNDATED_LIMIT = 50;

const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

// A channel by its provider and, when it has one, its name.
function channelLabel(item: CalendarItem, names: Map<string, string>): string {
  const name = names.get(item.v.connectionId);
  return name ? `${providerName(item.v.provider)} (${name})` : providerName(item.v.provider);
}

// No posts yet: a stable empty list, so the provider's read keeps its place while the calendar loads.
const NO_POSTS: Post[] = [];

const groupText = (group: CalendarGroup, empty: string) => excerpt((group.items[0] as CalendarItem).v.effective.body) || empty;

function isUndatedQueryKey(key: QueryKey): boolean {
  if (key.includes('undated')) return true;
  return key.some((part) => {
    if (typeof part !== 'object' || part === null) return false;
    const obj = part as { undated?: unknown; input?: { undated?: unknown } };
    return obj.undated === true || obj.input?.undated === true;
  });
}

function isInfinitePostData(data: unknown): data is InfiniteData<Post[]> {
  return typeof data === 'object' && data !== null && 'pages' in data && Array.isArray((data as InfiniteData<Post[]>).pages);
}

function mapPostListData(data: unknown, fn: (post: Post) => Post | null): unknown {
  if (Array.isArray(data)) {
    const next: Post[] = [];
    for (const p of data as Post[]) {
      const res = fn(p);
      if (res) next.push(res);
    }
    return next;
  }
  if (isInfinitePostData(data)) {
    return {
      ...data,
      pages: data.pages.map((page) => {
        const next: Post[] = [];
        for (const p of page) {
          const res = fn(p);
          if (res) next.push(res);
        }
        return next;
      }),
    };
  }
  return data;
}

function extractPost(data: unknown, postId: string): Post | undefined {
  if (Array.isArray(data)) return (data as Post[]).find((p) => p.id === postId);
  if (isInfinitePostData(data)) {
    for (const page of data.pages) {
      const hit = page.find((p) => p.id === postId);
      if (hit) return hit;
    }
  }
  return undefined;
}

type PostSnapshot = { key: QueryKey; undated: boolean; post: Post | undefined };

function capturePostSnapshots(postId: string): { snapshots: PostSnapshot[]; foundPost: Post | undefined } {
  const snapshots: PostSnapshot[] = [];
  let foundPost: Post | undefined;
  for (const [key, data] of queryClient.getQueriesData({ queryKey: orpc.social.posts.key() })) {
    if (isStageOrArchivedPostsKey(key)) continue;
    const post = extractPost(data, postId);
    if (post && !foundPost) foundPost = post;
    snapshots.push({ key, undated: isUndatedQueryKey(key), post });
  }
  return { snapshots, foundPost };
}

const PLANNED_STATUSES: ReadonlySet<string> = new Set(['draft', 'in_review', 'changes_requested', 'approved']);

function keyHasConnectionId(key: QueryKey, connId: string): boolean {
  return key.some((part) => {
    if (!part || typeof part !== 'object') return false;
    const obj = part as { connectionId?: unknown; input?: unknown };
    if (obj.connectionId === connId) return true;
    return Boolean(
      obj.input &&
        typeof obj.input === 'object' &&
        'connectionId' in obj.input &&
        (obj.input as { connectionId?: unknown }).connectionId === connId,
    );
  });
}

function rollbackPostSnapshots(snapshots: readonly PostSnapshot[] | undefined, postId: string) {
  if (!snapshots) return;
  for (const snap of snapshots) {
    queryClient.setQueryData(snap.key, (current: unknown) => {
      if (!current) return current;
      if (snap.post === undefined) {
        return mapPostListData(current, (p) => (p.id === postId ? null : p));
      }
      if (Array.isArray(current)) {
        const list = current as Post[];
        return list.some((p) => p.id === postId) ? list.map((p) => (p.id === postId ? snap.post! : p)) : [...list, snap.post];
      }
      return mapPostListData(current, (p) => (p.id === postId ? snap.post! : p));
    });
  }
}

function applyPostPlan(post: Post, scheduledAt: string, plannedVariantIds?: ReadonlySet<string>): Post {
  const oldMs = post.scheduledAt ? Date.parse(post.scheduledAt) : null;
  return {
    ...post,
    scheduledAt,
    variants: post.variants.map((v) => {
      if (!PLANNED_STATUSES.has(v.status)) return v;
      if (plannedVariantIds) {
        return plannedVariantIds.has(v.id) ? { ...v, effectiveAt: scheduledAt } : v;
      }
      const vMs = v.effectiveAt ? Date.parse(v.effectiveAt) : null;
      const followsOld = oldMs !== null && vMs !== null && vMs === oldMs;
      return v.effectiveAt === null || followsOld ? { ...v, effectiveAt: scheduledAt } : v;
    }),
  };
}

function applySlotToPost(post: Post, variantId: string, slotAt: string): Post {
  return {
    ...post,
    variants: post.variants.map((v) =>
      v.id === variantId ? { ...v, status: 'scheduled' as const, effectiveAt: slotAt, queueSlotAt: slotAt } : v,
    ),
  };
}

function applyCalendarOptimisticPost(
  snapshots: readonly PostSnapshot[],
  calendarKey: QueryKey,
  postId: string,
  updater: (post: Post) => Post,
  promoteFromUndated: boolean,
  sourcePost: Post | undefined,
) {
  for (const snap of snapshots) {
    queryClient.setQueryData(snap.key, (current: unknown) => {
      if (snap.undated && promoteFromUndated) {
        return mapPostListData(current, (p) => (p.id === postId ? null : p));
      }
      if (promoteFromUndated && sourcePost && JSON.stringify(snap.key) === JSON.stringify(calendarKey) && Array.isArray(current)) {
        const list = current as Post[];
        return list.some((p) => p.id === postId)
          ? list.map((p) => (p.id === postId ? updater(p) : p))
          : [...list, updater(sourcePost)];
      }
      return mapPostListData(current, (p) => (p.id === postId ? updater(p) : p));
    });
  }
}

const thumbClock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Lightweight lazy thumbnail for Social Calendar post cards (#9951). Uses inline phrasing elements (`span`) so it stays
// valid HTML inside both `<Link>` and `<button>` chip wrappers, gates blob fetches via IntersectionObserver when
// available, skips blob fetches and observers for PDFs, and shows video/PDF/multi-media indicators.
function CalendarThumb({
  media,
  count,
  density,
  fallbackAlt,
}: {
  media: CalendarMedia;
  count: number;
  density: Exclude<ThumbnailDensity, 'none'>;
  fallbackAlt: string;
}) {
  const t = useTranslations('social.calendar');
  const pdf = isDocument(media.mime);
  const video = media.mime.startsWith('video/');
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [inView, setInView] = useState(() => pdf || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (pdf || inView || typeof IntersectionObserver === 'undefined') return;
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pdf, inView]);
  const url = useImageUrl(media.fileId, !pdf && inView);
  const alt = media.altText?.trim() || media.filename?.trim() || fallbackAlt;
  const wide = density === 'wide';
  return (
    <span
      ref={hostRef}
      data-testid="calendar-chip-thumb"
      data-density={density}
      className={cn(
        'relative block overflow-hidden rounded border border-border/60 bg-muted',
        wide ? 'mb-1.5 aspect-video w-full' : 'size-10 shrink-0',
      )}
    >
      {pdf ? (
        <span
          role="img"
          aria-label={alt}
          data-testid="calendar-thumb-pdf"
          className={cn(
            'flex size-full flex-col items-center justify-center bg-muted text-center',
            wide ? 'gap-0.5 p-1.5' : 'p-0.5',
          )}
        >
          <DocumentIcon className={cn('shrink-0 text-muted-foreground', wide ? 'size-5' : 'size-4')} />
          {wide && (
            <span className="line-clamp-1 w-full text-xs leading-tight text-foreground">
              {media.filename?.trim() || alt}
            </span>
          )}
          <span
            className={cn(
              'text-xs font-semibold tracking-wide text-subtle-foreground uppercase',
              wide ? 'rounded bg-background/80 px-1' : 'leading-none',
            )}
          >
            PDF
          </span>
        </span>
      ) : !url.url ? (
        <span aria-hidden="true" className={cn('block size-full bg-muted', url.isLoading && 'motion-safe:animate-pulse')} />
      ) : video ? (
        <video
          src={`${url.url}#t=0.001`}
          aria-label={alt}
          muted
          playsInline
          preload="metadata"
          className="block size-full object-cover"
        />
      ) : (
        <img
          src={url.url}
          alt={alt}
          loading="lazy"
          decoding="async"
          draggable={false}
          className="block size-full object-cover"
        />
      )}
      {video && (
        <span
          data-testid="calendar-thumb-video-badge"
          className={cn(
            'absolute rounded bg-background/85 text-xs leading-none font-medium text-foreground tabular-nums',
            wide ? 'bottom-1 left-1 px-1.5 py-0.5' : 'bottom-0.5 left-0.5 px-1 py-0.5',
          )}
        >
          <span aria-hidden="true">▶</span>
          {wide && media.durationMs ? ` ${thumbClock(media.durationMs)}` : ''}
        </span>
      )}
      {count > 1 && (
        <span
          data-testid="calendar-thumb-count"
          className={cn(
            'absolute rounded bg-background/85 text-xs leading-none font-medium text-foreground tabular-nums',
            wide ? 'top-1 right-1 px-1.5 py-0.5' : 'top-0.5 right-0.5 px-1 py-0.5',
          )}
        >
          <span aria-hidden="true">+{count - 1}</span>
          <span className="sr-only">{t('thumbnailsMore', { count: count - 1 })}</span>
        </span>
      )}
    </span>
  );
}

// One chip per post and minute (#1220): the time, the channel (or how many), the statuses in words and the text.
// picked: null shows a link to the post (dragged when a channel of it may move: scheduled ones by owners and admins,
// planned drafts by members too); true or false, picking (#1057), where a click ticks or unticks the chip's post for
// the bulk bar instead. onPlan: the chip's menu, which opens the date editor for a planned draft (#1145) or the open
// slots (#1158).
export function Chip({
  group,
  slug,
  names,
  labels,
  draggable,
  picked,
  onToggle,
  onDragStart,
  onDragEnd,
  onPlan,
  menu,
  condensed = false,
  thumbnailDensity = 'none',
}: {
  group: CalendarGroup;
  slug: string;
  names: Map<string, string>;
  labels?: readonly SocialLabel[];
  draggable: boolean;
  picked: boolean | null;
  onToggle: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onPlan: (() => void) | null;
  // What the menu does: change a draft's planned date, or put the channel in an open slot (#1158).
  menu: 'changeDate' | 'toSlot';
  // Condensed week card (#9891): time, channel brand icons, status, and post snippet stacked compactly.
  condensed?: boolean;
  // Post media thumbnail density (#9951): none (month or toggled off), wide (<= 3/day), or compact (>= 4/day).
  thumbnailDensity?: ThumbnailDensity;
}) {
  const t = useTranslations('social');
  const f = useFormat();
  const descId = useId();
  const start = (e: DragEvent) => {
    e.dataTransfer.setData('text/plain', `group:${group.key}`);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart();
  };
  const first = group.items[0] as CalendarItem;
  // A series post or one of its copies (#979).
  const recurring = group.post.recurrence !== null || group.post.recurrenceSourceId !== null;
  const time = f.time(group.at.toISOString());
  // A single channel by its name too (#3655): two Pages of one network read alike without it, and a title shows nothing on touch.
  const channels = group.items.length === 1 ? channelLabel(first, names) : t('calendar.channels', { count: group.items.length });
  const statuses = groupStatuses(group)
    .map((s) => t(`status.${s.key}`))
    .join(', ');
  const detailText = [
    time,
    group.items.map((i) => `${channelLabel(i, names)}: ${t(`status.${variantStatusKey(i.v)}`)}`).join('; '),
    group.planned ? t('calendar.planned') : null,
    recurring ? t('calendar.recurring') : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const leadMedia = thumbnailDensity === 'none' ? null : groupLeadMedia(group);
  const activeDensity: ThumbnailDensity = leadMedia ? thumbnailDensity : 'none';
  const look = cn(
    'block overflow-hidden rounded-md border text-xs text-foreground transition-colors hover:border-ring/60 pointer-coarse:min-h-11 max-md:min-h-11',
    condensed ? 'px-2 py-1.5' : activeDensity === 'wide' ? 'px-1.5 py-1.5' : activeDensity === 'compact' ? 'px-1.5 py-1' : 'px-1.5 py-0.5',
    group.planned ? 'border-dashed bg-background text-muted-foreground' : 'bg-card',
    // Taken down from its platform (#860): still on its day, struck through.
    group.items.every((i) => i.v.status === 'removed') && 'text-muted-foreground line-through',
  );
  const text = groupText(group, t('emptyText'));
  const uniqueProviders = condensed ? [...new Set(group.items.map((i) => i.v.provider))] : [];
  const hasPublished = group.items.some((i) => i.v.status === 'published');
  const perfMode = condensed ? 'chip-condensed' : 'chip-month';
  // Two lines in grid cells, or a compact stacked card with channel brand icons in condensed week mode (#9891).
  const textBody = condensed ? (
    <>
      <span className="flex items-center gap-1">
        <span className="shrink-0 font-mono font-medium tabular-nums">{time}</span>
        <span className="inline-flex shrink-0 items-center gap-0.5" data-testid="chip-channel-icons">
          {uniqueProviders.slice(0, 3).map((provider) => (
            <PlatformBrandIcon key={provider} provider={provider} size="sm" className="size-3.5" />
          ))}
          {uniqueProviders.length > 3 && <span className="text-xs text-subtle-foreground tabular-nums">+{uniqueProviders.length - 3}</span>}
        </span>
        {recurring && (
          <>
            <RepeatIcon className="shrink-0 text-primary" />
            <span className="sr-only">{t('calendar.recurring')}</span>
          </>
        )}
        <span className="min-w-0 flex-1 truncate text-right text-subtle-foreground">{statuses}</span>
      </span>
      <span className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">{text}</span>
      <span className="mt-0.5 block truncate text-subtle-foreground">{channels}</span>
      {labels && labels.length > 0 && group.post.labelIds.length > 0 && <CalendarLabelPills labelIds={group.post.labelIds} labels={labels} max={2} />}
      <span className="block">
        <UnansweredComments postId={group.post.id} />
      </span>
      {picked !== null && hasPublished && (
        <span className="mt-0.5 block">
          <SocialPostPerformancePreview post={group.post} slug={slug} names={names} mode={perfMode} interactive={false} />
        </span>
      )}
    </>
  ) : (
    <>
      <span className="block truncate">
        <span className="font-mono tabular-nums">{time}</span>{' '}
        {recurring && (
          <>
            <RepeatIcon className="text-primary" />
            <span className="sr-only">{t('calendar.recurring')}</span>{' '}
          </>
        )}
        {text}
      </span>
      <span className="block truncate text-subtle-foreground">
        {channels} · {statuses}
      </span>
      {labels && labels.length > 0 && group.post.labelIds.length > 0 && <CalendarLabelPills labelIds={group.post.labelIds} labels={labels} max={2} />}
      <span className="block">
        <UnansweredComments postId={group.post.id} />
      </span>
      {picked !== null && hasPublished && (
        <span className="mt-0.5 block">
          <SocialPostPerformancePreview post={group.post} slug={slug} names={names} mode={perfMode} interactive={false} />
        </span>
      )}
    </>
  );
  const content =
    activeDensity === 'wide' && leadMedia ? (
      <>
        <CalendarThumb key={leadMedia.lead.fileId} media={leadMedia.lead} count={leadMedia.count} density="wide" fallbackAlt={text} />
        {textBody}
      </>
    ) : activeDensity === 'compact' && leadMedia ? (
      <span className="flex items-start gap-2">
        <CalendarThumb key={leadMedia.lead.fileId} media={leadMedia.lead} count={leadMedia.count} density="compact" fallbackAlt={text} />
        <span className="min-w-0 flex-1">{textBody}</span>
      </span>
    ) : (
      textBody
    );
  if (picked !== null) {
    return (
      <>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-pressed={picked}
                aria-describedby={descId}
                onClick={onToggle}
                data-testid="calendar-chip"
                className={cn(look, 'w-full text-left focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', picked && 'border-primary ring-2 ring-primary/60')}
              />
            }
          >
            {content}
          </TooltipTrigger>
          <TooltipContent>{detailText}</TooltipContent>
        </Tooltip>
        <span id={descId} className="sr-only">
          {detailText}
        </span>
      </>
    );
  }
  const link = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/$slug/social/$id"
            params={{ slug, id: group.post.id }}
            draggable={draggable}
            onDragStart={draggable ? start : undefined}
            onDragEnd={draggable ? onDragEnd : undefined}
            aria-describedby={descId}
            data-testid="calendar-chip"
            data-channels={group.items.length}
            className={cn(look, 'focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', onPlan && 'min-w-0 flex-1', draggable && 'cursor-grab active:cursor-grabbing')}
          />
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipContent>{detailText}</TooltipContent>
    </Tooltip>
  );
  const performancePreview = hasPublished ? (
    <SocialPostPerformancePreview post={group.post} slug={slug} names={names} mode={perfMode} className="w-fit max-w-full" />
  ) : null;
  if (!onPlan && !performancePreview) {
    return (
      <>
        {link}
        <span id={descId} className="sr-only">
          {detailText}
        </span>
      </>
    );
  }
  if (!onPlan) {
    return (
      <div className="group/chip space-y-0.5">
        {link}
        <span id={descId} className="sr-only">
          {detailText}
        </span>
        {performancePreview}
      </div>
    );
  }
  return (
    <div className="group/chip space-y-0.5">
      <div className={cn('flex gap-0.5', activeDensity === 'wide' ? 'items-start' : 'items-center')}>
        {link}
        <span id={descId} className="sr-only">
          {detailText}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={onPlan}
                aria-label={t(`calendar.${menu}Of`, { text })}
                className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded px-1 text-xs text-subtle-foreground opacity-0 group-hover/chip:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:opacity-100 max-md:min-h-11 max-md:min-w-11"
              />
            }
          >
            <MoreHorizontalIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>{t(`calendar.${menu}`)}</TooltipContent>
        </Tooltip>
      </div>
      {performancePreview}
    </div>
  );
}

// An occasion on its day: a click starts a post for it, planned a few days before (none once its day is over).
function OccasionChip({ occasion, onStart }: { occasion: Occasion; onStart: (o: Occasion) => void }) {
  const t = useTranslations('social.occasions');
  const open = occasionStart(occasion.date) !== null;
  const name = t(`names.${occasion.id as 'tet'}`);
  const tooltipText = open ? t('draftFor', { name }) : name;
  const labelNode = <span className="truncate">{name}</span>;
  const buttonProps = {
    type: 'button' as const,
    disabled: !open,
    onClick: () => onStart(occasion),
    'data-testid': 'occasion-chip',
    'aria-label': open ? tooltipText : undefined,
    className: cn(
      'flex w-full items-center rounded-md px-1.5 py-0.5 text-left text-xs font-medium pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
      occasion.kind === 'shopping' ? 'bg-warning/15 text-foreground' : 'bg-primary/10 text-foreground',
      open ? 'hover:ring-1 hover:ring-ring/60' : 'cursor-default opacity-70',
    ),
  };
  return (
    <Tooltip>
      {open ? (
        <TooltipTrigger render={<button {...buttonProps} />}>{labelNode}</TooltipTrigger>
      ) : (
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="block w-full rounded-md focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            />
          }
        >
          <button {...buttonProps}>{labelNode}</button>
        </TooltipTrigger>
      )}
      <TooltipContent>{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

// An open slot of the filtered channel's queue (#1158): a drop target for those who may plan or schedule, greyed while
// the queue is paused (a post put there waits until it runs again).
function SlotChip({ slot, paused, over, onDragOver, onDragLeave, onDrop }: { slot: OpenSlot; paused: boolean; over: boolean; onDragOver: ((e: DragEvent) => void) | undefined; onDragLeave: () => void; onDrop: ((e: DragEvent) => void) | undefined }) {
  const t = useTranslations('social.calendar');
  const f = useFormat();
  const detailText = [`${f.time(slot.at)} · ${t('slotOpen')}`, slot.label ? t('slotKept', { label: slot.label }) : null, paused ? t('slotPaused') : null].filter(Boolean).join(' · ');
  return (
    <Tooltip>
      <TooltipTrigger
        data-slot={slot.at}
        render={
          <div
            data-testid="open-slot"
            data-slot={slot.at}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            className={cn(
              'block truncate rounded-md border border-dashed bg-muted/40 px-1.5 py-0.5 text-xs text-subtle-foreground',
              paused && 'opacity-50',
              over && 'border-primary bg-primary/10 text-foreground',
            )}
          />
        }
      >
        <span className="font-mono tabular-nums">{f.time(slot.at)}</span> {t('slotOpen')}
        {slot.label && <span> · {slot.label}</span>}
        {paused && <span className="sr-only"> · {t('slotPaused')}</span>}
      </TooltipTrigger>
      <TooltipContent>{detailText}</TooltipContent>
    </Tooltip>
  );
}

// A best posting time of the filtered channel in the week view (#2221), as Hootsuite's "Recommended time": a click
// starts a post for that channel planned then. Worked out in the browser from the channel's own published numbers.
function BestSlotChip({ slot, onStart }: { slot: BestTimeSuggestion; onStart: (slot: BestTimeSuggestion) => void }) {
  const t = useTranslations('social.calendar');
  const f = useFormat();
  const hintId = useId();
  const iso = new Date(slot.at).toISOString();
  const hint = t('bestSlotHint', { engagement: f.number(Math.round(slot.engagement)), posts: String(slot.posts) });
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          data-slot={iso}
          render={
            <button
              type="button"
              data-testid="best-slot"
              data-slot={iso}
              aria-describedby={hintId}
              aria-label={t('bestSlotStart', { time: f.time(iso) })}
              onClick={() => onStart(slot)}
              className="flex w-full items-center rounded-md border border-dashed border-primary/50 bg-primary/5 px-1.5 py-0.5 text-left text-xs text-primary hover:bg-primary/10 pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            />
          }
        >
          <span className="truncate">
            <span className="font-mono tabular-nums">{f.time(iso)}</span> {t('bestSlot')}
          </span>
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
      <span id={hintId} className="sr-only">
        {hint}
      </span>
    </>
  );
}

// The drafts with no time yet (#1145): dragged onto a day on wide screens, or given a date with "Đặt ngày" (the way by
// keyboard, and the only one at phone width, where the list is a plain list).
function UndatedList({
  posts,
  slug,
  capped,
  onDragStart,
  onDragEnd,
  onPlan,
}: {
  posts: readonly Post[];
  slug: string;
  capped: boolean;
  onDragStart: (postId: string) => void;
  onDragEnd: () => void;
  onPlan: (post: Post, text: string) => void;
}) {
  const t = useTranslations('social');
  return (
    <section aria-labelledby="calendar-undated" className="space-y-2 rounded-xl border p-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 id="calendar-undated" className="text-sm font-medium text-foreground">
          {t('calendar.undated')} <span className="text-subtle-foreground tabular-nums">({posts.length})</span>
        </h4>
        <p className="text-xs text-subtle-foreground">{t('calendar.undatedHint')}</p>
      </div>
      <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-1">
        {posts.map((p) => {
          const text = excerpt(p.title ?? '') || excerpt(p.body) || t('emptyText');
          const channels = [...new Set(p.variants.filter((v) => v.status !== 'cancelled').map((v) => providerName(v.provider)))].join(', ');
          return (
            <li
              key={p.id}
              data-testid="undated-draft"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', `post:${p.id}`);
                e.dataTransfer.effectAllowed = 'move';
                onDragStart(p.id);
              }}
              onDragEnd={onDragEnd}
              className="flex min-w-0 items-center gap-2 rounded-lg border border-dashed bg-background px-2 py-1.5 text-sm sm:cursor-grab sm:active:cursor-grabbing"
            >
              {/* The link stays draggable: a drag that starts on it is the item's (its dragstart bubbles up here). */}
              <span className="min-w-0 flex-1">
                <Link to="/$slug/social/$id" params={{ slug, id: p.id }} className="block truncate text-foreground hover:underline">
                  {text}
                </Link>
                {channels && <span className="block truncate text-xs text-subtle-foreground">{channels}</span>}
              </span>
              <Button size="sm" variant="outline" className="max-md:min-h-11" aria-label={t('calendar.setDateOf', { text })} onClick={() => onPlan(p, text)}>
                {t('calendar.setDate')}
              </Button>
            </li>
          );
        })}
      </ul>
      {capped && <p className="text-xs text-subtle-foreground">{t('calendar.undatedCapped', { count: UNDATED_LIMIT })}</p>}
    </section>
  );
}

// A date and time for a draft, without dragging (#1145): its planned time to start with, or the first free 09:00 (the
// next full hour today) for an undated one. Under a channel filter, the open slots of its queue too (#1158): picking one
// does what a drop on it does (schedules: an owner or admin puts the channel in it; else the draft is planned then).
// draft: the date and time typed before the editor moved into the day's dialog or out of it (#1350), which remounts it.
function PlanEditor({
  target,
  busy,
  slots,
  schedules,
  draft,
  onDraft,
  onSave,
  onSlot,
  onClose,
}: {
  target: Planning;
  busy: boolean;
  slots: readonly OpenSlot[];
  schedules: boolean;
  draft: PlanDraft | null;
  onDraft: (draft: PlanDraft) => void;
  onSave: (request: PlanRequest) => void;
  onSlot: (slot: OpenSlot) => void;
  onClose: () => void;
}) {
  const t = useTranslations('social.calendar');
  const f = useFormat();
  const [picked, setSlotAt] = useState(slots[0]?.at ?? '');
  // The slots may load or change after the editor opens: the first one until another is picked.
  const slotAt = slots.some((s) => s.at === picked) ? picked : (slots[0]?.at ?? '');
  const [initial] = useState(() => {
    const now = new Date();
    return target.at ?? plannedAt(now, now) ?? plannedAt(addDays(startOfDay(now), 1), now) ?? now;
  });
  const [date, setDateOnly] = useState(draft?.date ?? dayId(initial));
  const [time, setTimeOnly] = useState(draft?.time ?? `${String(initial.getHours()).padStart(2, '0')}:${String(initial.getMinutes()).padStart(2, '0')}`);
  const setDate = (next: string) => {
    setDateOnly(next);
    onDraft({ date: next, time });
  };
  const setTime = (next: string) => {
    setTimeOnly(next);
    onDraft({ date, time: next });
  };
  const [past, setPast] = useState(false);
  return (
    <Card className="block space-y-3 p-4">
      <div>
        <h3 className="text-sm font-medium text-foreground">{t(target.dates ? 'planTitle' : 'slotTitle')}</h3>
        <p className="truncate text-xs text-subtle-foreground">{target.text}</p>
      </div>
      {slots.length > 0 && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const slot = slots.find((s) => s.at === slotAt);
            if (slot && !busy) onSlot(slot);
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="plan-slot" className="text-xs">
              {t('slotPick')}
            </Label>
            <NativeSelect id="plan-slot" autoFocus={!target.dates} value={slotAt} onChange={(e) => setSlotAt(e.target.value)} className="w-64">
              {slots.map((s) => (
                <NativeSelectOption key={s.at} value={s.at}>
                  {f.dateTime(s.at)}
                  {s.label ? ` · ${s.label}` : ''}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" className="max-md:min-h-11" disabled={busy}>
              {t(schedules ? 'slotSchedule' : 'slotPlan')}
            </Button>
            {!target.dates && (
              <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={onClose}>
                {t('planCancel')}
              </Button>
            )}
          </div>
        </form>
      )}
      {!target.dates && slots.length === 0 && <p className="text-xs text-subtle-foreground">{t('slotNone')}</p>}
      {target.dates && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const at = localMoment(date, time);
            if (!at || at.getTime() <= Date.now()) {
              setPast(true);
              return;
            }
            setPast(false);
            if (target.at && at.getTime() === target.at.getTime()) {
              onClose();
              return;
            }
            if (!busy) onSave({ postId: target.post.id, revision: target.post.revision, scheduledAt: at.toISOString() });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="plan-date" className="text-xs">
              {t('planDate')}
            </Label>
            <DateInput id="plan-date" autoFocus required value={date} min={dayId(new Date())} onChange={setDate} className="w-40" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="plan-time" className="text-xs">
              {t('planTime')}
            </Label>
            <TimeInput id="plan-time" required value={time} onChange={setTime} className="w-28" />
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" className="max-md:min-h-11" disabled={busy}>
              {t('setDate')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={onClose}>
              {t('planCancel')}
            </Button>
          </div>
        </form>
      )}
      {past && <ErrorText>{t('planPast')}</ErrorText>}
    </Card>
  );
}

// What a chip's drag did (#1220): how many channels moved and to when, each channel that stayed and why, and each
// refusal with the server's message (STALE_REVISION when a channel's time changed meanwhile, #956).
function MoveResult({ result, names }: { result: GroupMoveResult; names: Map<string, string> }) {
  const t = useTranslations('social.calendar');
  const f = useFormat();
  return (
    <div className="space-y-0.5">
      <p>{t('groupDone', { count: result.moved.length, when: f.dateTime(result.at.toISOString()) })}</p>
      {result.alongside.length > 0 && <p>{t('groupAlongside', { channels: result.alongside.map((i) => channelLabel(i, names)).join(', ') })}</p>}
      {result.stayed.map((s) => (
        <p key={s.item.v.id}>{t('groupStayed', { channel: channelLabel(s.item, names), reason: t(`stay.${s.reason}`) })}</p>
      ))}
      {result.refused.map((x) => (
        <p key={x.item.v.id}>
          {t('groupRefused', { channel: channelLabel(x.item, names) })} <span className="text-warning">{errorMessage(x.error)}</span>
        </p>
      ))}
    </div>
  );
}

// Every post and channel of a day (#1220), opened by its "+N": a modal dialog, as the command palette is, so focus stays
// in it, Esc closes it, and the focus goes back to the button that opened it (DESIGN 4.5). It starts on the heading, so
// a long day is read from the top. Each row links to its post and carries what the chip's menu and picking offer
// (actions). children: the date editor and the notices, shown here while the dialog is open. returnTo (#1233): where
// the focus goes on close, asked then, since the "+N" may be gone by then (the day now shows every chip) and Safari on
// macOS does not focus a button on click; without it, the element that had the focus when the dialog opened.
export function DayDialog({
  title,
  groups,
  slug,
  names,
  labels,
  canWrite = false,
  editing,
  actions,
  onClose,
  returnTo,
  ads,
  children,
}: {
  title: string;
  groups: readonly CalendarGroup[];
  slug: string;
  names: Map<string, string>;
  labels?: readonly SocialLabel[];
  canWrite?: boolean;
  editing: boolean;
  actions: (group: CalendarGroup, text: string) => ReactNode;
  onClose: () => void;
  returnTo?: () => HTMLElement | null;
  // The ads of the day (flights, W5 slice 2, #6575), after the posts; left out where Ads is not installed.
  ads?: ReactNode;
  children: ReactNode;
}) {
  const back = useRef(returnTo);
  useEffect(() => {
    back.current = returnTo;
  });
  const t = useTranslations('social');
  const f = useFormat();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    heading.current?.focus();
    return () => {
      const to = back.current ? back.current() : trigger;
      if (to?.isConnected) to.focus();
    };
  }, []);
  // The editor closed (saved or cancelled): the focus, left on a button now gone, goes back to the top.
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing) heading.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={heading}
        className="w-[min(40rem,calc(100vw-2rem))] max-w-none gap-0 p-0 sm:max-w-[40rem]"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-popover px-4 py-3">
          <DialogTitle ref={heading} tabIndex={-1} className="text-sm font-medium text-foreground outline-none first-letter:uppercase">
            {title}
          </DialogTitle>
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onClose}>
            {t('calendar.dayClose')}
          </Button>
        </div>
        <div className="space-y-3 p-4">
          {children}
          {groups.length === 0 ? (
            <p className="text-sm text-subtle-foreground">{t('calendar.dayEmpty')}</p>
          ) : (
            <ul className="space-y-2">
              {groups.map((g) => {
                const text = groupText(g, t('emptyText'));
                return (
                  <li key={g.key} data-testid="day-post" className="space-y-2 rounded-lg border p-2.5">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{f.time(g.at.toISOString())}</span>
                      <Link to="/$slug/social/$id" params={{ slug, id: g.post.id }} className="min-w-0 flex-1 truncate text-sm text-foreground hover:underline">
                        {text}
                      </Link>
                      {g.planned && <span className="shrink-0 text-xs text-subtle-foreground">{t('calendar.plannedTime')}</span>}
                    </div>
                    <ul className="flex flex-wrap gap-1" aria-label={t('calendar.dayChannels')}>
                      {g.items.map((i) => (
                        <li key={i.v.id}>
                          <Badge variant={variantTone(i.v)}>
                            {channelLabel(i, names)} · {t(`status.${variantStatusKey(i.v)}`)}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                    {labels && labels.length > 0 && g.post.labelIds.length > 0 && <CalendarLabelPills labelIds={g.post.labelIds} labels={labels} max={4} />}
                    {g.items.some((i) => i.v.status === 'published') && <SocialPostPerformancePreview post={g.post} slug={slug} names={names} mode="default" />}
                    <div className="flex flex-wrap items-center gap-2">
                      {actions(g, text)}
                      {canWrite && <QuickTagPopover postId={g.post.id} postLabel={text} labelIds={g.post.labelIds} labels={labels ?? []} canWrite={canWrite} />}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {ads}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// filters: the Social home's post filters (label #639, channel, text, mine #640), the same as the lists and the board
// (#1022). canWrite: may add and change notes on dates (#794) and plan drafts (#1145).
export type CalendarFilters = { connectionId?: string; labelId?: string; labelIds?: string[]; search?: string; assignee?: string; author?: string };
// The month or week shown and its day (YYYY-MM-DD), kept in the address by the Social home (#1300); date undefined is
// today.
export interface CalendarPeriod {
  view?: View | undefined;
  date?: string | undefined;
}
// bulk: the bulk bar for the posts picked in the month or week shown, with a way to clear them; without it, no picking.
// period and onPeriod: the period shown, held by the caller; without them the calendar holds it itself.
export function SocialCalendar({
  slug,
  names,
  canDecide,
  canWrite,
  filters = {},
  bulk,
  period,
  onPeriod,
}: {
  slug: string;
  names: Map<string, string>;
  canDecide: boolean;
  canWrite: boolean;
  filters?: CalendarFilters;
  bulk?: ((posts: Post[], clear: () => void) => ReactNode) | undefined;
  period?: CalendarPeriod;
  onPeriod?: (next: CalendarPeriod) => void;
}) {
  const t = useTranslations('social');
  const f = useFormat();
  const navigate = useNavigate();
  const [ownPeriod, setOwnPeriod] = useState<CalendarPeriod>({});
  const shownPeriod = onPeriod ? (period ?? {}) : ownPeriod;
  const view: View = shownPeriod.view ?? 'month';
  const isWeek = isWeekView(view);
  const isCondensed = view === 'week-condensed';
  const anchorDay = shownPeriod.date;
  const anchor = useMemo(() => {
    const m = anchorDay ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchorDay) : null;
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : startOfDay(new Date());
  }, [anchorDay]);
  const tzBadge = useMemo(() => viewerTimezoneBadge(anchor), [anchor]);
  const setPeriod = (next: CalendarPeriod) => (onPeriod ? onPeriod(next) : setOwnPeriod(next));
  // Today is no date in the address, so a link without one always opens on the day it is opened.
  const setView = (next: View) => setPeriod({ view: next === 'month' ? undefined : next, date: anchorDay });
  const setAnchor = (day: Date) => setPeriod({ view: shownPeriod.view, date: dayId(day) === dayId(new Date()) ? undefined : dayId(day) });
  const days = useMemo(() => viewDays(view, anchor), [view, anchor]);
  const range = useMemo(() => ({ from: (days[0] as Date).toISOString(), to: addDays(days.at(-1) as Date, 1).toISOString() }), [days]);
  const postsQueryOpts = orpc.social.posts.list.queryOptions({ input: { ...range, ...filters, limit: 200 } });
  const posts = useQuery(postsQueryOpts);
  const calendarKey = postsQueryOpts.queryKey;
  const connectionId = filters.connectionId;
  // Under a channel filter, only that channel's chips (#1044); a post's channels at one time are one chip (#1220).
  const groups = useMemo(() => calendarGroups(calendarItems(posts.data ?? [], connectionId)), [posts.data, connectionId]);
  // And the open slots of its queue that the view shows from now on (#1158); the range is read once per view, so the
  // query keeps its key while the view stays.
  const slotWindow = useMemo(() => (connectionId ? slotRange(view, days, anchor, new Date()) : null), [connectionId, view, days, anchor]);
  const slots = useQuery({
    ...orpc.social.queues.openSlots.queryOptions({ input: { connectionId: connectionId ?? '', from: slotWindow?.from ?? '', to: slotWindow?.to ?? '' } }),
    enabled: connectionId !== undefined && slotWindow !== null,
  });
  const openSlots = useMemo(() => (connectionId && slotWindow ? (slots.data?.slots ?? []) : []), [connectionId, slotWindow, slots.data]);
  const slotsOn = useMemo(() => slotsByDay(openSlots), [openSlots]);
  const queuePaused = slots.data?.paused ?? false;
  // Under a channel filter in the week views, the channel's best posting times of the days shown (#2221, #9891): the
  // channel's published numbers of the last 90 days, the same ranking as the "Giờ đẹp" button (#980) and with its
  // 5-post rule, so a channel with too little history shows none. Those who may write only: a click starts a post.
  const bestWanted = canWrite && isWeek && connectionId !== undefined;
  const history = useQuery({ ...orpc.social.metrics.summary.queryOptions({ input: { days: BEST_TIME_DAYS } }), staleTime: 10 * 60_000, enabled: bestWanted });
  const bestOn = useMemo(() => {
    const byDay = new Map<string, BestTimeSuggestion[]>();
    if (!bestWanted || !connectionId || !history.data) return byDay;
    const zone = knownZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const ranked = channelBestTimes(history.data, connectionId, zone);
    if (ranked.state !== 'ready') return byDay;
    const taken = takenTimes(listedPosts([posts.data]), connectionId);
    for (const s of weekBestSlots(ranked.slots, days, { timeZone: zone, nowMs: Date.now(), taken })) {
      const id = dayId(new Date(s.at));
      byDay.set(id, [...(byDay.get(id) ?? []), s]);
    }
    return byDay;
  }, [bestWanted, connectionId, history.data, days, posts.data]);
  // The drafts with no time yet, under the same filters (#1145), for those who may plan them.
  const undated = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { undated: true, ...filters, limit: UNDATED_LIMIT } }), enabled: canWrite });
  const notes = useQuery(orpc.social.calendarNotes.list.queryOptions({ input: { from: dayId(days[0] as Date), to: dayId(days.at(-1) as Date) } }));
  const notesOn = useMemo(() => notesByDay(notes.data ?? [], days), [notes.data, days]);
  // The ad flights (ads W5, #6491) beside the notes: read only, for members and above, and only where Ads and Social are both installed; a failed read leaves the calendar as it was.
  useModulesVersion();
  const flightRange = useMemo(() => flightsRange(days), [days]);
  const flights = useQuery({
    ...orpc.ads.flights.queryOptions({ input: flightRange ?? { from: '2000-01-01', to: '2000-01-01' } }),
    enabled: flightRange !== null && flightsWanted(installedModules(), canWrite, view),
    retry: false,
  });
  const flightsOn = useMemo(() => flightsByDay(flights.data ?? [], days), [flights.data, days]);
  // The ads part of a day's dialog (W5 slice 2, #6575) is offered only once the read has answered: a failed read must not say "no ads that day".
  const adsDay = flights.isSuccess && flightsWanted(installedModules(), canWrite, view);
  const aiOn = getConfig().aiEnabled === true;
  // Under a campaign label's filter (#1169, #10271), the days outside its dates are shaded.
  const labelList = useLabels();
  const activeFilterIds = [...(filters.labelId ? [filters.labelId] : []), ...(filters.labelIds ?? [])];
  const campaign = activeFilterIds.map((id) => (labelList.data ?? []).find((l) => l.id === id)).find((l): l is SocialLabel => Boolean(l && isCampaign(l)));
  const offCampaign = useMemo(() => daysOutsideCampaign(campaign, days), [campaign, days]);
  const [noteDraft, setNoteDraft] = useState<NoteDraft | null>(null);
  // The content plan export (#978), for members and above.
  const [exporting, setExporting] = useState(false);
  const exportButton = useRef<HTMLButtonElement>(null);
  const byDay = useMemo(() => groupsByDay(groups), [groups]);
  // The day whose full list is open (#1220).
  const [dayOpen, setDayOpen] = useState<string | null>(null);
  // Where the focus goes back when the day's list closes (#1233): its "+N", or the day itself once the "+N" is gone.
  const moreButtons = useRef(new Map<string, HTMLButtonElement>());
  const dayCells = useRef(new Map<string, HTMLDivElement>());
  // A phone's dots button of a month day (#3655), where the focus goes back when the "+N" is hidden.
  const dotButtons = useRef(new Map<string, HTMLButtonElement>());
  // The day's ads button (#6575): where the focus goes back when the dialog was opened from it.
  const adsButtons = useRef(new Map<string, HTMLButtonElement>());
  // The day whose dialog the ads button opened last, so the focus goes back to that button and not to a "+N" of the same day.
  const adsOpener = useRef<string | null>(null);
  const keep = <E extends HTMLElement>(map: Map<string, E>, id: string) => (el: E | null) => void (el ? map.set(id, el) : map.delete(id));
  const focusBackTo = (id: string) => () => {
    // A hidden button (the "+N" on a phone, the dots from sm up) cannot take the focus: the visible one does.
    const shownButton = (el: HTMLButtonElement | undefined) => (el?.isConnected && el.offsetParent !== null ? el : null);
    const fromAds = adsOpener.current === id;
    adsOpener.current = null;
    return shownButton(fromAds ? adsButtons.current.get(id) : undefined) ?? shownButton(moreButtons.current.get(id)) ?? shownButton(dotButtons.current.get(id)) ?? shownButton(adsButtons.current.get(id)) ?? dayCells.current.get(id) ?? null;
  };
  const [over, setOver] = useState<string | null>(null);
  const [dragged, setDragged] = useState<Dragged | null>(null);
  // Set after the drag has started: changing the page in dragstart itself ends some browsers' drag at once.
  const beginDrag = (what: Dragged) => void setTimeout(() => setDragged(what), 0);
  const [refusal, setRefusal] = useState<'dropPast' | 'planPast' | 'slotLabel' | null>(null);
  const [planning, setPlanning] = useState<Planning | null>(null);
  // What the open date editor holds (#1350), by its target's key: it survives "+N" opening or closing the day's dialog.
  const [planDraft, setPlanDraft] = useState<(PlanDraft & { key: string }) | null>(null);
  useEffect(() => {
    if (!planning) setPlanDraft(null);
  }, [planning]);
  const [done, setDone] = useState<string | null>(null);
  const [moved, setMoved] = useState<GroupMoveResult | null>(null);
  // A drop while a move is still running, said rather than dropped silently (#1044).
  const [blocked, setBlocked] = useState(false);
  const pendingPostsRef = useRef<Set<string>>(new Set());
  const [pendingPosts, setPendingPosts] = useState<ReadonlySet<string>>(() => new Set());
  const activeSessionRef = useRef({ slug, mounted: true });
  activeSessionRef.current.slug = slug;
  useEffect(() => {
    activeSessionRef.current.mounted = true;
    return () => {
      activeSessionRef.current.mounted = false;
    };
  }, []);
  const markPending = (postId: string, active: boolean) => {
    if (active) pendingPostsRef.current.add(postId);
    else pendingPostsRef.current.delete(postId);
    if (activeSessionRef.current.mounted) setPendingPosts(new Set(pendingPostsRef.current));
  };
  // Picking posts for the bulk bar (#1057): a post leaves the selection when it leaves the month or week shown.
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const selected = (posts.data ?? []).filter((p) => picked.has(p.id));
  const togglePick = (postId: string) =>
    setPicked((now) => {
      const next = new Set(now);
      if (next.has(postId)) next.delete(postId);
      else next.add(postId);
      return next;
    });
  // A chip's channels moved by a drag (#1220): optimistic reschedule/plan across cache queries, rolling back only failed items.
  const move = useMutation({
    mutationFn: async (m: GroupMove) => {
      let planRevision: number | undefined;
      const result = await runGroupMove(m, {
        reschedule: (request) => client.social.variants.reschedule(request),
        plan: async (request) => {
          const res = await client.social.posts.update(request);
          planRevision = res.revision;
          return res;
        },
      });
      return { result, planRevision };
    },
    onMutate: async (m) => {
      const sessionSlug = activeSessionRef.current.slug;
      const postId = m.plan?.request.postId ?? m.reschedules[0]?.item.post.id ?? '';
      if (postId) markPending(postId, true);
      await queryClient.cancelQueries({ queryKey: orpc.social.posts.key() });
      const { snapshots } = postId ? capturePostSnapshots(postId) : { snapshots: [] };
      const resMap = new Map(m.reschedules.map((r) => [r.request.variantId, r.request.at]));
      const plannedIds = m.plan ? new Set([...m.plan.items, ...m.plan.outside].map((i) => i.v.id)) : undefined;
      if (postId) {
        applyCalendarOptimisticPost(
          snapshots,
          calendarKey,
          postId,
          (post) => {
            const base = m.plan ? applyPostPlan(post, m.plan.request.scheduledAt, plannedIds) : post;
            if (resMap.size === 0) return base;
            return {
              ...base,
              variants: base.variants.map((v) => {
                const nextAt = resMap.get(v.id);
                return nextAt ? { ...v, effectiveAt: nextAt } : v;
              }),
            };
          },
          false,
          undefined,
        );
      }
      return { sessionSlug, postId, snapshots, resMap, plannedIds };
    },
    onSuccess: ({ result, planRevision }, m, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      if (ctx?.postId && (result.refused.length > 0 || planRevision !== undefined)) {
        if (result.refused.length > 0) rollbackPostSnapshots(ctx.snapshots, ctx.postId);
        const movedIds = new Set(result.moved.map((item) => item.v.id));
        const movedPlan = Boolean(m.plan && !result.refused.some((r) => m.plan?.items.some((i) => i.v.id === r.item.v.id)));
        if (result.refused.length > 0 && (movedIds.size > 0 || movedPlan)) {
          applyCalendarOptimisticPost(
            ctx.snapshots,
            calendarKey,
            ctx.postId,
            (post) => {
              const base = movedPlan && m.plan ? applyPostPlan(post, m.plan.request.scheduledAt, ctx.plannedIds) : post;
              const nextRev = planRevision ?? base.revision;
              return {
                ...base,
                revision: nextRev,
                variants: base.variants.map((v) => {
                  const nextAt = movedIds.has(v.id) ? ctx.resMap.get(v.id) : undefined;
                  return nextAt ? { ...v, effectiveAt: nextAt } : v;
                }),
              };
            },
            false,
            undefined,
          );
        } else if (planRevision !== undefined) {
          for (const snap of ctx.snapshots) {
            queryClient.setQueryData(snap.key, (current: unknown) =>
              mapPostListData(current, (p) => (p.id === ctx.postId ? { ...p, revision: planRevision } : p)),
            );
          }
        }
      }
      if (activeSessionRef.current.mounted && activeSessionRef.current.slug === ctx?.sessionSlug) {
        setMoved(result);
      }
    },
    onError: (_error, _m, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      if (ctx?.postId) rollbackPostSnapshots(ctx.snapshots, ctx.postId);
    },
    onSettled: (_data, _err, _m, ctx) => {
      if (ctx?.postId) markPending(ctx.postId, false);
      if (activeSessionRef.current.mounted) setBlocked(false);
      if (
        isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug) &&
        pendingPostsRef.current.size === 0
      ) {
        void queryClient.invalidateQueries({ queryKey: orpc.social.posts.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.social.queues.openSlots.key() });
      }
    },
  });
  // A draft's planned time (#1145): optimistically moves/promotes into the calendar and rolls back on error or stale revision.
  const plan = useMutation({
    mutationFn: (request: PlanRequest) => client.social.posts.update(request),
    onMutate: async (request) => {
      const sessionSlug = activeSessionRef.current.slug;
      markPending(request.postId, true);
      await queryClient.cancelQueries({ queryKey: orpc.social.posts.key() });
      const { snapshots, foundPost } = capturePostSnapshots(request.postId);
      const fromUndated = snapshots.some((s) => s.undated && s.post !== undefined);
      applyCalendarOptimisticPost(
        snapshots,
        calendarKey,
        request.postId,
        (post) => applyPostPlan(post, request.scheduledAt),
        fromUndated,
        foundPost,
      );
      return { sessionSlug, snapshots };
    },
    onSuccess: (res, request, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      if (res && typeof res.revision === 'number' && ctx?.snapshots) {
        for (const snap of ctx.snapshots) {
          queryClient.setQueryData(snap.key, (current: unknown) =>
            mapPostListData(current, (p) => (p.id === request.postId ? { ...p, revision: res.revision } : p)),
          );
        }
      }
      if (!activeSessionRef.current.mounted || activeSessionRef.current.slug !== ctx?.sessionSlug) return;
      // An editor opened meanwhile for another post stays open.
      setPlanning((open) => (open && open.post.id !== request.postId ? open : null));
      setDone(t('calendar.planDone', { when: f.dateTime(request.scheduledAt) }));
    },
    onError: (error, request, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      rollbackPostSnapshots(ctx?.snapshots, request.postId);
      if (
        activeSessionRef.current.mounted &&
        activeSessionRef.current.slug === ctx?.sessionSlug &&
        (error as { code?: unknown }).code === 'STALE_REVISION'
      ) {
        setPlanning(null);
      }
    },
    onSettled: (_data, _err, request, ctx) => {
      markPending(request.postId, false);
      if (activeSessionRef.current.mounted) setBlocked(false);
      if (
        isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug) &&
        pendingPostsRef.current.size === 0
      ) {
        void queryClient.invalidateQueries({ queryKey: orpc.social.posts.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.social.queues.openSlots.key() });
      }
    },
  });
  // A channel put in an open slot (#1158): optimistically updates variant & consumes slot, rolling back both on error.
  const slotting = useMutation({
    mutationFn: (r: Scheduling) => client.social.variants.schedule({ postId: r.postId, variantIds: [r.variantId], queue: true, slotAt: r.slotAt }),
    onMutate: async (r) => {
      const sessionSlug = activeSessionRef.current.slug;
      const targetConnectionId = connectionId ?? '';
      markPending(r.postId, true);
      await Promise.all([
        queryClient.cancelQueries({ queryKey: orpc.social.posts.key() }),
        queryClient.cancelQueries({ queryKey: orpc.social.queues.openSlots.key() }),
      ]);
      const { snapshots, foundPost } = capturePostSnapshots(r.postId);
      const fromUndated = snapshots.some((s) => s.undated && s.post !== undefined);
      applyCalendarOptimisticPost(
        snapshots,
        calendarKey,
        r.postId,
        (post) => applySlotToPost(post, r.variantId, r.slotAt),
        fromUndated,
        foundPost,
      );
      const removedByKey = new Map<QueryKey, OpenSlot>();
      if (targetConnectionId) {
        for (const [key, data] of queryClient.getQueriesData({ queryKey: orpc.social.queues.openSlots.key() })) {
          if (!keyHasConnectionId(key, targetConnectionId)) continue;
          if (!data || typeof data !== 'object' || !('slots' in data)) continue;
          const slotList = (data as { slots?: readonly OpenSlot[] }).slots;
          if (!Array.isArray(slotList)) continue;
          const hit = slotList.find((s) => s.at === r.slotAt);
          if (hit) {
            removedByKey.set(key, hit);
            queryClient.setQueryData(key, (current: unknown) => {
              if (!current || typeof current !== 'object' || !('slots' in current)) return current;
              const cur = current as { slots?: readonly OpenSlot[] };
              if (!Array.isArray(cur.slots)) return current;
              return { ...cur, slots: cur.slots.filter((s) => s.at !== r.slotAt) };
            });
          }
        }
      }
      return { sessionSlug, snapshots, removedByKey };
    },
    onSuccess: (_, r, ctx) => {
      if (!activeSessionRef.current.mounted || activeSessionRef.current.slug !== ctx?.sessionSlug) return;
      setPlanning((open) => (open && open.post.id !== r.postId ? open : null));
      setDone(t('calendar.slotDone', { when: f.dateTime(r.slotAt) }));
    },
    onError: (_error, r, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      rollbackPostSnapshots(ctx?.snapshots, r.postId);
      if (ctx?.removedByKey) {
        for (const [key, removedSlot] of ctx.removedByKey) {
          queryClient.setQueryData(key, (current: unknown) => {
            if (!current || typeof current !== 'object' || !('slots' in current)) return current;
            const cur = current as { slots?: readonly OpenSlot[] };
            if (!Array.isArray(cur.slots) || cur.slots.some((s) => s.at === removedSlot.at)) return current;
            return {
              ...cur,
              slots: [...cur.slots, removedSlot].sort((a, b) => a.at.localeCompare(b.at)),
            };
          });
        }
      }
    },
    onSettled: (_data, _err, r, ctx) => {
      markPending(r.postId, false);
      if (activeSessionRef.current.mounted) setBlocked(false);
      if (
        isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug) &&
        pendingPostsRef.current.size === 0
      ) {
        void queryClient.invalidateQueries({ queryKey: orpc.social.posts.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.social.queues.openSlots.key() });
      }
    },
  });
  const clearNotices = () => {
    move.reset();
    plan.reset();
    slotting.reset();
    setRefusal(null);
    setDone(null);
    setMoved(null);
    setBlocked(false);
  };
  const sendPlan = (request: PlanRequest | 'past' | null) => {
    if (request === null) return;
    if (request === 'past') {
      setRefusal('planPast');
      return;
    }
    if (pendingPostsRef.current.size > 0) {
      setBlocked(true);
      return;
    }
    plan.mutate(request);
  };
  const sendSlot = (request: SlotRequest | 'past' | 'label' | null) => {
    if (request === null) return;
    if (request === 'past' || request === 'label') {
      setRefusal(request === 'past' ? 'planPast' : 'slotLabel');
      return;
    }
    if (request.kind === 'plan') {
      sendPlan(request.request);
      return;
    }
    if (pendingPostsRef.current.size > 0) {
      setBlocked(true);
      return;
    }
    slotting.mutate(request);
  };
  // What a slot drop or pick acts on: an undated draft of the list, or a chip (under the channel filter, its channel).
  const slotTargetOf = (what: Dragged) => {
    if (what.kind === 'post') {
      const post = (undated.data ?? []).find((p) => p.id === what.id);
      return post ? { post, item: null } : null;
    }
    const group = groups.find((g) => g.key === what.key);
    const item = group ? (group.items.find((i) => i.v.connectionId === connectionId) ?? group.items[0]) : undefined;
    return group && item ? { post: group.post, item } : null;
  };
  const may = { canDecide, canWrite };
  const today = dayId(new Date());
  const shift = (n: number) => setAnchor(view === 'month' ? new Date(anchor.getFullYear(), anchor.getMonth() + n, 1) : addDays(anchor, 7 * n));
  const draggedOf = (e: DragEvent): Dragged | null => {
    const data = e.dataTransfer.getData('text/plain');
    return dragged ?? (data.startsWith('post:') ? { kind: 'post', id: data.slice(5) } : data.startsWith('group:') ? { kind: 'group', key: data.slice(6) } : null);
  };
  // A drop on an open slot of the filtered channel's queue (#1158).
  const dropOnSlot = (slot: OpenSlot) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    const what = draggedOf(e);
    setDragged(null);
    const target = what ? slotTargetOf(what) : null;
    if (!target || !connectionId) return;
    if (pendingPostsRef.current.size > 0) {
      setBlocked(true);
      return;
    }
    clearNotices();
    sendSlot(slotDrop(target, slot, connectionId, may, new Date()));
  };
  // A drop on a day, or on one of its hours in week view.
  const drop = (day: Date, hour?: number) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    const what = draggedOf(e);
    setDragged(null);
    if (!what) return;
    if (pendingPostsRef.current.size > 0) {
      setBlocked(true);
      return;
    }
    clearNotices();
    const now = new Date();
    if (what.kind === 'post') {
      const post = (undated.data ?? []).find((p) => p.id === what.id);
      if (post && canWrite) sendPlan(planDrop({ post, at: null }, day, now, hour));
      return;
    }
    const group = groups.find((g) => g.key === what.key);
    if (!group) return;
    const request = groupDrop(group, day, now, may, hour);
    // Today, at a time already gone: say so here rather than ask the server.
    if (request === 'past') setRefusal('dropPast');
    else if (request) move.mutate(request);
  };
  const openPlan = (target: Planning) => {
    clearNotices();
    setPlanDraft(null);
    setPlanning(target);
  };
  // What a chip's menu, and its row in the day's list, opens (#1145, #1158): the date editor for a draft at its post's
  // planned time, else the open slots for a channel an owner or admin may put in one; null when neither applies.
  const menuOf = (group: CalendarGroup): Planning | null => {
    const text = groupText(group, t('emptyText'));
    const plannable = canWrite ? group.items.find(followsPlan) : undefined;
    if (plannable) return { post: group.post, at: plannable.at, text, item: plannable, dates: true };
    const slottable =
      canDecide && connectionId !== undefined && openSlots.length > 0 ? group.items.find((i) => slotVariant({ post: group.post, item: i }, connectionId) !== null) : undefined;
    return slottable ? { post: group.post, at: slottable.at, text, item: slottable, dates: false } : null;
  };
  // A tick in the day's list starts picking, keeping what was picked.
  const pickFromDay = (postId: string) => {
    setPicking(true);
    togglePick(postId);
  };
  // A new post planned at 09:00 that day; today after 09:00, at the next full hour.
  const start = (day: Date) => {
    const at = plannedAt(day, new Date());
    if (at) void navigate({ to: '/$slug/social/new', params: { slug }, search: { at: at.toISOString() } });
  };
  // A best time clicked: a new post for the filtered channel, planned then.
  const startBest = (slot: BestTimeSuggestion) => {
    if (connectionId) void navigate({ to: '/$slug/social/new', params: { slug }, search: bestSlotSearch(slot, connectionId) });
  };
  const [showOccasions, setShowOccasions] = useState(() => occasionsShown(slug));
  const [showThumbnails, setShowThumbnails] = useState(() => calendarThumbnailsShown(slug));
  useEffect(() => {
    setShowThumbnails(calendarThumbnailsShown(slug));
  }, [slug]);
  const occasionOff = useQuery({ ...orpc.social.occasions.off.queryOptions({ input: {} }), enabled: showOccasions });
  const offOccasions = occasionOff.data?.off ?? NO_OFF_OCCASIONS;
  const occasions = useMemo(() => (showOccasions ? filterOffPackOccasions(occasionsBetween(dayId(days[0] as Date), dayId(days.at(-1) as Date)), offOccasions) : []), [days, showOccasions, offOccasions]);
  const occasionsByDay = useMemo(() => {
    const map = new Map<string, Occasion[]>();
    for (const o of occasions) map.set(o.date, [...(map.get(o.date) ?? []), o]);
    return map;
  }, [occasions]);
  const upcoming = useMemo(() => (showOccasions ? filterOffPackOccasions(occasionsBetween(dayId(new Date()), dayId(addDays(new Date(), 60))), offOccasions) : []), [showOccasions, offOccasions]);
  const startFor = (o: Occasion) => {
    const at = occasionStart(o.date);
    if (!at) return;
    void navigate({ to: '/$slug/social/new', params: { slug }, search: { at: at.toISOString(), occasion: o.id, on: o.date } });
  };
  // Calendar days go to f.date as local YYYY-MM-DD: it reads the date part as written.
  const title = view === 'month' ? f.monthYear(anchor.toISOString()) : `${f.date(dayId(days[0] as Date))} - ${f.date(dayId(days.at(-1) as Date))}`;
  const shown = view === 'month' ? 3 : 20;
  const undatedPosts = canWrite ? (undated.data ?? []) : [];
  // The date editor and the notices stand above the calendar, or in the day's list while it is open (the page behind a
  // modal dialog cannot be reached).
  const calendarHints =
    !picking && canWrite
      ? [
          t(canDecide ? 'calendar.dragHint' : 'calendar.dragHintMember'),
          ...(connectionId !== undefined ? [t('calendar.filteredDragHint')] : []),
          ...(openSlots.length > 0 ? [t(canDecide ? 'calendar.slotHint' : 'calendar.slotHintMember')] : []),
        ]
      : [];
  const editor = planning && (
    <PlanEditor
      key={planKey(planning)}
      target={planning}
      busy={pendingPosts.has(planning.post.id)}
      slots={openSlots}
      schedules={canDecide && connectionId !== undefined && slotVariant(planning, connectionId) !== null}
      draft={planDraft?.key === planKey(planning) ? planDraft : null}
      onDraft={(next) => setPlanDraft({ key: planKey(planning), ...next })}
      onSave={sendPlan}
      onSlot={(slot) => connectionId && sendSlot(slotDrop(planning, slot, connectionId, may, new Date()))}
      onClose={() => setPlanning(null)}
    />
  );
  const notices = (
    <>
      {notes.error && <ErrorText>{errorMessage(notes.error)}</ErrorText>}
      {move.error && <ErrorText>{errorMessage(move.error)}</ErrorText>}
      {plan.error && <ErrorText>{errorMessage(plan.error)}</ErrorText>}
      {slotting.error && <ErrorText>{errorMessage(slotting.error)}</ErrorText>}
      {slots.error && <ErrorText>{errorMessage(slots.error)}</ErrorText>}
      {refusal && <ErrorText>{t(`calendar.${refusal}`)}</ErrorText>}
      <div role="status" className={cn('text-xs text-muted-foreground', !blocked && !done && !moved && 'sr-only')}>
        {blocked ? <p>{t('calendar.busy')}</p> : done ? <p>{done}</p> : moved ? <MoveResult result={moved} names={names} /> : null}
      </div>
    </>
  );
  const openGroups = dayOpen ? (byDay.get(dayOpen) ?? []) : [];

  return (
    <UnansweredProvider posts={posts.data ?? NO_POSTS}>
    <PostPerformanceProvider slug={slug} posts={posts.data ?? NO_POSTS}>
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" className="max-md:min-h-11 max-md:min-w-11" onClick={() => shift(-1)} aria-label={t('calendar.previous')}>
          <NavIcon name="chevronRight" className="rotate-180" />
        </Button>
        <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={() => setAnchor(startOfDay(new Date()))}>
          {t('calendar.today')}
        </Button>
        <Button variant="outline" size="sm" className="max-md:min-h-11 max-md:min-w-11" onClick={() => shift(1)} aria-label={t('calendar.next')}>
          <NavIcon name="chevronRight" />
        </Button>
        <h3 className="text-sm font-medium text-foreground first-letter:uppercase">{title}</h3>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto max-md:min-h-11"
          aria-pressed={showOccasions}
          onClick={() => {
            setOccasionsShown(slug, !showOccasions);
            setShowOccasions(!showOccasions);
          }}
        >
          {t(showOccasions ? 'occasions.hide' : 'occasions.show')}
        </Button>
        {isWeek && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant={showThumbnails ? 'secondary' : 'ghost'}
                  size="sm"
                  data-testid="calendar-thumbnails-toggle"
                  className="pointer-coarse:min-h-11 max-md:min-h-11"
                  aria-pressed={showThumbnails}
                  aria-label={t(showThumbnails ? 'calendar.thumbnailsHide' : 'calendar.thumbnailsShow')}
                  onClick={() => {
                    const next = !showThumbnails;
                    setCalendarThumbnailsShown(slug, next);
                    setShowThumbnails(next);
                  }}
                />
              }
            >
              {t('calendar.thumbnails')}
            </TooltipTrigger>
            <TooltipContent>{t(showThumbnails ? 'calendar.thumbnailsHide' : 'calendar.thumbnailsShow')}</TooltipContent>
          </Tooltip>
        )}
        {canWrite && (
          <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setNoteDraft({ day: dayId(new Date()) })}>
            {t('calendarNotes.add')}
          </Button>
        )}
        {canWrite && (
          <Button ref={exportButton} variant="ghost" size="sm" className="max-md:min-h-11" aria-haspopup="dialog" onClick={() => setExporting(true)}>
            {t('planExport.open')}
          </Button>
        )}
        {bulk && (
          <Button
            variant={picking ? 'secondary' : 'ghost'}
            size="sm"
            className="max-md:min-h-11"
            aria-pressed={picking}
            onClick={() => {
              setPicking(!picking);
              setPicked(new Set());
            }}
          >
            {t('calendar.pick')}
          </Button>
        )}
        {calendarHints.length > 0 && (
          <InfoPopover label={t('hintTrigger')} title={t('calendar.view')} side="bottom" align="end">
            <div className="space-y-2 text-xs leading-relaxed">
              {calendarHints.map((hint) => (
                <p key={hint}>{hint}</p>
              ))}
            </div>
          </InfoPopover>
        )}
        <SegmentedControl value={view} onValueChange={(next) => setView(next as View)} size="sm" aria-label={t('calendar.view')}>
          {CALENDAR_VIEWS.map((v) => (
            <SegmentedControlItem key={v} value={v}>
              {t(`calendar.${VIEW_LABEL_KEY[v]}`)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {picking && bulk && (
        <>
          <p className="text-xs text-subtle-foreground">{t('calendar.pickHint')}</p>
          {bulk(selected, () => setPicked(new Set()))}
        </>
      )}
      {noteDraft && <NoteEditor key={'note' in noteDraft ? noteDraft.note.id : noteDraft.day} draft={noteDraft} onClose={() => setNoteDraft(null)} />}
      {exporting && canWrite && <PlanExportPanel slug={slug} month={anchor} onClose={() => setExporting(false)} returnTo={() => exportButton.current} />}
      {!dayOpen && editor}
      {!dayOpen && notices}
      {undated.error && <ErrorText>{errorMessage(undated.error)}</ErrorText>}
      {/* On wide screens the undated list stands beside the calendar and stays in view, so every day is a drop away. */}
      <div className={cn('space-y-3', undatedPosts.length > 0 && 'xl:grid xl:grid-cols-[minmax(0,1fr)_16rem] xl:items-start xl:gap-3 xl:space-y-0')}>
        {undatedPosts.length > 0 && (
          <div className="xl:sticky xl:top-16 xl:order-2">
            <UndatedList
              posts={undatedPosts}
              slug={slug}
              capped={undatedPosts.length >= UNDATED_LIMIT}
              onDragStart={(id) => beginDrag({ kind: 'post', id })}
              onDragEnd={() => setDragged(null)}
              onPlan={(post, text) => openPlan({ post, at: null, text, item: null, dates: true })}
            />
          </div>
        )}
        <div className="min-w-0 space-y-3 xl:order-1">
          {posts.isLoading ? (
            <Spinner />
          ) : posts.error ? (
            <ErrorText>{errorMessage(posts.error)}</ErrorText>
          ) : (
            <>
              {(posts.data?.length ?? 0) >= 200 && <p className="text-xs text-subtle-foreground">{t('calendar.capped')}</p>}
              {campaign && (campaign.startsOn || campaign.endsOn) && (
                <p className="text-xs text-muted-foreground">
                  {t('calendar.campaignShade', {
                    name: campaign.name,
                    period:
                      campaign.startsOn && campaign.endsOn
                        ? t('labels.period', { from: f.date(campaign.startsOn), to: f.date(campaign.endsOn) })
                        : campaign.startsOn
                          ? t('labels.periodFrom', { from: f.date(campaign.startsOn) })
                          : t('labels.periodTo', { to: f.date(campaign.endsOn) }),
                  })}
                </p>
              )}
              {isCondensed ? (
                <div className="scroll-fade-x overflow-x-auto [scroll-padding-inline:1rem]">
                  <div data-testid="calendar-week-condensed" className="overflow-hidden rounded-xl border bg-border sm:min-w-[42rem]">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground">
                      <span
                        data-testid="calendar-timezone-badge"
                        className="inline-flex items-center rounded-md border bg-background px-2 py-0.5 font-mono text-xs font-medium text-foreground tabular-nums"
                      >
                        <span className="sr-only">{t('calendar.timezone', { zone: tzBadge })}</span>
                        <span aria-hidden="true">{tzBadge}</span>
                      </span>
                      <span className="truncate text-subtle-foreground">{t('calendar.weekCondensedHint')}</span>
                    </div>
                    <div className="grid grid-cols-1 gap-px bg-border sm:grid-cols-7">
                      {days.map((d) => {
                        const id = dayId(d);
                        const list = byDay.get(id) ?? [];
                        const dayThumbDensity = effectiveThumbnailDensity(view, showThumbnails, list.length);
                        const daySlots = slotsOn.get(id) ?? [];
                        const dayBest = bestOn.get(id) ?? [];
                        const entries = condensedDayEntries(list.slice(0, shown), daySlots.slice(0, shown), dayBest);
                        const off = offCampaign.has(id);
                        const past = startOfDay(d).getTime() + DAY_MS <= Date.now();
                        const isToday = id === today;
                        const target = canWrite && !past;
                        const weekday = f.weekdayShort(d.toISOString());
                        const dateHeading = (
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span className={cn('text-xs font-medium', isToday ? 'text-primary' : 'text-muted-foreground')}>
                              {weekday}
                            </span>
                            <span
                              className={cn(
                                'inline-flex items-center justify-center text-xs tabular-nums',
                                isToday ? 'rounded-full bg-primary px-1.5 py-0.5 font-semibold text-primary-foreground' : 'font-medium text-foreground',
                              )}
                            >
                              {d.getDate()}
                            </span>
                            {off && <span className="sr-only"> ({t('calendar.outsideCampaign')})</span>}
                          </span>
                        );
                        return (
                          <div
                            key={id}
                            role="group"
                            aria-label={t('calendar.dayColumn', { weekday, day: f.date(id) })}
                            data-day={id}
                            data-testid="condensed-day-column"
                            data-today={isToday ? 'true' : undefined}
                            ref={keep(dayCells.current, id)}
                            tabIndex={-1}
                            onDragOver={target ? (e) => (e.preventDefault(), setOver(id)) : undefined}
                            onDragLeave={() => setOver((o) => (o === id ? null : o))}
                            onDrop={target ? drop(d) : undefined}
                            data-off-campaign={off || undefined}
                            className={cn(
                              'group flex min-h-24 min-w-0 flex-col gap-1.5 bg-background p-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset sm:min-h-36',
                              isToday && 'border-t-2 border-t-primary bg-primary/5',
                              off && 'bg-muted/80',
                              over === id && 'ring-2 ring-primary ring-inset',
                            )}
                          >
                            <div className="flex items-center justify-between gap-1 border-b border-border/60 pb-1.5">
                              {off ? (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        tabIndex={0}
                                        className="inline-flex items-center rounded focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                                      />
                                    }
                                  >
                                    {dateHeading}
                                  </TooltipTrigger>
                                  <TooltipContent>{t('calendar.outsideCampaign')}</TooltipContent>
                                </Tooltip>
                              ) : (
                                dateHeading
                              )}
                              <div className="flex items-center gap-0.5">
                                {adsDay && (!past || flightsOn.has(id)) && (
                                  <button
                                    type="button"
                                    aria-haspopup="dialog"
                                    ref={keep(adsButtons.current, id)}
                                    onClick={() => {
                                      adsOpener.current = id;
                                      setDayOpen(id);
                                    }}
                                    aria-label={t('calendar.adsOn', { day: f.date(id) })}
                                    data-testid="calendar-day-ads"
                                    className="inline-flex items-center justify-center rounded px-1 text-xs text-subtle-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:opacity-100 max-md:min-h-11 max-md:min-w-11 max-md:opacity-100"
                                  >
                                    {t('calendar.adsShort')}
                                  </button>
                                )}
                                {!past && (
                                  <button
                                    type="button"
                                    onClick={() => start(d)}
                                    aria-label={t('calendar.newOn', { day: f.date(id) })}
                                    className="inline-flex items-center justify-center rounded px-1 text-xs text-subtle-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11 max-md:text-base max-md:opacity-100 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:opacity-100"
                                  >
                                    +
                                  </button>
                                )}
                              </div>
                            </div>
                            {/* Vietnamese occasions (#702) directly beneath the date header (#9891). */}
                            {(occasionsByDay.get(id) ?? []).map((o) => (
                              <OccasionChip key={o.id} occasion={o} onStart={startFor} />
                            ))}
                            {(notesOn.get(id) ?? []).map((n) => (
                              <NoteChip key={n.id} note={n} onOpen={canWrite ? (note) => setNoteDraft({ note }) : null} />
                            ))}
                            {(flightsOn.get(id) ?? []).map((fl) => (
                              <FlightChip key={`${fl.draftId}:${fl.launchId ?? ''}`} slug={slug} flight={fl} />
                            ))}
                            {entries.map((entry) => {
                              if (entry.kind === 'post') {
                                const group = entry.group;
                                const planTarget = menuOf(group);
                                return (
                                  <Chip
                                    key={group.key}
                                    group={group}
                                    slug={slug}
                                    names={names}
                                    labels={labelList.data ?? []}
                                    condensed
                                    thumbnailDensity={dayThumbDensity}
                                    draggable={!picking && groupMovable(group, may)}
                                    picked={picking && bulk ? picked.has(group.post.id) : null}
                                    onToggle={() => togglePick(group.post.id)}
                                    onDragStart={() => beginDrag({ kind: 'group', key: group.key })}
                                    onDragEnd={() => setDragged(null)}
                                    onPlan={planTarget ? () => openPlan(planTarget) : null}
                                    menu={planTarget?.dates ? 'changeDate' : 'toSlot'}
                                  />
                                );
                              }
                              if (entry.kind === 'slot') {
                                const slot = entry.slot;
                                const key = `slot:${slot.at}`;
                                return (
                                  <SlotChip
                                    key={slot.at}
                                    slot={slot}
                                    paused={queuePaused}
                                    over={over === key}
                                    onDragOver={
                                      target
                                        ? (e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setOver(key);
                                          }
                                        : undefined
                                    }
                                    onDragLeave={() => setOver((o) => (o === key ? null : o))}
                                    onDrop={target ? dropOnSlot(slot) : undefined}
                                  />
                                );
                              }
                              return <BestSlotChip key={`best:${entry.best.at}`} slot={entry.best} onStart={startBest} />;
                            })}
                            {list.length > shown && (
                              <button
                                type="button"
                                aria-haspopup="dialog"
                                ref={keep(moreButtons.current, id)}
                                onClick={() => setDayOpen(id)}
                                data-testid="calendar-more"
                                className="inline-flex min-h-6 self-start items-center rounded px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                              >
                                {t('calendar.more', { count: list.length - shown })}
                                <span className="sr-only"> {t('calendar.moreOf', { day: f.date(id) })}</span>
                              </button>
                            )}
                            {daySlots.length > shown && (
                              <span className="text-xs text-subtle-foreground">{t('calendar.moreSlots', { count: daySlots.length - shown })}</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
              <div className="scroll-fade-x overflow-x-auto [scroll-padding-inline:1rem]">
              <div className={cn('grid gap-px overflow-hidden rounded-xl border bg-border', view === 'month' ? 'grid-cols-7 sm:min-w-[42rem]' : 'grid-cols-1 sm:min-w-[42rem] sm:grid-cols-7')}>
                {days.slice(0, 7).map((d) => (
                  <div key={`h-${dayId(d)}`} className={cn('bg-muted px-2 py-1 text-xs font-medium text-muted-foreground', view === 'week' && 'hidden sm:block')}>
                    {f.weekdayShort(d.toISOString())}
                  </div>
                ))}
                {days.map((d, dayIdx) => {
                  const id = dayId(d);
                  const list = byDay.get(id) ?? [];
                  const dayThumbDensity = effectiveThumbnailDensity(view, showThumbnails, list.length);
                  const outside = view === 'month' && d.getMonth() !== anchor.getMonth();
                  const off = offCampaign.has(id);
                  const past = startOfDay(d).getTime() + DAY_MS <= Date.now();
                  // Past days take no drop (#1145): nothing is planned or moved into the past.
                  const target = canWrite && !past;
                  // While something is dragged in week view, the hours still ahead on this day are drop targets too.
                  const hours = view === 'week' && dragged && target ? DROP_HOURS.filter((h) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime() > Date.now()) : [];
                  const dayLabel = (
                    <span className={cn('text-xs tabular-nums', id === today ? 'rounded-full bg-primary px-1.5 font-semibold text-primary-foreground' : outside ? 'text-subtle-foreground' : 'text-muted-foreground')}>
                      {view === 'week' ? <span className="sm:hidden">{f.weekdayShort(d.toISOString())} </span> : null}
                      {d.getDate()}
                      {off && <span className="sr-only"> ({t('calendar.outsideCampaign')})</span>}
                    </span>
                  );
                  return (
                    <div
                      key={id}
                      data-day={id}
                      ref={keep(dayCells.current, id)}
                      // Focusable by script only: where the focus lands when the day's list closes and its "+N" is gone.
                      tabIndex={-1}
                      onDragOver={target ? (e) => (e.preventDefault(), setOver(id)) : undefined}
                      onDragLeave={() => setOver((o) => (o === id ? null : o))}
                      onDrop={target ? drop(d) : undefined}
                      data-off-campaign={off || undefined}
                      className={cn(
                        'group flex min-h-24 min-w-0 flex-col gap-1 bg-background p-1.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
                        outside && 'bg-muted/40',
                        off && 'bg-muted/80',
                        over === id && 'ring-2 ring-primary ring-inset',
                        view === 'week' && 'sm:min-h-64',
                        dayIdx >= 7 && '[content-visibility:auto] [contain-intrinsic-size:auto_6rem]',
                      )}
                    >
                      <div className="flex items-center justify-between">
                        {off ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  tabIndex={0}
                                  className="inline-flex items-center rounded focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                                />
                              }
                            >
                              {dayLabel}
                            </TooltipTrigger>
                            <TooltipContent>{t('calendar.outsideCampaign')}</TooltipContent>
                          </Tooltip>
                        ) : (
                          dayLabel
                        )}
                        {!past && (
                          <button
                            type="button"
                            onClick={() => start(d)}
                            aria-label={t('calendar.newOn', { day: f.date(id) })}
                            className="rounded px-1 text-xs text-subtle-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-sm:min-h-11 max-sm:min-w-6 max-sm:text-base max-sm:opacity-100 pointer-coarse:min-h-11 pointer-coarse:opacity-100"
                          >
                            +
                          </button>
                        )}
                      </div>
                      {/* The ads of the day (W5 slice 2, #6575): the flights that cover it and how to plan one from it, in the day's dialog. */}
                      {adsDay && (!past || flightsOn.has(id)) && (
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          ref={keep(adsButtons.current, id)}
                          onClick={() => {
                            adsOpener.current = id;
                            setDayOpen(id);
                          }}
                          aria-label={t('calendar.adsOn', { day: f.date(id) })}
                          data-testid="calendar-day-ads"
                          className="inline-flex self-start items-center justify-center rounded px-1 text-xs text-subtle-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11 max-md:min-h-11 pointer-coarse:opacity-100 max-sm:w-full"
                        >
                          {t('calendar.adsShort')}
                        </button>
                      )}
                      {(notesOn.get(id) ?? []).map((n) => (
                        <NoteChip key={n.id} note={n} onOpen={canWrite ? (note) => setNoteDraft({ note }) : null} />
                      ))}
                      {(flightsOn.get(id) ?? []).map((fl) => (
                        <FlightChip key={`${fl.draftId}:${fl.launchId ?? ''}`} slug={slug} flight={fl} />
                      ))}
                      {(occasionsByDay.get(id) ?? []).map((o) => (
                        <OccasionChip key={o.id} occasion={o} onStart={startFor} />
                      ))}
                      {/* On a phone a month day is too narrow for chips (#3655): a dot per post (up to three) and the count, a tap
                          opens the day's list (the same dialog as "+N"); chips return from `sm` up. */}
                      {view === 'month' && list.length > 0 && (
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          ref={keep(dotButtons.current, id)}
                          onClick={() => setDayOpen(id)}
                          data-testid="calendar-day-dots"
                          className="flex min-h-11 max-w-full items-center gap-0.5 self-start overflow-hidden rounded px-0.5 sm:hidden focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                        >
                          {list.slice(0, 3).map((group) => (
                            <span key={group.key} aria-hidden="true" className={cn('size-1.5 rounded-full', group.planned ? 'border border-primary' : 'bg-primary')} />
                          ))}
                          {list.length > 3 && (
                            <span aria-hidden="true" className="text-xs leading-none text-muted-foreground tabular-nums">
                              +{list.length - 3}
                            </span>
                          )}
                          <span className="sr-only">{t('calendar.dayPosts', { count: list.length, day: f.date(id) })}</span>
                        </button>
                      )}
                      <div className={cn('contents', view === 'month' && 'max-sm:hidden')}>
                      {list.slice(0, shown).map((group) => {
                        // The menu: a planned draft's date, or (under a channel filter with open slots, for an owner or
                        // admin) a slot of the queue.
                        const target = menuOf(group);
                        return (
                          <Chip
                            key={group.key}
                            group={group}
                            slug={slug}
                            names={names}
                            labels={labelList.data ?? []}
                            thumbnailDensity={dayThumbDensity}
                            draggable={!picking && groupMovable(group, may)}
                            picked={picking && bulk ? picked.has(group.post.id) : null}
                            onToggle={() => togglePick(group.post.id)}
                            onDragStart={() => beginDrag({ kind: 'group', key: group.key })}
                            onDragEnd={() => setDragged(null)}
                            onPlan={target ? () => openPlan(target) : null}
                            menu={target?.dates ? 'changeDate' : 'toSlot'}
                          />
                        );
                      })}
                      </div>
                      {/* The chips past those shown open in the day's full list, by pointer and keyboard (#1220). */}
                      {list.length > shown && (
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          ref={keep(moreButtons.current, id)}
                          onClick={() => setDayOpen(id)}
                          data-testid="calendar-more"
                          className={cn('inline-flex min-h-6 self-start items-center rounded px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', view === 'month' && 'max-sm:hidden')}
                        >
                          {t('calendar.more', { count: list.length - shown })}
                          <span className="sr-only"> {t('calendar.moreOf', { day: f.date(id) })}</span>
                        </button>
                      )}
                      {(slotsOn.get(id) ?? []).slice(0, shown).map((slot) => {
                        const key = `slot:${slot.at}`;
                        return (
                          <SlotChip
                            key={slot.at}
                            slot={slot}
                            paused={queuePaused}
                            over={over === key}
                            onDragOver={
                              target
                                ? (e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setOver(key);
                                  }
                                : undefined
                            }
                            onDragLeave={() => setOver((o) => (o === key ? null : o))}
                            onDrop={target ? dropOnSlot(slot) : undefined}
                          />
                        );
                      })}
                      {(slotsOn.get(id)?.length ?? 0) > shown && (
                        <span className="text-xs text-subtle-foreground">{t('calendar.moreSlots', { count: (slotsOn.get(id)?.length ?? 0) - shown })}</span>
                      )}
                      {(bestOn.get(id) ?? []).map((slot) => (
                        <BestSlotChip key={slot.at} slot={slot} onStart={startBest} />
                      ))}
                      {hours.length > 0 && (
                        <div className="mt-1 hidden flex-col gap-px sm:flex" aria-hidden="true">
                          {hours.map((h) => {
                            const key = `${id}@${h}`;
                            return (
                              <div
                                key={h}
                                data-hour={key}
                                onDragOver={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setOver(key);
                                }}
                                onDrop={drop(d, h)}
                                className={cn('rounded border border-dashed px-1 text-xs leading-4 text-subtle-foreground tabular-nums', over === key && 'border-primary bg-primary/10 text-foreground')}
                              >
                                {hourLabel(h)}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              </div>
              )}
              <div className="flex flex-wrap gap-2 text-xs text-subtle-foreground">
                <Badge variant={VARIANT_TONE.scheduled}>{t('status.scheduled')}</Badge>
                <Badge variant={VARIANT_TONE.published}>{t('status.published')}</Badge>
                <span className="rounded-md border border-dashed px-1.5">{t('calendar.planned')}</span>
                {openSlots.length > 0 && <span className={cn('rounded-md border border-dashed bg-muted/40 px-1.5', queuePaused && 'opacity-50')}>{t(queuePaused ? 'calendar.slotLegendPaused' : 'calendar.slotLegend')}</span>}
              </div>
              {slots.data?.capped && <p className="text-xs text-subtle-foreground">{t('calendar.slotsCapped')}</p>}
              {upcoming.length > 0 && (
                <section aria-label={t('occasions.upcoming')} className="space-y-2 rounded-xl border p-3">
                  <p className="text-sm font-medium text-foreground">{t('occasions.upcoming')}</p>
                  <ul className="space-y-1.5">
                    {upcoming.map((o) => (
                      <li key={`${o.id}-${o.date}`} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span>
                          <span className="text-foreground">{t(`occasions.names.${o.id as 'tet'}`)}</span>
                          <span className="text-subtle-foreground">{' · '}{f.date(o.date)}</span>
                        </span>
                        <span className="flex flex-wrap items-start justify-end gap-2">
                          {canWrite && packOpenFor(o, new Date()) && <OccasionPackButton occasion={o} />}
                          {occasionStart(o.date) && (
                            <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => startFor(o)}>
                              {t('occasions.draft')}
                            </Button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
      </div>
      {dayOpen && (
        <DayDialog
          title={t('calendar.dayTitle', { day: f.date(dayOpen) })}
          groups={openGroups}
          slug={slug}
          names={names}
          labels={labelList.data ?? []}
          canWrite={canWrite}
          editing={planning !== null}
          onClose={() => setDayOpen(null)}
          returnTo={focusBackTo(dayOpen)}
          ads={
            adsDay ? <FlightDaySection slug={slug} day={dayOpen} flights={flightsOn.get(dayOpen) ?? []} past={dayIsPast(dayOpen)} aiOn={aiOn} /> : undefined
          }
          actions={(group, text) => {
            const target = menuOf(group);
            if (!target && !bulk) return null;
            return (
              <div className="flex flex-wrap items-center gap-3">
                {target && (
                  <Button size="sm" variant="outline" className="max-md:min-h-11" aria-label={t(target.dates ? 'calendar.setDateOf' : 'calendar.toSlotOf', { text })} onClick={() => openPlan(target)}>
                    {t(target.dates ? 'calendar.setDate' : 'calendar.toSlot')}
                  </Button>
                )}
                {bulk && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox checked={picked.has(group.post.id)} onCheckedChange={() => pickFromDay(group.post.id)} aria-label={t('bulk.select', { text })} />
                    {t('calendar.dayPick')}
                  </label>
                )}
              </div>
            );
          }}
        >
          {editor}
          {notices}
        </DayDialog>
      )}
    </div>
    </PostPerformanceProvider>
    </UnansweredProvider>
  );
}
