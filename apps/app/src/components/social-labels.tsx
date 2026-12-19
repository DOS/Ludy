// Labels for posts (#639): a label's chip, a post's chips, the colour choice and the picker on the post screen. A
// post's labels save at once on their own; they are not part of its text, so they never send it back to review.
// A campaign label (#1169) shows its dates and tags, and the post screen says where its channels do not follow them.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { campaignFindings, isCampaign, type CampaignChannel, type CampaignFinding } from '@ludy/mod-social/contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from './ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText, Spinner } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { MAX_SOCIAL_FILTER_LABELS } from '../lib/social.ts';
import { LABEL_COLORS, LABEL_SWATCH, LABEL_TONE, MAX_LABELS_PER_POST, labelsOf, toggleLabel, type LabelColor } from '../lib/social-labels.ts';

export type SocialLabel = Awaited<ReturnType<typeof client.social.labels.list>>[number];

// Split org labels into campaign labels (with dates or UTM campaign) and plain content tags (#10271).
export function splitLabels<T extends Pick<SocialLabel, 'name' | 'startsOn' | 'endsOn' | 'utmCampaign' | 'utmMedium'>>(labels: readonly T[]): { campaigns: T[]; tags: T[] } {
  const campaigns: T[] = [];
  const tags: T[] = [];
  for (const label of labels) {
    if (isCampaign(label)) campaigns.push(label);
    else tags.push(label);
  }
  return { campaigns, tags };
}

function TagIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={cn('size-3.5 shrink-0', className)}>
      <path d="M8.5 2H3.5A1.5 1.5 0 0 0 2 3.5v5l5.4 5.4a1.4 1.4 0 0 0 2 0l4.5-4.5a1.4 1.4 0 0 0 0-2L8.5 2Z" />
      <circle cx="5.25" cy="5.25" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function useLabels() {
  return useQuery(orpc.social.labels.list.queryOptions({ input: {} }));
}

// After a label or a post's labels change: the label list (its counts) and every post list and view.
export function refreshLabels() {
  return queryClient.invalidateQueries({ queryKey: orpc.social.key() });
}

export function LabelChip({ label, className }: { label: Pick<SocialLabel, 'name' | 'color'>; className?: string }) {
  return (
    <Badge variant="outline" className={cn(LABEL_TONE[label.color], 'max-w-48', className)} title={label.name}>
      <span className="truncate">{label.name}</span>
    </Badge>
  );
}

// A post's labels as chips, in the org's label order.
export function PostLabels({ ids, labels }: { ids: readonly string[]; labels: readonly SocialLabel[] }) {
  const shown = labelsOf(ids, labels);
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {shown.map((l) => (
        <LabelChip key={l.id} label={l} />
      ))}
    </div>
  );
}

// Compact phrasing-only campaign and content tag pills for calendar chips and DayDialog (#10271).
// Uses inline <span> elements so it is valid inside interactive <Link>/<button> calendar chips.
export function CalendarLabelPills({
  labelIds,
  labels,
  max = 2,
  className,
}: {
  labelIds: readonly string[];
  labels: readonly SocialLabel[];
  max?: number | undefined;
  className?: string | undefined;
}) {
  const t = useTranslations('social.labels');
  const resolved = labelsOf(labelIds, labels);
  if (resolved.length === 0) return null;
  const { campaigns, tags } = splitLabels(resolved);
  const ordered = [...campaigns, ...tags];
  const visible = ordered.slice(0, max);
  const hidden = ordered.slice(max);
  return (
    <span className={cn('mt-0.5 flex flex-wrap items-center gap-1 overflow-hidden', className)} data-testid="calendar-label-pills">
      {visible.map((l) => (
        <span
          key={l.id}
          data-testid="calendar-label-pill"
          data-label-kind={isCampaign(l) ? 'campaign' : 'tag'}
          className={cn(
            'inline-flex max-w-[6.5rem] items-center gap-1 truncate rounded-full border px-1.5 py-0 text-xs leading-4 font-medium',
            LABEL_TONE[l.color],
          )}
        >
          <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', LABEL_SWATCH[l.color])} />
          <span className="truncate">{l.name}</span>
        </span>
      ))}
      {hidden.length > 0 && (
        <span
          data-testid="calendar-label-overflow"
          aria-label={t('moreLabels', { count: String(hidden.length), names: hidden.map((l) => l.name).join(', ') })}
          className="inline-flex shrink-0 items-center rounded-full border border-border bg-muted/60 px-1.5 py-0 text-xs leading-4 font-medium text-muted-foreground tabular-nums"
        >
          +{hidden.length}
        </span>
      )}
    </span>
  );
}

