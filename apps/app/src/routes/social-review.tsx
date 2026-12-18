// SPDX-License-Identifier: AGPL-3.0-only
// The client review page (#589, #9796): /-/review#<token>, opened from a link the agency sent (often over Zalo), with
// no account. It shows the post as each channel will show it, lets clients drop pinned feedback on images or video
// timestamps, and takes the client's answer with the name they type. A plan link (#902) shows each of its posts in
// schedule order and takes an answer on each.
// The token stays after the # (browsers never send it to a server in the address) and goes to the API in a POST
// body only. With the org's white-label branding (#1053) it shows the agency's logo, name and accent instead of Ludy's.
// The team's reply to an answer (#1301) shows under it, signed with that same name, never a member's.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { withSignature } from '@ludy/mod-social/contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { clockOf } from '../components/social-comment-pins.tsx';
import { FileSource } from '../components/social-media.tsx';
import { PlatformPreview } from '../components/social-preview.tsx';
import { AccentRule, BrandMark, MadeWithLudy, accentStyle, useBrandTitle } from '../components/social-report-branding.tsx';
import {
  PublicReviewPinBoard,
  publicBoardPins,
  publicFeedbackAnchor,
  revealPublicPinMarker,
  uniquePublicMedia,
  type PublicDraftPin,
  type PublicFeedbackPin,
  type PublicMediaItem,
} from '../components/social-review-pin-board.tsx';
import { ErrorText, LoadError, Logo, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { planProgress } from '../lib/social-plan-review.ts';
import { pageBrand, type ReportBrand } from '../lib/social-report-branding.ts';
import { readMigratedItem, writeMigratedItem } from '../lib/storage-migrate.ts';

type Verdict = 'approved' | 'changes_requested' | 'comment';
// reply (#1301): the team's reply under the answer, or null; absent from a server without it.
// id, pin, resolvedAt (#9796): optional media pin and resolution timestamp (never member name or id).
type Answer = {
  id?: string;
  name: string;
  verdict: Verdict;
  body: string | null;
  at: string;
  reply?: { body: string; at: string } | null;
  pin?: PublicFeedbackPin | null;
  resolvedAt?: string | null;
};
// signature (#1190): the channel's signature, or null; shown after the body as it is sent (fullText).
type Channel = { provider: string; channel: string; status: string; body: string; signature: string | null; title: string | null; linkUrl: string | null };
interface ReviewPage {
  kind?: undefined;
  org: string;
  // The org's white-label branding (#1053), or null; absent from a server without it. Read again by pageBrand.
  brand?: unknown;
  expiresAt: string;
  changed: boolean;
  acceptsFeedback?: boolean;
  channels: (Channel & { mediaCount: number })[];
  feedback: Answer[];
}
// A content plan (#902): its posts in schedule order, each answered on its own; a post cancelled since is only gone.
// The post's body comes once (#930): a channel's body is null when it shows the post's.
type PlanChannel = Omit<Channel, 'body'> & { body: string | null; media: { id: string; type: string }[] };
type PlanPost =
  | { id: string; gone: true }
  | {
      id: string;
      gone: false;
      at: string | null;
      changed: boolean;
      acceptsFeedback?: boolean;
      body?: string | null;
      channels: PlanChannel[];
      answers: number;
      feedback: Answer[];
    };
interface PlanPage {
  kind: 'plan';
  org: string;
  brand?: unknown;
  expiresAt: string;
  from: string | null;
  to: string | null;
  posts: PlanPost[];
}
type FileFetcher = { key: string; fetch: (fileId: string) => Promise<Blob> };

// The text a channel sends (#1190): its body with its signature after it, as effectiveContent appends it, so the client
// approves the whole text. Plain text, in the same preview as the body.
const fullText = (c: Channel) => withSignature(c.body, { signature: c.signature ?? null });

// A plan channel's own body, or the post's when it shows that one (#930).
export const planChannel = (post: { body?: string | null }, c: PlanChannel): Channel & { media: PlanChannel['media'] } => ({ ...c, body: c.body ?? post.body ?? '' });

// The team's reply under a client's answer (#1301), signed with the org's or its branding's name; the text is plain
// text, which React escapes.
export function TeamReply({ reply, from }: { reply: { body: string; at: string }; from: string }) {
  const t = useTranslations('social.clientReview');
  const f = useFormat();
  return (
    <div className="mt-1 border-l-2 border-border pl-3">
      <p className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{t('teamReply', { org: from })}</span> · {f.dateTime(reply.at)}
      </p>
      <p className="whitespace-pre-wrap break-words text-foreground">{reply.body}</p>
    </div>
  );
}

function DraftPinBanner({
  media,
  draft,
  onClear,
}: {
  media: readonly PublicMediaItem[];
  draft: PublicDraftPin;
  onClear: () => void;
}) {
  const t = useTranslations('social.clientReview');
  let images = 0;
  let videos = 0;
  let label = '';
  for (const m of media) {
    const isVideo = m.type.startsWith('video/');
    const n = String(isVideo ? ++videos : ++images);
    if (m.id === draft.mediaId) {
      label = isVideo ? t('videoN', { n }) : t('imageN', { n });
      break;
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground" role="status" data-testid="public-pin-draft-note">
      <span>
        {'timestampMs' in draft
          ? t('pinDraftVideo', { media: label, time: clockOf(draft.timestampMs / 1000) })
          : t('pinDraftImage', { media: label, x: Math.round(draft.x * 100), y: Math.round(draft.y * 100) })}
      </span>
      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs max-md:min-h-11" onClick={onClear}>
        {t('unpin')}
      </Button>
    </div>
  );
}

function FeedbackPinStatus({
  prefix,
  fbKey,
  pin,
  pinNumber,
  resolved,
}: {
  prefix: string;
  fbKey: string;
  pin: PublicFeedbackPin;
  pinNumber: number | null;
  resolved: boolean;
}) {
  const t = useTranslations('social.clientReview');
  const time = pin.timestampMs !== null ? clockOf(pin.timestampMs / 1000) : null;
  if (resolved || pinNumber === null) {
    return (
      <p className="text-xs text-muted-foreground">
        {resolved
          ? time
            ? t('pinnedAtHidden', { time })
            : t('pinnedHidden')
          : time
            ? t('pinnedOldAt', { time })
            : t('pinnedOld')}
      </p>
    );
  }
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-7 px-2 text-xs max-md:min-h-11"
      onClick={() => revealPublicPinMarker(prefix, fbKey, pin.fileId, pin.timestampMs)}
    >
      {time ? t('pinnedAt', { n: String(pinNumber), time }) : t('pinned', { n: String(pinNumber) })}
    </Button>
  );
}

const NAME_KEY = 'ludy.review.name';
const LEGACY_NAME_KEY = 'crove.review.name';
const tokenOf = () => {
  const t = window.location.hash.replace(/^#/, '');
  return /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null;
};
const readName = () => {
  try {
    return readMigratedItem(window.localStorage, NAME_KEY, LEGACY_NAME_KEY) ?? '';
  } catch {
    return '';
  }
};

async function post<T>(path: string, body: unknown): Promise<T | null> {
  const res = await fetch(apiUrl(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 404) return null;
  // A refusal keeps the kernel's code, so the page says it in the reader's language.
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as T;
}

// A file a channel of the link's post shows (#624): a download URL the page then fetches, or the bytes themselves.
async function reviewFile(token: string, fileId: string): Promise<Blob> {
  const res = await fetch(apiUrl('/api/review/file'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, fileId }), credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) throw await apiErrorFromResponse(res);
  if (res.headers.get('content-type')?.includes('application/json')) {
    const { url } = (await res.json()) as { url: string };
    const file = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!file.ok) throw new Error(`file ${file.status}`);
    return file.blob();
  }
  return res.blob();
}

const saveName = (name: string) => {
  try {
    writeMigratedItem(window.localStorage, NAME_KEY, LEGACY_NAME_KEY, name);
  } catch {
    // A private window keeps no name; nothing else depends on it.
  }
};

// One post of a plan: its previews, its pinned media board, its answers through the link, and the client's answer on it alone.
function PlanPostCard({ token, item, index, name, from, files, onAnswered }: { token: string; item: PlanPost; index: number; name: string; from: string; files: FileFetcher; onAnswered: () => void }) {
  const t = useTranslations('social.clientReview');
  const f = useFormat();
  const [body, setBody] = useState('');
  const [draftPin, setDraftPin] = useState<PublicDraftPin | null>(null);
  const [sent, setSent] = useState<Verdict | null>(null);
  const answer = useMutation({
    mutationFn: async (verdict: Verdict) => {
      const done = await post<{ recorded: true }>('/api/review/answer', {
        token,
        postId: item.id,
        name: name.trim(),
        verdict,
        ...(body.trim() ? { body: body.trim() } : {}),
        ...(draftPin ? { pin: draftPin } : {}),
      });
      if (!done) throw new Error(t('invalid'));
      return verdict;
    },
    onSuccess: (verdict) => {
      saveName(name.trim());
      setSent(verdict);
      setBody('');
      setDraftPin(null);
      onAnswered();
    },
  });
  if (item.gone) {
    return (
      <Card className="block p-4 text-sm text-muted-foreground">
        <p>
          <span className="font-medium text-foreground">{t('planPost', { n: index + 1 })}</span> · {t('gone')}
        </p>
      </Card>
    );
  }
  const acceptsFeedback = item.acceptsFeedback ?? true;
  const decided = item.feedback.find((fb) => fb.verdict !== 'comment');
  const bodyId = `plan-body-${item.id}`;
  const prefix = `plan-${item.id}`;
  const pinnable = uniquePublicMedia(item.channels.map((c) => c.media));
  const shown = new Set(pinnable.map((m) => m.id));
  const boardPins = publicBoardPins(item.feedback, shown);
  const pinNumber = new Map(boardPins.map((p) => [p.key, p.n]));
  const needsBody = draftPin !== null;
  return (
    <Card className="block space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium text-foreground">{t('planPost', { n: index + 1 })}</span>
        <span className="text-muted-foreground">{item.at ? f.dateTime(item.at) : t('noTime')}</span>
        {decided && <span className={decided.verdict === 'approved' ? 'text-success' : 'text-warning'}>· {t(`verdict.${decided.verdict}`)}</span>}
      </div>
      {item.changed && <p className="rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm">{t('planChanged')}</p>}
      <div className="grid gap-4 md:grid-cols-2">
        {item.channels.map((pc, i) => {
          const c = planChannel(item, pc);
          return (
            <FileSource.Provider key={i} value={files}>
              <PlatformPreview
                channel={c.channel}
                provider={c.provider}
                content={{ body: fullText(c), title: c.title ?? '', linkUrl: c.linkUrl ?? '', media: c.media.map((m) => ({ fileId: m.id, altText: '', mime: m.type, sizeBytes: 0 })) }}
              />
            </FileSource.Provider>
          );
        })}
      </div>
      {pinnable.length > 0 && (
        <FileSource.Provider value={files}>
          <PublicReviewPinBoard
            prefix={prefix}
            media={pinnable}
            pins={boardPins}
            draft={draftPin}
            onDraft={setDraftPin}
            canPin={acceptsFeedback}
          />
        </FileSource.Provider>
      )}
      {!acceptsFeedback ? (
        <p className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground" data-testid="review-closed-notice">
          {t('publishedClosed')}
        </p>
      ) : (
        <>
          {draftPin && <DraftPinBanner media={pinnable} draft={draftPin} onClear={() => setDraftPin(null)} />}
          <div className="space-y-1.5">
            <Label htmlFor={bodyId}>{needsBody ? t('pinnedComment') : t('comment')}</Label>
            <Textarea id={bodyId} value={body} maxLength={2000} rows={2} placeholder={t('commentPlaceholder')} onChange={(e) => setBody(e.target.value)} />
          </div>
          {sent && <p className="text-sm text-success">{t(`thanks.${sent}`)}</p>}
          {answer.error && <ErrorText>{errorMessage(answer.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || (needsBody && !body.trim())} onClick={() => answer.mutate('approved')}>
              {t('approve')}
            </Button>
            <Button size="sm" variant="outline" className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || (needsBody && !body.trim())} onClick={() => answer.mutate('changes_requested')}>
              {t('requestChanges')}
            </Button>
            <Button size="sm" variant="ghost" className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || !body.trim()} onClick={() => answer.mutate('comment')}>
              {t('sendComment')}
            </Button>
          </div>
        </>
      )}
      {item.feedback.length > 0 && (
        <ul className="space-y-2 border-t pt-2 text-xs text-muted-foreground">
          {item.feedback.map((fb, i) => {
            const fbKey = fb.id ?? String(i);
            const resolved = (fb.resolvedAt ?? null) !== null;
            return (
              <li
                key={fbKey}
                id={publicFeedbackAnchor(prefix, fbKey)}
                tabIndex={-1}
                data-resolved={resolved || undefined}
                className={cn('space-y-1 rounded-md px-1 py-0.5 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', resolved && 'opacity-60')}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{fb.name}</span> · {t(`verdict.${fb.verdict}`)} · {f.dateTime(fb.at)}
                  {resolved && <Badge variant="secondary">{t('resolvedBadge')}</Badge>}
                </div>
                {fb.body && <span className="block whitespace-pre-wrap break-words text-foreground">{fb.body}</span>}
                {fb.pin && <FeedbackPinStatus prefix={prefix} fbKey={fbKey} pin={fb.pin} pinNumber={pinNumber.get(fbKey) ?? null} resolved={resolved} />}
                {fb.reply && <TeamReply reply={fb.reply} from={from} />}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

// The plan page (#902): the client's name once, then every post with its own answer.
function PlanReview({ token, data, brand, files, onAnswered }: { token: string; data: PlanPage; brand: ReportBrand | null; files: FileFetcher; onAnswered: () => void }) {
  const t = useTranslations('social.clientReview');
  const f = useFormat();
  const [name, setName] = useState(readName);
  const progress = planProgress(data.posts);
  return (
    <>
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">{t('planTitle', { org: brand?.name ?? data.org })}</h1>
        <p className="text-sm text-muted-foreground">
          {data.from && data.to ? `${t('planPeriod', { from: f.date(data.from), to: f.date(new Date(Date.parse(data.to) - 1).toISOString()) })} · ` : ''}
          {t('subtitle', { until: f.dateTime(data.expiresAt) })}
        </p>
        <p className="text-sm text-foreground">{t('planProgress', { answered: progress.answered, total: progress.total })}</p>
      </div>
      <Card className="block space-y-1.5 p-4">
        <Label htmlFor="review-name">{t('name')}</Label>
        <Input id="review-name" value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} />
        <p className="text-xs text-subtle-foreground">{t('planNote')}</p>
      </Card>
      {data.posts.map((item, i) => (
        <PlanPostCard key={`${token}:${item.id}`} token={token} item={item} index={i} name={name} from={brand?.name ?? data.org} files={files} onAnswered={onAnswered} />
      ))}
    </>
  );
}

export function SocialReviewPage() {
  const t = useTranslations('social.clientReview');
  const f = useFormat();
  const [token] = useState(tokenOf);
  const page = useQuery({ queryKey: ['client-review', token], queryFn: () => post<ReviewPage | PlanPage>('/api/review/view', { token }), enabled: token !== null, retry: false });
  // A plan's page carries its files' ids itself.
  const media = useQuery({
    queryKey: ['client-review-media', token],
    queryFn: () => post<{ channels: { id: string; type: string }[][] }>('/api/review/media', { token }),
    enabled: token !== null && page.isSuccess && page.data?.kind !== 'plan',
    retry: false,
  });
  const [files] = useState(() => ({ key: `client-review-file:${token ?? ''}`, fetch: (fileId: string) => reviewFile(token ?? '', fileId) }));
  const [name, setName] = useState(readName);
  const [body, setBody] = useState('');
  const [draftPin, setDraftPin] = useState<PublicDraftPin | null>(null);
  const [sent, setSent] = useState<Verdict | null>(null);
  const answer = useMutation({
    mutationFn: async (verdict: Verdict) => {
      const done = await post<{ recorded: true }>('/api/review/answer', {
        token,
        name: name.trim(),
        verdict,
        ...(body.trim() ? { body: body.trim() } : {}),
        ...(draftPin ? { pin: draftPin } : {}),
      });
      if (!done) throw new Error(t('invalid'));
      return verdict;
    },
    onSuccess: (verdict) => {
      saveName(name.trim());
      setSent(verdict);
      setBody('');
      setDraftPin(null);
      void page.refetch();
    },
  });

  const data = page.data;
  const brand = data ? pageBrand(data.brand) : null;
  useBrandTitle(brand, data?.org ?? '');
  // Neither mark until the page is known, so a branded link never shows Ludy's logo while it loads.
  const loading = token !== null && page.isLoading;
  const singleData = data && data.kind !== 'plan' ? data : null;
  const singleAccepts = singleData?.acceptsFeedback ?? true;
  const singleMedia = uniquePublicMedia(media.data?.channels ?? []);
  const singleShown = new Set(singleMedia.map((m) => m.id));
  const singlePins = singleData ? publicBoardPins(singleData.feedback, singleShown) : [];
  const singlePinNumber = new Map(singlePins.map((p) => [p.key, p.n]));
  const needsBody = draftPin !== null;
  return (
    <div className="min-h-screen bg-background px-4 py-6 text-foreground" style={accentStyle(brand)}>
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex min-h-7 items-center gap-2">{loading ? <span aria-hidden="true" /> : brand && data ? <BrandMark brand={brand} org={data.org} /> : <Logo />}</div>
        <AccentRule brand={brand} />
        {token === null || (page.isFetched && data === null) ? (
          <Card className="block p-6 text-sm text-muted-foreground">{t('invalid')}</Card>
        ) : page.isLoading ? (
          <Spinner />
        ) : page.error ? (
          <LoadError error={page.error} refetch={page.refetch} isFetching={page.isFetching} />
        ) : data?.kind === 'plan' ? (
          token && <PlanReview token={token} data={data} brand={brand} files={files} onAnswered={() => void page.refetch()} />
        ) : singleData ? (
          <>
            <div>
              <h1 className="text-lg font-semibold">{t('title', { org: brand?.name ?? singleData.org })}</h1>
              <p className="text-sm text-muted-foreground">{t('subtitle', { until: f.dateTime(singleData.expiresAt) })}</p>
            </div>
            {singleData.changed && <p className="rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm">{t('changed')}</p>}
            <div className="grid gap-4 md:grid-cols-2">
              {singleData.channels.map((c, i) => (
                <div key={i} className="space-y-1">
                  <FileSource.Provider value={files}>
                    <PlatformPreview
                      channel={c.channel}
                      provider={c.provider}
                      content={{ body: fullText(c), title: c.title ?? '', linkUrl: c.linkUrl ?? '', media: (media.data?.channels[i] ?? []).map((m) => ({ fileId: m.id, altText: '', mime: m.type, sizeBytes: 0 })) }}
                    />
                  </FileSource.Provider>
                  {c.mediaCount > 0 && !media.data && <p className="text-xs text-subtle-foreground">{t('media', { count: c.mediaCount })}</p>}
                </div>
              ))}
            </div>
            {singleMedia.length > 0 && (
              <FileSource.Provider value={files}>
                <PublicReviewPinBoard
                  prefix="post"
                  media={singleMedia}
                  pins={singlePins}
                  draft={draftPin}
                  onDraft={setDraftPin}
                  canPin={singleAccepts}
                />
              </FileSource.Provider>
            )}
            <Card className="block space-y-3 p-4">
              <h2 className="text-sm font-medium">{t('yourAnswer')}</h2>
              {!singleAccepts ? (
                <p className="text-sm text-muted-foreground" data-testid="review-closed-notice">
                  {t('publishedClosed')}
                </p>
              ) : (
                <>
                  {sent && <p className="text-sm text-success">{t(`thanks.${sent}`)}</p>}
                  {draftPin && <DraftPinBanner media={singleMedia} draft={draftPin} onClear={() => setDraftPin(null)} />}
                  <div className="space-y-1.5">
                    <Label htmlFor="review-name">{t('name')}</Label>
                    <Input id="review-name" value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="review-body">{needsBody ? t('pinnedComment') : t('comment')}</Label>
                    <Textarea id="review-body" value={body} maxLength={2000} rows={3} placeholder={t('commentPlaceholder')} onChange={(e) => setBody(e.target.value)} />
                  </div>
                  {answer.error && <ErrorText>{errorMessage(answer.error)}</ErrorText>}
                  <div className="flex flex-wrap gap-2">
                    <Button className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || (needsBody && !body.trim())} onClick={() => answer.mutate('approved')}>
                      {t('approve')}
                    </Button>
                    <Button variant="outline" className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || (needsBody && !body.trim())} onClick={() => answer.mutate('changes_requested')}>
                      {t('requestChanges')}
                    </Button>
                    <Button variant="ghost" className="max-md:min-h-11" disabled={answer.isPending || !name.trim() || !body.trim()} onClick={() => answer.mutate('comment')}>
                      {t('sendComment')}
                    </Button>
                  </div>
                  <p className="text-xs text-subtle-foreground">{t('note')}</p>
                </>
              )}
            </Card>
            {singleData.feedback.length > 0 && (
              <div className="space-y-2">
                <h2 className="text-sm font-medium">{t('earlier')}</h2>
                {singleData.feedback.map((fb, i) => {
                  const fbKey = fb.id ?? String(i);
                  const resolved = (fb.resolvedAt ?? null) !== null;
                  return (
                    <Card
                      key={fbKey}
                      id={publicFeedbackAnchor('post', fbKey)}
                      tabIndex={-1}
                      data-resolved={resolved || undefined}
                      className={cn('block space-y-1.5 p-3 text-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', resolved && 'opacity-60')}
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{fb.name}</span> · {t(`verdict.${fb.verdict}`)} · {f.dateTime(fb.at)}
                        {resolved && <Badge variant="secondary">{t('resolvedBadge')}</Badge>}
                      </div>
                      {fb.body && <p className="whitespace-pre-wrap break-words">{fb.body}</p>}
                      {fb.pin && <FeedbackPinStatus prefix="post" fbKey={fbKey} pin={fb.pin} pinNumber={singlePinNumber.get(fbKey) ?? null} resolved={resolved} />}
                      {fb.reply && <TeamReply reply={fb.reply} from={brand?.name ?? singleData.org} />}
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        ) : null}
        <MadeWithLudy brand={brand} />
      </div>
    </div>
  );
}
