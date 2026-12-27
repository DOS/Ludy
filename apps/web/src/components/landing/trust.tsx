// SPDX-License-Identifier: AGPL-3.0-only
import { Code2, Database, Download, FileText, Globe, Lock, Server, ShieldCheck, Sparkles, type LucideIcon } from 'lucide-react';
import type { Dictionary } from '../../content/vi';
import { STATS } from '../../content/stats';
import { Chip, Section, SectionHead } from './ui';

const PART_ICONS: readonly LucideIcon[] = [Server, Database, FileText];
const PROOF_ICONS: Record<string, LucideIcon> = {
  open: Code2,
  vn: Globe,
  export: Download,
};
const ROUNDED = new Set<string>(['testCases']);

// Open-source proof & data sovereignty: unified 4-metric KPI ribbon (from stats.ts)
// and a consolidated Server-vs-AI isolation diagram with inline proof guarantees.
export function Trust({ dict }: { dict: Dictionary }) {
  const { trust } = dict;
  const format = new Intl.NumberFormat(dict.lang === 'vi' ? 'vi-VN' : 'en-US');

  return (
    <Section id="ma-nguon-mo" labelledBy="trust-title">
      <SectionHead id="trust-title" title={trust.title} lead={trust.lead} />

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        {trust.metrics.map((metric, i) => {
          const value = STATS[metric.key as keyof typeof STATS];
          return (
            <div key={metric.key} className="flex min-w-0 flex-col bg-surface p-4 sm:p-5">
              <dt className="mt-2 text-sm font-semibold text-fg">{metric.label}</dt>
              <dd
                className={`order-first num font-display text-2xl leading-none font-semibold tracking-[-0.02em] sm:text-3xl ${
                  i % 2 === 0 ? 'text-accent-ink' : 'text-ok'
                }`}
              >
                {format.format(value)}
                {ROUNDED.has(metric.key) ? '+' : ''}
              </dd>
              <dd className="mt-1 text-xs text-muted">{metric.hint}</dd>
            </div>
          );
        })}
      </dl>

      <div
        className="mt-6 rounded-xl border border-line bg-surface p-4 sm:p-6"
        role="group"
        aria-label={trust.mapTitle}
      >
        <div className="grid items-stretch gap-4 lg:grid-cols-[minmax(0,1.25fr)_auto_minmax(0,0.85fr)]">
          <div className="flex min-w-0 flex-col justify-between rounded-lg border border-line-strong/60 bg-bg p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-xs font-semibold tracking-wide text-fg uppercase">
                <ShieldCheck className="size-4 shrink-0 text-ok" aria-hidden="true" />
                {trust.mapTitle}
              </span>
              <Chip tone="ok">{trust.mapBadge}</Chip>
            </div>
            <ul className="mt-3 grid gap-2 sm:grid-cols-3">
              {trust.mapParts.map((part, i) => {
                const Icon = PART_ICONS[i] ?? Server;
                return (
                  <li
                    key={part}
                    className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-surface px-3 py-2.5 text-xs font-medium text-fg"
                  >
                    <Icon className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
                    <span className="min-w-0 leading-snug">{part}</span>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="flex flex-col items-center justify-center gap-1.5 lg:px-1">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-accent bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent-ink">
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span>{trust.mapBoundary}</span>
            </span>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-3 rounded-lg border border-dashed border-accent bg-bg p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-fg">
                <Sparkles className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
                {trust.mapAi}
              </span>
              <Chip tone="neutral">{trust.mapAiChip}</Chip>
            </div>
            <p className="text-xs leading-relaxed text-muted">{trust.mapAiNote}</p>
          </div>
        </div>

        <ul className="mt-5 grid gap-4 border-t border-line pt-5 sm:grid-cols-3">
          {trust.cards.map((card, i) => {
            const Icon = PROOF_ICONS[card.key] ?? ShieldCheck;
            return (
              <li key={card.key} className="flex min-w-0 items-start gap-2.5">
                <Icon
                  className={`mt-0.5 size-4 shrink-0 ${i % 2 === 0 ? 'text-accent-ink' : 'text-ok'}`}
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <h3 className="font-display text-sm font-semibold text-fg">{card.title}</h3>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">{card.body}</p>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </Section>
  );
}