type Dates = Pick<SocialLabel, 'startsOn' | 'endsOn'>;
// A campaign's dates as words: both ends, or the open one; '' without dates.
function usePeriod() {
  const t = useTranslations('social.labels');
  const f = useFormat();
  return (d: Dates) =>
    d.startsOn && d.endsOn ? t('period', { from: f.date(d.startsOn), to: f.date(d.endsOn) }) : d.startsOn ? t('periodFrom', { from: f.date(d.startsOn) }) : d.endsOn ? t('periodTo', { to: f.date(d.endsOn) }) : '';
}

// A campaign label's dates and tags in one line (#1169); nothing for a plain label.
export function CampaignLine({ label }: { label: Pick<SocialLabel, 'startsOn' | 'endsOn' | 'utmCampaign' | 'utmMedium'> }) {
  const t = useTranslations('social.labels');
  const period = usePeriod()(label);
  const parts = [period, label.utmCampaign ? t('utmLine', { campaign: label.utmCampaign, medium: label.utmMedium ?? 'social' }) : ''].filter(Boolean);
  if (parts.length === 0) return null;
  return <p className="text-xs text-muted-foreground">{t('campaignLine', { details: parts.join(' · ') })}</p>;
}

// Where a post's channels do not follow its campaign labels (#1169), as social.post.pre_review tells the reviewer: a
// link with another UTM campaign, or a time outside the campaign's dates. Nothing for plain labels.
export function CampaignFindings({ labelIds, labels, channels, timeZone }: { labelIds: readonly string[]; labels: readonly SocialLabel[]; channels: readonly CampaignChannel[]; timeZone: string }) {
  const t = useTranslations('social.labels');
  const f = useFormat();
  const period = usePeriod();
  const found = campaignFindings(labelsOf(labelIds, labels).filter(isCampaign), channels, timeZone);
  if (found.length === 0) return null;
  const text = (x: CampaignFinding) =>
    x.kind === 'utm_campaign'
      ? x.actual === null
        ? t('findingUtmMissing', { channel: x.channel, label: x.label, expected: x.expected })
        : t('findingUtm', { channel: x.channel, label: x.label, expected: x.expected, actual: x.actual })
      : t('findingDates', { channel: x.channel, label: x.label, day: f.date(x.day), period: period(x) });
  return (
    <div role="status" className="space-y-1 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs">
      <p className="font-medium text-foreground">{t('findingsTitle')}</p>
      <ul className="list-disc space-y-0.5 ps-4 text-muted-foreground">
        {found.map((x, i) => (
          <li key={`${x.kind}:${x.label}:${x.channel}:${i}`}>{text(x)}</li>
        ))}
      </ul>
    </div>
  );
}

// The palette as swatches; one is chosen.
export function ColorChoice({ value, onChange, disabled }: { value: LabelColor; onChange: (color: LabelColor) => void; disabled?: boolean }) {
  const t = useTranslations('social.labels');
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('color')}>
      {LABEL_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={t(`colors.${c}`)}
          title={t(`colors.${c}`)}
          disabled={disabled}
          onClick={() => onChange(c)}
          className={cn(
            'size-6 rounded-full border-2 border-transparent transition-shadow focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50',
            LABEL_SWATCH[c],
            value === c && 'ring-2 ring-foreground ring-offset-2 ring-offset-background',
          )}
        />
      ))}
    </div>
  );
}

