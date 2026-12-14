// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { CalendarDays, Check, Mail, Megaphone, RotateCcw } from 'lucide-react';
import { type KeyboardEvent, useRef, useState } from 'react';
import type { MarketingCopy } from '../../content/marketing-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';
import { DualBarTrendChart, KpiStrip, WindowChrome } from './product-charts';

type Props = { dict: Dictionary; copy: MarketingCopy };
type TabId = 'posts' | 'email';

const HERO_MARKETING_NUMS = [
  { primary: 28, secondary: 8, trend: 12 },
  { primary: 34, secondary: 9, trend: 15 },
  { primary: 39, secondary: 10, trend: 18 },
  { primary: 42, secondary: 11, trend: 21 },
  { primary: 48, secondary: 12, trend: 25 },
  { primary: 56, secondary: 13, trend: 31 },
] as const;

export function MarketingInteractiveHero({ dict, copy }: Props) {
  const f = copy.fragments.hero;
  const [activeTab, setActiveTab] = useState<TabId>('posts');
  const [postApproved, setPostApproved] = useState(false);
  const [emailApproved, setEmailApproved] = useState(false);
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
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3.5">
        <div
          role="tablist"
          aria-label={f.tablistLabel}
          className="inline-flex flex-wrap gap-1.5 rounded-lg bg-surface-2 p-1"
        >
          {f.tabs.map((tab, index) => {
            const isSelected = activeTab === tab.id;
            const Icon = tab.id === 'posts' ? Megaphone : Mail;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`marketing-tab-${tab.id}`}
                aria-selected={isSelected}
                aria-controls={`marketing-panel-${tab.id}`}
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

      {activeTab === 'posts' ? (
        <div
          id="marketing-panel-posts"
          role="tabpanel"
          aria-labelledby="marketing-tab-posts"
          className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]"
        >
          <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-4 text-xs">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
                  <CalendarDays className="size-3.5 text-accent-ink" aria-hidden="true" />
                  {f.posts.cardTitle}
                </span>
                <Chip tone={postApproved ? 'ok' : 'warn'}>{postApproved ? f.posts.approvedState : f.posts.pendingState}</Chip>
              </div>
              <div className="rounded-lg border border-line bg-surface p-3">
                <span className="block text-sm font-semibold text-fg">{f.posts.postTitle}</span>
                <span className="mt-1 block text-muted">{f.posts.postSchedule}</span>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {f.posts.channels.map((ch) => (
                    <span key={ch} className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-fg">
                      {ch}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-muted">{f.posts.approvalNote}</span>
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
                  {f.posts.approveCta}
                </button>
              )}
            </div>
          </div>

          <DualBarTrendChart
            title={f.posts.chartTitle}
            ariaLabel={f.posts.chartAria}
            primaryLabel={f.posts.primaryLabel}
            secondaryLabel={f.posts.secondaryLabel}
            trendLabel={f.posts.trendLabel}
            data={HERO_MARKETING_NUMS.map((num, i) => ({
              ...num,
              label: copy.fragments.months[i] ?? '',
            }))}
          />
        </div>
      ) : null}

      {activeTab === 'email' ? (
        <div
          id="marketing-panel-email"
          role="tabpanel"
          aria-labelledby="marketing-tab-email"
          className="flex flex-col gap-4"
        >
          <KpiStrip
            items={[
              { label: f.email.kpiSentLabel, value: f.email.kpiSentValue, delta: f.email.kpiSentDelta, tone: 'accent' },
              { label: f.email.kpiDeliveryLabel, value: f.email.kpiDeliveryValue, delta: f.email.kpiDeliveryDelta, tone: 'ok' },
              { label: f.email.kpiOpenLabel, value: f.email.kpiOpenValue, delta: f.email.kpiOpenDelta, tone: 'ok' },
            ]}
          />

          <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-4 text-xs">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
                  <Mail className="size-3.5 text-accent-ink" aria-hidden="true" />
                  {f.email.cardTitle}
                </span>
                <Chip tone={emailApproved ? 'ok' : 'warn'}>{emailApproved ? f.email.approvedState : f.email.pendingState}</Chip>
              </div>
              <div className="rounded-lg border border-line bg-surface p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-ink">
                    {f.email.subjectTag}
                  </span>
                  <span className="text-sm font-semibold text-fg">{f.email.subjectLine}</span>
                </div>
                <span className="mt-1.5 block text-muted">{f.email.audienceLine}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-muted">{f.email.draftNote}</span>
              {emailApproved ? (
                <button
                  type="button"
                  onClick={() => setEmailApproved(false)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  {f.resetLabel}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setEmailApproved(true)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-95"
                >
                  <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                  {f.email.approveCta}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </WindowChrome>
  );
}
