// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { ArrowRight, CalendarDays, Check, Megaphone, MessageCircle, RotateCcw, Sparkles, TrendingUp } from 'lucide-react';
import { type KeyboardEvent, useRef, useState } from 'react';
import type { EngageCopy } from '../../content/engage-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';
import { DualBarTrendChart, FunnelChart, KpiStrip, WindowChrome } from './product-charts';

type Props = { dict: Dictionary; copy: EngageCopy };
type TabId = 'inbox' | 'pipeline' | 'marketing';

const AVATARS = ['/avatars/lan.webp', '/avatars/minh.webp', '/avatars/tuan.webp'] as const;
const HERO_FUNNEL_NUMS = [
  { value: 42, display: '42', rate: '100%' },
  { value: 26, display: '26', rate: '62%' },
  { value: 16, display: '16', rate: '38%' },
  { value: 9, display: '9', rate: '21%' },
  { value: 6, display: '6', rate: '14%' },
] as const;
const HERO_MARKETING_NUMS = [
  { primary: 28, secondary: 8, trend: 12 },
  { primary: 34, secondary: 9, trend: 15 },
  { primary: 39, secondary: 10, trend: 18 },
  { primary: 42, secondary: 11, trend: 21 },
  { primary: 48, secondary: 12, trend: 25 },
  { primary: 56, secondary: 13, trend: 31 },
] as const;