// Grouped campaign vs content tag toggle chips shared by LabelPicker, ComposeLabelPicker, and QuickTagPopover (#10271).
function GroupedLabelToggles({
  all,
  current,
  disabled,
  onToggle,
}: {
  all: readonly SocialLabel[];
  current: readonly string[];
  disabled: boolean;
  onToggle: (id: string) => void;
}) {
  const t = useTranslations('social.labels');
  const { campaigns, tags } = splitLabels(all);
  const renderGroup = (items: readonly SocialLabel[], heading: string, kind: 'campaign' | 'tag') => (
    <div className="space-y-1.5" role="group" aria-label={heading} data-testid={`label-group-${kind}`}>
      <p className="text-xs font-medium tracking-wide text-subtle-foreground uppercase">{heading}</p>
      <div className="flex flex-wrap gap-1.5">
        {items.map((l) => {
          const on = current.includes(l.id);
          const atLimit = !on && current.length >= MAX_LABELS_PER_POST;
          return (
            <button
              key={l.id}
              type="button"
              aria-pressed={on}
              data-label-id={l.id}
              data-label-kind={kind}
              disabled={disabled || atLimit}
              onClick={() => onToggle(l.id)}
              className="inline-flex items-center rounded-4xl max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
            >
              <LabelChip label={l} className={cn('cursor-pointer', !on && 'border-dashed bg-transparent opacity-65 hover:opacity-100')} />
            </button>
          );
        })}
      </div>
    </div>
  );
  return (
    <div className="space-y-2.5">
      {campaigns.length > 0 && renderGroup(campaigns, t('campaignsGroup'), 'campaign')}
      {tags.length > 0 && renderGroup(tags, t('tagsGroup'), 'tag')}
    </div>
  );
}

type LabelSuggestionItem = Awaited<ReturnType<typeof client.social.posts.suggestLabels>>['suggestions'][number];

// Metered Uy label suggestions (#10318): shared across Composer, QuickTagPopover, and LabelPicker.
// Hidden completely when AI is off, never queries orpc.ai.meter directly (uses AiActionButton for pre-click gating),
// and never auto-applies labels until the user explicitly clicks a suggested label chip.
function UyLabelSuggestions({
  postId,
  postText,
  postTitle,
  all,
  current,
  disabled,
  onAccept,
}: {
  postId?: string | undefined;
  postText?: string | undefined;
  postTitle?: string | null | undefined;
  all: readonly SocialLabel[];
  current: readonly string[];
  disabled: boolean;
  onAccept: (id: string) => void;
}) {
  const t = useTranslations('social.labels');
  const tSurface = useTranslations('proposalSurface');
  const locale = useLocale();
  const marketingName = useCoworkerNames().marketing;
  const [panelState, setPanelState] = useState<'idle' | 'empty' | 'ready'>('idle');
  const [suggestions, setSuggestions] = useState<readonly LabelSuggestionItem[]>([]);
  const activePostIdRef = useRef(postId);
  activePostIdRef.current = postId;
  const suggest = useMutation({
    mutationFn: async () => {
      const requestedPostId = postId;
      const trimmedText = (postText ?? '').trim().slice(0, 20_000);
      const trimmedTitle = (postTitle ?? '').trim().slice(0, 500);
      const data = await client.social.posts.suggestLabels({
        ...(requestedPostId
          ? { postId: requestedPostId }
          : {
              ...(trimmedText ? { text: trimmedText } : {}),
              ...(trimmedTitle ? { title: trimmedTitle } : {}),
            }),
        excludeIds: current.slice(0, MAX_LABELS_PER_POST),
        language: locale === 'en' ? 'en' : 'vi',
      });
      return { requestedPostId, data };
    },
    onSuccess: ({ requestedPostId, data }) => {
      if (requestedPostId !== activePostIdRef.current) return;
      setSuggestions(data.suggestions);
      setPanelState(data.suggestions.length > 0 ? 'ready' : 'empty');
    },
  });
  const resetSuggest = suggest.reset;
  useEffect(() => {
    setPanelState('idle');
    setSuggestions([]);
    resetSuggest();
  }, [postId, resetSuggest]);

  if (getConfig().aiEnabled !== true) return null;
  if (all.length === 0 || current.length >= MAX_LABELS_PER_POST) return null;
  const hasRemaining = all.some((label) => !current.includes(label.id));
  if (!hasRemaining) return null;
  const labelById = new Map(all.map((label) => [label.id, label]));

  const hasContent = Boolean((postText ?? '').trim() || (postTitle ?? '').trim());
  const resolved = suggestions.flatMap((item) => {
    if (current.includes(item.labelId)) return [];
    const label = labelById.get(item.labelId);
    return label ? [{ label, reason: item.reason }] : [];
  });
  const showSurface = panelState === 'empty' || (panelState === 'ready' && resolved.length > 0);

  const dismiss = () => {
    setPanelState('idle');
    setSuggestions([]);
  };

  const accept = (labelId: string) => {
    onAccept(labelId);
    const next = suggestions.filter((item) => item.labelId !== labelId);
    setSuggestions(next);
    if (next.length === 0) setPanelState('idle');
  };

  return (
    <div className="space-y-2" data-testid="uy-label-suggestions">
      <AiActionButton
        type="button"
        aiModule="social"
        variant="outline"
        size="sm"
        data-testid="uy-label-suggest-btn"
        className="max-md:min-h-11"
        loading={suggest.isPending}
        disabled={disabled || suggest.isPending || (!postId && !hasContent)}
        onClick={() => suggest.mutate()}
      >
        {t('suggestBtn', { name: marketingName })}
      </AiActionButton>
      {suggest.error && <ErrorText>{errorMessage(suggest.error)}</ErrorText>}
      <div role="status" aria-live="polite" aria-atomic="false" data-testid="uy-label-suggest-status">
        {showSurface && (
          <ProposalSurface proposed className="space-y-2.5 p-3" data-testid="uy-label-suggest-surface">
            <CoworkerAttribution
              coworker="marketing"
              showRole={false}
              badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
              badgeVariant="proposal"
              tag="ai"
              aside={
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="uy-label-suggest-dismiss"
                  className="h-7 px-2 text-xs max-md:min-h-11"
                  onClick={dismiss}
                >
                  {t('suggestDismiss')}
                </Button>
              }
            />
            {panelState === 'empty' ? (
              <p className="text-xs text-muted-foreground" data-testid="uy-label-suggest-empty">
                {t('suggestEmpty', { name: marketingName })}
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('suggestHint')}</p>
                <div className="flex flex-col gap-1.5">
                  {resolved.map(({ label, reason }) => (
                    <div key={label.id} className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="uy-label-accept"
                        data-label-id={label.id}
                        aria-label={t('suggestApply', { name: label.name })}
                        disabled={disabled}
                        onClick={() => accept(label.id)}
                        className="inline-flex items-center rounded-4xl max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                      >
                        <LabelChip label={label} className="cursor-pointer hover:opacity-85" />
                      </button>
                      {reason && <span className="text-xs text-muted-foreground">{reason}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </ProposalSurface>
        )}
      </div>
    </div>
  );
}

// The post screen's labels: every label of the org grouped by campaign vs content tag, and a quick way to add a new one.
// onPut: a label was turned on (#1169), so the screen may fill its empty UTM fields from a campaign label; it answers
// whether it did, and the picker then says the change waits to be saved.
export function LabelPicker({
  slug,
  postId,
  labelIds,
  canWrite,
  onPut,
}: {
  slug: string;
  postId: string;
  labelIds: readonly string[];
  canWrite: boolean;
  onPut?: (label: SocialLabel) => boolean;
}) {
  const t = useTranslations('social.labels');
  const labels = useLabels();
  const [name, setName] = useState('');
  const [full, setFull] = useState(false);
  const [prefilled, setPrefilled] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (ids: string[]) => client.social.posts.setLabels({ postId, labelIds: ids }),
    onSettled: refreshLabels,
  });
  const create = useMutation({
    // The post's labels as shown when the name was submitted; picking is disabled until this settles.
    mutationFn: async ({ newName, ids }: { newName: string; ids: readonly string[] }) => {
      const { labelId } = await client.social.labels.create({ name: newName });
      const next = toggleLabel(ids, labelId);
      if (next) await client.social.posts.setLabels({ postId, labelIds: next });
    },
    onSuccess: () => setName(''),
    onSettled: refreshLabels,
  });
  // Shown from the saved post, or from the change on its way.
  const current = save.isPending && save.variables ? save.variables : labelIds;
  const all = labels.data ?? [];
  const toggle = (id: string) => {
    const next = toggleLabel(current, id);
    setFull(next === null);
    if (!next) return;
    const label = all.find((l) => l.id === id);
    // A campaign label fills the post's UTM fields only once it is on the post.
    save.mutate(next, { onSuccess: () => label && next.includes(id) && onPut?.(label) && setPrefilled(label.name) });
  };
  const mine = labelsOf(current, all);
  return (
    <Card className="block space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
        <Link to="/$slug/social/labels" params={{ slug }} className="text-xs text-link hover:underline">
          {t('manage')}
        </Link>
      </div>
      {labels.isLoading ? (
        <Spinner />
      ) : labels.error ? (
        <ErrorText>{errorMessage(labels.error)}</ErrorText>
      ) : !canWrite ? (
        mine.length > 0 ? <PostLabels ids={current} labels={all} /> : <p className="text-xs text-subtle-foreground">{t('none')}</p>
      ) : (
        <>
          {all.length === 0 ? (
            <p className="text-xs text-subtle-foreground">{t('pickerEmpty')}</p>
          ) : (
            <GroupedLabelToggles all={all} current={current} disabled={save.isPending || create.isPending} onToggle={toggle} />
          )}
          <UyLabelSuggestions postId={postId} all={all} current={current} disabled={save.isPending || create.isPending} onAccept={toggle} />
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const next = name.trim();
              if (next && !create.isPending && !save.isPending && current.length < MAX_LABELS_PER_POST) create.mutate({ newName: next, ids: current });
            }}
          >
            <Input value={name} maxLength={50} placeholder={t('newPlaceholder')} aria-label={t('newPlaceholder')} onChange={(e) => setName(e.target.value)} className="h-8 max-w-56" />
            <Button type="submit" size="sm" variant="outline" loading={create.isPending} disabled={!name.trim() || create.isPending || save.isPending || current.length >= MAX_LABELS_PER_POST}>
              {t('add')}
            </Button>
          </form>
          {full && <p className="text-xs text-warning">{t('tooMany', { max: String(MAX_LABELS_PER_POST) })}</p>}
          {prefilled && (
            <p role="status" className="text-xs text-muted-foreground">
              {t('prefilled', { name: prefilled })}
            </p>
          )}
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        </>
      )}
    </Card>
  );
}

// Controlled campaign and content tag picker for the New Post composer (#10271), before a postId exists.
export function ComposeLabelPicker({
  slug,
  labelIds,
  postText,
  postTitle,
  disabled = false,
  onChange,
  onPut,
}: {
  slug: string;
  labelIds: readonly string[];
  postText?: string | undefined;
  postTitle?: string | null | undefined;
  disabled?: boolean | undefined;
  onChange: (next: string[]) => void;
  onPut?: ((label: SocialLabel) => void) | undefined;
}) {
  const t = useTranslations('social.labels');
  const tFilters = useTranslations('social.filters');
  const labels = useLabels();
  const [name, setName] = useState('');
  const [full, setFull] = useState(false);
  const create = useMutation({
    mutationFn: async (newName: string) => client.social.labels.create({ name: newName }),
    onSuccess: ({ labelId }) => {
      setName('');
      const next = toggleLabel(labelIds, labelId);
      if (next) onChange(next);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.social.labels.list.key() }),
  });
  const all = labels.data ?? [];
  const staleIds = labels.isSuccess ? labelIds.filter((id) => !all.some((l) => l.id === id)) : [];
  const busy = disabled || create.isPending;
  const toggle = (id: string) => {
    const next = toggleLabel(labelIds, id);
    setFull(next === null);
    if (!next) return;
    onChange(next);
    if (next.includes(id)) {
      const label = all.find((l) => l.id === id);
      if (label) onPut?.(label);
    }
  };
  return (
    <Card className="block space-y-3 p-4" data-testid="compose-label-picker">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">{t('composeTitle')}</h2>
        <Link to="/$slug/social/labels" params={{ slug }} className="text-xs text-link hover:underline">
          {t('manage')}
        </Link>
      </div>
      <p className="text-xs text-subtle-foreground">{t('composeHint')}</p>
      {labels.isLoading ? (
        <Spinner />
      ) : labels.error ? (
        <ErrorText>{errorMessage(labels.error)}</ErrorText>
      ) : (
        <>
          {all.length === 0 ? (
            <p className="text-xs text-subtle-foreground">{t('pickerEmpty')}</p>
          ) : (
            <GroupedLabelToggles all={all} current={labelIds} disabled={busy} onToggle={toggle} />
          )}
          <UyLabelSuggestions postText={postText} postTitle={postTitle} all={all} current={labelIds} disabled={busy} onAccept={toggle} />
          {staleIds.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {staleIds.map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed
                  disabled={busy}
                  onClick={() => toggle(id)}
                  className="inline-flex items-center rounded-4xl max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                >
                  <Badge variant="outline" className="cursor-pointer">
                    {tFilters('deletedLabel')}
                  </Badge>
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <Input
              value={name}
              maxLength={50}
              disabled={busy}
              placeholder={t('newPlaceholder')}
              aria-label={t('newPlaceholder')}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                const next = name.trim();
                if (next && !busy && labelIds.length < MAX_LABELS_PER_POST) create.mutate(next);
              }}
              className="h-8 max-w-56 max-md:min-h-11"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={create.isPending}
              disabled={!name.trim() || busy || labelIds.length >= MAX_LABELS_PER_POST}
              onClick={() => {
                const next = name.trim();
                if (next && !busy && labelIds.length < MAX_LABELS_PER_POST) create.mutate(next);
              }}
            >
              {t('add')}
            </Button>
          </div>
          {(full || labelIds.length >= MAX_LABELS_PER_POST) && <p className="text-xs text-warning">{t('tooMany', { max: String(MAX_LABELS_PER_POST) })}</p>}
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        </>
      )}
    </Card>
  );
}