export function EngageInteractiveHero({ dict, copy }: Props) {
  const f = copy.fragments.hero;
  const [activeTab, setActiveTab] = useState<TabId>('inbox');
  const [draftSent, setDraftSent] = useState(false);
  const [dealWon, setDealWon] = useState(false);
  const [postApproved, setPostApproved] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = f.tabs.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = f.tabs[nextIndex];
    if (!target) return;
    setActiveTab(target.id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <WindowChrome
      title={`${dict.shell.org} · ${copy.appName}`}
      subtitle={f.subtitle}
      badge={copy.fragments.sample}
      ariaLabel={f.label}
    >
      {/* Interactive workflow tabs */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3.5">
        <div
          role="tablist"
          aria-label={f.tablistLabel}
          className="inline-flex flex-wrap gap-1.5 rounded-lg bg-surface-2 p-1"
        >
          {f.tabs.map((tab, index) => {
            const isSelected = activeTab === tab.id;
            const Icon = tab.id === 'inbox' ? MessageCircle : tab.id === 'pipeline' ? TrendingUp : Megaphone;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`engage-tab-${tab.id}`}
                aria-selected={isSelected}
                aria-controls={`engage-panel-${tab.id}`}
                tabIndex={isSelected ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  isSelected ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'
                }`}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
        <span className="inline-flex items-center gap-2 text-xs text-muted">
          <span className="relative flex size-2.5 items-center justify-center" aria-hidden="true">
            <span className="engage-pulse-ring absolute inset-0 rounded-full bg-ok" />
            <span className="relative size-2 rounded-full bg-ok" />
          </span>
          <span>{f.liveHint}</span>
        </span>
      </div>

      {/* Tab 1: Live Inbox + AI Draft Approval */}
      {activeTab === 'inbox' ? (
        <div
          id="engage-panel-inbox"
          role="tabpanel"
          aria-labelledby="engage-tab-inbox"
          className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]"
        >
          <ul className="flex flex-col gap-2">
            {copy.fragments.inbox.rows.map((row, idx) => (
              <li
                key={row.who}
                className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 text-xs ${
                  idx === 0 ? 'border-accent bg-accent-soft' : 'border-line bg-bg'
                }`}
              >
                <img
                  src={AVATARS[idx % AVATARS.length]}
                  alt=""
                  width={32}
                  height={32}
                  aria-hidden="true"
                  className="mt-0.5 size-8 shrink-0 rounded-full border border-line object-cover"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className={`truncate text-sm font-semibold ${idx === 0 ? 'text-accent-ink' : 'text-fg'}`}>
                      {row.who}
                    </span>
                    <Chip tone={row.tone}>{row.state}</Chip>
                  </div>
                  <span className="mt-0.5 block truncate text-muted">{row.preview}</span>
                </div>
              </li>
            ))}
          </ul>

          <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-4 text-xs">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-fg">{f.inbox.customer}</span>
                <Chip tone="accent">{copy.fragments.inbox.channel}</Chip>
              </div>
              <div className="rounded-lg rounded-tl-xs border border-line bg-surface px-3 py-2.5 text-sm text-fg">
                {f.inbox.incoming}
              </div>
              <div
                className={`relative overflow-hidden rounded-lg border px-3 pt-3 pb-2.5 ${
                  draftSent ? 'border-ok bg-ok-soft' : 'border-dashed border-accent bg-surface'
                }`}
              >
                {!draftSent ? (
                  <div
                    aria-hidden="true"
                    className="engage-shimmer pointer-events-none absolute top-0 left-0 h-0.5 w-1/3 bg-accent"
                  />
                ) : null}
                <div className="relative flex items-center justify-between gap-2">
                  <span className={`inline-flex items-center gap-1.5 font-semibold ${draftSent ? 'text-ok' : 'text-accent-ink'}`}>
                    {draftSent ? <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" /> : <Sparkles className="size-3.5" aria-hidden="true" />}
                    {draftSent ? f.inbox.sentLabel : f.inbox.draftLabel}
                  </span>
                  <span className="text-muted">{f.inbox.intentBadge}</span>
                </div>
                <p className="relative mt-1.5 text-sm text-fg">{f.inbox.draftReply}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-muted">{f.inbox.guardNote}</span>
              {draftSent ? (
                <button
                  type="button"
                  onClick={() => setDraftSent(false)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  {f.resetLabel}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setDraftSent(true)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-95"
                >
                  <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                  {f.inbox.approveCta}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Tab 2: Sales Pipeline Funnel + Interactive Deal Close */}
      {activeTab === 'pipeline' ? (
        <div
          id="engage-panel-pipeline"
          role="tabpanel"
          aria-labelledby="engage-tab-pipeline"
          className="flex flex-col gap-4"
        >
          <KpiStrip
            items={[
              {
                label: f.pipeline.kpiOpenLabel,
                value: dealWon ? f.pipeline.kpiOpenAfter : f.pipeline.kpiOpenBefore,
                delta: dealWon ? f.pipeline.kpiOpenDeltaAfter : f.pipeline.kpiOpenDeltaBefore,
                tone: 'accent',
              },
              {
                label: f.pipeline.kpiWonLabel,
                value: dealWon ? f.pipeline.kpiWonAfter : f.pipeline.kpiWonBefore,
                delta: dealWon ? f.pipeline.kpiWonDeltaAfter : f.pipeline.kpiWonDeltaBefore,
                tone: 'ok',
              },
              {
                label: f.pipeline.kpiReplyLabel,
                value: f.pipeline.kpiReplyValue,
                delta: copy.fragments.inbox.channel,
                tone: 'ok',
              },
            ]}
          />

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <FunnelChart
              title={f.pipeline.funnelTitle}
              subtitle={f.pipeline.funnelSub}
              ariaLabel={f.pipeline.funnelAria}
              stages={HERO_FUNNEL_NUMS.map((num, i) => ({
                ...num,
                label: f.pipeline.stageLabels[i] ?? '',
              }))}
            />

            <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-4 text-xs">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-fg">{f.pipeline.cardHeading}</span>
                  <Chip tone={dealWon ? 'ok' : 'warn'}>{dealWon ? f.pipeline.stageAfter : f.pipeline.stageBefore}</Chip>
                </div>
                <div className="flex items-center gap-3 rounded-lg border border-line bg-surface p-3">
                  <img
                    src={AVATARS[1]}
                    alt=""
                    width={36}
                    height={36}
                    aria-hidden="true"
                    className="size-9 shrink-0 rounded-full border border-line object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-fg">{f.pipeline.dealTitle}</span>
                    <span className="block truncate text-muted">{f.pipeline.dealParty}</span>
                  </div>
                  <span className="num shrink-0 text-sm font-semibold text-fg">{f.pipeline.dealAmount}</span>
                </div>
                <div className="flex items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 text-muted">
                  <ArrowRight className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
                  <span>{dealWon ? f.pipeline.syncDone : f.pipeline.syncHint}</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                {dealWon ? (
                  <button
                    type="button"
                    onClick={() => setDealWon(false)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    {f.resetLabel}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setDealWon(true)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-95"
                  >
                    <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                    {f.pipeline.moveCta}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Tab 3: Multi-channel Posts & Ads Trend */}
      {activeTab === 'marketing' ? (
        <div
          id="engage-panel-marketing"
          role="tabpanel"
          aria-labelledby="engage-tab-marketing"
          className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]"
        >
          <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-4 text-xs">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
                  <CalendarDays className="size-3.5 text-accent-ink" aria-hidden="true" />
                  {f.marketing.cardTitle}
                </span>
                <Chip tone={postApproved ? 'ok' : 'warn'}>{postApproved ? f.marketing.approvedState : f.marketing.pendingState}</Chip>
              </div>
              <div className="rounded-lg border border-line bg-surface p-3">
                <span className="block text-sm font-semibold text-fg">{f.marketing.postTitle}</span>
                <span className="mt-1 block text-muted">{f.marketing.postSchedule}</span>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {f.marketing.channels.map((ch) => (
                    <span key={ch} className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-fg">
                      {ch}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-muted">{f.marketing.approvalNote}</span>
              {postApproved ? (
                <button
                  type="button"
                  onClick={() => setPostApproved(false)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  {f.resetLabel}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setPostApproved(true)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-95"
                >
                  <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                  {f.marketing.approveCta}
                </button>
              )}
            </div>
          </div>

          <DualBarTrendChart
            title={f.marketing.chartTitle}
            ariaLabel={f.marketing.chartAria}
            primaryLabel={f.marketing.primaryLabel}
            secondaryLabel={f.marketing.secondaryLabel}
            trendLabel={f.marketing.trendLabel}
            data={HERO_MARKETING_NUMS.map((num, i) => ({
              ...num,
              label: copy.fragments.months[i] ?? '',
            }))}
          />
        </div>
      ) : null}
    </WindowChrome>
  );
}