// Reusable, accessible quick-tagging popover for list rows and calendar DayDialog (#10271).
// Gated to roles that can edit labels (canWrite); supports 1-click toggle and inline quick-create.
export function QuickTagPopover({
  postId,
  postLabel,
  labelIds,
  labels,
  canWrite,
  container,
}: {
  postId: string;
  postLabel?: string | undefined;
  labelIds: readonly string[];
  labels: readonly SocialLabel[];
  canWrite: boolean;
  container?: HTMLElement | null | undefined;
}) {
  const t = useTranslations('social.labels');
  const [name, setName] = useState('');
  const [full, setFull] = useState(false);
  const [optimistic, setOptimistic] = useState<readonly string[] | null>(null);
  const propKey = `${postId}:${labelIds.join(',')}`;
  useEffect(() => {
    setOptimistic(null);
  }, [propKey]);
  const save = useMutation({
    mutationFn: (ids: string[]) => client.social.posts.setLabels({ postId, labelIds: ids }),
    onSuccess: (_data, vars) => setOptimistic(vars),
    onSettled: refreshLabels,
  });
  const create = useMutation({
    mutationFn: async ({ newName, ids }: { newName: string; ids: readonly string[] }) => {
      const { labelId } = await client.social.labels.create({ name: newName });
      const next = toggleLabel(ids, labelId);
      if (next) await client.social.posts.setLabels({ postId, labelIds: next });
      return next;
    },
    onSuccess: (next) => {
      setName('');
      if (next) setOptimistic(next);
    },
    onSettled: refreshLabels,
  });
  if (!canWrite) return null;
  const current = save.isPending && save.variables ? save.variables : (optimistic ?? labelIds);
  const busy = save.isPending || create.isPending;
  const toggle = (id: string) => {
    const next = toggleLabel(current, id);
    setFull(next === null);
    if (!next) return;
    save.mutate(next);
  };
  const triggerLabel = postLabel ? t('quickTagPost', { text: postLabel }) : t('quickTag');
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={triggerLabel}
            data-testid="quick-tag-trigger"
            className="gap-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            onClick={(e) => e.stopPropagation()}
          />
        }
      >
        <TagIcon />
        <span className="max-sm:sr-only">{t('quickTag')}</span>
      </PopoverTrigger>
      <PopoverContent container={container} align="end" className="w-72 space-y-3 p-3" data-testid="quick-tag-popover">
        <PopoverTitle>{t('quickTagTitle')}</PopoverTitle>
        {labels.length === 0 ? (
          <p className="text-xs text-subtle-foreground">{t('pickerEmpty')}</p>
        ) : (
          <GroupedLabelToggles all={labels} current={current} disabled={busy} onToggle={toggle} />
        )}
        <UyLabelSuggestions postId={postId} all={labels} current={current} disabled={busy} onAccept={toggle} />
        <form
          className="flex gap-1.5 border-t pt-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            const next = name.trim();
            if (next && !busy && current.length < MAX_LABELS_PER_POST) create.mutate({ newName: next, ids: current });
          }}
        >
          <Input
            value={name}
            maxLength={50}
            placeholder={t('newPlaceholder')}
            aria-label={t('newPlaceholder')}
            onChange={(e) => setName(e.target.value)}
            className="h-8 min-w-0 flex-1 max-md:min-h-11"
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className="shrink-0 max-md:min-h-11"
            loading={create.isPending}
            disabled={!name.trim() || busy || current.length >= MAX_LABELS_PER_POST}
          >
            {t('add')}
          </Button>
        </form>
        {(full || current.length >= MAX_LABELS_PER_POST) && <p className="text-xs text-warning">{t('tooMany', { max: String(MAX_LABELS_PER_POST) })}</p>}
        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
      </PopoverContent>
    </Popover>
  );
}

// Split FilterBar controls for Campaign (single select) and Content Tags (multi-select popover) (#10271).
// Keeps legacy ?label= links and saved views working seamlessly and enforces the 5-label combined filter cap.
export function CampaignAndTagFilters({
  labels,
  campaign,
  tags,
  legacyLabel,
  onChange,
}: {
  labels: readonly SocialLabel[];
  campaign?: string | undefined;
  tags?: readonly string[] | undefined;
  legacyLabel?: string | undefined;
  onChange: (next: { campaign: string | undefined; tags: string[] | undefined; label: undefined }) => void;
}) {
  const t = useTranslations('social.filters');
  const { campaigns, tags: tagOptions } = splitLabels(labels);
  const legacyIsCampaign = Boolean(legacyLabel && campaigns.some((c) => c.id === legacyLabel));
  const effectiveCampaign = campaign ?? (legacyIsCampaign ? legacyLabel : undefined);
  const effectiveTags = [
    ...new Set([...(tags ?? []), ...(legacyLabel && !legacyIsCampaign && legacyLabel !== effectiveCampaign ? [legacyLabel] : [])]),
  ];
  const combinedCount = (effectiveCampaign ? 1 : 0) + effectiveTags.length;
  const atLimit = combinedCount >= MAX_SOCIAL_FILTER_LABELS;
  const deletedTags = effectiveTags.filter((id) => !tagOptions.some((o) => o.id === id));

  const setCampaign = (nextCampaign: string | undefined) => {
    const maxTags = MAX_SOCIAL_FILTER_LABELS - (nextCampaign ? 1 : 0);
    const trimmed = effectiveTags.filter((id) => id !== nextCampaign).slice(0, maxTags);
    onChange({ campaign: nextCampaign, tags: trimmed.length > 0 ? trimmed : undefined, label: undefined });
  };

  const toggleTag = (id: string) => {
    const active = effectiveTags.includes(id);
    if (!active && atLimit) return;
    const next = active ? effectiveTags.filter((x) => x !== id) : [...effectiveTags, id];
    onChange({ campaign: effectiveCampaign, tags: next.length > 0 ? next : undefined, label: undefined });
  };

  return (
    <>
      {(campaigns.length > 0 || Boolean(effectiveCampaign)) && (
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('campaign')}</span>
          <NativeSelect
            aria-label={t('campaign')}
            data-testid="filter-campaign-select"
            className="mt-1 w-48"
            value={effectiveCampaign ?? ''}
            onChange={(e) => setCampaign(e.target.value || undefined)}
          >
            <NativeSelectOption value="">{t('allCampaigns')}</NativeSelectOption>
            {campaigns.map((c) => (
              <NativeSelectOption key={c.id} value={c.id}>
                {c.name}
              </NativeSelectOption>
            ))}
            {effectiveCampaign && !campaigns.some((c) => c.id === effectiveCampaign) && (
              <NativeSelectOption value={effectiveCampaign}>{t('deletedLabel')}</NativeSelectOption>
            )}
          </NativeSelect>
        </label>
      )}
      {(tagOptions.length > 0 || effectiveTags.length > 0) && (
        <div className="flex flex-col text-xs">
          <span className="text-subtle-foreground">{t('tags')}</span>
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={t('tags')}
                  data-testid="filter-tags-trigger"
                  className="mt-1 h-9 min-w-44 justify-between gap-2 font-normal max-md:min-h-11"
                />
              }
            >
              <span className="truncate">
                {effectiveTags.length > 0 ? t('tagsSelected', { count: effectiveTags.length }) : t('allTags')}
              </span>
              <span aria-hidden="true" className="text-xs text-muted-foreground">
                ▾
              </span>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 space-y-2.5 p-3" data-testid="filter-tags-popover">
              <div className="flex items-center justify-between gap-2">
                <PopoverTitle>{t('tags')}</PopoverTitle>
                {effectiveTags.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs max-md:min-h-11"
                    onClick={() => onChange({ campaign: effectiveCampaign, tags: undefined, label: undefined })}
                  >
                    {t('clearTags')}
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('tags')}>
                {tagOptions.map((tag) => {
                  const active = effectiveTags.includes(tag.id);
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      aria-pressed={active}
                      data-tag-id={tag.id}
                      disabled={!active && atLimit}
                      onClick={() => toggleTag(tag.id)}
                      className="inline-flex items-center rounded-4xl max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                    >
                      <LabelChip label={tag} className={cn('cursor-pointer', !active && 'border-dashed bg-transparent opacity-65 hover:opacity-100')} />
                    </button>
                  );
                })}
                {deletedTags.map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed
                    data-tag-id={id}
                    onClick={() => toggleTag(id)}
                    className="inline-flex items-center rounded-4xl max-md:min-h-11 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <Badge variant="outline" className="cursor-pointer">
                      {t('deletedLabel')}
                    </Badge>
                  </button>
                ))}
              </div>
              {atLimit && <p className="text-xs text-warning">{t('tagsMax', { max: String(MAX_SOCIAL_FILTER_LABELS) })}</p>}
            </PopoverContent>
          </Popover>
        </div>
      )}
    </>
  );
}
